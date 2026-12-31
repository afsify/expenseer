import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { directions } from '../../shared/contracts.ts';
import type { CategoryRule } from '../../shared/category-rules.ts';
import { conflict, missing } from '../error.ts';
import { requireVersion } from '../model.ts';
import { identifier } from '../validation.ts';

const cap = 10;
const version = z.number().int().min(1).max(2147483647);
const text = (max: number) => z.string().trim().min(1).max(max).refine(value =>
  [...value].every(character => character.charCodeAt(0) >= 32 && (character.charCodeAt(0) < 127 || character.charCodeAt(0) > 159)));
export const categoryRuleInput = z.strictObject({ name: text(60), needle: text(120), kind: z.enum(directions), categoryId: identifier });
export const categoryRuleChange = z.discriminatedUnion('action', [
  categoryRuleInput.extend({ action: z.literal('edit'), version }),
  z.strictObject({ action: z.literal('remove'), version, confirm: z.literal(true) }),
]);
const fields = 'id, name, needle, kind, category_id AS "categoryId", version';
type Input = z.infer<typeof categoryRuleInput>;

export async function readCategoryRules(pool: Pool, workspaceId: string) {
  const { rows } = await pool.query<CategoryRule>(`SELECT ${fields} FROM category_rules
    WHERE workspace_id = $1 ORDER BY lower(name), id LIMIT $2`, [workspaceId, cap + 1]);
  if (rows.length > cap) conflict('rule_limit', 'There are too many rules to display completely.');
  return { items: rows };
}

async function validateCategory(client: PoolClient, workspaceId: string, input: Input) {
  const result = await client.query(`SELECT 1 FROM categories
    WHERE workspace_id = $1 AND id = $2 AND kind = $3 AND archived_at IS NULL`, [workspaceId, input.categoryId, input.kind]);
  if (result.rowCount !== 1) missing('Active category of the selected type');
}

export async function createCategoryRule(client: PoolClient, workspaceId: string, input: Input) {
  await validateCategory(client, workspaceId, input);
  const { rows: [total] } = await client.query<{ count: number }>(
    'SELECT count(*)::int AS count FROM category_rules WHERE workspace_id = $1', [workspaceId]);
  if (total.count >= cap) conflict('rule_limit', 'Remove a rule before adding another. The limit is 10.');
  const { rows: [result] } = await client.query<CategoryRule>(`INSERT INTO category_rules
    (workspace_id, id, name, needle, kind, category_id) VALUES ($1,$2,$3,$4,$5,$6) RETURNING ${fields}`,
  [workspaceId, randomUUID(), input.name, input.needle, input.kind, input.categoryId]);
  return result;
}

export async function changeCategoryRule(client: PoolClient, workspaceId: string, id: string, input: z.infer<typeof categoryRuleChange>) {
  const key = [workspaceId, id];
  const { rows: [current] } = await client.query<{ version: number }>(
    'SELECT version FROM category_rules WHERE workspace_id = $1 AND id = $2 FOR UPDATE', key);
  if (!current) missing('Category rule');
  requireVersion(current, input.version);
  if (input.action === 'remove') {
    await client.query('DELETE FROM category_rules WHERE workspace_id = $1 AND id = $2', key);
    return { id, removed: true };
  }
  if (current.version === 2147483647) conflict('rule_version_limit', 'Remove this rule and create a replacement.');
  await validateCategory(client, workspaceId, input);
  const { rows: [result] } = await client.query<CategoryRule>(`UPDATE category_rules
    SET name = $3, needle = $4, kind = $5, category_id = $6, version = version + 1
    WHERE workspace_id = $1 AND id = $2 RETURNING ${fields}`, [...key, input.name, input.needle, input.kind, input.categoryId]);
  return result;
}
