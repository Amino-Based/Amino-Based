import type { Payload } from "payload";
import { sql } from "@payloadcms/db-postgres/drizzle";
import { releaseStock, stockLinesFromOrder } from "./inventory";
import { releaseCouponUsage } from "./coupons";
import { trackAffiliateConversion } from "@/lib/affiliate/trackConversion";
import {
  cancelOrderInShipstation,
  pushOrderToShipstation,
  resendCancelledOrder,
  setSyncFields,
} from "@/lib/shipstation/sync";

const dbOf = (payload: Payload) => (payload.db as any).drizzle;

const idOf = (v: any) => (v && typeof v === "object" ? v.id : v);

/**
 * Runs once when an order's payment is confirmed, whichever path confirmed it (Stripe webhook,
 * client-side sync, or an admin marking it paid). The claim is a single atomic UPDATE, so two
 * paths racing — or an admin re-saving the order — can never run the side effects twice.
 * Side effects: affiliate attribution (conversions only count once an order is actually paid).
 */
export async function finalizeOrder(payload: Payload, order: any): Promise<boolean> {
  const claim = await dbOf(payload).execute(sql`
    UPDATE orders SET is_finalized = true
    WHERE id = ${order.id} AND (is_finalized IS NOT TRUE)
    RETURNING id`);
  if ((claim.rows?.length ?? 0) === 0) return false;

  await trackAffiliateConversion({
    payload,
    orderId: order.id,
    orderSubtotal: Number(order.subtotal) || 0,
    orderDiscount: Number(order.discountTotal) || 0,
    couponCode: order.couponCode,
    customerEmail: order.guestEmail,
    customerUserId: idOf(order.owner),
  }).catch((err) => console.error("Affiliate conversion tracking failed:", err));

  return true;
}

/** Undoes what an order consumed when it is cancelled or refunded: stock, coupon use, commissions. */
export async function reverseOrder(payload: Payload, order: any, reason: "order_cancelled" | "order_refunded"): Promise<void> {
  const db = dbOf(payload);

  await releaseStock(payload, stockLinesFromOrder(order)).catch((err) =>
    console.error(`Failed to release stock for order ${order.id}:`, err)
  );

  if (order.couponCode) {
    await releaseCouponUsage(payload, String(order.couponCode), Number(order.discountTotal) || 0).catch((err) =>
      console.error(`Failed to release coupon for order ${order.id}:`, err)
    );
  }

  // Reverse any commission earned on this order and take it back out of the affiliate's totals.
  const conversions = await payload
    .find({
      collection: "affiliate-conversions",
      where: { order: { equals: order.id }, status: { in: ["pending", "approved"] } },
      limit: 20,
      depth: 0,
      overrideAccess: true,
    })
    .catch(() => null);

  for (const conv of conversions?.docs ?? []) {
    const amount = Number(conv.commissionAmount) || 0;
    const eligible = Number(conv.eligibleSubtotal) || 0;
    const wasPending = conv.status === "pending";
    await db
      .execute(sql`
        UPDATE affiliate_conversions
        SET status = 'reversed', reversed_at = now(), reversed_reason = ${reason}
        WHERE id = ${conv.id} AND status IN ('pending', 'approved')`)
      .catch((err: unknown) => console.error("Failed to reverse conversion:", err));
    await db
      .execute(
        wasPending
          ? sql`UPDATE affiliates SET
                total_commission_pending = GREATEST(COALESCE(total_commission_pending, 0) - ${amount}, 0),
                total_revenue = GREATEST(COALESCE(total_revenue, 0) - ${eligible}, 0)
                WHERE id = ${idOf(conv.affiliate)}`
          : sql`UPDATE affiliates SET
                total_commission_approved = GREATEST(COALESCE(total_commission_approved, 0) - ${amount}, 0),
                total_revenue = GREATEST(COALESCE(total_revenue, 0) - ${eligible}, 0)
                WHERE id = ${idOf(conv.affiliate)}`
      )
      .catch((err: unknown) => console.error("Failed to adjust affiliate totals:", err));
  }
}

/** Orders `afterChange` entry point: reacts to payment confirmation and to cancel/refund. */
export async function handleOrderLifecycle(args: {
  doc: any;
  previousDoc?: any;
  operation: "create" | "update";
  payload: Payload;
}): Promise<void> {
  const { doc, previousDoc, operation, payload } = args;
  if (operation !== "update" || !previousDoc) return;

  // Nothing is done here on payment capture, deliberately.
  //
  // afterChange runs inside Payload's transaction, which already holds a lock on this order's
  // row. Anything that touches that row on a different connection — which is what
  // `payload.db.drizzle` is — waits for a lock its own caller is holding, until Postgres
  // cancels the statement (57014). That is not a theory: `finalizeOrder` used to run here and
  // had NEVER succeeded on a single order. Four captured orders, zero finalized, zero affiliate
  // conversions ever created.
  //
  // Both side effects therefore run after the caller's update has committed:
  //   · finalizeOrder          -> finalizeOrderAfterCommit
  //   · the ShipStation push   -> pushOrderToShipstationAfterCommit
  //
  // Both are called from the three paths that mark an order paid. An order that somehow misses
  // them (an admin editing paymentStatus by hand) is still picked up by the 30-minute sync job,
  // because checkout already stamped it 'pending'.

  const wasReversed = previousDoc.status === "cancelled" || previousDoc.status === "refunded";
  if (!wasReversed && (doc.status === "cancelled" || doc.status === "refunded")) {
    await reverseOrder(payload, doc, doc.status === "refunded" ? "order_refunded" : "order_cancelled");
    await cancelOrderInShipstation(
      payload,
      {
        id: doc.id,
        orderNumber: doc.orderNumber,
        shipstationOrderId: doc.shipstationOrderId,
        shipstationSyncStatus: doc.shipstationSyncStatus,
        shippedAt: doc.shippedAt,
        trackingNumber: doc.trackingNumber,
      },
      doc.status === "refunded" ? "order_refunded" : "order_cancelled"
    );
  }

  // An operator ticked "Send to ShipStation again". Only the intent is recorded here, for the
  // same transaction reason as above: the sync job picks it up within 30 minutes, and the admin
  // save returns immediately instead of waiting on ShipStation.
  if (doc.shipstationRetry && !previousDoc.shipstationRetry) {
    await setSyncFields(payload, doc.id, {
      status: doc.shipstationSyncStatus === "cancelled" ? "cancelled" : "pending",
      error: null,
      clearRetry: true,
    });
  }
}

/**
 * Everything that must happen once an order's payment update has COMMITTED.
 *
 * Call this from the payment paths, never from inside a hook — see the note in
 * handleOrderLifecycle for why running either of these inside the transaction deadlocks.
 *
 * `finalizeOrder` runs first and is still exactly-once: its atomic `is_finalized` claim decides
 * that, so calling this twice for the same order attributes one conversion, not two.
 *
 * Everything is swallowed. A ShipStation outage, or a failure to attribute a commission, must
 * not turn a successful payment into a failed request.
 */
export async function pushOrderToShipstationAfterCommit(
  payload: Payload,
  orderId: string | number
): Promise<void> {
  try {
    const order = await payload
      .findByID({
        collection: "orders",
        id: (isNaN(Number(orderId)) ? orderId : Number(orderId)) as never,
        depth: 0,
        overrideAccess: true,
      })
      .catch(() => null);

    if (order && (order as { paymentStatus?: string }).paymentStatus === "captured") {
      await finalizeOrder(payload, order).catch((err) =>
        console.error(`finalizeOrder failed after commit for order ${orderId}:`, err)
      );
    }
  } catch (err) {
    console.error(`finalizeOrder lookup failed after commit for order ${orderId}:`, err);
  }

  try {
    await pushOrderToShipstation(payload, orderId);
  } catch (err) {
    console.error(`ShipStation push failed after commit for order ${orderId}:`, err);
  }
}
