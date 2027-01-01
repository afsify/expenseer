import assert from 'node:assert/strict';
import test from 'node:test';
import { postingSession } from '../web/api.ts';

test('fixture clone retries through the API with the same key and confirms a real 201 receipt', async t => {
  const sourceId = '10000000-0000-4000-8000-000000000001';
  const cloneId = '10000000-0000-4000-8000-000000000002';
  const transaction = { kind: 'expense' as const, accountId: 'cash', categoryId: 'food', amount: '1.00',
    occurredAt: '2026-06-17T06:30:00Z', notes: 'Fictional clone' };
  const body = { version: 7, transaction };
  const keys: string[] = [];
  const path = '/transactions/' + sourceId + '/fixture-clone';
  t.mock.method(globalThis, 'fetch', async (url: Parameters<typeof fetch>[0], options?: RequestInit) => {
    assert.equal(url, '/api/v1' + path);
    assert.ok(options);
    assert.equal(options.method, 'POST');
    keys.push(new Headers(options.headers).get('Idempotency-Key') ?? '');
    assert.deepEqual(JSON.parse(String(options.body)), body);
    if (keys.length === 1) throw new TypeError('Fictional lost response');
    return Response.json({ ...transaction, id: cloneId, version: 2, amountPaise: '100',
      voidedAt: null, destinationId: null }, { status: 201 });
  });
  const session = postingSession('fixture-session');
  try {
    const result = await session.start({ path,
      method: 'POST', body, description: 'Fictional clone' });
    assert.equal(result.kind, 'unresolved');
    assert.equal((await session.retry(keys[0])).kind, 'confirmed');
    assert.deepEqual(keys, [keys[0], keys[0]]);
    assert.ok(keys[0]);
  } finally {
    session.dispose();
  }
});

test('only the exact fixture clone POST expects 201 and only verified conflicts are deterministic', async t => {
  const source = '10000000-0000-4000-8000-000000000001';
  const path = '/transactions/' + source + '/fixture-clone';
  const transaction = { kind: 'expense' as const, accountId: 'cash', categoryId: 'food', amount: '1.00',
    occurredAt: '2026-06-17T06:30:00Z', notes: 'Fictional clone' };
  const receipt = { ...transaction, id: '10000000-0000-4000-8000-000000000002', version: 2,
    amountPaise: '100', voidedAt: null, destinationId: null };
  let status = 201;
  let code = '';
  t.mock.method(globalThis, 'fetch', async () => Response.json(
    status === 201 ? receipt : { error: { code, message: 'Fictional response' } }, { status }));
  async function start(target: string, method: 'POST' | 'PATCH' = 'POST') {
    const session = postingSession('fixture-session');
    try {
      return (await session.start({ path: target, method, body: { version: 7, transaction },
        description: 'Fictional clone' })).kind;
    } finally {
      session.dispose();
    }
  }
  assert.equal(await start(path + '/extra'), 'unresolved');
  assert.equal(await start(path, 'PATCH'), 'unresolved');
  status = 409;
  code = 'split_clone_posting_changed';
  assert.equal(await start(path), 'rejected');
  assert.equal(await start(path + '/extra'), 'unresolved');
  code = 'idempotency_mismatch';
  assert.equal(await start(path), 'unresolved');
});
