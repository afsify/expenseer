import assert from 'node:assert/strict';
import { IncomingMessage, ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { Duplex } from 'node:stream';
import test from 'node:test';
import type { Pool } from 'pg';
import { createApp } from '../server/app.ts';

const id = (n: number) => 'aaaaaaaa-0000-4000-8000-' + String(n).padStart(12, '0');
const workspaceId = id(1);
const accountId = id(2);
const other = id(3);
const csrf = 'a'.repeat(64);
const host = '127.0.0.1:4173';
const origin = 'http://' + host;
const session = { workspaceId, userId: id(4), csrfToken: csrf, isAdmin: false, plan: 'free' };
const input = { cutoffExclusive: '2026-07-01T00:00:00+05:30', statementBalance: '0.20' };
const account = { workspaceId, id: accountId, currency: 'INR', openingPaise: '-100' };
const row = { workspaceId, id: id(10), kind: 'income', accountId, destinationId: null,
  amountPaise: '300', occurredAt: new Date('2026-06-30T00:00:00Z'), voidedAt: null };

function fixture(options: { enabled?: boolean; identity?: typeof session | null;
  accounts?: readonly unknown[]; postings?: readonly unknown[] } = {}) {
  const events: string[] = [];
  const pool = {
    async query(sql: string) {
      assert.match(sql, /FROM sessions s/);
      assert.match(sql, /m.role = 'owner'/);
      return { rows: options.identity === null ? [] : [options.identity ?? session] };
    },
    async connect() {
      return {
        async query(sql: string, args: unknown[] = []) {
          if (['BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY', 'COMMIT', 'ROLLBACK'].includes(sql)) {
            events.push(sql);
            return { rows: [] };
          }
          if (sql.includes('FROM accounts')) {
            events.push('account');
            assert.match(sql, /workspace_id = \$1::uuid AND id = \$2::uuid/);
            assert.deepEqual(args, [workspaceId, accountId]);
            return { rows: options.accounts ?? [account] };
          }
          if (sql.includes('FROM transactions')) {
            events.push('postings');
            assert.match(sql, /workspace_id = \$1::uuid AND \(account_id = \$2::uuid OR destination_id = \$2::uuid\)/);
            assert.match(sql, /occurred_at < \$3::timestamptz AND voided_at IS NULL/);
            assert.match(sql, /amount_paise::text/);
            assert.match(sql, /LIMIT \$4/);
            assert.deepEqual(args, [workspaceId, accountId, input.cutoffExclusive, 5001]);
            return { rows: options.postings ?? [row] };
          }
          assert.fail('Unexpected query in read-only route');
        },
        release() { events.push('release'); },
      };
    },
  } as unknown as Pool;
  const app = createApp({ pool, localTest: false, origin, enableReconciliation: options.enabled });
  return { app, events };
}

async function dispatch(app: ReturnType<typeof createApp>, payload: unknown = input,
  extra: Record<string, string | undefined> = {}, account = accountId) {
  const output: Buffer[] = [];
  const socket = new Duplex({
    read() {},
    write(chunk, _encoding, done) { output.push(Buffer.from(chunk)); done(); },
  }) as unknown as Socket;
  const request = new IncomingMessage(socket);
  const bytes = Buffer.from(JSON.stringify(payload));
  request.method = 'POST';
  request.url = '/api/v1/accounts/' + account + '/reconcile';
  request.httpVersion = '1.1';
  request.httpVersionMajor = request.httpVersionMinor = 1;
  request.headers = { origin, host, 'x-csrf-token': csrf, cookie: 'expenseer_session=' + 'b'.repeat(64),
    'content-type': 'application/json', 'content-length': String(bytes.length), ...extra };
  request.push(bytes);
  request.complete = true;
  request.push(null);
  const response = new ServerResponse(request);
  response.assignSocket(socket);
  await new Promise<void>((resolve, reject) => {
    response.once('finish', resolve);
    response.once('error', reject);
    app(request, response);
  });
  const wire = Buffer.concat(output).toString();
  return { status: response.statusCode, cache: response.getHeader('cache-control'),
    body: JSON.parse(wire.slice(wire.indexOf('\r\n\r\n') + 4)) };
}

const begin = 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY';

test('compares opening balance and both transfer directions in one scoped read-only snapshot', async () => {
  const { app, events } = fixture({ enabled: true, postings: [
    row, { ...row, id: id(11), kind: 'expense', amountPaise: '25' },
    { ...row, id: id(12), kind: 'transfer', destinationId: other, amountPaise: '200' },
    { ...row, id: id(13), kind: 'transfer', accountId: other, destinationId: accountId, amountPaise: '40' },
  ] });
  assert.deepEqual(await dispatch(app), { status: 200, cache: 'no-store', body: {
    ok: true, accountId, cutoffExclusive: '2026-06-30T18:30:00.000Z',
    statementPaise: '20', ledgerPaise: '15', variancePaise: '5',
  } });
  assert.deepEqual(events, [begin, 'account', 'postings', 'COMMIT', 'release']);
});

test('keeps the route off by default and enforces session, owner scope, CSRF and exact origin', async () => {
  for (const [options, headers, expected] of [
    [{}, {}, 404], [{ enabled: true, identity: null }, {}, 401],
    [{ enabled: true, identity: { ...session, isAdmin: true } }, {}, 403],
    [{ enabled: true }, { 'x-csrf-token': '' }, 403],
    [{ enabled: true }, { origin: 'https://other.example.test' }, 403],
  ] as const) {
    const { app, events } = fixture(options);
    assert.equal((await dispatch(app, input, headers)).status, expected);
    assert.deepEqual(events, []);
  }
});

test('rejects invalid identifiers, dates, signed decimal money and caller-supplied scope before opening a transaction', async () => {
  const { app, events } = fixture({ enabled: true });
  for (const body of [{ ...input, cutoffExclusive: '2026-02-30T00:00:00Z' },
    { ...input, statementBalance: '12.001' }, { ...input, statementBalance: 20 },
    { ...input, workspaceId: other }]) assert.equal((await dispatch(app, body)).status, 400);
  assert.equal((await dispatch(app, input, {}, 'invalid')).status, 400);
  assert.deepEqual(events, []);
});

test('returns missing account or fails closed on overflow and foreign snapshot rows', async () => {
  for (const [options, code, reads] of [
    [{ accounts: [] }, 'not_found', ['account']],
    [{ postings: Array(5001).fill(row) }, 'reconciliation_range_too_large', ['account', 'postings']],
    [{ postings: [{ ...row, workspaceId: other }] }, 'reconciliation_snapshot_unavailable', ['account', 'postings']],
    [{ accounts: [{ ...account, workspaceId: other }] }, 'reconciliation_snapshot_unavailable', ['account']],
  ] as const) {
    const { app, events } = fixture({ ...options, enabled: true });
    const result = await dispatch(app);
    assert.equal(result.body.error.code, code);
    assert.deepEqual(Object.keys(result.body), ['error']);
    assert.deepEqual(events, [begin, ...reads, 'ROLLBACK', 'release']);
  }
});
