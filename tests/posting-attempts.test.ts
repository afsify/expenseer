import assert from 'node:assert/strict';
import test from 'node:test';
import { createPostingAttempts, PostingRejected } from '../web/posting-attempts.ts';
import type { PostingRequest } from '../web/posting-attempts.ts';

function deferred<T>() {
  let resolve: ((value: T | PromiseLike<T>) => void) | undefined;
  let reject: ((reason?: unknown) => void) | undefined;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  if (!resolve || !reject) throw new Error('Deferred promise was not initialized.');
  return { promise, resolve, reject };
}

const request = {
  path: '/transactions', method: 'POST', description: 'Fictional groceries',
  body: { kind: 'expense', accountId: 'cash', categoryId: 'groceries', amount: '12.50', occurredAt: '2026-06-04T11:00:00+05:30', notes: '' },
} satisfies PostingRequest;
const receipt = {
  id: '8806b544-57ac-4fc3-8995-ccdbf90edf84', amountPaise: '1250', version: 1, voidedAt: null,
  kind: 'expense', accountId: 'cash', categoryId: 'groceries', destinationId: null,
  occurredAt: '2026-06-04T05:30:00.000Z', notes: '',
};

test('a replacement dialog can retry the exact request after a lost response', async () => {
  const sent: unknown[] = [];
  const session = createPostingAttempts('session-a', async ({ path, method, body, key }) => {
    sent.push({ path, method, body, key });
    if (sent.length === 1) throw new TypeError('Response lost');
    return receipt;
  });
  let dialogKey: string | undefined;
  const closeDialog = session.subscribe(() => { dialogKey = session.getSnapshot().unresolved[0]?.key; });
  const original = structuredClone(request);
  assert.equal((await session.start(original)).kind, 'unresolved');
  closeDialog();
  original.body.amount = '99.00';

  const reopened = session.getSnapshot().unresolved[0];
  assert.equal(reopened.key, dialogKey);
  assert.equal((await session.start(request)).kind, 'ignored');
  assert.equal((await session.retry(reopened.key)).kind, 'confirmed');
  assert.deepEqual(sent, [sent[0], sent[0]]);
  assert.deepEqual(session.getSnapshot().unresolved, []);
  assert.equal((await session.retry(reopened.key)).kind, 'ignored');
});

test('an explicitly separate transaction receives a fresh key even with identical values', async () => {
  const keys: string[] = [];
  const session = createPostingAttempts('session-a', async ({ key }) => {
    keys.push(key);
    if (keys.length === 1) return { accepted: true };
    return receipt;
  });
  assert.equal((await session.start(request)).kind, 'unresolved');
  assert.equal((await session.start(request, true)).kind, 'confirmed');
  assert.equal((await session.start(request)).kind, 'ignored');
  assert.equal(session.getSnapshot().unresolved[0].key, keys[0]);
  assert.equal((await session.retry(keys[0])).kind, 'confirmed');
  assert.equal((await session.start(request)).kind, 'confirmed');
  assert.notEqual(keys[0], keys[1]);
  assert.equal(keys[0], keys[2]);
  assert.notEqual(keys[1], keys[3]);
});

test('a known refusal before any ambiguity clears the way for correction', async () => {
  const session = createPostingAttempts('session-a', async ({ body }) => {
    if ('amount' in body && body.amount === '0') throw new PostingRejected('Choose a positive amount.');
    return receipt;
  });
  const invalid = { ...request, body: { ...request.body, amount: '0' } };
  assert.deepEqual(await session.start(invalid), { kind: 'rejected', message: 'Choose a positive amount.' });
  assert.deepEqual(session.getSnapshot().unresolved, []);
  assert.equal((await session.start(request)).kind, 'confirmed');
});

test('a declined retry leaves the earlier unknown result unresolved', async () => {
  let sent = 0;
  const session = createPostingAttempts('session-a', async () => {
    if (++sent === 1) throw new TypeError('Connection closed');
    throw new PostingRejected('Try again later.');
  });
  await session.start(request);
  const [{ key }] = session.getSnapshot().unresolved;
  assert.equal((await session.retry(key)).kind, 'unresolved');
  assert.equal(session.getSnapshot().unresolved[0].key, key);
});

test('one in-flight request blocks concurrent retries and separate starts', async () => {
  const reply = deferred<unknown>();
  let sent = 0;
  const session = createPostingAttempts('session-a', async () => ++sent === 1 ? null : reply.promise);
  await session.start(request);
  const [{ key }] = session.getSnapshot().unresolved;
  const pending = session.retry(key);
  assert.equal(session.getSnapshot().busy, true);
  assert.equal((await session.retry(key)).kind, 'ignored');
  assert.equal((await session.start(request, true)).kind, 'ignored');
  assert.equal(sent, 2);
  reply.resolve(receipt);
  assert.equal((await pending).kind, 'confirmed');
  assert.equal(session.getSnapshot().busy, false);
});

test('disposing authentication drops attempts and ignores late results after reauthentication', async () => {
  const late = deferred<unknown>();
  const sends: { key: string; csrf: string; signal: AbortSignal }[] = [];
  const old = createPostingAttempts('old-csrf', async ({ key }, csrf, signal) => {
    sends.push({ key, csrf, signal });
    return sends.length === 1 ? null : late.promise;
  });
  await old.start(request);
  const [{ key }] = old.getSnapshot().unresolved;
  const pending = old.retry(key);
  old.dispose();
  assert.equal(sends[1].signal.aborted, true);
  assert.deepEqual(old.getSnapshot().unresolved, []);
  assert.equal((await old.retry(key)).kind, 'ignored');
  late.resolve(receipt);
  assert.equal((await pending).kind, 'ignored');

  // Membership resolves from the user session. Each new authenticated context has its own CSRF token.
  for (const context of ['another-user', 'another-workspace', 'same-user-new-session']) {
    const current = createPostingAttempts(context, async ({ key }, csrf, signal) => {
      sends.push({ key, csrf, signal });
      return receipt;
    });
    assert.deepEqual(current.getSnapshot().unresolved, []);
    assert.equal((await current.retry(key)).kind, 'ignored');
    assert.equal((await current.start(request)).kind, 'confirmed');
    assert.equal(sends.at(-1)?.csrf, context);
    assert.notEqual(sends.at(-1)?.key, key);
  }
});

test('edit and void retries retain the target and original version', async () => {
  const target = '/transactions/' + receipt.id;
  const edit: PostingRequest = { path: target, method: 'PATCH', description: 'Edit', body: { version: 1, transaction: request.body } };
  const voiding: PostingRequest = { path: target + '/void', method: 'POST', description: 'Void', body: { version: 2, confirm: true } };
  const sent: unknown[] = [];
  const session = createPostingAttempts('session-a', async ({ path, method, body, key }) => {
    sent.push({ path, method, body, key });
    if (sent.length % 2 === 1) return { ...receipt, id: 'unmatched' };
    return path === target ? { ...receipt, version: 2 } : { ...receipt, version: 3, voidedAt: '2026-06-04T06:00:00.000Z' };
  });
  for (const command of [edit, voiding]) {
    assert.equal((await session.start(command)).kind, 'unresolved');
    assert.equal((await session.retry(session.getSnapshot().unresolved[0].key)).kind, 'confirmed');
    assert.deepEqual(sent.at(-2), sent.at(-1));
  }
});
