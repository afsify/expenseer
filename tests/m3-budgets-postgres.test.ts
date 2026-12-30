import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { createApp } from '../server/app.ts';
import { localDatabaseUrl } from '../server/config.ts';
import { database } from '../server/db.ts';
import type { Account, Category, Identity, Transaction } from '../shared/contracts.ts';

type Auth = { cookie: string; csrf: string };
type Options = { auth?: Auth; method?: 'POST' | 'PATCH'; input?: unknown; key?: string; omitCsrf?: boolean; origin?: string };
type Usage = { categoryId: string; categoryName: string; archived: boolean; version: number;
  limitPaise: string; spentPaise: string; remainingPaise: string; overBudget: boolean };

test('disposable PostgreSQL and authenticated HTTP enforce monthly budget isolation and concurrency', async () => {
  assert.ok(process.env.CI === 'true' && process.env.GITHUB_ACTIONS === 'true'
    && process.env.EXPENSEER_CI_M2_DISPOSABLE === '1', 'Run only in the disposable GitHub Actions fixture.');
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

    const name = '004_monthly_budgets.sql';
    const source = (await readFile(new URL('../migrations/' + name, import.meta.url), 'utf8')).replaceAll('\r\n', '\n');
    const { rows } = await pool.query('SELECT checksum FROM expenseer_migrations WHERE name = $1', [name]);
    assert.deepEqual(rows, [{ checksum: createHash('sha256').update(source).digest('hex') }]);

    const ready = once(server, 'listening');
    server.listen(0, '127.0.0.1');
    await ready;
    const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
    server.on('request', createApp({ pool, origin, localTest: true, enableBudgets: true }));

    async function request(path: string, options: Options = {}) {
      const headers = new Headers({ Accept: 'application/json' });
      if (options.auth) headers.set('Cookie', options.auth.cookie);
      if (options.method) {
        headers.set('Origin', options.origin ?? origin);
        headers.set('Content-Type', 'application/json');
        headers.set('Idempotency-Key', options.key ?? randomUUID());
        if (options.auth && !options.omitCsrf) headers.set('X-CSRF-Token', options.auth.csrf);
      }
      const response = await fetch(origin + '/api/v1' + path, { headers, method: options.method,
        body: options.method ? JSON.stringify(options.input) : undefined });
      assert.equal(response.headers.get('cache-control'), 'no-store');
      return response;
    }

    async function checked<T>(path: string, status: number, options?: Options) {
      const response = await request(path, options);
      const data = await response.json() as T;
      assert.equal(response.status, status, path);
      return { data, response };
    }

    async function owner() {
      const email = 'budget-' + randomUUID() + '@example.test';
      const password = randomUUID();
      const { data } = await checked<{ localToken: string }>('/auth/register', 202,
        { method: 'POST', input: { name: 'Fictional budget owner', email, password } });
      await checked('/auth/verify', 200, { method: 'POST', input: { token: data.localToken } });
      const { response } = await checked('/auth/login', 200, { method: 'POST', input: { email, password } });
      const cookie = response.headers.get('set-cookie')?.split(';')[0];
      assert.ok(cookie, 'Expected a fictional session cookie.');
      const { data: me } = await checked<Identity & { features?: { budgets?: boolean } }>('/auth/me', 200,
        { auth: { cookie, csrf: '' } });
      assert.equal(me.features?.budgets, true);
      assert.ok(me.csrfToken, 'Expected a synthetic session CSRF token.');
      return { cookie, csrf: me.csrfToken };
    }

    async function groceries(auth: Auth) {
      const { data } = await checked<{ items: Category[] }>('/categories', 200, { auth });
      const category = data.items.find(item => item.name === 'Groceries' && item.kind === 'expense');
      assert.ok(category);
      return category;
    }

    const month = '2026-08';
    const path = '/budgets?month=' + month;
    const a = await owner();
    const b = await owner();
    const category = await groceries(a);
    const otherCategory = await groceries(b);
    const draft = { month, categoryId: category.id, limit: '10.00', version: null };
    const patch = (input: unknown, key: string = randomUUID(), auth: Auth = a): Options =>
      ({ method: 'PATCH', auth, input, key });
    const list = async (auth: Auth, query = path) =>
      (await checked<{ month: string; items: Usage[] }>(query, 200, { auth })).data;

    await checked(path, 401);
    await checked('/budgets', 401, { method: 'PATCH', input: draft });
    await checked('/budgets', 403, { ...patch(draft), omitCsrf: true });
    await checked('/budgets', 403, { ...patch(draft), origin: 'https://foreign.example.test' });
    await checked('/budgets', 400, patch(draft, 'invalid'));
    await checked('/budgets', 400, patch({ ...draft, workspaceId: randomUUID() }));
    await checked('/budgets', 404, patch(draft, randomUUID(), b));
    assert.deepEqual(await list(a), { month, items: [] });

    async function race(input: unknown, version: number) {
      const attempts = [randomUUID(), randomUUID()];
      const replies = await Promise.all(attempts.map(key => request('/budgets', patch(input, key))));
      const results = await Promise.all(replies.map(async reply =>
        ({ status: reply.status, data: await reply.json() as unknown })));
      assert.deepEqual(results.map(result => result.status).sort(), [200, 409]);
      const winner = results.findIndex(result => result.status === 200);
      assert.deepEqual(results[winner].data, { version });
      assert.deepEqual((await checked('/budgets', 200, patch(input, attempts[winner]))).data, { version });
      return attempts[winner];
    }

    const createKey = await race(draft, 1);
    await checked('/budgets', 409, patch({ ...draft, limit: '10.01' }, createKey));
    const edit = { ...draft, limit: '11.00', version: 1 };
    await race(edit, 2);
    await checked('/budgets', 409, patch(edit));
    assert.deepEqual(await list(b), { month, items: [] });
    await checked('/budgets', 200, patch({ ...draft, categoryId: otherCategory.id }, createKey, b));

    const { data: account } = await checked<Account>('/accounts', 201,
      { method: 'POST', auth: a, input: { name: 'Fictional budget cash', kind: 'cash', opening: '50.00' } });
    async function expense(amount: string, occurredAt: string) {
      const { data } = await checked<Transaction>('/transactions', 201, { method: 'POST', auth: a,
        input: { kind: 'expense', accountId: account.id, categoryId: category.id, amount, occurredAt, notes: '' } });
      return data;
    }
    await expense('5.00', '2026-07-31T18:29:59Z');
    await expense('12.05', '2026-07-31T18:30:00Z');
    await expense('7.00', '2026-08-31T18:30:00Z');
    const voided = await expense('3.00', '2026-08-15T12:00:00+05:30');
    await checked('/transactions/' + voided.id + '/void', 200,
      { method: 'POST', auth: a, input: { version: voided.version, confirm: true } });

    const usage = { categoryId: category.id, categoryName: 'Groceries', archived: false, version: 2,
      limitPaise: '1100', spentPaise: '1205', remainingPaise: '-105', overBudget: true };
    assert.deepEqual(await list(a), { month, items: [usage] });
    assert.deepEqual(await list(a, '/budgets?month=2026-09'), { month: '2026-09', items: [] });
    assert.deepEqual(await list(b), { month, items: [{ ...usage, categoryId: otherCategory.id, version: 1,
      limitPaise: '1000', spentPaise: '0', remainingPaise: '1000', overBudget: false }] });
    await checked('/categories/' + category.id, 200,
      { method: 'PATCH', auth: a, input: { version: category.version, archived: true } });
    await checked('/budgets', 409, patch({ ...edit, version: 2 }));
    assert.deepEqual(await list(a), { month, items: [{ ...usage, archived: true }] });
  } finally {
    try {
      if (server.listening) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    } finally {
      await pool.end();
    }
  }
});
