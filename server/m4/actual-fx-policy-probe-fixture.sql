-- Strict disposable actual-schema FX policy probe, NOT a migration or writer.
-- Prospective 013/014 are explicitly staged by CI; no actual financial record.
DO $$
BEGIN
 IF current_database()<>'expenseer_test' OR current_user<>'expenseer_test' OR current_user<>session_user
  OR inet_server_addr() IS DISTINCT FROM inet '127.0.0.1' OR inet_server_port() IS DISTINCT FROM 55432
  OR has_database_privilege(current_user,'expenseer_dev','CONNECT')
  OR (SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname=current_user)
  OR (SELECT count(*) FROM pg_roles WHERE rolname IN ('expenseer_fx_broker_test','expenseer_fx_writer_test','expenseer_fx_runtime_test')
    AND rolcanlogin AND NOT rolsuper AND NOT rolbypassrls AND NOT rolcreatedb AND NOT rolcreaterole AND NOT rolreplication
    AND NOT EXISTS(SELECT 1 FROM pg_auth_members m WHERE m.member=pg_roles.oid))<>3
  OR to_regclass('public.foreign_currency_accounts') IS NULL
  OR to_regclass('public.foreign_currency_transfer_records') IS NULL
 THEN RAISE EXCEPTION 'Disposable FX policy probe required'; END IF;
END;
$$;
CREATE SCHEMA expenseer_fx_policy_fixture;
REVOKE ALL ON SCHEMA expenseer_fx_policy_fixture FROM PUBLIC;
-- This synthetic broker generation is NOT a real account/permit lifecycle.
CREATE TABLE expenseer_fx_policy_fixture.authority(
 workspace_id uuid PRIMARY KEY,principal_id uuid NOT NULL,generation bigint NOT NULL DEFAULT 1 CHECK(generation>0),
 active boolean NOT NULL DEFAULT true,
 FOREIGN KEY(workspace_id,principal_id) REFERENCES public.memberships(workspace_id,user_id)
);
CREATE TABLE expenseer_fx_policy_fixture.proofs(
 digest bytea PRIMARY KEY CHECK(octet_length(digest)=32),
 workspace_id uuid NOT NULL,principal_id uuid NOT NULL,generation bigint NOT NULL CHECK(generation>0),
 source_id uuid NOT NULL,target_id uuid NOT NULL CHECK(target_id<>source_id),
 operation text NOT NULL CHECK(operation='inspect-pair-policy'),
 request_id uuid NOT NULL,audience text NOT NULL CHECK(audience='fx-policy-probe-fixture-v1'),
 metadata_digest bytea NOT NULL CHECK(octet_length(metadata_digest)=32),
 expires_at timestamptz NOT NULL CHECK(isfinite(expires_at)),
 FOREIGN KEY(workspace_id,principal_id) REFERENCES public.memberships(workspace_id,user_id)
);
CREATE FUNCTION expenseer_fx_policy_fixture.guard(p_role text) RETURNS void
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
 IF session_user<>p_role OR current_database()<>'expenseer_test' OR inet_server_addr() IS DISTINCT FROM inet '127.0.0.1'
  OR inet_server_port() IS DISTINCT FROM 55432 OR has_database_privilege(session_user,'expenseer_dev','CONNECT')
  OR current_setting('transaction_isolation')<>'read committed' OR current_setting('transaction_read_only')<>'off'
 THEN RAISE EXCEPTION 'fixture_policy_denied' USING ERRCODE='42501'; END IF;
END;
$$;
-- Exactly the existing real ledger/FX advisory lock names and order. No
-- caller-controlled lock name, no broad UPDATE grants or removed row locks.
CREATE FUNCTION expenseer_fx_policy_fixture.lock_scope(p_workspace uuid) RETURNS void
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
 IF p_workspace IS NULL THEN RAISE EXCEPTION 'fixture_policy_denied' USING ERRCODE='42501'; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('expenseer:workspace-mutation:v1:'||p_workspace::text,0));
 PERFORM pg_advisory_xact_lock(hashtextextended('expenseer:foreign-currency-account:v1:'||p_workspace::text,0));
END;
$$;
CREATE FUNCTION expenseer_fx_policy_fixture.current_generation(p_workspace uuid,p_principal uuid)
RETURNS bigint LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE gen bigint;
BEGIN
 SELECT generation INTO gen FROM expenseer_fx_policy_fixture.authority
 WHERE workspace_id=p_workspace AND principal_id=p_principal AND active FOR SHARE;
 IF NOT FOUND THEN RAISE EXCEPTION 'fixture_policy_denied' USING ERRCODE='42501'; END IF;
 RETURN gen;
END;
$$;
-- Actual prospective 013/014 and existing 001 authorization joins, copied
-- as a narrow policy probe (not the mutation service). The definer holds
-- actual FOR SHARE locks under the two advisory locks before proof success.
-- Returns only an internal metadata digest: no opening amounts or ledger.
CREATE FUNCTION expenseer_fx_policy_fixture.require_pair(
 p_workspace uuid,p_principal uuid,p_source uuid,p_target uuid)
RETURNS bytea LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE row_data record; source_code text;target_code text;
 source_digits smallint;target_digits smallint;source_version integer;target_version integer;
 unit_count integer:=0;
BEGIN
 IF p_workspace IS NULL OR p_principal IS NULL OR p_source IS NULL OR p_target IS NULL OR p_source=p_target
 THEN RAISE EXCEPTION 'fixture_policy_denied' USING ERRCODE='42501'; END IF;
 PERFORM 1 FROM public.memberships m
  JOIN public.users u ON u.id=m.user_id AND u.verified_at IS NOT NULL
  JOIN public.subscriptions s ON s.workspace_id=m.workspace_id AND s.plan_code='free' AND s.status='active'
  JOIN public.foreign_currency_release_permits a ON a.workspace_id=m.workspace_id AND a.owner_user_id=m.user_id
  JOIN public.foreign_currency_transfer_release_permits p ON p.workspace_id=m.workspace_id AND p.owner_user_id=m.user_id
    AND p.account_export_contract=a.export_contract
  WHERE m.workspace_id=p_workspace AND m.user_id=p_principal AND m.role='owner'
   AND a.export_contract='personal-currency-v2' AND p.export_contract='personal-currency-v3'
   AND NOT EXISTS(SELECT 1 FROM public.operational_admins adm WHERE adm.user_id=m.user_id)
  FOR SHARE OF m,u,s,a,p;
 IF NOT FOUND THEN RAISE EXCEPTION 'fixture_policy_denied' USING ERRCODE='42501'; END IF;
 FOR row_data IN SELECT id,currency_code,minor_digits,version,archived_at FROM public.foreign_currency_accounts
  WHERE workspace_id=p_workspace AND owner_user_id=p_principal AND id=ANY(ARRAY[p_source,p_target]) ORDER BY id FOR SHARE
 LOOP
  IF row_data.archived_at IS NOT NULL THEN RAISE EXCEPTION 'fixture_policy_denied' USING ERRCODE='42501'; END IF;
  IF row_data.id=p_source THEN source_code:=row_data.currency_code;source_digits:=row_data.minor_digits;source_version:=row_data.version;
  ELSIF row_data.id=p_target THEN target_code:=row_data.currency_code;target_digits:=row_data.minor_digits;target_version:=row_data.version;
  END IF;
 END LOOP;
 IF source_code IS NULL OR target_code IS NULL OR source_code=target_code
 THEN RAISE EXCEPTION 'fixture_policy_denied' USING ERRCODE='42501'; END IF;
 FOR row_data IN SELECT code,minor_digits FROM public.foreign_currency_units WHERE code=ANY(ARRAY[source_code,target_code]) ORDER BY code FOR SHARE
 LOOP
  IF (row_data.code=source_code AND row_data.minor_digits=source_digits)
    OR (row_data.code=target_code AND row_data.minor_digits=target_digits) THEN unit_count:=unit_count+1; END IF;
 END LOOP;
 IF unit_count<>2 THEN RAISE EXCEPTION 'fixture_policy_denied' USING ERRCODE='42501'; END IF;
 RETURN sha256(convert_to(jsonb_build_array(p_source,source_code,source_digits,source_version,p_target,target_code,target_digits,target_version)::text,'UTF8'));
END;
$$;
CREATE FUNCTION expenseer_fx_policy_fixture.issue_probe(
 p_workspace uuid,p_principal uuid,p_source uuid,p_target uuid,p_operation text,p_request uuid,p_audience text,p_ttl integer)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE opaque text;gen bigint;metadata bytea;
BEGIN
 PERFORM expenseer_fx_policy_fixture.guard('expenseer_fx_broker_test');
 IF p_operation IS DISTINCT FROM 'inspect-pair-policy' OR p_request IS NULL OR p_audience IS DISTINCT FROM 'fx-policy-probe-fixture-v1'
  OR p_ttl IS NULL OR p_ttl NOT BETWEEN 1 AND 60
 THEN RAISE EXCEPTION 'fixture_policy_denied' USING ERRCODE='42501'; END IF;
 PERFORM expenseer_fx_policy_fixture.lock_scope(p_workspace);
 gen:=expenseer_fx_policy_fixture.current_generation(p_workspace,p_principal);
 metadata:=expenseer_fx_policy_fixture.require_pair(p_workspace,p_principal,p_source,p_target);
 opaque:=gen_random_uuid()::text||gen_random_uuid()::text;
 INSERT INTO expenseer_fx_policy_fixture.proofs(digest,workspace_id,principal_id,generation,source_id,target_id,operation,request_id,audience,metadata_digest,expires_at)
 VALUES(sha256(convert_to(opaque,'UTF8')),p_workspace,p_principal,gen,p_source,p_target,p_operation,p_request,p_audience,metadata,clock_timestamp()+make_interval(secs=>p_ttl));
 RETURN opaque;
END;
$$;
CREATE FUNCTION expenseer_fx_policy_fixture.set_active(p_workspace uuid,p_principal uuid,p_active boolean)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 PERFORM expenseer_fx_policy_fixture.guard('expenseer_fx_broker_test');
 IF p_active IS NULL OR p_principal IS NULL THEN RAISE EXCEPTION 'fixture_policy_denied' USING ERRCODE='42501'; END IF;
 PERFORM expenseer_fx_policy_fixture.lock_scope(p_workspace);
 UPDATE expenseer_fx_policy_fixture.authority SET active=p_active,generation=generation+1
 WHERE workspace_id=p_workspace AND principal_id=p_principal AND active IS DISTINCT FROM p_active;
 IF NOT FOUND THEN RAISE EXCEPTION 'fixture_policy_denied' USING ERRCODE='42501'; END IF;
END;
$$;
-- No mutation, receipt or posting. The result is a boolean, never the owner,
-- account details, amount, secret, or ledger. A future real write must perform
-- authority check + actual mutation/export admission within the SAME locks and
-- transaction; this result cannot authorize a later write.
CREATE FUNCTION expenseer_fx_policy_fixture.probe_pair(
 p_proof text,p_workspace uuid,p_source uuid,p_target uuid,p_operation text,p_request uuid,p_audience text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE bound expenseer_fx_policy_fixture.proofs%ROWTYPE;proof_digest bytea;gen bigint;metadata bytea;
BEGIN
 PERFORM expenseer_fx_policy_fixture.guard('expenseer_fx_writer_test');
 IF p_proof IS NULL OR p_proof !~ '^[0-9a-f-]{72}$' OR p_workspace IS NULL OR p_source IS NULL OR p_target IS NULL
  OR p_operation IS DISTINCT FROM 'inspect-pair-policy' OR p_request IS NULL OR p_audience IS DISTINCT FROM 'fx-policy-probe-fixture-v1'
 THEN RAISE EXCEPTION 'fixture_policy_denied' USING ERRCODE='42501'; END IF;
 proof_digest:=sha256(convert_to(p_proof,'UTF8'));
 SELECT * INTO bound FROM expenseer_fx_policy_fixture.proofs WHERE digest=proof_digest;
 IF NOT FOUND OR bound.workspace_id IS DISTINCT FROM p_workspace
 THEN RAISE EXCEPTION 'fixture_policy_denied' USING ERRCODE='42501'; END IF;
 PERFORM expenseer_fx_policy_fixture.lock_scope(bound.workspace_id);
 SELECT * INTO bound FROM expenseer_fx_policy_fixture.proofs WHERE digest=proof_digest FOR SHARE;
 IF NOT FOUND OR bound.workspace_id IS DISTINCT FROM p_workspace OR bound.source_id IS DISTINCT FROM p_source
  OR bound.target_id IS DISTINCT FROM p_target OR bound.operation IS DISTINCT FROM p_operation OR bound.request_id IS DISTINCT FROM p_request
  OR bound.audience IS DISTINCT FROM p_audience OR bound.expires_at<=clock_timestamp()
 THEN RAISE EXCEPTION 'fixture_policy_denied' USING ERRCODE='42501'; END IF;
 gen:=expenseer_fx_policy_fixture.current_generation(bound.workspace_id,bound.principal_id);
 metadata:=expenseer_fx_policy_fixture.require_pair(bound.workspace_id,bound.principal_id,bound.source_id,bound.target_id);
 IF gen IS DISTINCT FROM bound.generation OR metadata IS DISTINCT FROM bound.metadata_digest
  OR bound.expires_at<=clock_timestamp()
 THEN RAISE EXCEPTION 'fixture_policy_denied' USING ERRCODE='42501'; END IF;
 RETURN true;
END;
$$;
REVOKE ALL ON ALL TABLES IN SCHEMA expenseer_fx_policy_fixture FROM PUBLIC;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA expenseer_fx_policy_fixture FROM PUBLIC;
GRANT USAGE ON SCHEMA expenseer_fx_policy_fixture TO expenseer_fx_broker_test,expenseer_fx_writer_test,expenseer_fx_runtime_test;
GRANT EXECUTE ON FUNCTION expenseer_fx_policy_fixture.issue_probe(uuid,uuid,uuid,uuid,text,uuid,text,integer),
 expenseer_fx_policy_fixture.set_active(uuid,uuid,boolean) TO expenseer_fx_broker_test;
GRANT EXECUTE ON FUNCTION expenseer_fx_policy_fixture.probe_pair(text,uuid,uuid,uuid,text,uuid,text) TO expenseer_fx_writer_test;
