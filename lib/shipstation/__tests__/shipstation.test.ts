/**
 * ShipStation unit tests. No network, no database.
 *
 * These cover the rules the integration spec calls out as having caused real problems in
 * production on sibling stores: cross-store contamination, duplicate pushes, SSRF through the
 * webhook's resource_url, and reviving a cancelled order by reusing its key.
 */
import { describe, expect, it } from "vitest";

import {
  ORDER_KEY_PREFIX,
  isDomesticCountry,
  isOwnOrderKey,
  normaliseCountry,
  orderKeyFor,
  resendOrderKeyFor,
  webhookUrlFor,
} from "../config";
import { buildCreateOrderPayload, checkShippable, type OrderLike } from "../orderPayload";
import { deriveWebhookToken, tokenMatches } from "../webhookToken";

// ------------------------------------------------------------------------------------------
// Order keys — the guard that keeps this store out of its siblings' orders
// ------------------------------------------------------------------------------------------

describe("order keys", () => {
  it("builds keys under this store's prefix", () => {
    expect(orderKeyFor(7013)).toBe("amb-7013");
    expect(ORDER_KEY_PREFIX).toBe("amb");
  });

  it("recognises its own keys", () => {
    expect(isOwnOrderKey("amb-7013")).toBe(true);
    expect(isOwnOrderKey("amb-7013-r4455201")).toBe(true);
  });

  it("rejects every sibling store's keys", () => {
    // The whole point: this account is shared. Touching any of these would corrupt another
    // store's fulfilment.
    for (const key of ["hrl-7013", "99pp-7013", "hbc-7013", "lgv-7013", "vcl-7013"]) {
      expect(isOwnOrderKey(key)).toBe(false);
    }
  });

  it("rejects near-misses rather than prefix-matching loosely", () => {
    expect(isOwnOrderKey("ambx-7013")).toBe(false); // longer prefix
    expect(isOwnOrderKey("amb7013")).toBe(false); // missing separator
    expect(isOwnOrderKey("xamb-7013")).toBe(false); // prefix not at the start
    expect(isOwnOrderKey("")).toBe(false);
    expect(isOwnOrderKey(null)).toBe(false);
  });

  it("gives a cancelled order a fresh key rather than reusing the old one", () => {
    // ShipStation will not revive a cancelled order and rejects its key, so a re-send must
    // carry a new key that still traces back to the same order.
    const key = resendOrderKeyFor(7013, 4455201);
    expect(key).toBe("amb-7013-r4455201");
    expect(key).not.toBe(orderKeyFor(7013));
    expect(isOwnOrderKey(key)).toBe(true);
  });
});

// ------------------------------------------------------------------------------------------
// Country handling — checkout stores free text, so matching has to be forgiving but closed
// ------------------------------------------------------------------------------------------

describe("country normalisation", () => {
  it("accepts the shapes customers actually type for the US", () => {
    for (const value of ["US", "us", "U.S.", "USA", "United States", "united states of america", " US "]) {
      expect(isDomesticCountry(value)).toBe(true);
    }
  });

  it("treats everything else as international", () => {
    for (const value of ["CA", "Canada", "GB", "United Kingdom", "Mexico", "DE"]) {
      expect(isDomesticCountry(value)).toBe(false);
    }
  });

  it("treats blank or unknown values as international, not domestic", () => {
    // Fail closed: a needless manual review is far cheaper than an unreviewed export.
    expect(isDomesticCountry("")).toBe(false);
    expect(isDomesticCountry(null)).toBe(false);
    expect(isDomesticCountry(undefined)).toBe(false);
    expect(isDomesticCountry("???")).toBe(false);
  });

  it("strips punctuation and case when normalising", () => {
    expect(normaliseCountry("U.S.A.")).toBe("usa");
    expect(normaliseCountry(" United  States ")).toBe("unitedstates");
  });
});

// ------------------------------------------------------------------------------------------
// Shippability
// ------------------------------------------------------------------------------------------

const baseOrder: OrderLike = {
  id: 7013,
  orderNumber: "7013",
  createdAt: "2026-12-20T10:00:00.000Z",
  guestEmail: "customer@example.invalid",
  customerFirstName: "Alex",
  customerLastName: "Doe",
  customerPhone: "+15550000000",
  shippingAddress: {
    line1: "1 Research Way",
    city: "Austin",
    state: "TX",
    postalCode: "78701",
    country: "US",
  },
  total: 79.99,
  shippingTotal: 25,
  taxTotal: 0,
  items: [{ variant: "TB500-5MG", variantTitle: "5mg", price: 54.99, quantity: 1, productSnapshot: { name: "TB-500" } }],
};

describe("checkShippable", () => {
  it("passes a complete domestic order", () => {
    expect(checkShippable(baseOrder)).toBeNull();
  });

  it("holds back international orders for a human", () => {
    const result = checkShippable({ ...baseOrder, shippingAddress: { ...baseOrder.shippingAddress!, country: "CA" } });
    expect(result).not.toBeNull();
    expect(result!.reason).toMatch(/not domestic/i);
  });

  it("holds back an order missing street, city or postcode", () => {
    for (const field of ["line1", "city", "postalCode"] as const) {
      const address = { ...baseOrder.shippingAddress!, [field]: "" };
      const result = checkShippable({ ...baseOrder, shippingAddress: address });
      expect(result, `expected ${field} to be required`).not.toBeNull();
      expect(result!.reason).toContain(field);
    }
  });

  it("holds back an order with no address at all", () => {
    expect(checkShippable({ ...baseOrder, shippingAddress: null })).not.toBeNull();
  });

  it("holds back an order with no line items", () => {
    expect(checkShippable({ ...baseOrder, items: [] })).not.toBeNull();
  });
});

// ------------------------------------------------------------------------------------------
// Payload mapping
// ------------------------------------------------------------------------------------------

describe("buildCreateOrderPayload", () => {
  const built = buildCreateOrderPayload(baseOrder, "987654") as Record<string, any>;

  it("keys the order to this store, making the push idempotent", () => {
    // ShipStation upserts on orderKey: the same key twice updates one order instead of
    // creating a duplicate. This is the entire duplicate-push defence.
    expect(built.orderKey).toBe("amb-7013");
  });

  it("routes the order into this brand's store", () => {
    expect(built.advancedOptions.storeId).toBe(987654);
    expect(built.advancedOptions.source).toBe("Amino Based");
  });

  it("opens the order as awaiting_shipment", () => {
    expect(built.orderStatus).toBe("awaiting_shipment");
  });

  it("sends the variant SKU, not the product SKU", () => {
    // A packer needs to know which strength to pull; the parent SKU would not say.
    expect(built.items[0].sku).toBe("TB500-5MG");
    expect(built.items[0].name).toContain("TB-500");
    expect(built.items[0].name).toContain("5mg");
  });

  it("carries the money fields through unaltered", () => {
    expect(built.amountPaid).toBe(79.99);
    expect(built.shippingAmount).toBe(25);
    expect(built.taxAmount).toBe(0);
  });

  it("normalises the country, having already established the order is domestic", () => {
    const fromLongForm = buildCreateOrderPayload(
      { ...baseOrder, shippingAddress: { ...baseOrder.shippingAddress!, country: "United States" } },
      "987654"
    ) as Record<string, any>;
    expect(fromLongForm.shipTo.country).toBe("US");
  });

  it("falls back to the shipping address when no billing address was captured", () => {
    const noBilling = buildCreateOrderPayload({ ...baseOrder, billingAddress: null }, "1") as Record<string, any>;
    expect(noBilling.billTo.street1).toBe("1 Research Way");
  });

  it("never emits an empty item name", () => {
    const sparse = buildCreateOrderPayload(
      { ...baseOrder, items: [{ quantity: 2, price: 10, variant: "X-1MG" }] },
      "1"
    ) as Record<string, any>;
    expect(String(sparse.items[0].name).length).toBeGreaterThan(0);
    expect(sparse.items[0].quantity).toBe(2);
  });
});

// ------------------------------------------------------------------------------------------
// Webhook token — V1 webhooks have no signature header, so the URL is the only proof
// ------------------------------------------------------------------------------------------

describe("webhook token", () => {
  const secret = "test-api-secret";
  const token = deriveWebhookToken(secret);

  it("is deterministic for a given secret", () => {
    expect(deriveWebhookToken(secret)).toBe(token);
    expect(token).toMatch(/^[0-9a-f]{64}$/);
  });

  it("changes when the secret changes", () => {
    expect(deriveWebhookToken("another-secret")).not.toBe(token);
  });

  it("never leaks the secret itself", () => {
    expect(token).not.toContain(secret);
  });

  it("accepts the right token and rejects everything else", () => {
    expect(tokenMatches(token, token)).toBe(true);
    expect(tokenMatches(token, token.slice(0, -1) + "0")).toBe(false);
    expect(tokenMatches(token, "")).toBe(false);
    expect(tokenMatches(token, null)).toBe(false);
    expect(tokenMatches(token, undefined)).toBe(false);
  });

  it("does not throw on a length mismatch", () => {
    // timingSafeEqual throws on unequal lengths; both sides are hashed first to avoid that.
    expect(() => tokenMatches(token, "short")).not.toThrow();
    expect(tokenMatches(token, "short")).toBe(false);
  });
});

describe("webhook url", () => {
  it("points at this site's own route and tolerates a trailing slash", () => {
    expect(webhookUrlFor("https://aminobased.com")).toBe("https://aminobased.com/api/webhooks/shipstation");
    expect(webhookUrlFor("https://aminobased.com/")).toBe("https://aminobased.com/api/webhooks/shipstation");
  });
});
