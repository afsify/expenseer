import { z } from 'zod';
import type { Pool, PoolClient } from 'pg';
import { parseQuoteAmount, previewManualFx } from '../../shared/m4/manual-fx.ts';
import type { QuoteMinorDigits } from '../../shared/m4/manual-fx.ts';
import { inTransaction } from '../db.ts';
import { check, conflict, HttpError, missing } from '../error.ts';
import type { Scope } from '../model.ts';
import { identifier } from '../validation.ts';
import { requireFixtureDatabase, requireFixtureProcess, requireOwner } from './foreign-account-drafts.ts';

const scopeInput = z.strictObject({ workspaceId: identifier, userId: identifier });
const requestInput = z.strictObject({
  id: identifier.transform(value => value.toLowerCase()),
  sourceId: identifier.transform(value => value.toLowerCase()),
  targetId: identifier.transform(value => value.toLowerCase()),
  sourceAmount: z.string().max(22), confirmedTargetAmount: z.string().max(22),
  rateTargetMajorPerSourceMajor: z.string().max(22),
});
export const foreignTransferDraftBody = requestInput.omit({ id: true });
type Unit = { id: string; currencyCode: string; minorDigits: QuoteMinorDigits };
type TransferRow = {
  id: string; sourceId: string; targetId: string; sourceCurrency: string; targetCurrency: string;
  sourceDigits: QuoteMinorDigits; targetDigits: QuoteMinorDigits; debitMinor: string; creditMinor: string;
  rateTargetMajorPerSourceMajor: string; rounded: boolean;
};
type ProjectionRow = Unit & { openingMinor: string; projectedMinor: string };
const fields = `id, source_id AS "sourceId", target_id AS "targetId", source_currency AS "sourceCurrency",
  target_currency AS "targetCurrency", source_digits AS "sourceDigits", target_digits AS "targetDigits",
  debit_minor::text AS "debitMinor", credit_minor::text AS "creditMinor",
  rate_target_per_source AS "rateTargetMajorPerSourceMajor", rounded`;
const receipt = (row: TransferRow) => ({ ...row, draftOnly: true as const });

function requirePairFixture() {
  requireFixtureProcess();
  if (!['refs/heads/m4-foreign-transfer-qualification', 'refs/heads/m4-foreign-transfer-ui-qualification'].includes(process.env.GITHUB_REF ?? '')
      || process.env.EXPENSEER_CI_M4_FOREIGN_TRANSFERS !== '1') {
    throw new Error('Foreign transfer draft rehearsal is unavailable.');
  }
}

/** No production routes, actual postings, or real currency movement.
 * Caller must supply trusted owner scope. Stable draft ID is the request key.
 */
export function foreignTransferDrafts(pool: Pool) {
  requirePairFixture();
  async function scoped<T>(raw: Scope, readOnly: boolean, execute: (client: PoolClient, scope: Scope) => Promise<T>) {
    requirePairFixture();
    const scope = check(scopeInput, raw);
    return inTransaction(pool, async client => {
      if (!readOnly) await client.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
      await requireFixtureDatabase(client);
      await requireOwner(client, scope);
      return execute(client, scope);
    }, readOnly);
  }
  async function readProjection(client: PoolClient, scope: Scope) {
    // Sum only legs of exactly one account and denomination, never a currency-mixed total.
    const { rows } = await client.query<ProjectionRow>(`SELECT a.id, a.currency_code AS "currencyCode",
      a.minor_digits AS "minorDigits", a.opening_minor::text AS "openingMinor",
      (a.opening_minor + COALESCE(SUM(l.signed_minor),0))::text AS "projectedMinor"
      FROM expenseer_m4_fixture.foreign_account_drafts a
      LEFT JOIN expenseer_m4_fixture.foreign_transfer_draft_legs l ON l.workspace_id=a.workspace_id
        AND l.owner_user_id=a.owner_user_id AND l.account_id=a.id
        AND l.currency_code=a.currency_code AND l.minor_digits=a.minor_digits
      WHERE a.workspace_id=$1 AND a.owner_user_id=$2
      GROUP BY a.workspace_id, a.id ORDER BY a.currency_code, a.id LIMIT 101`, [scope.workspaceId, scope.userId]);
    if (rows.length > 100) throw new HttpError(422, 'draft_bound_exceeded', 'No partial projection was returned.');
    return rows.map(row => ({ ...row, draftOnly: true as const }));

  }
  return {
    record(raw: Scope, input: unknown) {
      const item = check(requestInput, input);
      return scoped(raw, false, async (client, scope) => {
        if (item.sourceId === item.targetId) throw new HttpError(400, 'invalid_input', 'Choose different fixture accounts.');
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended('expenseer:m4-draft-fixture:' || ($1::uuid)::text, 0))", [scope.workspaceId]);
        const { rows } = await client.query<Unit>(`SELECT id, currency_code AS "currencyCode", minor_digits AS "minorDigits"
          FROM expenseer_m4_fixture.foreign_account_drafts WHERE workspace_id=$1 AND owner_user_id=$2
          AND id = ANY($3::uuid[]) ORDER BY id FOR SHARE`, [scope.workspaceId, scope.userId, [item.sourceId, item.targetId]]);
        const source = rows.find(row => row.id === item.sourceId);
        const target = rows.find(row => row.id === item.targetId);
        if (!source || !target) missing('Foreign account draft');
        if (source.currencyCode === target.currencyCode) throw new HttpError(400, 'currency_mismatch', 'Choose distinct fixture currency units.');
        let debitMinor: string;
        let creditMinor: string;
        let rounded: boolean;
        try {
          const quote = previewManualFx({ sourceAmount: item.sourceAmount, sourceDigits: source.minorDigits,
            targetDigits: target.minorDigits, rateTargetMajorPerSourceMajor: item.rateTargetMajorPerSourceMajor });
          if (BigInt(quote.sourceMinor) <= 0n || BigInt(quote.targetMinor) <= 0n) throw new RangeError('Positive non-zero legs required.');
          if (parseQuoteAmount(item.confirmedTargetAmount, target.minorDigits).toString() !== quote.targetMinor) {
            throw new RangeError('Confirmed target does not match.');
          }
          debitMinor = (-BigInt(quote.sourceMinor)).toString();
          creditMinor = quote.targetMinor;
          rounded = quote.rounded;
        } catch {
          throw new HttpError(400, 'invalid_fx_quote', 'Enter a valid manual rate and exact confirmed positive source and target amounts.');
        }
        const expected: TransferRow = { id: item.id, sourceId: source.id, targetId: target.id,
          sourceCurrency: source.currencyCode, targetCurrency: target.currencyCode, sourceDigits: source.minorDigits,
          targetDigits: target.minorDigits, debitMinor, creditMinor, rateTargetMajorPerSourceMajor: item.rateTargetMajorPerSourceMajor, rounded };
        const values = [scope.workspaceId, scope.userId, item.id];
        const { rows: [existing] } = await client.query<TransferRow>(`SELECT ${fields}
          FROM expenseer_m4_fixture.foreign_transfer_drafts WHERE workspace_id=$1 AND owner_user_id=$2 AND id=$3`, values);
        if (existing) {
          if ((Object.keys(expected) as (keyof TransferRow)[]).some(key => expected[key] !== existing[key])) {
            conflict('idempotency_mismatch', 'This draft request already belongs to a different transfer preview.');
          }
          return receipt(existing);
        }
        const count = await client.query<{ count: number }>(`SELECT count(*)::int AS count FROM
          expenseer_m4_fixture.foreign_transfer_drafts WHERE workspace_id=$1 AND owner_user_id=$2`, values.slice(0, 2));
        if (count.rows[0].count >= 100) throw new HttpError(422, 'draft_bound_exceeded', 'The transfer draft limit was reached.');
        const { rows: [row] } = await client.query<TransferRow>(`INSERT INTO expenseer_m4_fixture.foreign_transfer_drafts
          (workspace_id,owner_user_id,id,source_id,target_id,source_currency,target_currency,source_digits,target_digits,
          debit_minor,credit_minor,rate_target_per_source,rounded)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING ${fields}`,
        [...values, source.id, target.id, source.currencyCode, target.currencyCode, source.minorDigits, target.minorDigits,
          debitMinor, creditMinor, item.rateTargetMajorPerSourceMajor, rounded]);
        return receipt(row);
      });
    },
    read(raw: Scope, rawId: unknown) {
      const id = check(identifier, rawId);
      return scoped(raw, true, async (client, scope) => {
        const { rows: [row] } = await client.query<TransferRow>(`SELECT ${fields}
          FROM expenseer_m4_fixture.foreign_transfer_drafts WHERE workspace_id=$1 AND owner_user_id=$2 AND id=$3`,
        [scope.workspaceId, scope.userId, id]);
        return receipt(row ?? missing('Foreign transfer draft'));
      });
    },
    project(raw: Scope) {
      return scoped(raw, true, readProjection);
    },
    overview(raw: Scope) {
      return scoped(raw, true, async (client, scope) => {
        const { rows } = await client.query<TransferRow>(`SELECT ${fields}
          FROM expenseer_m4_fixture.foreign_transfer_drafts WHERE workspace_id=$1 AND owner_user_id=$2 ORDER BY id LIMIT 101`,
        [scope.workspaceId, scope.userId]);
        if (rows.length > 100) throw new HttpError(422, 'draft_bound_exceeded', 'No partial transfer draft list was returned.');
        return { draftOnly: true as const, items: rows.map(receipt), projections: await readProjection(client, scope) };
      });
    },
  };
}
