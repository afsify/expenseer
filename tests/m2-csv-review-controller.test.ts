import assert from 'node:assert/strict';
import test from 'node:test';
import { canConfirm, createImportReview, StaleImportReview } from '../web/m2/import-controller.ts';

const revision = 'a'.repeat(64);
const ready = { ok: true, revision, records: [2, 3, 4],
  possibleDuplicates: [{ records: [2, 4], existingMatchCount: 1 }] };
const clean = { ...ready, possibleDuplicates: [] };
const receipt = { posted: [{ record: 2, transactionId: 'first' }, { record: 3, transactionId: 'second' }], skippedRecords: [4] };
const cleanReceipt = { posted: [...receipt.posted, { record: 4, transactionId: 'third' }], skippedRecords: [] };
const csv = 'Type,Amount,When,Account\nexpense,12.05,2026-06-04T12:00:00+05:30,Fictional cash';
type Controller = ReturnType<typeof createImportReview>;
function enter(controller: Controller) {
  controller.setCsv(csv);
  controller.setColumn('kind', 'Type');
  controller.setColumn('amount', 'Amount');
  controller.setColumn('occurredAt', 'When');
  controller.setColumn('account', 'Account');
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

test('requires all and only flagged decisions, and submits the exact previewed input in record order', async () => {
  const requests: unknown[] = [];
  const controller = createImportReview({
    async preview() { return ready; },
    async confirm(body, key) { requests.push({ body, key }); return receipt; },
  }, () => 'key-1');
  enter(controller);
  await controller.confirm();
  assert.deepEqual(requests, []);
  await controller.preview();
  controller.decide(3, 'skip');
  controller.decide(4, 'skip');
  assert.equal(canConfirm(controller.getState()), false);
  await controller.confirm();
  assert.deepEqual(requests, []);
  controller.decide(2, 'keep');
  assert.equal(canConfirm(controller.getState()), true);
  await controller.confirm();
  assert.deepEqual(requests, [{ key: 'key-1', body: { csv, mapping: {
    kind: 'Type', amount: 'Amount', occurredAt: 'When', account: 'Account',
  }, revision, decisions: [{ record: 2, action: 'keep' }, { record: 4, action: 'skip' }] } }]);
  assert.deepEqual(controller.getState().completed, { posted: 2, skipped: 1 });
  assert.equal(controller.getState().input.csv, '');
});

test('changed CSV and mapping invalidate a review and late preview responses cannot revive it', async () => {
  const first = deferred<unknown>();
  let calls = 0;
  const controller = createImportReview({ async preview() { return ++calls === 1 ? first.promise : clean; },
    async confirm() { assert.fail('posting invoked'); } });
  enter(controller);
  const pending = controller.preview();
  controller.setCsv(csv + '\n');
  await controller.preview();
  first.resolve(ready);
  await pending;
  assert.deepEqual(controller.getState().review?.possibleDuplicates, []);
  controller.setColumn('account', 'Other');
  assert.equal(controller.getState().review, undefined);
  assert.equal(canConfirm(controller.getState()), false);
  await controller.confirm();
});

test('ambiguous failure freezes the request and retries its exact body and key with no concurrent submit', async () => {
  const pending = deferred<unknown>();
  const attempts: { key: string; body: unknown }[] = [];
  let keys = 0;
  const controller = createImportReview({
    async preview() { return ready; },
    async confirm(body, key) {
      attempts.push({ key, body });
      return attempts.length === 1 ? pending.promise : receipt;
    },
  }, () => 'key-' + ++keys);
  enter(controller);
  await controller.preview();
  controller.decide(2, 'keep');
  controller.decide(4, 'skip');
  const sending = controller.confirm();
  await controller.confirm();
  assert.equal(controller.startNew(true), false);
  assert.equal(attempts.length, 1);
  pending.resolve({ posted: [], skippedRecords: [] });
  await sending;
  assert.equal(controller.getState().phase, 'unresolved');
  assert.equal(controller.startNew(), false);
  controller.setCsv('changed');
  controller.decide(2, 'skip');
  await controller.preview();
  assert.equal(controller.getState().input.csv, csv);
  await controller.confirm();
  assert.deepEqual(attempts[0], attempts[1]);
  assert.equal(keys, 1);
  assert.equal(controller.getState().phase, 'complete');
});

test('acknowledged restart creates a fresh key even for intentionally identical input', async () => {
  const keys: string[] = [];
  let generated = 0;
  const controller = createImportReview({ async preview() { return clean; }, async confirm(_body, key) {
    keys.push(key);
    if (keys.length === 1) throw new TypeError('network failure');
    return cleanReceipt;
  } }, () => 'key-' + ++generated);
  enter(controller);
  await controller.preview();
  await controller.confirm();
  assert.equal(controller.startNew(true), true);
  assert.equal(controller.getState().review, undefined);
  enter(controller);
  await controller.preview();
  await controller.confirm();
  assert.deepEqual(keys, ['key-1', 'key-2']);
});

test('a definitive initial stale review invalidates the revision and allows a fresh preview', async () => {
  const keys: string[] = [];
  let generated = 0;
  const controller = createImportReview({ async preview() { return clean; }, async confirm(_body, key) {
    keys.push(key);
    if (keys.length === 1) throw new StaleImportReview('Review changed');
    return cleanReceipt;
  } }, () => 'key-' + ++generated);
  enter(controller);
  await controller.preview();
  await controller.confirm();
  assert.equal(controller.getState().phase, 'draft');
  assert.equal(controller.getState().review, undefined);
  assert.equal(controller.getState().input.csv, csv);
  await controller.preview();
  await controller.confirm();
  assert.deepEqual(keys, ['key-1', 'key-2']);
});

test('rejects invalid review evidence and oversized UTF-8 payloads before confirm', async () => {
  let previews = 0;
  const controller = createImportReview({ async preview() {
    previews++;
    return { ...ready, possibleDuplicates: [{ records: [2, 7], existingMatchCount: 1 }] };
  }, async confirm() { assert.fail('posting invoked'); } });
  enter(controller);
  await controller.preview();
  assert.equal(controller.getState().review, undefined);
  controller.setCsv('₹'.repeat(6000));
  await controller.preview();
  assert.match(controller.getState().error ?? '', /16 KiB/);
  assert.equal(previews, 1);
  await controller.confirm();
});
