/**
 * Register this site's SHIP_NOTIFY webhook with ShipStation.
 *
 * Dry run by default. Nothing is created without --apply.
 *
 *   tsx scripts/shipstation/register-webhook.ts --base-url https://aminobased.com --store-id 123456
 *   tsx scripts/shipstation/register-webhook.ts --base-url https://aminobased.com --store-id 123456 --apply
 *
 * SAFETY — this account is shared with sibling stores:
 *   · Existing webhooks are only ever listed, never modified or deleted. If a stale one needs
 *     removing, a human does it in the ShipStation UI after checking whose it is.
 *   · --base-url must be https and must not be localhost: ShipStation has to reach it, and a
 *     webhook pointing somewhere unreachable is worse than none.
 *   · The token in the URL is derived from the API secret and is never printed in full.
 */
import { config as loadEnv } from "dotenv";
loadEnv({ path: ".env" });
loadEnv({ path: ".env.local", override: true });

import { listWebhooks, subscribeWebhook } from "../../lib/shipstation/client";
import { BRAND_NAME, getShipstationCredentials, webhookUrlFor } from "../../lib/shipstation/config";
import { deriveWebhookToken } from "../../lib/shipstation/webhookToken";

const EVENT = "SHIP_NOTIFY";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i !== -1 ? process.argv[i + 1] : undefined;
}

function fail(message: string): never {
  console.error(`\n  ERROR  ${message}\n`);
  process.exit(1);
}

async function main() {
  const apply = process.argv.includes("--apply");
  const baseUrl = arg("base-url");
  const storeIdArg = arg("store-id");

  const creds = getShipstationCredentials();
  if (!creds) {
    fail("SHIPSTATION_API_KEY, SHIPSTATION_API_SECRET and SHIPSTATION_STORE_ID must all be set.");
  }
  if (!baseUrl) fail("--base-url is required, e.g. --base-url https://aminobased.com");

  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    fail(`--base-url is not a valid URL: ${baseUrl}`);
  }
  if (parsed.protocol !== "https:") fail("--base-url must be https — ShipStation will not post to http.");
  if (/^(localhost|127\.|0\.0\.0\.0)/.test(parsed.hostname)) {
    fail("--base-url must be a public host; ShipStation cannot reach localhost.");
  }

  const storeId = storeIdArg ?? creds.storeId;
  const token = deriveWebhookToken(creds.apiSecret);
  const targetUrl = `${webhookUrlFor(baseUrl)}?token=${token}`;
  const redacted = `${webhookUrlFor(baseUrl)}?token=${token.slice(0, 6)}…`;

  console.log(`\n  ${BRAND_NAME} — ShipStation webhook registration`);
  console.log(`  mode      : ${apply ? "APPLY" : "DRY RUN (nothing will be created)"}`);
  console.log(`  event     : ${EVENT}`);
  console.log(`  store id  : ${storeId}`);
  console.log(`  target    : ${redacted}\n`);

  const existing = await listWebhooks();
  if (!existing.ok) fail(`Could not list existing webhooks: ${existing.error}`);

  const hooks = existing.data?.webhooks ?? [];
  console.log(`  ${hooks.length} webhook(s) already on this account:`);
  for (const hook of hooks) {
    const url = String((hook as { Url?: string; url?: string }).Url ?? (hook as { url?: string }).url ?? "");
    let host = "(unparseable)";
    try {
      host = new URL(url).host;
    } catch {
      /* leave as-is */
    }
    const mine = host === parsed.host;
    console.log(
      `   - ${String((hook as { Event?: string }).Event ?? "?").padEnd(12)} ${host}${mine ? "   <- this site" : ""}`
    );
  }

  const alreadyOurs = hooks.some((hook) => {
    const url = String((hook as { Url?: string; url?: string }).Url ?? (hook as { url?: string }).url ?? "");
    try {
      return new URL(url).host === parsed.host && String((hook as { Event?: string }).Event ?? "") === EVENT;
    } catch {
      return false;
    }
  });

  if (alreadyOurs) {
    console.log(`\n  A ${EVENT} webhook already points at ${parsed.host}. Nothing to do.`);
    console.log("  If the token has changed, delete the old one in the ShipStation UI first.\n");
    return;
  }

  if (!apply) {
    console.log(`\n  DRY RUN — would subscribe ${EVENT} for store ${storeId}.`);
    console.log("  Re-run with --apply to create it.\n");
    return;
  }

  const result = await subscribeWebhook({
    target_url: targetUrl,
    event: EVENT,
    store_id: storeId,
    friendly_name: `${BRAND_NAME} ${EVENT}`,
  });

  if (!result.ok) fail(`Subscription failed: ${result.error}`);
  console.log(`\n  Created. ${EVENT} now posts to ${parsed.host}.\n`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
