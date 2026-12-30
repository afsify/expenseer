import type { Pool, PoolClient } from 'pg';
import { consumeToken, register } from './auth.ts';
import { loadManagedPreviewOwner } from './config.ts';
import { database, inTransaction } from './db.ts';
import { migrate } from './migrate.ts';
import { verifyPassword } from './security.ts';

const reviewers = [
  { email: 'expenseer-reviewer-1@example.test', name: 'Fictional reviewer one', secret: 'EXPENSEER_PREVIEW_REVIEWER_ONE_PASSWORD' },
  { email: 'expenseer-reviewer-2@example.test', name: 'Fictional reviewer two', secret: 'EXPENSEER_PREVIEW_REVIEWER_TWO_PASSWORD' },
] as const;
const relations = ['accounts', 'categories', 'expenseer_migrations', 'idempotency_keys', 'ledger_entries',
  'local_auth_tokens', 'memberships', 'operational_admins', 'plans', 'sessions', 'subscriptions', 'transactions', 'users',
  'workspaces'];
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
      const { rows } = await guard.query<{ name: string }>(`SELECT c.relname AS name FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relkind IN ('r','p','v','m','f','S')`);
      if (rows.length) {
        if (rows.length !== relations.length || rows.some(row => !relations.includes(row.name))) {
          throw new Error('Unexpected objects in the preview schema.');
        }
        await checkFictionalScope(guard, fixtures);
      }
      await migrate(pool);
      for (const fixture of fixtures) {
        const issued = await register(pool, fixture, true);
        if (issued.localToken) await consumeToken(pool, 'verify', issued.localToken);
      }
      await checkFictionalScope(guard, fixtures, true);
      await configureRuntimeGrants(pool);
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
