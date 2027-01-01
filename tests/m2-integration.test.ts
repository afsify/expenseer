import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { IncomingMessage, ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { Duplex } from 'node:stream';
import test from 'node:test';
import type { Pool } from 'pg';
import { createApp } from '../server/app.ts';
import { resolveRoute } from '../web/routes.ts';

const id = (n: number) => 'aaaaaaaa-0000-4000-8000-' + String(n).padStart(12, '0');
const host = '127.0.0.1:4173';
const origin = 'http://' + host;
const session = { workspaceId: id(1), userId: id(2), plan: 'free', isAdmin: false, csrfToken: 'b'.repeat(64) };
const account = { id: id(3), name: 'Cash', currency: 'INR', kind: 'cash', openingPaise: '0',
  balancePaise: '0', archivedAt: null, version: 1, hasHistory: false };
const category = { id: id(4), name: 'Travel', kind: 'expense', archivedAt: null, version: 1 };
const csv = 'Type,Amount,Date,Account,Category\nexpense,12.05,2026-06-15T12:00:00+05:30,Cash,Travel';
const mapping = { kind: 'Type', amount: 'Amount', occurredAt: 'Date', account: 'Account', category: 'Category' };
const previewPath = '/imports/csv/preview';
const confirmPath = '/imports/csv/confirm';
const reportPath = '/reports/categories?' + new URLSearchParams({ from: '2026-06-01T00:00:00+05:30', to: '2026-07-01T00:00:00+05:30' });
const key = id(5);

async function dispatch(app: ReturnType<typeof createApp>, method: 'GET' | 'POST' | 'PATCH', path: string,
  payload?: unknown, extra: Record<string, string> = {}) {
  const chunks: Buffer[] = [];
  const socket = new Duplex({
    read() {},
    write(chunk, _encoding, done) { chunks.push(Buffer.from(chunk)); done(); },
  }) as unknown as Socket;
  const req = new IncomingMessage(socket);
  req.method = method;
  req.url = '/api/v1' + path;
  req.httpVersion = '1.1';
  req.httpVersionMajor = req.httpVersionMinor = 1;
  const body = payload === undefined ? undefined : Buffer.from(JSON.stringify(payload));
  req.headers = { host, origin, cookie: 'expenseer_session=' + 'a'.repeat(64), 'x-csrf-token': session.csrfToken,
    'idempotency-key': key, ...(body ? { 'content-type': 'application/json', 'content-length': String(body.length) } : {}), ...extra };
  if (body) req.push(body);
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
  return { status: res.statusCode, body: JSON.parse(wire.slice(wire.indexOf('\r\n\r\n') + 4)) };
}

function fixture(flags: { enableCsvImport?: boolean; enableCategoryReports?: boolean } = {}) {
  const events: string[] = [];
  let posted: Record<string, unknown> | undefined;
  const keys = new Map<string, { request_hash: unknown; response?: unknown }>();
  const pool = {
    async query(sql: string, args: unknown[]) {
      if (sql.includes('FROM sessions s')) {
        assert.match(sql, /m.role = 'owner' AND adm.user_id IS NULL/);
        return { rows: [session] };
      }
      assert.match(sql, /t.workspace_id = \$1::uuid/);
      assert.match(sql, /t.voided_at IS NULL AND t.kind IN \('income', 'expense'\)/);
      assert.deepEqual(args, [session.workspaceId, '2026-06-01T00:00:00+05:30', '2026-07-01T00:00:00+05:30', 5001]);
      events.push('report');
      return { rows: posted ? [posted] : [] };
    },
    async connect() {
      return {
        async query(sql: string, args: unknown[] = []) {
          if (['BEGIN', 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY', 'SET TRANSACTION ISOLATION LEVEL READ COMMITTED',
            'COMMIT', 'ROLLBACK'].includes(sql)) events.push(sql);
          else if (sql.includes('pg_advisory_xact_lock')) {
            assert.deepEqual(args, [session.workspaceId]);
            events.push('lock');
          } else if (sql.startsWith('INSERT INTO idempotency_keys')) {
            assert.deepEqual(args.slice(0, 2), [session.workspaceId, session.userId]);
            events.push(String(args[2]));
            if (keys.has(String(args[2]))) return { rowCount: 0 };
            keys.set(String(args[2]), { request_hash: args[4] });
          } else if (sql.includes('FROM idempotency_keys')) {
            events.push('replay');
            return { rows: [keys.get(String(args[2]))] };
          } else if (sql.startsWith('\nWITH bounded_accounts')) {
            events.push('snapshot');
            assert.deepEqual(args, [session.workspaceId, 1001, 1001, 5001]);
            return { rows: [{ workspaceId: session.workspaceId, accounts: [account], categories: [category], transactions: [] }] };
          } else if (sql.includes('FROM accounts WHERE')) {
            assert.deepEqual(args, [session.workspaceId, [account.id]]);
            return { rows: [{ currency: 'INR', archived_at: null }] };
          } else if (sql.includes('FROM categories WHERE')) {
            assert.deepEqual(args, [session.workspaceId, category.id]);
            return { rows: sql.startsWith('SELECT version') ? [{ version: 1 }] : [{ kind: 'expense', archived_at: null }] };
          } else if (sql.startsWith('INSERT INTO transactions')) {
            assert.equal(args[0], session.workspaceId);
            events.push('post');
            posted = { workspaceId: args[0], id: args[1], kind: args[2], categoryId: args[5], categoryName: category.name,
              amountPaise: args[6], occurredAt: args[7], voidedAt: null };
          } else if (sql.includes('FROM transactions t JOIN')) {
            return { rows: [{ id: posted?.id }] };
          } else if (sql.startsWith('UPDATE categories')) {
            events.push('archive');
            assert.deepEqual(args, [session.workspaceId, category.id, undefined, true]);
            return { rows: [{ ...category, archivedAt: '2026-06-16T00:00:00Z', version: 2 }] };
          } else if (sql === "SELECT pg_catalog.to_regclass('public.foreign_currency_accounts') IS NOT NULL AS present") {
            assert.deepEqual(args,[]);
            return { rows: [{present:false}] }; // Ordinary 001-012 fixture; no prospective 013.
          } else if (sql.startsWith('UPDATE idempotency_keys')) {
            const record = keys.get(String(args[2]));
            assert.ok(record);
            record.response = JSON.parse(String(args[4]));
          } else assert.fail('Unexpected query: ' + sql);
          return { rowCount: 1, rows: [] };
        },
        release() {},
      };
    },
  } as unknown as Pool;
  return { app: createApp({ pool, origin, localTest: false, ...flags }), events };
}

test('assembled routes are off by default, independently gated, and share CSRF', async () => {
  const off = fixture();
  assert.equal((await dispatch(off.app, 'POST', previewPath, { csv, mapping })).status, 404);
  assert.equal((await dispatch(off.app, 'POST', confirmPath, {})).status, 404);
  assert.equal((await dispatch(off.app, 'GET', reportPath)).status, 404);
  assert.deepEqual(off.events, []);
  const reports = fixture({ enableCategoryReports: true });
  assert.equal((await dispatch(reports.app, 'GET', reportPath)).status, 200);
  assert.equal((await dispatch(reports.app, 'POST', previewPath, { csv, mapping })).status, 404);
  const csvOnly = fixture({ enableCsvImport: true });
  assert.equal((await dispatch(csvOnly.app, 'GET', reportPath)).status, 404);
  const rejected = await dispatch(csvOnly.app, 'POST', previewPath, { csv, mapping }, { 'x-csrf-token': '' });
  assert.equal(rejected.status, 403);
  assert.equal(rejected.body.error.code, 'csrf_denied');
  assert.deepEqual(csvOnly.events, []);
});

test('assembled preview, confirm, report and M1 reference writer compose through the shared workspace lock', async () => {
  const { app, events } = fixture({ enableCsvImport: true, enableCategoryReports: true });
  const preview = await dispatch(app, 'POST', previewPath, { csv, mapping });
  assert.equal(preview.status, 200);
  assert.deepEqual(events, ['BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY', 'snapshot', 'COMMIT']);
  events.length = 0;
  const input = { csv, mapping, revision: preview.body.revision, decisions: [] };
  const confirm = await dispatch(app, 'POST', confirmPath, input);
  assert.equal(confirm.status, 201);
  assert.equal(confirm.body.posted.length, 1);
  assert.deepEqual(await dispatch(app, 'POST', confirmPath, input), confirm);
  const report = await dispatch(app, 'GET', reportPath);
  assert.equal(report.status, 200);
  assert.equal(report.body.expensesPaise, '1205');
  const archive = await dispatch(app, 'PATCH', '/categories/' + category.id, { version: 1, archived: true });
  assert.equal(archive.status, 200);
  const start = ['BEGIN', 'SET TRANSACTION ISOLATION LEVEL READ COMMITTED', 'lock'];
  assert.deepEqual(events, [...start, 'csv-import', 'snapshot', 'post', 'COMMIT',
    ...start, 'csv-import', 'replay', 'COMMIT', 'report', ...start, 'category.update', 'archive', 'COMMIT']);
});

test('the assembled web entry wires both opt-ins while keeping dashboard and hidden CSV review', () => {
  const read = (path: string) => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
  assert.match(read('server/start.ts'), /config.localTest && process.env.EXPENSEER_M2_CSV_IMPORT === '1'/);
  assert.match(read('server/start.ts'), /config.localTest && process.env.EXPENSEER_M2_CATEGORY_REPORTS === '1'/);
  assert.match(read('web/main.tsx'), /VITE_EXPENSEER_M2_CSV_IMPORT === '1'/);
  assert.match(read('web/main.tsx'), /VITE_EXPENSEER_M2_CATEGORY_REPORTS === '1'/);
  assert.match(read('web/workspace.tsx'), /csvSession && <div hidden=\{active !== importMenuItem.path\}>/);
  assert.match(read('web/workspace.tsx'), /reportSession && active === reportMenuItem.path/);
  assert.match(read('web/workspace.tsx'), /active === '\/app' && <Overview/);
  assert.equal(resolveRoute('/app/reports/categories').kind, 'workspace');
});
