import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { accountKinds } from '../../shared/contracts.ts';
import { formatQuoteAmount, parseQuoteAmount, previewManualFx } from '../../shared/m4/manual-fx.ts';
import type { QuoteMinorDigits } from '../../shared/m4/manual-fx.ts';
import { inTransaction } from '../db.ts';
import { check, conflict, HttpError, missing } from '../error.ts';
import type { Scope } from '../model.ts';
import { identifier } from '../validation.ts';
import { foreignCurrencyTableExists } from './currency-export-guard.ts';
import { requireCompleteCurrencySnapshot } from './personal-currency-export.ts';
import { personalCurrencyV3Contract, requireTransferOwner, requireCompleteCurrencyV3Snapshot } from './foreign-currency-transfers.ts';

const currencyCodes = ['AED', 'EUR', 'GBP', 'JPY', 'KWD', 'USD'] as const;
type CurrencyCode = typeof currencyCodes[number];
const precision: Readonly<Record<CurrencyCode, QuoteMinorDigits>> = Object.freeze({
  AED: 2, EUR: 2, GBP: 2, JPY: 0, KWD: 3, USD: 2,
});
const scopeInput = z.strictObject({ workspaceId: identifier, userId: identifier });
const accountInput = z.strictObject({
  id: identifier.transform(value => value.toLowerCase()),
  name: z.string().trim().min(1).max(80).refine(value =>
    [...value].every(character => { const code = character.codePointAt(0)!; return code >= 32 && code !== 127; })),
  kind: z.enum(accountKinds),
  currencyCode: z.enum(currencyCodes),
  openingAmount: z.string().max(22),
});
export const foreignCurrencyAccountBody = accountInput.omit({ id: true });
const quoteInput = z.strictObject({
  sourceId: identifier.transform(value => value.toLowerCase()), targetId: identifier.transform(value => value.toLowerCase()),
  sourceAmount: z.string().max(22), rateTargetMajorPerSourceMajor: z.string().max(22),
});
type AccountRow = { id: string; name: string; kind: typeof accountKinds[number]; currencyCode: CurrencyCode;
  minorDigits: QuoteMinorDigits; openingMinor: string; version: number; archivedAt: Date | null };
const fields = 'id, name, kind, currency_code AS "currencyCode", minor_digits AS "minorDigits", opening_minor::text AS "openingMinor", version, archived_at AS "archivedAt"';
const contract = 'personal-currency-v2';

function output(row: AccountRow) {
  if (precision[row.currencyCode] !== row.minorDigits) throw new Error('Foreign currency denomination does not match the reviewed catalogue.');
  return { ...row, openingAmount: formatQuoteAmount(BigInt(row.openingMinor), row.minorDigits) };
}

/**
 * Prospective release-path storage, available only to the gated HTTP rehearsal.
 * This option is deliberately default-off; the prospective personal-currency-v2
 * export has only a gated rehearsal route and no production permit provisioner exists.
 * Callers must supply authenticated server-derived owner scope.
 */
export function foreignCurrencyAccounts(pool: Pool, release: Readonly<{ enabled?: boolean; exportContract?: string }> = {}) {
  const v3Admission = release.enabled === true && release.exportContract === personalCurrencyV3Contract;
  const configured = release.enabled === true && (release.exportContract === contract || v3Admission);

  async function scoped<T>(raw: Scope, readOnly: boolean, execute: (client: PoolClient, scope: Scope) => Promise<T>) {
    if (!configured) throw new HttpError(404, 'not_found', 'Foreign currency accounts are unavailable.');
    const scope = check(scopeInput, raw);
    return inTransaction(pool, async client => {
      if (!readOnly) await client.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
      if (!await foreignCurrencyTableExists(client)) missing('Foreign currency account');
      // No user-controlled release authorization; verified Free workspace owner, not operational admin.
      const { rows } = await client.query(`SELECT 1 FROM public.memberships m
        JOIN public.users u ON u.id=m.user_id AND u.verified_at IS NOT NULL
        JOIN public.subscriptions s ON s.workspace_id=m.workspace_id AND s.plan_code='free' AND s.status='active'
        JOIN public.foreign_currency_release_permits p ON p.workspace_id=m.workspace_id AND p.owner_user_id=m.user_id
        WHERE m.workspace_id=$1 AND m.user_id=$2 AND m.role='owner' AND p.export_contract=$3
        AND NOT EXISTS (SELECT 1 FROM public.operational_admins a WHERE a.user_id=m.user_id)`
        + (readOnly ? '' : ' FOR SHARE OF m,u,s,p'), [scope.workspaceId, scope.userId, contract]);
      if (rows.length !== 1) missing('Foreign currency account');
      if(v3Admission) await requireTransferOwner(client,scope,readOnly);
      return execute(client, scope);
    }, readOnly);
  }

  async function read(client: PoolClient, scope: Scope, id: string): Promise<AccountRow> {
    const { rows: [row] } = await client.query<AccountRow>(`SELECT ${fields}
      FROM public.foreign_currency_accounts WHERE workspace_id=$1 AND owner_user_id=$2 AND id=$3`,
    [scope.workspaceId, scope.userId, id]);
    return row ?? missing('Foreign currency account');
  }
  return {
    async available(raw: Scope): Promise<boolean> {
      try { return await scoped(raw, true, async () => true); }
      catch (error) { if (error instanceof HttpError && error.status === 404) return false; throw error; }
    },
    create(raw: Scope, input: unknown) {
      return scoped(raw, false, async (client, scope) => {
        const item = check(accountInput, input);
        // Same lock as ordinary authenticated ledger/CSV mutation commands, then
        // the existing currency creation lock. No route admission based on an
        // export generated outside the transaction.
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended('expenseer:workspace-mutation:v1:' || ($1::uuid)::text, 0))", [scope.workspaceId]);
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended('expenseer:foreign-currency-account:v1:' || ($1::uuid)::text, 0))", [scope.workspaceId]);
        const { rows: [unit] } = await client.query<{ minorDigits: QuoteMinorDigits }>(
          'SELECT minor_digits AS "minorDigits" FROM public.foreign_currency_units WHERE code=$1 FOR SHARE', [item.currencyCode]);
        if (!unit || unit.minorDigits !== precision[item.currencyCode]) throw new HttpError(422, 'currency_unavailable', 'Currency denomination is unavailable.');
        let openingMinor: string;
        try { openingMinor = parseQuoteAmount(item.openingAmount, unit.minorDigits).toString(); }
        catch { throw new HttpError(400, 'invalid_input', 'Enter an exact opening amount in the selected currency.'); }
        const ids = [scope.workspaceId, scope.userId, item.id];
        const { rows: [prior] } = await client.query<AccountRow>(`SELECT ${fields}
          FROM public.foreign_currency_accounts WHERE workspace_id=$1 AND owner_user_id=$2 AND id=$3`, ids);
        if (prior) {
          // Create-only model: no edits, archive, postings or delete are exposed yet.
          if (prior.version !== 1 || prior.archivedAt !== null || prior.name !== item.name || prior.kind !== item.kind
              || prior.currencyCode !== item.currencyCode || prior.minorDigits !== unit.minorDigits || prior.openingMinor !== openingMinor) {
            conflict('idempotency_mismatch', 'This account request already belongs to another record.');
          }
          return output(prior);
        }
        const count = await client.query<{ count: number }>(`SELECT count(*)::int AS count FROM
          public.foreign_currency_accounts WHERE workspace_id=$1 AND owner_user_id=$2`, ids.slice(0, 2));
        if (count.rows[0].count >= 1000) throw new HttpError(422, 'account_bound_exceeded', 'The account model limit was reached.');
        const { rows: [row] } = await client.query<AccountRow>(`INSERT INTO public.foreign_currency_accounts
          (workspace_id,owner_user_id,id,name,kind,currency_code,minor_digits,opening_minor)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING ${fields}`,
        [...ids, item.name, item.kind, item.currencyCode, unit.minorDigits, openingMinor]);
        // Validate full scoped snapshot including this candidate, before commit.
        // Any unavailable export aborts the insert, not merely the HTTP response.
        if(v3Admission) await requireCompleteCurrencyV3Snapshot(client,scope);
        else await requireCompleteCurrencySnapshot(client, scope);
        return output(row);
      });
    },
    read(raw: Scope, id: unknown) {
      return scoped(raw, true, async (client, scope) => output(await read(client, scope, check(identifier, id))));
    },
    list(raw: Scope) {
      return scoped(raw, true, async (client, scope) => {
        const { rows } = await client.query<AccountRow>(`SELECT ${fields} FROM public.foreign_currency_accounts
          WHERE workspace_id=$1 AND owner_user_id=$2 ORDER BY currency_code,id LIMIT 1001`, [scope.workspaceId, scope.userId]);
        if (rows.length > 1000) throw new HttpError(422, 'account_bound_exceeded', 'No partial account list was returned.');
        return rows.map(output);
      });
    },
    // Preview only for two explicitly denominated, active foreign accounts; no source/target posting.
    preview(raw: Scope, input: unknown) {
      return scoped(raw, true, async (client, scope) => {
        const quote = check(quoteInput, input);
        const source = output(await read(client, scope, quote.sourceId));
        const target = output(await read(client, scope, quote.targetId));
        if (source.id === target.id || source.currencyCode === target.currencyCode || source.archivedAt || target.archivedAt) {
          throw new HttpError(400, 'invalid_fx_quote', 'Choose two active accounts with different currency codes.');
        }
        try {
          const calculated = previewManualFx({ sourceAmount: quote.sourceAmount, sourceDigits: source.minorDigits,
            targetDigits: target.minorDigits, rateTargetMajorPerSourceMajor: quote.rateTargetMajorPerSourceMajor });
          if (BigInt(calculated.sourceMinor) <= 0n || BigInt(calculated.targetMinor) <= 0n) throw new RangeError();
          return { ...calculated, sourceId: source.id, targetId: target.id, sourceCurrency: source.currencyCode,
            targetCurrency: target.currencyCode, previewOnly: true as const };
        } catch {
          throw new HttpError(400, 'invalid_fx_quote', 'Enter positive exact amounts and a valid manual exchange rate.');
        }
      });
    },
  };
}
