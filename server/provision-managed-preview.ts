import { readFile } from 'node:fs/promises';
import type { Pool, PoolClient } from 'pg';
import { consumeToken, register } from './auth.ts';
import { loadManagedPreviewOwner } from './config.ts';
import { database, inTransaction } from './db.ts';
import { migrate } from './migrate.ts';
import { migrationNames, migrationRoot } from './migration-readiness.ts';
import { sha256, verifyPassword } from './security.ts';

const reviewers = [
  { email: 'expenseer-reviewer-1@example.test', name: 'Fictional reviewer one', secret: 'EXPENSEER_PREVIEW_REVIEWER_ONE_PASSWORD' },
  { email: 'expenseer-reviewer-2@example.test', name: 'Fictional reviewer two', secret: 'EXPENSEER_PREVIEW_REVIEWER_TWO_PASSWORD' },
] as const;
const relations = ['accounts', 'categories', 'expenseer_migrations', 'idempotency_keys', 'ledger_entries',
  'local_auth_tokens', 'memberships', 'operational_admins', 'plans', 'sessions', 'subscriptions', 'transactions', 'users',
  'workspaces'];
const dormant = ['labels', 'transaction_labels', 'monthly_budgets', 'savings_goals', 'planned_payments',
  'recurring_reminders', 'transaction_templates', 'saved_history_filters', 'category_rules'];
const names = ['001_foundation.sql', '002_ledger.sql', '003_transaction_labels.sql', '004_monthly_budgets.sql',
  '005_savings_goals.sql', '006_planned_payments.sql', '007_recurring_reminders.sql', '008_transaction_templates.sql',
  '009_saved_history_filters.sql', '010_category_rules.sql', '011_reporting_exclusions.sql'];
const m1Indexes = [...relations.filter(name => name !== 'ledger_entries').map(name => name + '_pkey'),
  'users_email_key', 'memberships_user_id_key', 'sessions_user', 'local_auth_tokens_user_id_purpose_key',
  'accounts_workspace_id_id_currency_key', 'accounts_name', 'categories_workspace_id_id_kind_key',
  'categories_name', 'transactions_history', 'transactions_account', 'transactions_destination'];
const m3Indexes = [...dormant.map(name => name + '_pkey'), 'labels_workspace_name', 'monthly_budget_expenses',
  'saved_history_filters_owner_name'];

const tableRead = new Set(['expenseer_migrations', 'users', 'workspaces', 'memberships', 'subscriptions',
  'operational_admins', 'sessions', 'accounts', 'categories', 'transactions', 'ledger_entries', 'idempotency_keys']);
const tableInsert = new Set(['sessions', 'accounts', 'categories', 'transactions', 'idempotency_keys']);
const columnUpdates = new Map([
  ['users', ['name']], ['memberships', ['show_archived_accounts']],
  ['accounts', ['name', 'kind', 'opening_paise', 'archived_at', 'version']],
  ['categories', ['name', 'archived_at', 'version']],
  ['transactions', ['kind', 'account_id', 'destination_id', 'category_id', 'amount_paise', 'occurred_at', 'notes', 'voided_at', 'version']],
  ['idempotency_keys', ['response']],
]);

async function checkedMigrations() {
  const actual = await migrationNames();
  if (actual.length !== names.length || actual.some((name, i) => name !== names[i])) {
    throw new Error('Unexpected preview migration files.');
  }
  return Promise.all(names.map(async name => ({ name,
    checksum: sha256((await readFile(new URL(name, migrationRoot), 'utf8')).replaceAll('\r\n', '\n')) })));
}

async function checkRuntimePrivileges(client: PoolClient, complete = false) {
  const { rows: [defaults] } = await client.query<{ unsafe: boolean }>(`SELECT EXISTS (
    SELECT 1 FROM pg_default_acl d CROSS JOIN LATERAL aclexplode(d.defaclacl) acl
    WHERE d.defaclnamespace IN (0, 'public'::regnamespace::oid)
      AND acl.grantee IN (0, 'expenseer_preview_runtime'::regrole::oid))
    OR EXISTS (SELECT 1 FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) acl
      WHERE c.relnamespace = 'public'::regnamespace AND acl.grantee = 0)
    OR EXISTS (SELECT 1 FROM pg_class c JOIN pg_attribute a ON a.attrelid = c.oid
      CROSS JOIN LATERAL aclexplode(a.attacl) acl
      WHERE c.relnamespace = 'public'::regnamespace AND a.attnum > 0 AND acl.grantee = 0) AS unsafe`);
  if (defaults.unsafe) throw new Error('Unexpected preview default privileges.');
  const { rows } = await client.query<{ name: string; column_name: string | null; privilege: string; granted: boolean; delegated: boolean }>(`
    WITH objects AS (SELECT c.oid, c.relname AS name FROM pg_class c
      WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r','v'))
    SELECT o.name, NULL::text AS column_name, p.privilege,
      has_table_privilege('expenseer_preview_runtime', o.oid, p.privilege) AS granted,
      has_table_privilege('expenseer_preview_runtime', o.oid, p.privilege || ' WITH GRANT OPTION') AS delegated
    FROM objects o CROSS JOIN unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER','MAINTAIN']) p(privilege)
    UNION ALL
    SELECT o.name, a.attname::text, p.privilege,
      has_column_privilege('expenseer_preview_runtime', o.oid, a.attnum, p.privilege),
      has_column_privilege('expenseer_preview_runtime', o.oid, a.attnum, p.privilege || ' WITH GRANT OPTION')
    FROM objects o JOIN pg_attribute a ON a.attrelid = o.oid AND a.attnum > 0 AND NOT a.attisdropped
    CROSS JOIN unnest(ARRAY['SELECT','INSERT','UPDATE','REFERENCES']) p(privilege)`);
  for (const { name, column_name, privilege, granted, delegated } of rows) {
    const allowed = (privilege === 'SELECT' && tableRead.has(name)) || (privilege === 'INSERT' && tableInsert.has(name))
      || (privilege === 'DELETE' && column_name === null && name === 'sessions')
      || (privilege === 'UPDATE' && column_name !== null && columnUpdates.get(name)?.includes(column_name) === true);
    if (delegated || (granted && !allowed) || (complete && allowed && !granted)) {
      throw new Error('Unexpected preview runtime privileges.');
    }
  }
}

async function checkSchema(client: PoolClient, expected: Awaited<ReturnType<typeof checkedMigrations>>) {
  const { rows } = await client.query<{ name: string; kind: string; owned: boolean }>(`SELECT c.relname AS name, c.relkind AS kind,
    c.relowner = (SELECT oid FROM pg_roles WHERE rolname = current_user) AS owned
    FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace`);
  const { rows: [foreign] } = await client.query<{ found: boolean }>(`SELECT
    EXISTS (SELECT 1 FROM pg_namespace WHERE nspname NOT IN ('pg_catalog','pg_toast','information_schema','public')
      AND nspname !~ '^pg_(toast_)?temp_[0-9]+$')
    OR EXISTS (SELECT 1 FROM pg_extension WHERE extname <> 'plpgsql')
    OR EXISTS (SELECT 1 FROM pg_proc WHERE pronamespace = 'public'::regnamespace)
    OR EXISTS (SELECT 1 FROM pg_type t WHERE typnamespace = 'public'::regnamespace AND typrelid = 0
      AND NOT EXISTS (SELECT 1 FROM pg_type row_type WHERE row_type.typarray = t.oid AND row_type.typrelid <> 0))
    OR EXISTS (SELECT 1 FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
      WHERE c.relnamespace = 'public'::regnamespace AND NOT t.tgisinternal)
    OR EXISTS (SELECT 1 FROM pg_rewrite r JOIN pg_class c ON c.oid = r.ev_class
      WHERE c.relnamespace = 'public'::regnamespace AND (c.relname <> 'ledger_entries' OR r.rulename <> '_RETURN'))
    OR EXISTS (SELECT 1 FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid
      WHERE c.relnamespace = 'public'::regnamespace)
    OR EXISTS (SELECT 1 FROM pg_event_trigger) AS found`);
  if (foreign.found) throw new Error('Unexpected objects in the preview schema.');
  if (!rows.length) return 0;
  const full = rows.some(row => dormant.includes(row.name));
  const reporting = rows.some(row => row.name === 'reporting_exclusion_events' || row.name === 'reporting_exclusion_events_pkey');
  if (reporting && !full) throw new Error('Unexpected objects in the preview schema.');
  const tables = full ? [...relations, ...dormant, ...(reporting ? ['reporting_exclusion_events'] : [])] : relations;
  const indexes = full ? [...m1Indexes, ...m3Indexes, ...(reporting ? ['reporting_exclusion_events_pkey'] : [])] : m1Indexes;
  const expectedKinds = new Map([...tables.map((name): [string, string] => [name, name === 'ledger_entries' ? 'v' : 'r']),
    ...indexes.map((name): [string, string] => [name, 'i'])]);
  if (rows.length !== expectedKinds.size || rows.some(row => !row.owned || expectedKinds.get(row.name) !== row.kind)) {
    throw new Error('Unexpected objects in the preview schema.');
  }
  const { rows: applied } = await client.query<{ name: string; checksum: string }>(
    'SELECT name, checksum FROM public.expenseer_migrations ORDER BY name');
  const wanted = reporting ? expected : full ? expected.slice(0, 10) : expected.slice(0, 2);
  if (applied.length !== wanted.length || applied.some((row, i) => row.name !== wanted[i].name || row.checksum !== wanted[i].checksum)) {
    throw new Error('Unexpected preview migration metadata.');
  }
  if (full) {
    const { rows: [state] } = await client.query<{ occupied: boolean }>(
      'SELECT ' + [...dormant, ...(reporting ? ['reporting_exclusion_events'] : [])].map(name => 'EXISTS (SELECT 1 FROM public.' + name + ')').join(' OR ') + ' AS occupied');
    if (state.occupied) throw new Error('Dormant preview feature tables must be empty.');
  }
  return wanted.length;
}

const lockKey = "hashtextextended('expenseer:managed-preview-provision:v1', 0)";

export function fictionalReviewers(env: NodeJS.ProcessEnv) {
  const result = reviewers.map(({ email, name, secret }) => {
    const password = env[secret];
    if (!password || password.length !== 64 || !/^[a-fA-F0-9]+$/.test(password)) {
      throw new Error('Supply independent generated reviewer secrets.');
    }
    return { email, name, password };
  });
  if (result[0].password === result[1].password
      || result.some(entry => entry.password === env.EXPENSEER_PREVIEW_OWNER_PASSWORD)) {
    throw new Error('Supply independent generated reviewer secrets.');
  }
  return result;
}

async function ownerIdentity(client: PoolClient) {
  const { rows } = await client.query(`SELECT 1 FROM pg_database d JOIN pg_roles o ON o.oid = d.datdba
    JOIN pg_roles r ON r.rolname = 'expenseer_preview_runtime'
    WHERE d.datname = current_database() AND d.datname = 'expenseer_preview'
      AND o.rolname = 'expenseer_preview_owner' AND current_user = o.rolname AND session_user = o.rolname
      AND current_schemas(false) = ARRAY['public']::name[]
      AND NOT o.rolsuper AND NOT o.rolcreaterole AND NOT o.rolcreatedb AND NOT o.rolreplication AND NOT o.rolbypassrls
      AND NOT EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.member IN (o.oid, r.oid))
      AND EXISTS (SELECT 1 FROM pg_stat_ssl WHERE pid = pg_backend_pid() AND ssl)
      AND NOT r.rolsuper AND NOT r.rolcreaterole AND NOT r.rolcreatedb AND NOT r.rolreplication AND NOT r.rolbypassrls
      AND r.rolcanlogin
      AND NOT has_database_privilege(r.oid, d.oid, 'CREATE')
      AND NOT has_schema_privilege(r.oid, 'public', 'CREATE')`);
  if (rows.length !== 1) throw new Error('Preview database identity or role grants could not be verified.');
}

async function checkFictionalScope(client: PoolClient, fixtures: ReturnType<typeof fictionalReviewers>, complete = false) {
  const { rows: [counts] } = await client.query<{ users: number; workspaces: number; admins: number }>(`SELECT
    (SELECT count(*)::int FROM users) AS users, (SELECT count(*)::int FROM workspaces) AS workspaces,
    (SELECT count(*)::int FROM operational_admins) AS admins`);
  const { rows } = await client.query<{ email: string; name: string; password_hash: string; verified: boolean; workspace: string }>(
    `SELECT u.email, u.name, u.password_hash, u.verified_at IS NOT NULL AS verified, m.workspace_id AS workspace
     FROM users u JOIN memberships m ON m.user_id = u.id AND m.role = 'owner'
     JOIN subscriptions s ON s.workspace_id = m.workspace_id AND s.status = 'active' AND s.plan_code = 'free'
     WHERE u.email = ANY($1::text[])`, [fixtures.map(item => item.email)]);
  if (counts.admins || counts.users !== rows.length || counts.workspaces !== rows.length
      || new Set(rows.map(row => row.workspace)).size !== rows.length
      || (complete && (rows.length !== fixtures.length || rows.some(row => !row.verified)))) {
    throw new Error('Existing preview ownership does not match the fictional fixture.');
  }
  for (const row of rows) {
    const expected = fixtures.find(entry => entry.email === row.email);
    if (!expected || expected.name !== row.name || !await verifyPassword(expected.password, row.password_hash)) {
      throw new Error('Existing reviewer identity does not match the supplied fixture.');
    }
  }
}

async function configureRuntimeGrants(pool: Pool) {
  await inTransaction(pool, async client => {
    await client.query(`GRANT CONNECT ON DATABASE expenseer_preview TO expenseer_preview_runtime;
      GRANT USAGE ON SCHEMA public TO expenseer_preview_runtime;
      GRANT SELECT ON expenseer_migrations, users, workspaces, memberships, subscriptions, operational_admins,
        sessions, accounts, categories, transactions, ledger_entries, idempotency_keys TO expenseer_preview_runtime;
      GRANT UPDATE (name) ON users TO expenseer_preview_runtime;
      GRANT UPDATE (show_archived_accounts) ON memberships TO expenseer_preview_runtime;
      GRANT INSERT, DELETE ON sessions TO expenseer_preview_runtime;
      GRANT INSERT ON accounts, categories, transactions, idempotency_keys TO expenseer_preview_runtime;
      GRANT UPDATE (name, kind, opening_paise, archived_at, version) ON accounts TO expenseer_preview_runtime;
      GRANT UPDATE (name, archived_at, version) ON categories TO expenseer_preview_runtime;
      GRANT UPDATE (kind, account_id, destination_id, category_id, amount_paise, occurred_at, notes, voided_at, version)
        ON transactions TO expenseer_preview_runtime;
      GRANT UPDATE (response) ON idempotency_keys TO expenseer_preview_runtime`);
  });
}

async function provision(env: NodeJS.ProcessEnv) {
  const config = loadManagedPreviewOwner(env);
  const fixtures = fictionalReviewers(env);
  const pool = database(config);
  try {
    const guard = await pool.connect();
    try {
      await ownerIdentity(guard);
      const { rows: [lock] } = await guard.query<{ locked: boolean }>(`SELECT pg_try_advisory_lock(${lockKey}) AS locked`);
      if (!lock.locked) throw new Error('Another preview provisioner owns the database lock.');
      const expected = await checkedMigrations();
      const before = await checkSchema(guard, expected);
      await checkRuntimePrivileges(guard);
      if (before) await checkFictionalScope(guard, fixtures);
      await migrate(pool);
      if (await checkSchema(guard, expected) !== names.length) throw new Error('Preview migration is incomplete.');
      await checkRuntimePrivileges(guard);
      for (const fixture of fixtures) {
        const issued = await register(pool, fixture, true);
        if (issued.localToken) await consumeToken(pool, 'verify', issued.localToken);
      }
      await checkFictionalScope(guard, fixtures, true);
      await configureRuntimeGrants(pool);
      await checkRuntimePrivileges(guard, true);
    } finally {
      // Destroy the session rather than returning a client that may still hold the lock.
      guard.release(true);
    }
  } finally {
    await pool.end();
  }
}

if (import.meta.main) {
  try {
    await provision(process.env);
    console.log('Managed preview migration and fictional reviewer setup completed.');
  } catch {
    console.error('Managed preview provisioning held. Verify the dedicated database, role grants and synthetic fixture inputs.');
    process.exitCode = 1;
  }
}
