-- Prospective follow-up to 014. Apply once inside the reviewed release transaction.
-- This file stays outside the automatic migrations directory.
LOCK TABLE ONLY public.foreign_currency_transfer_records IN ACCESS EXCLUSIVE MODE;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint c
    JOIN pg_catalog.pg_attribute a ON a.attrelid = c.conrelid
    WHERE c.conrelid = 'public.foreign_currency_transfer_records'::regclass
      AND c.conname = 'foreign_currency_transfer_records_rate_target_per_source_check'
      AND c.contype = 'c'
      AND c.convalidated AND c.conislocal AND NOT c.connoinherit
      AND c.coninhcount = 0
      AND a.attname = 'rate_target_per_source' AND NOT a.attisdropped
      AND a.atttypid = 'pg_catalog.text'::regtype AND a.attnotnull
      AND c.conkey = ARRAY[a.attnum]
  ) THEN
    RAISE EXCEPTION 'Expected the validated 014 transfer-rate CHECK';
  END IF;
END
$$;

-- Keep the source predicate flat so the dump's SQL reparses to the same shape.
-- A single ALTER validates existing rows and never commits an unconstrained table.
ALTER TABLE ONLY public.foreign_currency_transfer_records
  DROP CONSTRAINT foreign_currency_transfer_records_rate_target_per_source_check,
  ADD CONSTRAINT foreign_currency_transfer_records_rate_target_per_source_check CHECK (
    char_length(rate_target_per_source) >= 1
    AND char_length(rate_target_per_source) <= 22
    AND rate_target_per_source ~ '^(0|[1-9][0-9]{0,8})([.][0-9]{1,12})?$'
    AND rate_target_per_source !~ '[^0-9.]'
    AND rate_target_per_source::numeric > 0
  );
