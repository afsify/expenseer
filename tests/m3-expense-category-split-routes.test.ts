import assert from 'node:assert/strict';
import { IncomingMessage, ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { Duplex } from 'node:stream';
import test from 'node:test';
import type { Pool } from 'pg';
import { createApp } from '../server/app.ts';
import { sha256 } from '../server/security.ts';

const id = (n: number) => 'aaaaaaaa-0000-4000-8000-' + String(n).padStart(12, '0');
const host = '127.0.0.1:4173';
const origin = 'http://' + host;
const token = 'a'.repeat(64);
const csrf = 'b'.repeat(64);
const ingress = 'c'.repeat(64);
const optIn = { expenseSplitFixture: 'synthetic-only' as const };

async function dispatch(app: ReturnType<typeof createApp>, method = 'GET',
  headers: Record<string, string> = {}, input?: unknown, suffix = '/expense-category-split', peer = '127.0.0.1') {
  const chunks: Buffer[] = [];
  const stream = new Duplex({ read() {}, write(chunk, _encoding, done) { chunks.push(Buffer.from(chunk)); done(); } });
  Object.defineProperty(stream, 'remoteAddress', { value: peer });
  const socket = stream as unknown as Socket;
  const req = new IncomingMessage(socket);
  req.method = method;
  req.url = '/api/v1/transactions/' + id(3) + suffix;
  req.headers = { host, origin, cookie: 'expenseer_session=' + token, 'content-type': 'application/json',
    'x-csrf-token': csrf, ...headers };
  req.httpVersion = '1.1';
  req.httpVersionMajor = 1;
  req.httpVersionMinor = 1;
  if (input !== undefined) {
    const body = Buffer.from(JSON.stringify(input));
    req.headers['content-length'] = String(body.byteLength);
    req.push(body);
  }
  req.complete = true;
  req.push(null);
  const res = new ServerResponse(req);
  res.assignSocket(socket);
  await new Promise<void>((resolve, reject) => {
    res.once('finish', resolve);
    res.once('error', reject);
    app(req, res);
  });
  const wire = Buffer.concat(chunks).toString();
  return { status: res.statusCode, cache: res.getHeader('cache-control'),
    body: JSON.parse(wire.slice(wire.indexOf('\r\n\r\n') + 4)) };
}

function fixture(options: Partial<Parameters<typeof createApp>[0]> = {},
  { workspace = id(2), synthetic = true, admin = false, syntheticWorkspace = workspace }:
  { workspace?: string; synthetic?: boolean; admin?: boolean; syntheticWorkspace?: string } = {}) {
  let reads = 0;
  const pool = {
    async query(sql: string, values: string[]) {
      if (sql.includes('FROM sessions s JOIN users u')) {
        assert.deepEqual(values, [sha256(token)]);
        if (!synthetic && sql.includes('@example.test')) return { rows: [] };
        return { rows: [{ workspaceId: sql.includes('@example.test') ? syntheticWorkspace : workspace,
          userId: id(1), plan: 'free', csrfToken: csrf, isAdmin: admin }] };
      }
      if (sql.includes('FROM transactions t JOIN accounts')) {
        assert.deepEqual(values, [workspace, id(3)]);
        return { rows: workspace === id(2) ? [{ id: id(3), version: 2 }] : [] };
      }
      assert.match(sql, /FROM expense_category_allocations/);
      assert.deepEqual(values, [workspace, id(1), id(3)]);
      reads++;
      return { rows: workspace === id(2) ? [{ version: 2, editable: true, allocations: [] }] : [] };
    },
    connect() { assert.fail('No test request should reach a write transaction'); },
  } as unknown as Pool;
  return { app: createApp({ pool, origin, localTest: true, ...options }), reads: () => reads };
}

test('split routes require explicit local synthetic opt-in and remain absent on hosted ingress', async () => {
  for (const { options, headers } of [
    { options: {}, headers: {} },
    { options: { ...optIn, localTest: false }, headers: {} },
    { options: { ...optIn, hostedIngressToken: ingress },
      headers: { 'x-forwarded-proto': 'https', 'x-expenseer-ingress': ingress } },
  ]) {
    const app = fixture(options);
    assert.equal((await dispatch(app.app, 'GET', headers as Record<string, string>)).status, 404);
    assert.equal(app.reads(), 0);
  }
});

test('split mutations retain session, CSRF, origin and strict request shape enforcement', async () => {
  const { app, reads } = fixture(optIn);
  assert.equal((await dispatch(app, 'GET', { cookie: '' })).status, 401);
  assert.equal((await dispatch(app, 'DELETE', { 'x-csrf-token': '' }, { version: 2 })).status, 403);
  assert.equal((await dispatch(app, 'PUT', { origin: 'http://foreign.example.test' }, {})).status, 403);
  assert.equal((await dispatch(app, 'DELETE', {}, { version: 2, workspaceId: id(2) })).status, 400);
  assert.equal((await dispatch(app, 'DELETE', { 'idempotency-key': 'invalid' }, { version: 2 })).status, 400);
  assert.equal(reads(), 0);
});

test('only fictional authenticated owners can reach scoped no-store split reads', async () => {
  const owner = await dispatch(fixture(optIn).app);
  assert.equal(owner.status, 200);
  assert.equal(owner.cache, 'no-store');
  assert.deepEqual(owner.body, { version: 2, editable: true, allocations: [] });
  assert.equal((await dispatch(fixture(optIn, { workspace: id(9) }).app)).status, 404);
  const realAccount = fixture(optIn, { synthetic: false });
  assert.equal((await dispatch(realAccount.app)).status, 404);
  assert.equal(realAccount.reads(), 0);
  assert.equal((await dispatch(fixture(optIn, { admin: true }).app)).status, 403);
});

test('transaction detail advertises fixture clone only to the same loopback fictional owner', async () => {
  const detail = (app: ReturnType<typeof createApp>, headers: Record<string, string> = {}, peer?: string) =>
    dispatch(app, 'GET', headers, undefined, '', peer);
  const allowed = await detail(fixture(optIn).app);
  assert.equal(allowed.status, 200);
  assert.equal(allowed.body.syntheticCloneSource, true);
  for (const result of [
    await detail(fixture().app),
    await detail(fixture(optIn, { synthetic: false }).app),
    await detail(fixture(optIn, { syntheticWorkspace: id(9) }).app),
    await detail(fixture(optIn).app, {}, '192.0.2.10'),
    await detail(fixture({ ...optIn, hostedIngressToken: ingress }).app,
      { 'x-forwarded-proto': 'https', 'x-expenseer-ingress': ingress }),
  ]) {
    assert.equal(result.status, 200);
    assert.deepEqual(result.body, { id: id(3), version: 2 });
  }
  assert.equal((await detail(fixture(optIn, { workspace: id(9) }).app)).status, 404);
  assert.equal((await detail(fixture(optIn, { admin: true }).app)).status, 403);
});
