import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { inTransaction } from './db.ts';
import { HttpError, conflict } from './error.ts';
import { hashPassword, mayIssueLocalToken, newToken, sha256, verifyPassword } from './security.ts';

const defaultCategories = [
  ['income', 'Salary'], ['income', 'Other income'], ['expense', 'Groceries'],
  ['expense', 'Dining'], ['expense', 'Transport'], ['expense', 'Shopping'],
  ['expense', 'Bills'], ['expense', 'Other expense'],
];

type AuthUser = { id: string; email: string; password_hash: string; verified_at: Date | null };
export type Session = {
  userId: string; name: string; workspaceId: string | null; workspaceName: string | null;
  plan: 'free' | null; showArchivedAccounts: boolean; csrfToken: string; isAdmin: boolean;
};
type Purpose = 'verify' | 'reset';

async function issueToken(client: PoolClient, user: AuthUser, purpose: Purpose, localTest: boolean) {
  if (!mayIssueLocalToken(localTest, user.email)) return {};
  const token = newToken();
  await client.query(`INSERT INTO local_auth_tokens (token_hash, user_id, purpose, expires_at)
    VALUES ($1, $2, $3, now() + interval '20 minutes')
    ON CONFLICT (user_id, purpose) DO UPDATE
    SET token_hash = excluded.token_hash, expires_at = excluded.expires_at`, [sha256(token), user.id, purpose]);
  return { localToken: token };
}

export async function register(pool: Pool, input: { name: string; email: string; password: string }, localTest: boolean) {
  const passwordHash = await hashPassword(input.password);
  return inTransaction(pool, async client => {
    const newUserId = randomUUID();
    const inserted = await client.query<AuthUser>(`INSERT INTO users (id, email, name, password_hash)
      VALUES ($1, $2, $3, $4) ON CONFLICT (email) DO NOTHING RETURNING *`,
    [newUserId, input.email, input.name, passwordHash]);
    const user = inserted.rows[0];
    if (!user) {
      const existing = (await client.query<AuthUser>('SELECT * FROM users WHERE email = $1 FOR UPDATE', [input.email])).rows[0];
      const matches = await verifyPassword(input.password, existing.password_hash);
      return !existing.verified_at && matches ? issueToken(client, existing, 'verify', localTest) : {};
    }
    const workspaceId = randomUUID();
    await client.query('INSERT INTO workspaces (id, name) VALUES ($1, $2)', [workspaceId, input.name + '’s workspace']);
    await client.query("INSERT INTO memberships (workspace_id, user_id, role) VALUES ($1, $2, 'owner')", [workspaceId, user.id]);
    await client.query("INSERT INTO subscriptions (workspace_id, plan_code, status) VALUES ($1, 'free', 'active')", [workspaceId]);
    for (const [kind, name] of defaultCategories) {
      await client.query('INSERT INTO categories (workspace_id, id, kind, name) VALUES ($1, $2, $3, $4)', [workspaceId, randomUUID(), kind, name]);
    }
    return issueToken(client, user, 'verify', localTest);
  });
}

export async function requestReset(pool: Pool, email: string, localTest: boolean) {
  if (!mayIssueLocalToken(localTest, email)) return {};
  return inTransaction(pool, async client => {
    const user = (await client.query<AuthUser>('SELECT * FROM users WHERE email = $1 FOR UPDATE', [email])).rows[0];
    return user?.verified_at ? issueToken(client, user, 'reset', localTest) : {};
  });
}

export async function consumeToken(pool: Pool, purpose: Purpose, token: string, password?: string) {
  const tokenHash = sha256(token);
  const passwordHash = password === undefined ? undefined : await hashPassword(password);
  await inTransaction(pool, async client => {
    const candidate = (await client.query<{ user_id: string }>(
      'SELECT user_id FROM local_auth_tokens WHERE token_hash = $1 AND purpose = $2', [tokenHash, purpose],
    )).rows[0];
    if (!candidate) throw new HttpError(400, 'invalid_token', 'This code is invalid or expired.');
    await client.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [candidate.user_id]);
    const deleted = await client.query<{ user_id: string }>(`DELETE FROM local_auth_tokens
      WHERE token_hash = $1 AND purpose = $2 AND expires_at > now() RETURNING user_id`, [tokenHash, purpose]);
    if (!deleted.rowCount) throw new HttpError(400, 'invalid_token', 'This code is invalid or expired.');
    if (purpose === 'verify') {
      await client.query('UPDATE users SET verified_at = now() WHERE id = $1', [candidate.user_id]);
    } else {
      await client.query('UPDATE users SET password_hash = $2 WHERE id = $1', [candidate.user_id, passwordHash]);
      await client.query('DELETE FROM sessions WHERE user_id = $1', [candidate.user_id]);
    }
  });
}

export async function login(pool: Pool, email: string, password: string, oldToken?: string) {
  return inTransaction(pool, async client => {
    const user = (await client.query<AuthUser>('SELECT * FROM users WHERE email = $1 FOR UPDATE', [email])).rows[0];
    if (!await verifyPassword(password, user?.password_hash)) {
      throw new HttpError(401, 'invalid_credentials', 'Check the email and password.');
    }
    if (!user.verified_at) conflict('verification_required', 'Verify this account before signing in.');
    const token = newToken();
    await client.query('DELETE FROM sessions WHERE user_id = $1 AND expires_at <= now()', [user.id]);
    if (oldToken) await client.query('DELETE FROM sessions WHERE token_hash = $1 AND user_id = $2', [sha256(oldToken), user.id]);
    await client.query(`INSERT INTO sessions (token_hash, user_id, csrf_token, expires_at)
      VALUES ($1, $2, $3, now() + interval '8 hours')`, [sha256(token), user.id, newToken()]);
    return token;
  });
}

export async function sessionFor(pool: Pool, token: string, syntheticOnly = false): Promise<Session | undefined> {
  return (await pool.query<Session>(`SELECT u.id AS "userId", u.name,
      m.workspace_id AS "workspaceId", w.name AS "workspaceName", sub.plan_code AS plan,
      coalesce(m.show_archived_accounts, false) AS "showArchivedAccounts",
      s.csrf_token AS "csrfToken", adm.user_id IS NOT NULL AS "isAdmin"
    FROM sessions s JOIN users u ON u.id = s.user_id
    LEFT JOIN operational_admins adm ON adm.user_id = u.id
    LEFT JOIN memberships m ON m.user_id = u.id AND m.role = 'owner' AND adm.user_id IS NULL
    LEFT JOIN workspaces w ON w.id = m.workspace_id
    LEFT JOIN subscriptions sub ON sub.workspace_id = w.id AND sub.status = 'active'
    WHERE s.token_hash = $1 AND s.expires_at > now() AND u.verified_at IS NOT NULL`
    + (syntheticOnly ? " AND right(u.email, 13) = '@example.test'" : ''), [sha256(token)])).rows[0];
}

export async function logout(pool: Pool, token: string) {
  await pool.query('DELETE FROM sessions WHERE token_hash = $1', [sha256(token)]);
}
