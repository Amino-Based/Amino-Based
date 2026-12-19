/**
 * Pushing orders to ShipStation, and cancelling them again.
 *
 * Three rules shape everything here:
 *
 *  1. **Never break the caller.** Every entry point is called from a payment path — the Stripe
 *     webhook, the admin "Mark as paid" button, the order hooks. A ShipStation outage must not
 *     fail a payment or a checkout, so nothing here throws; failures are recorded on the order.
 *  2. **Never push twice.** The push is claimed with a single conditional UPDATE, the same
 *     pattern `finalizeOrder` uses for affiliate attribution. Two concurrent callers race on one
 *     row and exactly one wins.
 *  3. **Never touch another store's orders.** This account is shared. Every mutating call is
 *     guarded by `isOwnOrderKey`.
 */
import type { Payload } from "payload";
import { sql } from "@payloadcms/db-postgres/drizzle";

import { cancelOrder, createOrder, getOrderByKey } from "./client";
import {
  MAX_SYNC_ATTEMPTS,
  getShipstationCredentials,
  isOwnOrderKey,
  isShipstationConfigured,
  orderKeyFor,
  resendOrderKeyFor,
} from "./config";
import { buildCreateOrderPayload, checkShippable, type OrderLike } from "./orderPayload";
import { sendStaffAlert } from "./notify";

const dbOf = (payload: Payload) => (payload.db as any).drizzle;

export type SyncStatus = "pending" | "synced" | "failed" | "manual" | "skipped" | "cancelled";

/**
 * Write sync bookkeeping straight through SQL rather than payload.update().
 *
 * Deliberate: these columns carry `access.update: () => false` so the admin form cannot clobber
 * them, and going through the document layer would also re-fire the order hooks — including the
 * one that called us.
 */
async function setSyncFields(
  payload: Payload,
  orderId: string | number,
  fields: {
    status?: SyncStatus;
    shipstationOrderId?: string | null;
    error?: string | null;
    incrementAttempts?: boolean;
    syncedAt?: Date | null;
    clearRetry?: boolean;
  }
): Promise<void> {
  const sets: ReturnType<typeof sql>[] = [];
  if (fields.status !== undefined) sets.push(sql`shipstation_sync_status = ${fields.status}::enum_orders_shipstation_sync_status`);
  if (fields.shipstationOrderId !== undefined) sets.push(sql`shipstation_order_id = ${fields.shipstationOrderId}`);
  if (fields.error !== undefined) sets.push(sql`shipstation_sync_error = ${fields.error ? String(fields.error).slice(0, 1000) : null}`);
  if (fields.incrementAttempts) sets.push(sql`shipstation_sync_attempts = COALESCE(shipstation_sync_attempts, 0) + 1`);
  if (fields.syncedAt !== undefined) sets.push(sql`shipstation_synced_at = ${fields.syncedAt ? fields.syncedAt.toISOString() : null}`);
  if (fields.clearRetry) sets.push(sql`shipstation_retry = false`);
  if (sets.length === 0) return;

  const assignments = sets.reduce((acc, piece, i) => (i === 0 ? piece : sql`${acc}, ${piece}`));
  await dbOf(payload)
    .execute(sql`UPDATE orders SET ${assignments} WHERE id = ${orderId}`)
    .catch((err: unknown) => {
      console.error(`ShipStation: could not record sync state for order ${orderId}:`, err);
    });
}

/** Stamp a brand-new order so the sync job will consider it. Never applied to historical rows. */
export async function markOrderPendingSync(payload: Payload, orderId: string | number): Promise<void> {
  await setSyncFields(payload, orderId, { status: "pending", incrementAttempts: false });
}

/**
 * Claim the right to push this order, atomically.
 *
 * Returns false when another caller already holds the claim or the order is in a state that
 * must not be pushed. The condition is the whole safety mechanism: a row can leave 'pending' or
 * 'failed' exactly once per claim, so the Stripe webhook and the sync job racing on the same
 * order produce one ShipStation order, not two.
 */
async function claimForPush(payload: Payload, orderId: string | number): Promise<boolean> {
  const claim = await dbOf(payload).execute(sql`
    UPDATE orders
       SET shipstation_sync_status = 'pending'::enum_orders_shipstation_sync_status,
           shipstation_retry = false
     WHERE id = ${orderId}
       AND payment_status = 'captured'
       AND status NOT IN ('cancelled', 'refunded')
       AND shipstation_order_id IS NULL
       AND shipstation_sync_status IN ('pending', 'failed')
       AND COALESCE(shipstation_sync_attempts, 0) < ${MAX_SYNC_ATTEMPTS}
     RETURNING id`);
  return (claim.rows?.length ?? 0) > 0;
}

/** Load the fields the payload builder needs, with relationships resolved one level. */
async function loadOrder(payload: Payload, orderId: string | number): Promise<OrderLike | null> {
  const id = (isNaN(Number(orderId)) ? orderId : Number(orderId)) as never;
  return (await payload
    .findByID({ collection: "orders", id, depth: 1, overrideAccess: true })
    .catch(() => null)) as OrderLike | null;
}

/**
 * Push one paid order. Safe to call repeatedly and from several places at once.
 *
 * Returns a short outcome for logging. Never throws.
 */
export async function pushOrderToShipstation(
  payload: Payload,
  orderId: string | number
): Promise<"synced" | "skipped" | "manual" | "failed" | "not-claimed"> {
  try {
    if (!isShipstationConfigured()) {
      // Unconfigured is not a failure: the integration is simply off in this environment.
      return "skipped";
    }
    const creds = getShipstationCredentials()!;

    if (!(await claimForPush(payload, orderId))) return "not-claimed";

    const order = await loadOrder(payload, orderId);
    if (!order) {
      await setSyncFields(payload, orderId, {
        status: "failed",
        error: "Order disappeared before it could be pushed.",
        incrementAttempts: true,
      });
      return "failed";
    }

    const unshippable = checkShippable(order);
    if (unshippable) {
      // A human decision, not a retry: mark it and tell staff once.
      await setSyncFields(payload, orderId, { status: "manual", error: unshippable.reason });
      await sendStaffAlert({
        kind: "manual_required",
        orderId,
        orderNumber: order.orderNumber ?? String(orderId),
        reason: unshippable.reason,
      });
      return "manual";
    }

    const result = await createOrder(buildCreateOrderPayload(order, creds.storeId));

    if (!result.ok) {
      await setSyncFields(payload, orderId, {
        status: "failed",
        error: result.error,
        incrementAttempts: true,
      });
      return "failed";
    }

    await setSyncFields(payload, orderId, {
      status: "synced",
      shipstationOrderId: String(result.data.orderId),
      error: null,
      incrementAttempts: true,
      syncedAt: new Date(),
    });
    return "synced";
  } catch (err) {
    // Rule 1: this function is called from payment paths and must never throw into them.
    console.error(`ShipStation push failed unexpectedly for order ${orderId}:`, err);
    await setSyncFields(payload, orderId, {
      status: "failed",
      error: err instanceof Error ? err.message : String(err),
      incrementAttempts: true,
    }).catch(() => {});
    return "failed";
  }
}

/**
 * Cancel an order in ShipStation after a refund or cancellation here.
 *
 * If it has already shipped there is nothing to cancel — the package is in the carrier's hands —
 * so staff are told instead, because that needs a human to chase.
 */
export async function cancelOrderInShipstation(
  payload: Payload,
  order: {
    id: string | number;
    orderNumber?: string | null;
    shipstationOrderId?: string | null;
    shipstationSyncStatus?: string | null;
    shippedAt?: string | null;
    trackingNumber?: string | null;
  },
  reason: "order_cancelled" | "order_refunded"
): Promise<void> {
  try {
    if (!isShipstationConfigured()) return;
    if (!order.shipstationOrderId) return; // never reached ShipStation; nothing to undo
    if (order.shipstationSyncStatus === "cancelled") return; // already done

    const key = orderKeyFor(order.id);
    if (!isOwnOrderKey(key)) return; // unreachable by construction, but this mutates a shared account

    if (order.shippedAt || order.trackingNumber) {
      await setSyncFields(payload, order.id, {
        error: "Already shipped when the order was cancelled/refunded — not cancelled in ShipStation.",
      });
      await sendStaffAlert({
        kind: "cancel_too_late",
        orderId: order.id,
        orderNumber: order.orderNumber ?? String(order.id),
        reason:
          reason === "order_refunded"
            ? "Order was refunded after it shipped."
            : "Order was cancelled after it shipped.",
        trackingNumber: order.trackingNumber ?? undefined,
      });
      return;
    }

    // createorder validates the whole order even for a cancellation, so the full payload is
    // rebuilt from the stored order rather than sending a three-field patch.
    const creds = getShipstationCredentials();
    const full = await loadOrder(payload, order.id);
    if (!creds || !full) {
      await setSyncFields(payload, order.id, {
        error: "Could not rebuild the order payload to cancel it in ShipStation.",
      });
      return;
    }

    const result = await cancelOrder(
      order.shipstationOrderId,
      key,
      buildCreateOrderPayload(full, creds.storeId)
    );
    if (!result.ok) {
      await setSyncFields(payload, order.id, { error: `Cancel failed: ${result.error}` });
      await sendStaffAlert({
        kind: "cancel_failed",
        orderId: order.id,
        orderNumber: order.orderNumber ?? String(order.id),
        reason: result.error,
      });
      return;
    }

    await setSyncFields(payload, order.id, { status: "cancelled", error: null });
  } catch (err) {
    console.error(`ShipStation cancel failed for order ${order.id}:`, err);
  }
}

/**
 * Re-send an order that was cancelled in ShipStation.
 *
 * A cancelled ShipStation order cannot be revived and its key cannot be reused, so this goes out
 * under `amb-<id>-r<old shipstation id>`. DELETE is never used.
 */
export async function resendCancelledOrder(
  payload: Payload,
  orderId: string | number
): Promise<"synced" | "failed" | "skipped"> {
  try {
    if (!isShipstationConfigured()) return "skipped";
    const creds = getShipstationCredentials()!;

    const order = await loadOrder(payload, orderId);
    if (!order) return "failed";

    const previousId = (order as { shipstationOrderId?: string | null }).shipstationOrderId;
    if (!previousId) return "failed";

    const payloadBody = buildCreateOrderPayload(order, creds.storeId);
    payloadBody.orderKey = resendOrderKeyFor(orderId, previousId);

    const result = await createOrder(payloadBody);
    if (!result.ok) {
      await setSyncFields(payload, orderId, {
        status: "failed",
        error: result.error,
        incrementAttempts: true,
        clearRetry: true,
      });
      return "failed";
    }

    await setSyncFields(payload, orderId, {
      status: "synced",
      shipstationOrderId: String(result.data.orderId),
      error: null,
      incrementAttempts: true,
      syncedAt: new Date(),
      clearRetry: true,
    });
    return "synced";
  } catch (err) {
    console.error(`ShipStation re-send failed for order ${orderId}:`, err);
    return "failed";
  }
}

/**
 * Reconciliation by order key was REMOVED, deliberately.
 *
 * It looked up `GET /orders?orderKey=amb-<id>` and trusted the first result. ShipStation ignores
 * that parameter: probing it returned all 368 orders on the shared account regardless of the key,
 * led by `hbc-79` from a sibling store — and a key that cannot exist returned exactly the same
 * list. The function would therefore have stamped another store's ShipStation id onto an Amino
 * Based order, and the sync job called it before every retry.
 *
 * Nothing replaces it, because nothing needs to: `createorder` upserts on `orderKey`, so pushing
 * an order whose response was lost updates the existing ShipStation order instead of creating a
 * second one. That upsert is the duplicate defence; the lookup was redundant as well as unsafe.
 *
 * If a key lookup is ever needed again, filter the response for an exact `orderKey` match and
 * page through the results — do not assume the API filtered.
 */

export { setSyncFields };
