/**
 * Which payment methods exist, and which of them a customer may actually use.
 *
 * This lives here rather than in `checkout/actions.ts` because that file carries the
 * "use server" directive, and Next requires every export of a "use server" module to be an
 * async function. A constant or a type guard exported from there is a build error, not a
 * runtime one — the whole checkout route fails to compile.
 */

/** Every value the `paymentMethod` column accepts. Staff set the non-customer ones by hand. */
export type PaymentMethodOption =
  | "stripe"
  | "zelle"
  | "venmo"
  | "cashapp"
  | "amex"
  | "circoflows"
  | "stripe_link";

/**
 * The only payment methods a customer may place an order with.
 *
 * The other values stay in the union because staff still set them by hand in the admin panel
 * on orders taken off-site (an Amex link, a CircoFlows card, a Stripe payment link). They are
 * simply not something the public checkout may choose.
 *
 * This list is the authority, not the radio buttons in CheckoutClient. Hiding an option in the
 * UI changes nothing on its own: `createPayloadOrder` is a Server Action, so anyone can call it
 * directly with whatever `paymentMethod` they like. Both places must be edited to add a method,
 * and this one is what actually decides.
 */
export const CUSTOMER_SELECTABLE_PAYMENT_METHODS = [
  "zelle",
] as const satisfies readonly PaymentMethodOption[];

export function isCustomerSelectablePaymentMethod(value: unknown): value is PaymentMethodOption {
  return (CUSTOMER_SELECTABLE_PAYMENT_METHODS as readonly string[]).includes(value as string);
}
