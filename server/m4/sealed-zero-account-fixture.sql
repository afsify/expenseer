-- Disposable trusted-writer zero-opening account transaction only.
-- NOT a production migration or general writer. See scope/limits in docs.
DO $$
BEGIN
 IF current_database()<>'expenseer_test' OR current_user<>'expenseer_test' OR current_user<>session_user
  OR inet_server_addr() IS DISTINCT FROM inet '127.0.0.1' OR inet_server_port() IS DISTINCT FROM 55432
  OR has_database_privilege(current_user,'expenseer_dev','CONNECT')
  OR (SELECT rolsuper OR rolbypassrls FROM pg_roles WHERE rolname=current_user)
  OR (SELECT count(*) FROM pg_roles WHERE rolname IN ('expenseer_fx_broker_test','expenseer_fx_writer_test','expenseer_fx_runtime_test')
    AND rolcanlogin AND NOT rolsuper AND NOT rolbypassrls AND NOT rolcreatedb AND NOT rolcreaterole AND NOT rolreplication
    AND NOT EXISTS(SELECT 1 FROM pg_auth_members m WHERE m.member=pg_roles.oid))<>3
  OR to_regclass('public.foreign_currency_accounts') IS NULL OR to_regclass('public.foreign_currency_transfer_records') IS NULL
 THEN RAISE EXCEPTION 'Disposable zero-opening fixture required'; END IF;
END;
$$;
CREATE SCHEMA expenseer_zero_account_fixture;
REVOKE ALL ON SCHEMA expenseer_zero_account_fixture FROM PUBLIC;
CREATE TABLE expenseer_zero_account_fixture.authority(
 workspace_id uuid PRIMARY KEY,principal_id uuid NOT NULL,generation bigint NOT NULL DEFAULT 1 CHECK(generation>0),
 active boolean NOT NULL DEFAULT true,
 FOREIGN KEY(workspace_id,principal_id) REFERENCES public.memberships(workspace_id,user_id)
);
CREATE TABLE expenseer_zero_account_fixture.proofs(
 digest bytea PRIMARY KEY CHECK(octet_length(digest)=32),
 workspace_id uuid NOT NULL,principal_id uuid NOT NULL,generation bigint NOT NULL CHECK(generation>0),
 request_id uuid NOT NULL,name text NOT NULL CHECK(name~'^fixture-[a-z0-9-]{1,63}$'),
 currency_code text NOT NULL,minor_digits smallint NOT NULL,
 contract text NOT NULL CHECK(contract IN ('personal-currency-v2','personal-currency-v3')),
 audience text NOT NULL CHECK(audience='zero-account-fixture-v1'),
 operation text NOT NULL DEFAULT 'create-zero-opening-account' CHECK(operation='create-zero-opening-account'),
 expires_at timestamptz NOT NULL CHECK(isfinite(expires_at)),
 FOREIGN KEY(workspace_id,principal_id) REFERENCES public.memberships(workspace_id,user_id),
 FOREIGN KEY(currency_code,minor_digits) REFERENCES public.foreign_currency_units(code,minor_digits)
);
CREATE TABLE expenseer_zero_account_fixture.attempts(
 transaction_id xid8 PRIMARY KEY,proof_digest bytea NOT NULL REFERENCES expenseer_zero_account_fixture.proofs(digest),
 workspace_id uuid NOT NULL,principal_id uuid NOT NULL,generation bigint NOT NULL,
 request_id uuid NOT NULL,contract text NOT NULL,result jsonb NOT NULL,
 complete boolean NOT NULL DEFAULT false
);
CREATE TABLE expenseer_zero_account_fixture.receipts(
 workspace_id uuid NOT NULL,principal_id uuid NOT NULL,request_id uuid NOT NULL,generation bigint NOT NULL,
 contract text NOT NULL,result jsonb NOT NULL,PRIMARY KEY(workspace_id,principal_id,request_id),
 FOREIGN KEY(workspace_id,request_id) REFERENCES public.foreign_currency_accounts(workspace_id,id)
);
CREATE FUNCTION expenseer_zero_account_fixture.guard(p_role text) RETURNS void
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
 IF session_user<>p_role OR current_database()<>'expenseer_test' OR inet_server_addr() IS DISTINCT FROM inet '127.0.0.1'
 OR inet_server_port() IS DISTINCT FROM 55432 OR has_database_privilege(session_user,'expenseer_dev','CONNECT')
 OR current_setting('transaction_isolation')<>'read committed' OR current_setting('transaction_read_only')<>'off'
 THEN RAISE EXCEPTION 'fixture_zero_authority_denied' USING ERRCODE='42501'; END IF;
END;
$$;
CREATE FUNCTION expenseer_zero_account_fixture.lock_scope(p_workspace uuid) RETURNS void
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
 IF p_workspace IS NULL THEN RAISE EXCEPTION 'fixture_zero_authority_denied' USING ERRCODE='42501'; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('expenseer:workspace-mutation:v1:'||p_workspace::text,0));
 PERFORM pg_advisory_xact_lock(hashtextextended('expenseer:foreign-currency-account:v1:'||p_workspace::text,0));
END;
$$;
CREATE FUNCTION expenseer_zero_account_fixture.generation(p_workspace uuid,p_principal uuid) RETURNS bigint
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE gen bigint;
BEGIN
 SELECT generation INTO gen FROM expenseer_zero_account_fixture.authority
 WHERE workspace_id=p_workspace AND principal_id=p_principal AND active FOR SHARE;
 IF NOT FOUND THEN RAISE EXCEPTION 'fixture_zero_authority_denied' USING ERRCODE='42501'; END IF;
 RETURN gen;
END;
$$;
-- Exact existing owner and release permit semantics. Definer holds real rows
-- in the same transaction as candidate + actual TS admission; no UPDATE grant.
CREATE FUNCTION expenseer_zero_account_fixture.policy(p_workspace uuid,p_principal uuid,p_contract text,p_currency text)
RETURNS smallint LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE digits smallint;
BEGIN
 IF p_contract NOT IN ('personal-currency-v2','personal-currency-v3') OR p_contract IS NULL
 THEN RAISE EXCEPTION 'fixture_zero_authority_denied' USING ERRCODE='42501'; END IF;
 PERFORM 1 FROM public.memberships m JOIN public.users u ON u.id=m.user_id AND u.verified_at IS NOT NULL
 JOIN public.subscriptions s ON s.workspace_id=m.workspace_id AND s.plan_code='free' AND s.status='active'
 JOIN public.foreign_currency_release_permits a ON a.workspace_id=m.workspace_id AND a.owner_user_id=m.user_id
 WHERE m.workspace_id=p_workspace AND m.user_id=p_principal AND m.role='owner' AND a.export_contract='personal-currency-v2'
 AND NOT EXISTS(SELECT 1 FROM public.operational_admins adm WHERE adm.user_id=m.user_id) FOR SHARE OF m,u,s,a;
 IF NOT FOUND THEN RAISE EXCEPTION 'fixture_zero_authority_denied' USING ERRCODE='42501'; END IF;
 IF p_contract='personal-currency-v3' THEN
  PERFORM 1 FROM public.foreign_currency_transfer_release_permits p WHERE p.workspace_id=p_workspace AND p.owner_user_id=p_principal
   AND p.account_export_contract='personal-currency-v2' AND p.export_contract='personal-currency-v3' FOR SHARE OF p;
  IF NOT FOUND THEN RAISE EXCEPTION 'fixture_zero_authority_denied' USING ERRCODE='42501'; END IF;
 END IF;
 SELECT minor_digits INTO digits FROM public.foreign_currency_units WHERE code=p_currency FOR SHARE;
 IF NOT FOUND OR NOT ((p_currency IN ('AED','EUR','GBP','USD') AND digits=2) OR (p_currency='JPY' AND digits=0) OR (p_currency='KWD' AND digits=3))
 THEN RAISE EXCEPTION 'fixture_zero_authority_denied' USING ERRCODE='42501'; END IF;
 RETURN digits;
END;
$$;
CREATE FUNCTION expenseer_zero_account_fixture.issue(
 p_workspace uuid,p_principal uuid,p_request uuid,p_name text,p_currency text,p_contract text,p_audience text,p_ttl integer)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE gen bigint;digits smallint;opaque text;
BEGIN
 PERFORM expenseer_zero_account_fixture.guard('expenseer_fx_broker_test');
 IF p_request IS NULL OR p_name IS NULL OR p_name!~'^fixture-[a-z0-9-]{1,63}$' OR p_currency IS NULL
 OR p_audience IS DISTINCT FROM 'zero-account-fixture-v1' OR p_ttl IS NULL OR p_ttl NOT BETWEEN 1 AND 60
 THEN RAISE EXCEPTION 'fixture_zero_authority_denied' USING ERRCODE='42501'; END IF;
 PERFORM expenseer_zero_account_fixture.lock_scope(p_workspace);
 gen:=expenseer_zero_account_fixture.generation(p_workspace,p_principal);
 digits:=expenseer_zero_account_fixture.policy(p_workspace,p_principal,p_contract,p_currency);
 opaque:=gen_random_uuid()::text||gen_random_uuid()::text;
 INSERT INTO expenseer_zero_account_fixture.proofs(digest,workspace_id,principal_id,generation,request_id,name,currency_code,minor_digits,contract,audience,expires_at)
 VALUES(sha256(convert_to(opaque,'UTF8')),p_workspace,p_principal,gen,p_request,p_name,p_currency,digits,p_contract,p_audience,clock_timestamp()+make_interval(secs=>p_ttl));
 RETURN opaque;
END;
$$;
CREATE FUNCTION expenseer_zero_account_fixture.set_active(p_workspace uuid,p_principal uuid,p_active boolean)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 PERFORM expenseer_zero_account_fixture.guard('expenseer_fx_broker_test');
 IF p_active IS NULL THEN RAISE EXCEPTION 'fixture_zero_authority_denied' USING ERRCODE='42501'; END IF;
 PERFORM expenseer_zero_account_fixture.lock_scope(p_workspace);
 UPDATE expenseer_zero_account_fixture.authority SET active=p_active,generation=generation+1
 WHERE workspace_id=p_workspace AND principal_id=p_principal AND active IS DISTINCT FROM p_active;
 IF NOT FOUND THEN RAISE EXCEPTION 'fixture_zero_authority_denied' USING ERRCODE='42501'; END IF;
END;
$$;
CREATE FUNCTION expenseer_zero_account_fixture.current_proof(p_digest bytea)
RETURNS expenseer_zero_account_fixture.proofs LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE bound expenseer_zero_account_fixture.proofs%ROWTYPE;gen bigint;digits smallint;
BEGIN
 SELECT * INTO bound FROM expenseer_zero_account_fixture.proofs WHERE digest=p_digest;
 IF NOT FOUND THEN RAISE EXCEPTION 'fixture_zero_authority_denied' USING ERRCODE='42501'; END IF;
 PERFORM expenseer_zero_account_fixture.lock_scope(bound.workspace_id);
 SELECT * INTO bound FROM expenseer_zero_account_fixture.proofs WHERE digest=p_digest FOR SHARE;
 IF NOT FOUND OR bound.expires_at<=clock_timestamp() THEN RAISE EXCEPTION 'fixture_zero_authority_denied' USING ERRCODE='42501'; END IF;
 gen:=expenseer_zero_account_fixture.generation(bound.workspace_id,bound.principal_id);
 digits:=expenseer_zero_account_fixture.policy(bound.workspace_id,bound.principal_id,bound.contract,bound.currency_code);
 IF gen IS DISTINCT FROM bound.generation OR digits IS DISTINCT FROM bound.minor_digits OR bound.expires_at<=clock_timestamp()
 THEN RAISE EXCEPTION 'fixture_zero_authority_denied' USING ERRCODE='42501'; END IF;
 RETURN bound;
END;
$$;
CREATE FUNCTION expenseer_zero_account_fixture.account_result(p_workspace uuid,p_principal uuid,p_request uuid)
RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE row_data public.foreign_currency_accounts%ROWTYPE;
BEGIN
 SELECT * INTO row_data FROM public.foreign_currency_accounts
 WHERE workspace_id=p_workspace AND owner_user_id=p_principal AND id=p_request FOR SHARE;
 IF NOT FOUND OR row_data.opening_minor<>0 OR row_data.kind<>'savings' OR row_data.version<>1 OR row_data.archived_at IS NOT NULL
 THEN RAISE EXCEPTION 'fixture_zero_authority_denied' USING ERRCODE='42501'; END IF;
 RETURN jsonb_build_object('id',row_data.id,'name',row_data.name,'kind',row_data.kind,'currencyCode',row_data.currency_code,
 'minorDigits',row_data.minor_digits,'openingMinor',row_data.opening_minor::text,'archivedAt',row_data.archived_at,'version',row_data.version,
 'createdAt',to_char(row_data.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'));
END;
$$;
-- Begin exactly one candidate in the trusted writer transaction. Return
-- actor from proof; caller cannot supply an owner, opening amount or kind.
CREATE FUNCTION expenseer_zero_account_fixture.begin_account(
 p_proof text,p_workspace uuid,p_request uuid,p_name text,p_currency text,p_contract text,p_audience text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE bound expenseer_zero_account_fixture.proofs%ROWTYPE;old expenseer_zero_account_fixture.receipts%ROWTYPE;
 proof_digest bytea;candidate jsonb;account_count bigint;
BEGIN
 PERFORM expenseer_zero_account_fixture.guard('expenseer_fx_writer_test');
 IF p_proof IS NULL OR p_proof!~'^[0-9a-f-]{72}$' OR p_workspace IS NULL OR p_request IS NULL OR p_audience IS DISTINCT FROM 'zero-account-fixture-v1'
 THEN RAISE EXCEPTION 'fixture_zero_authority_denied' USING ERRCODE='42501'; END IF;
 proof_digest:=sha256(convert_to(p_proof,'UTF8'));
 bound:=expenseer_zero_account_fixture.current_proof(proof_digest);
 IF bound.workspace_id IS DISTINCT FROM p_workspace OR bound.request_id IS DISTINCT FROM p_request OR bound.name IS DISTINCT FROM p_name
  OR bound.currency_code IS DISTINCT FROM p_currency OR bound.contract IS DISTINCT FROM p_contract
  OR bound.audience IS DISTINCT FROM p_audience
 THEN RAISE EXCEPTION 'fixture_zero_authority_denied' USING ERRCODE='42501'; END IF;
 IF EXISTS(SELECT 1 FROM expenseer_zero_account_fixture.attempts WHERE transaction_id=pg_current_xact_id())
 THEN RAISE EXCEPTION 'fixture_zero_authority_denied' USING ERRCODE='42501'; END IF;
 SELECT * INTO old FROM expenseer_zero_account_fixture.receipts WHERE workspace_id=bound.workspace_id
  AND principal_id=bound.principal_id AND request_id=bound.request_id;
 IF FOUND THEN
  IF old.generation IS DISTINCT FROM bound.generation THEN RAISE EXCEPTION 'fixture_zero_authority_denied' USING ERRCODE='42501'; END IF;
  IF old.contract<>bound.contract OR old.result->>'name'<>bound.name OR old.result->>'currencyCode'<>bound.currency_code
   OR (old.result->>'minorDigits')::smallint<>bound.minor_digits
  THEN RAISE EXCEPTION 'fixture_zero_idempotency_mismatch' USING ERRCODE='23505'; END IF;
  candidate:=expenseer_zero_account_fixture.account_result(bound.workspace_id,bound.principal_id,bound.request_id);
  IF candidate IS DISTINCT FROM old.result THEN RAISE EXCEPTION 'fixture_zero_authority_denied' USING ERRCODE='42501'; END IF;
  RETURN jsonb_build_object('replayed',true,'workspaceId',bound.workspace_id,'userId',bound.principal_id,'contract',bound.contract,'account',old.result);
 END IF;
 IF EXISTS(SELECT 1 FROM public.foreign_currency_accounts WHERE workspace_id=bound.workspace_id AND id=bound.request_id)
 THEN RAISE EXCEPTION 'fixture_zero_idempotency_mismatch' USING ERRCODE='23505'; END IF;
 SELECT count(*) INTO account_count FROM public.foreign_currency_accounts WHERE workspace_id=bound.workspace_id AND owner_user_id=bound.principal_id;
 IF account_count>=1000 THEN RAISE EXCEPTION 'fixture_zero_account_bound' USING ERRCODE='23514'; END IF;
 INSERT INTO public.foreign_currency_accounts(workspace_id,owner_user_id,id,name,kind,currency_code,minor_digits,opening_minor)
 VALUES(bound.workspace_id,bound.principal_id,bound.request_id,bound.name,'savings',bound.currency_code,bound.minor_digits,0);
 candidate:=expenseer_zero_account_fixture.account_result(bound.workspace_id,bound.principal_id,bound.request_id);
 INSERT INTO expenseer_zero_account_fixture.attempts(transaction_id,proof_digest,workspace_id,principal_id,generation,request_id,contract,result)
 VALUES(pg_current_xact_id(),proof_digest,bound.workspace_id,bound.principal_id,bound.generation,bound.request_id,bound.contract,candidate);
 RETURN jsonb_build_object('replayed',false,'workspaceId',bound.workspace_id,'userId',bound.principal_id,'contract',bound.contract,'account',candidate);
END;
$$;
-- Read context is bound to the live DB transaction ID from sealed begin,
-- not caller GUC/session state. Only pending trusted writer can read its
-- exact workspace/principal; no global data/passwords or mutation permission.
CREATE FUNCTION expenseer_zero_account_fixture.can_read_workspace(p_workspace uuid) RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT session_user='expenseer_fx_writer_test' AND EXISTS(SELECT 1 FROM expenseer_zero_account_fixture.attempts
 WHERE transaction_id=pg_current_xact_id_if_assigned() AND workspace_id=p_workspace AND NOT complete)
$$;
CREATE FUNCTION expenseer_zero_account_fixture.can_read_principal(p_principal uuid) RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT session_user='expenseer_fx_writer_test' AND EXISTS(SELECT 1 FROM expenseer_zero_account_fixture.attempts
 WHERE transaction_id=pg_current_xact_id_if_assigned() AND principal_id=p_principal AND NOT complete)
$$;
-- Only the trusted application fixture calls this AFTER exact existing
-- TypeScript V2/V3 snapshot admission succeeds on the SAME client/transaction.
-- A compromised trusted writer role could deliberately lie about TS admission:
-- the DB guard below prevents omission, not an adversarial writer. HOLD release.
CREATE FUNCTION expenseer_zero_account_fixture.finalize_account(p_request uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE pending expenseer_zero_account_fixture.attempts%ROWTYPE;bound expenseer_zero_account_fixture.proofs%ROWTYPE;candidate jsonb;
BEGIN
 PERFORM expenseer_zero_account_fixture.guard('expenseer_fx_writer_test');
 SELECT * INTO pending FROM expenseer_zero_account_fixture.attempts
 WHERE transaction_id=pg_current_xact_id_if_assigned() AND request_id=p_request AND NOT complete FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'fixture_zero_authority_denied' USING ERRCODE='42501'; END IF;
 bound:=expenseer_zero_account_fixture.current_proof(pending.proof_digest);
 IF bound.workspace_id IS DISTINCT FROM pending.workspace_id OR bound.principal_id IS DISTINCT FROM pending.principal_id
  OR bound.generation IS DISTINCT FROM pending.generation OR bound.request_id IS DISTINCT FROM pending.request_id OR bound.contract IS DISTINCT FROM pending.contract
 THEN RAISE EXCEPTION 'fixture_zero_authority_denied' USING ERRCODE='42501'; END IF;
 candidate:=expenseer_zero_account_fixture.account_result(bound.workspace_id,bound.principal_id,bound.request_id);
 IF candidate IS DISTINCT FROM pending.result THEN RAISE EXCEPTION 'fixture_zero_authority_denied' USING ERRCODE='42501'; END IF;
 INSERT INTO expenseer_zero_account_fixture.receipts(workspace_id,principal_id,request_id,generation,contract,result)
 VALUES(bound.workspace_id,bound.principal_id,bound.request_id,bound.generation,bound.contract,candidate);
 UPDATE expenseer_zero_account_fixture.attempts SET complete=true WHERE transaction_id=pending.transaction_id;
 RETURN candidate;
END;
$$;
CREATE FUNCTION expenseer_zero_account_fixture.require_finalized() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 IF NOT EXISTS(SELECT 1 FROM expenseer_zero_account_fixture.attempts WHERE transaction_id=NEW.transaction_id AND complete)
 THEN RAISE EXCEPTION 'fixture_zero_admission_not_finalized' USING ERRCODE='23514'; END IF;
 RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER fixture_zero_finalize_before_commit AFTER INSERT ON expenseer_zero_account_fixture.attempts
 DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION expenseer_zero_account_fixture.require_finalized();

-- Experimental SELECT policies only on these disposable staged relations.
-- Owner definer bypasses RLS; writer cannot alter policies, tables or rows.
ALTER TABLE public.users ENABLE ROW LEVEL SECURITY;
CREATE POLICY fixture_zero_scope ON public.users FOR SELECT TO expenseer_fx_writer_test USING(expenseer_zero_account_fixture.can_read_principal(id));
ALTER TABLE public.memberships ENABLE ROW LEVEL SECURITY;
CREATE POLICY fixture_zero_scope ON public.memberships FOR SELECT TO expenseer_fx_writer_test USING(expenseer_zero_account_fixture.can_read_workspace(workspace_id));
ALTER TABLE public.subscriptions ENABLE ROW LEVEL SECURITY;
CREATE POLICY fixture_zero_scope ON public.subscriptions FOR SELECT TO expenseer_fx_writer_test USING(expenseer_zero_account_fixture.can_read_workspace(workspace_id));
ALTER TABLE public.operational_admins ENABLE ROW LEVEL SECURITY;
CREATE POLICY fixture_zero_scope ON public.operational_admins FOR SELECT TO expenseer_fx_writer_test USING(expenseer_zero_account_fixture.can_read_principal(user_id));
ALTER TABLE public.accounts ENABLE ROW LEVEL SECURITY;
CREATE POLICY fixture_zero_scope ON public.accounts FOR SELECT TO expenseer_fx_writer_test USING(expenseer_zero_account_fixture.can_read_workspace(workspace_id));
ALTER TABLE public.categories ENABLE ROW LEVEL SECURITY;
CREATE POLICY fixture_zero_scope ON public.categories FOR SELECT TO expenseer_fx_writer_test USING(expenseer_zero_account_fixture.can_read_workspace(workspace_id));
ALTER TABLE public.transactions ENABLE ROW LEVEL SECURITY;
CREATE POLICY fixture_zero_scope ON public.transactions FOR SELECT TO expenseer_fx_writer_test USING(expenseer_zero_account_fixture.can_read_workspace(workspace_id));
ALTER TABLE public.foreign_currency_release_permits ENABLE ROW LEVEL SECURITY;
CREATE POLICY fixture_zero_scope ON public.foreign_currency_release_permits FOR SELECT TO expenseer_fx_writer_test USING(expenseer_zero_account_fixture.can_read_workspace(workspace_id));
ALTER TABLE public.foreign_currency_accounts ENABLE ROW LEVEL SECURITY;
CREATE POLICY fixture_zero_scope ON public.foreign_currency_accounts FOR SELECT TO expenseer_fx_writer_test USING(expenseer_zero_account_fixture.can_read_workspace(workspace_id));
ALTER TABLE public.foreign_currency_transfer_records ENABLE ROW LEVEL SECURITY;
CREATE POLICY fixture_zero_scope ON public.foreign_currency_transfer_records FOR SELECT TO expenseer_fx_writer_test USING(expenseer_zero_account_fixture.can_read_workspace(workspace_id));

REVOKE ALL ON ALL TABLES IN SCHEMA expenseer_zero_account_fixture FROM PUBLIC;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA expenseer_zero_account_fixture FROM PUBLIC;
GRANT USAGE ON SCHEMA expenseer_zero_account_fixture TO expenseer_fx_broker_test,expenseer_fx_writer_test,expenseer_fx_runtime_test;
GRANT EXECUTE ON FUNCTION expenseer_zero_account_fixture.issue(uuid,uuid,uuid,text,text,text,text,integer),
 expenseer_zero_account_fixture.set_active(uuid,uuid,boolean) TO expenseer_fx_broker_test;
GRANT EXECUTE ON FUNCTION expenseer_zero_account_fixture.begin_account(text,uuid,uuid,text,text,text,text),
 expenseer_zero_account_fixture.finalize_account(uuid),expenseer_zero_account_fixture.can_read_workspace(uuid),
 expenseer_zero_account_fixture.can_read_principal(uuid) TO expenseer_fx_writer_test;
-- Only columns actually read by exact existing V2/V3 export code, constrained
-- by proof-bound RLS. No password/session, other domain or direct write grant.
GRANT SELECT(id,verified_at) ON public.users TO expenseer_fx_writer_test;
GRANT SELECT(workspace_id,user_id,role) ON public.memberships TO expenseer_fx_writer_test;
GRANT SELECT(workspace_id,plan_code,status) ON public.subscriptions TO expenseer_fx_writer_test;
GRANT SELECT(user_id) ON public.operational_admins TO expenseer_fx_writer_test;
GRANT SELECT(workspace_id,id,name,kind,currency,opening_paise,archived_at,version) ON public.accounts TO expenseer_fx_writer_test;
GRANT SELECT(workspace_id,id,name,kind,archived_at,version) ON public.categories TO expenseer_fx_writer_test;
GRANT SELECT(workspace_id,id,kind,account_id,destination_id,category_id,amount_paise,occurred_at,notes,voided_at,version)
 ON public.transactions TO expenseer_fx_writer_test;
GRANT SELECT(workspace_id,owner_user_id,export_contract) ON public.foreign_currency_release_permits TO expenseer_fx_writer_test;
GRANT SELECT(workspace_id,owner_user_id,id,name,kind,currency_code,minor_digits,opening_minor,version,archived_at,created_at)
 ON public.foreign_currency_accounts TO expenseer_fx_writer_test;
GRANT SELECT(workspace_id,owner_user_id,id,source_id,target_id,source_currency,target_currency,source_digits,target_digits,debit_minor,credit_minor,
 rate_target_per_source,rounded,occurred_at,recorded_at) ON public.foreign_currency_transfer_records TO expenseer_fx_writer_test;
