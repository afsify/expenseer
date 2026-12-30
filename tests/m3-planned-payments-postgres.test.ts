import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { createApp } from '../server/app.ts';
import { localDatabaseUrl } from '../server/config.ts';
import { database } from '../server/db.ts';
import { migrate } from '../server/migrate.ts';
import { migrationHealth } from '../server/migration-readiness.ts';
import type { Account, Category, Identity, Transaction } from '../shared/contracts.ts';

type Auth = { cookie: string; csrf: string };
type Options = { auth?: Auth; method?: 'POST' | 'PATCH'; body?: unknown; key?: string; omitCsrf?: boolean;
  origin?: string; ingress?: string };
type Plan = { id: string; title: string; amountPaise: string; dueDate: string; note: string;
  status: 'planned' | 'completed' | 'cancelled'; version: number };
type PlanIdentity = Identity & { features?: { plannedPayments?: boolean } };

test('disposable PostgreSQL and authenticated HTTP qualify manual planned payments', async () => {
  assert.ok(process.env.CI === 'true' && process.env.GITHUB_ACTIONS === 'true'
    && process.env.EXPENSEER_CI_M2_DISPOSABLE === '1', 'Use the disposable GitHub Actions fixture.');
  const url = localDatabaseUrl(process.env.TEST_DATABASE_URL, 'expenseer_test');
  const target = new URL(url);
  assert.equal(target.hostname, '127.0.0.1');
  assert.equal(target.port, '55432');
  assert.equal(target.username, 'expenseer_test');
  const pool = database(url);
  const server = createServer();
  try {
    const identity = await pool.query(`SELECT current_database() AS database, current_user AS role,
      host(inet_server_addr()) AS host, inet_server_port() AS port,
      has_database_privilege(current_user, 'expenseer_dev', 'CONNECT') AS dev_connect`);
    assert.deepEqual(identity.rows, [{ database: 'expenseer_test', role: 'expenseer_test',
      host: '127.0.0.1', port: 55432, dev_connect: false }]);

    const name = '006_planned_payments.sql';
    const migration = (await readFile(new URL('../migrations/' + name, import.meta.url), 'utf8')).replaceAll('\r\n', '\n');
    const { rows } = await pool.query('SELECT checksum FROM expenseer_migrations WHERE name = $1', [name]);
    assert.deepEqual(rows, [{ checksum: createHash('sha256').update(migration).digest('hex') }]);
    assert.deepEqual(await migrate(pool), []);
    const readiness = await pool.connect();
    try {
      await readiness.query('BEGIN');
      const removed = await readiness.query('DELETE FROM expenseer_migrations WHERE name = $1', [name]);
      assert.equal(removed.rowCount, 1);
      const missing = await migrationHealth(sql => readiness.query<{ name: string }>(sql));
      assert.equal(missing.status, 503);
    } finally {
      try { await readiness.query('ROLLBACK'); } finally { readiness.release(); }
    }

    const ready = once(server, 'listening');
    server.listen(0, '127.0.0.1');
    await ready;
    const port = (server.address() as AddressInfo).port;
    const origin = 'http://127.0.0.1:' + port;
    const site = { pool, origin, localTest: true };
    let app = createApp({ ...site, enablePlannedPayments: true, enablePersonalCsv: true });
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
      const email = 'plans-' + randomUUID() + '@example.test';
      const password = randomUUID();
      const registered = await checked<{ localToken: string }>('/auth/register', 202,
        { method: 'POST', body: { name: 'Fictional planning owner', email, password } });
      await checked('/auth/verify', 200, { method: 'POST', body: { token: registered.data.localToken } });
      const session = await checked('/auth/login', 200, { method: 'POST', body: { email, password } });
      const cookie = session.response.headers.get('set-cookie')?.split(';')[0];
      assert.ok(cookie, 'Expected a synthetic session cookie.');
      const { data: me } = await checked<PlanIdentity>('/auth/me', 200, { auth: { cookie, csrf: '' } });
      assert.equal(me.features?.plannedPayments, true);
      assert.ok(me.csrfToken, 'Expected a synthetic session CSRF token.');
      return { cookie, csrf: me.csrfToken };
    }

    await checked('/health', 200);
    const first = await owner();
    const second = await owner();
    const draft = { title: 'Fictional planned expense', amount: '15.01', dueDate: '2028-02-29', note: 'Fictional reminder' };
    const post = (body: unknown, auth = first, key: string = randomUUID()): Options => ({ method: 'POST', auth, body, key });
    const edit = (body: unknown, auth = first, key: string = randomUUID()): Options => ({ method: 'PATCH', auth, body, key });
    const list = async (auth: Auth) => (await checked<{ items: Plan[] }>('/planned-payments', 200, { auth })).data.items;

    await deny('/planned-payments', 401, 'sign_in_required');
    await deny('/planned-payments', 401, 'sign_in_required', { method: 'POST', body: draft });
    await deny('/planned-payments', 403, 'csrf_denied', { ...post(draft), omitCsrf: true });
    await deny('/planned-payments', 403, 'origin_denied', { ...post(draft), origin: 'https://foreign.example.test' });
    await deny('/planned-payments', 400, 'invalid_input', post({ ...draft, workspaceId: randomUUID() }));
    await deny('/planned-payments', 400, 'invalid_input', post(draft, first, 'invalid'));
    assert.deepEqual(await list(first), []);

    const account = (await checked<Account>('/accounts', 201, post({ name: 'Fictional cash', kind: 'cash', opening: '75.00' }))).data;
    const categories = (await checked<{ items: Category[] }>('/categories', 200, { auth: first })).data.items;
    const category = categories.find(item => item.name === 'Groceries' && item.kind === 'expense');
    assert.ok(category);
    const tx = (await checked<Transaction>('/transactions', 201, post({
      kind: 'expense', accountId: account.id, categoryId: category.id, amount: '3.25',
      occurredAt: '2026-08-15T12:00:00+05:30', notes: 'Fictional ledger fixture',
    }))).data;
    async function financialSnapshot() {
      const csv = await request('/exports/personal.csv', { auth: first });
      assert.equal(csv.status, 200);
      assert.equal(csv.headers.get('cache-control'), 'private, no-store');
      const csvBytes = Buffer.from(await csv.arrayBuffer());
      assert.ok(csvBytes.includes(Buffer.from(tx.id)) && csvBytes.includes(Buffer.from('"3.25"')));
      const history = (await checked<{ items: Transaction[] }>('/exports/transactions', 200, { auth: first })).data;
      assert.deepEqual(history.items.map(item => item.id), [tx.id]);
      const dashboard = (await checked('/dashboard?month=2026-08', 200, { auth: first })).data;
      const ledger = await pool.query(`SELECT transaction_id, account_id, signed_paise::text
        FROM ledger_entries WHERE workspace_id = (SELECT workspace_id FROM transactions WHERE id = $1)
        ORDER BY transaction_id, account_id`, [tx.id]);
      assert.deepEqual(ledger.rows, [{ transaction_id: tx.id, account_id: account.id, signed_paise: '-325' }]);
      return { csvBytes, history, dashboard, ledger: ledger.rows };
    }
    const original = await financialSnapshot();

    const createKey = randomUUID();
    const { data: created } = await checked<Plan>('/planned-payments', 201, post(draft, first, createKey));
    assert.deepEqual(created, { id: created.id, title: draft.title, amountPaise: '1501',
      dueDate: draft.dueDate, note: draft.note, status: 'planned', version: 1 });
    assert.deepEqual((await checked('/planned-payments', 201, post(draft, first, createKey))).data, created);
    await deny('/planned-payments', 409, 'idempotency_mismatch', post({ ...draft, amount: '15.02' }, first, createKey));
    assert.deepEqual(await list(first), [created]);
    assert.deepEqual(await list(second), []);

    const path = '/planned-payments/' + created.id;
    const update = { ...draft, amount: '16.03', dueDate: '2028-03-01', version: 1 };
    const complete = { version: 1, status: 'completed' };
    await deny(path, 404, 'not_found', edit(update, second));
    await deny(path + '/close', 404, 'not_found', post(complete, second));
    await deny(path, 403, 'csrf_denied', { ...edit(update), omitCsrf: true });
    await deny(path + '/close', 403, 'csrf_denied', { ...post(complete), omitCsrf: true });

    const keys = [randomUUID(), randomUUID()];
    const replies = await Promise.all(keys.map(key => request(path, edit(update, first, key))));
    const outcomes = await Promise.all(replies.map(async reply => ({ status: reply.status, body: await reply.json() as unknown })));
    assert.deepEqual(outcomes.map(result => result.status).sort(), [200, 409]);
    const winner = outcomes.findIndex(result => result.status === 200);
    const changed = { ...created, amountPaise: '1603', dueDate: update.dueDate, version: 2 };
    assert.deepEqual(outcomes[winner].body, changed);
    assert.equal((outcomes[1 - winner].body as { error: { code: string } }).error.code, 'stale_version');
    assert.deepEqual((await checked(path, 200, edit(update, first, keys[winner]))).data, changed);
    const closeKey = randomUUID();
    const close = { ...complete, version: 2 };
    const completed = { ...changed, status: 'completed', version: 3 };
    assert.deepEqual((await checked(path + '/close', 200, post(close, first, closeKey))).data, completed);
    assert.deepEqual((await checked(path + '/close', 200, post(close, first, closeKey))).data, completed);
    await deny(path + '/close', 409, 'idempotency_mismatch', post({ ...close, status: 'cancelled' }, first, closeKey));
    await deny(path, 409, 'plan_closed', edit({ ...update, version: 3 }));
    await deny(path + '/close', 409, 'plan_closed', post({ ...close, version: 3 }));

    const { data: another } = await checked<Plan>('/planned-payments', 201, post({ ...draft, title: 'Fictional cancellation' }));
    const secondPath = '/planned-payments/' + another.id;
    const cancelled = { version: 1, status: 'cancelled' };
    const cancelKey = randomUUID();
    const [edited, closed] = await Promise.all([
      request(secondPath, edit({ ...draft, title: 'Fictional edited cancellation', version: 1 })),
      request(secondPath + '/close', post(cancelled, first, cancelKey)),
    ]);
    assert.deepEqual([edited.status, closed.status].sort(), [200, 409]);
    const editBody = await edited.json() as unknown;
    const closeBody = await closed.json() as unknown;
    let finalCancelled: unknown;
    if (edited.status === 200) {
      const updated = { ...another, title: 'Fictional edited cancellation', version: 2 };
      assert.deepEqual(editBody, updated);
      assert.equal((closeBody as { error: { code: string } }).error.code, 'stale_version');
      finalCancelled = { ...updated, status: 'cancelled', version: 3 };
      assert.deepEqual((await checked(secondPath + '/close', 200, post({ ...cancelled, version: 2 }))).data, finalCancelled);
    } else {
      assert.equal((editBody as { error: { code: string } }).error.code, 'plan_closed');
      finalCancelled = { ...another, status: 'cancelled', version: 2 };
      assert.deepEqual(closeBody, finalCancelled);
      assert.deepEqual((await checked(secondPath + '/close', 200, post(cancelled, first, cancelKey))).data, finalCancelled);
    }
    await deny(secondPath, 409, 'plan_closed', edit({ ...update, version: 1 }));
    const items = await list(first);
    assert.equal(items.length, 2);
    assert.deepEqual(items.find(item => item.id === created.id), completed);
    assert.deepEqual(items.find(item => item.id === another.id), finalCancelled);
    assert.deepEqual(await list(second), []);
    assert.deepEqual(await financialSnapshot(), original);

    for (const config of [site, { ...site, localTest: false, enablePlannedPayments: true }]) {
      app = createApp(config);
      const { data: identity } = await checked<PlanIdentity>('/auth/me', 200, { auth: first });
      assert.equal(identity.features?.plannedPayments, undefined);
      await deny('/planned-payments', 404, 'not_found', { auth: first });
      await deny('/planned-payments', 404, 'not_found', post(draft));
    }

    // Exercise the hosted application guard through the real trusted-ingress headers on the fixture's loopback socket.
    const originHttps = 'https://127.0.0.1:' + port;
    const ingress = randomBytes(32).toString('hex');
    app = createApp({ ...site, origin: originHttps, hostedIngressToken: ingress, enablePlannedPayments: true });
    await deny('/auth/me', 403, 'ingress_denied', { auth: first });
    const hosted = { auth: first, ingress, origin: originHttps };
    const { data: hostedIdentity } = await checked<PlanIdentity>('/auth/me', 200, hosted);
    assert.equal(hostedIdentity.plan, 'free');
    assert.equal(hostedIdentity.features?.plannedPayments, undefined);
    await deny('/planned-payments', 404, 'not_found', hosted);
    await deny('/planned-payments', 404, 'not_found', { ...post(draft), ...hosted });
  } finally {
    try {
      if (server.listening) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    } finally {
      await pool.end();
    }
  }
});
