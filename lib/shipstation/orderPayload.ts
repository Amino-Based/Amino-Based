/**
 * Turns an Amino Based order into a ShipStation V1 createorder payload.
 *
 * Kept free of Payload and network imports so it can be unit-tested on a plain object.
 */
import { BRAND_NAME, isDomesticCountry, orderKeyFor } from "./config";

type Address = {
  line1?: string | null;
  line2?: string | null;
  city?: string | null;
  state?: string | null;
  postalCode?: string | null;
  country?: string | null;
};

export type OrderLike = {
  id: string | number;
  orderNumber?: string | null;
  createdAt?: string | null;
  guestEmail?: string | null;
  owner?: { email?: string | null } | string | number | null;
  customerFirstName?: string | null;
  customerLastName?: string | null;
  customerPhone?: string | null;
  customerNote?: string | null;
  shippingMethod?: string | null;
  shippingAddress?: Address | null;
  billingAddress?: Address | null;
  subtotal?: number | null;
  shippingTotal?: number | null;
  taxTotal?: number | null;
  total?: number | null;
  items?: Array<{
    variant?: string | null;
    variantTitle?: string | null;
    price?: number | null;
    quantity?: number | null;
    productSnapshot?: { name?: string | null; sku?: string | null } | null;
    product?: { name?: string | null; sku?: string | null } | string | number | null;
  }> | null;
};

/** Why an order cannot be pushed automatically. */
export type Unshippable = { reason: string };

function fullName(order: OrderLike): string {
  const name = [order.customerFirstName, order.customerLastName].filter(Boolean).join(" ").trim();
  return name || "Customer";
}

function emailOf(order: OrderLike): string | null {
  if (order.guestEmail) return order.guestEmail;
  if (order.owner && typeof order.owner === "object" && order.owner.email) return order.owner.email;
  return null;
}

function itemName(item: NonNullable<OrderLike["items"]>[number]): string {
  const snapshot = item.productSnapshot?.name;
  if (snapshot) return snapshot;
  if (item.product && typeof item.product === "object" && item.product.name) return item.product.name;
  return "Research compound";
}

/**
 * A ShipStation order needs a name, a street, a city and a postcode to produce a label. Anything
 * missing means a human has to look at it, so the order is marked `manual` rather than pushed and
 * rejected — a rejection would burn retry attempts on something no retry can fix.
 */
export function checkShippable(order: OrderLike): Unshippable | null {
  const a = order.shippingAddress;
  if (!a) return { reason: "Order has no shipping address." };

  const missing = (["line1", "city", "postalCode"] as const).filter((k) => !String(a[k] ?? "").trim());
  if (missing.length > 0) {
    return { reason: `Shipping address is missing: ${missing.join(", ")}.` };
  }

  if (!isDomesticCountry(a.country)) {
    // Deliberately conservative: `country` is unvalidated free text at checkout, so an
    // unrecognised value is treated as international rather than guessed at.
    return {
      reason: `Shipping country "${a.country ?? "(blank)"}" is not domestic — needs manual handling.`,
    };
  }

  if (!Array.isArray(order.items) || order.items.length === 0) {
    return { reason: "Order has no line items." };
  }

  return null;
}

function toShipstationAddress(name: string, phone: string | null | undefined, a: Address) {
  return {
    name,
    company: null,
    street1: a.line1 ?? "",
    street2: a.line2 || null,
    city: a.city ?? "",
    state: a.state ?? "",
    postalCode: a.postalCode ?? "",
    country: "US", // normalised: checkShippable has already established this is domestic
    phone: phone || null,
    residential: true,
  };
}

/**
 * Build the createorder payload.
 *
 * `orderKey` is what makes this idempotent, and `advancedOptions.storeId` is what keeps the order
 * in this brand's store rather than a sibling's. Both are mandatory.
 */
export function buildCreateOrderPayload(order: OrderLike, storeId: string): Record<string, unknown> {
  const shipTo = order.shippingAddress ?? {};
  const billTo = order.billingAddress ?? shipTo;
  const name = fullName(order);

  return {
    orderKey: orderKeyFor(order.id),
    orderNumber: String(order.orderNumber ?? order.id),
    orderDate: order.createdAt ?? new Date().toISOString(),
    paymentDate: order.createdAt ?? new Date().toISOString(),
    orderStatus: "awaiting_shipment",
    customerEmail: emailOf(order),
    billTo: toShipstationAddress(name, order.customerPhone, billTo),
    shipTo: toShipstationAddress(name, order.customerPhone, shipTo),
    items: (order.items ?? []).map((item) => ({
      // The variant SKU is the orderable unit; the product-level SKU would not tell a packer
      // which strength to pull.
      sku: item.variant || item.productSnapshot?.sku || null,
      name: [itemName(item), item.variantTitle].filter(Boolean).join(" — "),
      quantity: Number(item.quantity) || 1,
      unitPrice: Number(item.price) || 0,
    })),
    amountPaid: Number(order.total) || 0,
    shippingAmount: Number(order.shippingTotal) || 0,
    taxAmount: Number(order.taxTotal) || 0,
    customerNotes: order.customerNote || null,
    requestedShippingService: order.shippingMethod || null,
    advancedOptions: {
      storeId: Number(storeId),
      source: BRAND_NAME,
    },
  };
}
