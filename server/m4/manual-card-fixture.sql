-- Disposable manual card statement rehearsal only. NOT an ordinary or prospective production migration.
DO $$
BEGIN
  IF current_database() <> 'expenseer_test' OR current_user <> 'expenseer_test'
      OR session_user <> current_user OR inet_server_addr() IS DISTINCT FROM inet '127.0.0.1'
      OR inet_server_port() IS DISTINCT FROM 55432
      OR has_database_privilege(current_user, 'expenseer_dev', 'CONNECT')
      OR (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    RAISE EXCEPTION 'Manual card statement fixture requires its dedicated disposable database';
  END IF;
END;
$$;
CREATE SCHEMA expenseer_card_fixture;
REVOKE ALL ON SCHEMA expenseer_card_fixture FROM PUBLIC;
-- Only this disposable schema rehearsal adds a reference key to existing accounts.
-- A referenced account cannot silently change kind/currency beneath the statement.
CREATE UNIQUE INDEX card_fixture_account_reference ON public.accounts(workspace_id,id,kind,currency);
CREATE TABLE expenseer_card_fixture.statements (
  workspace_id uuid NOT NULL, owner_user_id uuid NOT NULL, account_id uuid NOT NULL, id uuid NOT NULL,
  account_kind text NOT NULL DEFAULT 'credit_card' CHECK(account_kind='credit_card'),
  currency char(3) NOT NULL DEFAULT 'INR' CHECK(currency='INR'),
  period_start date NOT NULL CHECK(period_start BETWEEN DATE '0001-01-01' AND DATE '9999-12-31'),
  period_end date NOT NULL CHECK(period_end BETWEEN period_start AND DATE '9999-12-31'),
  due_date date NOT NULL CHECK(due_date BETWEEN period_end AND DATE '9999-12-31'),
  billed_paise bigint NOT NULL CHECK(billed_paise BETWEEN 0 AND 9000000000000000),
  billed_principal_paise bigint CHECK(billed_principal_paise BETWEEN 0 AND billed_paise),
  minimum_due_paise bigint CHECK(minimum_due_paise BETWEEN 0 AND billed_paise),
  PRIMARY KEY(workspace_id,id), UNIQUE(workspace_id,owner_user_id,account_id,id),
  FOREIGN KEY(workspace_id,owner_user_id) REFERENCES public.memberships(workspace_id,user_id),
  FOREIGN KEY(workspace_id,account_id,account_kind,currency) REFERENCES public.accounts(workspace_id,id,kind,currency)
);
CREATE TABLE expenseer_card_fixture.credits (
  workspace_id uuid NOT NULL, owner_user_id uuid NOT NULL, account_id uuid NOT NULL, statement_id uuid NOT NULL, id uuid NOT NULL,
  credited_date date NOT NULL CHECK(credited_date BETWEEN DATE '0001-01-01' AND DATE '9999-12-31'),
  credited_paise bigint NOT NULL CHECK(credited_paise BETWEEN 1 AND 9000000000000000),
  PRIMARY KEY(workspace_id,id),
  FOREIGN KEY(workspace_id,owner_user_id,account_id,statement_id) REFERENCES expenseer_card_fixture.statements(workspace_id,owner_user_id,account_id,id)
);
CREATE INDEX card_fixture_statements_period ON expenseer_card_fixture.statements(workspace_id,owner_user_id,account_id,period_start);
CREATE INDEX card_fixture_credits_statement ON expenseer_card_fixture.credits(workspace_id,owner_user_id,account_id,statement_id);
CREATE FUNCTION expenseer_card_fixture.reject_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Manual card fixture records are immutable' USING ERRCODE='23514';
END;
$$;
CREATE TRIGGER statement_immutable BEFORE UPDATE OR DELETE ON expenseer_card_fixture.statements
  FOR EACH ROW EXECUTE FUNCTION expenseer_card_fixture.reject_mutation();
CREATE TRIGGER statement_no_truncate BEFORE TRUNCATE ON expenseer_card_fixture.statements
  FOR EACH STATEMENT EXECUTE FUNCTION expenseer_card_fixture.reject_mutation();
CREATE TRIGGER credit_immutable BEFORE UPDATE OR DELETE ON expenseer_card_fixture.credits
  FOR EACH ROW EXECUTE FUNCTION expenseer_card_fixture.reject_mutation();
CREATE TRIGGER credit_no_truncate BEFORE TRUNCATE ON expenseer_card_fixture.credits
  FOR EACH STATEMENT EXECUTE FUNCTION expenseer_card_fixture.reject_mutation();
REVOKE ALL ON ALL TABLES IN SCHEMA expenseer_card_fixture FROM PUBLIC;
REVOKE ALL ON FUNCTION expenseer_card_fixture.reject_mutation() FROM PUBLIC;
