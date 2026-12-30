import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { createApp } from '../server/app.ts';
import { localDatabaseUrl } from '../server/config.ts';
import { database } from '../server/db.ts';
import { readExpenseForecast } from '../server/m3/upcoming-expense-forecast.ts';
import { indiaCalendarDate } from '../shared/planned-payments.ts';
import type { PlannedPayment } from '../shared/planned-payments.ts';
import type { RecurringReminder } from '../shared/recurring-reminders.ts';
import type { ExpenseForecast, ForecastBucket } from '../shared/upcoming-expense-forecast.ts';
import type { Account, Category, Identity, Transaction } from '../shared/contracts.ts';

type Auth = { cookie: string; csrf: string };
type Options = { auth?: Auth; method?: 'POST' | 'PATCH'; body?: unknown; key?: string; omitCsrf?: boolean;
  origin?: string; ingress?: string };
type ForecastIdentity = Identity & { features?: { expenseForecast?: boolean } };

test('disposable PostgreSQL and authenticated HTTP qualify the upcoming expense forecast', async () => {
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
    const databaseIdentity = await pool.query(`SELECT current_database() AS database, current_user AS role,
      host(inet_server_addr()) AS host, inet_server_port() AS port,
      has_database_privilege(current_user, 'expenseer_dev', 'CONNECT') AS dev_connect`);
    assert.deepEqual(databaseIdentity.rows, [{ database: 'expenseer_test', role: 'expenseer_test',
      host: '127.0.0.1', port: 55432, dev_connect: false }]);

    const ready = once(server, 'listening');
    server.listen(0, '127.0.0.1');
    await ready;
    const port = (server.address() as AddressInfo).port;
    const origin = 'http://127.0.0.1:' + port;
    const site = { pool, origin, localTest: true };
    let app = createApp({ ...site, enableExpenseForecast: true, enablePlannedPayments: true, enableRecurringReminders: true, enablePersonalCsv: true });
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
      const email = 'forecast-' + randomUUID() + '@example.test';
      const password = randomUUID();
      const registered = await checked<{ localToken: string }>('/auth/register', 202,
        { method: 'POST', body: { name: 'Fictional forecast owner', email, password } });
      await checked('/auth/verify', 200, { method: 'POST', body: { token: registered.data.localToken } });
      const session = await checked('/auth/login', 200, { method: 'POST', body: { email, password } });
      const cookie = session.response.headers.get('set-cookie')?.split(';')[0];
      assert.ok(cookie, 'Expected a synthetic session cookie.');
      const { data: me } = await checked<ForecastIdentity>('/auth/me', 200, { auth: { cookie, csrf: '' } });
      assert.equal(me.features?.expenseForecast, true);
      assert.ok(me.csrfToken, 'Expected a synthetic session CSRF token.');
      return { cookie, csrf: me.csrfToken, email };
    }

    await checked('/health', 200);
    const first = await owner();
    const second = await owner();
    const post = (body: unknown, auth = first): Options => ({ method: 'POST', auth, body });
    const siteFlags = { enableExpenseForecast: true, enablePlannedPayments: true, enableRecurringReminders: true };
    const route = '/expense-forecast';
    const query = (days: number, auth = first) => checked<ExpenseForecast>(route + '?days=' + days, 200, { auth });
    const shift = (date: string, days: number) =>
      new Date(Date.parse(date + 'T00:00:00Z') + days * 86400000).toISOString().slice(0, 10);
    await deny(route, 401, 'sign_in_required');
    for (const invalid of ['days=31', 'days=30&days=60', 'workspaceId=other', 'asOfDate=2028-02-29']) {
      await deny(route + '?' + invalid, 400, 'invalid_input', { auth: first });
    }

    const beforeRead = indiaCalendarDate();
    const initial = (await checked<ExpenseForecast>(route, 200, { auth: first })).data;
    assert.equal(initial.days, 30);
    assert.ok([beforeRead, indiaCalendarDate()].includes(initial.asOfDate));
    assert.deepEqual(initial.upcoming, { totalPaise: '0', dates: [] });
    const today = initial.asOfDate;
    const firstDue = shift(today, 2);
    const overdue = shift(today, -3);
    const plan = (title: string, amount: string, dueDate: string) => ({ title, amount, dueDate });
    const reminder = (title: string, amount: string, firstDueDate: string) => ({ title, amount, firstDueDate });

    await checked('/planned-payments', 201, post(plan('Fictional early plan', '1.01', firstDue)));
    await checked('/planned-payments', 201, post(plan('Fictional middle plan', '2.02', shift(today, 34))));
    await checked('/planned-payments', 201, post(plan('Fictional late plan', '3.03', shift(today, 64))));
    await checked('/planned-payments', 201, post(plan('Fictional overdue plan', '6.03', overdue)));
    for (const status of ['completed', 'cancelled'] as const) {
      const { data: closed } = await checked<PlannedPayment>('/planned-payments', 201,
        post(plan('Fictional ' + status, '99.00', firstDue)));
      await checked('/planned-payments/' + closed.id + '/close', 200, post({ status, version: closed.version }));
    }
    await checked('/recurring-reminders', 201, post(reminder('Fictional projected reminder', '4.05', firstDue)));
    await checked('/recurring-reminders', 201, post(reminder('Fictional overdue reminder', '5.07', overdue)));
    const { data: old } = await checked<RecurringReminder>('/recurring-reminders', 201,
      post(reminder('Fictional archived reminder', '99.00', firstDue)));
    await checked('/recurring-reminders/' + old.id + '/archive', 200, post({ confirm: true, version: old.version }));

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

    const planRows = (await checked('/planned-payments', 200, { auth: first })).data;
    const seriesRows = (await checked('/recurring-reminders', 200, { auth: first })).data;
    const groupItems = (bucket: ForecastBucket) => bucket.dates.map(group => [group.dueDate,
      group.items.map(item => [item.source, item.title, item.amountPaise])]);
    const futureSeries = [firstDue, ...[1, 2, 3].map(months => {
      const [year, month, anchor] = firstDue.split('-').map(Number);
      const target = month - 1 + months;
      const last = new Date(Date.UTC(year, target + 1, 0)).getUTCDate();
      return new Date(Date.UTC(year, target, Math.min(anchor, last))).toISOString().slice(0, 10);
    })];

    for (const days of [30, 60, 90]) {
      const { data: result } = await query(days);
      const through = shift(result.asOfDate, days - 1);
      assert.equal(result.days, days);
      assert.equal(result.throughDate, through);
      assert.equal(result.overdue.totalPaise, '1110');
      assert.deepEqual(groupItems(result.overdue), [[overdue, [
        ['planned', 'Fictional overdue plan', '603'], ['recurring', 'Fictional overdue reminder', '507'],
      ]]]);
      const wanted: [string, string, string, string][] = [
        [firstDue, 'planned', 'Fictional early plan', '101'],
        [shift(today, 34), 'planned', 'Fictional middle plan', '202'],
        [shift(today, 64), 'planned', 'Fictional late plan', '303'],
        ...futureSeries.map((date): [string, string, string, string] => [date, 'recurring', 'Fictional projected reminder', '405']),
      ];
      const visible = wanted.filter(([date]) => date >= result.asOfDate && date <= through);
      assert.deepEqual(result.upcoming.dates.map(group => group.dueDate),
        [...new Set(visible.map(([date]) => date))].sort());
      for (const group of result.upcoming.dates) {
        const expected = visible.filter(([date]) => date === group.dueDate).map(([, ...item]) => item);
        assert.deepEqual(group.items.map(item => [item.source, item.title, item.amountPaise]), expected);
        assert.equal(group.totalPaise, expected.reduce((sum, item) => sum + BigInt(item[2]), 0n).toString());
      }
      assert.equal(result.upcoming.totalPaise, visible.reduce((sum, item) => sum + BigInt(item[3]), 0n).toString());
    }

    assert.deepEqual((await query(90, second)).data.upcoming, { totalPaise: '0', dates: [] });
    assert.deepEqual((await query(90, second)).data.overdue, { totalPaise: '0', dates: [] });
    const fixed = (await checked<RecurringReminder>('/recurring-reminders', 201,
      post(reminder('Fictional leap anchor fixture', '7.01', '2028-01-31'), second))).data;
    await checked('/recurring-reminders/' + fixed.id + '/complete', 200,
      post({ version: fixed.version, dueDate: fixed.nextDueDate }, second));
    const { rows: [scope] } = await pool.query<{ workspaceId: string }>(`SELECT m.workspace_id AS "workspaceId"
      FROM memberships m JOIN users u ON u.id = m.user_id WHERE u.email = $1 AND m.role = 'owner'`, [second.email]);
    assert.ok(scope);
    const anchored = await readExpenseForecast(pool, scope.workspaceId, 60, new Date('2028-02-28T18:30:00Z'));
    assert.deepEqual(groupItems(anchored.upcoming), [
      ['2028-02-29', [['recurring', 'Fictional leap anchor fixture', '701']]],
      ['2028-03-31', [['recurring', 'Fictional leap anchor fixture', '701']]],
    ]);
    assert.equal(anchored.upcoming.totalPaise, '1402');
    assert.deepEqual((await checked('/planned-payments', 200, { auth: first })).data, planRows);
    assert.deepEqual((await checked('/recurring-reminders', 200, { auth: first })).data, seriesRows);
    assert.deepEqual(await financialSnapshot(), original);

    for (const config of [site, { ...site, ...siteFlags, localTest: false },
      { ...site, ...siteFlags, enableExpenseForecast: false },
      { ...site, ...siteFlags, enablePlannedPayments: false },
      { ...site, ...siteFlags, enableRecurringReminders: false },
      { ...site, enableExpenseForecast: true }]) {
      app = createApp(config);
      const { data: identity } = await checked<ForecastIdentity>('/auth/me', 200, { auth: first });
      assert.equal(identity.features?.expenseForecast, undefined);
      await deny(route, 404, 'not_found', { auth: first });
    }
    const ingress = randomBytes(32).toString('hex');
    const originHttps = 'https://127.0.0.1:' + port;
    app = createApp({ ...site, ...siteFlags, origin: originHttps, hostedIngressToken: ingress });
    await deny('/auth/me', 403, 'ingress_denied', { auth: first });
    const hosted = { auth: first, ingress, origin: originHttps };
    const { data: identity } = await checked<ForecastIdentity>('/auth/me', 200, hosted);
    assert.equal(identity.plan, 'free');
    assert.equal(identity.features?.expenseForecast, undefined);
    await deny(route, 404, 'not_found', hosted);
  } finally {
    try {
      if (server.listening) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    } finally {
      await pool.end();
    }
  }
});
