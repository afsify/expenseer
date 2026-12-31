import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Pool } from 'pg';
import { HttpError } from '../server/error.ts';
import { expenseCategorySplitService } from '../server/m3/expense-category-split-service.ts';

const scope = {
  workspaceId: '10000000-0000-4000-8000-000000000001',
  userId: '10000000-0000-4000-8000-000000000002',
};
const id = '10000000-0000-4000-8000-000000000003';
const key = '10000000-0000-4000-8000-000000000004';
const access = { localTest: true, hosted: false, enabled: true };
const error = (status: number, code: string) => (value: unknown) =>
  value instanceof HttpError && value.status === status && value.code === code;
const fakePool = (query: (sql: string, params: string[]) => unknown) => ({ query }) as unknown as Pool;
const unexpectedQuery = () => assert.fail('No database query expected');

test('default, ordinary local, and hosted modes block all split operations before database access', async () => {
  for (const configuration of [
    { localTest: true, hosted: false }, { ...access, localTest: false }, { ...access, hosted: true },
  ]) {
    const service = expenseCategorySplitService(fakePool(unexpectedQuery), configuration);
    await assert.rejects(service.read(scope, id), error(404, 'not_found'));
    await assert.rejects(service.replace(scope, key, {}), error(404, 'not_found'));
    await assert.rejects(service.clear(scope, key, {}), error(404, 'not_found'));
  }
});

test('invalid identifiers, versions, and caller-supplied tenant fields fail before database access', async () => {
  const service = expenseCategorySplitService(fakePool(unexpectedQuery), access);
  await assert.rejects(service.read(scope, 'invalid'), error(400, 'invalid_input'));
  await assert.rejects(service.clear(scope, 'invalid', { transactionId: id, version: 1 }), error(400, 'invalid_input'));
  await assert.rejects(service.clear(scope, key, { transactionId: id, version: 0 }), error(400, 'invalid_input'));
  await assert.rejects(service.clear(scope, key, { transactionId: id, version: 1, workspaceId: scope.workspaceId }),
    error(400, 'invalid_input'));
});

test('read binds owner and expense in one statement and returns voided allocations read-only', async () => {
  const state = { version: 4, editable: false, allocations: [
    { categoryId: '10000000-0000-4000-8000-000000000005', amountPaise: '150' },
    { categoryId: '10000000-0000-4000-8000-000000000006', amountPaise: '250' },
  ] };
  const service = expenseCategorySplitService(fakePool((sql, params) => {
    assert.deepEqual(params, [scope.workspaceId, scope.userId, id]);
    assert.match(sql, /m\.role = 'owner'/);
    assert.match(sql, /a\.workspace_id = t\.workspace_id AND a\.transaction_id = t\.id/);
    return { rows: [state] };
  }), access);
  assert.deepEqual(await service.read(scope, id), state);
});

test('missing scope or expense returns the same denial and a non-owner cannot enter the clear command', async () => {
  const service = expenseCategorySplitService(fakePool((_sql, params) => {
    assert.deepEqual(params.slice(0, 2), [scope.workspaceId, scope.userId]);
    return { rows: [] };
  }), access);
  await assert.rejects(service.read(scope, id), error(404, 'not_found'));
  await assert.rejects(service.clear(scope, key, { transactionId: id, version: 1 }), error(404, 'not_found'));
});
