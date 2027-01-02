import { createRoot } from 'react-dom/client';
import { HouseholdManagementView } from '../../web/m5/HouseholdManagementView.tsx';
type Fixture={bearer:string;csrf:string;role:'owner'|'target';identityKey:string;discardFirstSuccess:boolean};
const carrier=window as unknown as {__expenseerManagement?:Fixture};
const fixture=carrier.__expenseerManagement;delete carrier.__expenseerManagement;
if(!fixture||!/^[a-f0-9]{64}$/.test(fixture.bearer)||!/^[a-f0-9]{64}$/.test(fixture.csrf)||!['owner','target'].includes(fixture.role))throw new Error('Synthetic fixture authority required');
let discard=fixture.discardFirstSuccess;
const send=async(command:unknown,key:string,signal:AbortSignal)=>{
  const response=await fetch('/fixture/household/commands',{method:'POST',redirect:'error',cache:'no-store',credentials:'omit',
    headers:{Authorization:'Bearer '+fixture.bearer,'X-CSRF-Token':fixture.csrf,'Idempotency-Key':key,'Content-Type':'application/json'},
    body:JSON.stringify(command),signal});
  if(discard&&response.ok){discard=false;await response.body?.cancel();throw new Error('Synthetic response discarded after commit');}
  return {status:response.status,body:await response.json() as unknown};
};
createRoot(document.getElementById('root')!).render(<HouseholdManagementView identityKey={fixture.identityKey} role={fixture.role} send={send}/>);
