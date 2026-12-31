import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { createApp } from '../server/app.ts';
import { localDatabaseUrl } from '../server/config.ts';
import { database } from '../server/db.ts';
import type { Account, Category, Identity, Transaction } from '../shared/contracts.ts';

type Auth = { cookie: string; csrf: string };
type Options = { auth?: Auth; method?: 'POST' | 'PATCH'; body?: unknown; key?: string; omitCsrf?: boolean;
  origin?: string; ingress?: string };
type RuleIdentity = Identity & { features?: { bulkExpenseCategory?: boolean } };

test('disposable PostgreSQL and authenticated HTTP qualify atomic bulk expense category changes', async () => {
  assert.ok(process.env.CI === 'true' && process.env.GITHUB_ACTIONS === 'true'
    && process.env.EXPENSEER_CI_M2_DISPOSABLE === '1', 'Use the disposable GitHub Actions fixture.');
  const url = localDatabaseUrl(process.env.TEST_DATABASE_URL, 'expenseer_test');
  const targetDb = new URL(url);
  assert.equal(targetDb.hostname, '127.0.0.1');
  assert.equal(targetDb.port, '55432');
  assert.equal(targetDb.username, 'expenseer_test');
  const pool = database(url);
  const server = createServer();
  try {
    const identity = await pool.query(`SELECT current_database() AS database, current_user AS role,
      host(inet_server_addr()) AS host, inet_server_port() AS port,
      has_database_privilege(current_user, 'expenseer_dev', 'CONNECT') AS dev_connect`);
    assert.deepEqual(identity.rows, [{ database: 'expenseer_test', role: 'expenseer_test',
      host: '127.0.0.1', port: 55432, dev_connect: false }]);

    const ready = once(server, 'listening');
    server.listen(0, '127.0.0.1');
    await ready;
    const port = (server.address() as AddressInfo).port;
    const origin = 'http://127.0.0.1:' + port;
    const site = { pool, origin, localTest: true };
    let app = createApp({ ...site, enableBulkExpenseCategory: true, enablePersonalCsv: true, enableLabels: true });
    server.on('request', (req, res) => app(req, res));

    async function request(path: string, options: Options = {}) {
      const headers = new Headers({ Accept: 'application/json' });
      if (options.auth) headers.set('Cookie', options.auth.cookie);
      if (options.ingress) {
        headers.set('X-Forwarded-Proto', 'https');
        headers.set('X-Expenseer-Ingress', options.ingress);
      }
      if (options.method) {
        headers.set('Origin', options.origin ?? origin);
        headers.set('Content-Type', 'application/json');
        headers.set('Idempotency-Key', options.key ?? randomUUID());
        if (options.auth && !options.omitCsrf) headers.set('X-CSRF-Token', options.auth.csrf);
      }
      return fetch(origin + '/api/v1' + path, { headers, method: options.method,
        body: options.method ? JSON.stringify(options.body) : undefined });
    }

    async function checked<T>(path: string, status: number, options?: Options) {
      const response = await request(path, options);
      assert.equal(response.status, status, path);
      assert.equal(response.headers.get('cache-control'), 'no-store');
      return { data: await response.json() as T, response };
    }

    async function deny(path: string, status: number, code: string, options?: Options) {
      const result = await checked<{ error: { code: string } }>(path, status, options);
      assert.equal(result.data.error.code, code);
    }

    async function owner() {
      const email = 'filters-' + randomUUID() + '@example.test';
      const password = randomUUID();
      const registered = await checked<{ localToken: string }>('/auth/register', 202,
        { method: 'POST', body: { name: 'Fictional filter owner', email, password } });
      await checked('/auth/verify', 200, { method: 'POST', body: { token: registered.data.localToken } });
      async function login(): Promise<Auth> {
        const session = await checked('/auth/login', 200, { method: 'POST', body: { email, password } });
        const cookie = session.response.headers.get('set-cookie')?.split(';')[0];
        assert.ok(cookie, 'Expected a synthetic session cookie.');
        const { data: me } = await checked<RuleIdentity>('/auth/me', 200, { auth: { cookie, csrf: '' } });
        assert.equal(me.features?.bulkExpenseCategory, true);
        assert.ok(me.csrfToken, 'Expected a synthetic session CSRF token.');
        return { cookie, csrf: me.csrfToken };
      }
      return { ...await login(), email, login };
    }

    await checked('/health', 200);
    const first = await owner();
    const second = await owner();
    const route = '/bulk-expense-category';
    const post = (body: unknown, auth: Auth = first, key: string = randomUUID()): Options => ({ method: 'POST', auth, body, key });
    const account = (await checked<Account>('/accounts', 201, post({ name: 'Fictional batch cash', kind: 'cash', opening: '75.00' }))).data;
    const categories = (await checked<{ items: Category[] }>('/categories', 200, { auth: first })).data.items;
    const expense = categories.find(item => item.kind === 'expense');
    const income = categories.find(item => item.kind === 'income');
    assert.ok(expense && income);
    const target = (await checked<Category>('/categories', 201, post({ name: 'Fictional batch destination', kind: 'expense' }))).data;
    const closed = (await checked<Category>('/categories', 201, post({ name: 'Fictional archived destination', kind: 'expense' }))).data;
    await checked('/categories/' + closed.id, 200, { method: 'PATCH', auth: first, body: { version: 1, archived: true } });
    const make = async (kind: 'expense' | 'income', categoryId: string, notes: string) =>
      (await checked<Transaction>('/transactions', 201, post({ kind, accountId: account.id, categoryId,
        amount: '3.25', occurredAt: '2026-08-15T12:00:00+05:30', notes }))).data;
    const a = await make('expense', expense.id, 'Fictional first batch item');
    const b = await make('expense', target.id, 'Fictional second batch item');
    const mixed = await make('income', income.id, 'Fictional income');
    const voided = await make('expense', expense.id, 'Fictional void');
    await checked('/transactions/' + voided.id + '/void', 200, post({ version: 1, confirm: true }));
    const draft = { categoryId: target.id, items: [{ id: a.id, version: 1 }, { id: b.id, version: 1 }] };
    const read = async (id: string) => (await checked<Transaction>('/transactions/' + id, 200, { auth: first })).data;
    assert.deepEqual(await read(a.id), a);
    await deny(route, 401, 'sign_in_required', { method: 'POST', body: draft });
    await deny(route, 403, 'csrf_denied', { ...post(draft), omitCsrf: true });
    await deny(route, 400, 'invalid_input', post(draft, first, 'invalid'));
    await deny(route, 400, 'invalid_input', post({ ...draft, items: [draft.items[0], draft.items[0]] }));
    await deny(route, 404, 'not_found', post(draft, second));
    await deny(route, 404, 'not_found', post({ ...draft, categoryId: closed.id }));
    await deny(route, 404, 'not_found', post({ ...draft, categoryId: income.id }));
    for (const [ref, code] of [[{ id: b.id, version: 2 }, 'stale_version'],
      [{ id: mixed.id, version: 1 }, 'bulk_expense_ineligible'], [{ id: voided.id, version: 2 }, 'bulk_expense_ineligible']] as const) {
      await deny(route, 409, code, post({ ...draft, items: [draft.items[0], ref] }));
      assert.deepEqual(await read(a.id), a);
    }
    await deny(route, 404, 'not_found', post({ ...draft, items: [draft.items[0], { id: randomUUID(), version: 1 }] }));
    const ledger = async () => (await pool.query(
      'SELECT transaction_id, account_id, signed_paise::text FROM ledger_entries WHERE account_id = $1 ORDER BY transaction_id',
      [account.id])).rows;
    const before = await ledger();
    const label = (await checked<{ id: string }>('/labels', 201, post({ name: 'Fictional batch label' }))).data;
    await checked('/transactions/' + a.id + '/labels', 200, { method: 'PATCH', auth: first,
      body: { labelId: label.id, attached: true, version: 1 } });
    const applied = { ...draft, items: [{ id: a.id, version: 2 }, draft.items[1]] };
    const labelsBefore = (await checked<{ labels: unknown[] }>('/transactions/' + a.id + '/labels', 200, { auth: first })).data.labels;
    const key = randomUUID();
    const receipt = (await checked<{ items: { id: string; changed: boolean }[] }>(route, 200, post(applied, first, key))).data;
    assert.equal(receipt.items.find(item => item.id === a.id)?.changed, true);
    assert.equal(receipt.items.find(item => item.id === b.id)?.changed, false);
    assert.deepEqual((await checked(route, 200, post(applied, first, key))).data, receipt);
    await deny(route, 409, 'idempotency_mismatch', post(draft, first, key));
    assert.deepEqual(await read(a.id), { ...a, categoryId: target.id, categoryName: target.name, version: 3 });
    assert.deepEqual(await read(b.id), b);
    assert.deepEqual(await ledger(), before);
    assert.deepEqual((await checked<{ labels: unknown[] }>('/transactions/' + a.id + '/labels', 200, { auth: first })).data.labels, labelsBefore);
    const csv = await request('/exports/personal.csv', { auth: first });
    assert.equal(csv.status, 200);
    const line = (await csv.text()).split('\r\n').find(line => line.includes(a.id));
    assert.ok(line?.includes(target.id) && line.includes('"3.25"') && line.includes(a.notes));
    for (const config of [site, { ...site, localTest: false, enableBulkExpenseCategory: true }]) {
      app = createApp(config);
      const { data: identity } = await checked<RuleIdentity>('/auth/me', 200, { auth: first });
      assert.equal(identity.features?.bulkExpenseCategory, undefined);
      await deny('/bulk-expense-category', 404, 'not_found', { auth: first });
      await deny('/bulk-expense-category', 404, 'not_found', post(draft));
    }

    // Exercise the hosted application guard through the real trusted-ingress headers on the fixture's loopback socket.
    const originHttps = 'https://127.0.0.1:' + port;
    const ingress = randomBytes(32).toString('hex');
    app = createApp({ ...site, origin: originHttps, hostedIngressToken: ingress, enableBulkExpenseCategory: true });
    await deny('/auth/me', 403, 'ingress_denied', { auth: first });
    const hosted = { auth: first, ingress, origin: originHttps };
    const { data: hostedIdentity } = await checked<RuleIdentity>('/auth/me', 200, hosted);
    assert.equal(hostedIdentity.plan, 'free');
    assert.equal(hostedIdentity.features?.bulkExpenseCategory, undefined);
    await deny('/bulk-expense-category', 404, 'not_found', hosted);
    await deny('/bulk-expense-category', 404, 'not_found', { ...post(draft), ...hosted });
  } finally {
    try {
      if (server.listening) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    } finally {
      await pool.end();
    }
  }
});
