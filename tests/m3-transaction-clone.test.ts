import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import type { Account, Category, Transaction, TransactionInput } from '../shared/contracts.ts';
import { createPostingAttempts } from '../web/posting-attempts.ts';
import { cloneTransactionDraft, hasCloneReferences } from '../web/transaction-clone.ts';

const id = (tail: string) => 'aaaaaaaa-0000-4000-8000-00000000000' + tail;
const original: Transaction = { id: id('1'), kind: 'expense', accountId: id('2'), accountName: 'Fictional cash',
  destinationId: null, destinationName: null, categoryId: id('3'), categoryName: 'Fictional food',
  amountPaise: '1205', occurredAt: '2026-06-15T01:00:00Z', notes: 'Fictional expense', voidedAt: null, version: 7 };

test('draft is a new value with only editable fields and current reference descriptors', () => {
  const source = { ...original, labels: [id('4')], key: id('5'), workspaceId: id('6') };
  const draft = cloneTransactionDraft(source);
  assert.deepEqual(draft, { kind: 'expense', accountId: id('2'), accountName: 'Fictional cash',
    categoryId: id('3'), categoryName: 'Fictional food', amountPaise: '1205', notes: 'Fictional expense' });
  assert.equal(cloneTransactionDraft({ ...original, kind: 'income' })?.kind, 'income');
  assert.equal(source.version, 7);
  assert.deepEqual(source.labels, [id('4')]);
});

test('voided, paired transfer, incomplete and invalid-amount records are ineligible', () => {
  for (const invalid of [{ voidedAt: original.occurredAt }, { kind: 'transfer', destinationId: id('4') }, { categoryId: null },
    { categoryName: null }, { destinationId: id('4') }, { amountPaise: '0' }, { amountPaise: '9000000000000001' }] as const) {
    assert.equal(cloneTransactionDraft({ ...original, ...invalid }), null);
  }
});

test('stale references or another owner’s matching names do not substitute for the original IDs', () => {
  const draft = cloneTransactionDraft(original);
  assert.ok(draft);
  const account: Account = { id: id('2'), name: original.accountName, kind: 'cash', currency: 'INR',
    openingPaise: '0', balancePaise: '0', archivedAt: null, version: 2, hasHistory: true };
  const category: Category = { id: id('3'), name: 'Fictional food', kind: 'expense', archivedAt: null, version: 1 };
  assert.equal(hasCloneReferences(draft, [account], [category]), true);
  assert.equal(hasCloneReferences(draft, [{ ...account, name: 'Renamed' }], [category]), false);
  assert.equal(hasCloneReferences(draft, [{ ...account, archivedAt: original.occurredAt }], [category]), false);
  assert.equal(hasCloneReferences(draft, [account], [{ ...category, archivedAt: original.occurredAt }]), false);
  assert.equal(hasCloneReferences(draft, [account], [{ ...category, kind: 'income' }]), false);
  assert.equal(hasCloneReferences(draft, [{ ...account, id: id('4') }], [{ ...category, id: id('5') }]), false);
});

test('opening or discarding constructs no request and explicit create uses a fresh key with exact retry', async () => {
  const keys: string[] = [];
  const bodies: unknown[] = [];
  const session = createPostingAttempts('fictional-session', async attempt => {
    assert.equal(attempt.path, '/transactions');
    assert.equal(attempt.method, 'POST');
    keys.push(attempt.key);
    bodies.push(attempt.body);
    if (keys.length === 1) throw new TypeError('Fictional lost response');
    return { ...attempt.body, id: id('7'), version: 1, amountPaise: '1205', destinationId: null, voidedAt: null };
  });
  assert.ok(cloneTransactionDraft(original));
  const draft = cloneTransactionDraft(original);
  assert.ok(draft);
  assert.deepEqual(keys, []);
  const body: TransactionInput = { kind: draft.kind, accountId: draft.accountId, categoryId: draft.categoryId,
    amount: '12.05', notes: draft.notes, occurredAt: '2028-02-29T09:00:00+05:30' };
  assert.equal((await session.start({ path: '/transactions', method: 'POST', body, description: 'Fictional explicit save' })).kind, 'unresolved');
  assert.notEqual(keys[0], original.id);
  assert.equal((await session.start({ path: '/transactions', method: 'POST', body, description: 'Fictional duplicate click' })).kind, 'ignored');
  assert.equal((await session.retry(keys[0])).kind, 'confirmed');
  assert.deepEqual(keys, [keys[0], keys[0]]);
  assert.deepEqual(bodies, [body, body]);
  session.dispose();
});

test('clone is a gated detail-to-new-form transition with normal save and a close-only cancel', () => {
  const read = (path: string) => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
  const form = read('web/forms.tsx');
  assert.match(form, /useRequest<Transaction & \{ syntheticCloneSource\?: true \}>\('\/transactions\/' \+ id, revision\)/);
  assert.match(form, /onClick=\{\(\) => onClone\(cloned\)\}/);
  assert.match(form, /hasCloneReferences\(clone, accounts.data.items, categories.data.items\)/);
  assert.match(form, /type="button" className="button secondary" onClick=\{onCancelClone\}>Cancel draft/);
  assert.match(form, /defaultValue=\{existingDate \?\? localDateTime\(\)\}/);
  assert.match(form, /path: item \? '\/transactions\/' \+ item.id : '\/transactions', method: item \? 'PATCH' : 'POST'/);
  const workspace = read('web/workspace.tsx');
  assert.match(workspace, /if \(!posting \|\| import\.meta\.env\.VITE_EXPENSEER_M3_TRANSACTION_CLONE !== '1'\) return;/);
  assert.match(workspace, /syntheticCodes === true/);
  assert.match(workspace, /onClone=\{cloneSession === posting && posting/);
  assert.match(workspace, /kind: 'add', title: 'Review cloned transaction draft', clone/);
  assert.match(workspace, /onCancelClone=\{close\}/);
});
