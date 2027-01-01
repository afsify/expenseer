import assert from 'node:assert/strict';
import test from 'node:test';
import { createSplitAttempts, SplitRejected, replaceSplitRequest, clearSplitRequest } from '../web/m3/split-mutation-attempts.ts';

const id = 'aaaaaaaa-0000-4000-8000-000000000001';
const allocations = [{ categoryId: 'aaaaaaaa-0000-4000-8000-000000000002', amountPaise: '103' },
  { categoryId: 'aaaaaaaa-0000-4000-8000-000000000003', amountPaise: '100' }];

test('lost committed replace keeps exact immutable key, csrf and body until verified replay', async () => {
  const calls: unknown[] = [];
  const session = createSplitAttempts('synthetic-csrf', async (attempt, csrf) => {
    calls.push({ attempt: structuredClone(attempt), csrf });
    if (calls.length === 1) throw new Error('lost response');
    return { version: 3, changed: true, allocations };
  });
  const input = allocations.map(row => ({ ...row }));
  assert.equal((await session.start(replaceSplitRequest(id, 2, input))).kind, 'unresolved');
  input[0].amountPaise = '100';
  assert.ok(session.getSnapshot().unresolved);
  assert.equal((await session.start(clearSplitRequest(id, 2))).kind, 'ignored');
  assert.equal((await session.retry()).kind, 'confirmed');
  assert.deepEqual(calls[0], calls[1]);
  assert.equal(session.getSnapshot().unresolved, null);
});

test('a fresh deterministic rejection is not an unresolved request; an ambiguous retry rejection is', async () => {
  const rejected = createSplitAttempts('synthetic-csrf', async () => { throw new SplitRejected('stale'); });
  assert.deepEqual(await rejected.start(clearSplitRequest(id, 2)), { kind: 'rejected', message: 'stale' });
  assert.equal(rejected.getSnapshot().unresolved, null);
  let count = 0;
  const uncertain = createSplitAttempts('synthetic-csrf', async () => {
    if (++count === 1) throw new Error('lost');
    throw new SplitRejected('stale');
  });
  await uncertain.start(clearSplitRequest(id, 2));
  assert.equal((await uncertain.retry()).kind, 'unresolved');
  assert.ok(uncertain.getSnapshot().unresolved);
  uncertain.dispose();
  assert.deepEqual(uncertain.getSnapshot(), { busyId: null, unresolved: null });
  assert.equal((await uncertain.retry()).kind, 'ignored');
});

test('replace checks exact receipt, clear checks zero allocations, and legitimate no-op keeps version', async () => {
  const wrong = createSplitAttempts('synthetic-csrf', async () => ({ version: 3, changed: true, allocations: [] }));
  assert.equal((await wrong.start(replaceSplitRequest(id, 2, allocations))).kind, 'unresolved');
  const clear = createSplitAttempts('synthetic-csrf', async () => ({ version: 3, changed: true, allocations: [] }));
  assert.equal((await clear.start(clearSplitRequest(id, 2))).kind, 'confirmed');
  const noOp = createSplitAttempts('synthetic-csrf', async () => ({ version: 2, changed: false, allocations }));
  assert.equal((await noOp.start(replaceSplitRequest(id, 2, allocations))).kind, 'confirmed');
});
