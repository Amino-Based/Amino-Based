import { defineConfig } from "vitest/config";
import path from "path";

/**
 * Unit tests only — no network, no database, no Payload bootstrap.
 *
 * `include` is deliberately narrow. The repo also holds tests under scripts/product-import that
 * exercise the import pipeline against a database; running those by accident from a developer
 * machine would write to the live Supabase instance that .env.local points at. Widen this only
 * alongside a safe test database.
 */
export default defineConfig({
  test: {
    // Scoped to the suites written for vitest. The older files under lib/__tests__ use
    // node:test + node:assert and are run by `npm run test:node` instead — vitest cannot
    // collect them, and rewriting someone else's passing tests to suit a new runner would be
    // churn for its own sake.
    include: ["lib/shipstation/__tests__/**/*.test.ts"],
    environment: "node",
    // No setup file: these tests must not load .env.local, so that a missing or present
    // credential cannot change the result.
  },
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "."),
    },
  },
});
