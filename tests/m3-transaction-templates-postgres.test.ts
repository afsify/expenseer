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
type TemplateListItem = { id: string; title: string; kind: string; accountName: string; categoryName: string;
  amountPaise: string; notes: string; archived: boolean; version: number };
type TemplateIdentity = Identity & { features?: { transactionTemplates?: boolean } };

test('disposable PostgreSQL and authenticated HTTP qualify transaction templates', async () => {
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

    const name = '008_transaction_templates.sql';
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
    let app = createApp({ ...site, enableTransactionTemplates: true, enablePersonalCsv: true });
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
      const email = 'templates-' + randomUUID() + '@example.test';
      const password = randomUUID();
      const registered = await checked<{ localToken: string }>('/auth/register', 202,
        { method: 'POST', body: { name: 'Fictional template owner', email, password } });
      await checked('/auth/verify', 200, { method: 'POST', body: { token: registered.data.localToken } });
      const session = await checked('/auth/login', 200, { method: 'POST', body: { email, password } });
      const cookie = session.response.headers.get('set-cookie')?.split(';')[0];
      assert.ok(cookie, 'Expected a synthetic session cookie.');
      const { data: me } = await checked<TemplateIdentity>('/auth/me', 200, { auth: { cookie, csrf: '' } });
      assert.equal(me.features?.transactionTemplates, true);
      assert.ok(me.csrfToken, 'Expected a synthetic session CSRF token.');
      return { cookie, csrf: me.csrfToken };
    }

    await checked('/health', 200);
    const first = await owner();
    const second = await owner();
    const draft = { title: 'Fictional reusable expense', kind: 'expense', amount: '15.01', notes: 'Fictional template' };
    const invalidDraft = { ...draft, accountId: randomUUID(), categoryId: randomUUID() };
    const post = (body: unknown, auth = first, key: string = randomUUID()): Options => ({ method: 'POST', auth, body, key });
    const list = async (auth: Auth) => (await checked<{ items: TemplateListItem[] }>('/transaction-templates', 200, { auth })).data.items;

    await deny('/transaction-templates', 401, 'sign_in_required');
    await deny('/transaction-templates', 401, 'sign_in_required', { method: 'POST', body: invalidDraft });
    await deny('/transaction-templates', 403, 'csrf_denied', { ...post(invalidDraft), omitCsrf: true });
    await deny('/transaction-templates', 403, 'origin_denied', { ...post(invalidDraft), origin: 'https://foreign.example.test' });
    await deny('/transaction-templates', 400, 'invalid_input', post({ ...invalidDraft, workspaceId: randomUUID() }));
    await deny('/transaction-templates', 400, 'invalid_input', post(invalidDraft, first, 'invalid'));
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

    const template = { ...draft, accountId: account.id, categoryId: category.id };
    const foreign = (await checked<Account>('/accounts', 201, post({ name: 'Second owner cash', kind: 'cash', opening: '0' }, second))).data;
    await deny('/transaction-templates', 404, 'not_found', post({ ...template, accountId: foreign.id }));
    await deny('/transaction-templates', 404, 'not_found', post(template, second));

    const key = randomUUID();
    const { data: created } = await checked<{ id: string; version: number }>('/transaction-templates', 201, post(template, first, key));
    assert.equal(created.version, 1);
    assert.deepEqual((await checked('/transaction-templates', 201, post(template, first, key))).data, created);
    await deny('/transaction-templates', 409, 'idempotency_mismatch', post({ ...template, amount: '15.02' }, first, key));
    const path = '/transaction-templates/' + created.id;
    await deny(path + '/draft', 401, 'sign_in_required');
    await deny(path + '/draft', 404, 'not_found', { auth: second });
    await deny(path + '/archive', 404, 'not_found', post({ version: 1, confirm: true }, second));
    await deny(path + '/archive', 403, 'csrf_denied', { ...post({ version: 1, confirm: true }), omitCsrf: true });
    assert.deepEqual((await checked(path + '/draft', 200, { auth: first })).data, {
      id: created.id, kind: 'expense', amountPaise: '1501', notes: template.notes,
      accountId: account.id, accountVersion: account.version, categoryId: category.id, categoryVersion: category.version,
    });
    const initialList = await list(first);
    assert.equal(initialList.length, 1);
    assert.deepEqual(initialList[0], { id: created.id, title: template.title, kind: 'expense', accountName: account.name,
      categoryName: category.name, amountPaise: '1501', notes: template.notes, version: 1, archived: false });
    assert.deepEqual(await list(second), []);
    await deny(path + '/archive', 409, 'stale_version', post({ version: 2, confirm: true }));
    const archiveKey = randomUUID();
    const archive = { version: 1, confirm: true };
    const archived = { id: created.id, version: 2, archived: true };
    assert.deepEqual((await checked(path + '/archive', 200, post(archive, first, archiveKey))).data, archived);
    assert.deepEqual((await checked(path + '/archive', 200, post(archive, first, archiveKey))).data, archived);
    await deny(path + '/archive', 409, 'idempotency_mismatch', post({ ...archive, version: 2 }, first, archiveKey));
    await deny(path + '/archive', 409, 'template_archived', post({ ...archive, version: 2 }));
    await deny(path + '/draft', 409, 'template_archived', { auth: first });
    assert.deepEqual(await list(first), [{ ...initialList[0], archived: true, version: 2 }]);
    assert.deepEqual(await financialSnapshot(), original);

    const { data: stale } = await checked<{ id: string }>('/transaction-templates', 201, post({ ...template, title: 'Fictional reference revision' }));
    const stalePath = '/transaction-templates/' + stale.id;
    const { data: revised } = await checked<Category>('/categories/' + category.id, 200, {
      method: 'PATCH', auth: first, body: { version: category.version, name: 'Fictional renamed groceries' },
    });
    const afterRevision = await financialSnapshot();
    await deny(stalePath + '/draft', 409, 'template_references_changed', { auth: first });
    assert.deepEqual(await financialSnapshot(), afterRevision);

    const { data: unavailable } = await checked<{ id: string }>('/transaction-templates', 201, post({ ...template, title: 'Fictional archived reference' }));
    const unavailablePath = '/transaction-templates/' + unavailable.id;
    await checked('/categories/' + category.id, 200, { method: 'PATCH', auth: first, body: { version: revised.version, archived: true } });
    const afterArchive = await financialSnapshot();
    await deny(unavailablePath + '/draft', 409, 'template_references_changed', { auth: first });
    await deny('/transaction-templates', 404, 'not_found', post(template));
    assert.deepEqual(await list(second), []);
    assert.deepEqual(await financialSnapshot(), afterArchive);

    for (const config of [site, { ...site, localTest: false, enableTransactionTemplates: true }]) {
      app = createApp(config);
      const { data: identity } = await checked<TemplateIdentity>('/auth/me', 200, { auth: first });
      assert.equal(identity.features?.transactionTemplates, undefined);
      await deny('/transaction-templates', 404, 'not_found', { auth: first });
      await deny('/transaction-templates', 404, 'not_found', post(invalidDraft));
    }

    // Exercise the hosted application guard through the real trusted-ingress headers on the fixture's loopback socket.
    const originHttps = 'https://127.0.0.1:' + port;
    const ingress = randomBytes(32).toString('hex');
    app = createApp({ ...site, origin: originHttps, hostedIngressToken: ingress, enableTransactionTemplates: true });
    await deny('/auth/me', 403, 'ingress_denied', { auth: first });
    const hosted = { auth: first, ingress, origin: originHttps };
    const { data: hostedIdentity } = await checked<TemplateIdentity>('/auth/me', 200, hosted);
    assert.equal(hostedIdentity.plan, 'free');
    assert.equal(hostedIdentity.features?.transactionTemplates, undefined);
    await deny('/transaction-templates', 404, 'not_found', hosted);
    await deny('/transaction-templates', 404, 'not_found', { ...post(invalidDraft), ...hosted });
  } finally {
    try {
      if (server.listening) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    } finally {
      await pool.end();
    }
  }
});
