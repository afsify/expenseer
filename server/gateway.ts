import { timingSafeEqual } from 'node:crypto';
import { createServer, request } from 'node:http';
import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from 'node:http';
import { pipeline } from 'node:stream/promises';

const maxBody = 16 * 1024;
const requestHeaders = ['accept', 'content-type', 'cookie', 'origin', 'sec-fetch-site', 'x-csrf-token', 'idempotency-key'];
const responseHeaders = ['content-type', 'content-length', 'content-disposition', 'set-cookie', 'retry-after',
  'x-content-type-options', 'x-frame-options', 'referrer-policy', 'cross-origin-opener-policy',
  'cross-origin-resource-policy', 'content-security-policy'];

export type GatewayOptions = Readonly<{
  origin: string; backendPort: number; ingressToken: string; reviewKey: string;
}>;

function single(req: IncomingMessage, name: string) {
  const values = req.headersDistinct[name];
  return values?.length === 1 ? values[0] : undefined;
}

function reply(res: ServerResponse, status: number, headers: OutgoingHttpHeaders = {}) {
  res.writeHead(status, { 'Cache-Control': 'private, no-store', Connection: 'close',
    ...(status === 204 ? {} : { 'Content-Length': '0' }), ...headers }).end();
}

export function createReviewGateway(options: GatewayOptions) {
  const canonical = new URL(options.origin);
  if (canonical.protocol !== 'https:' || canonical.origin !== options.origin
      || !Number.isInteger(options.backendPort) || options.backendPort < 1 || options.backendPort > 65535
      || ![options.ingressToken, options.reviewKey].every(value => value.length === 64 && /^[0-9a-f]+$/.test(value))
      || options.ingressToken === options.reviewKey) throw new Error('Invalid preview gateway configuration.');
  const expected = Buffer.from('Basic ' + Buffer.from('reviewer:' + options.reviewKey).toString('base64'));
  const server = createServer({ maxHeaderSize: 8192, headersTimeout: 5000, requestTimeout: 10000, keepAliveTimeout: 3000 },
    (req, res) => {
      void handle(req, res).catch(() => {
        if (res.headersSent) res.destroy();
        else reply(res, 502);
      });
    });
  server.maxConnections = 32;
  server.maxRequestsPerSocket = 100;
  server.on('checkContinue', (_req, res) => reply(res, 417, { Connection: 'close' }));
  server.on('upgrade', (_req, socket) => socket.destroy());
  server.on('connect', (_req, socket) => socket.destroy());

  async function handle(req: IncomingMessage, res: ServerResponse) {
    if (single(req, 'host') !== canonical.host) return reply(res, 400);
    const method = req.method ?? '';
    const path = req.url ?? '';
    if (!path.startsWith('/') || path.startsWith('//') || path.includes('\\') || path.includes('#') || path.length > 2048) {
      return reply(res, 400);
    }
    if (path === '/_gateway/health' && ['GET', 'HEAD'].includes(method)) return reply(res, 204);

    // The edge must overwrite this header and reject public cleartext requests.
    if (single(req, 'x-forwarded-proto') !== 'https') return reply(res, 403);
    const supplied = Buffer.from(single(req, 'authorization') ?? '');
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
      return reply(res, 401, { 'WWW-Authenticate': 'Basic realm="Expenseer private preview", charset="UTF-8"' });
    }
    if (!['GET', 'HEAD', 'POST', 'PATCH'].includes(method)) return reply(res, 405);
    const hasBody = method === 'POST' || method === 'PATCH';
    const origin = single(req, 'origin');
    if ((req.headers.origin !== undefined && origin !== options.origin)
        || (hasBody && (origin !== options.origin || req.headers['sec-fetch-site'] === 'cross-site'))) return reply(res, 403);

    const length = single(req, 'content-length');
    if (req.headers['transfer-encoding'] !== undefined || req.headers['content-encoding'] !== undefined
        || (hasBody ? !length || !/^[0-9]{1,8}$/.test(length) : length !== undefined && length !== '0')) {
      return reply(res, 400, { Connection: 'close' });
    }
    if (Number(length) > maxBody) return reply(res, 413, { Connection: 'close' });
    const chunks: Buffer[] = [];
    let received = 0;
    if (hasBody) {
      for await (const chunk of req) {
        received += chunk.length;
        if (received > maxBody) return reply(res, 413, { Connection: 'close' });
        chunks.push(chunk);
      }
      if (received !== Number(length)) return reply(res, 400);
    }

    const headers: OutgoingHttpHeaders = { Host: canonical.host, 'X-Forwarded-Proto': 'https',
      'X-Expenseer-Ingress': options.ingressToken };
    for (const name of requestHeaders) {
      const value = single(req, name);
      if (value !== undefined) headers[name] = value;
    }
    if (hasBody) headers['Content-Length'] = received;
    await new Promise<void>((resolve, reject) => {
      const upstream = request({ hostname: '127.0.0.1', port: options.backendPort, path, method, headers, agent: false },
        response => {
          const clean: OutgoingHttpHeaders = { 'Cache-Control': 'private, no-store' };
          for (const name of responseHeaders) {
            const value = response.headers[name];
            if (value !== undefined) clean[name] = value;
          }
          res.writeHead(response.statusCode ?? 502, clean);
          void pipeline(response, res).then(() => resolve(), reject);
        });
      const timer = setTimeout(() => upstream.destroy(new Error('Preview upstream timeout.')), 15000);
      res.once('close', () => { clearTimeout(timer); if (!res.writableFinished) upstream.destroy(); });
      upstream.once('error', reject);
      upstream.end(hasBody ? Buffer.concat(chunks, received) : undefined);
    });
  }
  return server;
}
