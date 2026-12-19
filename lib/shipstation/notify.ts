/**
 * Staff alerts for the cases ShipStation cannot resolve on its own.
 *
 * These go to the same address as every other staff notification in this project
 * (`ADMIN_EMAIL`, i.e. SUPPORT_EMAIL). Each one describes something a human has to act on, so
 * they link straight to the order in the admin.
 *
 * Sending is best-effort: an alert that fails must never take down the sync that raised it.
 */
import { sendTrackedEmail } from "@/lib/email/sendTrackedEmail";
import { emailLayout, emailHeading, emailParagraph, emailButton, ADMIN_EMAIL } from "@/lib/email/layout";
import { escapeHtml } from "@/lib/email/escapeHtml";
import { BRAND_NAME, adminOrderUrl } from "./config";

export type StaffAlert =
  | { kind: "manual_required"; orderId: string | number; orderNumber: string; reason: string }
  | { kind: "cancel_too_late"; orderId: string | number; orderNumber: string; reason: string; trackingNumber?: string }
  | { kind: "cancel_failed"; orderId: string | number; orderNumber: string; reason: string };

const HEADLINES: Record<StaffAlert["kind"], string> = {
  manual_required: "Order needs manual fulfilment",
  cancel_too_late: "Order cancelled after it shipped",
  cancel_failed: "Could not cancel order in ShipStation",
};

const LEAD: Record<StaffAlert["kind"], string> = {
  manual_required:
    "This paid order was not sent to ShipStation and will not be retried. Fulfil it manually, or correct the address and tick “Send to ShipStation again” on the order.",
  cancel_too_late:
    "The package had already shipped, so the ShipStation order was left alone. If the shipment needs stopping, contact the carrier directly.",
  cancel_failed:
    "The cancellation request to ShipStation failed. Check the order there and cancel it by hand if it is still open.",
};

export async function sendStaffAlert(alert: StaffAlert): Promise<void> {
  try {
    if (!ADMIN_EMAIL) {
      // sendTrackedEmail would log this too, but naming the cause here makes it findable.
      console.error(
        `ShipStation staff alert (${alert.kind}) for order ${alert.orderNumber} not sent: SUPPORT_EMAIL is unset.`
      );
      return;
    }

    const subject = `[${BRAND_NAME}] ${HEADLINES[alert.kind]} — order #${alert.orderNumber}`;

    const tracking =
      "trackingNumber" in alert && alert.trackingNumber
        ? emailParagraph(`Tracking number: ${escapeHtml(alert.trackingNumber)}`)
        : "";

    const html = emailLayout({
      title: subject,
      bodyHtml: `
        ${emailHeading(HEADLINES[alert.kind])}
        ${emailParagraph(`Order <strong>#${escapeHtml(alert.orderNumber)}</strong>`)}
        ${emailParagraph(escapeHtml(alert.reason))}
        ${tracking}
        ${emailParagraph(LEAD[alert.kind], { muted: true, mb: 32 })}
        ${emailButton({ label: "Open the order", href: adminOrderUrl(alert.orderId) })}
      `,
    });

    await sendTrackedEmail({ to: ADMIN_EMAIL, subject, html });
  } catch (err) {
    console.error(`ShipStation staff alert (${alert.kind}) failed to send:`, err);
  }
}
