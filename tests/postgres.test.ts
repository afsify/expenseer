import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import type { Pool } from 'pg';
import type { Account, Category, Dashboard, Identity, Page, Transaction, TransactionInput } from '../shared/contracts.ts';
import { fixtureAccounts, fixtureMonth, fixtureTransactions } from '../shared/fixture.ts';
import { createApp } from '../server/app.ts';
import { localDatabaseUrl } from '../server/config.ts';
import { database } from '../server/db.ts';
import { createTransaction } from '../server/ledger.ts';
import { migrate } from '../server/migrate.ts';
import { runCommand } from '../server/model.ts';
import { hashPassword } from '../server/security.ts';

async function listen(pool: Pool, localTest = true) {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  server.on('request', createApp({ pool, origin, localTest }));
  return { origin, close: () => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())) };
}

type Auth = { cookie: string; csrf: string };
type Options = { method?: 'POST' | 'PATCH'; input?: unknown; auth?: Auth; key?: string; origin?: string; omitCsrf?: boolean; status?: number };

async function request<T>(origin: string, path: string, options: Options = {}) {
  const headers = new Headers({ Accept: 'application/json' });
  if (options.auth) headers.set('Cookie', options.auth.cookie);
  if (options.method) {
    headers.set('Origin', options.origin ?? origin);
    headers.set('Content-Type', 'application/json');
    headers.set('Idempotency-Key', options.key ?? randomUUID());
    if (options.auth && !options.omitCsrf) headers.set('X-CSRF-Token', options.auth.csrf);
  }
  const response = await fetch(origin + '/api/v1' + path, {
    headers, method: options.method, body: options.method ? JSON.stringify(options.input ?? {}) : undefined,
  });
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const data = await response.json() as T;
  if (options.status !== undefined) assert.equal(response.status, options.status, JSON.stringify(data));
  return { response, data };
}

const password = 'Expenseer-Fixture-Password!';

async function signedIn(origin: string, email: string, secret = password): Promise<Auth> {
  const { response } = await request(origin, '/auth/login', { method: 'POST', input: { email, password: secret }, status: 200 });
  const cookie = response.headers.get('set-cookie')!;
  assert.match(cookie, /HttpOnly/i);
  assert.match(cookie, /SameSite=Strict/i);
  assert.match(cookie, /Max-Age=28800/i);
  const value = cookie.split(';')[0];
  const { data } = await request<Identity>(origin, '/auth/me', { auth: { cookie: value, csrf: '' }, status: 200 });
  return { cookie: value, csrf: data.csrfToken };
}

async function provision(origin: string, email: string, name: string) {
  const input = { email, name, password };
  const { data } = await request<{ localToken: string }>(origin, '/auth/register', { method: 'POST', input, status: 202 });
  assert.match(data.localToken, /^[a-f0-9]{64}$/);
  await request(origin, '/auth/login', { method: 'POST', input: { email, password }, status: 409 });
  await request(origin, '/auth/verify', { method: 'POST', input: { token: data.localToken }, status: 200 });
  await request(origin, '/auth/verify', { method: 'POST', input: { token: data.localToken }, status: 400 });
  return signedIn(origin, email);
}

test('local PostgreSQL M1 milestone gate', async t => {
  const url = localDatabaseUrl(process.env.TEST_DATABASE_URL, 'expenseer_test');
  const pool = database(url);
  let site: Awaited<ReturnType<typeof listen>> | undefined;
  let restarted: Awaited<ReturnType<typeof listen>> | undefined;
  let restartedPool: Pool | undefined;
  try {
    await migrate(pool);
    assert.deepEqual(await migrate(pool), []);
    site = await listen(pool);
    const { origin } = site;
    await request(origin, '/health', { status: 200 });
    await request(origin, '/dashboard', { status: 401 });
    await request(origin, '/exports/transactions', { status: 401 });

    const suffix = randomUUID();
    const firstEmail = 'owner-' + suffix + '@example.test';
    const secondEmail = 'second-' + suffix + '@example.test';
    const a = await provision(origin, firstEmail, 'Fictional Owner');
    const b = await provision(origin, secondEmail, 'Second Owner');
    const { data: aIdentity } = await request<Identity>(origin, '/auth/me', { auth: a, status: 200 });
    assert.equal(aIdentity.plan, 'free');
    assert.equal(aIdentity.currency, 'INR');
    assert.equal(aIdentity.timeZone, 'Asia/Kolkata');
    assert.equal(aIdentity.isAdmin, false);
    await request(origin, '/auth/register', { method: 'POST', input: { email: firstEmail, name: 'Duplicate', password }, status: 202 });
    const scope = (await pool.query<{ workspaceId: string; userId: string }>(`SELECT m.workspace_id AS "workspaceId", m.user_id AS "userId"
      FROM memberships m JOIN users u ON m.user_id = u.id WHERE u.email = $1`, [firstEmail])).rows;
    assert.equal(scope.length, 1);
    const tenant = scope[0];

    const ids = new Map<string, string>();
    const postings: Transaction[] = [];
    const { data: groups } = await request<{ items: Category[] }>(origin, '/categories', { auth: a, status: 200 });
    const group = (name: string) => groups.items.find(category => category.name === name)!.id;
    const makeAccount = (auth: Auth, input: unknown) => request<Account>(origin, '/accounts', { method: 'POST', auth, input, status: 201 });
    for (const { key, ...input } of fixtureAccounts) ids.set(key, (await makeAccount(a, input)).data.id);
    const cash = ids.get('cash')!;
    const savings = ids.get('savings')!;
    const card = ids.get('card')!;

    const post = (input: unknown, options: Options = {}) => request<Transaction>(origin, '/transactions',
      { method: 'POST', auth: a, input, status: 201, ...options });

    for (const entry of fixtureTransactions) {
      const { kind, amount, occurredAt, notes } = entry;
      const input = { kind, amount, occurredAt, notes, accountId: ids.get(entry.account),
        ...(entry.destination ? { destinationId: ids.get(entry.destination) } : { categoryId: group(entry.category!) }),
      };
      postings.push((await post(input)).data);
    }
    const repayment = postings[3];
    const expense = postings[1];
    const dashboard = async (at = origin, auth = a) =>
      (await request<Dashboard>(at, '/dashboard?month=' + fixtureMonth, { auth, status: 200 })).data;

    await t.test('fixture reconciles assets, liabilities and monthly flows', async () => {
      const summary = await dashboard();
      assert.deepEqual([cash, savings, card].map(id => summary.accounts.find(account => account.id === id)?.balancePaise), ['150000', '4700000', '-200000']);
      assert.deepEqual([summary.assetsPaise, summary.liabilitiesPaise, summary.netBalancePaise], ['4850000', '200000', '4650000']);
      assert.deepEqual([summary.incomePaise, summary.expensesPaise, summary.netFlowPaise], ['3000000', '550000', '2450000']);
      const legs = await pool.query<{ signed_paise: string }>(`SELECT signed_paise FROM ledger_entries
        WHERE workspace_id = $1 AND transaction_id = $2 ORDER BY signed_paise`, [tenant.workspaceId, repayment.id]);
      assert.deepEqual(legs.rows.map(row => row.signed_paise), ['-300000', '300000']);
    });

    const other = (await makeAccount(b, { name: 'Second tenant bank', kind: 'current', opening: '25' })).data;
    const otherGroups = (await request<{ items: Category[] }>(origin, '/categories', { auth: b, status: 200 })).data.items;
    const expenseInput = { kind: 'expense', accountId: cash, categoryId: group('Groceries'), amount: '2.01',
      notes: 'Synthetic test purchase', occurredAt: '2026-06-12T09:00:00+05:30' };
    const transferInput: TransactionInput = { kind: 'transfer', accountId: savings, destinationId: card,
      amount: '3000', occurredAt: '2026-06-17T10:00:00+05:30', notes: 'Credit card repayment' };

    await t.test('tenants cannot read, edit, transfer to, or export another tenant’s records', async () => {
      await request(origin, '/accounts/' + cash, { auth: b, status: 404 });
      await request(origin, '/accounts/' + randomUUID(), { auth: b, status: 404 });
      await request(origin, '/transactions/' + expense.id, { auth: b, status: 404 });
      await request(origin, '/accounts/' + cash, { auth: b, method: 'PATCH', input: { version: 1, name: 'Intruding name' }, status: 404 });
      await request(origin, '/categories/' + group('Groceries'), { auth: b, method: 'PATCH', input: { version: 1, name: 'Intruding name' }, status: 404 });
      await request(origin, '/transactions/' + expense.id, { auth: b, method: 'PATCH', input: { version: 1, transaction: expenseInput }, status: 404 });
      await request(origin, '/transactions/' + expense.id + '/void', { auth: b, method: 'POST', input: { version: 1, confirm: true }, status: 404 });
      await post({ ...transferInput, destinationId: other.id }, { status: 404 });
      await post({ ...transferInput, accountId: other.id }, { status: 404 });
      await post({ ...expenseInput, categoryId: otherGroups.find(category => category.name === 'Groceries')!.id }, { status: 404 });
      await post({ ...transferInput, destinationId: savings }, { status: 400 });
      await post({ ...expenseInput, categoryId: group('Salary') }, { status: 400 });
      await post({ ...expenseInput, workspaceId: tenant.workspaceId }, { status: 400 });
      const otherData = (await request<Page<Transaction>>(origin, '/exports/transactions?accountId=' + cash, { auth: b, status: 200 })).data;
      assert.deepEqual(otherData.items, []);
      const categoryData = (await request<Page<Transaction>>(origin, '/transactions?categoryId=' + group('Groceries'), { auth: b, status: 200 })).data;
      assert.deepEqual(categoryData.items, []);
      const privateExport = await request<Page<Transaction>>(origin, '/exports/transactions?limit=2', { auth: a, status: 200 });
      assert.equal(privateExport.data.items.length, 2);
      assert.match(privateExport.response.headers.get('content-disposition') ?? '', /attachment/);
    });

    await t.test('admin access is limited to operations and plan counts', async () => {
      await request(origin, '/admin/overview', { auth: a, status: 403 });
      const id = randomUUID();
      const email = 'ops-' + suffix + '@example.test';
      await pool.query('INSERT INTO users (id, email, name, password_hash, verified_at) VALUES ($1, $2, $3, $4, now())',
        [id, email, 'Fixture Ops', await hashPassword(password)]);
      await pool.query('INSERT INTO operational_admins (user_id) VALUES ($1)', [id]);
      const admin = await signedIn(origin, email);
      const report = (await request<{ counts: object; plans: object[] }>(origin, '/admin/overview', { auth: admin, status: 200 })).data;
      assert.deepEqual(Object.keys(report).sort(), ['counts', 'plans']);
      assert.deepEqual(Object.keys(report.counts).sort(), ['activeSessions', 'users', 'verifiedUsers', 'workspaces']);
      assert.deepEqual(Object.keys(report.plans[0]).sort(), ['activeSubscriptions', 'code', 'name']);
      for (const path of ['/dashboard', '/accounts/' + cash, '/transactions/' + expense.id, '/categories', '/exports/transactions']) {
        await request(origin, path, { auth: admin, status: 403 });
      }
    });

    await t.test('filters, pagination and boundaries work without conflating card repayments', async () => {
      const page = async (query: string) => (await request<Page<Transaction>>(origin, '/transactions?' + query, { auth: a, status: 200 })).data;
      const first = await page('limit=2');
      assert.equal(first.items.length, 2);
      assert.ok(first.nextCursor);
      const second = await page('limit=2&cursor=' + first.nextCursor);
      assert.equal(second.nextCursor, null);
      assert.equal(new Set([...first.items, ...second.items].map(item => item.id)).size, 4);
      assert.equal((await page('search=desk%20chair&kind=expense&accountId=' + card)).items[0]?.id, postings[2].id);
      assert.equal((await page('kind=transfer&accountId=' + card)).items[0]?.id, repayment.id);
      await post({ ...expenseInput, occurredAt: '2026-05-31T18:29:59Z' });
      await post({ ...expenseInput, occurredAt: '2026-06-30T18:30:00Z' });
      assert.equal((await dashboard()).expensesPaise, '550000');
    });

    await t.test('idempotency is concurrent, scoped and permits separate identical purchases', async () => {
      const key = randomUUID();
      const [first, replay] = await Promise.all([post(expenseInput, { key }), post(expenseInput, { key })]);
      assert.equal(first.data.id, replay.data.id);
      await post({ ...expenseInput, amount: '3' }, { key, status: 409 });
      const distinct = await post(expenseInput);
      assert.notEqual(first.data.id, distinct.data.id);
      const companion = await post({ ...expenseInput, accountId: other.id,
        categoryId: otherGroups.find(category => category.name === 'Groceries')!.id }, { key, auth: b });
      assert.notEqual(companion.data.id, first.data.id);
    });

    await t.test('mutexes and versions protect transfer edits and voids', async () => {
      const edit = (amount: string) => request<Transaction>(origin, '/transactions/' + repayment.id, {
        method: 'PATCH', auth: a, input: { version: 1, transaction: { ...transferInput, amount } },
      });
      const edits = await Promise.all([edit('3100'), edit('3200')]);
      assert.deepEqual(edits.map(item => item.response.status).sort(), [200, 409]);
      const updated = edits.find(item => item.response.status === 200)!.data;
      const pair = (await pool.query<{ signed_paise: string }>(
        'SELECT signed_paise FROM ledger_entries WHERE workspace_id = $1 AND transaction_id = $2 ORDER BY signed_paise',
        [tenant.workspaceId, repayment.id],
      )).rows;
      assert.deepEqual(pair.map(item => item.signed_paise), ['-' + updated.amountPaise, updated.amountPaise]);
      await request(origin, '/transactions/' + repayment.id + '/void', { method: 'POST', auth: a, input: { version: updated.version }, status: 400 });
      await request(origin, '/transactions/' + repayment.id + '/void', {
        method: 'POST', auth: a, input: { version: updated.version, confirm: true }, status: 200,
      });
      assert.equal((await pool.query('SELECT 1 FROM ledger_entries WHERE workspace_id = $1 AND transaction_id = $2', [tenant.workspaceId, repayment.id])).rowCount, 0);
      const report = (await request<Page<Transaction>>(origin, '/transactions?includeVoided=true&kind=transfer', { auth: a, status: 200 })).data;
      assert.ok(report.items[0]?.voidedAt);
    });

    await t.test('archive preserves balances and references; financial changes require active accounts', async () => {
      const read = () => request<Account>(origin, '/accounts/' + cash, { auth: a, status: 200 });
      const original = (await read()).data;
      const archived = (await request<Account>(origin, '/accounts/' + cash, { method: 'PATCH', auth: a,
        input: { version: original.version, archived: true }, status: 200 })).data;
      assert.equal(archived.balancePaise, original.balancePaise);
      await post(expenseInput, { status: 409 });
      await request(origin, '/transactions/' + expense.id + '/void', {
        method: 'POST', auth: a, input: { version: expense.version, confirm: true }, status: 409,
      });
      await request(origin, '/accounts/' + cash, { method: 'PATCH', auth: a, input: { version: archived.version, opening: '1' }, status: 409 });
      await request(origin, '/accounts/' + cash, { method: 'PATCH', auth: a, input: { version: archived.version, archived: false }, status: 200 });
      await request(origin, '/categories/' + group('Groceries'), { method: 'PATCH', auth: a, input: { version: 1, archived: true }, status: 200 });
      await post(expenseInput, { status: 409 });
      await request(origin, '/transactions/' + expense.id, { auth: a, status: 200 });
    });

    await t.test('PostgreSQL rolls back a transaction event, both legs and its retry key', async () => {
      const key = randomUUID();
      const command = { scope: tenant, operation: 'test.roll_back', key, payload: transferInput };
      let rolledBackId = '';
      await assert.rejects(runCommand(pool, command, async client => {
        rolledBackId = (await createTransaction(client, tenant.workspaceId, transferInput)).id;
        const before = await client.query('SELECT 1 FROM ledger_entries WHERE workspace_id = $1 AND transaction_id = $2', [tenant.workspaceId, rolledBackId]);
        assert.equal(before.rowCount, 2);
        await client.query('SELECT 1 / 0');
      }), (error: unknown) => (error as { code: string }).code === '22012');
      assert.equal((await pool.query('SELECT 1 FROM ledger_entries WHERE workspace_id = $1 AND transaction_id = $2', [tenant.workspaceId, rolledBackId])).rowCount, 0);
      await request(origin, '/transactions/' + rolledBackId, { auth: a, status: 404 });
      const saved = await runCommand(pool, command, client => createTransaction(client, tenant.workspaceId, transferInput));
      assert.notEqual(saved.id, rolledBackId);
    });

    await t.test('origin, CSRF, local codes, expiry, reset and logout are enforced', async () => {
      await request(origin, '/preferences', { method: 'PATCH', auth: a, input: { showArchivedAccounts: true }, origin: 'http://127.0.0.1:9999', status: 403 });
      await request(origin, '/preferences', { method: 'PATCH', auth: a, input: { showArchivedAccounts: true }, omitCsrf: true, status: 403 });
      await request(origin, '/preferences', { method: 'PATCH', auth: a, input: { showArchivedAccounts: true }, status: 200 });
      const disabled = await listen(pool, false);
      try {
        const email = 'disabled-' + suffix + '@example.test';
        const result = await request<{ localToken?: string }>(disabled.origin, '/auth/register', {
          method: 'POST', input: { name: 'Disabled fixture', email, password }, status: 202,
        });
        assert.equal(result.data.localToken, undefined);
        await request(disabled.origin, '/auth/verify', { method: 'POST', input: { token: 'a'.repeat(64) }, status: 404 });
        await request(disabled.origin, '/auth/reset', { method: 'POST', input: { token: 'a'.repeat(64), password }, status: 404 });
      } finally { await disabled.close(); }
      const expiry = await signedIn(origin, secondEmail);
      await pool.query(`UPDATE sessions SET expires_at = now() - interval '1 second' WHERE csrf_token = $1`, [expiry.csrf]);
      await request(origin, '/auth/me', { auth: expiry, status: 401 });
      const reset = (await request<{ localToken: string }>(origin, '/auth/reset-request', {
        method: 'POST', input: { email: secondEmail }, status: 202,
      })).data;
      const changedPassword = 'Fictional-new-password-2026';
      await request(origin, '/auth/reset', { method: 'POST', input: { token: reset.localToken, password: changedPassword }, status: 200 });
      await request(origin, '/dashboard', { auth: b, status: 401 });
      await request(origin, '/auth/login', { method: 'POST', input: { email: secondEmail, password }, status: 401 });
      const updated = await signedIn(origin, secondEmail, changedPassword);
      await request(origin, '/auth/logout', { method: 'POST', auth: updated, status: 200 });
      await request(origin, '/auth/me', { auth: updated, status: 401 });
    });

    const beforeRestart = await dashboard();
    await site.close();
    site = undefined;
    restartedPool = database(url);
    restarted = await listen(restartedPool);
    assert.deepEqual(await dashboard(restarted.origin), beforeRestart);
  } finally {
    if (site) await site.close();
    if (restarted) await restarted.close();
    if (restartedPool) await restartedPool.end();
    await pool.end();
  }
});
