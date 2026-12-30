import { hashPassword } from './security.ts';
import { randomUUID } from 'node:crypto';
import { consumeToken, register } from './auth.ts';
import { loadConfig } from './config.ts';
import { database, inTransaction } from './db.ts';
import { createTransaction } from './ledger.ts';
import { migrate } from './migrate.ts';
import { categories, createAccount, runCommand } from './model.ts';
import { fixtureAccounts, fixtureMonth, fixtureTransactions } from '../shared/fixture.ts';
import type { TransactionInput } from '../shared/contracts.ts';

const config = loadConfig();
if (!config.localTest) throw new Error('Synthetic seeding requires EXPENSEER_LOCAL_TEST=1 in local development.');
const pool = database(config.databaseUrl);
const ownerEmail = 'fixture.owner@example.test';
const ownerPassword = 'Fictional-Ledger-M1-2026!';
const adminEmail = 'fixture.ops@example.test';
const adminPassword = 'Fictional-Operations-M1-2026!';
const recordKey = (index: number) => '90ca1f11-e1d4-4d1e-8a95-' + String(index).padStart(12, '0');
try {
  await migrate(pool);
  const owner = await register(pool, { name: 'Asha Rao', email: ownerEmail, password: ownerPassword }, true);
  if (owner.localToken) await consumeToken(pool, 'verify', owner.localToken);
  const scope = (await pool.query<{ workspaceId: string; userId: string }>(`SELECT m.workspace_id AS "workspaceId", m.user_id AS "userId"
    FROM users u JOIN memberships m ON m.user_id = u.id WHERE u.email = $1 AND u.verified_at IS NOT NULL`, [ownerEmail])).rows[0];
  if (!scope) throw new Error('The synthetic owner is unavailable.');
  const ids = new Map<string, string>();
  for (const [index, { key, ...payload }] of fixtureAccounts.entries()) {
    const item = await runCommand(pool, { scope, operation: 'fixture.account', key: recordKey(index + 1), payload },
      client => createAccount(client, scope.workspaceId, payload));
    ids.set(key, item.id);
  }
  const groups = await categories(pool, scope.workspaceId);
  for (const [index, entry] of fixtureTransactions.entries()) {
    const accountId = ids.get(entry.account)!;
    const { kind, amount, occurredAt, notes } = entry;
    const payload: TransactionInput = { kind, amount, occurredAt, notes, accountId,
      ...(entry.destination ? { destinationId: ids.get(entry.destination)! } : {
        categoryId: groups.find(category => category.name === entry.category && category.kind === kind)?.id,
      }),
    };
    if (!payload.destinationId && !payload.categoryId) throw new Error('A synthetic fixture category was renamed.');
    await runCommand(pool, { scope, operation: 'fixture.post', key: recordKey(index + 10), payload },
      client => createTransaction(client, scope.workspaceId, payload));
  }
  const passwordHash = await hashPassword(adminPassword);
  await inTransaction(pool, async client => {
    const result = await client.query<{ id: string }>(`INSERT INTO users (id, email, name, password_hash, verified_at)
      VALUES ($1, $2, $3, $4, now()) ON CONFLICT (email) DO NOTHING RETURNING id`,
    [randomUUID(), adminEmail, 'Expenseer Fixture Operations', passwordHash]);
    if (result.rowCount) await client.query('INSERT INTO operational_admins (user_id) VALUES ($1)', [result.rows[0].id]);
    else {
      const existing = await client.query(`SELECT a.user_id FROM operational_admins a JOIN users u ON u.id = a.user_id
        WHERE u.email = $1`, [adminEmail]);
      if (!existing.rowCount) throw new Error('The fixture operations email already belongs to a non-admin account.');
    }
  });
  console.log('Fictional Expenseer owner and operations accounts are ready. Select ' + fixtureMonth + ' for reconciliation.');
} finally {
  await pool.end();
}