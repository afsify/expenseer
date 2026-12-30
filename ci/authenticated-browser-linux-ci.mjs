
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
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
if (!['desktop','mobile','restart','m2'].includes(input.stage) || !/^smoke-[a-z0-9-]+@example\.test$/.test(input.email) ||
    !/^[A-F0-9]{48}$/.test(input.password)) throw new Error('Invalid private fictional browser inputs');
if (input.stage === 'm2' && (!/^smoke-[a-z0-9-]+@example\.test$/.test(input.otherEmail)
    || input.otherEmail === input.email || !/^[A-F0-9]{48}$/.test(input.otherPassword))) {
 throw new Error('M2 requires a separate fictional owner');
}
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
async function until(check,label) {
 for(let i=0;i<48;i++) {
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
 },'debug port');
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
 connection.addEventListener('message',event=>{
  const message=JSON.parse(event.data);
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
 const heading=title=>check(t=>document.querySelector('h1')?.textContent?.includes(t),'heading '+title,title);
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
  await button('Sign in','form button[type=submit]');
  await heading('Overview');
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

 if(input.stage==='m2'){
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
  await storage();
  await signOut();

  current='M2 second owner and signed-out isolation';
  await signIn(input.otherEmail,input.otherPassword);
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
  await signOut();
  pass('category report, signed reconciliation, and second-owner isolation');
 } else if(input.stage==='restart'){
  current='persisted sign-in, ledger and preferences';
  await signIn(input.email,input.password);
  assert.equal(await evaluate(()=>document.querySelectorAll('nav[aria-label="Workspace navigation"] a[href="/app/import"], nav[aria-label="Workspace navigation"] a[href="/app/reports/categories"], nav[aria-label="Workspace navigation"] a[href="/app/reconciliation"]').length),0);
  assert.deepEqual(await evaluate(async()=>{
   const me=await (await fetch('/api/v1/auth/me')).json();
   const reports=await fetch('/api/v1/reports/categories');
   return [Boolean(me.features?.reconciliation),reports.status];
  }),[false,404]);
  await month();
  await metric('₹180.00','₹30.00');
  await nav('/app/preferences','Settings');
  assert.equal(await evaluate(()=>document.querySelector('.preferences input[type=checkbox]')?.checked),true);
  await nav('/app/accounts','Accounts');
  await check(()=>document.querySelector('.account-row')&&[...document.querySelectorAll('.account-row')].some(e=>e.textContent.includes('Dormant')&&e.textContent.includes('Archived')),'archived account restored to view');
  await nav('/app/transactions','Activity');
  await click('input[name=includeVoided]');
  await button('Apply filters');
  await check(()=>[...document.querySelectorAll('.ledger-row')].some(e=>e.textContent.includes('Browser transfer')&&e.textContent.includes('Voided')&&e.textContent.includes('35.00')),'edited and voided transfer after restart');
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

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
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
if (!['desktop','mobile','restart'].includes(input.stage) || !/^smoke-[a-z0-9-]+@example\.test$/.test(input.email) ||
    !/^[A-F0-9]{48}$/.test(input.password)) throw new Error('Invalid private fictional browser inputs');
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
async function until(check,label) {
 for(let i=0;i<48;i++) {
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
 },'debug port');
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
 connection.addEventListener('message',event=>{
  const message=JSON.parse(event.data);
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
 const heading=title=>check(t=>document.querySelector('h1')?.textContent?.includes(t),'heading '+title,title);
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
  await button('Sign in','form button[type=submit]');
  await heading('Overview');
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

 if(input.stage==='restart'){
  current='persisted sign-in, ledger and preferences';
  await signIn(input.email,input.password);
  await month();
  await metric('₹180.00','₹30.00');
  await nav('/app/preferences','Settings');
  assert.equal(await evaluate(()=>document.querySelector('.preferences input[type=checkbox]')?.checked),true);
  await nav('/app/accounts','Accounts');
  await check(()=>document.querySelector('.account-row')&&[...document.querySelectorAll('.account-row')].some(e=>e.textContent.includes('Dormant')&&e.textContent.includes('Archived')),'archived account restored to view');
  await nav('/app/transactions','Activity');
  await click('input[name=includeVoided]');
  await button('Apply filters');
  await check(()=>[...document.querySelectorAll('.ledger-row')].some(e=>e.textContent.includes('Browser transfer')&&e.textContent.includes('Voided')&&e.textContent.includes('35.00')),'edited and voided transfer after restart');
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
