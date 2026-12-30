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
type Reminder = { id: string; title: string; amountPaise: string; note: string; anchorDay: number;
  nextDueDate: string; lastCompletedDueDate: string | null; archived: boolean; version: number };
type ReminderIdentity = Identity & { features?: { recurringReminders?: boolean } };

test('disposable PostgreSQL and authenticated HTTP qualify manual monthly reminders', async () => {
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

    const name = '007_recurring_reminders.sql';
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
    let app = createApp({ ...site, enableRecurringReminders: true, enablePersonalCsv: true });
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
      const email = 'reminders-' + randomUUID() + '@example.test';
      const password = randomUUID();
      const registered = await checked<{ localToken: string }>('/auth/register', 202,
        { method: 'POST', body: { name: 'Fictional reminder owner', email, password } });
      await checked('/auth/verify', 200, { method: 'POST', body: { token: registered.data.localToken } });
      const session = await checked('/auth/login', 200, { method: 'POST', body: { email, password } });
      const cookie = session.response.headers.get('set-cookie')?.split(';')[0];
      assert.ok(cookie, 'Expected a synthetic session cookie.');
      const { data: me } = await checked<ReminderIdentity>('/auth/me', 200, { auth: { cookie, csrf: '' } });
      assert.equal(me.features?.recurringReminders, true);
      assert.ok(me.csrfToken, 'Expected a synthetic session CSRF token.');
      return { cookie, csrf: me.csrfToken };
    }

    await checked('/health', 200);
    const first = await owner();
    const second = await owner();
    const draft = { title: 'Fictional monthly expense', amount: '15.01', firstDueDate: '2028-01-31', note: 'Fictional reminder' };
    const post = (body: unknown, auth = first, key: string = randomUUID()): Options => ({ method: 'POST', auth, body, key });
    const list = async (auth: Auth) => (await checked<{ items: Reminder[] }>('/recurring-reminders', 200, { auth })).data.items;

    await deny('/recurring-reminders', 401, 'sign_in_required');
    await deny('/recurring-reminders', 401, 'sign_in_required', { method: 'POST', body: draft });
    await deny('/recurring-reminders', 403, 'csrf_denied', { ...post(draft), omitCsrf: true });
    await deny('/recurring-reminders', 403, 'origin_denied', { ...post(draft), origin: 'https://foreign.example.test' });
    await deny('/recurring-reminders', 400, 'invalid_input', post({ ...draft, workspaceId: randomUUID() }));
    await deny('/recurring-reminders', 400, 'invalid_input', post(draft, first, 'invalid'));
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
    const { data: created } = await checked<Reminder>('/recurring-reminders', 201, post(draft, first, createKey));
    assert.deepEqual(created, { id: created.id, title: draft.title, amountPaise: '1501', note: draft.note, anchorDay: 31,
      nextDueDate: draft.firstDueDate, lastCompletedDueDate: null, archived: false, version: 1 });
    assert.deepEqual((await checked('/recurring-reminders', 201, post(draft, first, createKey))).data, created);
    await deny('/recurring-reminders', 409, 'idempotency_mismatch', post({ ...draft, amount: '15.02' }, first, createKey));
    assert.deepEqual(await list(first), [created]);
    assert.deepEqual(await list(second), []);

    const path = '/recurring-reminders/' + created.id;
    const complete = { version: 1, dueDate: '2028-01-31' };
    const archive = { version: 1, confirm: true };
    await deny(path + '/complete', 404, 'not_found', post(complete, second));
    await deny(path + '/archive', 404, 'not_found', post(archive, second));
    await deny(path + '/complete', 403, 'csrf_denied', { ...post(complete), omitCsrf: true });
    await deny(path + '/archive', 403, 'csrf_denied', { ...post(archive), omitCsrf: true });

    const keys = [randomUUID(), randomUUID()];
    const replies = await Promise.all(keys.map(key => request(path + '/complete', post(complete, first, key))));
    const outcomes = await Promise.all(replies.map(async reply => ({ status: reply.status, body: await reply.json() as unknown })));
    assert.deepEqual(outcomes.map(result => result.status).sort(), [200, 409]);
    const winner = outcomes.findIndex(result => result.status === 200);
    const feb = { ...created, nextDueDate: '2028-02-29', lastCompletedDueDate: complete.dueDate, version: 2 };
    assert.deepEqual(outcomes[winner].body, feb);
    assert.equal((outcomes[1 - winner].body as { error: { code: string } }).error.code, 'stale_version');
    assert.deepEqual((await checked(path + '/complete', 200, post(complete, first, keys[winner]))).data, feb);
    await deny(path + '/complete', 409, 'idempotency_mismatch',
      post({ ...complete, dueDate: '2028-01-30' }, first, keys[winner]));
    await deny(path + '/complete', 409, 'stale_version', post({ version: 2, dueDate: complete.dueDate }));
    await deny(path + '/complete', 409, 'stale_version', post({ version: 1, dueDate: feb.nextDueDate }));
    assert.deepEqual(await list(first), [feb]);

    const march = { ...feb, nextDueDate: '2028-03-31', lastCompletedDueDate: feb.nextDueDate, version: 3 };
    assert.deepEqual((await checked(path + '/complete', 200, post({ version: 2, dueDate: feb.nextDueDate }))).data, march);
    const archiveKey = randomUUID();
    const archiveCurrent = { ...archive, version: 3 };
    const archived = { ...march, archived: true, version: 4 };
    assert.deepEqual((await checked(path + '/archive', 200, post(archiveCurrent, first, archiveKey))).data, archived);
    assert.deepEqual((await checked(path + '/archive', 200, post(archiveCurrent, first, archiveKey))).data, archived);
    await deny(path + '/complete', 409, 'reminder_archived', post({ version: 4, dueDate: march.nextDueDate }));
    await deny(path + '/archive', 409, 'reminder_archived', post({ ...archive, version: 4 }));
    assert.deepEqual(await list(first), [archived]);
    assert.deepEqual(await list(second), []);
    assert.deepEqual(await financialSnapshot(), original);

    for (const config of [site, { ...site, localTest: false, enableRecurringReminders: true }]) {
      app = createApp(config);
      const { data: identity } = await checked<ReminderIdentity>('/auth/me', 200, { auth: first });
      assert.equal(identity.features?.recurringReminders, undefined);
      await deny('/recurring-reminders', 404, 'not_found', { auth: first });
      await deny('/recurring-reminders', 404, 'not_found', post(draft));
    }

    // Exercise the hosted application guard through the real trusted-ingress headers on the fixture's loopback socket.
    const originHttps = 'https://127.0.0.1:' + port;
    const ingress = randomBytes(32).toString('hex');
    app = createApp({ ...site, origin: originHttps, hostedIngressToken: ingress, enableRecurringReminders: true });
    await deny('/auth/me', 403, 'ingress_denied', { auth: first });
    const hosted = { auth: first, ingress, origin: originHttps };
    const { data: hostedIdentity } = await checked<ReminderIdentity>('/auth/me', 200, hosted);
    assert.equal(hostedIdentity.plan, 'free');
    assert.equal(hostedIdentity.features?.recurringReminders, undefined);
    await deny('/recurring-reminders', 404, 'not_found', hosted);
    await deny('/recurring-reminders', 404, 'not_found', { ...post(draft), ...hosted });
  } finally {
    try {
      if (server.listening) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    } finally {
      await pool.end();
    }
  }
});
