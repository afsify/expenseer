import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import type { Pool, PoolClient } from 'pg';
import type { Account, Category } from '../shared/contracts.ts';
import { hasTemplateReferences } from '../shared/transaction-templates.ts';
import { archiveTemplate, createTemplate, readTemplateDraft, readTemplates, templateArchive, templateInput } from '../server/m3/transaction-templates.ts';

const uuid = (suffix: string) => 'aaaaaaaa-0000-4000-8000-00000000000' + suffix;
const workspace = uuid('1');
const id = uuid('2');
const input = { title: 'Fictional groceries', kind: 'expense' as const, accountId: uuid('3'),
  categoryId: uuid('4'), amount: '12.05', notes: 'Fictional note' };
const draft = { id, kind: input.kind, amountPaise: '1205', notes: input.notes, accountId: input.accountId,
  categoryId: input.categoryId, accountVersion: 2, categoryVersion: 3 };
const row = { ...draft, title: input.title, accountName: 'Fictional cash', categoryName: 'Groceries',
  version: 1, archived: false, accountActive: true, categoryActive: true, currentAccountVersion: 2, currentCategoryVersion: 3 };

test('validates exact INR and excludes transfer, dates, injected scope and versions', () => {
  assert.deepEqual(templateInput.parse(input), input);
  assert.equal(templateInput.parse({ ...input, notes: undefined }).notes, '');
  for (const invalid of [{ title: ' ' }, { kind: 'transfer' }, { amount: '0' }, { amount: '1.001' },
    { destinationId: uuid('5') }, { occurredAt: '2026-06-01' }, { workspaceId: workspace },
    { accountVersion: 2 }, { notes: 'x'.repeat(501) }]) {
    assert.equal(templateInput.safeParse({ ...input, ...invalid }).success, false);
  }
  assert.equal(templateArchive.safeParse({ version: 1, confirm: false }).success, false);
});

test('draft lookup checks owner scope and rejects archived or changed references without substitutes', async () => {
  const pool = (value?: Partial<typeof row>) => ({ async query(sql: string, args: unknown[]) {
    assert.match(sql, /a.workspace_id = t.workspace_id/);
    assert.match(sql, /c.workspace_id = t.workspace_id AND c.id = t.category_id AND c.kind = t.kind/);
    assert.match(sql, /WHERE t.workspace_id = \$1 AND t.id = \$2/);
    assert.deepEqual(args, [workspace, id]);
    return { rows: value ? [{ ...row, ...value }] : [] };
  } }) as unknown as Pool;
  assert.deepEqual(await readTemplateDraft(pool({}), workspace, id), draft);
  await assert.rejects(readTemplateDraft(pool(), workspace, id), { code: 'not_found' });
  await assert.rejects(readTemplateDraft(pool({ archived: true }), workspace, id), { code: 'template_archived' });
  for (const change of [{ accountActive: false }, { categoryActive: false }, { currentAccountVersion: 3 }, { currentCategoryVersion: 4 }]) {
    await assert.rejects(readTemplateDraft(pool(change), workspace, id), { code: 'template_references_changed' });
  }
});

test('the existing form can reject a newly stale template instead of selecting another reference', () => {
  const account: Account = { id: draft.accountId, name: 'Fictional cash', kind: 'cash', currency: 'INR',
    openingPaise: '0', balancePaise: '0', archivedAt: null, version: 2, hasHistory: false };
  const category: Category = { id: draft.categoryId, name: 'Groceries', kind: 'expense', archivedAt: null, version: 3 };
  assert.equal(hasTemplateReferences(draft, [account], [category]), true);
  assert.equal(hasTemplateReferences(draft, [{ ...account, id: uuid('6') }], [category]), false);
  assert.equal(hasTemplateReferences(draft, [{ ...account, version: 3 }], [category]), false);
  assert.equal(hasTemplateReferences(draft, [account], [{ ...category, archivedAt: '2026-01-01' }]), false);
  assert.equal(hasTemplateReferences(draft, [account], [{ ...category, kind: 'income' }]), false);
});

test('list is bounded and creation only writes scoped templates with active reference versions and exact paise', async () => {
  const pool = (count: number) => ({ async query(sql: string, args: unknown[]) {
    assert.match(sql, /WHERE t.workspace_id = \$1[\s\S]+LIMIT \$2/);
    assert.deepEqual(args, [workspace, 101]);
    return { rows: Array.from({ length: count }, () => row) };
  } }) as unknown as Pool;
  assert.deepEqual((await readTemplates(pool(1), workspace)).items.map(item => item.id), [id]);
  await assert.rejects(readTemplates(pool(101), workspace), { code: 'template_limit' });
  const client = (count: number, active: boolean) => ({ async query(sql: string, args: unknown[]) {
    if (sql.includes('FROM accounts a')) {
      assert.match(sql, /c.workspace_id = a.workspace_id[\s\S]+c.archived_at IS NULL[\s\S]+a.archived_at IS NULL/);
      assert.deepEqual(args, [workspace, input.accountId, input.categoryId, input.kind]);
      return { rows: active ? [{ accountVersion: 2, categoryVersion: 3 }] : [] };
    }
    assert.ok(active);
    if (sql.startsWith('SELECT count')) {
      assert.deepEqual(args, [workspace]);
      return { rows: [{ count }] };
    }
    assert.equal(count, 99);
    assert.match(sql, /^INSERT INTO transaction_templates\b/);
    assert.match(String(args[1]), /^[a-f0-9-]{36}$/);
    assert.deepEqual(args, [workspace, args[1], input.title, 'expense', input.accountId, 2, input.categoryId, 3, '1205', input.notes]);
    return { rows: [{ id, version: 1 }] };
  } }) as unknown as PoolClient;
  assert.deepEqual(await createTemplate(client(99, true), workspace, input), { id, version: 1 });
  await assert.rejects(createTemplate(client(100, true), workspace, input), { code: 'template_limit' });
  await assert.rejects(createTemplate(client(0, false), workspace, input), { code: 'not_found' });
});

test('archive is scoped and rejects stale or archived templates before any update', async () => {
  const client = (current?: { archived: boolean; version: number }) => ({ async query(sql: string, args: unknown[]) {
    if (sql.endsWith('FOR UPDATE')) {
      assert.match(sql, /WHERE workspace_id = \$1 AND id = \$2/);
      assert.deepEqual(args, [workspace, id]);
      return { rows: current ? [current] : [] };
    }
    assert.deepEqual(current, { archived: false, version: 1 });
    assert.match(sql, /^UPDATE transaction_templates[\s\S]+WHERE workspace_id = \$1 AND id = \$2 AND version = \$3/);
    assert.deepEqual(args, [workspace, id, 1]);
    return { rows: [{ id, archived: true, version: 2 }] };
  } }) as unknown as PoolClient;
  assert.deepEqual(await archiveTemplate(client({ archived: false, version: 1 }), workspace, id, 1), { id, archived: true, version: 2 });
  await assert.rejects(archiveTemplate(client(), workspace, id, 1), { code: 'not_found' });
  await assert.rejects(archiveTemplate(client({ archived: true, version: 1 }), workspace, id, 1), { code: 'template_archived' });
  await assert.rejects(archiveTemplate(client({ archived: false, version: 2 }), workspace, id, 1), { code: 'stale_version' });
});

test('template use opens a draft under the local owner gate and does not post or enter exports', () => {
  const read = (path: string) => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
  const app = read('server/app.ts');
  assert.match(app, /!hosted && localTest && enableTransactionTemplates && workspaceId && !isAdmin && plan === 'free'/);
  const routes = app.split('if (!hosted && localTest && enableTransactionTemplates) {')[1]?.split('api.use(privateApi)')[0];
  assert.ok(routes);
  assert.match(routes, /readTemplateDraft\(pool, scope\(res\).workspaceId, id\(req\)\)/);
  assert.match(routes, /command\(req, res, 'template.create'/);
  assert.match(routes, /command\(req, res, 'template.archive'/);
  assert.doesNotMatch(routes, /createTransaction|readPersonalCsv/);
  assert.doesNotMatch(read('server/m3/transaction-templates.ts'), /\b(?:transactions|ledger_entries|createTransaction)\b/);
  assert.doesNotMatch(read('server/m2/personal-export.ts'), /transaction_templates|readTemplates/);
  assert.match(read('web/workspace.tsx'), /<PostingForm draft=\{selection.draft\}/);
  const form = read('web/forms.tsx');
  assert.match(form, /hasTemplateReferences\(draft, accounts.data.items, categories.data.items\)/);
  assert.match(form, /defaultValue=\{existingDate \?\? localDateTime\(\)\}/);
  assert.match(read('web/m3/TransactionTemplates.tsx'), /onUse\(draft\)/);
  assert.doesNotMatch(read('web/m3/TransactionTemplates.tsx'), /api<[^>]*>\(['"]\/transactions/);
});
