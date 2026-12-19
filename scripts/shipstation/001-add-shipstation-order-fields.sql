-- ShipStation integration: order fields.
--
-- WHY THIS IS HAND-WRITTEN SQL AND NOT `payload migrate`
-- ------------------------------------------------------
-- This database has no Payload migration history. `payload_migrations` holds exactly one row:
--
--     name = 'dev', batch = -1
--
-- which is the marker Payload writes when a schema was created by dev push rather than by
-- migrations. Running `payload migrate` against it would attempt to build the schema from
-- scratch on top of one that already exists. So the change is applied directly instead, in a
-- single transaction, and the types below were read back from the live schema rather than
-- assumed:
--
--     varchar              -- matches tracking_link, customer_note
--     bool                 -- matches send_tracking_email, is_finalized
--     numeric              -- matches redeemed_points (Payload `number`)
--     timestamptz          -- matches created_at, updated_at
--     enum_orders_<field>  -- matches enum_orders_fulfillment_status
--
-- SAFETY
-- ------
-- Every statement is idempotent (IF NOT EXISTS / guarded DO block), so a partial run can be
-- repeated without harm. Nothing is dropped, nothing is backfilled, no existing column is
-- altered. Existing orders keep shipstation_sync_status NULL, which the integration reads as
-- "predates ShipStation — never send". That is deliberate: it is what stops six historical
-- orders being pushed into the shared account the moment this ships.
--
-- RUN IT LIKE THIS
-- ----------------
--   dry run :  psql "$DATABASE_URI" -v ON_ERROR_STOP=1 --single-transaction -f <this file> \
--                   -c 'ROLLBACK;'
--   apply   :  psql "$DATABASE_URI" -v ON_ERROR_STOP=1 --single-transaction -f <this file>
--
-- Apply this BEFORE deploying the code that reads these columns.

BEGIN;

-- 1. Enum for the sync status. Payload names select-field enums enum_<table>_<field>.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'enum_orders_shipstation_sync_status') THEN
    CREATE TYPE enum_orders_shipstation_sync_status AS ENUM (
      'pending',    -- queued for push
      'synced',     -- accepted by ShipStation
      'failed',     -- push errored; the sync job will retry
      'manual',     -- needs a human (international or unusable address)
      'skipped',    -- deliberately not sent
      'cancelled'   -- cancelled in ShipStation; its key can never be reused
    );
  END IF;
END
$$;

-- 2. Shipment facts reported back by ShipStation.
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS carrier         varchar;
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS tracking_number varchar;
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS shipped_at      timestamptz;

-- 3. Sync bookkeeping.
ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS shipstation_sync_status enum_orders_shipstation_sync_status;
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS shipstation_order_id     varchar;
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS shipstation_sync_error   varchar;
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS shipstation_sync_attempts numeric DEFAULT 0;
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS shipstation_synced_at    timestamptz;
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS shipstation_retry        bool DEFAULT false;

-- 4. The sync job's hot query is "orders needing a push", i.e. a status of pending or failed.
--    A partial index keeps it to the handful of rows that actually qualify.
CREATE INDEX IF NOT EXISTS orders_shipstation_sync_status_idx
  ON public.orders (shipstation_sync_status)
  WHERE shipstation_sync_status IN ('pending', 'failed');

-- 5. The webhook resolves an order by its ShipStation id; the cancel path resolves by order id.
CREATE INDEX IF NOT EXISTS orders_shipstation_order_id_idx
  ON public.orders (shipstation_order_id)
  WHERE shipstation_order_id IS NOT NULL;

COMMIT;

-- Verification (run separately, after COMMIT):
--
--   SELECT column_name, udt_name, column_default
--     FROM information_schema.columns
--    WHERE table_name = 'orders'
--      AND (column_name LIKE 'shipstation%' OR column_name IN ('carrier','tracking_number','shipped_at'))
--    ORDER BY column_name;
--
--   -- must be 0: no historical order should be queued for push
--   SELECT count(*) FROM orders WHERE shipstation_sync_status IS NOT NULL;
