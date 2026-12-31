import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import type { IncomingHttpHeaders, OutgoingHttpHeaders } from 'node:http';
import { createServer, request as httpsRequest } from 'node:https';
import { connect } from 'node:net';
import type { AddressInfo } from 'node:net';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';

const host = 'expenseer-preview.example.test';
const origin = 'https://' + host;
const gatewayPort = 4175;
const appPort = 4176;

function fixture(name: string) {
  const value = process.env[name];
  if (!value) throw new Error('Missing synthetic gateway fixture.');
  return value;
}

test('actual launcher protects the hosted synthetic ledger through a TLS edge and across restart', { timeout: 55000 }, async () => {
  assert.ok(process.env.CI === 'true' && process.env.GITHUB_ACTIONS === 'true'
    && process.env.EXPENSEER_MODE === 'hosted-preview-managed'
    && process.env.EXPENSEER_PREVIEW_PG_HOST === 'pg-preview.example.test', 'Dedicated Actions fixture required.');
  const reviewKey = randomBytes(32).toString('hex');
  const authorization = 'Basic ' + Buffer.from('reviewer:' + reviewKey).toString('base64');
  const edge = createServer({
    key: await readFile(fixture('EXPENSEER_CI_EDGE_KEY')),
    cert: await readFile(fixture('EXPENSEER_CI_EDGE_CERT')),
  }, (incoming, outgoing) => {
    const headers: OutgoingHttpHeaders = {};
    for (const [name, value] of Object.entries(incoming.headers)) {
      if (!name.startsWith('x-forwarded-') && !['forwarded', 'x-expenseer-ingress', 'connection'].includes(name)) {
        headers[name] = value;
      }
    }
    headers['X-Forwarded-Proto'] = 'https';
    const forwarded = httpRequest({ host: '127.0.0.1', port: gatewayPort, method: incoming.method,
      path: incoming.url, headers, agent: false }, response => {
      outgoing.writeHead(response.statusCode ?? 502, response.headers);
      void pipeline(response, outgoing).catch(() => outgoing.destroy());
    });
    forwarded.once('error', () => { if (!outgoing.headersSent) outgoing.writeHead(502).end(); else outgoing.destroy(); });
    void pipeline(incoming, forwarded).catch(() => forwarded.destroy());
  });
  edge.listen(0, '127.0.0.1');
  await once(edge, 'listening');
  const edgePort = (edge.address() as AddressInfo).port;
  const ca = await readFile(fixture('EXPENSEER_CI_EDGE_CA'));
  let child: ReturnType<typeof spawn> | undefined;

  function send(path: string, headers: OutgoingHttpHeaders = {}, method = 'GET', value?: unknown, directPort?: number) {
    const request = directPort === undefined ? httpsRequest : httpRequest;
    const body = value === undefined ? undefined : JSON.stringify(value);
    return new Promise<{ status?: number; headers: IncomingHttpHeaders; body: string }>((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port: directPort ?? edgePort, path, method, agent: false,
        ...(directPort === undefined ? { ca, servername: host, rejectUnauthorized: true } : {}),
        headers: { Host: host, ...(body === undefined ? {} :
          { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }), ...headers },
      }, res => {
        const chunks: Buffer[] = [];
        res.on('data', chunk => chunks.push(chunk));
        res.once('error', reject);
        res.once('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() }));
      });
      req.setTimeout(3000, () => req.destroy(new Error('Synthetic edge request timed out.')));
      req.once('error', reject);
      req.end(body);
    });
  }

  async function start() {
    const env: NodeJS.ProcessEnv = { ...process.env, PORT: String(gatewayPort),
      EXPENSEER_GATEWAY_APP_PORT: String(appPort), EXPENSEER_GATEWAY_REVIEW_KEY: reviewKey, EXPENSEER_M2_REPORTING_EXCLUSIONS: '1' };
    delete env.EXPENSEER_PREVIEW_INGRESS_TOKEN;
    delete env.EXPENSEER_CI_PASSWORD_ONE;
    delete env.EXPENSEER_CI_PASSWORD_TWO;
    child = spawn(process.execPath, ['--experimental-strip-types', 'server/start-gateway.ts'], { env, stdio: 'ignore' });
    for (let attempt = 0; attempt < 40; attempt++) {
      if (child.exitCode !== null || child.signalCode !== null) break;
      if ((await send('/_gateway/health').catch(() => null))?.status === 204) return;
      await delay(250);
    }
    throw new Error('Actual gateway launcher failed readiness.');
  }

  async function stopped(port: number) {
    return new Promise<boolean>(resolve => {
      const socket = connect(port, '127.0.0.1');
      socket.setTimeout(500, () => { socket.destroy(); resolve(false); });
      socket.once('connect', () => { socket.destroy(); resolve(false); });
      socket.once('error', error => resolve((error as NodeJS.ErrnoException).code === 'ECONNREFUSED'));
    });
  }

  async function stop() {
    if (child && child.exitCode === null && child.signalCode === null) {
      const owned = child;
      const exited = once(owned, 'exit');
      owned.kill('SIGTERM');
      const guard = setTimeout(() => owned.kill('SIGKILL'), 7000);
      try {
        const [code, signal] = await exited;
        assert.deepEqual([code, signal], [0, null], 'Gateway must exit gracefully.');
      } finally {
        clearTimeout(guard);
      }
    }
    child = undefined;
    assert.ok(await stopped(gatewayPort));
    assert.ok(await stopped(appPort));
  }

  async function login(email: string, password: string) {
    const result = await send('/api/v1/auth/login', { authorization, Origin: origin }, 'POST', { email, password });
    assert.equal(result.status, 200);
    const cookie = result.headers['set-cookie']?.[0] ?? '';
    assert.ok(/; Secure(?:;|$)/i.test(cookie) && /; HttpOnly(?:;|$)/i.test(cookie)
      && /; SameSite=Strict(?:;|$)/i.test(cookie), 'Session cookie flags missing.');
    const authenticated = { authorization, Cookie: cookie.split(';')[0] };
    const me = await send('/api/v1/auth/me', authenticated);
    assert.equal(me.status, 200);
    const csrf: unknown = JSON.parse(me.body).csrfToken;
    assert.ok(typeof csrf === 'string' && /^[a-f0-9]{64}$/.test(csrf), 'Missing CSRF token.');
    return { authenticated, csrf };
  }

  try {
    await start();
    const health = await send('/_gateway/health');
    assert.deepEqual([health.status, health.body], [204, '']);
    assert.equal((await send('/api/v1/health', { 'X-Forwarded-Proto': 'https', 'X-Expenseer-Ingress': 'spoofed' })).status, 401);
    assert.equal((await send('/api/v1/health', { authorization, Host: 'wrong.example.test' })).status, 400);
    assert.equal((await send('/api/v1/health', { authorization, 'X-Forwarded-Proto': 'http',
      'X-Forwarded-For': '203.0.113.1', 'X-Expenseer-Ingress': 'spoofed' })).status, 200);
    assert.equal((await send('/api/v1/health', { authorization, 'X-Forwarded-Proto': 'https',
      'X-Expenseer-Ingress': 'spoofed' }, 'GET', undefined, appPort)).status, 403);
    assert.equal((await send('/api/v1/health', { authorization }, 'GET', undefined, gatewayPort)).status, 403);

    const first = await login(fixture('EXPENSEER_CI_OWNER_ONE'), fixture('EXPENSEER_CI_PASSWORD_ONE'));
    const provisioned = process.env.EXPENSEER_CI_PROVISIONED === '1';
    const writes = { ...first.authenticated, Origin: origin, 'X-CSRF-Token': first.csrf };
    const mutationHeaders = (key = randomUUID()) => ({ ...writes, 'Idempotency-Key': key });
    const flags = await send('/api/v1/auth/me', first.authenticated);
    assert.equal(flags.status, 200);
    assert.equal(JSON.parse(flags.body).features, undefined);
    const mode = await send('/api/v1/auth/local-mode', first.authenticated);
    assert.equal(mode.status, 200);
    assert.deepEqual(JSON.parse(mode.body), { syntheticCodes: false });
    for (const route of ['/reports/categories', '/exports/personal.csv', '/budgets', '/goals', '/planned-payments',
      '/recurring-reminders', '/transaction-templates', '/expense-forecast', '/saved-history-filters', '/category-rules']) {
      assert.equal((await send('/api/v1' + route, first.authenticated)).status, 404);
    }
    for (const route of ['/imports/csv/preview', '/accounts/aaaaaaaa-0000-4000-8000-000000000001/reconcile', '/bulk-expense-category']) {
      assert.equal((await send('/api/v1' + route, mutationHeaders(), 'POST', {})).status, 404);
    }
    const reportingRoute = '/api/v1/transactions/aaaaaaaa-0000-4000-8000-000000000001/reporting-exclusion';
    assert.equal((await send(reportingRoute, first.authenticated)).status, 404);
    assert.equal((await send(reportingRoute, mutationHeaders(), 'PATCH', { excluded: true, version: 1 })).status, 404);
    let accountId: string;
    if (provisioned) {
      const created = await send('/api/v1/accounts', mutationHeaders(), 'POST',
        { name: 'Fictional managed cash', kind: 'cash', opening: '0.00' });
      assert.equal(created.status, 201);
      accountId = JSON.parse(created.body).id;
      const renamed = await send('/api/v1/accounts/' + accountId, mutationHeaders(), 'PATCH',
        { version: 1, name: 'Fictional managed cash renamed' });
      assert.equal(renamed.status, 200);
    } else accountId = fixture('EXPENSEER_CI_ACCOUNT_ONE');
    const account = '/api/v1/accounts/' + accountId;
    assert.equal((await send(account, first.authenticated)).status, 200);
    const input = { showArchivedAccounts: true };
    assert.equal((await send('/api/v1/preferences', { ...first.authenticated, Origin: origin }, 'PATCH', input)).status, 403);
    assert.equal((await send('/api/v1/preferences', { ...first.authenticated, Origin: 'https://wrong.example.test',
      'X-CSRF-Token': first.csrf }, 'PATCH', input)).status, 403);
    assert.equal((await send('/api/v1/preferences', { ...first.authenticated, Origin: origin,
      'X-CSRF-Token': first.csrf }, 'PATCH', input)).status, 200);
    const second = await login(fixture('EXPENSEER_CI_OWNER_TWO'), fixture('EXPENSEER_CI_PASSWORD_TWO'));
    assert.equal((await send(account, second.authenticated)).status, 404);
    if (provisioned) {
      const category = await send('/api/v1/categories', mutationHeaders(), 'POST',
        { name: 'Fictional managed groceries', kind: 'expense' });
      assert.equal(category.status, 201);
      const categoryId = JSON.parse(category.body).id;
      assert.equal((await send('/api/v1/categories/' + categoryId, mutationHeaders(), 'PATCH',
        { version: 1, name: 'Fictional managed food' })).status, 200);
      const posting = { kind: 'expense', accountId, categoryId, amount: '12.05',
        occurredAt: '2026-06-01T12:00:00+05:30', notes: 'Fictional managed expense' };
      const headers = mutationHeaders();
      const created = await send('/api/v1/transactions', headers, 'POST', posting);
      assert.equal(created.status, 201);
      const item = JSON.parse(created.body);
      assert.equal(item.amountPaise, '1205');
      const replay = await send('/api/v1/transactions', headers, 'POST', posting);
      assert.equal(replay.status, 201);
      assert.deepEqual(JSON.parse(replay.body), item);
      const transaction = '/api/v1/transactions/' + item.id;
      const changed = { version: item.version, transaction: { ...posting, amount: '13.01' } };
      assert.equal((await send(transaction, { ...second.authenticated, Origin: origin, 'X-CSRF-Token': second.csrf,
        'Idempotency-Key': randomUUID() }, 'PATCH', changed)).status, 404);
      const edited = await send(transaction, mutationHeaders(), 'PATCH', changed);
      assert.equal(edited.status, 200);
      const edit = JSON.parse(edited.body);
      assert.equal(edit.amountPaise, '1301');
      const voided = await send(transaction + '/void', mutationHeaders(), 'POST', { version: edit.version, confirm: true });
      assert.equal(voided.status, 200);
      assert.ok(JSON.parse(voided.body).voidedAt);
      assert.equal(JSON.parse((await send(account, first.authenticated)).body).balancePaise, '0');
      const destination = await send('/api/v1/accounts', mutationHeaders(), 'POST',
        { name: 'Fictional managed savings', kind: 'savings', opening: '0.00' });
      assert.equal(destination.status, 201);
      const destinationId = JSON.parse(destination.body).id;
      const transfer = await send('/api/v1/transactions', mutationHeaders(), 'POST',
        { kind: 'transfer', accountId, destinationId, amount: '2.03', occurredAt: posting.occurredAt, notes: '' });
      assert.equal(transfer.status, 201);
      assert.equal(JSON.parse((await send(account, first.authenticated)).body).balancePaise, '-203');
      assert.equal(JSON.parse((await send('/api/v1/accounts/' + destinationId, first.authenticated)).body).balancePaise, '203');
    }
    await stop();
    await start();
    const persisted = await send('/api/v1/auth/me', first.authenticated);
    assert.equal(persisted.status, 200);
    assert.equal(JSON.parse(persisted.body).showArchivedAccounts, true);
    assert.equal((await send(account, second.authenticated)).status, 404);
    await stop();
  } finally {
    try {
      if (child) await stop();
    } finally {
      edge.close();
      edge.closeAllConnections();
    }
  }
});
