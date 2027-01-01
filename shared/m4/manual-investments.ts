import { z } from 'zod';
import { MAX_PAISE, parseRupees, validLedgerDate } from '../money.ts';

const id=z.uuid().transform(value=>value.toLowerCase());
const date=z.string().length(10).refine(value=>validLedgerDate(value+'T00:00:00Z'));
const amount=z.string().min(1).max(17).regex(/^(0|[1-9][0-9]{0,13})(\.[0-9]{1,2})?(?![\s\S])/);
const scopeInput=z.strictObject({workspaceId:id,userId:id});
const holding=z.strictObject({workspaceId:id,userId:id,id,acquiredDate:date,historicalCost:amount});
const valuation=z.strictObject({workspaceId:id,userId:id,id,holdingId:id,date,recordedValue:amount});
export const MAX_MANUAL_HOLDINGS=100;
export const MAX_MANUAL_VALUATIONS=1000;
const input=z.strictObject({asOf:date,holdings:z.array(holding).max(MAX_MANUAL_HOLDINGS),valuations:z.array(valuation).max(MAX_MANUAL_VALUATIONS)});
type Scope=z.infer<typeof scopeInput>;
type Latest={date:string;id:string;value:bigint};
function scopeMatches(scope:Scope,row:Scope) {
  if(scope.workspaceId!==row.workspaceId||scope.userId!==row.userId)throw new RangeError('Manual investment records do not match the owner scope.');
}
function bounded(value:bigint){
  if(value<0n||value>MAX_PAISE)throw new RangeError('Manual investment snapshot exceeds the supported amount range.');
  return value;
}
/** Manual INR holding snapshot only, as of a caller-supplied date: choose the
 * latest recorded value on or before that date for each supplied holding.
 * A missing valuation is unknown, never zero; no whole-snapshot valuation or
 * difference is asserted unless every supplied holding has one.
 * Historical cost is user-entered, not a tax or accounting basis. Difference
 * from cost is arithmetic only, not proceeds, realized gain, investment return
 * or advice. No trade, live rates, postings, balance or net-worth aggregation.
 * Caller is responsible for complete as-of input and trusted authentication;
 * this pure function validates reference scope, not access rights. */
export function summarizeManualInvestments(rawScope:unknown,rawInput:unknown){
  const scope=scopeInput.parse(rawScope),item=input.parse(rawInput);
  const holdings=new Map<string,z.infer<typeof holding>>();
  let totalCost=0n;
  for(const row of item.holdings){
    scopeMatches(scope,row);
    if(row.acquiredDate>item.asOf||holdings.has(row.id))throw new RangeError('Invalid or duplicate holding in this as-of snapshot.');
    totalCost=bounded(totalCost+bounded(parseRupees(row.historicalCost)));
    holdings.set(row.id,row);
  }
  const seenIds=new Set<string>(),seenDates=new Set<string>(),latest=new Map<string,Latest>();
  for(const row of item.valuations){
    scopeMatches(scope,row);
    const owned=holdings.get(row.holdingId),dateKey=row.holdingId+':'+row.date;
    if(!owned||row.date<owned.acquiredDate||row.date>item.asOf||seenIds.has(row.id)||seenDates.has(dateKey))
      throw new RangeError('Invalid or duplicate holding valuation in this as-of snapshot.');
    seenIds.add(row.id);seenDates.add(dateKey);
    const value=bounded(parseRupees(row.recordedValue));
    const prior=latest.get(row.holdingId);
    if(!prior||row.date>prior.date)latest.set(row.holdingId,{id:row.id,date:row.date,value});
  }
  let knownValue=0n;
  const rows=[...holdings.values()].sort((a,b)=>a.id<b.id?-1:a.id>b.id?1:0).map(row=>{
    const cost=bounded(parseRupees(row.historicalCost)),mark=latest.get(row.id);
    if(mark)knownValue=bounded(knownValue+mark.value);
    return {holdingId:row.id,acquiredDate:row.acquiredDate,historicalCostPaise:cost.toString(),
      latestValuationId:mark?.id??null,latestValuationDate:mark?.date??null,latestRecordedValuePaise:mark?.value.toString()??null,
      differenceFromHistoricalCostPaise:mark?(mark.value-cost).toString():null};
  });
  const missing=rows.length-latest.size,complete=missing===0;
  return {currency:'INR' as const,asOf:item.asOf,holdings:rows,holdingCount:rows.length,valuedHoldingCount:latest.size,
    missingValuationCount:missing,completeForSuppliedHoldings:complete,totalHistoricalCostPaise:totalCost.toString(),
    totalRecordedValuePaise:complete?knownValue.toString():null,
    differenceFromHistoricalCostPaise:complete?(knownValue-totalCost).toString():null};
}
