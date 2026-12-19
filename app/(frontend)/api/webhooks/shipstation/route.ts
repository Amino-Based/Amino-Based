/**
 * ShipStation SHIP_NOTIFY webhook.
 *
 * ShipStation posts a tiny envelope — `{ resource_url, resource_type }` — and the shipment itself
 * must be fetched from that URL. Three things are therefore checked before anything is written:
 *
 *   1. The query token matches the HMAC of our API secret. V1 webhooks have no signature header,
 *      so the URL is the only proof of origin.
 *   2. `resource_url` is on ssapi.shipstation.com over https. Fetching an attacker-supplied URL
 *      from inside our network would be a straightforward SSRF.
 *   3. Every shipment's orderKey belongs to this store. The account is shared with sibling
 *      stores, and a stray notification must not write tracking onto one of our orders.
 *
 * Always answers 200 once the token is valid, even when individual shipments are ignored:
 * ShipStation retries non-2xx for a long time, and a retry cannot fix a shipment that is not ours.
 */
import { NextRequest, NextResponse } from "next/server";
import { getPayload } from "payload";
import config from "@payload-config";
import { sql } from "@payloadcms/db-postgres/drizzle";

import { fetchResource } from "@/lib/shipstation/client";
import { getShipstationCredentials, isOwnOrderKey, ORDER_KEY_PREFIX } from "@/lib/shipstation/config";
import { deriveWebhookToken, tokenMatches } from "@/lib/shipstation/webhookToken";
import type { ShipstationShipment } from "@/lib/shipstation/client";
import { sendOrderNotice } from "@/lib/email/orderNotifications";

export const dynamic = "force-dynamic";

/** `amb-7013` and `amb-7013-r4455201` both belong to order 7013. */
function orderIdFromKey(orderKey: string): string | null {
  const rest = orderKey.slice(ORDER_KEY_PREFIX.length + 1);
  const id = rest.split("-r")[0];
  return /^\d+$/.test(id) ? id : null;
}

export async function POST(req: NextRequest) {
  const creds = getShipstationCredentials();
  if (!creds) {
    // Unconfigured: accept and drop, rather than letting ShipStation retry for days.
    return NextResponse.json({ ok: true, ignored: "not configured" });
  }

  if (!tokenMatches(deriveWebhookToken(creds.apiSecret), req.nextUrl.searchParams.get("token"))) {
    return NextResponse.json({ error: "Invalid token" }, { status: 401 });
  }

  let body: { resource_url?: string; resource_type?: string };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  if (!body.resource_url) {
    return NextResponse.json({ ok: true, ignored: "no resource_url" });
  }

  // fetchResource re-validates the host; this is not the only guard, by design.
  const fetched = await fetchResource<{ shipments?: ShipstationShipment[] }>(body.resource_url);
  if (!fetched.ok) {
    console.error("ShipStation webhook: could not fetch resource:", fetched.error);
    // Retryable causes (429/5xx/timeout) deserve a retry; a bad host never will.
    return fetched.retryable
      ? NextResponse.json({ error: "Upstream fetch failed" }, { status: 503 })
      : NextResponse.json({ ok: true, ignored: "resource rejected" });
  }

  const shipments = fetched.data?.shipments ?? [];
  const payload = await getPayload({ config });
  const db = (payload.db as any).drizzle;

  let applied = 0;

  for (const shipment of shipments) {
    try {
      if (shipment.voided) continue; // a voided label is not a shipment
      const key = shipment.orderKey ?? "";
      if (!isOwnOrderKey(key)) continue; // belongs to a sibling store

      const orderId = orderIdFromKey(key);
      if (!orderId) continue;

      const carrier = shipment.carrierCode ?? null;
      const trackingNumber = shipment.trackingNumber ?? null;
      const shipDate = shipment.shipDate ? new Date(shipment.shipDate) : new Date();

      // Claim the shipment the same way the push is claimed: only a row that has not already
      // recorded a tracking number is updated, so a duplicate notification writes nothing and —
      // crucially — cannot send the customer a second shipped email.
      const claim = await db.execute(sql`
        UPDATE orders
           SET carrier = ${carrier},
               tracking_number = ${trackingNumber},
               shipped_at = ${shipDate.toISOString()},
               fulfillment_status = 'fulfilled'::enum_orders_fulfillment_status,
               shipstation_sync_status = 'synced'::enum_orders_shipstation_sync_status
         WHERE id = ${orderId}
           AND tracking_number IS DISTINCT FROM ${trackingNumber}
         RETURNING id, order_number, guest_email, owner_id, tracking_link`);

      if ((claim.rows?.length ?? 0) === 0) continue; // already recorded
      applied += 1;

      // Email the customer exactly once, reusing the project's existing "shipped" notice so the
      // branding and copy stay in one place. The order doc is re-read so the notice sees the
      // tracking fields that were just written.
      const fresh = await payload
        .findByID({ collection: "orders", id: Number(orderId), depth: 1, overrideAccess: true })
        .catch(() => null);

      if (fresh) {
        // Prefer a tracking URL an operator already entered; otherwise let the template fall
        // back to showing carrier + number as text. No carrier tracking URL is fabricated —
        // a wrong link is worse than none.
        const trackingLink = (fresh as { trackingLink?: string | null }).trackingLink || undefined;

        await sendOrderNotice(fresh, payload, { kind: "shipped", trackingLink }).catch((err) =>
          console.error("ShipStation webhook: shipped email failed:", err)
        );
      }
    } catch (err) {
      console.error("ShipStation webhook: shipment could not be applied:", err);
      // Keep going: one bad shipment must not drop the rest of the batch.
    }
  }

  return NextResponse.json({ ok: true, shipments: shipments.length, applied });
}
