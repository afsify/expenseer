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
import { suggestCategory } from '../shared/category-rules.ts';
import type { CategoryRule } from '../shared/category-rules.ts';
import type { Account, Category, Identity, Transaction } from '../shared/contracts.ts';

type Auth = { cookie: string; csrf: string };
type Options = { auth?: Auth; method?: 'POST' | 'PATCH'; body?: unknown; key?: string; omitCsrf?: boolean;
  origin?: string; ingress?: string };
type RuleIdentity = Identity & { features?: { categoryRules?: boolean } };

test('disposable PostgreSQL and authenticated HTTP qualify deterministic category rules', async () => {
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

    const name = '010_category_rules.sql';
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
    let app = createApp({ ...site, enableCategoryRules: true, enablePersonalCsv: true });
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
        assert.equal(me.features?.categoryRules, true);
        assert.ok(me.csrfToken, 'Expected a synthetic session CSRF token.');
        return { cookie, csrf: me.csrfToken };
      }
      return { ...await login(), email, login };
    }

    await checked('/health', 200);
    const first = await owner();
    const second = await owner();
    const invalidDraft = { name: 'Fictional rejected rule', needle: 'Fictional', kind: 'expense', categoryId: randomUUID() };
    const post = (body: unknown, auth = first, key: string = randomUUID()): Options => ({ method: 'POST', auth, body, key });
    const edit = (body: unknown, auth = first, key: string = randomUUID()): Options => ({ method: 'PATCH', auth, body, key });
    const list = async (auth: Auth) => (await checked<{ items: CategoryRule[] }>('/category-rules', 200, { auth })).data.items;

    await deny('/category-rules', 401, 'sign_in_required');
    await deny('/category-rules', 401, 'sign_in_required', { method: 'POST', body: invalidDraft });
    await deny('/category-rules', 403, 'csrf_denied', { ...post(invalidDraft), omitCsrf: true });
    await deny('/category-rules', 403, 'origin_denied', { ...post(invalidDraft), origin: 'https://foreign.example.test' });
    await deny('/category-rules', 400, 'invalid_input', post({ ...invalidDraft, workspaceId: randomUUID() }));
    await deny('/category-rules', 400, 'invalid_input', post(invalidDraft, first, 'invalid'));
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

    const rulePath = '/category-rules';
    const rule = { name: 'Fictional note rule', needle: 'Fixture.*', kind: 'expense', categoryId: category.id };
    await deny(rulePath, 401, 'sign_in_required');
    await deny(rulePath, 403, 'csrf_denied', { ...post(rule), omitCsrf: true });
    await deny(rulePath, 403, 'origin_denied', { ...post(rule), origin: 'https://foreign.example.test' });
    await deny(rulePath, 400, 'invalid_input', post(rule, first, 'invalid'));
    await deny(rulePath, 404, 'not_found', post(rule, second));
    await deny(rulePath, 404, 'not_found', post({ ...rule, kind: 'income' }));
    const key = randomUUID();
    const { data: created } = await checked<CategoryRule>(rulePath, 201, post(rule, first, key));
    assert.equal(created.version, 1);
    assert.deepEqual((await checked(rulePath, 201, post(rule, first, key))).data, created);
    await deny(rulePath, 409, 'idempotency_mismatch', post({ ...rule, name: 'Fictional changed key' }, first, key));
    const path = rulePath + '/' + created.id;
    const update = { ...rule, action: 'edit', version: 1, name: 'Fictional renamed rule' };
    await deny(path, 404, 'not_found', edit(update, second));
    const editKeys = [randomUUID(), randomUUID()];
    const edits = await Promise.all(editKeys.map(editKey => request(path, edit(update, first, editKey))));
    const results = await Promise.all(edits.map(async response => ({ status: response.status, body: await response.json() as unknown })));
    assert.deepEqual(results.map(result => result.status).sort(), [200, 409]);
    const winner = results.findIndex(result => result.status === 200);
    const updated = { ...created, name: update.name, version: 2 };
    assert.deepEqual(results[winner].body, updated);
    assert.equal((results[1 - winner].body as { error: { code: string } }).error.code, 'stale_version');
    assert.deepEqual((await checked(path, 200, edit(update, first, editKeys[winner]))).data, updated);
    const alternate = (await checked<Category>('/categories', 201,
      post({ name: 'Fictional alternate rule category', kind: 'expense' }))).data;
    const beforeSuggestions = await financialSnapshot();
    const otherRule = (await checked<CategoryRule>(rulePath, 201, post({ ...rule, name: 'Fictional other mapping', categoryId: alternate.id }))).data;
    const liveCategories = (await checked<{ items: Category[] }>('/categories', 200, { auth: first })).data.items;
    assert.equal(suggestCategory('FIXTURE.* literal', 'expense', await list(first), liveCategories), undefined);
    assert.equal(suggestCategory('FIXTURE.* literal', 'transfer', [updated], liveCategories), undefined);
    const remove = { action: 'remove', version: otherRule.version, confirm: true };
    const removeKey = randomUUID();
    assert.deepEqual((await checked(rulePath + '/' + otherRule.id, 200, edit(remove, first, removeKey))).data,
      { id: otherRule.id, removed: true });
    assert.deepEqual((await checked(rulePath + '/' + otherRule.id, 200, edit(remove, first, removeKey))).data,
      { id: otherRule.id, removed: true });
    assert.equal(suggestCategory('FIXTURE.* literal', 'expense', await list(first), liveCategories)?.id, category.id);
    assert.deepEqual(await financialSnapshot(), beforeSuggestions);
    await checked('/categories/' + alternate.id, 200, { method: 'PATCH', auth: first,
      body: { version: alternate.version, archived: true } });
    await deny(rulePath, 404, 'not_found', post({ ...rule, categoryId: alternate.id }));
    const afterFixtureChange = await financialSnapshot();
    for (let n = 0; n < 8; n++) await checked(rulePath, 201, post({ ...rule, name: 'Fictional cap ' + n }));
    const capped = await Promise.all([9, 10].map(n => request(rulePath, post({ ...rule, name: 'Fictional cap ' + n }))));
    assert.deepEqual(capped.map(response => response.status).sort(), [201, 409]);
    const rejected = capped.find(response => response.status === 409);
    assert.ok(rejected);
    assert.equal((await rejected.json() as { error: { code: string } }).error.code, 'rule_limit');
    assert.equal((await list(first)).length, 10);
    assert.deepEqual(await list(second), []);
    assert.deepEqual(await financialSnapshot(), afterFixtureChange);
    for (const config of [site, { ...site, localTest: false, enableCategoryRules: true }]) {
      app = createApp(config);
      const { data: identity } = await checked<RuleIdentity>('/auth/me', 200, { auth: first });
      assert.equal(identity.features?.categoryRules, undefined);
      await deny('/category-rules', 404, 'not_found', { auth: first });
      await deny('/category-rules', 404, 'not_found', post(invalidDraft));
    }

    // Exercise the hosted application guard through the real trusted-ingress headers on the fixture's loopback socket.
    const originHttps = 'https://127.0.0.1:' + port;
    const ingress = randomBytes(32).toString('hex');
    app = createApp({ ...site, origin: originHttps, hostedIngressToken: ingress, enableCategoryRules: true });
    await deny('/auth/me', 403, 'ingress_denied', { auth: first });
    const hosted = { auth: first, ingress, origin: originHttps };
    const { data: hostedIdentity } = await checked<RuleIdentity>('/auth/me', 200, hosted);
    assert.equal(hostedIdentity.plan, 'free');
    assert.equal(hostedIdentity.features?.categoryRules, undefined);
    await deny('/category-rules', 404, 'not_found', hosted);
    await deny('/category-rules', 404, 'not_found', { ...post(invalidDraft), ...hosted });
  } finally {
    try {
      if (server.listening) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    } finally {
      await pool.end();
    }
  }
});
