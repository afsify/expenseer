import { z } from 'zod';
import { MAX_PAISE, validLedgerDate } from '../money.ts';

const id=z.uuid().transform(value=>value.toLowerCase());
const date=z.string().length(10).refine(value=>validLedgerDate(value+'T00:00:00Z'));
const signedMinor=z.string().regex(/^(0|-?[1-9][0-9]{0,15})(?![\s\S])/).pipe(z.string().refine(value=>BigInt(value)>=-MAX_PAISE&&BigInt(value)<=MAX_PAISE));
const scopeInput=z.strictObject({workspaceId:id,userId:id});
const sourceKind=z.enum(['ledger_account_balance','manual_investment_value','manual_debt_principal']);
const reference=z.strictObject({workspaceId:id,userId:id,economicItemId:id,sourceKind,sourceId:id,currency:z.literal('INR')});
const observation=reference.extend({observedOn:date.nullable(),reportedPaise:signedMinor.nullable()})
  .refine(row=>(row.observedOn===null)===(row.reportedPaise===null));
export const MAX_COVERED_POSITIONS=1000;
const input=z.strictObject({
  asOf:date,scopeKind:z.literal('declared_inr_positions_only'),
  coverageConfirmed:z.boolean(),nonOverlapConfirmed:z.boolean(),
  expectedPositions:z.array(reference).max(MAX_COVERED_POSITIONS),
  observations:z.array(observation).max(MAX_COVERED_POSITIONS),
});
type Scope=z.infer<typeof scopeInput>;
function requireScope(owner:Scope,row:Scope){
  if(owner.workspaceId!==row.workspaceId||owner.userId!==row.userId)throw new RangeError('Position does not match the supplied owner scope.');
}
function bounded(value:bigint){
  if(value<0n||value>MAX_PAISE)throw new RangeError('Covered position aggregate exceeds the supported range.');
  return value;
}
/** Conservative, read-only synthetic composition contract for future net-worth
 * work. The ledger currently classifies positive account balances as assets
 * and negative balances as liabilities; investments contribute manual dated
 * values, while debts contribute recorded principal ONLY, never lender payoff.
 * All amounts are canonical signed INR paise strings. No FX conversion, rates,
 * transaction, net-worth claim or runtime fixture combination.
 *
 * Caller supplies a finite inventory of positions and one canonical economic
 * identity per underlying asset/liability, confirms its declared scope and
 * non-overlap. This pure check rejects duplicate source/economic references,
 * but cannot discover undisclosed real-world overlap, omitted obligations,
 * foreign holdings or authenticate a caller. Results are only a covered INR
 * net position, even when all supplied observations are current.
 * Exact same calendar observation date required; earlier is stale, future invalid.
 */
export function summarizeCoveredInrPositions(rawScope:unknown,rawInput:unknown){
  const owner=scopeInput.parse(rawScope),item=input.parse(rawInput);
  const inventory=new Map<string,z.infer<typeof reference>>(),sources=new Set<string>();
  for(const row of item.expectedPositions){
    requireScope(owner,row);
    const sourceKey=row.sourceKind+':'+row.sourceId;
    if(inventory.has(row.economicItemId)||sources.has(sourceKey))throw new RangeError('Overlapping or duplicate position references are not allowed.');
    inventory.set(row.economicItemId,row);sources.add(sourceKey);
  }
  const observations=new Map<string,z.infer<typeof observation>>();
  for(const row of item.observations){
    requireScope(owner,row);
    const expected=inventory.get(row.economicItemId);
    if(!expected||expected.sourceKind!==row.sourceKind||expected.sourceId!==row.sourceId||observations.has(row.economicItemId))
      throw new RangeError('Observation does not match a unique declared position.');
    if(row.observedOn!==null&&row.observedOn>item.asOf)throw new RangeError('Future valuation cannot be used for this snapshot.');
    if(row.reportedPaise!==null&&row.sourceKind!=='ledger_account_balance'&&BigInt(row.reportedPaise)<0n)
      throw new RangeError('Manual asset value and remaining debt principal must be non-negative.');
    observations.set(row.economicItemId,row);
  }
  const rows=[...inventory.values()].sort((a,b)=>a.economicItemId<b.economicItemId?-1:a.economicItemId>b.economicItemId?1:0).map(row=>{
    const value=observations.get(row.economicItemId);
    const state=!value||value.reportedPaise===null?'missing' as const:value.observedOn!==item.asOf?'stale' as const:'current' as const;
    return {economicItemId:row.economicItemId,sourceKind:row.sourceKind,sourceId:row.sourceId,state,
      observedOn:value?.observedOn??null,lastReportedPaise:value?.reportedPaise??null,
      coveredValuePaise:state==='current'?value!.reportedPaise:null};
  });
  const missing=rows.filter(r=>r.state==='missing').length,stale=rows.filter(r=>r.state==='stale').length;
  const reasons:string[]=[];
  if(!item.coverageConfirmed)reasons.push('coverage_unconfirmed');
  if(!item.nonOverlapConfirmed)reasons.push('non_overlap_unconfirmed');
  if(missing)reasons.push('missing_values');
  if(stale)reasons.push('stale_values');
  const available=reasons.length===0;
  let assets=0n,liabilities=0n;
  if(available)for(const row of rows){
    if(row.coveredValuePaise===null)throw new RangeError('A declared position is unavailable.');
    const value=BigInt(row.coveredValuePaise);
    if(row.sourceKind==='manual_debt_principal')liabilities=bounded(liabilities+value);
    else if(value<0n)liabilities=bounded(liabilities-value);
    else assets=bounded(assets+value);
  }
  return {currency:'INR' as const,asOf:item.asOf,scopeKind:item.scopeKind,actualNetWorthAvailable:false as const,
    basis:'covered_positions_debt_principal_not_payoff' as const,coverageConfirmed:item.coverageConfirmed,nonOverlapConfirmed:item.nonOverlapConfirmed,
    coveredPositionAvailable:available,unavailabilityReasons:reasons,declaredCount:rows.length,
    currentCount:rows.length-missing-stale,missingCount:missing,staleCount:stale,
    principalOnlyDebtCount:rows.filter(r=>r.sourceKind==='manual_debt_principal').length,
    coveredAssetsPaise:available?assets.toString():null,coveredLiabilitiesPaise:available?liabilities.toString():null,
    coveredNetPositionPaise:available?(assets-liabilities).toString():null,positions:rows};
}
