-- Disposable manual investment rehearsal only. NOT an ordinary or prospective production migration.
DO $$
BEGIN
  IF current_database() <> 'expenseer_test' OR current_user <> 'expenseer_test'
      OR session_user <> current_user OR inet_server_addr() IS DISTINCT FROM inet '127.0.0.1'
      OR inet_server_port() IS DISTINCT FROM 55432
      OR has_database_privilege(current_user, 'expenseer_dev', 'CONNECT')
      OR (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    RAISE EXCEPTION 'Manual investment fixture requires its dedicated disposable database';
  END IF;
END;
$$;
CREATE SCHEMA expenseer_investment_fixture;
REVOKE ALL ON SCHEMA expenseer_investment_fixture FROM PUBLIC;
CREATE TABLE expenseer_investment_fixture.holdings (
  workspace_id uuid NOT NULL, owner_user_id uuid NOT NULL, id uuid NOT NULL,
  label text NOT NULL CHECK(label=btrim(label) AND char_length(label) BETWEEN 1 AND 80 AND label !~ '[[:cntrl:]]'),
  acquired_date date NOT NULL CHECK(acquired_date BETWEEN DATE '0001-01-01' AND DATE '9999-12-31'),
  historical_cost_paise bigint NOT NULL CHECK(historical_cost_paise BETWEEN 0 AND 9000000000000000),
  PRIMARY KEY(workspace_id,id), UNIQUE(workspace_id,owner_user_id,id),
  FOREIGN KEY(workspace_id,owner_user_id) REFERENCES public.memberships(workspace_id,user_id)
);
CREATE TABLE expenseer_investment_fixture.valuations (
  workspace_id uuid NOT NULL, owner_user_id uuid NOT NULL, holding_id uuid NOT NULL, id uuid NOT NULL,
  valuation_date date NOT NULL CHECK(valuation_date BETWEEN DATE '0001-01-01' AND DATE '9999-12-31'),
  recorded_value_paise bigint NOT NULL CHECK(recorded_value_paise BETWEEN 0 AND 9000000000000000),
  PRIMARY KEY(workspace_id,id), UNIQUE(workspace_id,holding_id,valuation_date),
  FOREIGN KEY(workspace_id,owner_user_id,holding_id) REFERENCES expenseer_investment_fixture.holdings(workspace_id,owner_user_id,id)
);
CREATE INDEX investment_fixture_valuations_holding ON expenseer_investment_fixture.valuations(workspace_id,owner_user_id,holding_id,valuation_date);
CREATE FUNCTION expenseer_investment_fixture.reject_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Manual investment fixture records are immutable' USING ERRCODE='23514';
END;
$$;
CREATE TRIGGER holding_immutable BEFORE UPDATE OR DELETE ON expenseer_investment_fixture.holdings
  FOR EACH ROW EXECUTE FUNCTION expenseer_investment_fixture.reject_mutation();
CREATE TRIGGER holding_no_truncate BEFORE TRUNCATE ON expenseer_investment_fixture.holdings
  FOR EACH STATEMENT EXECUTE FUNCTION expenseer_investment_fixture.reject_mutation();
CREATE TRIGGER valuation_immutable BEFORE UPDATE OR DELETE ON expenseer_investment_fixture.valuations
  FOR EACH ROW EXECUTE FUNCTION expenseer_investment_fixture.reject_mutation();
CREATE TRIGGER valuation_no_truncate BEFORE TRUNCATE ON expenseer_investment_fixture.valuations
  FOR EACH STATEMENT EXECUTE FUNCTION expenseer_investment_fixture.reject_mutation();
REVOKE ALL ON ALL TABLES IN SCHEMA expenseer_investment_fixture FROM PUBLIC;
REVOKE ALL ON FUNCTION expenseer_investment_fixture.reject_mutation() FROM PUBLIC;
