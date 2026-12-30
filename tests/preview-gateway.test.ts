import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import type { IncomingHttpHeaders, OutgoingHttpHeaders, Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { createReviewGateway } from '../server/gateway.ts';

const host = 'expenseer-preview.example.test';
const origin = 'https://' + host;
const ingressToken = 'a'.repeat(64);
const reviewKey = 'b'.repeat(64);
const authorization = 'Basic ' + Buffer.from('reviewer:' + reviewKey).toString('base64');

async function listen(server: Server) {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return (server.address() as AddressInfo).port;
}

function send(port: number, path: string, headers: OutgoingHttpHeaders = {}, body?: string) {
  return new Promise<{ status?: number; headers: IncomingHttpHeaders; text: string }>((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method: body === undefined ? 'GET' : 'POST',
      headers: { Host: host, 'X-Forwarded-Proto': 'https', ...headers } }, res => {
      const chunks: Buffer[] = [];
      res.on('data', chunk => chunks.push(chunk));
      res.once('error', reject);
      res.once('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString() }));
    });
    req.once('error', reject);
    req.end(body);
  });
}

test('gateway rejects unauthenticated, mismatched and oversized requests without reaching the backend', async t => {
  const visits: { headers: IncomingHttpHeaders; body: string }[] = [];
  const app = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      visits.push({ headers: req.headers, body: Buffer.concat(chunks).toString() });
      res.setHeader('Set-Cookie', 'fictional_session=value; Path=/api/v1; Secure; HttpOnly; SameSite=Strict');
      res.setHeader('X-Expenseer-Ingress', 'must-not-forward');
      res.setHeader('Content-Security-Policy', "default-src 'none'");
      res.end('fictional response');
    });
  });
  const backendPort = await listen(app);
  const gateway = createReviewGateway({ origin, backendPort, ingressToken, reviewKey });
  t.after(() => { gateway.close(); gateway.closeAllConnections(); app.close(); app.closeAllConnections(); });
  const port = await listen(gateway);
  assert.equal((await send(port, '/_gateway/health')).status, 204);
  for (const path of ['/', '/app', '/assets/main.js', '/api/v1/health']) {
    const denied = await send(port, path, { 'X-Expenseer-Ingress': ingressToken });
    assert.equal(denied.status, 401);
    assert.match(denied.headers['www-authenticate'] ?? '', /^Basic /);
    assert.equal(denied.text, '');
  }
  assert.equal((await send(port, '/app', { authorization, Host: 'other.example.test' })).status, 400);
  assert.equal((await send(port, '/app', { authorization, 'X-Forwarded-Proto': 'http' })).status, 403);
  assert.equal((await send(port, '/api/v1/auth/login', { authorization, Origin: 'https://other.example.test' }, '{}')).status, 403);
  assert.equal((await send(port, '/api/v1/auth/login', { authorization, Origin: origin, 'Content-Length': 16385 }, '{}')).status, 413);
  assert.equal(visits.length, 0);

  const accepted = await send(port, '/api/v1/auth/login', {
    authorization, Origin: origin, 'Content-Type': 'application/json', 'Content-Length': 2,
    'X-Expenseer-Ingress': 'spoofed', 'Forwarded': 'for=fictional', 'X-Forwarded-For': '203.0.113.1',
    'X-CSRF-Token': 'fictional', Cookie: 'fictional_cookie=1',
  }, '{}');
  assert.equal(accepted.status, 200);
  assert.equal(accepted.text, 'fictional response');
  assert.equal(accepted.headers['cache-control'], 'private, no-store');
  assert.match(accepted.headers['set-cookie']?.[0] ?? '', /Secure; HttpOnly; SameSite=Strict/);
  assert.equal(accepted.headers['x-expenseer-ingress'], undefined);
  assert.equal(accepted.headers['content-security-policy'], "default-src 'none'");
  assert.equal(visits.length, 1);
  const sent = visits[0];
  assert.equal(sent.headers['x-expenseer-ingress'], ingressToken);
  assert.equal(sent.headers['x-forwarded-proto'], 'https');
  assert.equal(sent.headers.authorization, undefined);
  assert.equal(sent.headers.forwarded, undefined);
  assert.equal(sent.headers['x-forwarded-for'], undefined);
  assert.equal(sent.headers['x-csrf-token'], 'fictional');
  assert.equal(sent.headers.cookie, 'fictional_cookie=1');
  assert.equal(sent.body, '{}');
});

test('rejects missing or reused credentials before any listener is created', () => {
  for (const overrides of [{ reviewKey: '' }, { reviewKey: ingressToken }, { origin: 'http://' + host }]) {
    assert.throws(() => createReviewGateway({ origin, ingressToken, reviewKey, backendPort: 4173, ...overrides }),
      /Invalid preview gateway configuration/);
  }
});
