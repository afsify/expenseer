import assert from 'node:assert/strict';
import test from 'node:test';
import { MAX_COVERED_POSITIONS, summarizeCoveredInrPositions } from '../shared/m4/manual-net-worth.ts';
import { MAX_PAISE } from '../shared/money.ts';

const owner={workspaceId:'10000000-0000-4000-8000-000000000001',userId:'10000000-0000-4000-8000-000000000002'};
const other={workspaceId:'10000000-0000-4000-8000-000000000003',userId:'10000000-0000-4000-8000-000000000004'};
const eid=(n:number)=>'20000000-0000-4000-8000-'+String(n).padStart(12,'0');
const sid=(n:number)=>'30000000-0000-4000-8000-'+String(n).padStart(12,'0');
const ref=(n:number,sourceKind:string)=>({...owner,economicItemId:eid(n),sourceKind,sourceId:sid(n),currency:'INR'});
const cash=ref(1,'ledger_account_balance'),card=ref(2,'ledger_account_balance'),investment=ref(3,'manual_investment_value'),debt=ref(4,'manual_debt_principal');
const asOf='2026-03-01';
const obs=(r:ReturnType<typeof ref>,reportedPaise:string|null,observedOn:string|null=asOf)=>({...r,reportedPaise,observedOn});
const input={asOf,scopeKind:'declared_inr_positions_only',coverageConfirmed:true,nonOverlapConfirmed:true,
  expectedPositions:[debt,investment,card,cash],observations:[obs(card,'-2501'),obs(cash,'10003'),obs(debt,'1500'),obs(investment,'5002')]};
const sum=(change:Record<string,unknown>={})=>summarizeCoveredInrPositions(owner,{...input,...change});

test('covered INR position uses exact signed ledger balances, manual asset values and debt principal only',()=>{
  const result=sum();
  assert.equal(result.actualNetWorthAvailable,false);assert.equal(result.basis,'covered_positions_debt_principal_not_payoff');
  assert.equal(result.coveredPositionAvailable,true);assert.equal(result.declaredCount,4);assert.equal(result.currentCount,4);
  assert.equal(result.principalOnlyDebtCount,1);assert.equal(result.coveredAssetsPaise,'15005');assert.equal(result.coveredLiabilitiesPaise,'4001');
  assert.equal(result.coveredNetPositionPaise,'11004');assert.deepEqual(result.unavailabilityReasons,[]);
  assert.deepEqual(result.positions.map(r=>r.economicItemId),[cash,card,investment,debt].map(r=>r.economicItemId));
  assert.deepEqual(result,sum({expectedPositions:[cash,card,investment,debt],observations:[...input.observations].reverse()}));
  assert.equal('netWorthPaise' in result,false);
});

test('coverage and non-overlap must both be explicitly confirmed, otherwise no aggregate',()=>{
  for(const [flags,reasons] of [[{coverageConfirmed:false},['coverage_unconfirmed']],
    [{nonOverlapConfirmed:false},['non_overlap_unconfirmed']],
    [{coverageConfirmed:false,nonOverlapConfirmed:false},['coverage_unconfirmed','non_overlap_unconfirmed']]] as const){
    const r=sum(flags);assert.equal(r.coveredPositionAvailable,false);assert.deepEqual(r.unavailabilityReasons,reasons);
    assert.equal(r.coveredAssetsPaise,null);assert.equal(r.coveredLiabilitiesPaise,null);assert.equal(r.coveredNetPositionPaise,null);
  }
  assert.throws(()=>summarizeCoveredInrPositions(owner,{...input,coverageConfirmed:undefined}));
  assert.throws(()=>sum({scopeKind:'complete_actual_net_worth'}));
});

test('omitted or explicit unknown positions and stale value are not treated as zero; equal-date zero is known',()=>{
  const partial=sum({observations:[obs(cash,'10003'),obs(card,null,null),obs(investment,'5002','2026-02-28')]});
  assert.equal(partial.missingCount,2);assert.equal(partial.staleCount,1);assert.equal(partial.currentCount,1);
  assert.deepEqual(partial.unavailabilityReasons,['missing_values','stale_values']);assert.equal(partial.coveredNetPositionPaise,null);
  assert.deepEqual(partial.positions.map(r=>[r.state,r.coveredValuePaise,r.lastReportedPaise]),[
    ['current','10003','10003'],['missing',null,null],['stale',null,'5002'],['missing',null,null]]);
  const zero=sum({observations:[obs(cash,'0'),obs(card,'0'),obs(investment,'0'),obs(debt,'0')]});
  assert.equal(zero.coveredPositionAvailable,true);assert.equal(zero.coveredNetPositionPaise,'0');
  const empty=sum({expectedPositions:[],observations:[]});assert.equal(empty.coveredNetPositionPaise,'0');assert.equal(empty.actualNetWorthAvailable,false);
});

test('duplicate economic identity across sources, duplicate source identity, wrong scope and undeclared observations fail closed',()=>{
  assert.throws(()=>sum({expectedPositions:[cash,{...investment,economicItemId:cash.economicItemId}],observations:[]}));
  assert.throws(()=>sum({expectedPositions:[cash,{...cash,economicItemId:eid(5)}],observations:[]}));
  assert.throws(()=>sum({expectedPositions:[cash,cash],observations:[]}));
  assert.throws(()=>sum({observations:[obs(cash,'1'),obs(cash,'2')]}));
  assert.throws(()=>sum({expectedPositions:[cash],observations:[obs(card,'1')]}));
  assert.throws(()=>sum({observations:[obs({...cash,sourceId:card.sourceId},'1')]}));
  assert.throws(()=>sum({observations:[obs({...cash,sourceKind:debt.sourceKind},'1')]}));
  assert.throws(()=>sum({expectedPositions:[{...cash,workspaceId:other.workspaceId}],observations:[]}));
  assert.throws(()=>sum({observations:[obs({...cash,userId:other.userId},'1')]}));
  assert.throws(()=>summarizeCoveredInrPositions(other,input));
  assert.throws(()=>sum({observations:[obs({...cash,currency:'USD'},'1')]}));
  assert.throws(()=>sum({expectedPositions:[{...cash,currency:'EUR'}],observations:[]}));
});

test('calendar date, exact canonical paise, appropriate signs and aggregate overflow are enforced',()=>{
  for(const date of ['2026-03-02','2026-02-30','2026-02-29','2026-03-01T00:00:00Z'])assert.throws(()=>sum({observations:[obs(cash,'1',date)]}));
  assert.throws(()=>sum({observations:[obs(cash,'1',null)]}));
  assert.throws(()=>sum({observations:[obs(cash,null,asOf)]}));
  for(const amount of ['-0','01','1.0','1e3','1\n','9000000000000001','-9000000000000001'])
    assert.throws(()=>sum({observations:[obs(cash,amount)]}));
  assert.throws(()=>sum({observations:[obs(investment,'-1')]}));
  assert.throws(()=>sum({observations:[obs(debt,'-1')]}));
  const max=MAX_PAISE.toString();
  const edge=sum({expectedPositions:[cash,debt],observations:[obs(cash,max),obs(debt,max)]});
  assert.equal(edge.coveredAssetsPaise,max);assert.equal(edge.coveredLiabilitiesPaise,max);assert.equal(edge.coveredNetPositionPaise,'0');
  assert.throws(()=>sum({observations:[obs(cash,max),obs(investment,'1'),obs(card,'0'),obs(debt,'0')]}));
  assert.throws(()=>sum({observations:[obs(cash,'0'),obs(investment,'0'),obs(card,'-'+max),obs(debt,'1')]}));
});

test('bounded supplied inventory, frozen inputs and declared identities never infer a whole net-worth position',()=>{
  const positions=Array.from({length:MAX_COVERED_POSITIONS},(_,i)=>ref(i+1,'ledger_account_balance'));
  const observations=positions.map(r=>obs(r,'1'));
  const frozen=Object.freeze({...input,expectedPositions:Object.freeze(positions.map(r=>Object.freeze(r))),observations:Object.freeze(observations.map(r=>Object.freeze(r)))});
  assert.equal(summarizeCoveredInrPositions(owner,frozen).coveredNetPositionPaise,String(MAX_COVERED_POSITIONS));
  assert.equal(frozen.observations.length,MAX_COVERED_POSITIONS);
  assert.throws(()=>sum({expectedPositions:[...positions,ref(MAX_COVERED_POSITIONS+1,'manual_investment_value')],observations:[]}));
  assert.throws(()=>sum({expectedPositions:positions,observations:[...observations,obs(ref(MAX_COVERED_POSITIONS+1,'manual_investment_value'),'1')]}));
});
