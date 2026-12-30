import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { directions } from '../../shared/contracts.ts';
import { parseRupees } from '../../shared/money.ts';
import type { TemplateDraft, TransactionTemplate } from '../../shared/transaction-templates.ts';
import { conflict, missing } from '../error.ts';
import { requireVersion } from '../model.ts';
import { identifier } from '../validation.ts';

const cap = 100;
const version = z.number().int().min(1).max(2147483647);
export const templateInput = z.strictObject({
  title: z.string().trim().min(1).max(80).refine(value => [...value].every(character => {
    const code = character.charCodeAt(0);
    return code >= 32 && (code < 127 || code > 159);
  }), 'Enter a title without control characters.'),
  kind: z.enum(directions), accountId: identifier, categoryId: identifier,
  amount: z.string().max(17).refine(value => {
    try { return parseRupees(value) > 0n; } catch { return false; }
  }, 'Enter a positive INR amount with up to two decimal places.'),
  notes: z.string().trim().max(500).refine(value => !value.includes('\0')).default(''),
});
export const templateArchive = z.strictObject({ version, confirm: z.literal(true) });

type Input = z.infer<typeof templateInput>;
type References = { accountName: string; categoryName: string; currentAccountVersion: number; currentCategoryVersion: number;
  accountActive: boolean; categoryActive: boolean };
type Row = TransactionTemplate & References;

const selectTemplates = `SELECT t.id, t.title, t.kind, t.account_id AS "accountId", t.account_version AS "accountVersion",
  t.category_id AS "categoryId", t.category_version AS "categoryVersion", t.amount_paise::text AS "amountPaise", t.notes,
  t.archived_at IS NOT NULL AS archived, t.version, a.name AS "accountName", c.name AS "categoryName",
  a.version AS "currentAccountVersion", c.version AS "currentCategoryVersion",
  a.archived_at IS NULL AND a.currency = 'INR' AS "accountActive", c.archived_at IS NULL AS "categoryActive"
  FROM transaction_templates t JOIN accounts a ON a.workspace_id = t.workspace_id AND a.id = t.account_id
  JOIN categories c ON c.workspace_id = t.workspace_id AND c.id = t.category_id AND c.kind = t.kind
  WHERE t.workspace_id = $1`;

export async function readTemplates(pool: Pool, workspaceId: string) {
  const { rows } = await pool.query<Row>(selectTemplates +
    ' ORDER BY t.archived_at NULLS FIRST, lower(t.title), t.id LIMIT $2', [workspaceId, cap + 1]);
  if (rows.length > cap) conflict('template_limit', 'This workspace has too many templates to display completely.');
  return { items: rows.map(row => ({
    id: row.id, title: row.title, kind: row.kind, accountName: row.accountName, categoryName: row.categoryName,
    amountPaise: row.amountPaise, notes: row.notes, version: row.version, archived: row.archived,
  })) };
}

export async function readTemplateDraft(pool: Pool, workspaceId: string, id: string): Promise<TemplateDraft> {
  const { rows: [row] } = await pool.query<Row>(selectTemplates + ' AND t.id = $2', [workspaceId, id]);
  if (!row) missing('Transaction template');
  if (row.archived) conflict('template_archived', 'Archived templates are read-only.');
  if (!row.accountActive || !row.categoryActive || row.accountVersion !== row.currentAccountVersion
      || row.categoryVersion !== row.currentCategoryVersion) {
    conflict('template_references_changed', 'The original account or category changed. Create a new template with current references.');
  }
  return { id: row.id, kind: row.kind, amountPaise: row.amountPaise, notes: row.notes, accountId: row.accountId,
    accountVersion: row.accountVersion, categoryId: row.categoryId, categoryVersion: row.categoryVersion };
}

export async function createTemplate(client: PoolClient, workspaceId: string, input: Input) {
  // The command's workspace lock also covers account and category updates.
  const { rows: [refs] } = await client.query<{ accountVersion: number; categoryVersion: number }>(`SELECT
    a.version AS "accountVersion", c.version AS "categoryVersion" FROM accounts a
    JOIN categories c ON c.workspace_id = a.workspace_id AND c.id = $3 AND c.kind = $4 AND c.archived_at IS NULL
    WHERE a.workspace_id = $1 AND a.id = $2 AND a.currency = 'INR' AND a.archived_at IS NULL`,
  [workspaceId, input.accountId, input.categoryId, input.kind]);
  if (!refs) missing('Active account or matching category');
  const { rows: [total] } = await client.query<{ count: number }>(
    'SELECT count(*)::int AS count FROM transaction_templates WHERE workspace_id = $1', [workspaceId]);
  if (total.count >= cap) conflict('template_limit', 'This workspace has reached its 100-template limit, including archived templates.');
  const { rows: [result] } = await client.query<{ id: string; version: number }>(`INSERT INTO transaction_templates
    (workspace_id, id, title, kind, account_id, account_version, category_id, category_version, amount_paise, notes)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id, version`,
  [workspaceId, randomUUID(), input.title, input.kind, input.accountId, refs.accountVersion, input.categoryId,
    refs.categoryVersion, parseRupees(input.amount).toString(), input.notes]);
  return result;
}

export async function archiveTemplate(client: PoolClient, workspaceId: string, id: string, version: number) {
  const { rows: [current] } = await client.query<{ archived: boolean; version: number }>(`SELECT
    archived_at IS NOT NULL AS archived, version FROM transaction_templates WHERE workspace_id = $1 AND id = $2 FOR UPDATE`,
  [workspaceId, id]);
  if (!current) missing('Transaction template');
  if (current.archived) conflict('template_archived', 'Archived templates are read-only.');
  requireVersion(current, version);
  if (current.version === 2147483647) conflict('template_version_limit', 'This template cannot accept another revision.');
  const { rows: [result] } = await client.query<{ id: string; archived: boolean; version: number }>(`UPDATE transaction_templates
    SET archived_at = now(), version = version + 1 WHERE workspace_id = $1 AND id = $2 AND version = $3 AND archived_at IS NULL
    RETURNING id, true AS archived, version`, [workspaceId, id, version]);
  if (!result) conflict('stale_version', 'This template changed. Refresh before trying again.');
  return result;
}
