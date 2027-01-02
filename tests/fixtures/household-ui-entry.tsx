import { createRoot } from 'react-dom/client';
import { HouseholdReadView } from '../../web/m5/HouseholdReadView.tsx';
const carrier=window as unknown as {__expenseerSyntheticRead?:{token:string;householdId:string;identityKey:string}};
const fixture=carrier.__expenseerSyntheticRead;
delete carrier.__expenseerSyntheticRead;
if(!fixture||!/^[a-f0-9]{64}$/.test(fixture.token))throw new Error('Synthetic identity required');
const {token,householdId,identityKey}=fixture;
const load=async(accountId:string|null,signal:AbortSignal)=>{
  const response=await fetch('/fixture/household/accounts'+(accountId?'/'+accountId:''),{
    headers:{Authorization:'Bearer '+token},cache:'no-store',redirect:'error',signal,credentials:'omit',
  });
  if(!response.ok)throw new Error('Shared access unavailable');
  return response.json() as Promise<unknown>;
};
createRoot(document.getElementById('root')!).render(<HouseholdReadView identityKey={identityKey} householdId={householdId} load={load}/>);
