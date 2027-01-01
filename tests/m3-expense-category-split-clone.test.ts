import assert from 'node:assert/strict';
import test from 'node:test';
import { createPostingAttempts } from '../web/posting-attempts.ts';

test('fixture clone retries with one key and confirms the new identity rather than the source revision', async () => {
  const sourceId = '10000000-0000-4000-8000-000000000001';
  const cloneId = '10000000-0000-4000-8000-000000000002';
  const transaction = { kind: 'expense' as const, accountId: 'cash', categoryId: 'food', amount: '1.00',
    occurredAt: '2026-06-17T06:30:00Z', notes: 'Fictional clone' };
  const body = { version: 7, transaction };
  const keys: string[] = [];
  const session = createPostingAttempts('fixture-session', async attempt => {
    keys.push(attempt.key);
    assert.deepEqual(attempt.body, body);
    if (keys.length === 1) throw new TypeError('Fictional lost response');
    return { ...transaction, id: cloneId, version: 2, amountPaise: '100', voidedAt: null, destinationId: null };
  });
  try {
    const result = await session.start({ path: '/transactions/' + sourceId + '/fixture-clone',
      method: 'POST', body, description: 'Fictional clone' });
    assert.equal(result.kind, 'unresolved');
    assert.equal((await session.retry(keys[0])).kind, 'confirmed');
    assert.deepEqual(keys, [keys[0], keys[0]]);
  } finally {
    session.dispose();
  }
});
