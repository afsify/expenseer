import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { accountKinds } from '../../shared/contracts.ts';
import { formatQuoteAmount, parseQuoteAmount } from '../../shared/m4/manual-fx.ts';
import type { QuoteMinorDigits } from '../../shared/m4/manual-fx.ts';
import { inTransaction } from '../db.ts';
import { check, conflict, HttpError, missing } from '../error.ts';
import type { Scope } from '../model.ts';
import { identifier } from '../validation.ts';

const draftInput = z.strictObject({
  id: identifier.transform(value => value.toLowerCase()),
  name: z.string().trim().min(1).max(80).refine(value =>
    [...value].every(char => { const code = char.codePointAt(0)!; return code >= 32 && code !== 127; })),
  kind: z.enum(accountKinds),
  currencyCode: z.string().length(3).regex(/^Q[A-Z]{2}$/),
  openingAmount: z.string().max(22),
});
export const foreignAccountDraftBody = draftInput.omit({ id: true });
const scopeInput = z.strictObject({ workspaceId: identifier, userId: identifier });
type DraftRow = { id: string; name: string; kind: typeof accountKinds[number]; currencyCode: string;
  minorDigits: QuoteMinorDigits; openingMinor: string };
const fields = 'id, name, kind, currency_code AS "currencyCode", minor_digits AS "minorDigits", opening_minor::text AS "openingMinor"';

export function requireFixtureProcess() {
  if (process.env.CI !== 'true' || process.env.GITHUB_ACTIONS !== 'true'
      || !['refs/heads/m4-foreign-account-draft-qualification', 'refs/heads/m4-foreign-transfer-qualification', 'refs/heads/m4-foreign-account-ui-qualification', 'refs/heads/m4-foreign-transfer-ui-qualification'].includes(process.env.GITHUB_REF ?? '')
      || process.env.GITHUB_REF_TYPE !== 'branch' || process.env.EXPENSEER_CI_M4_FOREIGN_DRAFTS !== '1'
      || process.platform !== 'linux' || process.getuid?.() === 0) {
    throw new Error('Foreign account draft rehearsal is unavailable.');
  }
}

export async function requireFixtureDatabase(client: PoolClient) {
  const identity = await client.query(`SELECT 1 WHERE current_database() = 'expenseer_test'
    AND current_user = 'expenseer_test' AND session_user = current_user
    AND inet_server_addr() = inet '127.0.0.1' AND inet_server_port() = 55432
    AND NOT has_database_privilege(current_user, 'expenseer_dev', 'CONNECT')
    AND NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user)`);
  if (identity.rowCount !== 1) throw new Error('Foreign account draft rehearsal is unavailable.');
}

export async function requireOwner(client: PoolClient, scope: Scope) {
  const owner = await client.query(`SELECT 1 FROM public.memberships WHERE workspace_id = $1
    AND user_id = $2 AND role = 'owner'`, [scope.workspaceId, scope.userId]);
  if (owner.rowCount !== 1) missing('Foreign account draft');
}

function output(row: DraftRow) {
  return { ...row, openingAmount: formatQuoteAmount(BigInt(row.openingMinor), row.minorDigits), draftOnly: true as const };
}

/** Rehearsal storage only. No normal or hosted startup activation.
 * Scope must be derived by a trusted auth boundary, not request input.
 * No ledger posting, balance total, report, conversion, or real currency catalogue.
 */
export function foreignAccountDrafts(pool: Pool) {
  requireFixtureProcess();
  async function scoped<T>(rawScope: Scope, readOnly: boolean, execute: (client: PoolClient, scope: Scope) => Promise<T>) {
    requireFixtureProcess();
    const scope = check(scopeInput, rawScope);
    return inTransaction(pool, async client => {
      if (!readOnly) await client.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
      await requireFixtureDatabase(client);
      await requireOwner(client, scope);
      return execute(client, scope);
    }, readOnly);
  }
  return {
    create(rawScope: Scope, input: unknown) {
      const draft = check(draftInput, input);
      return scoped(rawScope, false, async (client, scope) => {
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended('expenseer:m4-draft-fixture:' || ($1::uuid)::text, 0))", [scope.workspaceId]);
        const { rows: [definition] } = await client.query<{ minorDigits: QuoteMinorDigits }>(
          'SELECT minor_digits AS "minorDigits" FROM expenseer_m4_fixture.currency_units WHERE code = $1 FOR SHARE',
          [draft.currencyCode]);
        if (!definition) throw new HttpError(400, 'unsupported_fixture_currency', 'Choose a fictional fixture currency.');
        let openingMinor: string;
        try { openingMinor = parseQuoteAmount(draft.openingAmount, definition.minorDigits).toString(); }
        catch { throw new HttpError(400, 'invalid_input', 'Opening draft amount does not match the fixture currency precision.'); }
        const { rows: [existing] } = await client.query<DraftRow>(`SELECT ${fields}
          FROM expenseer_m4_fixture.foreign_account_drafts WHERE workspace_id=$1 AND owner_user_id=$2 AND id=$3`,
        [scope.workspaceId, scope.userId, draft.id]);
        if (existing) {
          if (existing.name !== draft.name || existing.kind !== draft.kind || existing.currencyCode !== draft.currencyCode
              || existing.minorDigits !== definition.minorDigits || existing.openingMinor !== openingMinor) {
            conflict('idempotency_mismatch', 'This draft request already belongs to a different account draft.');
          }
          return output(existing);
        }
        const count = await client.query<{ count: number }>(`SELECT count(*)::int AS count FROM
          expenseer_m4_fixture.foreign_account_drafts WHERE workspace_id = $1 AND owner_user_id = $2`, [scope.workspaceId, scope.userId]);
        if (count.rows[0].count >= 100) throw new HttpError(422, 'draft_bound_exceeded', 'The fixture draft limit was reached.');
        const { rows: [row] } = await client.query<DraftRow>(`INSERT INTO expenseer_m4_fixture.foreign_account_drafts
          (workspace_id, owner_user_id, id, name, kind, currency_code, minor_digits, opening_minor)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING ${fields}`,
        [scope.workspaceId, scope.userId, draft.id, draft.name, draft.kind, draft.currencyCode, definition.minorDigits, openingMinor]);
        return output(row);
      });
    },
    read(rawScope: Scope, rawId: unknown) {
      const id = check(identifier, rawId);
      return scoped(rawScope, true, async (client, scope) => {
        const { rows: [row] } = await client.query<DraftRow>(`SELECT ${fields} FROM expenseer_m4_fixture.foreign_account_drafts
          WHERE workspace_id = $1 AND owner_user_id = $2 AND id = $3`, [scope.workspaceId, scope.userId, id]);
        return output(row ?? missing('Foreign account draft'));
      });
    },
    catalogue(rawScope: Scope) {
      return scoped(rawScope, true, async client => {
        const { rows } = await client.query<{ code: string; minorDigits: QuoteMinorDigits }>(
          'SELECT code, minor_digits AS "minorDigits" FROM expenseer_m4_fixture.currency_units ORDER BY code LIMIT 101');
        if (rows.length > 100) throw new HttpError(422, 'draft_bound_exceeded', 'No partial fixture catalogue was returned.');
        return rows;
      });
    },
    list(rawScope: Scope) {
      return scoped(rawScope, true, async (client, scope) => {
        const { rows } = await client.query<DraftRow>(`SELECT ${fields} FROM expenseer_m4_fixture.foreign_account_drafts
          WHERE workspace_id = $1 AND owner_user_id = $2 ORDER BY currency_code, id LIMIT 101`, [scope.workspaceId, scope.userId]);
        if (rows.length > 100) throw new HttpError(422, 'draft_bound_exceeded', 'No partial draft list was returned.');
        return rows.map(output);
      });
    },
  };
}
