/**
 * Creates ONE clearly-labelled test order and marks it paid, to prove the ShipStation push
 * works end to end. Then deletes it again.
 *
 * This writes to whatever database DATABASE_URI points at — which, in this project, is
 * production. It is therefore gated behind explicit flags and prints the host before acting.
 *
 * NO EMAIL IS SENT. The order has no guestEmail and no owner, so resolveRecipientEmail()
 * returns null and sendOrderNotice() returns before reaching Resend. The admin BCC rides on
 * that same send, so staff get nothing either. paymentMethod is 'stripe', so the
 * manual-payment create email never fires.
 *
 * NO STOCK IS RESERVED. Reservation lives in the checkout action, not in the collection hooks,
 * and this goes through payload.create directly.
 *
 *   plan    : tsx scripts/shipstation/test-order.ts
 *   create  : tsx scripts/shipstation/test-order.ts --execute --i-understand-this-writes-to-the-database
 *   clean up: tsx scripts/shipstation/test-order.ts --delete <orderId> --i-understand-this-writes-to-the-database
 */
import { config as loadEnv } from "dotenv";
loadEnv({ path: ".env" });
loadEnv({ path: ".env.local", override: true });

/**
 * --no-email: make it IMPOSSIBLE for this run to send mail, rather than relying on the order
 * having no customer attached.
 *
 * Giving the order no recipient stops the customer emails, but it does NOT stop staff alerts:
 * those go straight to ADMIN_EMAIL, and a failure path (a rejected ShipStation cancel, an
 * address that needs manual handling) will raise one. A previous run sent exactly such an alert
 * when a cancel failed.
 *
 * ADMIN_EMAIL is `process.env.SUPPORT_EMAIL ?? ""`, read once at module load, and
 * sendTrackedEmail refuses to send when every recipient is blank — it records the attempt in
 * email-logs instead. Clearing the variable here, BEFORE the dynamic imports below pull those
 * modules in, closes the staff path too. RESEND_API_KEY is cleared as a second line of defence:
 * with no key nothing can reach Resend even if a send were attempted.
 */
const NO_EMAIL = process.argv.includes("--no-email");
if (NO_EMAIL) {
  delete process.env.SUPPORT_EMAIL;
  delete process.env.ADMIN_BCC_EMAIL;
  delete process.env.RESEND_API_KEY;
}

// Dynamic imports, for the reason scripts/seed.ts documents: this file is ESM, where static
// imports are hoisted above the dotenv calls, so payload.config's PAYLOAD_SECRET check would
// run before the env is loaded and throw.
const { getPayload } = await import("payload");
const { default: config } = await import("../../payload.config");

const EXECUTE = process.argv.includes("--execute");
const ACK = process.argv.includes("--i-understand-this-writes-to-the-database");
const deleteIdx = process.argv.indexOf("--delete");
const DELETE_ID = deleteIdx !== -1 ? process.argv[deleteIdx + 1] : null;

const STAMP = new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14);
const ORDER_NUMBER = `TEST-SS-${STAMP}`;

const TEST_MARKER =
  "AUTOMATED INTEGRATION TEST ORDER — NOT A REAL CUSTOMER. Do not ship. Delete after verification.";

async function main() {
  const payload = await getPayload({ config });

  let host = "(unknown)";
  try {
    host = new URL(process.env.DATABASE_URI ?? "").hostname;
  } catch {
    /* leave as-is */
  }
  console.log(`\n  database host : ${host}`);
  console.log(
    `  email         : ${
      NO_EMAIL
        ? "DISABLED — SUPPORT_EMAIL and RESEND_API_KEY cleared for this process"
        : "ENABLED (pass --no-email to suppress staff alerts too)"
    }`
  );

  // ── delete ────────────────────────────────────────────────────────────────────────────
  if (DELETE_ID) {
    if (!ACK) {
      console.log("  refusing: --delete needs --i-understand-this-writes-to-the-database\n");
      return;
    }
    const order: any = await payload
      .findByID({ collection: "orders", id: Number(DELETE_ID), overrideAccess: true })
      .catch(() => null);
    if (!order) {
      console.log(`  order ${DELETE_ID} not found — nothing to delete.\n`);
      return;
    }
    // Refuse to delete anything that is not unmistakably one of ours.
    if (order.customerNote !== TEST_MARKER || !String(order.orderNumber ?? "").startsWith("TEST-SS-")) {
      console.log(
        `  REFUSING: order ${DELETE_ID} (#${order.orderNumber}) is not a test order created by this script.\n`
      );
      return;
    }
    await payload.delete({ collection: "orders", id: Number(DELETE_ID), overrideAccess: true });
    console.log(`  deleted test order ${DELETE_ID} (#${order.orderNumber}).\n`);
    return;
  }

  // ── create ────────────────────────────────────────────────────────────────────────────
  const products = await payload.find({
    collection: "products",
    where: { and: [{ status: { equals: "active" } }, { isVisible: { equals: true } }] },
    limit: 1,
    depth: 0,
    overrideAccess: true,
  });
  const product: any = products.docs[0];
  if (!product) {
    console.log("  no active product found — cannot build a line item.\n");
    return;
  }
  const variant = (product.variants ?? [])[0];
  const unitPrice = variant ? variant.price : product.price;

  console.log(`  order number  : ${ORDER_NUMBER}`);
  console.log(`  product       : ${product.name} (${variant ? variant.sku : product.sku})`);
  console.log(`  recipient     : NONE — no guestEmail, no owner, so no email can be sent`);
  console.log(`  total         : $${unitPrice}`);

  if (!EXECUTE || !ACK) {
    console.log(
      "\n  PLAN ONLY. Add --execute --i-understand-this-writes-to-the-database to create it.\n"
    );
    return;
  }

  const created: any = await payload.create({
    collection: "orders",
    overrideAccess: true,
    data: {
      orderNumber: ORDER_NUMBER,
      customerFirstName: "TEST ORDER",
      customerLastName: "DO NOT SHIP",
      customerPhone: "+15555550100",
      items: [
        {
          product: product.id,
          variant: variant ? variant.sku : null,
          variantTitle: variant
            ? ((variant.options ?? []).map((o: any) => o.value).filter(Boolean)[0] ?? null)
            : null,
          price: unitPrice,
          quantity: 1,
        },
      ],
      shippingAddress: {
        line1: "1 Test Street",
        line2: "DO NOT SHIP - INTEGRATION TEST",
        city: "Austin",
        state: "TX",
        postalCode: "78701",
        country: "US",
      },
      billingAddress: {
        line1: "1 Test Street",
        line2: "DO NOT SHIP - INTEGRATION TEST",
        city: "Austin",
        state: "TX",
        postalCode: "78701",
        country: "US",
      },
      status: "pending",
      paymentStatus: "unpaid",
      fulfillmentStatus: "unfulfilled",
      subtotal: unitPrice,
      discountTotal: 0,
      shippingTotal: 0,
      taxTotal: 0,
      feeTotal: 0,
      total: unitPrice,
      shippingMethod: "TEST - do not ship",
      paymentMethod: "stripe",
      orderSource: "shipstation-integration-test",
      isFinalized: false,
      shipstationSyncStatus: "pending",
      customerNote: TEST_MARKER,
    } as never,
  });

  console.log(`\n  created order id=${created.id}, syncStatus=${created.shipstationSyncStatus}`);
  console.log("  marking paid — this fires finalizeOrder and the ShipStation push...");

  await payload.update({
    collection: "orders",
    id: created.id,
    data: { paymentStatus: "captured", status: "paid" } as never,
    overrideAccess: true,
  });

  // Mirror what the real payment paths do: push only after the update has committed. Doing it
  // inside the order hook deadlocks against the row lock that hook's own transaction holds.
  const { pushOrderToShipstationAfterCommit } = await import("../../lib/orders/lifecycle");
  await pushOrderToShipstationAfterCommit(payload, created.id);

  // The sync columns are written by raw SQL, so the update's return value is stale.
  const fresh: any = await payload.findByID({
    collection: "orders",
    id: created.id,
    overrideAccess: true,
  });

  console.log("\n  result:");
  console.log(`    paymentStatus         : ${fresh.paymentStatus}`);
  console.log(`    shipstationSyncStatus : ${fresh.shipstationSyncStatus}`);
  console.log(`    shipstationOrderId    : ${fresh.shipstationOrderId || "(none)"}`);
  console.log(`    syncAttempts          : ${fresh.shipstationSyncAttempts}`);
  console.log(`    syncError             : ${fresh.shipstationSyncError || "(none)"}`);
  console.log(`\n  CLEAN UP WITH:`);
  console.log(
    `    tsx scripts/shipstation/test-order.ts --delete ${created.id} --i-understand-this-writes-to-the-database\n`
  );
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error("FAILED:", err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
