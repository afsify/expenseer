-- PROSPECTIVE 014: outside the automatic migrations directory. Apply transactionally
-- only after reviewed 001-012 and prospective 013 are present. No permit is seeded.
DO $$
BEGIN
  IF ARRAY(SELECT name FROM public.expenseer_migrations ORDER BY name) IS DISTINCT FROM ARRAY[
      '001_foundation.sql','002_ledger.sql','003_transaction_labels.sql','004_monthly_budgets.sql',
      '005_savings_goals.sql','006_planned_payments.sql','007_recurring_reminders.sql',
      '008_transaction_templates.sql','009_saved_history_filters.sql','010_category_rules.sql',
      '011_reporting_exclusions.sql','012_expense_category_splits.sql']::text[]
      OR to_regclass('public.foreign_currency_accounts') IS NULL
      OR to_regclass('public.foreign_currency_release_permits') IS NULL
      OR to_regclass('public.foreign_currency_units') IS NULL THEN
    RAISE EXCEPTION 'Expected reviewed 001-012 and prospective 013';
  END IF;
END;
$$;

-- Keep the existing account v2 permit and composite FK unmodified.
CREATE TABLE public.foreign_currency_transfer_release_permits (
  workspace_id uuid PRIMARY KEY,
  owner_user_id uuid NOT NULL,
  account_export_contract text NOT NULL DEFAULT 'personal-currency-v2' CHECK (account_export_contract='personal-currency-v2'),
  export_contract text NOT NULL CHECK (export_contract='personal-currency-v3'),
  UNIQUE (workspace_id,owner_user_id,export_contract),
  FOREIGN KEY (workspace_id,owner_user_id,account_export_contract)
    REFERENCES public.foreign_currency_release_permits(workspace_id,owner_user_id,export_contract)
);

-- A record is an atomic pair of manually confirmed accounting legs, not money movement.
CREATE TABLE public.foreign_currency_transfer_records (
  workspace_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  id uuid NOT NULL,
  export_contract text NOT NULL DEFAULT 'personal-currency-v3' CHECK (export_contract='personal-currency-v3'),
  source_id uuid NOT NULL,
  target_id uuid NOT NULL,
  source_currency text NOT NULL,
  target_currency text NOT NULL,
  source_digits smallint NOT NULL CHECK (source_digits BETWEEN 0 AND 3),
  target_digits smallint NOT NULL CHECK (target_digits BETWEEN 0 AND 3),
  debit_minor bigint NOT NULL CHECK (debit_minor BETWEEN -9000000000000000 AND -1),
  credit_minor bigint NOT NULL CHECK (credit_minor BETWEEN 1 AND 9000000000000000),
  rate_target_per_source text NOT NULL CHECK (
    char_length(rate_target_per_source) BETWEEN 1 AND 22
    AND rate_target_per_source ~ '^(0|[1-9][0-9]{0,8})([.][0-9]{1,12})?$'
    AND rate_target_per_source !~ '[^0-9.]'
    AND rate_target_per_source::numeric > 0),
  rounded boolean NOT NULL,
  occurred_at timestamptz(3) NOT NULL,
  recorded_at timestamptz(3) NOT NULL DEFAULT now(),
  source_factor smallint GENERATED ALWAYS AS
    (CASE source_digits WHEN 0 THEN 1 WHEN 1 THEN 10 WHEN 2 THEN 100 WHEN 3 THEN 1000 END) STORED,
  target_factor smallint GENERATED ALWAYS AS
    (CASE target_digits WHEN 0 THEN 1 WHEN 1 THEN 10 WHEN 2 THEN 100 WHEN 3 THEN 1000 END) STORED,
  PRIMARY KEY (workspace_id, id),
  FOREIGN KEY (workspace_id, owner_user_id, export_contract)
    REFERENCES public.foreign_currency_transfer_release_permits(workspace_id, owner_user_id, export_contract),
  FOREIGN KEY (workspace_id, owner_user_id, source_id, source_currency, source_digits)
    REFERENCES public.foreign_currency_accounts(workspace_id, owner_user_id, id, currency_code, minor_digits),
  FOREIGN KEY (workspace_id, owner_user_id, target_id, target_currency, target_digits)
    REFERENCES public.foreign_currency_accounts(workspace_id, owner_user_id, id, currency_code, minor_digits),
  CHECK (source_id <> target_id AND source_currency <> target_currency),
  CHECK (isfinite(occurred_at) AND isfinite(recorded_at)),
  -- Exact positive target rounded once, ties upward; no decimal division.
  CHECK (2 * (credit_minor::numeric * source_factor
    + debit_minor::numeric * rate_target_per_source::numeric * target_factor) > -source_factor
    AND 2 * (credit_minor::numeric * source_factor
    + debit_minor::numeric * rate_target_per_source::numeric * target_factor) <= source_factor),
  CHECK (rounded = (credit_minor::numeric * source_factor
    + debit_minor::numeric * rate_target_per_source::numeric * target_factor <> 0))
);
CREATE INDEX foreign_currency_transfer_source
  ON public.foreign_currency_transfer_records(workspace_id,owner_user_id,source_id);
CREATE INDEX foreign_currency_transfer_target
  ON public.foreign_currency_transfer_records(workspace_id,owner_user_id,target_id);

CREATE VIEW public.foreign_currency_transfer_legs AS
  SELECT workspace_id,owner_user_id,id AS transfer_id,source_id AS account_id,
    source_currency AS currency_code,source_digits AS minor_digits,debit_minor AS signed_minor
  FROM public.foreign_currency_transfer_records
  UNION ALL
  SELECT workspace_id,owner_user_id,id,target_id,target_currency,target_digits,credit_minor
  FROM public.foreign_currency_transfer_records;

-- Ordinary DML cannot edit or delete posted records. Later correction/voiding
-- must use a separately designed compensating record lifecycle.
CREATE FUNCTION public.reject_foreign_currency_transfer_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Manual foreign transfer records are immutable' USING ERRCODE='23514';
END;
$$;
CREATE TRIGGER reject_foreign_currency_transfer_update_delete BEFORE UPDATE OR DELETE
  ON public.foreign_currency_transfer_records FOR EACH ROW
  EXECUTE FUNCTION public.reject_foreign_currency_transfer_mutation();
CREATE TRIGGER reject_foreign_currency_transfer_truncate BEFORE TRUNCATE
  ON public.foreign_currency_transfer_records FOR EACH STATEMENT
  EXECUTE FUNCTION public.reject_foreign_currency_transfer_mutation();

REVOKE ALL ON public.foreign_currency_transfer_release_permits,public.foreign_currency_transfer_records,public.foreign_currency_transfer_legs FROM PUBLIC;
REVOKE ALL ON FUNCTION public.reject_foreign_currency_transfer_mutation() FROM PUBLIC;
