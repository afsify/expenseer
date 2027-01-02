-- Disposable, nonfinancial M4 sealed authority rehearsal. NOT a migration.
-- Real authentication, signed broker integration, FX/ledger writers and
-- production role provisioning are not implemented or authorized.
DO $$
BEGIN
  IF current_database()<>'expenseer_test' OR current_user<>'expenseer_test' OR current_user<>session_user
    OR inet_server_addr() IS DISTINCT FROM inet '127.0.0.1' OR inet_server_port() IS DISTINCT FROM 55432
    OR has_database_privilege(current_user,'expenseer_dev','CONNECT')
    OR (SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname=current_user)
    OR (SELECT count(*) FROM pg_roles WHERE rolname IN ('expenseer_fx_broker_test','expenseer_fx_writer_test','expenseer_fx_runtime_test')
      AND rolcanlogin AND NOT rolsuper AND NOT rolbypassrls AND NOT rolcreatedb AND NOT rolcreaterole AND NOT rolreplication
      AND NOT EXISTS(SELECT 1 FROM pg_auth_members m WHERE m.member=pg_roles.oid))<>3
    THEN RAISE EXCEPTION 'Disposable sealed authority fixture required'; END IF;
END;
$$;
CREATE SCHEMA expenseer_authority_fixture;
REVOKE ALL ON SCHEMA expenseer_authority_fixture FROM PUBLIC;
-- Static synthetic policy snapshots. Broker alone changes generation/active
-- through the locked function; only disposable setup owner seeds other fields.
CREATE TABLE expenseer_authority_fixture.policy(
 workspace_id uuid PRIMARY KEY, principal_id uuid NOT NULL,
 generation bigint NOT NULL DEFAULT 1 CHECK(generation>0),
 active boolean NOT NULL, verified boolean NOT NULL, owner_role boolean NOT NULL,
 free_plan boolean NOT NULL, operational_admin boolean NOT NULL, permit boolean NOT NULL,
 UNIQUE(workspace_id,principal_id)
);
-- Deliberately models the old shared role's ability to mint untrusted sessions.
-- This table cannot mint a sealed proof and is never consulted by the writer.
CREATE TABLE expenseer_authority_fixture.legacy_sessions(
 token text PRIMARY KEY, claimed_principal uuid NOT NULL, claimed_workspace uuid NOT NULL
);
CREATE TABLE expenseer_authority_fixture.proofs(
 digest bytea PRIMARY KEY CHECK(octet_length(digest)=32),
 workspace_id uuid NOT NULL, principal_id uuid NOT NULL, generation bigint NOT NULL CHECK(generation>0),
 command_kind text NOT NULL CHECK(command_kind IN ('fixture-fx','fixture-legacy')),
 command_value text NOT NULL CHECK(command_value IN ('a','b','c')),
 request_id uuid NOT NULL, audience text NOT NULL CHECK(audience='sealed-writer-fixture-v1'),
 expires_at timestamptz NOT NULL CHECK(isfinite(expires_at)),
 FOREIGN KEY(workspace_id,principal_id) REFERENCES expenseer_authority_fixture.policy(workspace_id,principal_id)
);
CREATE TABLE expenseer_authority_fixture.records(
 workspace_id uuid NOT NULL, principal_id uuid NOT NULL, record_id uuid NOT NULL,
 command_kind text NOT NULL CHECK(command_kind IN ('fixture-fx','fixture-legacy')),
 command_value text NOT NULL CHECK(command_value IN ('a','b','c')),
 PRIMARY KEY(workspace_id,principal_id,record_id),
 FOREIGN KEY(workspace_id,principal_id) REFERENCES expenseer_authority_fixture.policy(workspace_id,principal_id)
);
CREATE TABLE expenseer_authority_fixture.receipts(
 workspace_id uuid NOT NULL, principal_id uuid NOT NULL, request_id uuid NOT NULL, record_id uuid NOT NULL,
 generation bigint NOT NULL CHECK(generation>0),
 command_kind text NOT NULL CHECK(command_kind IN ('fixture-fx','fixture-legacy')),
 command_value text NOT NULL CHECK(command_value IN ('a','b','c')),
 PRIMARY KEY(workspace_id,principal_id,request_id),
 UNIQUE(workspace_id,principal_id,record_id),
 FOREIGN KEY(workspace_id,principal_id,record_id) REFERENCES expenseer_authority_fixture.records(workspace_id,principal_id,record_id)
);
-- Only exact separate session_user login, never caller-controlled Scope, GUC
-- or current_user inside SECURITY DEFINER, establishes role authority.
CREATE FUNCTION expenseer_authority_fixture.guard(p_role text) RETURNS void
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
 IF session_user<>p_role OR current_database()<>'expenseer_test'
   OR inet_server_addr() IS DISTINCT FROM inet '127.0.0.1' OR inet_server_port() IS DISTINCT FROM 55432
   OR current_setting('transaction_isolation')<>'read committed'
   OR current_setting('transaction_read_only')<>'off'
   OR has_database_privilege(session_user,'expenseer_dev','CONNECT')
 THEN RAISE EXCEPTION 'fixture_authority_denied' USING ERRCODE='42501'; END IF;
END;
$$;
-- All authorization mutations and writes serialize on precisely the same lock.
CREATE FUNCTION expenseer_authority_fixture.lock_scope(p_workspace uuid) RETURNS void
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
 IF p_workspace IS NULL THEN RAISE EXCEPTION 'fixture_authority_denied' USING ERRCODE='42501'; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('expenseer:sealed-authority-fixture:v1:'||p_workspace::text,0));
END;
$$;
CREATE FUNCTION expenseer_authority_fixture.require_policy(p_workspace uuid,p_principal uuid)
RETURNS bigint LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE policy_row expenseer_authority_fixture.policy%ROWTYPE;
BEGIN
 SELECT * INTO policy_row FROM expenseer_authority_fixture.policy
  WHERE workspace_id=p_workspace AND principal_id=p_principal FOR SHARE;
 IF NOT FOUND OR NOT policy_row.active OR NOT policy_row.verified OR NOT policy_row.owner_role OR
   NOT policy_row.free_plan OR policy_row.operational_admin OR NOT policy_row.permit
 THEN RAISE EXCEPTION 'fixture_authority_denied' USING ERRCODE='42501'; END IF;
 RETURN policy_row.generation;
END;
$$;
-- An independently trusted synthetic broker session issues an opaque proof.
-- It is bound to literal normalized nonfinancial command tuple + audience,
-- principal/workspace/generation, UUID request and database clock expiration.
-- Only digest is retained. This is NOT an authenticated user broker integration.
CREATE FUNCTION expenseer_authority_fixture.issue_proof(
 p_workspace uuid,p_principal uuid,p_kind text,p_value text,p_request uuid,p_audience text,p_ttl integer)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE proof_value text; current_generation bigint;
BEGIN
 PERFORM expenseer_authority_fixture.guard('expenseer_fx_broker_test');
 IF p_principal IS NULL OR p_kind IS NULL OR p_kind NOT IN ('fixture-fx','fixture-legacy')
  OR p_value IS NULL OR p_value NOT IN ('a','b','c') OR p_request IS NULL
  OR p_audience IS DISTINCT FROM 'sealed-writer-fixture-v1' OR p_ttl IS NULL OR p_ttl NOT BETWEEN 1 AND 60
 THEN RAISE EXCEPTION 'fixture_authority_denied' USING ERRCODE='42501'; END IF;
 PERFORM expenseer_authority_fixture.lock_scope(p_workspace);
 current_generation:=expenseer_authority_fixture.require_policy(p_workspace,p_principal);
 proof_value:=gen_random_uuid()::text||gen_random_uuid()::text;
 INSERT INTO expenseer_authority_fixture.proofs(digest,workspace_id,principal_id,generation,command_kind,command_value,request_id,audience,expires_at)
 VALUES(sha256(convert_to(proof_value,'UTF8')),p_workspace,p_principal,current_generation,p_kind,p_value,p_request,p_audience,
  clock_timestamp()+make_interval(secs=>p_ttl));
 RETURN proof_value;
END;
$$;
CREATE FUNCTION expenseer_authority_fixture.set_active(p_workspace uuid,p_principal uuid,p_active boolean)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 PERFORM expenseer_authority_fixture.guard('expenseer_fx_broker_test');
 IF p_principal IS NULL OR p_active IS NULL THEN RAISE EXCEPTION 'fixture_authority_denied' USING ERRCODE='42501'; END IF;
 PERFORM expenseer_authority_fixture.lock_scope(p_workspace);
 UPDATE expenseer_authority_fixture.policy SET active=p_active,generation=generation+1
  WHERE workspace_id=p_workspace AND principal_id=p_principal AND active IS DISTINCT FROM p_active;
 IF NOT FOUND THEN RAISE EXCEPTION 'fixture_authority_denied' USING ERRCODE='42501'; END IF;
END;
$$;
-- One sealed writer function, owner-executed row locks, explicit search path,
-- no dynamic SQL, no direct writes or authorization-table UPDATE granted to
-- any calling role. The proof supplies principal; caller cannot choose actor.
CREATE FUNCTION expenseer_authority_fixture.write_record(
 p_proof text,p_workspace uuid,p_kind text,p_value text,p_request uuid,p_audience text)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE bound expenseer_authority_fixture.proofs%ROWTYPE;
 previous expenseer_authority_fixture.receipts%ROWTYPE;
 proof_digest bytea; current_generation bigint; new_record uuid; record_count bigint;
BEGIN
 PERFORM expenseer_authority_fixture.guard('expenseer_fx_writer_test');
 IF p_proof IS NULL OR p_proof !~ '^[0-9a-f-]{72}$' OR p_workspace IS NULL OR p_kind IS NULL OR p_value IS NULL OR p_request IS NULL
  OR p_audience IS DISTINCT FROM 'sealed-writer-fixture-v1'
 THEN RAISE EXCEPTION 'fixture_authority_denied' USING ERRCODE='42501'; END IF;
 proof_digest:=sha256(convert_to(p_proof,'UTF8'));
 -- Establish scope using only immutable bound metadata, no authority decision
 -- before the workspace lock. Fresh proof/policy/clock checks after lock.
 SELECT * INTO bound FROM expenseer_authority_fixture.proofs WHERE digest=proof_digest;
 IF NOT FOUND OR bound.workspace_id IS DISTINCT FROM p_workspace
 THEN RAISE EXCEPTION 'fixture_authority_denied' USING ERRCODE='42501'; END IF;
 PERFORM expenseer_authority_fixture.lock_scope(bound.workspace_id);
 SELECT * INTO bound FROM expenseer_authority_fixture.proofs WHERE digest=proof_digest FOR SHARE;
 IF NOT FOUND OR bound.workspace_id IS DISTINCT FROM p_workspace OR bound.command_kind IS DISTINCT FROM p_kind
  OR bound.command_value IS DISTINCT FROM p_value OR bound.request_id IS DISTINCT FROM p_request
  OR bound.audience IS DISTINCT FROM p_audience OR bound.expires_at<=clock_timestamp()
 THEN RAISE EXCEPTION 'fixture_authority_denied' USING ERRCODE='42501'; END IF;
 current_generation:=expenseer_authority_fixture.require_policy(bound.workspace_id,bound.principal_id);
 IF current_generation IS DISTINCT FROM bound.generation
 THEN RAISE EXCEPTION 'fixture_authority_denied' USING ERRCODE='42501'; END IF;
 -- Current authority is checked even on a replay. Same scoped request/body
 -- returns original ID; mismatch cannot create or expose another result.
 SELECT * INTO previous FROM expenseer_authority_fixture.receipts
  WHERE workspace_id=bound.workspace_id AND principal_id=bound.principal_id AND request_id=bound.request_id;
 IF FOUND THEN
  IF previous.generation IS DISTINCT FROM bound.generation THEN RAISE EXCEPTION 'fixture_authority_denied' USING ERRCODE='42501'; END IF;
  IF previous.command_kind<>bound.command_kind OR previous.command_value<>bound.command_value
  THEN RAISE EXCEPTION 'fixture_idempotency_mismatch' USING ERRCODE='23505'; END IF;
  RETURN previous.record_id;
 END IF;
 new_record:=gen_random_uuid();
 INSERT INTO expenseer_authority_fixture.records(workspace_id,principal_id,record_id,command_kind,command_value)
 VALUES(bound.workspace_id,bound.principal_id,new_record,bound.command_kind,bound.command_value);
 -- A deliberately small synthetic aggregate admission invariant, not financial
 -- export. Both kinds share it. Failure rolls back candidate and receipt.
 SELECT count(*) INTO record_count FROM expenseer_authority_fixture.records WHERE workspace_id=bound.workspace_id;
 IF record_count>2 THEN RAISE EXCEPTION 'fixture_admission_denied' USING ERRCODE='23514'; END IF;
 INSERT INTO expenseer_authority_fixture.receipts(workspace_id,principal_id,request_id,record_id,generation,command_kind,command_value)
 VALUES(bound.workspace_id,bound.principal_id,bound.request_id,new_record,bound.generation,bound.command_kind,bound.command_value);
 RETURN new_record;
END;
$$;
REVOKE ALL ON ALL TABLES IN SCHEMA expenseer_authority_fixture FROM PUBLIC;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA expenseer_authority_fixture FROM PUBLIC;
GRANT USAGE ON SCHEMA expenseer_authority_fixture TO expenseer_fx_broker_test,expenseer_fx_writer_test,expenseer_fx_runtime_test;
GRANT EXECUTE ON FUNCTION expenseer_authority_fixture.issue_proof(uuid,uuid,text,text,uuid,text,integer),
 expenseer_authority_fixture.set_active(uuid,uuid,boolean) TO expenseer_fx_broker_test;
GRANT EXECUTE ON FUNCTION expenseer_authority_fixture.write_record(text,uuid,text,text,uuid,text) TO expenseer_fx_writer_test;
GRANT INSERT ON expenseer_authority_fixture.legacy_sessions TO expenseer_fx_runtime_test;
