-- Disposable manual debt rehearsal only. NOT an ordinary or prospective production migration.
DO $$
BEGIN
  IF current_database() <> 'expenseer_test' OR current_user <> 'expenseer_test'
      OR session_user <> current_user OR inet_server_addr() IS DISTINCT FROM inet '127.0.0.1'
      OR inet_server_port() IS DISTINCT FROM 55432
      OR has_database_privilege(current_user, 'expenseer_dev', 'CONNECT')
      OR (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    RAISE EXCEPTION 'Manual debt fixture requires its dedicated disposable database';
  END IF;
END;
$$;
CREATE SCHEMA expenseer_debt_fixture;
REVOKE ALL ON SCHEMA expenseer_debt_fixture FROM PUBLIC;
CREATE TABLE expenseer_debt_fixture.debts (
  workspace_id uuid NOT NULL, owner_user_id uuid NOT NULL, id uuid NOT NULL,
  label text NOT NULL CHECK (label = btrim(label) AND char_length(label) BETWEEN 1 AND 80 AND label !~ '[[:cntrl:]]'),
  opening_date date NOT NULL CHECK (opening_date BETWEEN DATE '0001-01-01' AND DATE '9999-12-31'),
  opening_principal_paise bigint NOT NULL CHECK (opening_principal_paise BETWEEN 1 AND 9000000000000000),
  PRIMARY KEY (workspace_id,id), UNIQUE (workspace_id,owner_user_id,id),
  FOREIGN KEY (workspace_id,owner_user_id) REFERENCES public.memberships(workspace_id,user_id)
);
CREATE TABLE expenseer_debt_fixture.repayments (
  workspace_id uuid NOT NULL, owner_user_id uuid NOT NULL, debt_id uuid NOT NULL, id uuid NOT NULL,
  repayment_date date NOT NULL CHECK (repayment_date BETWEEN DATE '0001-01-01' AND DATE '9999-12-31'),
  principal_paise bigint NOT NULL CHECK (principal_paise BETWEEN 0 AND 9000000000000000),
  cost_paise bigint NOT NULL CHECK (cost_paise BETWEEN 0 AND 9000000000000000),
  CHECK (principal_paise::numeric + cost_paise::numeric BETWEEN 1 AND 9000000000000000),
  PRIMARY KEY (workspace_id,id),
  FOREIGN KEY (workspace_id,owner_user_id,debt_id) REFERENCES expenseer_debt_fixture.debts(workspace_id,owner_user_id,id)
);
CREATE INDEX debt_fixture_repayments_by_debt ON expenseer_debt_fixture.repayments(workspace_id,owner_user_id,debt_id,id);
CREATE FUNCTION expenseer_debt_fixture.reject_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Manual debt fixture records are immutable' USING ERRCODE='23514';
END;
$$;
CREATE TRIGGER debt_immutable BEFORE UPDATE OR DELETE ON expenseer_debt_fixture.debts
  FOR EACH ROW EXECUTE FUNCTION expenseer_debt_fixture.reject_mutation();
CREATE TRIGGER debt_no_truncate BEFORE TRUNCATE ON expenseer_debt_fixture.debts
  FOR EACH STATEMENT EXECUTE FUNCTION expenseer_debt_fixture.reject_mutation();
CREATE TRIGGER repayment_immutable BEFORE UPDATE OR DELETE ON expenseer_debt_fixture.repayments
  FOR EACH ROW EXECUTE FUNCTION expenseer_debt_fixture.reject_mutation();
CREATE TRIGGER repayment_no_truncate BEFORE TRUNCATE ON expenseer_debt_fixture.repayments
  FOR EACH STATEMENT EXECUTE FUNCTION expenseer_debt_fixture.reject_mutation();
REVOKE ALL ON ALL TABLES IN SCHEMA expenseer_debt_fixture FROM PUBLIC;
REVOKE ALL ON FUNCTION expenseer_debt_fixture.reject_mutation() FROM PUBLIC;
