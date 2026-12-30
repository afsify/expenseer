import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, mock, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { createApp } from '../server/app.ts';
import { normalizePath, resolveRoute } from '../web/routes.ts';

const publicPaths = {
  '/': { kind: 'home', title: 'Your everyday money ledger | Expenseer' },
  '/demo': { kind: 'demo', title: 'Fictional demo | Expenseer' },
  '/register': { kind: 'auth', entry: 'register', title: 'Create your workspace | Expenseer' },
  '/sign-in': { kind: 'auth', entry: 'sign-in', title: 'Sign in | Expenseer' },
  '/verify': { kind: 'auth', entry: 'verify', title: 'Verify your account | Expenseer' },
  '/reset': { kind: 'auth', entry: 'reset', title: 'Reset your password | Expenseer' },
} as const;

test('client resolves existing public paths, trailing slashes, and page titles', () => {
  for (const [path, route] of Object.entries(publicPaths)) {
    assert.deepEqual(resolveRoute(normalizePath(path)), route, path);
    if (path !== '/') assert.deepEqual(resolveRoute(normalizePath(path + '/')), route, path + '/');
  }
});

test('client resolves unknown public paths to the not-found view and title', () => {
  for (const path of ['/demos', '/sign-in-extra', '/application']) {
    assert.deepEqual(resolveRoute(normalizePath(path)), { kind: 'not-found', title: 'Page not found | Expenseer' }, path);
  }
});

test('client leaves the workspace root and nested paths in the workspace', () => {
  for (const path of ['/app', '/app/', '/app/accounts']) {
    assert.deepEqual(resolveRoute(normalizePath(path)), { kind: 'workspace', title: 'Workspace | Expenseer' }, path);
  }
});

describe('production document routes over loopback HTTP', () => {
  const server = createServer();
  const pool = new pg.Pool();
  let origin: string;
  const staticDirectory = fileURLToPath(new URL('./fixtures/public-site/', import.meta.url));

  before(async () => {
    function rejectDatabaseAccess(): never { throw new Error('Document tests must not access PostgreSQL'); }
    mock.method(pool, 'connect', rejectDatabaseAccess);
    mock.method(pool, 'query', rejectDatabaseAccess);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
    server.on('request', createApp({ pool, origin, localTest: false, staticDirectory }));
  });

  after(async () => {
    try {
      if (server.listening) await new Promise<void>((resolve, reject) =>
        server.close(error => error ? reject(error) : resolve()));
    } finally {
      await pool.end();
    }
  });

  function request(path: string, accept = 'text/html') {
    return fetch(origin + path, { headers: { Accept: accept }, redirect: 'manual', signal: AbortSignal.timeout(5_000) });
  }

  test('valid public and workspace documents return the app shell with HTTP 200', async () => {
    for (const path of [...Object.keys(publicPaths), '/demo/', '/app', '/app/accounts']) {
      const response = await request(path);
      assert.equal(response.status, 200, path);
      assert.match(response.headers.get('content-type') ?? '', /^text\/html\b/, path);
      assert.match(await response.text(), /id="root"/, path);
    }
  });

  test('an unknown public document returns the app shell with HTTP 404', async () => {
    const response = await request('/missing-public-page');
    assert.equal(response.status, 404);
    assert.match(response.headers.get('content-type') ?? '', /^text\/html\b/);
    assert.match(await response.text(), /id="root"/);
  });

  test('missing API and non-HTML requests retain their JSON 404s', async () => {
    for (const [path, accept] of [['/api/unknown-public-check', 'text/html'], ['/missing-public-page', 'application/json']]) {
      const response = await request(path, accept);
      assert.equal(response.status, 404, path);
      assert.match(response.headers.get('content-type') ?? '', /^application\/json\b/, path);
      assert.equal((await response.json()).error.code, 'not_found', path);
    }
  });
});
