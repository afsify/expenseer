/* global process, Buffer, Blob, fetch, AbortSignal, WebSocket, console, setTimeout, clearTimeout, document, location, getComputedStyle, window, HTMLSelectElement, HTMLTextAreaElement, HTMLInputElement, Event, innerWidth, localStorage, sessionStorage, indexedDB, caches, navigator, Headers, HTMLAnchorElement, URL */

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
if (!['fixture','ordinary'].includes(input.stage) || !Array.isArray(input.actors) || input.actors.length !== 3
    || new Set(input.actors.map(row=>row.email)).size!==3
    || input.actors.some(row=>!/^smoke-m4-real-[a-z0-9-]+@example\.test$/.test(row.email)||!/^[A-F0-9]{48}$/.test(row.password))
    || process.env.CI!=='true'||process.env.GITHUB_ACTIONS!=='true'
    || process.env.GITHUB_REF!=='refs/heads/m4-real-currency-v3-admission-qualification'||process.env.GITHUB_REF_TYPE!=='branch'
    || process.env.EXPENSEER_CI_M4_REAL_CURRENCY_UI!=='1'||process.env.EXPENSEER_CI_M4_REAL_TRANSFER_API!=='1'||process.env.EXPENSEER_CI_M4_V3_ACCOUNT_ADMISSION!=='1') throw new Error('Isolated real currency browser inputs required');
const mobile=false;
const size={width:1440,height:900,mobile:false};
/* Runner prerequisites: Linux, Node 22, a reviewed sandbox-capable Chromium
   executable, and an already verified isolated synthetic app at 127.0.0.1:4173.
   Invoke fixture and ordinary restart sequentially with private JSON on stdin.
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


 const [first,second,denied]=input.actors;
 const panel='section[aria-label="Currency opening accounts"]';
 const pair='section[aria-label="Foreign transfer records"]';
 const exportPanel='section[aria-label="Currency-aware ledger export"]';
 const route='/api/v1/foreign-accounts', transfer='/api/v1/foreign-transfers';
 async function snapshot(){
   return evaluate(async()=>({dashboard:await (await fetch('/api/v1/dashboard?month=2026-08')).json(),
     accounts:await (await fetch('/api/v1/accounts')).json()}));
 }
 if(input.stage==='ordinary'){
  current='ordinary restart';
  await signIn(first.email,first.password);await nav('/app/preferences','Settings');
  assert.equal(await evaluate(s=>Boolean(document.querySelector(s)),pair),false);
  assert.deepEqual(await evaluate(async()=>{
   const me=await (await fetch('/api/v1/auth/me')).json();
   return [Boolean(me.features?.realCurrencyTransferRecords),Boolean(me.features?.realCurrencyExportV3),Boolean(me.features?.realCurrencyAccountAdmissionV3),
    (await fetch('/api/v1/foreign-transfers')).status,(await fetch('/api/v1/exports/personal-currency-v3.json')).status,
    (await fetch('/api/v1/exports/personal.csv')).status];
  }),[false,false,false,404,404,422]);
  await storage();await signOut();pass('ordinary restart excludes pair capability and routes, incomplete CSV denied');
 }else{
  current='owner INR and no pair baseline';
  await signIn(first.email,first.password);
  await nav('/app/accounts','Accounts');await button('Add account');
  await fill('dialog input[name=name]','Fictional real transfer INR');await fill('dialog select[name=kind]','cash');
  await fill('dialog input[name=opening]','75.00');await button('Save account','dialog button[type=submit]');await noDialog();
  await check(()=>[...document.querySelectorAll('.account-row')].some(e=>e.textContent.includes('Fictional real transfer INR')),'INR visible');
  const baseline=await snapshot();
  assert.equal(baseline.dashboard.netBalancePaise,'7500');assert.equal(baseline.accounts.items.length,1);
  await nav('/app/preferences','Settings');
  await check(s=>document.querySelector(s)?.innerText.includes('No foreign transfer records yet.'),'empty transfer panel',pair);
  assert.deepEqual(await evaluate(async()=>{
   const me=await (await fetch('/api/v1/auth/me')).json();
   return [Boolean(me.features?.realCurrencyTransferRecords),Boolean(me.features?.realCurrencyExportV3),Boolean(me.features?.realCurrencyAccountAdmissionV3),Boolean(me.features?.realCurrencyAccounts),
    (await fetch('/api/v1/exports/personal-currency-v2.json')).status];
  }),[true,true,true,false,200]);
  // Verify both real opening accounts are actually created through the v3-capable Settings UI.
  await fill(panel+' input[name=currencyName]','Fictional USD source');await fill(panel+' select[name=currencyCode]','USD');
  await fill(panel+' input[name=currencyOpening]','100.00');await button('Create currency account',panel+' button');
  await check(s=>document.querySelector(s)?.innerText.includes('Opening amount: 100.00 USD')&&document.querySelector(s)?.innerText.includes('Currency opening account saved.'),'USD opening',panel);
  await check(s=>document.querySelector(s)?.innerText.includes('Projected amount: 100.00 USD'),'USD projection',pair);
  await fill(panel+' input[name=currencyName]','Fictional KWD target');await fill(panel+' select[name=currencyCode]','KWD');
  await fill(panel+' input[name=currencyOpening]','-0.001');await button('Create currency account',panel+' button');
  await check(s=>document.querySelector(s)?.innerText.includes('Opening amount: -0.001 KWD'),'KWD opening',panel);
  await check(s=>document.querySelector(s)?.innerText.includes('Projected amount: -0.001 KWD'),'KWD projection',pair);
  const openings=await evaluate(async p=>(await (await fetch(p)).json()).items,route);
  assert.equal(openings.length,2);
  const usd=openings.find(row=>row.currencyCode==='USD'),kwd=openings.find(row=>row.currencyCode==='KWD');
  assert.equal(usd.openingMinor,'10000');assert.equal(kwd.openingMinor,'-1');
  assert.equal(await evaluate(async()=> (await fetch('/api/v1/exports/personal-currency-v2.json')).status),200);
  current='manual quote, stale response and confirmation';
  await evaluate(p=>{
   const upstream=window.fetch.bind(window);window.realPairWrites=[];window.realPairQuotes=0;window.deferQuote=true;
   let lose=true;
   window.fetch=async(resource,options)=>{
    const response=await upstream(resource,options);
    if(resource===p+'/quote'&&options?.method==='POST'){
      window.realPairQuotes++;
      if(window.deferQuote){window.deferQuote=false;await new Promise(resolve=>{window.releaseQuote=resolve;});window.quoteReturned=true;}
    }
    if(resource===p&&options?.method==='POST'){
     const result=await response.clone().json();
     window.realPairWrites.push({key:new Headers(options.headers).get('Idempotency-Key'),body:JSON.parse(options.body),status:response.status,result});
     if(response.status===201&&lose){lose=false;throw new TypeError('Synthetic committed response lost');}
    }
    return response;
   };
  },transfer);
  await fill(pair+' select[name=realPairSource]',usd.id);await fill(pair+' select[name=realPairTarget]',kwd.id);
  await fill(pair+' input[name=realPairAmount]','12.05');await fill(pair+' input[name=realPairRate]','0.125');
  await button('Preview manual transfer',pair+' button');
  await check(()=>typeof window.releaseQuote==='function','delayed quote captured');
  await nav('/app/accounts','Accounts');await nav('/app/preferences','Settings');
  await evaluate(()=>{window.releaseQuote();});
  await check(()=>window.quoteReturned===true,'delayed quote response resumed');
  await evaluate(()=>new Promise(resolve=>window.requestAnimationFrame(()=>window.requestAnimationFrame(resolve))));
  await check(s=>!document.querySelector(s+' [aria-label="Confirmed manual transfer quote"]')&&!document.querySelector(s+' fieldset')?.disabled,'stale navigation quote discarded',pair);
  await fill(pair+' input[name=realPairAmount]','12.051');
  await button('Preview manual transfer',pair+' button');
  await check(s=>document.querySelector(s+' [role=alert]')?.innerText.includes('precision'),'invalid source precision',panel);
  assert.equal(await evaluate(()=>window.realPairQuotes),1);
  await fill(pair+' input[name=realPairAmount]','12.05');
  await button('Preview manual transfer',pair+' button');
  await check(s=>document.querySelector(s+' [aria-label="Confirmed manual transfer quote"]')?.innerText.includes('Debit 12.05 USD · Credit 1.506 KWD'),'exact server quote',pair);
  assert.equal(await evaluate(s=>[...document.querySelectorAll(s+' button')].find(e=>e.textContent==='Record foreign transfer')?.disabled,pair),true);
  assert.deepEqual(await evaluate(async p=>(await (await fetch(p)).json()).items,transfer),[]);
  await command('Emulation.setDeviceMetricsOverride',{width:390,height:844,mobile:true,deviceScaleFactor:1});await noOverflow();
  await click(pair+' input[name=realConfirmPair]');await button('Record foreign transfer',pair+' button');
  await check(s=>document.querySelector(s+' [role=alert]')?.innerText.includes('Could not confirm this transfer record.'),'ambiguous committed result',panel);
  assert.equal(await evaluate(s=>document.querySelector(s+' fieldset')?.disabled,pair),true);
  assert.equal(await evaluate(s=>document.querySelector(s+' button')?.disabled,exportPanel),true);
  await nav('/app/accounts','Accounts');await nav('/app/preferences','Settings');
  await button('Retry same request',panel+' button');
  await check(s=>document.querySelector(s)?.innerText.includes('Foreign transfer record saved.'),'replay confirmed',panel);
  await check(s=>document.querySelector(s)?.innerText.includes('Debit -12.05 USD · Credit 1.506 KWD')&&document.querySelector(s)?.innerText.includes('Projected amount: 87.95 USD')&&document.querySelector(s)?.innerText.includes('Projected amount: 1.505 KWD'),'paired history and separate projections',pair);
  const writes=await evaluate(()=>window.realPairWrites);assert.equal(writes.length,2);assert.deepEqual(writes[0],writes[1]);assert.equal(writes[0].status,201);
  const saved=writes[0].result;
  assert.equal(saved.id,writes[0].key);assert.equal(saved.debitMinor,'-1205');assert.equal(saved.creditMinor,'1506');assert.equal(saved.rounded,true);
  assert.deepEqual(await evaluate(async p=>(await (await fetch(p)).json()).items,transfer),[saved]);

  current='v3 additional account admission after a pair';
  await check(s=>document.querySelector(s)?.innerText.includes('New accounts are recorded only when a complete version 3 ledger export remains available.')&&!document.querySelector(s+' fieldset')?.disabled,'coordinated account form available',panel);
  await evaluate(()=>{
   const upstream=window.fetch.bind(window);window.realAccountWrites=[];let lose=true;
   window.fetch=async(resource,options)=>{
    const response=await upstream(resource,options);
    if(resource==='/api/v1/foreign-accounts-v3'&&options?.method==='POST'){
     const result=await response.clone().json();
     window.realAccountWrites.push({key:new Headers(options.headers).get('Idempotency-Key'),body:JSON.parse(options.body),status:response.status,result});
     if(response.status===201&&lose){lose=false;throw new TypeError('Synthetic committed account response lost');}
    }
    return response;
   };
  });
  await fill(panel+' input[name=currencyName]','Fictional additional EUR');await fill(panel+' select[name=currencyCode]','EUR');
  await fill(panel+' input[name=currencyOpening]','-12.34');await button('Create currency account',panel+' button');
  await check(s=>document.querySelector(s+' [role=alert]')?.innerText.includes('Could not confirm this currency account.'),'v3 account loss',panel);
  assert.equal(await evaluate(s=>document.querySelector(s+' fieldset')?.disabled,pair),true);
  assert.equal(await evaluate(s=>document.querySelector(s+' button')?.disabled,exportPanel),true);
  await nav('/app/accounts','Accounts');await nav('/app/preferences','Settings');
  await button('Retry same request',panel+' button');
  await check(s=>document.querySelector(s)?.innerText.includes('Opening amount: -12.34 EUR')&&document.querySelector(s)?.innerText.includes('Currency opening account saved.'),'additional exact EUR confirmed',panel);
  await check(s=>document.querySelector(s)?.innerText.includes('Projected amount: -12.34 EUR')&&document.querySelector(s)?.innerText.includes('Projected amount: 87.95 USD')&&document.querySelector(s)?.innerText.includes('Projected amount: 1.505 KWD'),'new account and existing projections exact',pair);
  const accountWrites=await evaluate(()=>window.realAccountWrites);
  assert.equal(accountWrites.length,2);assert.deepEqual(accountWrites[0],accountWrites[1]);assert.equal(accountWrites[0].status,201);
  const extra=accountWrites[0].result;assert.equal(extra.id,accountWrites[0].key);assert.equal(extra.openingMinor,'-1234');
  assert.equal((await evaluate(async p=>(await (await fetch(p)).json()).items,route)).length,3);
  assert.deepEqual(await evaluate(async p=>(await (await fetch(p)).json()).items,transfer),[saved]);

  assert.equal(await evaluate(async()=> (await fetch('/api/v1/exports/personal-currency-v2.json')).status),422);
  assert.equal(await evaluate(async()=> (await fetch('/api/v1/exports/personal.csv')).status),422);
  await noOverflow();await command('Emulation.setDeviceMetricsOverride',{...size,deviceScaleFactor:1});
  assert.deepEqual(await snapshot(),baseline);await storage();
  pass('actual desktop/mobile manual quote, explicit confirmation, discarded stale quote, exact committed lost-response replay and coordinated v3 account creation/replay; INR unchanged');
  current='actual v3 JSON download';
  await evaluate(()=>{
   window.realJsonDownload=null;const blobs=new Map();const create=URL.createObjectURL.bind(URL);
   URL.createObjectURL=function(blob){const href=create(blob);if(blob instanceof Blob)blobs.set(href,blob);return href;};
   const click=HTMLAnchorElement.prototype.click;
   HTMLAnchorElement.prototype.click=function(){
    if(this.download==='expenseer-personal-currency-v3.json'&&this.href.startsWith('blob:')){
     const file=blobs.get(this.href);const captured={filename:this.download,blob:Boolean(file),body:null,parseFailed:!file};
     window.realJsonDownload=captured;if(file)void file.text().then(text=>JSON.parse(text)).then(body=>{captured.body=body;}).catch(()=>{captured.parseFailed=true;});return;
    }
    return click.call(this);
   };
  });
  await button('Download currency-aware JSON',exportPanel+' button');
  await check(s=>document.querySelector(s)?.innerText.includes('Currency-aware JSON download started.'),'actual JSON download initiated',exportPanel);
  await check(()=>Boolean(window.realJsonDownload?.body)||window.realJsonDownload?.parseFailed===true,'actual linked Blob captured and parsed');
  const download=await evaluate(()=>window.realJsonDownload);
  assert.equal(download.filename,'expenseer-personal-currency-v3.json');assert.equal(download.blob,true);
  assert.equal(download.body.format,'personal-currency-v3');assert.equal(download.body.inrLedger.accounts[0].balanceMinor,'7500');
  assert.deepEqual(download.body.foreignTransferRecords,[saved]);assert.equal(download.body.foreignOpeningAccounts.length,3);
  assert.deepEqual(download.body.foreignAccountProjections.map(row=>[row.currencyCode,row.projectedMinor]).sort(),[['EUR','-1234'],['KWD','1505'],['USD','8795']]);
  current='second owner and denied isolation';
  await signOut();await signIn(second.email,second.password);await nav('/app/preferences','Settings');
  await check(s=>document.querySelector(s)?.innerText.includes('No foreign transfer records yet.'),'second empty pair list',pair);
  assert.deepEqual(await evaluate(async(p,id)=>{
   const me=await (await fetch('/api/v1/auth/me')).json();const result=await fetch(p);const detail=await fetch(p+'/'+id);
   return [Boolean(me.features?.realCurrencyTransferRecords),result.status,await result.json(),detail.status];
  },transfer,saved.id),[true,200,{items:[],projections:[]},404]);
  await signOut();await signIn(denied.email,denied.password);await nav('/app/preferences','Settings');
  assert.equal(await evaluate(s=>Boolean(document.querySelector(s)),pair),false);
  assert.deepEqual(await evaluate(async p=>{
   const me=await (await fetch('/api/v1/auth/me')).json();return [Boolean(me.features?.realCurrencyTransferRecords),(await fetch(p)).status,(await fetch('/api/v1/exports/personal-currency-v3.json')).status];
  },transfer),[false,404,404]);
  await signOut();await signIn(first.email,first.password);await nav('/app/preferences','Settings');
  await check(s=>document.querySelector(s)?.innerText.includes('Projected amount: 87.95 USD')&&document.querySelector(s)?.innerText.includes('Projected amount: -12.34 EUR'),'first owner restored',pair);
  assert.deepEqual(await snapshot(),baseline);await storage();await signOut();
  pass('actual version 3 download and separate projection strings, owner and no-permit isolation, restored first owner and no browser data stores');
 }
} catch(error) {
 console.error('BROWSER HOLD '+input.stage+' at '+current+' ('+
   (/^(?:Timed out |CDP timeout|browser terminated|Browser evaluation failed|debugger socket)/.test(error.message)?error.message:error.name)+')');

 if(error?.name==='AssertionError' && typeof error.stack==='string'){
  const location=/\n\s+at [^\r\n]*\/ci\/m4-real-currency-v3-admission-browser\.mjs:(\d+):(\d+)\)?(?:\r?\n|$)/.exec(error.stack);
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
