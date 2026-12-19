/**
 * The webhook's shared secret.
 *
 * ShipStation V1 webhooks carry no signature header — the only thing that proves a request came
 * from the registered subscription is the URL itself. So the registered URL carries a token
 * derived from the API secret, and the route rejects anything else.
 *
 * Derived rather than stored so there is no extra secret to manage, and compared in constant
 * time so the comparison cannot be used as an oracle.
 */
import crypto from "crypto";

const TOKEN_PURPOSE = "shipstation-webhook-v1";

/** HMAC of a fixed purpose string under the API secret, hex-encoded. */
export function deriveWebhookToken(apiSecret: string): string {
  return crypto.createHmac("sha256", apiSecret).update(TOKEN_PURPOSE).digest("hex");
}

/**
 * Constant-time comparison. `timingSafeEqual` throws on a length mismatch, which would itself
 * leak length, so both sides are hashed to a fixed width first.
 */
export function tokenMatches(expected: string, received: string | null | undefined): boolean {
  if (!received) return false;
  const a = crypto.createHash("sha256").update(expected).digest();
  const b = crypto.createHash("sha256").update(received).digest();
  return crypto.timingSafeEqual(a, b);
}
