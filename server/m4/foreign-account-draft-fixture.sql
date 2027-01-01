-- Disposable M4 model rehearsal ONLY. Not in the application migration directory.
-- No real currency catalogue, posted ledger amounts, or application grants.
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

CREATE SCHEMA expenseer_m4_fixture;
REVOKE ALL ON SCHEMA expenseer_m4_fixture FROM PUBLIC;

-- Qxx codes here are explicitly fictional identifiers, not supported currencies.
CREATE TABLE expenseer_m4_fixture.currency_units (
  code text NOT NULL PRIMARY KEY CHECK (char_length(code) = 3 AND code ~ '^Q[A-Z]{2}$'),
  minor_digits smallint NOT NULL CHECK (minor_digits BETWEEN 0 AND 3),
  UNIQUE (code, minor_digits)
);

CREATE TABLE expenseer_m4_fixture.foreign_account_drafts (
  workspace_id uuid NOT NULL,
  owner_user_id uuid NOT NULL,
  id uuid NOT NULL,
  name text NOT NULL CHECK (name = btrim(name) AND char_length(name) BETWEEN 1 AND 80 AND name !~ '[[:cntrl:]]'),
  kind text NOT NULL CHECK (kind IN ('cash', 'savings', 'current', 'credit_card')),
  currency_code text NOT NULL,
  minor_digits smallint NOT NULL,
  opening_minor bigint NOT NULL CHECK (opening_minor BETWEEN -9000000000000000 AND 9000000000000000),
  PRIMARY KEY (workspace_id, id),
  FOREIGN KEY (workspace_id, owner_user_id) REFERENCES public.memberships(workspace_id, user_id),
  FOREIGN KEY (currency_code, minor_digits) REFERENCES expenseer_m4_fixture.currency_units(code, minor_digits)
);

CREATE UNIQUE INDEX foreign_account_draft_name
  ON expenseer_m4_fixture.foreign_account_drafts(workspace_id, lower(name));

REVOKE ALL ON ALL TABLES IN SCHEMA expenseer_m4_fixture FROM PUBLIC;
