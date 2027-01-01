import assert from 'node:assert/strict';
import test from 'node:test';
import { MAX_MANUAL_HOLDINGS, MAX_MANUAL_VALUATIONS, summarizeManualInvestments } from '../shared/m4/manual-investments.ts';
import { MAX_PAISE } from '../shared/money.ts';

const owner={workspaceId:'10000000-0000-4000-8000-000000000001',userId:'10000000-0000-4000-8000-000000000002'};
const other={workspaceId:'10000000-0000-4000-8000-000000000003',userId:'10000000-0000-4000-8000-000000000004'};
const a={...owner,id:'20000000-0000-4000-8000-000000000001',acquiredDate:'2026-01-01',historicalCost:'100.03'};
const b={...owner,id:'20000000-0000-4000-8000-000000000002',acquiredDate:'2026-01-02',historicalCost:'50.01'};
const old={...owner,id:'30000000-0000-4000-8000-000000000001',holdingId:a.id,date:'2026-01-10',recordedValue:'100.11'};
const latest={...old,id:'30000000-0000-4000-8000-000000000002',date:'2026-02-15',recordedValue:'120.02'};
const second={...old,id:'30000000-0000-4000-8000-000000000003',holdingId:b.id,date:'2026-03-01',recordedValue:'40.00'};
const input={asOf:'2026-03-01',holdings:[b,a],valuations:[latest,second,old]};
const sum=(change:Record<string,unknown>={})=>summarizeManualInvestments(owner,{...input,...change});

test('manual valuation snapshot chooses each latest dated value deterministically and exact paise difference',()=>{
  assert.deepEqual(sum(),{currency:'INR',asOf:input.asOf,holdings:[
    {holdingId:a.id,acquiredDate:a.acquiredDate,historicalCostPaise:'10003',latestValuationId:latest.id,latestValuationDate:latest.date,
      latestRecordedValuePaise:'12002',differenceFromHistoricalCostPaise:'1999'},
    {holdingId:b.id,acquiredDate:b.acquiredDate,historicalCostPaise:'5001',latestValuationId:second.id,latestValuationDate:second.date,
      latestRecordedValuePaise:'4000',differenceFromHistoricalCostPaise:'-1001'}],holdingCount:2,valuedHoldingCount:2,missingValuationCount:0,
    completeForSuppliedHoldings:true,totalHistoricalCostPaise:'15004',totalRecordedValuePaise:'16002',differenceFromHistoricalCostPaise:'998'});
  assert.deepEqual(sum({holdings:[a,b],valuations:[old,second,latest]}),sum());
});

test('missing valuation is not zero; no full snapshot total or difference until every holding has a record',()=>{
  const absent=sum({valuations:[old,latest]});
  assert.equal(absent.holdingCount,2);assert.equal(absent.valuedHoldingCount,1);assert.equal(absent.missingValuationCount,1);
  assert.equal(absent.completeForSuppliedHoldings,false);assert.equal(absent.totalHistoricalCostPaise,'15004');
  assert.equal(absent.totalRecordedValuePaise,null);assert.equal(absent.differenceFromHistoricalCostPaise,null);
  assert.equal(absent.holdings[1].latestRecordedValuePaise,null);assert.equal(absent.holdings[1].latestValuationDate,null);
  const zero=sum({valuations:[latest,{...second,recordedValue:'0.00'}]});
  assert.equal(zero.completeForSuppliedHoldings,true);assert.equal(zero.holdings[1].latestRecordedValuePaise,'0');
  assert.equal(zero.totalRecordedValuePaise,'12002');assert.equal(zero.differenceFromHistoricalCostPaise,'-3002');
  const empty=sum({holdings:[],valuations:[]});assert.equal(empty.holdingCount,0);assert.equal(empty.totalRecordedValuePaise,'0');
});

test('exact nonnegative INR values and aggregate bound; no overflow or fabricated percentage return',()=>{
  const max='90000000000000.00';
  const big=sum({holdings:[{...a,historicalCost:max}],valuations:[{...latest,recordedValue:'89999999999999.99'}]});
  assert.equal(big.totalHistoricalCostPaise,MAX_PAISE.toString());assert.equal(big.differenceFromHistoricalCostPaise,'-1');
  const zeroCost=sum({holdings:[{...a,historicalCost:'0'}],valuations:[{...latest,recordedValue:max}]});
  assert.equal(zeroCost.differenceFromHistoricalCostPaise,MAX_PAISE.toString());
  assert.equal('rateOfReturn' in zeroCost,false);assert.equal('netWorth' in zeroCost,false);
  for(const invalid of ['-1','-0','01','1e3','1.001','1\n','1,000','90000000000000.01',1]){
    assert.throws(()=>sum({holdings:[{...a,historicalCost:invalid}],valuations:[]}));
    assert.throws(()=>sum({valuations:[{...latest,recordedValue:invalid}]}));
  }
  assert.throws(()=>sum({holdings:[{...a,historicalCost:max},{...b,historicalCost:'0.01'}],valuations:[]}));
  assert.throws(()=>sum({valuations:[{...latest,recordedValue:max},{...second,recordedValue:'0.01'}]}));
});

test('foreign scope, duplicate identities/dates, unknown references and unexpected financial inputs fail closed',()=>{
  assert.throws(()=>summarizeManualInvestments(other,input));
  assert.throws(()=>sum({holdings:[{...a,workspaceId:other.workspaceId}],valuations:[]}));
  assert.throws(()=>sum({valuations:[{...latest,userId:other.userId}]}));
  assert.throws(()=>sum({holdings:[a,a],valuations:[]}));
  assert.throws(()=>sum({valuations:[latest,latest]}));
  assert.throws(()=>sum({valuations:[latest,{...latest,id:second.id}]}));
  assert.throws(()=>sum({valuations:[{...latest,holdingId:second.id}]}));
  assert.throws(()=>sum({holdings:[{...a,accountId:b.id}],valuations:[]}));
  assert.throws(()=>sum({currency:'USD'}));
});

test('actual calendar dates and inclusive as-of period are required; no future data silently used',()=>{
  for(const date of ['2025-12-31','2026-03-02','2026-02-30','2026-02-29','2026-02-01T00:00:00Z']){
    assert.throws(()=>sum({valuations:[{...latest,date}]}));
  }
  for(const asOf of ['2026-02-28','2026-13-01','2026-02-30']){
    assert.throws(()=>sum({asOf}));
  }
  assert.equal(sum({asOf:'2026-01-01',holdings:[a],valuations:[{...latest,date:a.acquiredDate}]}).completeForSuppliedHoldings,true);
  assert.equal(sum({asOf:'2024-02-29',holdings:[{...a,acquiredDate:'2024-02-29'}],valuations:[]}).missingValuationCount,1);
});

test('bounded supplied set and history refuse partial results; frozen inputs not mutated',()=>{
  const holdings=Array.from({length:MAX_MANUAL_HOLDINGS},(_,i)=>({...a,id:'20000000-0000-4000-8000-'+String(i+1).padStart(12,'0'),historicalCost:'0.01'}));
  const valuations=Array.from({length:MAX_MANUAL_VALUATIONS},(_,i)=>({...old,id:'30000000-0000-4000-8000-'+String(i+1).padStart(12,'0'),
    holdingId:holdings[i%MAX_MANUAL_HOLDINGS].id,date:'2026-01-'+String(Math.floor(i/MAX_MANUAL_HOLDINGS)+1).padStart(2,'0'),recordedValue:'0.01'}));
  const frozen=Object.freeze({asOf:'2026-03-01',holdings:Object.freeze(holdings.map(r=>Object.freeze(r))),valuations:Object.freeze(valuations.map(r=>Object.freeze(r)))});
  const result=summarizeManualInvestments(owner,frozen);assert.equal(result.totalRecordedValuePaise,'100');assert.equal(result.totalHistoricalCostPaise,'100');
  assert.equal(frozen.valuations.length,MAX_MANUAL_VALUATIONS);
  assert.throws(()=>sum({holdings:[...holdings,b],valuations:[]}));
  assert.throws(()=>sum({holdings,valuations:[...valuations,second]}));
});
