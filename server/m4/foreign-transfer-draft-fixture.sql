-- Disposable M4 paired-transfer rehearsal. Not a production migration.
DO $$
BEGIN
  IF current_database() <> 'expenseer_test' OR current_user <> 'expenseer_test'
      OR session_user <> current_user OR inet_server_addr() IS DISTINCT FROM inet '127.0.0.1'
      OR inet_server_port() IS DISTINCT FROM 55432
      OR has_database_privilege(current_user, 'expenseer_dev', 'CONNECT')
      OR (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    RAISE EXCEPTION 'M4 rehearsal requires its disposable test database';
  END IF;
END;
$$;

-- This changes only the prior disposable fixture schema, not normal accounts.
ALTER TABLE expenseer_m4_fixture.foreign_account_drafts ADD CONSTRAINT draft_exact_unit
  UNIQUE (workspace_id, owner_user_id, id, currency_code, minor_digits);

-- A single row is an atomic two-leg draft. One missing leg cannot be stored.
CREATE TABLE expenseer_m4_fixture.foreign_transfer_drafts (
  workspace_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  id uuid NOT NULL,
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
  source_factor smallint GENERATED ALWAYS AS
    (CASE source_digits WHEN 0 THEN 1 WHEN 1 THEN 10 WHEN 2 THEN 100 WHEN 3 THEN 1000 END) STORED,
  target_factor smallint GENERATED ALWAYS AS
    (CASE target_digits WHEN 0 THEN 1 WHEN 1 THEN 10 WHEN 2 THEN 100 WHEN 3 THEN 1000 END) STORED,
  PRIMARY KEY (workspace_id, id),
  FOREIGN KEY (workspace_id, owner_user_id) REFERENCES public.memberships(workspace_id, user_id),
  FOREIGN KEY (workspace_id, owner_user_id, source_id, source_currency, source_digits)
    REFERENCES expenseer_m4_fixture.foreign_account_drafts(workspace_id, owner_user_id, id, currency_code, minor_digits),
  FOREIGN KEY (workspace_id, owner_user_id, target_id, target_currency, target_digits)
    REFERENCES expenseer_m4_fixture.foreign_account_drafts(workspace_id, owner_user_id, id, currency_code, minor_digits),
  CHECK (source_id <> target_id AND source_currency <> target_currency),
  -- Independently verify positive target amount rounded once, ties upward:
  -- -d/2 < credit*d - exact numerator <= d/2, with no numeric division.
  CHECK (2 * (credit_minor::numeric * source_factor
    + debit_minor::numeric * rate_target_per_source::numeric * target_factor) > -source_factor
    AND 2 * (credit_minor::numeric * source_factor
    + debit_minor::numeric * rate_target_per_source::numeric * target_factor) <= source_factor),
  CHECK (rounded = (credit_minor::numeric * source_factor
    + debit_minor::numeric * rate_target_per_source::numeric * target_factor <> 0))
);
CREATE INDEX foreign_transfer_draft_source
  ON expenseer_m4_fixture.foreign_transfer_drafts(workspace_id, owner_user_id, source_id);
CREATE INDEX foreign_transfer_draft_target
  ON expenseer_m4_fixture.foreign_transfer_drafts(workspace_id, owner_user_id, target_id);

CREATE VIEW expenseer_m4_fixture.foreign_transfer_draft_legs AS
  SELECT workspace_id, owner_user_id, id AS transfer_id, source_id AS account_id,
    source_currency AS currency_code, source_digits AS minor_digits, debit_minor AS signed_minor
  FROM expenseer_m4_fixture.foreign_transfer_drafts
  UNION ALL
  SELECT workspace_id, owner_user_id, id, target_id,
    target_currency, target_digits, credit_minor
  FROM expenseer_m4_fixture.foreign_transfer_drafts;

REVOKE ALL ON ALL TABLES IN SCHEMA expenseer_m4_fixture FROM PUBLIC;
