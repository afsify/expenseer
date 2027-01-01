-- PROSPECTIVE 013: NOT in the automatic migrations directory.
-- Apply only in an explicit upgrade rehearsal where migrations 001-012 are verified.
-- No existing INR table or view is altered and no release permits are seeded.
DO $$
BEGIN
  IF ARRAY(SELECT name FROM public.expenseer_migrations ORDER BY name) IS DISTINCT FROM ARRAY[
      '001_foundation.sql','002_ledger.sql','003_transaction_labels.sql','004_monthly_budgets.sql',
      '005_savings_goals.sql','006_planned_payments.sql','007_recurring_reminders.sql',
      '008_transaction_templates.sql','009_saved_history_filters.sql','010_category_rules.sql',
      '011_reporting_exclusions.sql','012_expense_category_splits.sql']::text[] THEN
    RAISE EXCEPTION 'Expected the verified 001-012 migration baseline';
  END IF;
END;
$$;

-- Reviewed limited ISO 4217 currency subset. INR remains exclusively in the original ledger.
CREATE TABLE public.foreign_currency_units (
  code text PRIMARY KEY,
  minor_digits smallint NOT NULL,
  UNIQUE (code, minor_digits),
  CHECK ((code IN ('AED','EUR','GBP','USD') AND minor_digits = 2)
    OR (code = 'JPY' AND minor_digits = 0) OR (code = 'KWD' AND minor_digits = 3))
);
INSERT INTO public.foreign_currency_units (code, minor_digits)
VALUES ('AED',2), ('EUR',2), ('GBP',2), ('JPY',0), ('KWD',3), ('USD',2);

-- Empty by design: a future coordinated release of complete currency-aware export
-- must explicitly provision workspace permits. No current runtime grants or inserts.
CREATE TABLE public.foreign_currency_release_permits (
  workspace_id uuid PRIMARY KEY,
  owner_user_id uuid NOT NULL,
  export_contract text NOT NULL CHECK (export_contract = 'personal-currency-v2'),
  UNIQUE (workspace_id, owner_user_id, export_contract),
  FOREIGN KEY (workspace_id, owner_user_id) REFERENCES public.memberships(workspace_id, user_id)
);

CREATE TABLE public.foreign_currency_accounts (
  workspace_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  id uuid NOT NULL,
  export_contract text NOT NULL DEFAULT 'personal-currency-v2',
  name text NOT NULL CHECK (name = btrim(name) AND char_length(name) BETWEEN 1 AND 80 AND name !~ '[[:cntrl:]]'),
  kind text NOT NULL CHECK (kind IN ('cash', 'savings', 'current', 'credit_card')),
  currency_code text NOT NULL,
  minor_digits smallint NOT NULL,
  opening_minor bigint NOT NULL CHECK (opening_minor BETWEEN -9000000000000000 AND 9000000000000000),
  archived_at timestamptz,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, id),
  UNIQUE (workspace_id, owner_user_id, id, currency_code, minor_digits),
  FOREIGN KEY (workspace_id, owner_user_id, export_contract)
    REFERENCES public.foreign_currency_release_permits(workspace_id, owner_user_id, export_contract),
  FOREIGN KEY (currency_code, minor_digits) REFERENCES public.foreign_currency_units(code, minor_digits)
);
CREATE UNIQUE INDEX foreign_currency_accounts_name ON public.foreign_currency_accounts(workspace_id, lower(name));

REVOKE ALL ON public.foreign_currency_units, public.foreign_currency_release_permits, public.foreign_currency_accounts FROM PUBLIC;
