
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { readFile, mkdtemp, realpath, access, stat, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { isAbsolute, basename } from 'node:path';
import { constants } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

const origin = 'http://127.0.0.1:4173';
const data = [];
for await (const chunk of process.stdin) data.push(chunk);
const input = JSON.parse(Buffer.concat(data).toString('utf8'));
if (!['desktop','mobile','restart','m2','split-clone','m4-accounts','m4-accounts-default'].includes(input.stage) || !/^smoke-[a-z0-9-]+@example\.test$/.test(input.email) ||
    !/^[A-F0-9]{48}$/.test(input.password)) throw new Error('Invalid private fictional browser inputs');
if (['m2','split-clone','m4-accounts'].includes(input.stage) && (!/^smoke-[a-z0-9-]+@example\.test$/.test(input.otherEmail)
    || input.otherEmail === input.email || !/^[A-F0-9]{48}$/.test(input.otherPassword))) {
 throw new Error('M2 and split clone require a separate fictional owner');
}
if (['m4-accounts','m4-accounts-default'].includes(input.stage) &&
    (process.env.CI!=='true'||process.env.GITHUB_ACTIONS!=='true'||!['refs/heads/m4-foreign-account-ui-qualification','refs/heads/m4-foreign-transfer-ui-qualification'].includes(process.env.GITHUB_REF??'')
      ||process.env.GITHUB_REF_TYPE!=='branch')) throw new Error('M4 browser requires isolated CI branch');
const mobile = input.stage === 'mobile';
const size = mobile ? {width:390,height:844,mobile:true} : {width:1440,height:900,mobile:false};
/* Runner prerequisites: Linux, Node 22, a reviewed sandbox-capable Chromium
   executable, and an already verified isolated synthetic app at 127.0.0.1:4173.
   Invoke desktop, mobile, then restart sequentially with private JSON on stdin.
   The outer runner owns app/database startup, identity verification and restart. */
const executable = process.env.EXPENSEER_CI_BROWSER;
if (process.platform !== 'linux' || process.getuid?.() === 0 || !executable || !isAbsolute(executable)) {
 throw new Error('A non-root Linux runner and absolute EXPENSEER_CI_BROWSER are required');
}
const browserPath = await realpath(executable);
if (!/^(?:chrome|chromium|chromium-browser|google-chrome(?:-stable)?|msedge|microsoft-edge(?:-stable)?)$/.test(basename(browserPath))
    || !(await stat(browserPath)).isFile()) throw new Error('Unexpected browser executable');
await access(browserPath, constants.X_OK);
for (const [route, key, value] of [['health','status','ok'],['auth/local-mode','syntheticCodes',true]]) {
 const response = await fetch(origin + '/api/v1/' + route, {redirect:'error',signal:AbortSignal.timeout(3000)});
 if (!response.ok || (await response.json())[key] !== value) throw new Error('Unexpected loopback synthetic app');
}
const profile = await mkdtemp(join(tmpdir(), 'expenseer-ci-browser-'));
const browser = spawn(browserPath, [
 '--headless=new', '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1',
 '--user-data-dir='+profile, '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
 '--disable-component-update', '--disable-sync', '--disable-extensions', '--disable-default-apps',
 '--disable-features=EdgeIdentity,EdgeShoppingAssistant', '--no-service-autorun',
 '--proxy-server=http://127.0.0.1:9', '--proxy-bypass-list=127.0.0.1',
 '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
 'about:blank',
], {detached:true, stdio:'ignore'});
let startError=false;
browser.on('error',()=>{startError=true});
const stopped=new Promise(resolve=>browser.once('exit',resolve));
let connection,command,current='headless startup';
const pass=label=>console.log('PASS '+input.stage+' '+label);
async function until(check,label,maxAttempts=48) {
 for(let i=0;i<maxAttempts;i++) {
  if(startError || (browser.exitCode!==null||browser.signalCode!==null)) throw new Error('browser terminated');
  if(await check()) return;
  await delay(125);
 }
 throw new Error('Timed out '+label);
}
try {
 let port;
 await until(async()=>{
  const file=await readFile(join(profile,'DevToolsActivePort'),'utf8').catch(()=>'');
  const value=file.split(/\r?\n/)[0];
  if(!/^\d+$/.test(value)) return false;
  port=Number(value);return port>0&&port<=65535;
 },'debug port',200);
 const targets=await fetch('http://127.0.0.1:'+port+'/json/list',{signal:AbortSignal.timeout(5000)}).then(r=>r.json());
 const ws=targets.find(target=>target.type==='page')?.webSocketDebuggerUrl;
 assert.equal(new URL(ws).origin,'ws://127.0.0.1:'+port);
 connection=new WebSocket(ws);
 await new Promise((resolve,reject)=>{
  const timer=setTimeout(()=>reject(new Error('debugger socket timeout')),5000);
  connection.addEventListener('open',()=>{clearTimeout(timer);resolve()},{once:true});
  connection.addEventListener('error',()=>{clearTimeout(timer);reject(new Error('debugger socket failed'))},{once:true});
 });
 let sequence=0;
 const pending=new Map();
 const dashboardHeaders=[];
 let signInProbe;
 const statusClass=status=>[200,400,401,403,409,429,500,503].includes(status)?String(status):'other';
 connection.addEventListener('message',event=>{
  const message=JSON.parse(event.data);
  if(signInProbe && message.method==='Network.responseReceived'){
   const {url,status}=message.params.response;
   if(url===origin+'/api/v1/auth/login') signInProbe.login=statusClass(status);
   if(url===origin+'/api/v1/auth/me') signInProbe.identity=statusClass(status);
   if(url===origin+'/api/v1/dashboard'||url.startsWith(origin+'/api/v1/dashboard?')){
    signInProbe.dashboard=statusClass(status);
   }
  }
  if(message.method==='Network.responseReceived' && message.params.response.url.startsWith(origin+'/api/v1/dashboard?')) {
   const headers=message.params.response.headers;
   dashboardHeaders.push({status:message.params.response.status,noStore:Object.entries(headers).some(([k,v])=>k.toLowerCase()==='cache-control'&&v==='no-store')});
  }
  const task=pending.get(message.id);
  if(!task) return;
  pending.delete(message.id);
  clearTimeout(task.timer);
  if(message.error) task.reject(new Error('CDP method failed'));
  else task.resolve(message.result);
 });
 command=(method,params={})=>new Promise((resolve,reject)=>{
  const id=++sequence;
  const timer=setTimeout(()=>{pending.delete(id);reject(new Error('CDP timeout '+method));},4500);
  pending.set(id,{resolve,reject,timer});connection.send(JSON.stringify({id,method,params}));
 });
 const evaluate=async(fn,...args)=>{
  const reply=await command('Runtime.evaluate',{expression:'('+fn+')('+args.map(x=>JSON.stringify(x)).join(',')+')',returnByValue:true,awaitPromise:true});
  if(reply.exceptionDetails) throw new Error('Browser evaluation failed');
  return reply.result.value;
 };
 const check=(fn,label,...args)=>until(()=>evaluate(fn,...args),label);
 function headingProbe(title){
  const headings=[...document.querySelectorAll('h1')].filter(node=>
   node.getClientRects().length>0&&!node.closest('[hidden]')&&getComputedStyle(node).visibility==='visible');
  if(title!==null) return headings.some(node=>node.innerText.includes(title));
  const path=location.pathname;
  const text=headings[0]?.innerText.trim();
  return {
   path:path==='/sign-in'?'sign-in':path==='/app'?'workspace':'other',
   heading:text==='Overview'?'overview':text==='Welcome back'?'welcome':text?'other':'absent',
  };
 }
 const heading=title=>check(headingProbe,'heading '+title,title);
 const open=async(path,title)=>{await command('Page.navigate',{url:origin+path});await heading(title);};
 async function click(selector,label) {
  await check((s,t)=>[...document.querySelectorAll(s)].some(e=>e.getClientRects().length&&!e.matches(':disabled')&&(!t||e.textContent.trim().includes(t))),label??selector,selector,label);
  await evaluate((s,t)=>[...document.querySelectorAll(s)].find(e=>e.getClientRects().length&&!e.matches(':disabled')&&(!t||e.textContent.trim().includes(t))).click(),selector,label);
 }
 const button=(label,selector='button')=>click(selector,label);
 const fill=async(selector,value)=>{
  await check(s=>Boolean(document.querySelector(s)),selector,selector);
  await evaluate((s,v)=>{
    const node=document.querySelector(s);
    const proto=node instanceof HTMLSelectElement?HTMLSelectElement.prototype:node instanceof HTMLTextAreaElement?HTMLTextAreaElement.prototype:HTMLInputElement.prototype;
    const value=typeof v==='object'?[...node.options].find(o=>o.textContent===v.text)?.value:v;
    if(value===undefined) throw new Error('Missing option');
    Object.getOwnPropertyDescriptor(proto,'value').set.call(node,value);
    node.dispatchEvent(new Event('input',{bubbles:true}));
    node.dispatchEvent(new Event('change',{bubbles:true}));
  },selector,value);
 };
 const nav=async(path,title)=>{await click('nav[aria-label="Workspace navigation"] a[href="'+path+'"]');await heading(title);};
 const noDialog=()=>check(()=>!document.querySelector('dialog[open]'),'dialog closed');
 const metric=async(balance,flow)=>{
  await check((b,f)=>document.querySelector('.net-card strong')?.textContent===b&&document.querySelector('.flow-card strong')?.textContent===f,'rendered balance and flow',balance,flow);
  assert.ok(dashboardHeaders.some(r=>r.status===200&&r.noStore));
 };
 const month=()=>fill('input[type=month]','2026-06');
 const noOverflow=()=>check(()=>document.documentElement.scrollWidth<=innerWidth+1,'no horizontal overflow');
 const signIn=async(email,password)=>{
  await open('/sign-in','Welcome back');
  await fill('input[name=email]',email);
  await fill('input[name=password]',password);
  if(input.stage==='m2') signInProbe={login:'unseen',identity:'unseen',dashboard:'unseen'};
  try {
   await button('Sign in','form button[type=submit]');
   await heading('Overview');
  } catch(error) {
   if(signInProbe){
    const screen=await evaluate(headingProbe,null).catch(()=>null);
    const path=['sign-in','workspace','other'].includes(screen?.path)?screen.path:'unavailable';
    const knownHeading=['overview','welcome','other','absent'].includes(screen?.heading)?screen.heading:'unavailable';
    console.log('M2 sign-in diagnostic '+JSON.stringify({...signInProbe,path,heading:knownHeading}));
   }
   throw error;
  } finally {
   signInProbe=undefined;
  }
 };
 const signOut=async()=>{
  await nav('/app/preferences','Settings');
  await button('Sign out');
  await heading('Welcome back');
  assert.equal(await evaluate(async()=> (await fetch('/api/v1/dashboard')).status),401);
 };
 const storage=async()=>{
  const state=await evaluate(async()=>[localStorage.length,sessionStorage.length,(await indexedDB.databases()).length,(await caches.keys()).length,(await navigator.serviceWorker.getRegistrations()).length]);
  assert.deepEqual(state,[0,0,0,0,0]);
 };
 await command('Page.enable');
 await command('Network.enable');
 await command('Network.setBlockedURLs',{urls:['https://*','http://localhost/*']});
 await command('Emulation.setDeviceMetricsOverride',{...size,deviceScaleFactor:1});
 await command('Emulation.setTouchEmulationEnabled',{enabled:mobile});
 const version=await command('Browser.getVersion');
 assert.match(version.product,/^(?:HeadlessChrome|Chrome|Chromium|Edg|Edge)\/\d+/);
 console.log('BROWSER '+version.product+' '+size.width+'x'+size.height);

 if(input.stage==='m4-accounts'){
  current='M4 fictional account draft authentication';
  await open('/sign-in','Welcome back');
  assert.equal(await evaluate(async()=> (await fetch('/api/v1/fixture/foreign-account-drafts')).status),401);
  if(process.env.GITHUB_REF==='refs/heads/m4-foreign-transfer-ui-qualification'){
   assert.equal(await evaluate(async()=> (await fetch('/api/v1/fixture/foreign-transfer-drafts')).status),401);
  }
  async function registerM4(email,password,name){
   await open('/register','Create your workspace');
   await fill('input[name=name]',name);
   await fill('input[name=email]',email);
   await fill('input[name=password]',password);
   await button('Create workspace','form button[type=submit]');
   await check(()=>/^[a-f0-9]{64}$/.test(document.querySelector('input[name=token]')?.value??''),'fictional M4 verification code');
   await button('Verify account','form button[type=submit]');
   await heading('Welcome back');
   await signIn(email,password);
  }
  await registerM4(input.email,input.password,'Fictional M4 account owner');
  await nav('/app/accounts','Accounts');
  await button('Add account');
  await fill('dialog input[name=name]','Fictional M4 INR cash');
  await fill('dialog select[name=kind]','cash');
  await fill('dialog input[name=opening]','75.00');
  await button('Save account','dialog button[type=submit]');
  await noDialog();
  await check(()=>[...document.querySelectorAll('.account-row')].some(e=>e.textContent.includes('Fictional M4 INR cash')),'ordinary INR account visible');
  async function ordinarySnapshot(){
   return evaluate(async()=>{
    const dashboard=await fetch('/api/v1/dashboard?month=2026-08');
    const accounts=await fetch('/api/v1/accounts');
    const csv=await fetch('/api/v1/exports/personal.csv');
    if([dashboard,accounts,csv].some(response=>response.status!==200)) throw new Error('Missing ordinary fixture snapshot');
    return {dashboard:await dashboard.json(),accounts:await accounts.json(),csv:await csv.text()};
   });
  }
  const ordinary=await ordinarySnapshot();
  assert.equal(ordinary.dashboard.netBalancePaise,'7500');
  assert.equal(ordinary.accounts.items.length,1);
  assert.equal(ordinary.accounts.items[0].currency,'INR');
  await nav('/app/preferences','Settings');
  const panel='section[aria-label="Fictional currency account drafts"]';
  await check(s=>document.querySelector(s)?.innerText.includes('No fictional account drafts yet.'),'empty fictional draft panel',panel);
  assert.deepEqual(await evaluate(async()=>{
   const me=await (await fetch('/api/v1/auth/me')).json();
   const response=await fetch('/api/v1/fixture/foreign-account-drafts');
   const data=await response.json();
   return [me.features?.foreignAccountDrafts,response.status,data.draftOnly,data.items,data.currencies];
  }),[true,200,true,[],[{code:'QAA',minorDigits:0},{code:'QAB',minorDigits:2},{code:'QAC',minorDigits:3}]]);
  current='M4 fictional account exact create and lost-response replay';
  await evaluate(()=>{
   const upstream=window.fetch.bind(window);
   window.m4AccountWrites=[];
   let lose=true;
   window.fetch=async(resource,options)=>{
    const response=await upstream(resource,options);
    if(resource==='/api/v1/fixture/foreign-account-drafts'&&options?.method==='POST'){
     const body=await response.clone().json();
     window.m4AccountWrites.push({key:new Headers(options.headers).get('Idempotency-Key'),body:JSON.parse(options.body),status:response.status,result:body});
     if(response.status===201&&lose){lose=false;throw new TypeError('Fictional account draft response lost after commit');}
    }
    return response;
   };
  });
  await fill(panel+' input[name=draftName]','Fictional M4 exact draft');
  await fill(panel+' select[name=draftCurrency]','QAA');
  await fill(panel+' input[name=draftOpening]','1.1');
  await button('Create fictional draft',panel+' button');
  await check(s=>document.querySelector(s+' [role=alert]')?.innerText.includes('up to 0 decimal places'),'invalid fictional precision rejected',panel);
  assert.equal(await evaluate(()=>window.m4AccountWrites.length),0);
  await fill(panel+' select[name=draftCurrency]','QAC');
  await fill(panel+' input[name=draftOpening]','12.345');
  await button('Create fictional draft',panel+' button');
  await check(s=>document.querySelector(s+' [role=alert]')?.innerText.includes('retry the unchanged draft'),'lost response indicated',panel);
  await button('Create fictional draft',panel+' button');
  await check(s=>document.querySelector(s)?.innerText.includes('Opening draft amount: 12.345 QAC')
    && document.querySelector(s)?.innerText.includes('Fictional account draft created.'),'exact fictional draft after replay',panel);
  const writes=await evaluate(()=>window.m4AccountWrites);
  assert.equal(writes.length,2);
  assert.equal(writes[0].status,201);
  assert.deepEqual(writes[1],writes[0]);
  const row=writes[0].result;
  assert.deepEqual(row,{id:writes[0].key,name:'Fictional M4 exact draft',kind:'cash',currencyCode:'QAC',
   minorDigits:3,openingMinor:'12345',openingAmount:'12.345',draftOnly:true});
  assert.deepEqual(await evaluate(async()=>{
   const res=await fetch('/api/v1/fixture/foreign-account-drafts');
   return (await res.json()).items;
  }),[row]);
  assert.deepEqual(await evaluate(row=>fetch('/api/v1/fixture/foreign-account-drafts/'+row).then(r=>r.json()),row.id),row);
  const denied=await evaluate(async (write)=>{
   // Replay helper above only intercepts writes that use the exact relative path.
   const path='/api/v1/fixture/foreign-account-drafts';
   const me=await (await fetch('/api/v1/auth/me')).json();
   const headers={'Content-Type':'application/json','X-CSRF-Token':me.csrfToken,'Idempotency-Key':write.key};
   const retry=await fetch(path,{method:'POST',headers,body:JSON.stringify({...write.body,openingAmount:'12.346'})});
   const noCsrf=await fetch(path,{method:'POST',headers:{'Content-Type':'application/json','Idempotency-Key':crypto.randomUUID()},body:JSON.stringify(write.body)});
   const extra=await fetch(path,{method:'POST',headers:{...headers,'Idempotency-Key':crypto.randomUUID()},body:JSON.stringify({...write.body,workspaceId:crypto.randomUUID()})});
   return [retry.status,(await retry.json()).error.code,noCsrf.status,(await noCsrf.json()).error.code,extra.status];
  },writes[0]);
  assert.deepEqual(denied,[409,'idempotency_mismatch',403,'csrf_denied',400]);
  assert.deepEqual(await ordinarySnapshot(),ordinary);
  await storage();
  pass('visible exact fictional QAC draft, local precision validation, same-key lost response replay, CSRF and forged-scope denial, unchanged INR ledger/CSV');
  current='M4 second fictional owner isolation';
  await signOut();
  await registerM4(input.otherEmail,input.otherPassword,'Fictional M4 second owner');
  await nav('/app/preferences','Settings');
  await check(s=>document.querySelector(s)?.innerText.includes('No fictional account drafts yet.'),'second owner empty fictional drafts',panel);
  assert.deepEqual(await evaluate(async id=>{
   const list=await fetch('/api/v1/fixture/foreign-account-drafts');
   const detail=await fetch('/api/v1/fixture/foreign-account-drafts/'+id);
   return [list.status,(await list.json()).items,detail.status];
  },row.id),[200,[],404]);
  await fill(panel+' input[name=draftName]','Fictional M4 exact draft');
  await fill(panel+' select[name=draftCurrency]','QAA');
  await fill(panel+' input[name=draftOpening]','9000000000000000');
  await button('Create fictional draft',panel+' button');
  await check(s=>document.querySelector(s)?.innerText.includes('9000000000000000 QAA'),'second owner exact whole-unit draft',panel);
  const foreign=await evaluate(async()=> (await (await fetch('/api/v1/fixture/foreign-account-drafts')).json()).items);
  assert.equal(foreign.length,1);
  assert.notEqual(foreign[0].id,row.id);
  assert.equal(foreign[0].openingMinor,'9000000000000000');
  await signOut();
  await signIn(input.email,input.password);
  await nav('/app/preferences','Settings');
  await check(s=>document.querySelector(s)?.innerText.includes('12.345 QAC'),'first owner draft restored',panel);
  assert.deepEqual(await evaluate(async()=> (await (await fetch('/api/v1/fixture/foreign-account-drafts')).json()).items),[row]);
  await storage();
  await signOut();
  pass('separate fictional owner list/detail isolation and exact whole-unit draft');
  if(process.env.GITHUB_REF==='refs/heads/m4-foreign-transfer-ui-qualification'){
   current='M4 paired fictional source and target selection';
   await signIn(input.email,input.password);
   await nav('/app/preferences','Settings');
   await check(s=>document.querySelector(s)?.innerText.includes('12.345 QAC'),'first owner account before paired draft',panel);
   await fill(panel+' input[name=draftName]','Fictional M4 transfer source');
   await fill(panel+' select[name=draftCurrency]','QAA');
   await fill(panel+' input[name=draftOpening]','100');
   await button('Create fictional draft',panel+' button');
   await check(s=>document.querySelector(s)?.innerText.includes('100 QAA'),'first owner second denomination',panel);
   const sourceDraft=await evaluate(async()=> (await (await fetch('/api/v1/fixture/foreign-account-drafts')).json()).items
     .find(row=>row.name==='Fictional M4 transfer source'));
   assert.equal(sourceDraft.currencyCode,'QAA');
   const pairPanel='section[aria-label="Fictional paired transfer drafts"]';
   await check(s=>document.querySelector(s)?.innerText.includes('No fictional paired drafts yet.')
     && document.querySelector(s)?.innerText.includes('Projected draft amount: 100 QAA')
     && document.querySelector(s)?.innerText.includes('Projected draft amount: 12.345 QAC'),'initial separate projections',pairPanel);
   assert.equal(await evaluate(async()=> (await (await fetch('/api/v1/auth/me')).json()).features?.foreignTransferDrafts),true);
   await fill(pairPanel+' select[name=pairSource]',sourceDraft.id);
   await fill(pairPanel+' select[name=pairTarget]',row.id);
   await fill(pairPanel+' input[name=pairSourceAmount]','1');
   await fill(pairPanel+' input[name=pairRate]','0.0005');
   await evaluate(()=>{
    const upstream=window.fetch.bind(window);
    window.m4PairWrites=[];
    let lose=true;
    window.fetch=async(resource,options)=>{
     const response=await upstream(resource,options);
     if(resource==='/api/v1/fixture/foreign-transfer-drafts'&&options?.method==='POST'){
      const result=await response.clone().json();
      window.m4PairWrites.push({key:new Headers(options.headers).get('Idempotency-Key'),body:JSON.parse(options.body),status:response.status,result});
      if(response.status===201&&lose){lose=false;throw new TypeError('Fictional pair response lost after commit');}
     }
     return response;
    };
   });
   await button('Preview fictional pair',pairPanel+' button');
   await check(s=>document.querySelector(s+' [aria-label="Fictional transfer quote"]')?.innerText.includes('Debit 1 QAA · Credit 0.001 QAC')
     && document.querySelector(s)?.innerText.includes('Rounded once to the target minor unit.'),'explicit rounded target preview',pairPanel);
   assert.equal(await evaluate(s=>[...document.querySelectorAll(s+' button')].find(e=>e.textContent==='Save fictional pair')?.disabled,pairPanel),true);
   await fill(pairPanel+' input[name=pairRate]','0.0015');
   await check(s=>!document.querySelector(s+' [aria-label="Fictional transfer quote"]'),'changing rate invalidates old confirmation',pairPanel);
   await fill(pairPanel+' input[name=pairRate]','0.0005');
   await button('Preview fictional pair',pairPanel+' button');
   await check(s=>document.querySelector(s+' [aria-label="Fictional transfer quote"]')?.innerText.includes('Credit 0.001 QAC'),'new quote confirmation',pairPanel);
   assert.equal(await evaluate(()=>window.m4PairWrites.length),0);
   await click(pairPanel+' input[name=confirmPair]');
   current='M4 paired draft committed-response loss and exact retry';
   await button('Save fictional pair',pairPanel+' button');
   await check(s=>document.querySelector(s+' [role=alert]')?.innerText.includes('Retry the original request'),'pair lost response and retry shown',pairPanel);
   assert.equal(await evaluate(s=>document.querySelector(s+' input[name=pairRate]')?.matches(':disabled'),pairPanel),true);
   await button('Retry original fictional pair',pairPanel+' button');
   await check(s=>document.querySelector(s)?.innerText.includes('Fictional transfer draft saved.')
     && document.querySelector(s)?.innerText.includes('Projected draft amount: 99 QAA')
     && document.querySelector(s)?.innerText.includes('Projected draft amount: 12.346 QAC'),'pair replay and exact separate projections',pairPanel);
   const pairWrites=await evaluate(()=>window.m4PairWrites);
   assert.equal(pairWrites.length,2);
   assert.deepEqual(pairWrites[0],pairWrites[1]);
   const saved=pairWrites[0].result;
   assert.deepEqual(saved,{id:pairWrites[0].key,sourceId:sourceDraft.id,targetId:row.id,sourceCurrency:'QAA',targetCurrency:'QAC',
    sourceDigits:0,targetDigits:3,debitMinor:'-1',creditMinor:'1',rateTargetMajorPerSourceMajor:'0.0005',rounded:true,draftOnly:true});
   const overview=await evaluate(async()=> (await (await fetch('/api/v1/fixture/foreign-transfer-drafts')).json()));
   assert.deepEqual(overview.items,[saved]);
   assert.deepEqual(overview.projections,[
    {id:sourceDraft.id,currencyCode:'QAA',minorDigits:0,openingMinor:'100',projectedMinor:'99',draftOnly:true},
    {id:row.id,currencyCode:'QAC',minorDigits:3,openingMinor:'12345',projectedMinor:'12346',draftOnly:true},
   ]);
   assert.deepEqual(await evaluate(id=>fetch('/api/v1/fixture/foreign-transfer-drafts/'+id).then(r=>r.json()),saved.id),saved);
   const pairDenied=await evaluate(async(write)=>{
    const path='/api/v1/fixture/foreign-transfer-drafts';
    const me=await (await fetch('/api/v1/auth/me')).json();
    const headers={'Content-Type':'application/json','X-CSRF-Token':me.csrfToken,'Idempotency-Key':write.key};
    const retry=await fetch(path,{method:'POST',headers,body:JSON.stringify({...write.body,rateTargetMajorPerSourceMajor:'0.0015',confirmedTargetAmount:'0.002'})});
    const mismatch=await fetch(path,{method:'POST',headers:{...headers,'Idempotency-Key':crypto.randomUUID()},body:JSON.stringify({...write.body,confirmedTargetAmount:'0.002'})});
    const noCsrf=await fetch(path,{method:'POST',headers:{'Content-Type':'application/json','Idempotency-Key':crypto.randomUUID()},body:JSON.stringify(write.body)});
    const forged=await fetch(path,{method:'POST',headers:{...headers,'Idempotency-Key':crypto.randomUUID()},body:JSON.stringify({...write.body,workspaceId:crypto.randomUUID()})});
    return [retry.status,(await retry.json()).error.code,mismatch.status,(await mismatch.json()).error.code,noCsrf.status,forged.status];
   },pairWrites[0]);
   assert.deepEqual(pairDenied,[409,'idempotency_mismatch',400,'invalid_fx_quote',403,400]);
   assert.deepEqual(await ordinarySnapshot(),ordinary);
   await storage();
   pass('fictional confirmed target rounding, immutable pair exact-key retry once, forged scope/CSRF/target mismatch denied, separate projections and unchanged INR ledger/CSV');
   current='M4 paired draft second owner denial';
   await signOut();
   await signIn(input.otherEmail,input.otherPassword);
   await nav('/app/preferences','Settings');
   await check(s=>document.querySelector(s)?.innerText.includes('No fictional paired drafts yet.'),'second owner no paired drafts',pairPanel);
   assert.deepEqual(await evaluate(async(write)=>{
    const me=await (await fetch('/api/v1/auth/me')).json();
    const list=await fetch('/api/v1/fixture/foreign-transfer-drafts');
    const detail=await fetch('/api/v1/fixture/foreign-transfer-drafts/'+write.key);
    const foreign=await fetch('/api/v1/fixture/foreign-transfer-drafts',{method:'POST',
     headers:{'Content-Type':'application/json','X-CSRF-Token':me.csrfToken,'Idempotency-Key':crypto.randomUUID()},
     body:JSON.stringify(write.body)});
    const result=await list.json();
    return [list.status,result.items,result.projections.some(row=>[write.body.sourceId,write.body.targetId].includes(row.id)),detail.status,foreign.status];
   },pairWrites[0]),[200,[],false,404,404]);
   await signOut();
   await signIn(input.email,input.password);
   await nav('/app/preferences','Settings');
   await check(s=>document.querySelector(s)?.innerText.includes('Projected draft amount: 99 QAA')
     && document.querySelector(s)?.innerText.includes('Projected draft amount: 12.346 QAC'),'paired history restored after sign-in',pairPanel);
   assert.deepEqual(await evaluate(async()=> (await (await fetch('/api/v1/fixture/foreign-transfer-drafts')).json())),overview);
   await storage();
   await signOut();
   pass('second fictional owner cannot list/read/post first owner pair; saved history and projections restored');
  }
 } else if(input.stage==='m4-accounts-default'){
  current='M4 ordinary restart gate';
  await signIn(input.email,input.password);
  await nav('/app/preferences','Settings');
  assert.deepEqual(await evaluate(async()=>{
   const me=await (await fetch('/api/v1/auth/me')).json();
   const get=await fetch('/api/v1/fixture/foreign-account-drafts');
   const write=await fetch('/api/v1/fixture/foreign-account-drafts',{method:'POST',
    headers:{'Content-Type':'application/json','X-CSRF-Token':me.csrfToken,'Idempotency-Key':crypto.randomUUID()},
    body:JSON.stringify({name:'Fictional denied draft',kind:'cash',currencyCode:'QAA',openingAmount:'1'})});
   return [Boolean(me.features?.foreignAccountDrafts),get.status,write.status,
    document.querySelector('section[aria-label="Fictional currency account drafts"]')===null];
  }),[false,404,404,true]);
  await storage();
  await signOut();
  pass('ordinary restart exposes no fictional account capability, route or UI despite retained fixture records');
  // The paired gate is absent too even when its disposable tables persist.
  await signIn(input.email,input.password);
  await nav('/app/preferences','Settings');
  assert.deepEqual(await evaluate(async()=>{
   const me=await (await fetch('/api/v1/auth/me')).json();
   const read=await fetch('/api/v1/fixture/foreign-transfer-drafts');
   const write=await fetch('/api/v1/fixture/foreign-transfer-drafts',{method:'POST',
    headers:{'Content-Type':'application/json','X-CSRF-Token':me.csrfToken,'Idempotency-Key':crypto.randomUUID()},
    body:JSON.stringify({sourceId:crypto.randomUUID(),targetId:crypto.randomUUID(),sourceAmount:'1',confirmedTargetAmount:'1',rateTargetMajorPerSourceMajor:'1'})});
   return [Boolean(me.features?.foreignTransferDrafts),read.status,write.status,
    document.querySelector('section[aria-label="Fictional paired transfer drafts"]')===null];
  }),[false,404,404,true]);
  await storage();
  await signOut();
  pass('ordinary restart exposes no fictional paired transfer capability, route or UI');
 } else if(input.stage==='m2'){
  current='M2 account and duplicate preview';
  await signIn(input.email,input.password);
  await nav('/app/accounts','Accounts');
  await button('Add account');
  await fill('dialog input[name=name]','M2 Statement Cash');
  await fill('dialog select[name=kind]','cash');
  await fill('dialog input[name=opening]','-5.00');
  await button('Save account','dialog button[type=submit]');
  await noDialog();
  await check(()=>[...document.querySelectorAll('.account-row')].some(e=>e.textContent.includes('M2 Statement Cash')),'M2 account created');
  const accountId=await evaluate(async()=> (await (await fetch('/api/v1/accounts')).json()).items
   .find(item=>item.name==='M2 Statement Cash')?.id);
  assert.match(accountId,/^[a-f0-9-]{36}$/);
  await nav('/app/import','CSV imports');
  const importPanel='section[aria-label="CSV import"]';
  const row='expense,12.05,2026-08-14T12:00:00+05:30,M2 Statement Cash,Groceries';
  await fill(importPanel+' textarea',['Type,Amount,Date,Account,Category',row,row].join('\n'));
  for(const [index,name] of ['Type','Amount','Date','Account','Category'].entries()){
   await fill(importPanel+' form fieldset label:nth-of-type('+(index+1)+') input',name);
  }
  await button('Preview CSV',importPanel+' button');
  await check(()=>document.querySelector('section[aria-label="CSV import"]').textContent.includes('CSV records 2, 3'),
   'M2 duplicate group');
  assert.equal(await evaluate(()=>[...document.querySelectorAll('section[aria-label="CSV import"] button')]
   .find(node=>node.textContent.includes('Confirm import')).disabled),true);
  await fill(importPanel+' fieldset label:nth-of-type(1) select','keep');
  // The decisions are separate labels, each with its own select.
  await fill(importPanel+' fieldset label:nth-of-type(2) select','skip');

  current='M2 confirm lost response and replay through workspace navigation';
  await evaluate(()=>{
   const upstream=window.fetch.bind(window);
   window.m2Confirm=[];
   window.fetch=async(resource,options)=>{
    const response=await upstream(resource,options);
    if(resource==='/api/v1/imports/csv/confirm'&&response.status===201){
     const receipt=await response.clone().json();
     window.m2Confirm.push({key:new Headers(options.headers).get('Idempotency-Key'),body:options.body,receipt});
     if(window.m2Confirm.length===1) throw new TypeError('Fictional lost import response');
    }
    return response;
   };
  });
  await button('Confirm import',importPanel+' button');
  await check(()=>document.querySelector('section[aria-label="CSV import"]').textContent.includes('Retry original import'),
   'M2 unresolved import');
  await button('Check activity');
  await heading('Activity');
  await nav('/app/import','CSV imports');
  await button('Retry original import',importPanel+' button');
  await check(()=>document.querySelector('section[aria-label="CSV import"]').textContent.includes('1 imported. 1 skipped.'),
   'M2 confirmed replay');
  const attempts=await evaluate(()=>window.m2Confirm);
  assert.equal(attempts.length,2);
  assert.match(attempts[0].key,/^[a-f0-9-]{36}$/);
  assert.deepEqual(attempts[0],attempts[1]);
  assert.deepEqual(attempts[0].receipt.skippedRecords,[3]);
  assert.deepEqual(attempts[0].receipt.posted.map(entry=>entry.record),[2]);
  pass('CSV preview, keep/skip, and identical retry after simulated response loss');

  current='M2 category dates and signed reconciliation';
  await nav('/app/reports/categories','Category reports');
  await fill('section[aria-label="Report dates"] label:nth-of-type(1) input','2026-08-14');
  await fill('section[aria-label="Report dates"] label:nth-of-type(2) input','2026-08-14');
  await button('View report');
  await check(()=>{
   const result=document.querySelector('section[aria-label="Category report results"]');
   return result?.textContent.includes('Groceries')&&result.textContent.includes('₹12.05')
    &&result.textContent.includes('−₹12.05')&&result.textContent.includes('1 record');
  },'M2 exact category amount for one day');
  assert.equal(await evaluate(async()=>{
   const response=await fetch('/api/v1/reports/categories?'+new URLSearchParams({from:'2026-08-13T18:30:00.000Z',to:'2026-08-14T18:30:00.000Z'}));
   if(response.status!==200) throw new Error('Missing ordinary report');
   return 'allocationAware' in await response.json();
  }),false);
  assert.equal(await evaluate(()=>document.querySelector('section[aria-label="Category report results"]').textContent.includes('Expense category allocations are included.')),false);
  await nav('/app/reconciliation','Reconcile statements');
  const reconcile='section[aria-label="Statement balance comparison"]';
  await check(()=>[...document.querySelectorAll('section[aria-label="Statement balance comparison"] option')]
   .some(node=>node.textContent==='M2 Statement Cash'),'M2 statement account selection');
  await fill(reconcile+' select',{text:'M2 Statement Cash'});
  await fill(reconcile+' input[type="datetime-local"]','2026-08-14T12:00');
  await fill(reconcile+' input[type="text"]','-20.00');
  await button('Compare balances');
  await check(()=>{
   const amounts=[...document.querySelectorAll('section[aria-label="Statement balance comparison"] dd')].map(node=>node.textContent);
   return JSON.stringify(amounts)===JSON.stringify(['−₹20.00','−₹5.00','−₹15.00']);
  },'M2 cutoff excludes a posting at the exact instant');
  await fill(reconcile+' input[type="datetime-local"]','2026-08-15T00:00');
  await button('Compare balances');
  await check(()=>{
   const amounts=[...document.querySelectorAll('section[aria-label="Statement balance comparison"] dd')].map(node=>node.textContent);
   return JSON.stringify(amounts)===JSON.stringify(['−₹20.00','−₹17.05','−₹2.95']);
  },'M2 exact signed statement, ledger and variance');
  current='M2 labels and personal CSV';
  await nav('/app/transactions','Activity');
  await fill('input[name=search]','M2 Statement Cash');
  await button('Apply filters');
  await button('Groceries','.history-results .ledger-row');
  const labels='dialog section[aria-label="Transaction labels"]';
  await fill(labels+' input','Fictional travel label');
  await button('Create label',labels+' button');
  await check(()=>[...document.querySelectorAll('dialog section[aria-label="Transaction labels"] option')]
   .some(option=>option.textContent==='Fictional travel label'),'M2 workspace label created');
  await fill(labels+' select',{text:'Fictional travel label'});
  await button('Attach label',labels+' button');
  await check(()=>Boolean(document.querySelector('dialog button[aria-label="Remove label Fictional travel label"]')),
   'M2 transaction label attached');
  await click('dialog button[aria-label="Remove label Fictional travel label"]');
  await check(()=>document.querySelector('dialog section[aria-label="Transaction labels"]')?.innerText.includes('No labels attached.'),
   'M2 transaction label removed');
  await click('dialog [aria-label="Close dialog"]');
  await nav('/app/preferences','Settings');
  await evaluate(()=>{
   const upstream=window.fetch.bind(window);
   const clickLink=HTMLAnchorElement.prototype.click;
   window.m2CsvExport=null;
   window.fetch=async(resource,options)=>{
    const response=await upstream(resource,options);
    if(resource==='/api/v1/exports/personal.csv'){
     const csv=await response.clone().text();
     window.m2CsvExport={
      status:response.status,
      attachment:response.headers.get('content-disposition')==='attachment; filename="expenseer-personal.csv"',
      privateCache:response.headers.get('cache-control')==='private, no-store',
      account:csv.includes('M2 Statement Cash'), money:csv.includes('"12.05"'),
      noLabel:!csv.includes('Fictional travel label'),
     };
    }
    return response;
   };
   HTMLAnchorElement.prototype.click=function(){
    if(this.download==='expenseer-personal.csv'&&this.href.startsWith('blob:')) return;
    return clickLink.call(this);
   };
  });
  await button('Download personal CSV');
  await check(()=>document.querySelector('section[aria-label="Personal CSV export"]')?.innerText.includes('Personal CSV download started.'),
   'M2 Settings CSV download initiated');
  assert.deepEqual(await evaluate(()=>window.m2CsvExport),{
   status:200,attachment:true,privateCache:true,account:true,money:true,noLabel:true,
  });
  pass('label create, attach and remove, and owner CSV attachment via Settings');
  current='M3 August budget create, overage and update';
  await nav('/app/budgets','Budgets');
  const budgetPanel='section[aria-label="Monthly category budgets"]';
  await fill('input[type=month]','2026-08');
  await check(s=>[...document.querySelectorAll(s+' select[name=categoryId] option')].some(o=>o.textContent==='Groceries'),
   'August budget category',budgetPanel);
  await fill(budgetPanel+' select[name=categoryId]',{text:'Groceries'});
  await fill(budgetPanel+' form.field-stack input[name=limit]','10.00');
  await button('Set budget',budgetPanel+' button');
  await check(s=>{
   const row=document.querySelector(s+' .detail-list');
   return [...(row?.querySelectorAll('dd')??[])].map(node=>node.textContent.trim()).join('|')==='₹10.00|₹12.05|₹2.05'
    && row.textContent.includes('Over budget by');
  },'created August budget and overage',budgetPanel);
  await fill(budgetPanel+' form.actions input[name=limit]','15.00');
  await button('Update budget',budgetPanel+' button');
  await check(s=>{
   const row=document.querySelector(s+' .detail-list');
   return [...(row?.querySelectorAll('dd')??[])].map(node=>node.textContent.trim()).join('|')==='₹15.00|₹12.05|₹2.95'
    && row.textContent.includes('Remaining');
  },'updated August budget and remaining balance',budgetPanel);
  assert.equal(await evaluate(async()=>{
   const response=await fetch('/api/v1/budgets?month=2026-08');
   if(response.status!==200) throw new Error('Missing ordinary budget response');
   return 'allocationAware' in await response.json();
  }),false);
  assert.equal(await evaluate(s=>document.querySelector(s).textContent.includes('Spending follows expense category allocations'),budgetPanel),false);
  pass('monthly budget create, usage and update through authenticated UI');
  current='M3 manual savings goal create, progress and archive';
  await nav('/app/goals','Savings goals');
  const goalPanel='section[aria-label="Manual savings goals"]';
  const goalTitle='Fictional browser savings goal';
  const goalDate='2028-02-29';
  function visibleGoal(s,title,status,amounts,date,editable){
   const visible=node=>node.getClientRects().length>0&&!node.closest('[hidden]')&&getComputedStyle(node).visibility==='visible';
   const panel=[...document.querySelectorAll(s)].find(visible);
   const row=panel&&[...panel.querySelectorAll('article')].filter(visible)
    .find(node=>[...node.querySelectorAll('h2')].some(h=>visible(h)&&h.innerText.trim()===title));
   if(!row) return false;
   const actual=[...row.querySelectorAll('dd .money')].filter(visible).map(node=>node.innerText.trim());
   const time=[...row.querySelectorAll('time')].find(visible);
   return [...row.querySelectorAll('p')].some(node=>visible(node)&&node.innerText.trim()===status)
    && JSON.stringify(actual)===JSON.stringify(amounts)
    && time?.dateTime===date && time.innerText.trim()===date
    && (editable?row.querySelectorAll('form').length===2:row.querySelectorAll('form').length===0);
  }
  const newGoal=goalPanel+' > form';
  await fill(newGoal+' input[name=title]',goalTitle);
  await fill(newGoal+' input[name=target]','20.00');
  await fill(newGoal+' input[name=saved]','5.25');
  await fill(newGoal+' input[name=targetDate]',goalDate);
  await button('Create goal',newGoal+' button');
  await check(visibleGoal,'manual goal with exact remainder and target date',goalPanel,goalTitle,
   'In progress',['₹20.00','₹5.25','₹14.75'],goalDate,true);
  await fill(goalPanel+' article input[name=saved]','22.01');
  await button('Save goal changes',goalPanel+' article button');
  await check(visibleGoal,'manual savings exceed target with zero remaining',goalPanel,goalTitle,
   'Target reached',['₹20.00','₹22.01','₹0.00'],goalDate,true);
  await click(goalPanel+' article input[type=checkbox]');
  await button('Archive goal',goalPanel+' article button');
  await check(visibleGoal,'archived goal retains money and date and removes edit controls',goalPanel,goalTitle,
   'Archived · read-only',['₹20.00','₹22.01','₹0.00'],goalDate,false);
  pass('manual savings goal exact progress, target reached, and archived read-only UI');
  current='M3 manual planned expense create, edit, complete and cancel';
  await nav('/app/planned-payments','Planned payments');
  const planPanel='section[aria-label="Manual planned payments"]';
  const newPlan=planPanel+' > form';
  const planTitle='Fictional travel reminder';
  const cancelTitle='Fictional cancelled reminder';
  function visiblePlan(s,title,status,amount,date,note,editable){
   const visible=node=>node.getClientRects().length>0&&!node.closest('[hidden]')&&getComputedStyle(node).visibility==='visible';
   const panel=[...document.querySelectorAll(s)].find(visible);
   const row=panel&&[...panel.querySelectorAll('article')].filter(visible)
    .find(node=>[...node.querySelectorAll('h2')].some(h=>visible(h)&&h.innerText.trim()===title));
   if(!row) return false;
   const time=[...row.querySelectorAll('time')].find(visible);
   const money=[...row.querySelectorAll('.money')].find(visible);
   return [...row.querySelectorAll('p')].some(node=>visible(node)&&node.innerText.trim()===status)
    && money?.innerText.trim()===amount && time?.dateTime===date && time.innerText.trim()===date
    && [...row.querySelectorAll('dd')].some(node=>visible(node)&&node.innerText.trim()===note)
    && (editable?row.querySelectorAll('form').length===1:row.querySelectorAll('form,button').length===0);
  }
  async function addPlan(title,amount,date,note){
   await fill(newPlan+' input[name=title]',title);
   await fill(newPlan+' input[name=amount]',amount);
   await fill(newPlan+' input[name=dueDate]',date);
   await fill(newPlan+' input[name=note]',note);
   await button('Create plan',newPlan+' button');
  }
  await addPlan(planTitle,'20.25','2000-02-29','Fictional initial note');
  await check(visiblePlan,'visible overdue plan',planPanel,planTitle,'Overdue','₹20.25','2000-02-29','Fictional initial note',true);
  await fill(planPanel+' article input[name=amount]','21.05');
  await fill(planPanel+' article input[name=dueDate]','2099-12-30');
  await fill(planPanel+' article input[name=note]','Fictional revised note');
  await button('Save plan changes',planPanel+' article button');
  await check(visiblePlan,'visible edited plan',planPanel,planTitle,'Planned','₹21.05','2099-12-30','Fictional revised note',true);
  await button('Mark completed manually',planPanel+' article button');
  await check(visiblePlan,'visible completed read-only plan',planPanel,planTitle,'Completed · read-only',
   '₹21.05','2099-12-30','Fictional revised note',false);
  await addPlan(cancelTitle,'3.45','2099-12-31','Fictional cancellation note');
  await check(visiblePlan,'visible second open plan',planPanel,cancelTitle,'Planned','₹3.45','2099-12-31','Fictional cancellation note',true);
  await button('Cancel plan',planPanel+' article button');
  await check(visiblePlan,'visible cancelled read-only plan',planPanel,cancelTitle,'Cancelled · read-only',
   '₹3.45','2099-12-31','Fictional cancellation note',false);
  pass('manual planned expense create, edit, complete and cancel');
  current='M3 monthly reminder create, clamp, restore anchor and archive';
  await nav('/app/recurring-reminders','Monthly reminders');
  const reminderPanel='section[aria-label="Manual monthly expense reminders"]';
  const reminderTitle='Fictional monthly browser expense';
  const reminderForm=reminderPanel+' > form';
  function visibleReminder(s,title,due,last,archived){
   const visible=node=>node.getClientRects().length>0&&!node.closest('[hidden]')&&getComputedStyle(node).visibility==='visible';
   const panel=[...document.querySelectorAll(s)].find(visible);
   const row=panel&&[...panel.querySelectorAll('article')].filter(visible)
    .find(node=>[...node.querySelectorAll('h2')].some(h=>visible(h)&&h.innerText.trim()===title));
   if(!row) return false;
   const fields=Object.fromEntries([...row.querySelectorAll('dt')].filter(visible)
    .map(label=>[label.innerText.trim(),label.nextElementSibling]).filter(([,value])=>value&&visible(value)));
   const date=(label,value)=>{
    const cell=fields[label];
    const time=cell?.querySelector('time');
    return value===null?!cell:Boolean(time&&visible(time)&&time.dateTime===value&&time.innerText.trim()===value);
   };
   return fields['Planned amount']?.innerText.trim()==='₹20.25'
    && fields['Monthly anchor day']?.innerText.trim()==='31'
    && fields.Note?.innerText.trim()==='Fictional monthly note'
    && date(archived?'Due date at archive (IST)':'Next due date (IST)',due)
    && date('Last completed occurrence (IST)',last)
    && (archived?row.querySelectorAll('form,button').length===0
      && [...row.querySelectorAll('p')].some(node=>visible(node)&&node.innerText.trim()==='Archived · read-only')
      :row.querySelectorAll('button').length===2);
  }
  await fill(reminderForm+' input[name=title]',reminderTitle);
  await fill(reminderForm+' input[name=amount]','20.25');
  await fill(reminderForm+' input[name=firstDueDate]','2028-01-31');
  await fill(reminderForm+' input[name=note]','Fictional monthly note');
  await button('Create monthly reminder',reminderForm+' button');
  await check(visibleReminder,'visible January reminder',reminderPanel,reminderTitle,'2028-01-31',null,false);
  await button('Complete occurrence manually',reminderPanel+' article button');
  await check(visibleReminder,'visible February clamp',reminderPanel,reminderTitle,'2028-02-29','2028-01-31',false);
  await button('Complete occurrence manually',reminderPanel+' article button');
  await check(visibleReminder,'visible March anchor restored',reminderPanel,reminderTitle,'2028-03-31','2028-02-29',false);
  await click(reminderPanel+' article input[type=checkbox]');
  await button('Archive series',reminderPanel+' article button');
  await check(visibleReminder,'visible archived series without controls',reminderPanel,reminderTitle,'2028-03-31','2028-02-29',true);
  pass('monthly reminder create, February clamp, March anchor restore and archive');
  current='M3 template draft review, manual save and stale reference';
  await nav('/app/transaction-templates','Transaction templates');
  const templatePanel='section[aria-label="Manual transaction templates"]';
  const templateTitle='Fictional browser template';
  const staleTitle='Fictional stale browser template';
  const templateNote='Fictional template-only note';
  const newTemplate=templatePanel+' > form';
  async function makeTemplate(title){
   await check(s=>[...document.querySelectorAll(s+' select[name=accountId] option')].some(node=>node.textContent==='M2 Statement Cash')
    && [...document.querySelectorAll(s+' select[name=categoryId] option')].some(node=>node.textContent==='Groceries'),
    'template account and category available',newTemplate);
   await fill(newTemplate+' input[name=title]',title);
   await fill(newTemplate+' select[name=accountId]',{text:'M2 Statement Cash'});
   await fill(newTemplate+' select[name=categoryId]',{text:'Groceries'});
   await fill(newTemplate+' input[name=amount]','11.05');
   await fill(newTemplate+' textarea[name=notes]',templateNote);
   await button('Create template',newTemplate+' button');
   await check((s,title)=>{
    const visible=node=>node.getClientRects().length>0&&!node.closest('[hidden]')&&getComputedStyle(node).visibility==='visible';
    return [...document.querySelectorAll(s+' article')].some(row=>visible(row)
     && [...row.querySelectorAll('h2')].some(node=>visible(node)&&node.innerText.trim()===title)
     && [...row.querySelectorAll('.money')].some(node=>visible(node)&&node.innerText.trim()==='₹11.05'));
   },'visible template with exact amount',templatePanel,title);
  }
  async function matchingTemplatePostings(){
   return evaluate(async note=>{
    const response=await fetch('/api/v1/transactions?search='+encodeURIComponent(note));
    const body=await response.json();
    return [response.status,body.items?.map(item=>[item.kind,item.amountPaise,item.notes,item.accountName,item.categoryName]),
     body.nextCursor??null];
   },templateNote);
  }
  await makeTemplate(templateTitle);
  assert.deepEqual(await matchingTemplatePostings(),[200,[],null]);
  const istToday=()=>evaluate(()=>{
   const parts=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Kolkata',year:'numeric',month:'2-digit',day:'2-digit'})
    .formatToParts(new Date());
   return ['year','month','day'].map(key=>parts.find(part=>part.type===key).value).join('-');
  });
  const beforeOpen=await istToday();
  await button('Open transaction draft',templatePanel+' article button');
  await check(()=>{
   const dialog=document.querySelector('dialog[open]');
   if(!dialog?.getClientRects().length||dialog.closest('[hidden]')||getComputedStyle(dialog).visibility!=='visible') return false;
   return dialog.querySelector('input[name=amount]')?.value==='11.05'
    && dialog.querySelector('select[name=accountId]')?.selectedOptions[0]?.textContent==='M2 Statement Cash'
    && dialog.querySelector('select[name=categoryId]')?.selectedOptions[0]?.textContent==='Groceries'
    && dialog.querySelector('input[name=kind]:checked')?.closest('label')?.textContent.trim()==='Expense'
    && dialog.querySelector('textarea[name=notes]')?.value==='Fictional template-only note';
  },'visible prefilled expense draft');
  const selectedDay=await evaluate(()=>document.querySelector('dialog[open] input[name=occurredAt]').value.slice(0,10));
  assert.ok([beforeOpen,await istToday()].includes(selectedDay));
  assert.deepEqual(await matchingTemplatePostings(),[200,[],null]);
  await click('dialog [aria-label="Close dialog"]');
  await noDialog();
  assert.deepEqual(await matchingTemplatePostings(),[200,[],null]);

  await button('Open transaction draft',templatePanel+' article button');
  await fill('dialog[open] input[name=amount]','0');
  await button('Save transaction','dialog[open] button[type=submit]');
  await check(()=>[...document.querySelectorAll('dialog[open] [role=alert]')].some(node=>
   node.getClientRects().length&&!node.closest('[hidden]')&&node.innerText.includes('positive INR amount')),
   'normal transaction rejects zero amount');
  assert.deepEqual(await matchingTemplatePostings(),[200,[],null]);
  await fill('dialog[open] input[name=amount]','11.05');
  await button('Save transaction','dialog[open] button[type=submit]');
  await noDialog();
  const postedTemplateResult=[200,[['expense','1105',templateNote,'M2 Statement Cash','Groceries']],null];
  assert.deepEqual(await matchingTemplatePostings(),postedTemplateResult);
  assert.deepEqual(await matchingTemplatePostings(),postedTemplateResult);

  await click(templatePanel+' article input[type=checkbox]');
  await button('Archive template',templatePanel+' article button');
  await check(s=>[...document.querySelectorAll(s+' article')].some(row=>row.getClientRects().length&&!row.closest('[hidden]')
   &&getComputedStyle(row).visibility==='visible'
   &&row.querySelector('h2')?.innerText.trim()==='Fictional browser template'
   &&row.innerText.includes('Archived · read-only')&&row.querySelectorAll('form,button').length===0),
   'visible archived template with no actions',templatePanel);

  await makeTemplate(staleTitle);
  assert.equal(await evaluate(async()=>{
   const me=await (await fetch('/api/v1/auth/me')).json();
   const categories=await (await fetch('/api/v1/categories')).json();
   const category=categories.items.find(item=>item.name==='Groceries'&&item.kind==='expense');
   if(!category) return 0;
   return (await fetch('/api/v1/categories/'+category.id,{method:'PATCH',
    headers:{'Content-Type':'application/json','X-CSRF-Token':me.csrfToken,'Idempotency-Key':crypto.randomUUID()},
    body:JSON.stringify({version:category.version,name:'Fictional revised template category'})})).status;
  }),200);
  await button('Open transaction draft',templatePanel+' article button');
  await check(()=>[...document.querySelectorAll('main [role=alert]')].some(node=>node.getClientRects().length
   &&!node.closest('[hidden]')&&getComputedStyle(node).visibility==='visible'&&node.innerText.includes('original account or category changed')),
   'visible stale-reference refusal');
  await noDialog();
  assert.deepEqual(await matchingTemplatePostings(),[200,[['expense','1105',templateNote,'M2 Statement Cash','Fictional revised template category']],null]);
  pass('template prefill and cancel preserve ledger, normal manual save posts once, archive and changed-reference denial');
  current='M3 owner upcoming and overdue forecast';
  await nav('/app/expense-forecast','Upcoming expenses');
  function visibleForecast(section, empty, title, total, dueDate){
   const visible=node=>node.getClientRects().length>0&&!node.closest('[hidden]')&&getComputedStyle(node).visibility==='visible';
   const panel=[...document.querySelectorAll('main section[aria-label]')].find(node=>visible(node)&&node.getAttribute('aria-label')===section);
   if(!panel) return false;
   const money=panel.querySelector('h2 .money');
   if(!money||!visible(money)||money.innerText.trim()!==total) return false;
   if(empty) return [...panel.querySelectorAll('p')].some(node=>visible(node)&&node.innerText.trim()===empty)
    && !panel.querySelector('li');
   const group=[...panel.querySelectorAll('h3 time')].find(node=>visible(node)&&node.dateTime===dueDate)?.closest('div');
   return Boolean(group&&[...group.querySelectorAll('li')].some(node=>visible(node)&&node.innerText.includes(title)));
  }
  await check(visibleForecast,'initial upcoming expenses empty','Upcoming','No upcoming expenses in this period.',null,'₹0.00',null);
  const fixture=await evaluate(async()=>{
   const me=await (await fetch('/api/v1/auth/me')).json();
   const response=await fetch('/api/v1/expense-forecast?days=30');
   const start=(await response.json()).asOfDate;
   const shift=days=>new Date(Date.parse(start+'T00:00:00Z')+days*86400000).toISOString().slice(0,10);
   const early=shift(2), late=shift(65), overdue=shift(-3);
   const post=async(path,data)=>{
    const result=await fetch('/api/v1/'+path,{method:'POST',headers:{'Content-Type':'application/json',
     'X-CSRF-Token':me.csrfToken,'Idempotency-Key':crypto.randomUUID()},body:JSON.stringify(data)});
    return result.status;
   };
   return { early,late,overdue,statuses:[
    await post('planned-payments',{title:'Fictional early forecast plan',amount:'10.05',dueDate:early}),
    await post('planned-payments',{title:'Fictional late forecast plan',amount:'2.10',dueDate:late}),
    await post('recurring-reminders',{title:'Fictional overdue forecast reminder',amount:'7.25',firstDueDate:overdue}),
   ] };
  });
  assert.deepEqual(fixture.statuses,[201,201,201]);
  // Remount the view after fixture writes so the request runs through the normal UI.
  await nav('/app','Overview');
  await nav('/app/expense-forecast','Upcoming expenses');
  await check(visibleForecast,'visible early exact upcoming amount','Upcoming',null,'Fictional early forecast plan · Planned payment · ₹10.05','₹10.05',fixture.early);
  await check(visibleForecast,'visible overdue reminder only','Overdue',null,'Fictional overdue forecast reminder · Monthly reminder · ₹7.25','₹7.25',fixture.overdue);
  const horizon='main label.month-select select';
  await fill(horizon,'60');
  await check(()=>{
   const [start,end]=[...document.querySelectorAll('main > p time')].map(node=>Date.parse(node.dateTime+'T00:00:00Z'));
   return document.querySelector('main label.month-select select')?.value==='60' && end-start===59*86400000
    && document.querySelector('section[aria-label=Upcoming] h2 .money')?.innerText.trim()==='₹10.05';
  },'60-day horizon still excludes late plan');
  await fill(horizon,'90');
  await check(visibleForecast,'90-day late plan and exact total','Upcoming',null,'Fictional late forecast plan · Planned payment · ₹2.10','₹12.15',fixture.late);
  assert.equal(await evaluate(()=>document.querySelector('section[aria-label=Upcoming]').innerText.includes('Fictional overdue forecast reminder')),false);
  pass('owner forecast shows exact IST due groups, overdue separation and 30/60/90 horizons');
  current='M3 clone draft isolation, explicit save and normal retry';
  const cloneFixture=await evaluate(async()=>{
   const me=await (await fetch('/api/v1/auth/me')).json();
   const accounts=(await (await fetch('/api/v1/accounts')).json()).items;
   const categories=(await (await fetch('/api/v1/categories')).json()).items;
   const account=accounts.find(item=>item.name==='Smoke Cash'&&!item.archivedAt);
   const destination=accounts.find(item=>item.name==='Smoke Savings'&&!item.archivedAt);
   const salary=categories.find(item=>item.name==='Salary'&&item.kind==='income'&&!item.archivedAt);
   if(!account||!destination||!salary) throw new Error('Missing fictional clone fixture references');
   async function write(path,method,data,status){
    const key=crypto.randomUUID();
    const response=await fetch('/api/v1'+path,{method,headers:{'Content-Type':'application/json',
     'X-CSRF-Token':me.csrfToken,'Idempotency-Key':key},body:JSON.stringify(data)});
    if(response.status!==status) throw new Error('Unexpected fictional clone fixture status');
    return {body:await response.json(),key};
   }
   const category=(await write('/categories','POST',{name:'Fictional clone expense category',kind:'expense'},201)).body;
   const entry={accountId:account.id,occurredAt:'2000-01-15T11:00:00+05:30'};
   const income=await write('/transactions','POST',{...entry,kind:'income',categoryId:salary.id,amount:'13.07',notes:'Fictional clone source income'},201);
   const expense=(await write('/transactions','POST',{...entry,kind:'expense',categoryId:category.id,amount:'2.03',notes:'Fictional clone source expense'},201)).body;
   const transfer=(await write('/transactions','POST',{...entry,kind:'transfer',destinationId:destination.id,amount:'1.02',notes:'Fictional clone source transfer'},201)).body;
   const voided=(await write('/transactions','POST',{...entry,kind:'expense',categoryId:category.id,amount:'1.01',notes:'Fictional clone source void'},201)).body;
   await write('/transactions/'+voided.id+'/void','POST',{version:voided.version,confirm:true},200);
   const label=(await write('/labels','POST',{name:'Fictional clone source label'},201)).body;
   await write('/transactions/'+income.body.id+'/labels','PATCH',{labelId:label.id,version:income.body.version,attached:true},200);
   const source=await (await fetch('/api/v1/transactions/'+income.body.id)).json();
   const labels=await (await fetch('/api/v1/transactions/'+income.body.id+'/labels')).json();
   return {source,sourceKey:income.key,sourceLabels:labels,expense,transfer,voided,category,labelId:label.id};
  });
  assert.ok(cloneFixture.sourceLabels.labels.some(label=>label.id===cloneFixture.labelId&&label.attached));
  await evaluate(()=>{
   const upstream=window.fetch.bind(window);
   window.cloneWrites=[];
   window.cloneLoseNext=false;
   window.fetch=async(resource,options)=>{
    const response=await upstream(resource,options);
    if(resource==='/api/v1/transactions'&&options?.method==='POST'){
     const entry={status:response.status,key:new Headers(options.headers).get('Idempotency-Key'),body:JSON.parse(options.body)};
     if(response.status===201) entry.id=(await response.clone().json()).id;
     window.cloneWrites.push(entry);
     if(response.status===201&&window.cloneLoseNext){
      window.cloneLoseNext=false;
      throw new TypeError('Fictional clone response lost after commit');
     }
    }
    return response;
   };
  });
  await nav('/app/transactions','Activity');
  async function chooseCloneSource(note,includeVoided=false){
   await fill('input[name=search]',note);
   if(includeVoided&&!await evaluate(()=>document.querySelector('input[name=includeVoided]').checked)){
    await click('input[name=includeVoided]');
   }
   await button('Apply filters');
   await button(note,'.history-results .ledger-row');
   await check(()=>document.querySelector('dialog[open] .detail-value')?.getClientRects().length,'visible clone source details');
  }
  function visibleCloneDraft(kind,amount,account,category,note){
   const dialog=document.querySelector('dialog[open]');
   if(!dialog?.getClientRects().length||dialog.closest('[hidden]')||getComputedStyle(dialog).visibility!=='visible') return false;
   return dialog.querySelector('input[name=kind]:checked')?.closest('label')?.textContent.trim()===kind
    && dialog.querySelector('input[name=amount]')?.value===amount
    && dialog.querySelector('select[name=accountId]')?.selectedOptions[0]?.textContent===account
    && dialog.querySelector('select[name=categoryId]')?.selectedOptions[0]?.textContent===category
    && dialog.querySelector('textarea[name=notes]')?.value===note
    && [...dialog.querySelectorAll('button')].some(node=>node.getClientRects().length&&node.innerText.trim()==='Cancel draft');
  }
  const istDay=()=>evaluate(()=>{
   const parts=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Kolkata',year:'numeric',month:'2-digit',day:'2-digit'})
    .formatToParts(new Date());
   return ['year','month','day'].map(key=>parts.find(part=>part.type===key).value).join('-');
  });
  async function financialCloneSnapshot(month,accountId){
   return evaluate(async (month,accountId)=>{
    const [dashboard,account]=await Promise.all([fetch('/api/v1/dashboard?month='+month),fetch('/api/v1/accounts/'+accountId)]);
    const d=await dashboard.json(), a=await account.json();
    return [dashboard.status,account.status,d.incomePaise,d.expensesPaise,d.netFlowPaise,a.balancePaise];
   },month,accountId);
  }
  async function searchClonePostings(note){
   return evaluate(async note=>{
    const response=await fetch('/api/v1/transactions?search='+encodeURIComponent(note));
    const body=await response.json();
    return [response.status,body.items?.map(item=>item.id).sort()];
   },note);
  }

  await chooseCloneSource(cloneFixture.expense.notes);
  await button('Clone as draft','dialog[open] button');
  await check(visibleCloneDraft,'visible expense draft copies exact fields',
   'Expense','2.03','Smoke Cash','Fictional clone expense category',cloneFixture.expense.notes);
  await button('Cancel draft','dialog[open] button');
  await noDialog();
  assert.deepEqual(await evaluate(()=>window.cloneWrites),[]);
  assert.deepEqual(await searchClonePostings(cloneFixture.expense.notes),[200,[cloneFixture.expense.id]]);

  await chooseCloneSource(cloneFixture.source.notes);
  const referenceDay=await istDay();
  await button('Clone as draft','dialog[open] button');
  await check(visibleCloneDraft,'visible income draft copies exact fields','Income','13.07','Smoke Cash','Salary',cloneFixture.source.notes);
  const draftDate=await evaluate(()=>document.querySelector('dialog[open] input[name=occurredAt]').value);
  assert.ok([referenceDay,await istDay()].includes(draftDate.slice(0,10)));
  assert.notEqual(draftDate.slice(0,10),'2000-01-15');
  assert.equal(await evaluate(()=>document.querySelector('dialog[open] section[aria-label="Transaction labels"]')===null),true);
  assert.deepEqual(await evaluate(()=>window.cloneWrites),[]);
  const cloneAccountId=cloneFixture.source.accountId, monthOfClone=draftDate.slice(0,7);
  const beforeClone=await financialCloneSnapshot(monthOfClone,cloneAccountId);
  assert.deepEqual(beforeClone.slice(0,2),[200,200]);
  await evaluate(()=>{window.cloneLoseNext=true;});
  await button('Save transaction','dialog[open] button[type=submit]');
  await button('Retry original request','dialog[open] button');
  await noDialog();
  const cloneWrites=await evaluate(()=>window.cloneWrites);
  assert.equal(cloneWrites.length,2);
  assert.deepEqual(cloneWrites[1],cloneWrites[0]);
  const cloneWrite=cloneWrites[0];
  assert.equal(cloneWrite.status,201);
  assert.match(cloneWrite.key,/^[a-f0-9-]{36}$/);
  assert.match(cloneWrite.id,/^[a-f0-9-]{36}$/);
  assert.notEqual(cloneWrite.key,cloneFixture.sourceKey);
  assert.notEqual(cloneWrite.id,cloneFixture.source.id);
  assert.deepEqual(cloneWrite.body,{kind:'income',accountId:cloneAccountId,categoryId:cloneFixture.source.categoryId,
   amount:'13.07',occurredAt:draftDate+':00+05:30',notes:cloneFixture.source.notes});
  assert.deepEqual(await searchClonePostings(cloneFixture.source.notes),[200,[cloneFixture.source.id,cloneWrite.id].sort()]);
  const afterClone=await financialCloneSnapshot(monthOfClone,cloneAccountId);
  assert.deepEqual(afterClone,[200,200,(BigInt(beforeClone[2])+1307n).toString(),beforeClone[3],
   (BigInt(beforeClone[4])+1307n).toString(),(BigInt(beforeClone[5])+1307n).toString()]);
  assert.deepEqual(await evaluate(async (source,created)=>{
   const paths=['/transactions/'+source,'/transactions/'+source+'/labels','/transactions/'+created+'/labels'];
   const responses=await Promise.all(paths.map(path=>fetch('/api/v1'+path)));
   const [original,oldLabels,newLabels]=await Promise.all(responses.map(response=>response.json()));
   return [responses.map(response=>response.status),original,oldLabels,newLabels.labels.filter(label=>label.attached)];
  },cloneFixture.source.id,cloneWrite.id),[[200,200,200],cloneFixture.source,cloneFixture.sourceLabels,[]]);

  current='M3 archived reference, transfer and voided source clone guards';
  await chooseCloneSource(cloneFixture.expense.notes);
  assert.equal(await evaluate(async category=>{
   const me=await (await fetch('/api/v1/auth/me')).json();
   return (await fetch('/api/v1/categories/'+category.id,{method:'PATCH',
    headers:{'Content-Type':'application/json','X-CSRF-Token':me.csrfToken,'Idempotency-Key':crypto.randomUUID()},
    body:JSON.stringify({version:category.version,archived:true})})).status;
  },cloneFixture.category),200);
  await button('Clone as draft','dialog[open] button');
  await check(()=>[...document.querySelectorAll('dialog[open] [role=alert]')].some(node=>node.getClientRects().length
   &&!node.closest('[hidden]')&&getComputedStyle(node).visibility==='visible'
   &&node.innerText.includes('original account or category changed')),'visible archived reference refusal');
  assert.equal(await evaluate(()=>document.querySelector('dialog[open] form button[type=submit]')===null),true);
  await button('Cancel draft','dialog[open] button');
  await noDialog();
  await chooseCloneSource(cloneFixture.transfer.notes);
  await check(()=>[...document.querySelectorAll('dialog[open] p')].some(node=>node.getClientRects().length
   &&!node.closest('[hidden]')&&getComputedStyle(node).visibility==='visible'
   &&node.innerText.includes('Cloning is unavailable for transfers')),'visible transfer refusal');
  await click('dialog [aria-label="Close dialog"]');
  await noDialog();
  await chooseCloneSource(cloneFixture.voided.notes,true);
  assert.equal(await evaluate(()=>[...document.querySelectorAll('dialog[open] button')].some(node=>node.innerText==='Clone as draft')),false);
  await click('dialog [aria-label="Close dialog"]');
  await noDialog();
  assert.equal(await evaluate(()=>window.cloneWrites.length),2);
  assert.deepEqual(await financialCloneSnapshot(monthOfClone,cloneAccountId),afterClone);
  pass('clone keeps source and labels, cancels without POST, posts once by same-key retry, and refuses archived, transfer and voided sources');
  const savedFilterOwnerPresetId = await (async()=>{
   current='M3 saved Activity filters persist, apply, rename and remove';
   const savedFilterPanel='section[aria-label="Saved history filters"]';
   const savedFilterOriginal='Fictional saved income preset';
   const savedFilterRenamed='Fictional renamed income preset';
   const savedFilterTemporary='Fictional removable preset';
   const savedFilterQuery='Browser income';
   const savedFilterDate='2026-06-04';
   const savedFilterSnapshot=()=>evaluate(async()=>{
    const savedFilterPaths=['/transactions?search=Browser%20income','/dashboard?month=2026-06',
     '/exports/transactions','/exports/personal.csv'];
    return Promise.all(savedFilterPaths.map(async savedFilterPath=>{
     const savedFilterResponse=await fetch('/api/v1'+savedFilterPath);
     const savedFilterBytes=await savedFilterResponse.arrayBuffer();
     const savedFilterHash=await crypto.subtle.digest('SHA-256',savedFilterBytes);
     return [savedFilterResponse.status,[...new Uint8Array(savedFilterHash)].map(value=>value.toString(16).padStart(2,'0')).join('')];
    }));
   });
   const savedFilterBefore=await savedFilterSnapshot();
   assert.deepEqual(savedFilterBefore.map(result=>result[0]),[200,200,200,200]);
   await nav('/app/transactions','Activity');
   await fill('input[name=search]',savedFilterQuery);
   await fill('select[name=kind]','income');
   await fill('input[name=from]',savedFilterDate);
   await fill('input[name=to]',savedFilterDate);
   if(await evaluate(()=>document.querySelector('input[name=includeVoided]').checked)) await click('input[name=includeVoided]');
   await button('Apply filters','section.filters button');
   await check(()=>[...document.querySelectorAll('.history-results .ledger-row')].some(node=>
    node.getClientRects().length&&!node.closest('[hidden]')&&node.innerText.includes('Browser income')),'visible saved-filter baseline row');

   const savedFilterSaveForm=savedFilterPanel+' > form';
   function savedFilterNamed(panel,name){
    const visible=node=>node.getClientRects().length>0&&!node.closest('[hidden]')&&getComputedStyle(node).visibility==='visible';
    return [...document.querySelectorAll(panel+' article h3')].some(node=>visible(node)&&node.innerText.trim()===name);
   }
   async function savedFilterSave(name){
    await fill(savedFilterSaveForm+' input[name=name]',name);
    await button('Save current filters',savedFilterSaveForm+' button');
    await check(savedFilterNamed,'visible saved filter '+name,savedFilterPanel,name);
   }
   async function savedFilterMarkRow(name){
    const marked=await evaluate((panel,name)=>{
     const rows=[...document.querySelectorAll(panel+' article')];
     for(const row of rows) row.removeAttribute('data-saved-filter-ci');
     const found=rows.find(row=>row.getClientRects().length&&!row.closest('[hidden]')
      &&row.querySelector('h3')?.innerText.trim()===name);
     if(!found) return false;
     found.setAttribute('data-saved-filter-ci','selected');
     return true;
    },savedFilterPanel,name);
    assert.equal(marked,true);
    return savedFilterPanel+' article[data-saved-filter-ci=selected]';
   }
   await savedFilterSave(savedFilterOriginal);
   await savedFilterSave(savedFilterTemporary);
   const savedFilterPrimaryRow=await savedFilterMarkRow(savedFilterOriginal);
   await fill(savedFilterPrimaryRow+' input[name=name]',savedFilterRenamed);
   await button('Rename',savedFilterPrimaryRow+' form button');
   await check(savedFilterNamed,'visible renamed filter',savedFilterPanel,savedFilterRenamed);
   const savedFilterRemoveRow=await savedFilterMarkRow(savedFilterTemporary);
   await click(savedFilterRemoveRow+' input[type=checkbox]');
   await button('Remove',savedFilterRemoveRow+' form button');
   await check((panel,name)=>!Array.from(document.querySelectorAll(panel+' article h3')).some(node=>node.innerText.trim()===name)
    && Array.from(document.querySelectorAll(panel+' article h3')).length===1,
    'confirmed filter removal',savedFilterPanel,savedFilterTemporary);

   await evaluate(()=>{document.documentElement.dataset.savedFilterReload='before';});
   await command('Page.reload');
   await check(()=>location.pathname==='/app/transactions'&&document.documentElement.dataset.savedFilterReload!=='before',
    'new Activity document after reload');
   await heading('Activity');
   await check(savedFilterNamed,'renamed filter survives reload',savedFilterPanel,savedFilterRenamed);
   assert.equal(await evaluate((panel,name)=>[...document.querySelectorAll(panel+' article h3')]
    .some(node=>node.innerText.trim()===name),savedFilterPanel,savedFilterTemporary),false);
   const savedFilterApplyRow=await savedFilterMarkRow(savedFilterRenamed);
   await button('Apply saved filter',savedFilterApplyRow+' button');
   await check((date,query)=>{
    const form=document.querySelector('section.filters form');
    const rows=[...document.querySelectorAll('.history-results .ledger-row')].filter(node=>
     node.getClientRects().length&&!node.closest('[hidden]')&&getComputedStyle(node).visibility==='visible');
    return form?.querySelector('input[name=search]')?.value===query
     && form.querySelector('select[name=kind]')?.value==='income'
     && form.querySelector('input[name=from]')?.value===date
     && form.querySelector('input[name=to]')?.value===date
     && rows.length===1&&rows[0].innerText.includes(query);
   },'preset restores controls and actual history result',savedFilterDate,savedFilterQuery);
   assert.deepEqual(await savedFilterSnapshot(),savedFilterBefore);
   const savedFilterList=await evaluate(async()=>{
    const response=await fetch('/api/v1/saved-history-filters');
    const body=await response.json();
    return [response.status,body.items];
   });
   assert.equal(savedFilterList[0],200);
   assert.equal(savedFilterList[1].length,1);
   const savedFilterItem=savedFilterList[1][0];
   assert.deepEqual(Object.keys(savedFilterItem).sort(),['id','name','version']);
   assert.equal(savedFilterItem.name,savedFilterRenamed);
   assert.deepEqual(await evaluate(async markers=>{
    const contains=store=>Array.from({length:store.length},(_,i)=>store.key(i))
     .some(key=>markers.some(marker=>[key,store.getItem(key)].some(value=>value?.includes(marker))));
    return [contains(localStorage),contains(sessionStorage),(await indexedDB.databases()).length,(await caches.keys()).length];
   },[savedFilterItem.id,savedFilterOriginal,savedFilterRenamed,savedFilterTemporary,savedFilterQuery]),[false,false,0,0]);
   pass('saved Activity filters survive reload, rename, apply and remove without browser persistence or financial change');
   return savedFilterItem.id;
  })();
  const savedRuleOwnerId = await (async()=>{
   current='M3 explicit category suggestion in an unsaved draft';
   const savedRulePanel='section[aria-label="Category suggestion rules"]';
   const savedRuleNote='Fictional LITERAL.* purchase';
   await nav('/app/preferences','Settings');
   await fill(savedRulePanel+' > form input[name=name]','Fictional rule');
   await fill(savedRulePanel+' > form input[name=needle]','literal.*');
   await fill(savedRulePanel+' > form select[name=categoryId]',{text:'Smoke expense'});
   await button('Add rule',savedRulePanel+' > form button');
   await check(s=>document.querySelector(s+' article legend')?.innerText==='Edit Fictional rule','created visible rule',savedRulePanel);
   await fill(savedRulePanel+' article input[name=name]','Fictional renamed rule');
   await button('Save rule',savedRulePanel+' article button');
   await check(s=>document.querySelector(s+' article legend')?.innerText==='Edit Fictional renamed rule','renamed visible rule',savedRulePanel);
   const savedRuleRow=await evaluate(async()=>{
    const savedRuleResponse=await fetch('/api/v1/category-rules');
    return (await savedRuleResponse.json()).items.find(item=>item.name==='Fictional renamed rule');
   });
   assert.ok(savedRuleRow?.id);
   await evaluate(()=>{
    const savedRuleFetch=window.fetch.bind(window);
    window.savedRulePosts=0;
    window.fetch=(resource,options)=>{
     if(resource==='/api/v1/transactions'&&options?.method==='POST') window.savedRulePosts++;
     return savedRuleFetch(resource,options);
    };
   });
   await button('New transaction','.sidebar-add');
   await fill('dialog[open] textarea[name=notes]',savedRuleNote);
   await check(()=>[...document.querySelectorAll('dialog[open] button')].some(node=>node.getClientRects().length
    &&node.innerText.includes('Use suggested category: Smoke expense')),'visible literal category suggestion');
   assert.equal(await evaluate(()=>document.querySelector('dialog[open] select[name=categoryId]').value),'');
   await button('Use suggested category: Smoke expense','dialog[open] button');
   assert.equal(await evaluate(()=>document.querySelector('dialog[open] select[name=categoryId]').value),savedRuleRow.categoryId);
   assert.equal(await evaluate(()=>window.savedRulePosts),0);
   await click('dialog[open] .type-picker label','Transfer');
   await check(()=>document.querySelector('dialog[open] select[name=destinationId]')!==null
    &&![...document.querySelectorAll('dialog[open] button')].some(node=>node.innerText.includes('Use suggested category')),
    'transfer does not offer a category suggestion');
   await click('dialog [aria-label="Close dialog"]');
   await noDialog();
   assert.deepEqual(await evaluate(async note=>{
    const savedRuleResponse=await fetch('/api/v1/transactions?search='+encodeURIComponent(note));
    return [window.savedRulePosts,savedRuleResponse.status,(await savedRuleResponse.json()).items.length];
   },savedRuleNote),[0,200,0]);
   pass('category rule requires explicit draft acceptance and cancel sends no posting');
   return savedRuleRow.id;
  })();
  {
   current='M3 bulk expense category review and explicit confirmation';
   const bulkPanel='section[aria-label="Bulk expense category"]';
   const bulkCategory=await evaluate(async()=>{
    const me=await (await fetch('/api/v1/auth/me')).json();
    const response=await fetch('/api/v1/categories',{method:'POST',headers:{'Content-Type':'application/json',
     'X-CSRF-Token':me.csrfToken,'Idempotency-Key':crypto.randomUUID()},
     body:JSON.stringify({name:'Fictional CI bulk destination',kind:'expense'})});
    if(response.status!==201) throw new Error('Fictional bulk category fixture failed');
    const upstream=window.fetch.bind(window);
    window.bulkCategoryPosts=0;
    window.fetch=(resource,options)=>{
     if(resource==='/api/v1/bulk-expense-category'&&options?.method==='POST') window.bulkCategoryPosts++;
     return upstream(resource,options);
    };
    return (await response.json()).id;
   });
   await nav('/app/transactions','Activity');
   await fill('input[name=search]','Browser expense');
   await button('Apply filters','section.filters button');
   await check(s=>document.querySelectorAll(s+' input[type=checkbox]').length===2,'two visible batch candidates',bulkPanel);
   async function bulkReview(){
    await click(bulkPanel+' label:nth-of-type(1) input[type=checkbox]');
    await click(bulkPanel+' label:nth-of-type(2) input[type=checkbox]');
    await check((s,id)=>[...document.querySelectorAll(s+' select option')].some(option=>option.value===id),'bulk destination option ready',bulkPanel,bulkCategory);
    await fill(bulkPanel+' select',bulkCategory);
    await button('Review category change',bulkPanel+' button');
   }
   await bulkReview();
   await button('Cancel selection',bulkPanel+' button');
   assert.equal(await evaluate(()=>window.bulkCategoryPosts),0);
   await bulkReview();
   await button('Confirm category change',bulkPanel+' button');
   await check(()=>[...document.querySelectorAll('.history-results .ledger-row')].filter(row=>
    row.getClientRects().length&&row.innerText.includes('Fictional CI bulk destination')).length===2,
    'both expense rows display the confirmed category');
   assert.equal(await evaluate(()=>window.bulkCategoryPosts),1);
   pass('bulk expense review cancels without POST and confirms exactly one atomic batch');
  }
  {
   current='M2 reversible category report exclusion';
   await nav('/app/transactions','Activity');
   await fill('input[name=search]','Browser expense');
   await button('Apply filters','section.filters button');
   await button('Browser expense','.history-results .ledger-row');
   await button('Exclude from category reports','dialog[open] button');
   await check(()=>document.querySelector('dialog[open] section[aria-label="Category report inclusion"]')?.innerText
    .includes('Excluded from category reports'),'visible excluded status');
   await button('Include in category reports','dialog[open] button');
   await check(()=>document.querySelector('dialog[open] section[aria-label="Category report inclusion"]')?.innerText
    .includes('Included in category reports'),'visible restored status');
   await click('dialog [aria-label="Close dialog"]');
   await noDialog();
   pass('report inclusion is reversible in transaction detail');
  }
  await storage();
  await signOut();

  current='M2 second owner and signed-out isolation';
  // The application enforces 300 API requests per IP per 60 seconds. The long first-owner
  // synthetic journey and the second owner share the runner's loopback IP. Give the
  // second owner a fresh rate window without weakening any production limit.
  await delay(61_000);
  await signIn(input.otherEmail,input.otherPassword);
  assert.deepEqual(await evaluate(async()=>{
   const response=await fetch('/api/v1/exports/personal.csv');
   const csv=await response.text();
   return [response.status,csv.includes('Smoke Cash'),csv.includes('M2 Statement Cash')];
  }),[200,true,false]);
  await nav('/app/reconciliation','Reconcile statements');
  await check(()=>document.querySelectorAll('section[aria-label="Statement balance comparison"] option').length>1,
   'second owner accounts');
  assert.equal(await evaluate(()=>[...document.querySelectorAll('section[aria-label="Statement balance comparison"] option')]
   .some(node=>node.textContent==='M2 Statement Cash')),false);
  assert.equal(await evaluate(()=>document.querySelectorAll('section[aria-label="Statement balance comparison"] dd').length),0);
  assert.equal(await evaluate(async foreign=>{
   const identity=await (await fetch('/api/v1/auth/me')).json();
   return (await fetch('/api/v1/accounts/'+foreign+'/reconcile',{method:'POST',
    headers:{'Content-Type':'application/json','X-CSRF-Token':identity.csrfToken},
    body:JSON.stringify({cutoffExclusive:'2026-08-15T00:00:00+05:30',statementBalance:'-20.00'})})).status;
  },accountId),404);
  current='M3 second owner budget isolation';
  await nav('/app/budgets','Budgets');
  await fill('input[type=month]','2026-08');
  await check(s=>document.querySelector(s)?.textContent.includes('No budgets set for this month.'),
   'second owner has no August budgets',budgetPanel);
  assert.equal(await evaluate(s=>document.querySelectorAll(s+' .detail-list').length,budgetPanel),0);
  pass('second owner cannot see the first owner’s August budget');
  current='M3 second owner savings goal isolation';
  await nav('/app/goals','Savings goals');
  await check(s=>{
   const visible=node=>node.getClientRects().length>0&&!node.closest('[hidden]')&&getComputedStyle(node).visibility==='visible';
   const panel=[...document.querySelectorAll(s)].find(visible);
   return Boolean(panel&&[...panel.querySelectorAll('p')].some(node=>visible(node)&&node.innerText.trim()==='No savings goals yet.')
    && panel.querySelectorAll('article').length===0);
  },'second owner goal panel is visibly empty',goalPanel);
  assert.deepEqual(await evaluate(async()=>{
   const response=await fetch('/api/v1/goals');
   const body=await response.json();
   return [response.status,body.items?.length];
  }),[200,0]);
  pass('second owner cannot read the first owner’s manual savings goal');
  current='M3 second owner planned payment isolation';
  await nav('/app/planned-payments','Planned payments');
  await check(s=>{
   const visible=node=>node.getClientRects().length>0&&!node.closest('[hidden]')&&getComputedStyle(node).visibility==='visible';
   const panel=[...document.querySelectorAll(s)].find(visible);
   return Boolean(panel&&[...panel.querySelectorAll('p')].some(node=>visible(node)&&node.innerText.trim()==='No planned payments yet.')
    && panel.querySelectorAll('article').length===0);
  },'second owner plan panel is visibly empty',planPanel);
  assert.deepEqual(await evaluate(async()=>{
   const response=await fetch('/api/v1/planned-payments');
   const body=await response.json();
   return [response.status,body.items?.length];
  }),[200,0]);
  pass('second owner cannot read the first owner’s plans');
  current='M3 second owner monthly reminder isolation';
  await nav('/app/recurring-reminders','Monthly reminders');
  await check(s=>{
   const visible=node=>node.getClientRects().length>0&&!node.closest('[hidden]')&&getComputedStyle(node).visibility==='visible';
   const panel=[...document.querySelectorAll(s)].find(visible);
   return Boolean(panel&&[...panel.querySelectorAll('p')].some(node=>visible(node)&&node.innerText.trim()==='No monthly reminders yet.')
    && panel.querySelectorAll('article').length===0);
  },'second owner reminder panel is visibly empty',reminderPanel);
  assert.deepEqual(await evaluate(async()=>{
   const response=await fetch('/api/v1/recurring-reminders');
   const body=await response.json();
   return [response.status,body.items?.length];
  }),[200,0]);
  pass('second owner cannot read the first owner’s recurring reminders');
  current='M3 second owner transaction template isolation';
  await nav('/app/transaction-templates','Transaction templates');
  await check(s=>{
   const visible=node=>node.getClientRects().length>0&&!node.closest('[hidden]')&&getComputedStyle(node).visibility==='visible';
   const panel=[...document.querySelectorAll(s)].find(visible);
   return Boolean(panel&&[...panel.querySelectorAll('p')].some(node=>visible(node)&&node.innerText.trim()==='No transaction templates yet.')
    && panel.querySelectorAll('article').length===0);
  },'second owner template panel is visibly empty',templatePanel);
  assert.deepEqual(await evaluate(async()=>{
   const response=await fetch('/api/v1/transaction-templates');
   const body=await response.json();
   return [response.status,body.items?.length];
  }),[200,0]);
  pass('second owner cannot read the first owner’s transaction templates');
  current='M3 second owner forecast isolation';
  await nav('/app/expense-forecast','Upcoming expenses');
  await check(visibleForecast,'second owner upcoming visibly empty','Upcoming','No upcoming expenses in this period.',null,'₹0.00',null);
  await check(visibleForecast,'second owner overdue visibly empty','Overdue','No overdue expenses.',null,'₹0.00',null);
  assert.deepEqual(await evaluate(async()=>{
   const response=await fetch('/api/v1/expense-forecast?days=90');
   const body=await response.json();
   return [response.status,body.upcoming?.dates.length,body.overdue?.dates.length];
  }),[200,0,0]);
  pass('second owner cannot read the first owner’s upcoming or overdue items');
  current='M3 second owner clone source isolation';
  await nav('/app/transactions','Activity');
  await fill('input[name=search]',cloneFixture.source.notes);
  await button('Apply filters');
  await check(()=>[...document.querySelectorAll('.history-results .state')].some(node=>node.getClientRects().length
   &&!node.closest('[hidden]')&&getComputedStyle(node).visibility==='visible'
   &&node.innerText.includes('No matching transactions')),'visible empty history for foreign clone source');
  assert.deepEqual(await evaluate(async (source,created)=>{
   const results=await Promise.all([source,created].map(id=>fetch('/api/v1/transactions/'+id)));
   return results.map(response=>response.status);
  },cloneFixture.source.id,cloneWrite.id),[404,404]);
  assert.deepEqual(await searchClonePostings(cloneFixture.source.notes),[200,[]]);
  pass('second owner cannot open source or cloned transaction');
  {
   current='M3 second owner saved history filter isolation';
   const savedFilterSecondPanel='section[aria-label="Saved history filters"]';
   await nav('/app/transactions','Activity');
   await check(panel=>{
    const section=document.querySelector(panel);
    return Boolean(section&&[...section.querySelectorAll('p')].some(node=>node.getClientRects().length
     &&!node.closest('[hidden]')&&getComputedStyle(node).visibility==='visible'&&node.innerText.trim()==='No saved filters yet.')
     && !section.querySelector('article'));
   },'second owner visibly has no saved history filters',savedFilterSecondPanel);
   assert.deepEqual(await evaluate(async savedFilterId=>{
    const list=await fetch('/api/v1/saved-history-filters');
    const apply=await fetch('/api/v1/saved-history-filters/'+savedFilterId+'/apply');
    const body=await list.json();
    return [list.status,body.items,apply.status];
   },savedFilterOwnerPresetId),[200,[],404]);
   pass('second owner cannot list or apply the first owner’s saved filters');
  }
  {
   current='M3 second owner category rule isolation';
   await nav('/app/preferences','Settings');
   const savedRulePanel='section[aria-label="Category suggestion rules"]';
   try {
    await check(s=>document.querySelector(s+' > form')?.getClientRects().length>0,'second owner rule settings loaded',savedRulePanel);
   } catch (error) {
    const statuses=await evaluate(async()=>Promise.all(['/api/v1/auth/me','/api/v1/categories','/api/v1/category-rules'].map(async path=>(await fetch(path)).status)));
    console.log('Second-owner rule readiness HTTP status classes:',statuses.map(statusClass));
    throw error;
   }
   assert.equal(await evaluate(s=>document.querySelectorAll(s+' article').length,savedRulePanel),0);
   assert.deepEqual(await evaluate(async savedRuleId=>{
    const savedRuleMe=await (await fetch('/api/v1/auth/me')).json();
    const savedRuleList=await fetch('/api/v1/category-rules');
    const savedRuleChange=await fetch('/api/v1/category-rules/'+savedRuleId,{method:'PATCH',
     headers:{'Content-Type':'application/json','X-CSRF-Token':savedRuleMe.csrfToken,'Idempotency-Key':crypto.randomUUID()},
     body:JSON.stringify({action:'remove',version:2,confirm:true})});
    return [savedRuleList.status,(await savedRuleList.json()).items,savedRuleChange.status];
   },savedRuleOwnerId),[200,[],404]);
   pass('second owner cannot list or remove the first owner’s category rule');
  }
  await signOut();
  pass('category report, signed reconciliation, and second-owner isolation');
 } else if(input.stage==='split-clone'){
  current='M3 actual split-clone fictional owner setup';
  await signIn(input.email,input.password);
  const fixture=await evaluate(async()=>{
   const me=await (await fetch('/api/v1/auth/me')).json();
   const accounts=(await (await fetch('/api/v1/accounts')).json()).items;
   const account=accounts.find(a=>a.name==='Smoke Cash'&&!a.archivedAt);
   if(!account||me.isAdmin||me.plan!=='free') throw new Error('Missing fictional owner or account');
   async function write(path,method,data,status){
    const key=crypto.randomUUID();
    const response=await fetch('/api/v1'+path,{method,headers:{'Content-Type':'application/json',
     'X-CSRF-Token':me.csrfToken,'Idempotency-Key':key},body:JSON.stringify(data)});
    if(response.status!==status) throw new Error('Unexpected split fixture write status');
    return {body:await response.json(),key};
   }
   const a=(await write('/categories','POST',{name:'Fictional split clone category A',kind:'expense'},201)).body;
   const b=(await write('/categories','POST',{name:'Fictional split clone category B',kind:'expense'},201)).body;
   const note='Fictional split clone source expense';
   const created=await write('/transactions','POST',{kind:'expense',accountId:account.id,categoryId:a.id,
    amount:'2.03',occurredAt:'2026-06-17T06:30:00Z',notes:note},201);
   const path='/transactions/'+created.body.id;
   const allocations=[{categoryId:a.id,amountPaise:'103'},{categoryId:b.id,amountPaise:'100'}]
    .sort((a,b)=>a.categoryId.localeCompare(b.categoryId));
   const split=(await write(path+'/expense-category-split','PUT',{version:created.body.version,allocations},200)).body;
   const detailResponse=await fetch('/api/v1'+path);
   const splitResponse=await fetch('/api/v1'+path+'/expense-category-split');
   const balanceResponse=await fetch('/api/v1/accounts/'+account.id);
   if([detailResponse,splitResponse,balanceResponse].some(r=>r.status!==200)) throw new Error('Missing fictional split state');
   return {source:await detailResponse.json(),split:await splitResponse.json(),expectedAllocations:allocations,
    splitReceipt:split,balance:(await balanceResponse.json()).balancePaise,sourceKey:created.key};
  });
  assert.equal(fixture.source.syntheticCloneSource,true);
  assert.equal(fixture.source.version,2);
  assert.equal(fixture.source.amountPaise,'203');
  assert.deepEqual(fixture.split,{version:2,editable:true,allocations:fixture.expectedAllocations});
  assert.deepEqual(fixture.splitReceipt,{version:2,changed:true,allocations:fixture.expectedAllocations});
  current='M3 fictional ledger workbook UI';
  await nav('/app/preferences','Settings');
  await evaluate(()=>{
   const clickLink=HTMLAnchorElement.prototype.click;
   const upstream=window.fetch.bind(window);
   window.xlsxDownload=null;
   window.xlsxLink=null;
   window.fetch=async(resource,options)=>{
    const response=await upstream(resource,options);
    if(resource==='/api/v1/exports/personal.xlsx'){
     const bytes=new Uint8Array(await response.clone().arrayBuffer());
     let binary='';
     for(let i=0;i<bytes.length;i+=8192) binary+=String.fromCharCode(...bytes.subarray(i,i+8192));
     window.xlsxDownload={status:response.status, mime:response.headers.get('content-type'),
      disposition:response.headers.get('content-disposition'), cache:response.headers.get('cache-control'), base64:btoa(binary)};
    }
    return response;
   };
   HTMLAnchorElement.prototype.click=function(){
    if(this.download==='expenseer-personal.xlsx'&&this.href.startsWith('blob:')){
     window.xlsxLink={filename:this.download,blob:true};
     return;
    }
    return clickLink.call(this);
   };
  });
  await button('Download personal XLSX');
  await check(()=>document.querySelector('section[aria-label="Personal XLSX export"]')?.innerText.includes('Personal XLSX download started.'),
   'ledger workbook download initiated');
  const workbook=await evaluate(()=>({response:window.xlsxDownload,link:window.xlsxLink}));
  assert.deepEqual(workbook.link,{filename:'expenseer-personal.xlsx',blob:true});
  assert.equal(workbook.response.status,200);
  assert.equal(workbook.response.mime,'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  assert.equal(workbook.response.disposition,'attachment; filename="expenseer-personal.xlsx"');
  assert.equal(workbook.response.cache,'private, no-store');
  const decoded=spawnSync('python3',['ci/check-personal-xlsx.py'],{
   input:Buffer.from(workbook.response.base64,'base64'),encoding:'utf8',maxBuffer:48*1024*1024});
  assert.equal(decoded.status,0,'Independent browser workbook validation failed');
  const ledger=JSON.parse(decoded.stdout);
  assert.equal(ledger.Accounts.some(row=>row[0]===fixture.source.accountId&&row[1]==='Smoke Cash'),true);
  assert.equal(ledger.Categories.some(row=>row[0]===fixture.source.categoryId&&row[1]==='Fictional split clone category A'),true);
  assert.deepEqual(ledger.Transactions.filter(row=>row[0]===fixture.source.id),[[fixture.source.id,'expense','INR',
   fixture.source.accountId,'',fixture.source.categoryId,'2.03',fixture.source.occurredAt,'',fixture.source.notes]]);
  assert.equal(await evaluate(async()=> (await fetch('/api/v1/exports/personal.xlsx?month=2026-06')).status),400);
  pass('fictional owner ledger workbook requested via actual Settings download action, independent ZIP and XML checked, exact row once');
  const sourceId=fixture.source.id;
  const sourcePath='/api/v1/transactions/'+sourceId+'/fixture-clone';
  await evaluate(path=>{
   const upstream=window.fetch.bind(window);
   window.splitCloneWrites=[];
   window.splitCloneLoseNext=false;
   window.fetch=async(resource,options)=>{
    const response=await upstream(resource,options);
    if(resource===path&&options?.method==='POST'){
     const body=await response.clone().json();
     const entry={status:response.status,key:new Headers(options.headers).get('Idempotency-Key'),
      body:JSON.parse(options.body),id:body.id??null,version:body.version??null,code:body.error?.code??null};
     window.splitCloneWrites.push(entry);
     if(response.status===201&&window.splitCloneLoseNext){
      window.splitCloneLoseNext=false;
      throw new TypeError('Fictional split clone response lost after commit');
     }
    }
    return response;
   };
  },sourcePath);
  await nav('/app/transactions','Activity');
  async function openSplitSource(){
   await fill('input[name=search]',fixture.source.notes);
   await button('Apply filters');
   await button(fixture.source.notes,'.history-results .ledger-row');
   await check(()=>document.querySelector('dialog[open] .detail-value')?.getClientRects().length,'visible split source detail');
   await button('Clone as draft','dialog[open] button');
   await check((account,category,note)=>{
    const dialog=document.querySelector('dialog[open]');
    return dialog?.getClientRects().length&&dialog.querySelector('input[name=amount]')?.value==='2.03'
     && dialog.querySelector('select[name=accountId]')?.value===account
     && dialog.querySelector('select[name=categoryId]')?.value===category
     && dialog.querySelector('textarea[name=notes]')?.value===note
     && dialog.innerText.includes('Saving also copies any category split.');
   },'visible split clone draft with exact amount and references',fixture.source.accountId,fixture.source.categoryId,fixture.source.notes);
  }
  async function splitSnapshot(){
   return evaluate(async (id,account,note)=>{
    const responses=await Promise.all(['/api/v1/transactions/'+id,'/api/v1/transactions/'+id+'/expense-category-split',
     '/api/v1/accounts/'+account,'/api/v1/transactions?search='+encodeURIComponent(note)].map(path=>fetch(path)));
    if(responses.some(r=>r.status!==200)) throw new Error('Unexpected split snapshot status');
    const [source,split,accountRow,history]=await Promise.all(responses.map(r=>r.json()));
    return {source,split,balance:accountRow.balancePaise,ids:history.items.map(row=>row.id).sort()};
   },sourceId,fixture.source.accountId,fixture.source.notes);
  }
  const before={source:fixture.source,split:fixture.split,balance:fixture.balance,ids:[sourceId]};
  await openSplitSource();
  await button('Cancel draft','dialog[open] button');
  await noDialog();
  assert.deepEqual(await evaluate(()=>window.splitCloneWrites),[]);
  assert.deepEqual(await splitSnapshot(),before);
  pass('split clone draft is visible and cancel performs no write');

  current='M3 split clone deterministic conflict and retry after lost committed response';
  await openSplitSource();
  await fill('dialog[open] input[name=amount]','2.04');
  await button('Save transaction','dialog[open] button[type=submit]');
  await check(()=>document.querySelector('dialog[open] p[role="alert"]')?.innerText.includes('Keep the original account, category, and amount'),
   'modified split amount rejected and editable form retained');
  const rejected=await evaluate(()=>window.splitCloneWrites);
  assert.equal(rejected.length,1);
  assert.equal(rejected[0].status,409);
  assert.equal(rejected[0].code,'split_clone_posting_changed');
  assert.equal(await evaluate(()=>document.querySelector('dialog[open] section[aria-label="Unresolved transaction requests"]')===null),true);
  assert.deepEqual(await splitSnapshot(),before);
  await fill('dialog[open] input[name=amount]','2.03');
  const draftDate=await evaluate(()=>document.querySelector('dialog[open] input[name=occurredAt]').value);
  await evaluate(()=>{window.splitCloneLoseNext=true;});
  await button('Save transaction','dialog[open] button[type=submit]');
  await check(()=>Boolean(document.querySelector('dialog[open] section[aria-label="Unresolved transaction requests"]')),
   'lost split clone response shows modal same-key retry');
  assert.equal(await evaluate(()=>[...document.querySelectorAll('dialog[open] button')]
   .some(b=>b.innerText.trim()==='Start a separate transaction')),false);
  const committed=await evaluate(()=>window.splitCloneWrites);
  assert.equal(committed.length,2);
  assert.equal(committed[1].status,201);
  assert.equal(committed[1].version,2);
  await button('Retry original request','dialog[open] button');
  await noDialog();
  const attempts=await evaluate(()=>window.splitCloneWrites);
  assert.equal(attempts.length,3);
  assert.deepEqual(attempts[2],attempts[1]);
  const result=attempts[1];
  assert.match(result.id,/^[a-f0-9-]{36}$/);
  assert.match(result.key,/^[a-f0-9-]{36}$/);
  assert.notEqual(result.id,sourceId);
  assert.notEqual(result.key,fixture.sourceKey);
  assert.notEqual(result.key,rejected[0].key);
  assert.deepEqual(result.body,{version:fixture.source.version,transaction:{kind:'expense',
   accountId:fixture.source.accountId,categoryId:fixture.source.categoryId,amount:'2.03',
   occurredAt:draftDate+':00+05:30',notes:fixture.source.notes}});
  assert.equal(await evaluate(()=>document.querySelector('section[aria-label="Unresolved transaction requests"]')===null),true);
  const after=await splitSnapshot();
  assert.deepEqual(after,{...before,balance:(BigInt(before.balance)-203n).toString(),ids:[sourceId,result.id].sort()});
  const cloned=await evaluate(async id=>{
   const detail=await fetch('/api/v1/transactions/'+id);
   const splits=await fetch('/api/v1/transactions/'+id+'/expense-category-split');
   if(detail.status!==200||splits.status!==200) throw new Error('Missing split clone receipt');
   return {detail:await detail.json(),state:await splits.json()};
  },result.id);
  assert.equal(cloned.detail.id,result.id);
  assert.equal(cloned.detail.version,2);
  assert.equal(cloned.detail.amountPaise,'203');
  assert.equal(cloned.detail.accountId,fixture.source.accountId);
  assert.equal(cloned.detail.categoryId,fixture.source.categoryId);
  assert.equal(cloned.detail.notes,fixture.source.notes);
  assert.deepEqual(cloned.state,{version:2,editable:true,allocations:fixture.expectedAllocations});
  current='M3 read-only category split panel and fictional historical state';
  const historical=await evaluate(async accountId=>{
   const me=await (await fetch('/api/v1/auth/me')).json();
   async function write(path,method,data,status){
    const response=await fetch('/api/v1'+path,{method,headers:{'Content-Type':'application/json',
     'X-CSRF-Token':me.csrfToken,'Idempotency-Key':crypto.randomUUID()},body:JSON.stringify(data)});
    if(response.status!==status) throw new Error('Unexpected historical panel fixture write status');
    return response.json();
   }
   const a=await write('/categories','POST',{name:'Fictional panel history A',kind:'expense'},201);
   const b=await write('/categories','POST',{name:'Fictional panel history B',kind:'expense'},201);
   const note='Fictional category split historical panel';
   const source=await write('/transactions','POST',{kind:'expense',accountId,categoryId:a.id,
    amount:'4.09',occurredAt:'2026-06-17T08:15:00Z',notes:note},201);
   const path='/transactions/'+source.id;
   const allocations=[{categoryId:a.id,amountPaise:'203'},{categoryId:b.id,amountPaise:'206'}]
    .sort((a,b)=>a.categoryId.localeCompare(b.categoryId));
   const split=await write(path+'/expense-category-split','PUT',{version:source.version,allocations},200);
   const activeNote='Fictional category split active archived draft';
   const active=await write('/transactions','POST',{kind:'expense',accountId,categoryId:a.id,
    amount:'4.09',occurredAt:'2026-06-17T08:20:00Z',notes:activeNote},201);
   const activeSplit=await write('/transactions/'+active.id+'/expense-category-split','PUT',{version:active.version,allocations},200);
   await write('/categories/'+b.id,'PATCH',{version:b.version,archived:true},200);
   const voided=await write(path+'/void','POST',{version:split.version,confirm:true},200);
   return {id:source.id,note,version:voided.version,allocations,
    activeId:active.id,activeNote,activeVersion:activeSplit.version,archivedCategoryId:b.id};
  },fixture.source.accountId);
  assert.equal(historical.version,3);
  await evaluate(path=>{
   const upstream=window.fetch.bind(window);
   window.splitPanelRequests=[];
   window.splitDraftMutations=[];
   window.splitPanelMode='normal';
   window.splitMutationWrites=[];
   window.splitMutationLoseNext=false;
   window.fetch=async(resource,options)=>{
    const method=options?.method??'GET';
    if(typeof resource==='string'&&resource.startsWith('/api/v1/')&&method!=='GET') {
     window.splitDraftMutations.push({path:resource,method});
    }
    if(typeof resource==='string'&&/\/expense-category-split$/.test(resource)){
     window.splitPanelRequests.push({path:resource,method});
     const response=await upstream(resource,options);
     if(resource===path&&['PUT','DELETE'].includes(method)){
      const body=await response.clone().json();
      window.splitMutationWrites.push({method,status:response.status,key:new Headers(options.headers).get('Idempotency-Key'),
       request:JSON.parse(options.body),receipt:body});
      if(response.status===200&&window.splitMutationLoseNext){
       window.splitMutationLoseNext=false;
       throw new TypeError('Fictional split response lost after commit');
      }
     }
     if(resource===path&&method==='GET'&&response.status===200&&window.splitPanelMode!=='normal'){
      const body=await response.clone().json();
      if(window.splitPanelMode==='stale') return Response.json({...body,version:body.version+1});
      if(window.splitPanelMode==='invalid-total') return Response.json({...body,allocations:body.allocations.map((row,i)=>
       i===0?{...row,amountPaise:(BigInt(row.amountPaise)+1n).toString()}:row)});
      if(window.splitPanelMode==='missing-label') return Response.json({...body,allocations:body.allocations.map((row,i)=>
       i===0?{...row,categoryId:'ffffffff-ffff-4fff-8fff-ffffffffffff'}:row)});
      if(window.splitPanelMode==='denied') return Response.json({error:{code:'not_found',
       message:'This API route is unavailable.'}},{status:404});
     }
     return response;
    }
    return upstream(resource,options);
   };
  },'/api/v1/transactions/'+sourceId+'/expense-category-split');
  const panelSelector='dialog[open] section[aria-label="Category split"]';
  async function panelOpen(note,includeVoided=false,exactId){
   await fill('input[name=search]',note);
   if(includeVoided&&!await evaluate(()=>document.querySelector('input[name=includeVoided]').checked)) await click('input[name=includeVoided]');
   await button('Apply filters');
   if(exactId){
    const place=await evaluate(async (note,id,voided)=>{
     const query=new URLSearchParams({search:note});
     if(voided) query.set('includeVoided','true');
     const response=await fetch('/api/v1/transactions?'+query);
     if(response.status!==200) throw new Error('Unexpected panel history response');
     const items=(await response.json()).items;
     return {index:items.findIndex(row=>row.id===id),count:items.length};
    },note,exactId,includeVoided);
    assert.ok(place.index>=0);
    await check((place,note)=>{
     const rows=document.querySelectorAll('.history-results .ledger-row');
     return rows.length===place.count&&rows[place.index]?.getClientRects().length
      &&rows[place.index].innerText.includes(note);
    },'visible exact panel source row',place,note);
    await evaluate(index=>document.querySelectorAll('.history-results .ledger-row')[index].click(),place.index);
   } else await button(note,'.history-results .ledger-row');
   await check(()=>document.querySelector('dialog[open] .detail-value')?.getClientRects().length,'visible panel transaction detail');
  }
  async function panelClose(){
   await click('dialog [aria-label="Close dialog"]');
   await noDialog();
  }
  function panelRows(selector){
   const panel=document.querySelector(selector);
   if(!panel?.getClientRects().length) return null;
   return [...panel.querySelectorAll('.detail-pair')].map(row=>[row.querySelector('dt').innerText.trim(),
    row.querySelector('dd').innerText.trim()]).sort((a,b)=>a[0].localeCompare(b[0]));
  }
  async function panelExpected(version,editable,rows){
   const metadata='Version '+version+' · '+(editable?'Eligible for editing':'Read only (voided expense)');
   const controls=editable?(rows.length?['Edit split draft','Clear category split']:['Edit split draft']):[];
   const expected={metadata:true,preview:true,count:rows.length,rows,buttons:controls.map(label=>[label,false])};
   let accepted;
   await until(async()=>{
    // A refresh can replace the DOM between CDP calls; assert one complete, consistent snapshot.
    const observed=await evaluate((selector,metadata)=>{
     const panel=document.querySelector(selector);
     if(!panel?.getClientRects().length) return null;
     const pairs=[...panel.querySelectorAll('.detail-pair')];
     return {metadata:panel.innerText.includes(metadata),preview:panel.innerText.includes('Read-only preview'),
      count:pairs.length,rows:pairs.map(row=>[row.querySelector('dt').innerText.trim(),
       row.querySelector('dd').innerText.trim()]).sort((a,b)=>a[0].localeCompare(b[0])),
      buttons:[...panel.querySelectorAll('button')].map(button=>[button.innerText.trim(),button.disabled])};
    },panelSelector,metadata);
    if(JSON.stringify(observed)!==JSON.stringify(expected)) return false;
    accepted=observed;return true;
   },'visible category split preview with exact revision, rows and enabled controls');
   assert.deepEqual(accepted,expected);
  }
  await panelOpen(fixture.source.notes,false,sourceId);
  await panelExpected(2,true,[['Fictional split clone category A','₹1.03'],['Fictional split clone category B','₹1.00']]);
  await panelClose();
  assert.ok((await evaluate(()=>window.splitPanelRequests)).some(r=>r.path==='/api/v1/transactions/'+sourceId+'/expense-category-split'&&r.method==='GET'));

  current='M3 category split panel stale and denied response fail closed';
  for(const [mode,expected,buttonText] of [
   ['stale','This transaction changed. Refresh its details to view the current split.','Refresh transaction details'],
   ['invalid-total','The category split could not be verified. Please reload it.','Try again'],
   ['missing-label','The category split could not be verified. Please reload it.','Try again'],
   ['denied','This API route is unavailable.','Try again'],
  ]){
   await evaluate(value=>{window.splitPanelMode=value;},mode);
   await panelOpen(fixture.source.notes,false,sourceId);
   await check((selector,message)=>document.querySelector(selector+' [role="alert"]')?.innerText.includes(message),
    'visible panel failure without category allocations',panelSelector,expected);
   assert.deepEqual(await evaluate(panelRows,panelSelector),[]);
   assert.equal(await evaluate(selector=>document.querySelector(selector).innerText.includes('No category split'),panelSelector),false);
   assert.equal(await evaluate(selector=>document.querySelector(selector).innerText.includes('Fictional split clone category A'),panelSelector),false);
   await evaluate(()=>{window.splitPanelMode='normal';});
   await button(buttonText,panelSelector+' button');
   await panelExpected(2,true,[['Fictional split clone category A','₹1.03'],['Fictional split clone category B','₹1.00']]);
   await panelClose();
  }
  pass('category split preview hides stale, unverified-label and denied replies and explicitly recovers');

  current='M3 category split panel no split, income and archived voided display';
  await panelOpen('Browser expense');
  await check(selector=>document.querySelector(selector)?.innerText.includes('No category split'),'visible unallocated fictional expense',panelSelector);
  assert.deepEqual(await evaluate(panelRows,panelSelector),[]);
  await panelClose();
  const beforeIncome=await evaluate(()=>window.splitPanelRequests.length);
  await panelOpen('Browser income');
  assert.equal(await evaluate(selector=>document.querySelector(selector)===null,panelSelector),true);
  assert.equal(await evaluate(()=>window.splitPanelRequests.length),beforeIncome);
  await panelClose();
  await panelOpen(historical.note,true,historical.id);
  await panelExpected(historical.version,false,[['Fictional panel history A','₹2.03'],['Fictional panel history B (Archived)','₹2.06']]);
  await panelClose();
  assert.ok((await evaluate(()=>window.splitPanelRequests)).some(r=>r.path==='/api/v1/transactions/'+historical.id+'/expense-category-split'&&r.method==='GET'));
  assert.ok((await evaluate(()=>window.splitPanelRequests)).every(r=>r.method==='GET'));
  pass('read-only panel shows exact category labels and paise, no split, no income request, archived voided state and no mutations');
  current='M3 category split draft validation and cancel without financial changes';
  if(await evaluate(()=>document.querySelector('input[name=includeVoided]').checked)) await click('input[name=includeVoided]');
  const draftSelector=panelSelector+' [aria-label="Category split draft"]';
  const validationSelector=draftSelector+' [aria-label="Split draft validation"]';
  async function draftOpen(){
   await button('Edit split draft',panelSelector+' button');
   await check(selector=>document.querySelector(selector)?.getClientRects().length&&
    document.querySelector(selector)?.querySelectorAll('fieldset').length>=2,
    'visible editable split draft and available categories',draftSelector);
   assert.equal(await evaluate(selector=>document.querySelector(selector).innerText.includes('Draft preview'),draftSelector),true);
   assert.deepEqual(await evaluate(selector=>[...document.querySelectorAll(selector+' button')].map(b=>b.innerText.trim())
    .filter(text=>/save|apply|submit/i.test(text)),draftSelector),['Save category split']);
   assert.equal(await evaluate(selector=>document.querySelector(selector+' form, '+selector+' [type="submit"]')===null,draftSelector),true);
  }
  async function draftMessage(value){
   await check((selector,value)=>document.querySelector(selector)?.innerText.includes(value),
    'visible exact split draft validation',validationSelector,value);
  }
  function draftRows(selector){
   return [...document.querySelectorAll(selector+' fieldset')].map(row=>[
    row.querySelector('select').value,row.querySelector('input').value]);
  }
  const originalDraft=fixture.expectedAllocations.map(row=>[row.categoryId,row.amountPaise==='103'?'1.03':'1.00']);
  const committedBeforeDraft=await splitSnapshot();
  await panelOpen(fixture.source.notes,false,sourceId);
  await panelExpected(2,true,[['Fictional split clone category A','₹1.03'],['Fictional split clone category B','₹1.00']]);
  await draftOpen();
  assert.deepEqual(await evaluate(draftRows,draftSelector),originalDraft);
  await draftMessage('Draft totals match. No changes have been saved.');
  await draftMessage('Remaining: ₹0.00');
  assert.deepEqual(await evaluate(selector=>{
   const [first,second]=document.querySelectorAll(selector+' select');
   const duplicate=[...first.options].find(option=>option.value===second.value);
   const ordinary=[...first.options].some(option=>option.textContent==='Salary');
   const archived=[...first.options].some(option=>option.textContent?.includes('Fictional panel history B'));
   return [Boolean(duplicate?.disabled),ordinary,archived];
  },draftSelector),[true,false,false]);
  const amountSelector=draftSelector+' fieldset:first-of-type input';
  const categorySelector=draftSelector+' fieldset:first-of-type select';
  const originalAmount=originalDraft[0][1];
  const nudged=originalAmount==='1.03'?'1.04':'1.01';
  const lowered=originalAmount==='1.03'?'1.02':'0.99';
  await fill(amountSelector,'1.001');
  await draftMessage('Enter rupees with up to two decimal places on every line.');
  assert.equal(await evaluate(selector=>[...document.querySelectorAll(selector+' button')].find(b=>b.innerText==='Save category split').disabled,draftSelector),true);
  await fill(amountSelector,'0');
  await draftMessage('Every allocation must be greater than zero.');
  await fill(amountSelector,nudged);
  await draftMessage('Overallocated: ₹0.01');
  await draftMessage('The allocations must add up exactly to the expense amount.');
  await fill(amountSelector,lowered);
  await draftMessage('Remaining: ₹0.01');
  await fill(amountSelector,originalAmount);
  await draftMessage('Draft totals match. No changes have been saved.');
  // A disabled duplicate option is not normally selectable. Force a synthetic
  // change event to verify the shared validator also rejects malformed UI input.
  await fill(categorySelector,originalDraft[1][0]);
  await draftMessage('Use each expense category only once.');
  await fill(categorySelector,originalDraft[0][0]);
  await draftMessage('Draft totals match. No changes have been saved.');
  assert.deepEqual(await evaluate(draftRows,draftSelector),originalDraft);
  await button('Cancel split draft',draftSelector+' button');
  await panelExpected(2,true,[['Fictional split clone category A','₹1.03'],['Fictional split clone category B','₹1.00']]);
  assert.deepEqual(await splitSnapshot(),committedBeforeDraft);
  await panelClose();
  pass('draft validates exact decimal sum, duplicate and unavailable category options; cancel preserves committed rows');

  current='M3 empty split draft cardinality and current-revision reset';
  await panelOpen('Browser expense');
  await check(selector=>document.querySelector(selector)?.innerText.includes('No category split'),'empty committed split before draft',panelSelector);
  await draftOpen();
  assert.deepEqual(await evaluate(draftRows,draftSelector),[['',''],['','']]);
  await draftMessage('Choose a category and enter an amount on every line.');
  assert.equal(await evaluate(selector=>[...document.querySelectorAll(selector+' fieldset button')].every(b=>b.disabled),draftSelector),true);
  for(let count=3;count<=8;count++){
   await button('Add allocation',draftSelector+' button');
   await check((selector,count)=>document.querySelectorAll(selector+' fieldset').length===count,
    'draft allocation count '+count,draftSelector,count);
  }
  assert.equal(await evaluate(selector=>[...document.querySelectorAll(selector+' button')]
   .find(b=>b.innerText.trim()==='Add allocation')?.disabled,draftSelector),true);
  for(let count=7;count>=2;count--){
   await button('Remove allocation',draftSelector+' fieldset:last-of-type button');
   await check((selector,count)=>document.querySelectorAll(selector+' fieldset').length===count,
    'draft allocation count '+count,draftSelector,count);
  }
  assert.equal(await evaluate(selector=>[...document.querySelectorAll(selector+' fieldset button')].every(b=>b.disabled),draftSelector),true);
  await button('Cancel split draft',draftSelector+' button');
  await check(selector=>document.querySelector(selector)?.innerText.includes('No category split'),'cancel restores empty persisted panel',panelSelector);
  await panelClose();

  await panelOpen(fixture.source.notes,false,sourceId);
  await panelExpected(2,true,[['Fictional split clone category A','₹1.03'],['Fictional split clone category B','₹1.00']]);
  await draftOpen();
  await fill(amountSelector,nudged);
  await draftMessage('Overallocated: ₹0.01');
  await panelClose();
  await evaluate(()=>{window.splitPanelMode='stale';});
  await panelOpen(fixture.source.notes,false,sourceId);
  await check(selector=>document.querySelector(selector+' [role="alert"]')?.innerText.includes('This transaction changed.'),
   'stale detail cannot show old draft',panelSelector);
  assert.equal(await evaluate(selector=>document.querySelector(selector)===null,draftSelector),true);
  assert.equal(await evaluate(selector=>[...document.querySelectorAll(selector+' button')]
   .some(b=>b.innerText.trim()==='Edit split draft'),panelSelector),false);
  await evaluate(()=>{window.splitPanelMode='normal';});
  await button('Refresh transaction details',panelSelector+' button');
  await panelExpected(2,true,[['Fictional split clone category A','₹1.03'],['Fictional split clone category B','₹1.00']]);
  await draftOpen();
  assert.deepEqual(await evaluate(draftRows,draftSelector),originalDraft);
  await draftMessage('Draft totals match. No changes have been saved.');
  await button('Cancel split draft',draftSelector+' button');
  await panelClose();
  pass('empty draft bounds two to eight rows; closed or stale detail discards unsaved input');

  current='M3 active archived allocation draft requires explicit reallocation';
  await panelOpen(historical.activeNote,false,historical.activeId);
  await panelExpected(historical.activeVersion,true,[['Fictional panel history A','₹2.03'],['Fictional panel history B (Archived)','₹2.06']]);
  await draftOpen();
  assert.equal(await evaluate((selector,archivedId)=>{
   const chosen=[...document.querySelectorAll(selector+' select')].find(select=>select.value===archivedId);
   return Boolean(chosen?.selectedOptions[0]?.disabled&&chosen.selectedOptions[0].textContent.includes('(Archived)'));
  },draftSelector,historical.archivedCategoryId),true);
  await draftMessage('Choose an active expense category for every allocation.');
  await button('Cancel split draft',draftSelector+' button');
  await panelExpected(historical.activeVersion,true,[['Fictional panel history A','₹2.03'],['Fictional panel history B (Archived)','₹2.06']]);
  await panelClose();
  assert.deepEqual(await splitSnapshot(),committedBeforeDraft);
  assert.deepEqual(await evaluate(()=>window.splitDraftMutations),[]);
  assert.ok((await evaluate(()=>window.splitPanelRequests)).every(r=>r.method==='GET'));
  pass('unsaved and cancelled draft controls never submit any mutation; archived committed allocation stays intact');

  current='M3 split allocation-aware report before editing';
  const istDay=value=>new Date(Date.parse(value)+19800000).toISOString().slice(0,10);
  const reportDays=[istDay(fixture.source.occurredAt),istDay(cloned.detail.occurredAt)].sort();
  const reportFrom=reportDays[0],reportThrough=reportDays[1];
  const reportRange={from:new Date(reportFrom+'T00:00:00+05:30').toISOString(),
   to:new Date(Date.parse(reportThrough+'T00:00:00+05:30')+86400000).toISOString()};
  const reportSelector='section[aria-label="Category report results"]';
  async function checkSplitReport(expected){
   await nav('/app/reports/categories','Category reports');
   await fill('section[aria-label="Report dates"] label:nth-of-type(1) input',reportFrom);
   await fill('section[aria-label="Report dates"] label:nth-of-type(2) input',reportThrough);
   await button('View report');
   await check((selector,rows)=>{
    const report=document.querySelector(selector);
    if(!report?.getClientRects().length||!report.textContent.includes('Expense category allocations are included.')) return false;
    return rows.every(([label,money,count])=>[...report.querySelectorAll('.category-row')].some(row=>
     row.querySelector('strong')?.textContent===label&&row.querySelector('.money')?.textContent===money
     &&row.querySelector('small')?.textContent===count+' '+(count===1?'record':'records')));
   },'visible allocation-aware category report and exact contributions',reportSelector,expected);
   const report=await evaluate(async range=>{
    const response=await fetch('/api/v1/reports/categories?'+new URLSearchParams(range));
    if(response.status!==200) throw new Error('Missing synthetic owner report');
    return response.json();
   },reportRange);
   assert.equal(report.allocationAware,true);
   assert.equal(report.ok,true);
   for(const [name,money,count] of expected){
    const group=report.groups.find(g=>g.categoryName===name);
    assert.ok(group);
    assert.equal(group.count,count);
    assert.equal(group.amountPaise,BigInt(money.slice(1).replace('.','')).toString());
   }
   assert.equal(report.groups.filter(g=>g.kind==='expense').reduce((sum,g)=>sum+BigInt(g.amountPaise),0n).toString(),report.expensesPaise);
   return report;
  }
  const reportBefore=await checkSplitReport([['Fictional split clone category A','₹2.06',2],
   ['Fictional split clone category B','₹2.00',2],['Fictional panel history A','₹2.03',1],['Fictional panel history B','₹2.06',1]]);
  current='M3 split allocation-aware category budgets before editing';
  const budgetMonth=istDay(fixture.source.occurredAt).slice(0,7);
  const cloneBudgetMonth=istDay(cloned.detail.occurredAt).slice(0,7);
  const sameBudgetMonth=budgetMonth===cloneBudgetMonth;
  const budgetA=fixture.expectedAllocations.find(row=>row.amountPaise==='103').categoryId;
  const budgetB=fixture.expectedAllocations.find(row=>row.amountPaise==='100').categoryId;
  const budgetNames=['Fictional split clone category A','Fictional split clone category B'];
  const splitBudgetPanel='section[aria-label="Monthly category budgets"]';
  const budgetMoney=value=>{
   const absolute=BigInt(value)<0n?-BigInt(value):BigInt(value);
   return '₹'+(absolute/100n)+'.'+String(absolute%100n).padStart(2,'0');
  };
  // Synthetic-only diagnostics: preserve requests and responses; retain no payloads, ids or credentials.
  await evaluate(()=>{
   const upstream=window.fetch.bind(window);
   window.splitBudgetDiagnostic=null;
   window.fetch=async(resource,options)=>{
    const diagnostic=window.splitBudgetDiagnostic;
    const write=resource==='/api/v1/budgets'&&options?.method==='PATCH';
    const read=typeof resource==='string'&&resource.startsWith('/api/v1/budgets?')&&(options?.method??'GET')==='GET';
    if(!diagnostic||(!write&&!read)) return upstream(resource,options);
    const entry={monthMatches:false,status:null,code:'pending'};
    if(write){
     diagnostic.requests++;
     if(diagnostic.outcomes.length<3) diagnostic.outcomes.push(entry);
     try{entry.monthMatches=JSON.parse(options.body).month===diagnostic.expectedMonth;}catch{entry.monthMatches=false;}
    }else{
     diagnostic.reads++;
     if(diagnostic.readOutcomes.length<3) diagnostic.readOutcomes.push(entry);
     entry.monthMatches=new URLSearchParams(resource.slice('/api/v1/budgets?'.length)).get('month')===diagnostic.expectedMonth;
    }
    try{
     const response=await upstream(resource,options);
     entry.status=response.status;
     entry.code=response.ok?'ok':'other';
     if(!response.ok){
      const body=await response.clone().json().catch(()=>null);
      const codes=['invalid_input','stale_version','budget_limit','archived_category','not_found','csrf_denied',
       'origin_denied','sign_in_required','workspace_required','idempotency_mismatch','rate_limited','request_failed'];
      if(codes.includes(body?.error?.code)) entry.code=body.error.code;
     }
     return response;
    }catch(error){entry.code='network_error';throw error;}
   };
  });
  function budgetControlState(selector,month,name){
   const panel=document.querySelector(selector);
   const form=panel?.querySelector('form.field-stack');
   const category=form?.querySelector('select[name=categoryId]');
   return {monthMatches:document.querySelector('input[type=month]')?.value===month,
    selectedMatches:category?.selectedOptions[0]?.textContent===name,
    formPresent:!!form,formValid:!!form?.matches(':valid'),
    submitDisabled:!!form?.querySelector('button')?.disabled,
    alertPresent:!!panel?.querySelector('[role="alert"]')};
  }
  const safeBudgetControl=state=>Object.fromEntries(['monthMatches','selectedMatches','formPresent','formValid',
   'submitDisabled','alertPresent'].map(key=>[key,state?.[key]===true]));
  async function checkSplitBudgets(month,spent,create=false){
   // Always remount the existing budget page to read current ledger allocations.
   await nav('/app/transactions','Activity');
   await nav('/app/budgets','Budgets');
   await fill('input[type=month]',month);
   await check(s=>document.querySelector(s)?.textContent.includes('Spending follows expense category allocations'), 'visible allocation-aware budgets',splitBudgetPanel);
   if(create){
    for(const [index,name] of budgetNames.entries()){
     await check((s,label)=>[...document.querySelectorAll(s+' select[name=categoryId] option')].some(o=>o.textContent===label),
      'available fictional budget category',splitBudgetPanel,name);
     await fill(splitBudgetPanel+' select[name=categoryId]',{text:name});
     await fill(splitBudgetPanel+' form.field-stack input[name=limit]',index===0?'2.00':'1.50');
     await evaluate(expectedMonth=>{window.splitBudgetDiagnostic={expectedMonth,requests:0,outcomes:[],reads:0,readOutcomes:[]};},month);
     const beforeControls=await evaluate(budgetControlState,splitBudgetPanel,month,name);
     try{
      await button('Set budget',splitBudgetPanel+' button');
      await check((s,label)=>[...document.querySelectorAll(s+' h2')].some(h=>h.textContent===label),
       'new fictional budget created',splitBudgetPanel,name);
     }catch(error){
      try{
       const diagnostic=await evaluate(()=>({requests:window.splitBudgetDiagnostic?.requests,
        outcomes:window.splitBudgetDiagnostic?.outcomes,reads:window.splitBudgetDiagnostic?.reads,
        readOutcomes:window.splitBudgetDiagnostic?.readOutcomes}));
       const afterControls=await evaluate(budgetControlState,splitBudgetPanel,month,name);
       const codes=['pending','ok','other','network_error','invalid_input','stale_version','budget_limit','archived_category',
        'not_found','csrf_denied','origin_denied','sign_in_required','workspace_required','idempotency_mismatch','rate_limited','request_failed'];
       const safeCount=count=>Number.isSafeInteger(count)&&count>=0?Math.min(count,100):null;
       const safeOutcomes=entries=>Array.isArray(entries)?entries.slice(0,3).map(entry=>({
        monthMatches:entry?.monthMatches===true,
        status:Number.isInteger(entry?.status)&&entry.status>=100&&entry.status<=599?entry.status:null,
        code:codes.includes(entry?.code)?entry.code:'other'})):[];
       console.error('BROWSER BUDGET DIAGNOSTIC '+JSON.stringify({
        requests:safeCount(diagnostic?.requests),outcomes:safeOutcomes(diagnostic?.outcomes),
        reads:safeCount(diagnostic?.reads),readOutcomes:safeOutcomes(diagnostic?.readOutcomes),
        before:safeBudgetControl(beforeControls),after:safeBudgetControl(afterControls)}));
      }catch{console.error('BROWSER BUDGET DIAGNOSTIC unavailable');}
      throw error;
     }
    }
   }
   const limits=['200','150'];
   const expected=budgetNames.map((name,index)=>{
    const spentPaise=String(spent[index]);
    const remaining=(BigInt(limits[index])-BigInt(spentPaise)).toString();
    return {name,limitPaise:limits[index],spentPaise,remainingPaise:remaining,overBudget:BigInt(remaining)<0n,
     display:[budgetMoney(limits[index]),budgetMoney(spentPaise),budgetMoney(remaining)]};
   });
   await check((s,rows)=>rows.every(row=>{
    const heading=[...document.querySelectorAll(s+' h2')].find(h=>h.textContent===row.name);
    const detail=heading?.parentElement?.querySelector('.detail-list');
    return detail&&JSON.stringify([...detail.querySelectorAll('dd')].map(d=>d.textContent.trim()))===JSON.stringify(row.display)
     &&detail.textContent.includes(row.overBudget?'Over budget by':'Remaining');
   }),'rendered exact allocated budget usage and remainder',splitBudgetPanel,expected);
   const result=await evaluate(async month=>{
    const response=await fetch('/api/v1/budgets?'+new URLSearchParams({month}));
    if(response.status!==200) throw new Error('Missing synthetic owner budget response');
    return response.json();
   },month);
   assert.equal(result.month,month);
   assert.equal(result.allocationAware,true);
   const selected=[budgetA,budgetB].map(id=>result.items.find(row=>row.categoryId===id));
   assert.deepEqual(selected.map(({categoryName,limitPaise,spentPaise,remainingPaise,overBudget,version})=>({categoryName,limitPaise,spentPaise,remainingPaise,overBudget,version})),
    expected.map(({name,limitPaise,spentPaise,remainingPaise,overBudget})=>({categoryName:name,limitPaise,spentPaise,remainingPaise,overBudget,version:1})));
   return selected;
  }
  const cloneA=sameBudgetMonth?103:0,cloneB=sameBudgetMonth?100:0;
  const beforeBudgetLedger=await splitSnapshot();
  const budgetBefore=await checkSplitBudgets(budgetMonth,[103+cloneA,100+cloneB],true);
  assert.deepEqual(await splitSnapshot(),beforeBudgetLedger);
  await nav('/app/transactions','Activity');
  current='M3 split draft real stale version, explicit review and committed replay';
  const unchanged=await splitSnapshot();
  await panelOpen(fixture.source.notes,false,sourceId);
  await draftOpen();
  const stalePost=await evaluate(async source=>{
   const identity=await (await fetch('/api/v1/auth/me')).json();
   const response=await fetch('/api/v1/transactions/'+source.id,{method:'PATCH',
    headers:{'Content-Type':'application/json','X-CSRF-Token':identity.csrfToken,'Idempotency-Key':crypto.randomUUID()},
    body:JSON.stringify({version:source.version,transaction:{kind:'expense',accountId:source.accountId,
     categoryId:source.categoryId,amount:'2.03',occurredAt:source.occurredAt,notes:source.notes+' (stale revision)'}})});
   return {status:response.status,body:await response.json()};
  },unchanged.source);
  assert.equal(stalePost.status,200);
  assert.equal(stalePost.body.version,3);
  assert.equal(stalePost.body.notes,unchanged.source.notes+' (stale revision)');
  for(const field of ['id','kind','accountId','destinationId','categoryId','amountPaise','occurredAt','voidedAt']){
   assert.equal(stalePost.body[field],unchanged.source[field]);
  }
  await button('Save category split',draftSelector+' button');
  await check(selector=>[...document.querySelectorAll(selector+' button')].some(b=>b.innerText.trim()==='Refresh transaction details'),
   'stale mutation requires explicit refresh',panelSelector);
  let writes=await evaluate(()=>window.splitMutationWrites);
  assert.equal(writes.length,1);
  assert.equal(writes[0].status,409);
  assert.equal(writes[0].receipt.error.code,'stale_version');
  assert.deepEqual((await splitSnapshot()).split,{version:3,editable:true,allocations:fixture.expectedAllocations});
  await button('Refresh transaction details',panelSelector+' button');
  await panelExpected(3,true,[['Fictional split clone category A','₹1.03'],['Fictional split clone category B','₹1.00']]);
  await draftOpen();
  const replacement=fixture.expectedAllocations.map(row=>({...row,amountPaise:row.amountPaise==='103'?'101':'102'}));
  for(let index=0;index<2;index++){
   await fill(draftSelector+' fieldset:nth-of-type('+(index+1)+') input',replacement[index].amountPaise==='101'?'1.01':'1.02');
  }
  await draftMessage('Draft totals match. No changes have been saved.');
  assert.equal(await evaluate(selector=>[...document.querySelectorAll(selector+' button')].find(b=>b.innerText==='Save category split').disabled,draftSelector),false);
  await evaluate(()=>{window.splitMutationLoseNext=true;});
  await button('Save category split',draftSelector+' button');
  await check(selector=>document.querySelector(selector+' [role="alert"]')?.innerText.includes('uncertain'),
   'lost split commit retains unresolved attempt',panelSelector);
  const committedSave=await splitSnapshot();
  assert.deepEqual(committedSave.split,{version:4,editable:true,allocations:replacement});
  assert.equal(committedSave.balance,unchanged.balance);
  assert.deepEqual(committedSave.ids,unchanged.ids);
  assert.equal(await evaluate(()=>[...document.querySelectorAll('dialog[open] button')].filter(b=>['Edit transaction','Void transaction','Clone as draft'].includes(b.innerText.trim())).every(b=>b.disabled)),true);
  await panelClose();
  await check(()=>document.querySelector('[aria-label="Pending category split"]')?.getClientRects().length,'unresolved split survives modal closure');
  await panelOpen(fixture.source.notes,false,sourceId);
  await button('Retry category split',panelSelector+' button');
  const expectedRows=[['Fictional split clone category A','₹1.01'],['Fictional split clone category B','₹1.02']];
  await panelExpected(4,true,expectedRows);
  writes=await evaluate(()=>window.splitMutationWrites);
  assert.equal(writes.length,3);
  assert.deepEqual(writes[2],writes[1]);
  assert.equal(writes[1].status,200);
  assert.notEqual(writes[1].key,writes[0].key);
  assert.deepEqual(writes[1].request,{version:3,allocations:replacement});
  assert.deepEqual(await splitSnapshot(),committedSave);
  await panelClose();
  current='M3 allocation-aware report after confirmed replacement';
  const reportReplaced=await checkSplitReport([['Fictional split clone category A','₹2.04',2],['Fictional split clone category B','₹2.02',2]]);
  for(const key of ['incomePaise','expensesPaise','netFlowPaise']) assert.equal(reportReplaced[key],reportBefore[key]);
  current='M3 allocation-aware budgets after confirmed replacement';
  const budgetReplaced=await checkSplitBudgets(budgetMonth,[101+cloneA,102+cloneB]);
  assert.equal(BigInt(budgetReplaced[0].spentPaise)+BigInt(budgetReplaced[1].spentPaise),
   BigInt(budgetBefore[0].spentPaise)+BigInt(budgetBefore[1].spentPaise));
  assert.deepEqual(await splitSnapshot(),committedSave);
  await nav('/app/transactions','Activity');
  await panelOpen(fixture.source.notes,false,sourceId);
  await panelExpected(4,true,expectedRows);

  current='M3 split clear cancel and committed replay, no duplicate allocation effects';
  await button('Clear category split',panelSelector+' button');
  await button('Cancel clear',panelSelector+' button');
  assert.equal((await evaluate(()=>window.splitMutationWrites)).length,3);
  await button('Clear category split',panelSelector+' button');
  await evaluate(()=>{window.splitMutationLoseNext=true;});
  await button('Confirm clear category split',panelSelector+' button');
  await check(selector=>document.querySelector(selector+' [role="alert"]')?.innerText.includes('uncertain'),
   'lost clear commit retains unresolved attempt',panelSelector);
  const committedClear=await splitSnapshot();
  assert.deepEqual(committedClear.split,{version:5,editable:true,allocations:[]});
  assert.equal(committedClear.balance,unchanged.balance);
  assert.deepEqual(committedClear.ids,unchanged.ids);
  await panelClose();
  await panelOpen(fixture.source.notes,false,sourceId);
  await button('Retry category split',panelSelector+' button');
  await panelExpected(5,true,[]);
  writes=await evaluate(()=>window.splitMutationWrites);
  assert.equal(writes.length,5);
  assert.deepEqual(writes[4],writes[3]);
  assert.equal(writes[3].method,'DELETE');
  assert.equal(writes[3].status,200);
  assert.deepEqual(writes[3].request,{version:4});
  assert.notEqual(writes[3].key,writes[1].key);
  assert.deepEqual(await splitSnapshot(),committedClear);
  const copyState=await evaluate(async id=>await (await fetch('/api/v1/transactions/'+id+'/expense-category-split')).json(),result.id);
  assert.deepEqual(copyState,cloned.state);
  await panelClose();
  pass('actual split replacement and clear survive committed response loss with same request key and body; balances and clone unchanged');
  current='M3 allocation-aware report after confirmed clear';
  const reportCleared=await checkSplitReport([['Fictional split clone category A','₹3.06',2],['Fictional split clone category B','₹1.00',1]]);
  for(const key of ['incomePaise','expensesPaise','netFlowPaise']) assert.equal(reportCleared[key],reportBefore[key]);
  pass('actual category report reflects split replace and clear with exact per-category contributions and unchanged ledger totals');
  current='M3 allocation-aware budgets after confirmed clear and reporting exclusion';
  const budgetCleared=await checkSplitBudgets(budgetMonth,[203+cloneA,cloneB]);
  assert.equal(BigInt(budgetCleared[0].spentPaise)+BigInt(budgetCleared[1].spentPaise),
   BigInt(budgetBefore[0].spentPaise)+BigInt(budgetBefore[1].spentPaise));
  assert.deepEqual(await splitSnapshot(),committedClear);
  const cloneMonthSpent=sameBudgetMonth?[306,100]:[103,100];
  // Like the earlier M2 phase barrier, pace the long synthetic journey within the unchanged
  // production 300 API requests/IP/60s window before creating budgets for another month.
  if(!sameBudgetMonth) await delay(61_000);
  const beforeExclusionBudgets=sameBudgetMonth?budgetCleared:await checkSplitBudgets(cloneBudgetMonth,cloneMonthSpent,true);
  async function setCloneExclusion(excluded,version){
   return evaluate(async(id,flag,revision)=>{
    const me=await (await fetch('/api/v1/auth/me')).json();
    const response=await fetch('/api/v1/transactions/'+id+'/reporting-exclusion',{method:'PATCH',
     headers:{'Content-Type':'application/json','X-CSRF-Token':me.csrfToken,'Idempotency-Key':crypto.randomUUID()},
     body:JSON.stringify({excluded:flag,version:revision})});
    return {status:response.status,body:await response.json()};
   },result.id,excluded,version);
  }
  const excluded=await setCloneExclusion(true,2);
  assert.deepEqual(excluded,{status:200,body:{excluded:true,version:3,changed:true}});
  assert.deepEqual(await checkSplitBudgets(cloneBudgetMonth,cloneMonthSpent),beforeExclusionBudgets);
  assert.deepEqual(await splitSnapshot(),committedClear);
  const excludedReport=await evaluate(async range=>{
   const response=await fetch('/api/v1/reports/categories?'+new URLSearchParams(range));
   if(response.status!==200) throw new Error('Missing report after exclusion');
   return response.json();
  },reportRange);
  assert.equal(excludedReport.expensesPaise,(BigInt(reportCleared.expensesPaise)-203n).toString());
  assert.deepEqual(excludedReport.reportingExclusions,{count:reportCleared.reportingExclusions.count+1,
   amountPaise:(BigInt(reportCleared.reportingExclusions.amountPaise)+203n).toString()});
  const included=await setCloneExclusion(false,3);
  assert.deepEqual(included,{status:200,body:{excluded:false,version:4,changed:true}});
  assert.deepEqual(await checkSplitBudgets(cloneBudgetMonth,cloneMonthSpent),beforeExclusionBudgets);
  const includedReport=await evaluate(async range=>await (await fetch('/api/v1/reports/categories?'+new URLSearchParams(range))).json(),reportRange);
  assert.deepEqual(includedReport,reportCleared);
  const excludedCloneSplit=await evaluate(async id=>await (await fetch('/api/v1/transactions/'+id+'/expense-category-split')).json(),result.id);
  assert.deepEqual(excludedCloneSplit,{...cloned.state,version:4});
  assert.deepEqual(await splitSnapshot(),committedClear);
  pass('actual category budgets reflect split replace and clear, no double count or changed balance, and include reporting-excluded split spending');
  await storage();
  await signOut();
  pass('split amount conflict is deterministic; committed lost response retries exact key and copies allocations exactly once');

  current='M3 split clone second fictional owner isolation';
  await signIn(input.otherEmail,input.otherPassword);
  const foreignWorkbook=await evaluate(async()=>{
   const response=await fetch('/api/v1/exports/personal.xlsx');
   const bytes=new Uint8Array(await response.arrayBuffer());
   let binary='';
   for(let i=0;i<bytes.length;i+=8192) binary+=String.fromCharCode(...bytes.subarray(i,i+8192));
   return {status:response.status,base64:btoa(binary)};
  });
  assert.equal(foreignWorkbook.status,200);
  const foreignDecoded=spawnSync('python3',['ci/check-personal-xlsx.py'],{
   input:Buffer.from(foreignWorkbook.base64,'base64'),encoding:'utf8',maxBuffer:48*1024*1024});
  assert.equal(foreignDecoded.status,0,'Independent second owner workbook validation failed');
  const foreignLedger=JSON.parse(foreignDecoded.stdout);
  assert.equal(foreignLedger.Accounts.some(row=>row[1]==='Smoke Cash'),true);
  assert.equal(foreignLedger.Accounts.some(row=>row[0]===fixture.source.accountId),false);
  assert.equal(foreignLedger.Categories.some(row=>row[0]===fixture.source.categoryId),false);
  assert.equal(foreignLedger.Transactions.some(row=>[sourceId,result.id].includes(row[0])),false);
  pass('second fictional owner workbook contains only own ledger references');
  const foreignReport=await evaluate(async range=>{
   const response=await fetch('/api/v1/reports/categories?'+new URLSearchParams(range));
   if(response.status!==200) throw new Error('Missing second synthetic owner report');
   return response.json();
  },reportRange);
  assert.equal(foreignReport.allocationAware,true);
  assert.equal(foreignReport.groups.some(group=>['Fictional split clone category A','Fictional split clone category B','Fictional panel history A','Fictional panel history B'].includes(group.categoryName)),false);
  for(const month of new Set([budgetMonth,cloneBudgetMonth])){
   const foreignBudgets=await evaluate(async m=>{
    const response=await fetch('/api/v1/budgets?'+new URLSearchParams({month:m}));
    if(response.status!==200) throw new Error('Missing second synthetic owner budgets');
    return response.json();
   },month);
   assert.equal(foreignBudgets.allocationAware,true);
   assert.equal(foreignBudgets.items.some(item=>[budgetA,budgetB].includes(item.categoryId)),false);
  }
  const isolation=await evaluate(async (source,copy,body,note)=>{
   const identity=await (await fetch('/api/v1/auth/me')).json();
   const responses=await Promise.all([source,copy].flatMap(id=>[
    fetch('/api/v1/transactions/'+id),
    fetch('/api/v1/transactions/'+id+'/expense-category-split')]));
   const foreignClone=await fetch('/api/v1/transactions/'+source+'/fixture-clone',{method:'POST',
    headers:{'Content-Type':'application/json','X-CSRF-Token':identity.csrfToken,'Idempotency-Key':crypto.randomUUID()},
    body:JSON.stringify(body)});
   const history=await fetch('/api/v1/transactions?search='+encodeURIComponent(note));
   const foreignMutations=await Promise.all(['PUT','DELETE'].map(method=>fetch('/api/v1/transactions/'+source+'/expense-category-split',{
    method,headers:{'Content-Type':'application/json','X-CSRF-Token':identity.csrfToken,'Idempotency-Key':crypto.randomUUID()},
    body:JSON.stringify(method==='PUT'?{version:5,allocations:[{categoryId:'aaaaaaaa-0000-4000-8000-000000000001',amountPaise:'103'},
     {categoryId:'aaaaaaaa-0000-4000-8000-000000000002',amountPaise:'100'}]}:{version:5})})));
   return [responses.map(r=>r.status),foreignClone.status,history.status,(await history.json()).items,foreignMutations.map(r=>r.status)];
  },sourceId,result.id,result.body,fixture.source.notes);
  assert.deepEqual(isolation,[[404,404,404,404],404,200,[],[404,404]]);
  await nav('/app/transactions','Activity');
  await fill('input[name=search]',fixture.source.notes);
  await button('Apply filters');
  await check(()=>[...document.querySelectorAll('.history-results .state')]
   .some(node=>node.getClientRects().length&&node.innerText.includes('No matching transactions')),
   'visible empty history for foreign split clone source');
  assert.equal(await evaluate(()=>document.querySelector('[aria-label="Category split"]')===null),true);
  assert.equal(await evaluate(()=>document.querySelector('[aria-label="Category split draft"]')===null),true);
  await storage();
  await signOut();
  pass('second fictional owner cannot read, clone or find the first owner source or copy');
 } else if(input.stage==='restart'){
  current='persisted sign-in, ledger and preferences';
  await signIn(input.email,input.password);
  assert.equal(await evaluate(()=>document.querySelectorAll('nav[aria-label="Workspace navigation"] a[href="/app/import"], nav[aria-label="Workspace navigation"] a[href="/app/reports/categories"], nav[aria-label="Workspace navigation"] a[href="/app/reconciliation"], nav[aria-label="Workspace navigation"] a[href="/app/budgets"], nav[aria-label="Workspace navigation"] a[href="/app/goals"], nav[aria-label="Workspace navigation"] a[href="/app/planned-payments"], nav[aria-label="Workspace navigation"] a[href="/app/recurring-reminders"], nav[aria-label="Workspace navigation"] a[href="/app/transaction-templates"], nav[aria-label="Workspace navigation"] a[href="/app/expense-forecast"]').length),0);
  assert.deepEqual(await evaluate(async()=>{
   const me=await (await fetch('/api/v1/auth/me')).json();
   const reports=await fetch('/api/v1/reports/categories');
   const csv=await fetch('/api/v1/exports/personal.csv');
   const budgets=await fetch('/api/v1/budgets?month=2026-08');
   const goals=await fetch('/api/v1/goals');
   const plans=await fetch('/api/v1/planned-payments');
   const reminders=await fetch('/api/v1/recurring-reminders');
   const templates=await fetch('/api/v1/transaction-templates');
   const forecast=await fetch('/api/v1/expense-forecast');
   return [Boolean(me.features?.reconciliation),reports.status,Boolean(me.features?.labels),
    Boolean(me.features?.personalCsv),csv.status,Boolean(me.features?.budgets),budgets.status,
    Boolean(me.features?.goals),goals.status,Boolean(me.features?.plannedPayments),plans.status,
    Boolean(me.features?.recurringReminders),reminders.status,Boolean(me.features?.transactionTemplates),templates.status,
    Boolean(me.features?.expenseForecast),forecast.status];
  }),[false,404,false,false,404,false,404,false,404,false,404,false,404,false,404,false,404]);
  await month();
  await metric('₹180.00','₹30.00');
  await nav('/app/preferences','Settings');
  assert.deepEqual(await evaluate(async()=>{
   const identity=await (await fetch('/api/v1/auth/me')).json();
   return [Boolean(identity.features?.personalXlsx),(await fetch('/api/v1/exports/personal.xlsx')).status,
    document.querySelector('section[aria-label="Personal XLSX export"]')===null];
  }),[false,404,true]);
  pass('ordinary restart has no workbook capability, route or button');
  assert.equal(await evaluate(()=>document.querySelector('.preferences input[type=checkbox]')?.checked),true);
  await nav('/app/accounts','Accounts');
  await check(()=>document.querySelector('.account-row')&&[...document.querySelectorAll('.account-row')].some(e=>e.textContent.includes('Dormant')&&e.textContent.includes('Archived')),'archived account restored to view');
  await nav('/app/transactions','Activity');
  await click('input[name=includeVoided]');
  await button('Apply filters');
  await check(()=>[...document.querySelectorAll('.ledger-row')].some(e=>e.textContent.includes('Browser transfer')&&e.textContent.includes('Voided')&&e.textContent.includes('35.00')),'edited and voided transfer after restart');
  await fill('input[name=search]','Browser income');
  await button('Apply filters');
  await button('Browser income','.history-results .ledger-row');
  await check(()=>document.querySelector('dialog[open] .detail-value')?.getClientRects().length,'visible income detail with clone disabled');
  assert.deepEqual(await evaluate(async()=>{
   const history=await fetch('/api/v1/transactions?search='+encodeURIComponent('Browser income'));
   const items=(await history.json()).items;
   const source=items.find(item=>item.notes==='Browser income');
   if(history.status!==200||!source) throw new Error('Missing ordinary restart fixture');
   const detail=await fetch('/api/v1/transactions/'+source.id);
   const split=await fetch('/api/v1/transactions/'+source.id+'/expense-category-split');
   const row=await detail.json();
   return [detail.status,Object.hasOwn(row,'syntheticCloneSource'),split.status];
  }),[200,false,404]);
  pass('ordinary startup has no split clone marker or split route');
  assert.equal(await evaluate(()=>[...document.querySelectorAll('dialog[open] button')].some(node=>node.innerText==='Clone as draft')),false);
  {
   const savedFilterDefault=await evaluate(async()=>{
    const identity=await (await fetch('/api/v1/auth/me')).json();
    const response=await fetch('/api/v1/saved-history-filters');
    return [Boolean(identity.features?.savedHistoryFilters),response.status,
     document.querySelector('section[aria-label="Saved history filters"]')===null];
   });
   assert.deepEqual(savedFilterDefault,[false,404,true]);
   pass('saved history filters are off in the default restart stage');
  }
  {
   const savedRuleDisabled=await evaluate(async()=>{
    const savedRuleIdentity=await (await fetch('/api/v1/auth/me')).json();
    const savedRuleRoute=await fetch('/api/v1/category-rules');
    return [Boolean(savedRuleIdentity.features?.categoryRules),savedRuleRoute.status,
     document.querySelector('section[aria-label="Category suggestion rules"]')===null];
   });
   assert.deepEqual(savedRuleDisabled,[false,404,true]);
   pass('category rules are off in the default restart stage');
  }
  {
   const bulkDisabled=await evaluate(async()=>{
    const identity=await (await fetch('/api/v1/auth/me')).json();
    const route=await fetch('/api/v1/bulk-expense-category');
    return [Boolean(identity.features?.bulkExpenseCategory),route.status,document.querySelector('section[aria-label="Bulk expense category"]')===null];
   });
   assert.deepEqual(bulkDisabled,[false,404,true]);
   pass('bulk category editing is off in the default restart stage');
  }
  await click('dialog [aria-label="Close dialog"]');
  await noDialog();
  current='ordinary expense detail has no split panel or request';
  await evaluate(()=>{
   const upstream=window.fetch.bind(window);
   window.ordinarySplitPanelRequests=0;
   window.fetch=(resource,options)=>{
    if(typeof resource==='string'&&/\/expense-category-split$/.test(resource)) window.ordinarySplitPanelRequests++;
    return upstream(resource,options);
   };
  });
  await fill('input[name=search]','Browser expense');
  await button('Apply filters');
  await button('Browser expense','.history-results .ledger-row');
  await check(()=>document.querySelector('dialog[open] .detail-value')?.getClientRects().length,'ordinary expense detail visible');
  assert.equal(await evaluate(()=>document.querySelector('dialog[open] section[aria-label="Category split"]')===null),true);
  assert.equal(await evaluate(()=>window.ordinarySplitPanelRequests),0);
  await click('dialog [aria-label="Close dialog"]');
  await noDialog();
  pass('ordinary expense has no split preview or GET');
  await storage();
  await signOut();
  pass('app restart preserved ledger, archived account and preference');
 } else {
  current='fictional public demo';
  await open('/demo','Explore the ledger');
  await metricDemo();
  await noOverflow();
  pass('fictional demo amounts and layout');
  if(!mobile){
   current='seeded owner dashboard';
   const seed=await readFile(join(process.cwd(),'server','seed.ts'),'utf8');
   const seedPassword=seed.match(/const ownerPassword = '([^']+)'/)?.[1];
   assert.ok(seedPassword);
   await signIn('fixture.owner@example.test',seedPassword);
   await month();
   await metric('₹46,500.00','₹24,500.00');
   await signOut();
   pass('seeded owner June reconciliation and no-store dashboard');
  }
  current='registration, local verification and sign-in';
  await open('/register','Create your workspace');
  await fill('input[name=name]',mobile?'Fictional Mobile Smoke':'Fictional Desktop Smoke');
  await fill('input[name=email]',input.email);
  await fill('input[name=password]',input.password);
  await button('Create workspace','form button[type=submit]');
  await check(()=>/^[a-f0-9]{64}$/.test(document.querySelector('input[name=token]')?.value??''),'fictional local verification code');
  await button('Verify account','form button[type=submit]');
  await heading('Welcome back');
  await signIn(input.email,input.password);
  await noOverflow();
  pass('registration, local verification, sign-in and responsive layout');

  current='accounts and category';
  await nav('/app/accounts','Accounts');
  for(const [name,kind,opening] of [['Smoke Cash','cash','100'],['Smoke Savings','savings','50'],['Dormant','cash','0']]){
   await button('Add account');
   await fill('dialog input[name=name]',name);
   await fill('dialog select[name=kind]',kind);
   await fill('dialog input[name=opening]',opening);
   await button('Save account','dialog button[type=submit]');
   await noDialog();
   await check(n=>[...document.querySelectorAll('.account-row')].some(e=>e.textContent.includes(n)),'saved account',name);
  }
  await button('Dormant','.account-row');
  await button('Archive account','dialog button');
  await check(()=>[...document.querySelectorAll('dialog dd')].some(e=>e.textContent==='Archived'),'archived account');
  await click('dialog [aria-label="Close dialog"]');
  await nav('/app/categories','Categories');
  await button('Add category');
  await fill('dialog input[name=name]','Smoke expense');
  await fill('dialog select[name=kind]','expense');
  await button('Save category','dialog button[type=submit]');
  await noDialog();
  await check(()=>[...document.querySelectorAll('.category-row strong')].some(e=>e.textContent==='Smoke expense'),'saved category');
  pass('fictional accounts, archive and expense category');

  current='posting and lost-response retry';
  await nav('/app','Overview');
  await evaluate(()=>{
   const original=window.fetch.bind(window);
   window.smokeRequests=[];
   window.fetch=async(resource,options)=>{
    const response=await original(resource,options);
    const route=new URL(typeof resource==='string'?resource:resource.url,location.origin).pathname;
    const verb=options?.method??'GET';
    if(verb!=='GET'&&route.startsWith('/api/v1/transactions')&&response.ok){
     const transaction=await response.clone().json();
     window.smokeRequests.push({key:new Headers(options.headers).get('Idempotency-Key'),id:transaction.id,route,verb});
     if(window.smokeFailNext){window.smokeFailNext=false;throw new TypeError('Fictional response lost after commit');}
    }
    return response;
   };
  });
  const fillPosting=async(kind,amount,notes)=>{
   await click('dialog .type-picker label',{income:'Income',expense:'Expense',transfer:'Transfer'}[kind]);
   await fill('dialog input[name=amount]',amount);
   await fill('dialog select[name=accountId]',{text:'Smoke Cash'});
   if(kind==='transfer') await fill('dialog select[name=destinationId]',{text:'Smoke Savings'});
   else await fill('dialog select[name=categoryId]',{text:kind==='income'?'Salary':'Smoke expense'});
   await fill('dialog input[name=occurredAt]','2026-06-04T12:00');
   await fill('dialog textarea[name=notes]',notes);
  };
  const newPosting=()=>button('New transaction','.sidebar-add');
  const savePosting=()=>button('Save transaction','dialog button[type=submit]');
  async function recover(reopen){
   await buttonReady('Retry original request','dialog button');
   await click('dialog [aria-label="Close dialog"]');
   await reopen();
   await button('Retry original request','dialog button');
   await noDialog();
   const last=await evaluate(()=>window.smokeRequests.slice(-2));
   assert.equal(last.length,2);
   assert.ok(last[0].key&&last[0].id);
   assert.deepEqual(last[1],last[0]);
  }
  async function buttonReady(label,selector){
   await check((t,s)=>[...document.querySelectorAll(s)].some(e=>e.textContent.includes(t)&&!e.disabled),label,label,selector);
  }
  await newPosting();await fillPosting('income','70','Browser income');await savePosting();await noDialog();
  await newPosting();await fillPosting('expense','20','Browser expense');
  await evaluate(()=>{window.smokeFailNext=true;});
  await savePosting();
  await buttonReady('Retry original request','dialog button');
  await click('dialog [aria-label="Close dialog"]');
  await newPosting();
  await button('Start a separate transaction','dialog button');
  await fillPosting('expense','20','Browser expense');
  await savePosting();await noDialog();
  await newPosting();await button('Retry original request','dialog button');await noDialog();
  const expenses=await evaluate(()=>window.smokeRequests.slice(-3));
  assert.ok(expenses[0].id&&expenses[0].key);
  assert.deepEqual(expenses[0],expenses[2]);
  assert.notEqual(expenses[0].id,expenses[1].id);
  assert.notEqual(expenses[0].key,expenses[1].key);
  await newPosting();await fillPosting('transfer','30','Browser transfer');await savePosting();await noDialog();
  await month();
  await metric('₹180.00','₹30.00');
  pass('income, expense, transfer, same-key lost create response and distinct identical posting');

  current='history, transfer edit, void and export';
  await nav('/app/transactions','Activity');
  await fill('input[name=search]','Browser transfer');
  await click('input[name=includeVoided]');
  await button('Apply filters');
  await check(()=>document.querySelectorAll('.history-results .ledger-row').length===1&&document.querySelector('.history-results .ledger-row').textContent.includes('Browser transfer'),'filtered transfer');
  const transfer=()=>button('Browser transfer','.history-results .ledger-row');
  await transfer();
  await button('Edit transaction','dialog button');
  await fill('dialog input[name=amount]','35');
  await evaluate(()=>{window.smokeFailNext=true;});
  await savePosting();await recover(transfer);
  await transfer();
  await check(()=>document.querySelector('dialog .detail-value')?.textContent.includes('35.00'),'edited transfer amount');
  await button('Void transaction','dialog button');
  await evaluate(()=>{window.smokeFailNext=true;});
  await button('Confirm void','dialog button');await recover(transfer);
  await check(()=>document.querySelector('.history-results .ledger-row')?.textContent.includes('Voided'),'included voided row');
  const exportCheck=await evaluate(async()=>{
   const response=await fetch('/api/v1/exports/transactions?search=Browser%20expense');
   const json=await response.json();
   return {status:response.status,cache:response.headers.get('cache-control'),
    attachment:response.headers.get('content-disposition')?.includes('attachment'),
    items:json.items?.map(item=>({note:item.notes,amount:item.amountPaise,kind:item.kind}))};
  });
  assert.deepEqual(exportCheck,{status:200,cache:'no-store',attachment:true,
    items:Array.from({length:2},()=>({note:'Browser expense',amount:'2000',kind:'expense'}))});
  await storage();
  pass('history filter, transfer edit and void recovery, private scoped JSON attachment and empty browser data stores');

  current='saved preference and sign-out';
  await nav('/app/preferences','Settings');
  await click('.preferences input[type=checkbox]');
  await button('Save preferences');
  await check(()=>document.querySelector('.preferences .success-message')?.textContent.includes('Preferences saved'),'saved archived visibility');
  await noOverflow();
  await signOut();
  pass('persistent preference saved and signed-out endpoint denied');
 }

 async function metricDemo(){
  await check(()=>document.body.innerText.includes('₹46,500.00')&&document.body.innerText.includes('₹24,500.00')
   && document.querySelectorAll('.ledger-list li').length===4,'public demo totals');
 }
} catch(error) {
 console.error('BROWSER HOLD '+input.stage+' at '+current+' ('+
   (/^(?:Timed out |CDP timeout|browser terminated|Browser evaluation failed|debugger socket)/.test(error.message)?error.message:error.name)+')');

 if(error?.name==='AssertionError' && typeof error.stack==='string'){
  const location=/\n\s+at [^\r\n]*\/ci\/authenticated-browser-linux-ci\.mjs:(\d+):(\d+)\)?(?:\r?\n|$)/.exec(error.stack);
  if(location) console.error('BROWSER ASSERTION LOCATION '+location[1]+':'+location[2]);
 }
 process.exitCode=1;
} finally {
 if(command&&connection?.readyState===WebSocket.OPEN) await command('Browser.close').catch(()=>{});
 if(connection?.readyState===WebSocket.OPEN) connection.close();
 const group = browser.pid;
 const signal = name => {
  if (!group) return false;
  try { process.kill(-group,name); return true; }
  catch (error) { if (error.code === 'ESRCH') return false; throw error; }
 };
 if (group && !startError) {
  await Promise.race([stopped,delay(3000)]);
  if (signal('SIGTERM')) {
   await delay(500);
   signal('SIGKILL');
  }
  for (let count=0;count<20&&signal(0);count++) await delay(100);
 }
 if (signal(0)) {
  console.error('Browser process group remained after cleanup');
  process.exitCode=1;
 } else {
  await rm(profile,{recursive:true,force:true});
 }
}
