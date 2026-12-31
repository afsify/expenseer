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
import { historyFilterParams } from '../shared/history-filter-form.ts';
import type { HistoryFilterForm, SavedHistoryFilter } from '../shared/history-filter-form.ts';
import type { Account, Category, Identity, Transaction } from '../shared/contracts.ts';

type Auth = { cookie: string; csrf: string };
type Options = { auth?: Auth; method?: 'POST' | 'PATCH'; body?: unknown; key?: string; omitCsrf?: boolean;
  origin?: string; ingress?: string };
type FilterIdentity = Identity & { features?: { savedHistoryFilters?: boolean } };

test('disposable PostgreSQL and authenticated HTTP qualify saved history filters', async () => {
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

    const name = '009_saved_history_filters.sql';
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
    let app = createApp({ ...site, enableSavedHistoryFilters: true, enablePersonalCsv: true });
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
        const { data: me } = await checked<FilterIdentity>('/auth/me', 200, { auth: { cookie, csrf: '' } });
        assert.equal(me.features?.savedHistoryFilters, true);
        assert.ok(me.csrfToken, 'Expected a synthetic session CSRF token.');
        return { cookie, csrf: me.csrfToken };
      }
      return { ...await login(), email, login };
    }

    await checked('/health', 200);
    const first = await owner();
    const second = await owner();
    const invalidDraft = { name: 'Fictional rejected filter', filters: { search: 'Fictional ledger fixture' } };
    const post = (body: unknown, auth: Auth = first, key: string = randomUUID()): Options => ({ method: 'POST', auth, body, key });
    const edit = (body: unknown, auth: Auth = first, key: string = randomUUID()): Options => ({ method: 'PATCH', auth, body, key });
    const list = async (auth: Auth) => (await checked<{ items: SavedHistoryFilter[] }>('/saved-history-filters', 200, { auth })).data.items;

    await deny('/saved-history-filters', 401, 'sign_in_required');
    await deny('/saved-history-filters', 401, 'sign_in_required', { method: 'POST', body: invalidDraft });
    await deny('/saved-history-filters', 403, 'csrf_denied', { ...post(invalidDraft), omitCsrf: true });
    await deny('/saved-history-filters', 403, 'origin_denied', { ...post(invalidDraft), origin: 'https://foreign.example.test' });
    await deny('/saved-history-filters', 400, 'invalid_input', post({ ...invalidDraft, workspaceId: randomUUID() }));
    await deny('/saved-history-filters', 400, 'invalid_input', post(invalidDraft, first, 'invalid'));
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

    const secondAccount = (await checked<Account>('/accounts', 201,
      post({ name: 'Fictional second cash', kind: 'cash', opening: '20.00' }, second))).data;
    const secondCategories = (await checked<{ items: Category[] }>('/categories', 200, { auth: second })).data.items;
    const secondCategory = secondCategories.find(item => item.name === 'Groceries' && item.kind === 'expense');
    assert.ok(secondCategory);
    const secondPosting = (await checked<Transaction>('/transactions', 201, post({
      kind: 'expense', accountId: secondAccount.id, categoryId: secondCategory.id, amount: '8.50',
      occurredAt: '2026-08-15T12:00:00+05:30', notes: 'Fictional ledger fixture',
    }, second))).data;
    const route = '/saved-history-filters';
    const filters: HistoryFilterForm = { accountId: account.id, categoryId: category.id, kind: 'expense',
      search: 'Fictional ledger fixture', from: '2026-08-15', to: '2026-08-15', includeVoided: false };
    const draft = { name: 'Fictional groceries view', filters };
    await deny(route, 409, 'saved_filter_reference', post(draft, second));
    await deny(route, 400, 'invalid_input', post({ ...draft, filters: { ...filters, cursor: 'private' } }));
    const createKey = randomUUID();
    const { data: initial } = await checked<SavedHistoryFilter>(route, 201, post(draft, first, createKey));
    assert.deepEqual(initial, { id: initial.id, name: draft.name, version: 1 });
    assert.deepEqual((await checked(route, 201, post(draft, first, createKey))).data, initial);
    await deny(route, 409, 'idempotency_mismatch', post({ ...draft, name: 'Fictional different replay' }, first, createKey));
    await deny(route, 409, 'saved_filter_name', post({ ...draft, name: 'FICTIONAL GROCERIES VIEW' }));
    const path = route + '/' + initial.id;
    await deny(path + '/apply', 401, 'sign_in_required');
    await deny(path + '/apply', 404, 'not_found', { auth: second });
    await deny(path, 404, 'not_found', edit({ action: 'rename', name: 'Fictional cross-owner rename', version: 1 }, second));
    assert.deepEqual(await list(second), []);
    const sameName = (await checked<SavedHistoryFilter>(route, 201, post({ name: draft.name,
      filters: { search: filters.search } }, second))).data;
    assert.notEqual(sameName.id, initial.id);

    const nextSession = await first.login();
    assert.deepEqual(await list(nextSession), [initial]);
    const applied = (await checked<{ filters: HistoryFilterForm }>(path + '/apply', 200, { auth: nextSession })).data.filters;
    assert.deepEqual(applied, filters);
    const history = (await checked<{ items: Transaction[] }>('/transactions?' + historyFilterParams(applied), 200, { auth: nextSession })).data;
    assert.deepEqual(history.items.map(item => item.id), [tx.id]);
    const secondApplied = (await checked<{ filters: HistoryFilterForm }>(route + '/' + sameName.id + '/apply', 200, { auth: second })).data.filters;
    const secondHistory = (await checked<{ items: Transaction[] }>('/transactions?' + historyFilterParams(secondApplied), 200, { auth: second })).data;
    assert.deepEqual(secondHistory.items.map(item => item.id), [secondPosting.id]);

    const rename = { action: 'rename', name: 'Fictional renamed groceries', version: 1 };
    await deny(path, 403, 'csrf_denied', { ...edit(rename, nextSession), omitCsrf: true });
    const keys = [randomUUID(), randomUUID()];
    const responses = await Promise.all(keys.map(key => request(path, edit(rename, nextSession, key))));
    const outcomes = await Promise.all(responses.map(async response => ({ status: response.status, body: await response.json() as unknown })));
    assert.deepEqual(outcomes.map(result => result.status).sort(), [200, 409]);
    const winner = outcomes.findIndex(result => result.status === 200);
    const renamed = { ...initial, name: rename.name, version: 2 };
    assert.deepEqual(outcomes[winner].body, renamed);
    assert.equal((outcomes[1 - winner].body as { error: { code: string } }).error.code, 'stale_version');
    assert.deepEqual((await checked(path, 200, edit(rename, nextSession, keys[winner]))).data, renamed);
    assert.deepEqual(await list(nextSession), [renamed]);
    assert.deepEqual((await checked<{ filters: HistoryFilterForm }>(path + '/apply', 200, { auth: nextSession })).data.filters, filters);
    await deny(path, 409, 'stale_version', edit({ action: 'remove', version: 1, confirm: true }, nextSession));
    const remove = { action: 'remove', version: 2, confirm: true };
    const removeKey = randomUUID();
    const removed = { id: initial.id, removed: true };
    assert.deepEqual((await checked(path, 200, edit(remove, nextSession, removeKey))).data, removed);
    assert.deepEqual((await checked(path, 200, edit(remove, nextSession, removeKey))).data, removed);
    await deny(path + '/apply', 404, 'not_found', { auth: nextSession });
    assert.deepEqual(await list(nextSession), []);
    assert.deepEqual(await financialSnapshot(), original);

    const unused = (await checked<Account>('/accounts', 201, post({ name: 'Fictional unused reference', kind: 'cash', opening: '0' }))).data;
    const missingFilter = (await checked<SavedHistoryFilter>(route, 201,
      post({ name: 'Fictional missing reference', filters: { accountId: unused.id } }))).data;
    const archivedFilter = (await checked<SavedHistoryFilter>(route, 201,
      post({ name: 'Fictional archived reference', filters: { categoryId: category.id } }))).data;
    const dropped = await pool.query(`DELETE FROM accounts WHERE id = $1 AND workspace_id = (
      SELECT m.workspace_id FROM memberships m JOIN users u ON u.id = m.user_id WHERE u.email = $2 AND m.role = 'owner')`,
    [unused.id, first.email]);
    assert.equal(dropped.rowCount, 1);
    await checked('/categories/' + category.id, 200, { method: 'PATCH', auth: first, body: { version: category.version, archived: true } });
    const afterFixtureChanges = await financialSnapshot();
    await deny(route + '/' + missingFilter.id + '/apply', 409, 'saved_filter_reference', { auth: first });
    await deny(route + '/' + archivedFilter.id + '/apply', 409, 'saved_filter_reference', { auth: first });
    for (let n = 0; n < 7; n++) {
      await checked(route, 201, post({ name: 'Fictional cap ' + n, filters: { kind: 'expense' } }));
    }
    const capRace = await Promise.all([8, 9].map(n => request(route, post({ name: 'Fictional cap ' + n, filters: {} }))));
    assert.deepEqual(capRace.map(response => response.status).sort(), [201, 409]);
    const rejection = capRace.find(response => response.status === 409);
    assert.ok(rejection);
    const rejected = await rejection.json() as { error: { code: string } };
    assert.equal(rejected.error.code, 'saved_filter_limit');
    assert.equal((await list(first)).length, 10);
    assert.deepEqual(await list(second), [sameName]);
    assert.deepEqual(await financialSnapshot(), afterFixtureChanges);

    for (const config of [site, { ...site, localTest: false, enableSavedHistoryFilters: true }]) {
      app = createApp(config);
      const { data: identity } = await checked<FilterIdentity>('/auth/me', 200, { auth: first });
      assert.equal(identity.features?.savedHistoryFilters, undefined);
      await deny('/saved-history-filters', 404, 'not_found', { auth: first });
      await deny('/saved-history-filters', 404, 'not_found', post(invalidDraft));
    }

    // Exercise the hosted application guard through the real trusted-ingress headers on the fixture's loopback socket.
    const originHttps = 'https://127.0.0.1:' + port;
    const ingress = randomBytes(32).toString('hex');
    app = createApp({ ...site, origin: originHttps, hostedIngressToken: ingress, enableSavedHistoryFilters: true });
    await deny('/auth/me', 403, 'ingress_denied', { auth: first });
    const hosted = { auth: first, ingress, origin: originHttps };
    const { data: hostedIdentity } = await checked<FilterIdentity>('/auth/me', 200, hosted);
    assert.equal(hostedIdentity.plan, 'free');
    assert.equal(hostedIdentity.features?.savedHistoryFilters, undefined);
    await deny('/saved-history-filters', 404, 'not_found', hosted);
    await deny('/saved-history-filters', 404, 'not_found', { ...post(invalidDraft), ...hosted });
  } finally {
    try {
      if (server.listening) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    } finally {
      await pool.end();
    }
  }
});
