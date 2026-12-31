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
type ExclusionIdentity = Identity & { features?: { reportingExclusions?: boolean } };

test('disposable PostgreSQL and authenticated HTTP qualify category reporting exclusions', async () => {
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

    const name = '011_reporting_exclusions.sql';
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
    let app = createApp({ ...site, enableReportingExclusions: true, enablePersonalCsv: true, enableCategoryReports: true });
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
        const { data: me } = await checked<ExclusionIdentity>('/auth/me', 200, { auth: { cookie, csrf: '' } });
        assert.equal(me.features?.reportingExclusions, true);
        assert.ok(me.csrfToken, 'Expected a synthetic session CSRF token.');
        return { cookie, csrf: me.csrfToken };
      }
      return { ...await login(), email, login };
    }

    await checked('/health', 200);
    const first = await owner();
    const second = await owner();
    const post = (body: unknown): Options => ({ method: 'POST', auth: first, body });
    const account = (await checked<Account>('/accounts', 201, post({ name: 'Fictional cash', kind: 'cash', opening: '75.00' }))).data;
    const categories = (await checked<{ items: Category[] }>('/categories', 200, { auth: first })).data.items;
    const category = categories.find(item => item.name === 'Groceries' && item.kind === 'expense');
    assert.ok(category);
    const tx = (await checked<Transaction>('/transactions', 201, post({
      kind: 'expense', accountId: account.id, categoryId: category.id, amount: '3.25',
      occurredAt: '2026-08-15T12:00:00+05:30', notes: 'Fictional ledger fixture',
    }))).data;
    const path = '/transactions/' + tx.id + '/reporting-exclusion';
    const reportPath = '/reports/categories?from=' + encodeURIComponent('2026-08-01T00:00:00+05:30')
      + '&to=' + encodeURIComponent('2026-09-01T00:00:00+05:30');
    type Report = { expensesPaise: string; reportingExclusions: { count: number; amountPaise: string } };
    const report = async () => (await checked<Report>(reportPath, 200, { auth: first })).data;
    const snapshot = async () => {
      const csv = await request('/exports/personal.csv', { auth: first });
      assert.equal(csv.status, 200);
      const accountRow = (await checked<Account>('/accounts/' + account.id, 200, { auth: first })).data;
      const ledger = await pool.query('SELECT signed_paise::text FROM ledger_entries WHERE transaction_id = $1', [tx.id]);
      return [Buffer.from(await csv.arrayBuffer()), accountRow.balancePaise, ledger.rows];
    };
    const before = await snapshot();
    assert.equal((await report()).expensesPaise, '325');
    assert.deepEqual((await checked(path, 200, { auth: first })).data, { excluded: false, version: tx.version, eligible: true });
    await deny(path, 404, 'not_found', { auth: second });
    const edit = (body: unknown, auth: Auth = first, key: string = randomUUID()): Options => ({ method: 'PATCH', auth, body, key });
    const exclude = { excluded: true, version: tx.version };
    await deny(path, 404, 'not_found', edit(exclude, second));
    await deny(path, 403, 'csrf_denied', { ...edit(exclude), omitCsrf: true });
    const key = randomUUID();
    const receipt = { excluded: true, version: tx.version + 1, changed: true };
    assert.deepEqual((await checked(path, 200, edit(exclude, first, key))).data, receipt);
    assert.deepEqual((await checked(path, 200, edit(exclude, first, key))).data, receipt);
    await deny(path, 409, 'stale_version', edit({ ...exclude, excluded: false }));
    await deny(path, 409, 'idempotency_mismatch', edit({ ...exclude, excluded: false }, first, key));
    const omitted = await report();
    assert.equal(omitted.expensesPaise, '0');
    assert.deepEqual(omitted.reportingExclusions, { count: 1, amountPaise: '325' });
    assert.deepEqual(await snapshot(), before);
    assert.deepEqual((await checked(path, 200, edit({ excluded: false, version: receipt.version }))).data,
      { excluded: false, version: tx.version + 2, changed: true });
    assert.equal((await report()).expensesPaise, '325');
    assert.deepEqual(await snapshot(), before);
    assert.deepEqual((await pool.query('SELECT excluded FROM reporting_exclusion_events WHERE transaction_id = $1 ORDER BY transaction_version',
      [tx.id])).rows, [{ excluded: true }, { excluded: false }]);
    for (const config of [site, { ...site, localTest: false, enableReportingExclusions: true }]) {
      app = createApp(config);
      assert.equal((await checked<ExclusionIdentity>('/auth/me', 200, { auth: first })).data.features?.reportingExclusions, undefined);
      await deny(path, 404, 'not_found', { auth: first });
      await deny(path, 404, 'not_found', edit(exclude));
    }
    const ingress = randomBytes(32).toString('hex');
    const originHttps = 'https://127.0.0.1:' + port;
    app = createApp({ ...site, origin: originHttps, hostedIngressToken: ingress, enableReportingExclusions: true });
    const hosted = { auth: first, ingress, origin: originHttps };
    assert.equal((await checked<ExclusionIdentity>('/auth/me', 200, hosted)).data.features?.reportingExclusions, undefined);
    await deny(path, 404, 'not_found', hosted);
    await deny(path, 404, 'not_found', { ...edit(exclude), ...hosted });
  } finally {
    try {
      if (server.listening) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    } finally {
      await pool.end();
    }
  }
});
