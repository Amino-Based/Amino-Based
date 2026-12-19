/**
 * Every Amino Based value the ShipStation integration needs, in one place.
 *
 * This account is shared with other stores, each of which has its own store id and its own
 * order-key prefix. Two rules follow from that and are enforced throughout this module:
 *
 *   1. Only ever act on orders whose `orderKey` starts with ORDER_KEY_PREFIX. Order *numbers*
 *      are not unique across stores and must never be used to match.
 *   2. Only ever create or modify webhooks that point at this site's own domain.
 */
import { SITE_URL } from "@/lib/siteUrl";

/** ShipStation V1. V2 is a different product with a different base URL and auth. */
export const SHIPSTATION_API_BASE = "https://ssapi.shipstation.com";

/**
 * Prefix for this store's order keys: `amb-<order id>`.
 *
 * Taken by sibling stores on the same account: 99pp, hbc, lgv, vcl, hrl. Changing this after
 * orders exist orphans them — the cron and the cancel path would no longer recognise them.
 */
export const ORDER_KEY_PREFIX = "amb";

/** Brand name as it should appear in ShipStation and in staff emails. */
export const BRAND_NAME = "Amino Based";

/** Payload admin mount point, for deep links in staff alerts. */
export const ADMIN_PATH = "/pb-console";

/**
 * Shared rate limit across every store on this account: 40 requests/minute. Staying meaningfully
 * under it leaves room for the sibling sites, which are pushing to the same account.
 */
export const RATE_LIMIT_PER_MINUTE = 40;

/** Stop retrying a push after this many failures; the order is then left for a human. */
export const MAX_SYNC_ATTEMPTS = 6;

/**
 * Countries this store ships through ShipStation. Anything else is marked `manual` for a human.
 *
 * `shipping_address_country` is free text with no validation at checkout, so values arrive in
 * whatever shape the customer typed. Matching is therefore done on a normalised form, and the
 * default is to treat an unrecognised value as international — a needless manual review is a far
 * cheaper mistake than shipping a research chemical across a border unreviewed.
 */
const DOMESTIC_COUNTRY_FORMS = new Set([
  "us",
  "usa",
  "unitedstates",
  "unitedstatesofamerica",
]);

/** Lowercase, strip everything that is not a letter: "United States." -> "unitedstates". */
export function normaliseCountry(value: string | null | undefined): string {
  return (value ?? "").toLowerCase().replace(/[^a-z]/g, "");
}

export function isDomesticCountry(value: string | null | undefined): boolean {
  return DOMESTIC_COUNTRY_FORMS.has(normaliseCountry(value));
}

/** The order key this store uses for a given order id. */
export function orderKeyFor(orderId: string | number): string {
  return `${ORDER_KEY_PREFIX}-${orderId}`;
}

/**
 * A cancelled ShipStation order cannot be revived, and reusing its key is rejected. A re-send
 * therefore goes out under a new key that still carries the order id, so it stays traceable:
 * `amb-7013-r4455201`.
 */
export function resendOrderKeyFor(orderId: string | number, previousShipstationId: string | number): string {
  return `${orderKeyFor(orderId)}-r${previousShipstationId}`;
}

/** True when an order key belongs to this store. The guard behind every destructive action. */
export function isOwnOrderKey(orderKey: string | null | undefined): boolean {
  return typeof orderKey === "string" && orderKey.startsWith(`${ORDER_KEY_PREFIX}-`);
}

/** Absolute URL to an order in the Payload admin, for staff alert emails. */
export function adminOrderUrl(orderId: string | number): string {
  return `${SITE_URL}${ADMIN_PATH}/collections/orders/${orderId}`;
}

/** Where this site's own ShipStation webhook lives. */
export function webhookUrlFor(baseUrl: string): string {
  return `${baseUrl.replace(/\/+$/, "")}/api/webhooks/shipstation`;
}

/**
 * Credentials, read at call time rather than module load so an unconfigured environment fails
 * where it can be reported, not at import. Never logged.
 */
export function getShipstationCredentials(): {
  apiKey: string;
  apiSecret: string;
  storeId: string;
} | null {
  const apiKey = process.env.SHIPSTATION_API_KEY;
  const apiSecret = process.env.SHIPSTATION_API_SECRET;
  const storeId = process.env.SHIPSTATION_STORE_ID;
  if (!apiKey || !apiSecret || !storeId) return null;
  return { apiKey, apiSecret, storeId };
}

/** True when the integration is configured. Callers skip quietly when it is not. */
export function isShipstationConfigured(): boolean {
  return getShipstationCredentials() !== null;
}
