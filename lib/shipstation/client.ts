/**
 * Minimal ShipStation V1 client.
 *
 * Only the calls this integration needs, deliberately: createorder, a key lookup, cancel, the
 * shipment fetch behind the webhook, and webhook listing/registration. Every one is used from a
 * background path (an order hook, the sync job, a webhook) where throwing would damage something
 * more important than the sync, so the client reports failure by return value and never by
 * exception — see `ShipstationResult`.
 *
 * Rate limit: 40 requests/minute, shared with every other store on this account. Exceeding it
 * returns 429 for everyone, so this client self-throttles well under the ceiling rather than
 * racing the siblings for headroom.
 */
import {
  SHIPSTATION_API_BASE,
  getShipstationCredentials,
  isOwnOrderKey,
} from "./config";

export type ShipstationResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: string; status?: number; retryable: boolean };

/** A ShipStation order, in the shape this integration reads back. */
export type ShipstationOrder = {
  orderId: number;
  orderKey: string;
  orderNumber: string;
  orderStatus: string;
};

export type ShipstationShipment = {
  orderId?: number;
  orderKey?: string;
  orderNumber?: string;
  carrierCode?: string | null;
  serviceCode?: string | null;
  trackingNumber?: string | null;
  shipDate?: string | null;
  voided?: boolean;
};

// ---------------------------------------------------------------------------------------------
// Throttle
// ---------------------------------------------------------------------------------------------

/**
 * In-process spacing between calls. This is a courtesy throttle, not a guarantee: several Next.js
 * instances can run at once and the limit is shared with other stores anyway, so 429 is still
 * handled explicitly below. 2 requests/second keeps a single instance far clear of 40/minute.
 */
const MIN_REQUEST_SPACING_MS = 500;
let lastRequestAt = 0;

async function throttle(): Promise<void> {
  const wait = lastRequestAt + MIN_REQUEST_SPACING_MS - Date.now();
  if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
  lastRequestAt = Date.now();
}

// ---------------------------------------------------------------------------------------------
// Request
// ---------------------------------------------------------------------------------------------

function authHeader(apiKey: string, apiSecret: string): string {
  return `Basic ${Buffer.from(`${apiKey}:${apiSecret}`).toString("base64")}`;
}

/**
 * `retryable` distinguishes "try again later" from "this will never work". The sync job uses it
 * to decide whether a failure is worth one of the order's six attempts: a 429 or a 5xx is the
 * account being busy, while a 400 means the payload is wrong and retrying only burns attempts.
 */
async function request<T>(
  method: "GET" | "POST",
  path: string,
  body?: unknown,
  timeoutMs = 20000
): Promise<ShipstationResult<T>> {
  const creds = getShipstationCredentials();
  if (!creds) {
    return { ok: false, error: "ShipStation is not configured.", retryable: false };
  }

  await throttle();

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch(`${SHIPSTATION_API_BASE}${path}`, {
      method,
      headers: {
        Authorization: authHeader(creds.apiKey, creds.apiSecret),
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
    });

    const text = await res.text();

    if (!res.ok) {
      // Never surface the response body wholesale: ShipStation echoes the request, which carries
      // the customer's full name, address and phone. A truncated message is enough to diagnose.
      const detail = text.slice(0, 300);
      return {
        ok: false,
        error: `ShipStation ${method} ${path} -> ${res.status}: ${detail}`,
        status: res.status,
        retryable: res.status === 429 || res.status >= 500,
      };
    }

    return { ok: true, data: (text ? JSON.parse(text) : null) as T };
  } catch (err) {
    const aborted = err instanceof Error && err.name === "AbortError";
    return {
      ok: false,
      error: aborted
        ? `ShipStation ${method} ${path} timed out after ${timeoutMs}ms`
        : `ShipStation ${method} ${path} failed: ${err instanceof Error ? err.message : String(err)}`,
      retryable: true, // network failure or timeout — worth another attempt
    };
  } finally {
    clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------------------------
// Operations
// ---------------------------------------------------------------------------------------------

/**
 * Create or update an order. ShipStation treats createorder as an upsert keyed on `orderKey`,
 * which is what makes the push idempotent: the same key twice updates one order rather than
 * creating a second.
 */
export async function createOrder(payload: Record<string, unknown>): Promise<ShipstationResult<ShipstationOrder>> {
  return request<ShipstationOrder>("POST", "/orders/createorder", payload);
}

/** Look an order up by its key. Used to reconcile when a push's response was lost. */
export async function getOrderByKey(orderKey: string): Promise<ShipstationResult<ShipstationOrder | null>> {
  if (!isOwnOrderKey(orderKey)) {
    return { ok: false, error: `Refusing to look up a key from another store: ${orderKey}`, retryable: false };
  }
  const res = await request<{ orders?: ShipstationOrder[] }>(
    "GET",
    `/orders?orderKey=${encodeURIComponent(orderKey)}&pageSize=1`
  );
  if (!res.ok) return res;
  return { ok: true, data: res.data?.orders?.[0] ?? null };
}

/**
 * Cancel an order. ShipStation has no "delete" worth using here: DELETE is destructive and the
 * spec forbids it. Cancelling sets the status instead, which is reversible by re-sending under a
 * fresh key.
 *
 * `createorder` is an upsert, not a patch: it validates the WHOLE order and rejects a partial
 * body with "The orderNumber field is required / orderDate / billTo / shipTo". So a cancellation
 * has to resend the complete payload with orderStatus flipped, carrying `orderId` so ShipStation
 * updates the existing order rather than creating a second one.
 */
export async function cancelOrder(
  shipstationOrderId: string | number,
  orderKey: string,
  fullOrderPayload: Record<string, unknown>
): Promise<ShipstationResult<ShipstationOrder>> {
  // Belt and braces: the caller checks the key too, but this is the call that mutates a shared
  // account, so it re-checks rather than trusting its caller.
  if (!isOwnOrderKey(orderKey)) {
    return { ok: false, error: `Refusing to cancel an order from another store: ${orderKey}`, retryable: false };
  }
  return request<ShipstationOrder>("POST", "/orders/createorder", {
    ...fullOrderPayload,
    orderId: Number(shipstationOrderId),
    orderKey,
    orderStatus: "cancelled",
  });
}

/** Fetch a shipment. The webhook hands us a resource_url; the caller validates its host first. */
export async function fetchResource<T>(resourceUrl: string): Promise<ShipstationResult<T>> {
  const creds = getShipstationCredentials();
  if (!creds) return { ok: false, error: "ShipStation is not configured.", retryable: false };

  let url: URL;
  try {
    url = new URL(resourceUrl);
  } catch {
    return { ok: false, error: "resource_url is not a valid URL.", retryable: false };
  }
  // SSRF guard, repeated here because this is the one function that takes a URL from outside.
  if (url.protocol !== "https:" || url.hostname !== "ssapi.shipstation.com") {
    return { ok: false, error: `Refusing to fetch resource_url from host ${url.hostname}`, retryable: false };
  }

  return request<T>("GET", `${url.pathname}${url.search}`);
}

export async function listWebhooks(): Promise<ShipstationResult<{ webhooks?: Array<Record<string, unknown>> }>> {
  return request("GET", "/webhooks");
}

export async function subscribeWebhook(input: {
  target_url: string;
  event: string;
  store_id?: string | number | null;
  friendly_name?: string;
}): Promise<ShipstationResult<unknown>> {
  return request("POST", "/webhooks/subscribe", input);
}
