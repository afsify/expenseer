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
  headers: Record<string, string> = {}, input?: unknown) {
  const chunks: Buffer[] = [];
  const stream = new Duplex({ read() {}, write(chunk, _encoding, done) { chunks.push(Buffer.from(chunk)); done(); } });
  Object.defineProperty(stream, 'remoteAddress', { value: '127.0.0.1' });
  const socket = stream as unknown as Socket;
  const req = new IncomingMessage(socket);
  req.method = method;
  req.url = '/api/v1/exports/split-history-v1.json';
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
  { workspace = id(2), synthetic = true, admin = false } = {}) {
  const pool = {
    async query(sql: string, values: string[]) {
      if (sql.includes('FROM sessions s JOIN users u')) {
        assert.deepEqual(values, [sha256(token)]);
        if (!synthetic && sql.includes('@example.test')) return { rows: [] };
        return { rows: [{ workspaceId: workspace, userId: id(1), plan: 'free', csrfToken: csrf, isAdmin: admin }] };
      }
      assert.fail('Export SQL must not run: ' + sql);
    },
    connect() { assert.fail('No test request should reach a write transaction'); },
  } as unknown as Pool;
  return createApp({ pool, origin, localTest: true, ...options });
}

test('split-history export never reaches export queries in default, ordinary or hosted mode', async () => {
  for (const { options, headers } of [
    { options: {}, headers: {} },
    { options: { ...optIn, localTest: false }, headers: {} },
    { options: { ...optIn, hostedIngressToken: ingress },
      headers: { 'x-forwarded-proto': 'https', 'x-expenseer-ingress': ingress } },
  ]) {
    const app = fixture(options);
    assert.equal((await dispatch(app, 'GET', headers as Record<string, string>)).status, 404);
  }
});

