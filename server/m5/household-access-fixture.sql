-- Disposable synthetic M5 metadata only. Never apply as an ordinary migration.
DO $$
BEGIN
  IF current_database()<>'expenseer_test' OR current_user<>'expenseer_test' OR current_user<>session_user
    OR inet_server_addr() IS DISTINCT FROM inet '127.0.0.1' OR inet_server_port() IS DISTINCT FROM 55432
    OR has_database_privilege(current_user,'expenseer_dev','CONNECT')
    OR (SELECT rolsuper FROM pg_roles WHERE rolname=current_user)
  THEN RAISE EXCEPTION 'Household fixture requires isolated disposable database'; END IF;
END;
$$;
CREATE SCHEMA expenseer_household_fixture;
REVOKE ALL ON SCHEMA expenseer_household_fixture FROM PUBLIC;
CREATE TABLE expenseer_household_fixture.households(
  id uuid PRIMARY KEY,
  owner_membership_id uuid NOT NULL,
  owner_role text NOT NULL DEFAULT 'owner' CHECK(owner_role='owner'),
  owner_status text NOT NULL DEFAULT 'active' CHECK(owner_status='active')
);
CREATE TABLE expenseer_household_fixture.memberships(
  household_id uuid NOT NULL REFERENCES expenseer_household_fixture.households(id),
  membership_id uuid NOT NULL,
  principal_id uuid NOT NULL,
  role text NOT NULL CHECK(role IN ('owner','member','viewer')),
  status text NOT NULL CHECK(status IN ('active','revoked')),
  PRIMARY KEY(household_id,membership_id),
  UNIQUE(household_id,membership_id,role),
  UNIQUE(household_id,membership_id,role,status),
  UNIQUE(household_id,membership_id,principal_id,role)
);
CREATE UNIQUE INDEX household_one_owner ON expenseer_household_fixture.memberships(household_id) WHERE role='owner';
CREATE UNIQUE INDEX household_one_active_principal ON expenseer_household_fixture.memberships(household_id,principal_id) WHERE status='active';
ALTER TABLE expenseer_household_fixture.households ADD CONSTRAINT fixture_active_owner
  FOREIGN KEY(id,owner_membership_id,owner_role,owner_status)
  REFERENCES expenseer_household_fixture.memberships(household_id,membership_id,role,status) DEFERRABLE INITIALLY DEFERRED;
-- A revoked generation may never become active again or change role/principal.
CREATE FUNCTION expenseer_household_fixture.guard_generation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' THEN RAISE EXCEPTION 'Membership generation is retained' USING ERRCODE='23514'; END IF;
  IF (NEW.household_id,NEW.membership_id,NEW.principal_id,NEW.role) IS DISTINCT FROM (OLD.household_id,OLD.membership_id,OLD.principal_id,OLD.role)
    OR (OLD.status='revoked' AND NEW.status<>'revoked')
  THEN RAISE EXCEPTION 'Membership generation cannot be repurposed' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER fixture_generation_guard BEFORE UPDATE OR DELETE ON expenseer_household_fixture.memberships
  FOR EACH ROW EXECUTE FUNCTION expenseer_household_fixture.guard_generation();
CREATE TABLE expenseer_household_fixture.accounts(
  household_id uuid NOT NULL REFERENCES expenseer_household_fixture.households(id),
  account_id uuid NOT NULL,
  ledger_kind text NOT NULL DEFAULT 'household' CHECK(ledger_kind='household'),
  PRIMARY KEY(household_id,account_id)
);
CREATE TABLE expenseer_household_fixture.grants(
  household_id uuid NOT NULL,
  membership_id uuid NOT NULL,
  member_role text NOT NULL CHECK(member_role IN ('member','viewer')),
  account_id uuid NOT NULL,
  permission text NOT NULL DEFAULT 'read' CHECK(permission='read'),
  status text NOT NULL CHECK(status IN ('active','revoked')),
  PRIMARY KEY(household_id,membership_id,account_id),
  FOREIGN KEY(household_id,membership_id,member_role) REFERENCES expenseer_household_fixture.memberships(household_id,membership_id,role),
  FOREIGN KEY(household_id,account_id) REFERENCES expenseer_household_fixture.accounts(household_id,account_id)
);
-- Synthetic principal IDs are not public.users identities, email, contact or tokens.
-- Actual acceptance authorization and duplicate pending invitation serialisation
-- are future server-owned operations. This fixture stores evidence only.
CREATE TABLE expenseer_household_fixture.invitations(
  household_id uuid NOT NULL,
  invitation_id uuid NOT NULL,
  created_by_membership_id uuid NOT NULL,
  creator_role text NOT NULL DEFAULT 'owner' CHECK(creator_role='owner'),
  target_principal_id uuid NOT NULL,
  role text NOT NULL CHECK(role IN ('member','viewer')),
  status text NOT NULL CHECK(status IN ('pending','accepted','revoked')),
  created_at timestamptz(3) NOT NULL,
  expires_at timestamptz(3) NOT NULL,
  accepted_membership_id uuid,
  PRIMARY KEY(household_id,invitation_id),
  FOREIGN KEY(household_id,created_by_membership_id,creator_role) REFERENCES expenseer_household_fixture.memberships(household_id,membership_id,role),
  FOREIGN KEY(household_id,accepted_membership_id,target_principal_id,role) REFERENCES expenseer_household_fixture.memberships(household_id,membership_id,principal_id,role),
  CHECK(isfinite(created_at) AND isfinite(expires_at) AND expires_at>created_at),
  CHECK((status='accepted')=(accepted_membership_id IS NOT NULL))
);
REVOKE ALL ON ALL TABLES IN SCHEMA expenseer_household_fixture FROM PUBLIC;
REVOKE ALL ON FUNCTION expenseer_household_fixture.guard_generation() FROM PUBLIC;
