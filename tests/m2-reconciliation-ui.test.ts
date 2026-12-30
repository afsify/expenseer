import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { formatPaise } from '../shared/money.ts';
import { comparisonRequest, createReconciliationController } from '../web/m2/reconciliation-controller.ts';

const account = 'aaaaaaaa-0000-4000-8000-000000000001';
const other = 'aaaaaaaa-0000-4000-8000-000000000002';
const cutoff = '2026-07-01T00:00';
const draft = { accountId: account, cutoffIst: cutoff, statementBalance: '-0.01' };
const receipt = { ok: true, accountId: account, cutoffExclusive: '2026-06-30T18:30:00.000Z',
  statementPaise: '-1', ledgerPaise: '9000000000000000', variancePaise: '-9000000000000001' };

function enter(controller: ReturnType<typeof createReconciliationController>) {
  controller.edit('accountId', account);
  controller.edit('cutoffIst', cutoff);
  controller.edit('statementBalance', '-0.01');
}

function deferred() {
  let resolve!: (value: unknown) => void;
  const promise = new Promise<unknown>(done => { resolve = done; });
  return { resolve, promise };
}

test('builds exact path and payload, using the selected IST cutoff and lossless decimal input', () => {
  assert.deepEqual(comparisonRequest(draft), {
    accountId: account, statementPaise: '-1', path: '/accounts/' + account + '/reconcile',
    body: { cutoffExclusive: '2026-07-01T00:00:00+05:30', statementBalance: '-0.01' },
  });
  assert.equal(comparisonRequest({ ...draft, cutoffIst: '2026-07-01T00:00:07', statementBalance: '90000000000000' })
    .statementPaise, '9000000000000000');
  for (const invalid of [{ accountId: 'bad' }, { cutoffIst: '2026-02-30T00:00' },
    { statementBalance: '1e5' }, { statementBalance: '1.001' }]) {
    assert.throws(() => comparisonRequest({ ...draft, ...invalid }));
  }
});

test('replaces loading with exact totals and clears previous totals on an invalid retry result', async () => {
  const wait = deferred();
  let times = 0;
  const controller = createReconciliationController(async () => ++times === 1 ? wait.promise : {
    ...receipt, variancePaise: '-9000000000000000',
  });
  enter(controller);
  const pending = controller.submit();
  await controller.submit();
  assert.equal(times, 1);
  assert.equal(controller.getState().loading, true);
  wait.resolve(receipt);
  await pending;
  assert.equal(formatPaise(controller.getState().comparison!.variancePaise), '−₹9,00,00,00,00,00,000.01');
  await controller.submit();
  assert.equal(controller.getState().comparison, undefined);
  assert.match(controller.getState().error ?? '', /invalid comparison/);
});

test('account changes and teardown abort requests and prevent late results from crossing scopes', async () => {
  const first = deferred();
  const second = deferred();
  const signals: AbortSignal[] = [];
  const controller = createReconciliationController(async (_path, _body, signal) => {
    return signals.push(signal) === 1 ? first.promise : second.promise;
  });
  enter(controller);
  const previous = controller.submit();
  controller.edit('accountId', other);
  assert.ok(signals[0].aborted);
  const current = controller.submit();
  first.resolve(receipt);
  await previous;
  assert.equal(controller.getState().draft.accountId, other);
  assert.equal(controller.getState().comparison, undefined);
  controller.cancel();
  assert.ok(signals[1].aborted);
  second.resolve({ ...receipt, accountId: other });
  await current;
  assert.equal(controller.getState().comparison, undefined);
});

test('wiring requires opt-in plus server capability and uses authenticated POST in the keyed workspace', () => {
  const read = (file: string) => readFileSync(new URL('../' + file, import.meta.url), 'utf8');
  assert.match(read('server/app.ts'), /enableReconciliation && workspaceId && !isAdmin && plan === 'free'/);
  assert.match(read('web/main.tsx'), /enableReconciliation = false/);
  assert.match(read('web/workspace.tsx'), /enableReconciliation && identity.features\?\.reconciliation === true/);
  assert.match(read('web/workspace.tsx'), /<ReconcileStatement key=\{JSON.stringify\(\[reconciliationSession.sessionKey, reconciliationSession.csrf\]\)\}/);
  assert.match(read('web/m2/ReconcileStatement.tsx'), /api\(path, \{ method: 'POST', body, csrf, signal, expectedStatus: 200 \}\)/);
  assert.match(read('web/m2/ReconcileStatement.tsx'), /useLayoutEffect\(\(\) => \(\) => controller.cancel\(\)/);
});
