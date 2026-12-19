/**
 * ShipStation reconciliation job. Every 30 minutes.
 *
 * Two jobs, both safety nets rather than the primary path:
 *
 *   1. Retry pushes that never landed. The push happens inline when payment is captured; this
 *      catches the cases where that call failed — ShipStation down, a 429 from a sibling store
 *      eating the shared rate limit, a deploy mid-request.
 *   2. Pick up shipments the webhook missed. Webhooks get lost. An order that is synced but has
 *      no tracking after a while is re-checked against ShipStation directly.
 *
 * Only ever touches rows this store owns: the query is scoped to orders whose sync status this
 * integration set, and every ShipStation call is keyed by `amb-<id>`.
 */
import { NextRequest, NextResponse } from "next/server";
import { getPayload } from "payload";
import config from "@payload-config";
import { sql } from "@payloadcms/db-postgres/drizzle";

import { fetchResource } from "@/lib/shipstation/client";
import {
  MAX_SYNC_ATTEMPTS,
  SHIPSTATION_API_BASE,
  isOwnOrderKey,
  isShipstationConfigured,
  orderKeyFor,
} from "@/lib/shipstation/config";
import { pushOrderToShipstation, setSyncFields } from "@/lib/shipstation/sync";
import type { ShipstationShipment } from "@/lib/shipstation/client";
import { sendOrderNotice } from "@/lib/email/orderNotifications";

export const dynamic = "force-dynamic";

/** Bounded so one run cannot exhaust the shared 40/min budget. */
const MAX_PUSHES_PER_RUN = 15;
const MAX_SHIPMENT_CHECKS_PER_RUN = 15;

/** Give the webhook a chance before chasing a shipment ourselves. */
const SHIPMENT_CHECK_AFTER_MINUTES = 45;

export async function GET(req: NextRequest) {
  const secret = process.env.CRON_SECRET;
  if (!secret || req.headers.get("authorization") !== `Bearer ${secret}`) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  if (!isShipstationConfigured()) {
    return NextResponse.json({ ok: true, skipped: "ShipStation is not configured." });
  }

  const payload = await getPayload({ config });
  const db = (payload.db as any).drizzle;

  // ── 1. Retry pushes ─────────────────────────────────────────────────────────────────────
  //
  // Paid, not reversed, never reached ShipStation, still has attempts left. NULL sync status is
  // excluded by the IN clause, which is what keeps pre-integration orders out of the account.
  const due = await db.execute(sql`
    SELECT id
      FROM orders
     WHERE payment_status = 'captured'
       AND status NOT IN ('cancelled', 'refunded')
       AND shipstation_order_id IS NULL
       AND shipstation_sync_status IN ('pending', 'failed')
       AND COALESCE(shipstation_sync_attempts, 0) < ${MAX_SYNC_ATTEMPTS}
     ORDER BY created_at ASC
     LIMIT ${MAX_PUSHES_PER_RUN}`);

  const pushed: Record<string, number> = {};
  for (const row of due.rows ?? []) {
    // Straight to the push: `createorder` upserts on orderKey, so an order whose previous
    // response was lost is updated rather than duplicated. There used to be a key lookup here
    // first; it was removed because ShipStation ignores the orderKey filter and returned other
    // stores' orders — see the note in lib/shipstation/sync.ts.
    const outcome = await pushOrderToShipstation(payload, row.id);
    pushed[String(outcome)] = (pushed[String(outcome)] ?? 0) + 1;
  }

  // ── 2. Chase shipments the webhook missed ───────────────────────────────────────────────
  const stale = await db.execute(sql`
    SELECT id, shipstation_order_id
      FROM orders
     WHERE shipstation_sync_status = 'synced'
       AND shipstation_order_id IS NOT NULL
       AND tracking_number IS NULL
       AND status NOT IN ('cancelled', 'refunded')
       AND shipstation_synced_at < now() - (${SHIPMENT_CHECK_AFTER_MINUTES} * interval '1 minute')
     ORDER BY shipstation_synced_at ASC
     LIMIT ${MAX_SHIPMENT_CHECKS_PER_RUN}`);

  let shipmentsFound = 0;

  for (const row of stale.rows ?? []) {
    try {
      const key = orderKeyFor(row.id);
      if (!isOwnOrderKey(key)) continue;

      const res = await fetchResource<{ shipments?: ShipstationShipment[] }>(
        `${SHIPSTATION_API_BASE}/shipments?orderId=${encodeURIComponent(String(row.shipstation_order_id))}`
      );
      if (!res.ok) continue;

      const shipment = (res.data?.shipments ?? []).find(
        (s) => !s.voided && s.trackingNumber && isOwnOrderKey(s.orderKey ?? "")
      );
      if (!shipment) continue;

      // Same conditional claim as the webhook, so whichever arrives first wins and the customer
      // is emailed exactly once.
      const claim = await db.execute(sql`
        UPDATE orders
           SET carrier = ${shipment.carrierCode ?? null},
               tracking_number = ${shipment.trackingNumber ?? null},
               shipped_at = ${(shipment.shipDate ? new Date(shipment.shipDate) : new Date()).toISOString()},
               fulfillment_status = 'fulfilled'::enum_orders_fulfillment_status
         WHERE id = ${row.id}
           AND tracking_number IS NULL
         RETURNING id`);

      if ((claim.rows?.length ?? 0) === 0) continue;
      shipmentsFound += 1;

      const fresh = await payload
        .findByID({ collection: "orders", id: Number(row.id), depth: 1, overrideAccess: true })
        .catch(() => null);
      if (fresh) {
        await sendOrderNotice(fresh, payload, {
          kind: "shipped",
          trackingLink: (fresh as { trackingLink?: string | null }).trackingLink || undefined,
        }).catch((err) => console.error("ShipStation sync: shipped email failed:", err));
      }
    } catch (err) {
      console.error(`ShipStation sync: could not reconcile order ${row.id}:`, err);
    }
  }

  // ── 3. Retire orders that have exhausted their attempts ─────────────────────────────────
  // Left as 'failed' with the last error intact, but no longer retried. Flipping them to
  // 'manual' would hide the failure; leaving them queued would waste the shared rate limit
  // forever. The partial index means this costs nothing.
  const exhausted = await db.execute(sql`
    SELECT count(*)::int AS n
      FROM orders
     WHERE shipstation_sync_status = 'failed'
       AND COALESCE(shipstation_sync_attempts, 0) >= ${MAX_SYNC_ATTEMPTS}`);

  return NextResponse.json({
    ok: true,
    pushed,
    shipmentsFound,
    needingAttention: exhausted.rows?.[0]?.n ?? 0,
  });
}
