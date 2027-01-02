-- Disposable command receipt storage only; never an ordinary migration.
DO $$
BEGIN
  IF current_database()<>'expenseer_test' OR current_user<>'expenseer_test' OR current_user<>session_user
    OR inet_server_addr() IS DISTINCT FROM inet '127.0.0.1' OR inet_server_port() IS DISTINCT FROM 55432
    OR has_database_privilege(current_user,'expenseer_dev','CONNECT')
    OR (SELECT rolsuper FROM pg_roles WHERE rolname=current_user)
  THEN RAISE EXCEPTION 'Household command fixture requires isolated disposable database'; END IF;
END;
$$;
-- Every receipt is bound to an actual synthetic membership generation.
-- Request UUID is an idempotency key, not an invitation/auth token.
CREATE TABLE expenseer_household_fixture.command_receipts(
  household_id uuid NOT NULL,
  principal_id uuid NOT NULL,
  generation_id uuid NOT NULL,
  generation_role text NOT NULL CHECK(generation_role IN ('owner','member','viewer')),
  request_id uuid NOT NULL,
  operation text NOT NULL CHECK(operation IN ('invite','accept-invitation','revoke-invitation','grant-account-read','revoke-account-read','revoke-member')),
  payload_sha256 char(64) NOT NULL CHECK(payload_sha256 ~ '^[0-9a-f]{64}$'),
  receipt jsonb NOT NULL CHECK(jsonb_typeof(receipt)='object' AND octet_length(receipt::text)<=2048),
  PRIMARY KEY(household_id,principal_id,request_id),
  FOREIGN KEY(household_id,generation_id,principal_id,generation_role) REFERENCES expenseer_household_fixture.memberships(household_id,membership_id,principal_id,role)
);
REVOKE ALL ON expenseer_household_fixture.command_receipts FROM PUBLIC;
