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
if (!['fixture','ordinary'].includes(input.stage) || !Array.isArray(input.actors) || input.actors.length !== 4
    || new Set(input.actors.map(row=>row.email)).size!==4
    || input.actors.some((row,i)=>!/^smoke-m4-card-[a-z0-9-]+@example\.(?:test|invalid)$/.test(row.email)||!row.email.endsWith(i===2?'@example.invalid':'@example.test')||!/^[A-F0-9]{48}$/.test(row.password))
    || process.env.CI!=='true'||process.env.GITHUB_ACTIONS!=='true'
    || process.env.GITHUB_REF!=='refs/heads/m4-manual-card-statement-ui-qualification'||process.env.GITHUB_REF_TYPE!=='branch'
    || process.env.EXPENSEER_CI_M4_CARD_FIXTURE!=='1'||process.env.EXPENSEER_CI_M4_CARD_API!=='1'||process.env.EXPENSEER_CI_M4_CARD_UI!=='1') throw new Error('Isolated manual card browser inputs required');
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


 const [first,second,denied,conflictOwner]=input.actors;
 const panel='section[aria-label="Manual card statement fixture"]',exportPanel='section[aria-label="Manual card fixture export"]';
 const route='/api/v1/fixture/manual-card-statements',credits='/api/v1/fixture/manual-card-credits',downloadPath='/api/v1/exports/manual-card-statement-fixture-v1.json';
 async function snapshot(){return evaluate(async()=>({dashboard:await(await fetch('/api/v1/dashboard?month=2026-08')).json(),accounts:await(await fetch('/api/v1/accounts')).json()}));}
 if(input.stage==='ordinary'){
  current='ordinary restart';
  await signIn(first.email,first.password);await nav('/app/preferences','Settings');
  assert.equal(await evaluate(s=>Boolean(document.querySelector(s)),panel),false);
  assert.deepEqual(await evaluate(async(p,d)=>{
    const me=await(await fetch('/api/v1/auth/me')).json();return[Boolean(me.features?.manualCardFixture),(await fetch(p)).status,(await fetch(d)).status,(await fetch('/api/v1/exports/personal.csv')).status];
  },route,downloadPath),[false,404,404,422]);
  await storage();await signOut();pass('ordinary restart excludes card capability and incomplete legacy export denied');
 }else{
  current='desktop card account and statement confirmation';
  await signIn(first.email,first.password);await nav('/app/accounts','Accounts');await button('Add account');
  await fill('dialog input[name=name]','Fictional statement INR');await fill('dialog select[name=kind]','credit_card');
  await fill('dialog input[name=opening]','-75.00');await button('Save account','dialog button[type=submit]');await noDialog();
  await check(()=>[...document.querySelectorAll('.account-row')].some(e=>e.textContent.includes('Fictional statement INR')),'INR card visible');
  const baseline=await snapshot();assert.equal(baseline.dashboard.netBalancePaise,'-7500');assert.equal(baseline.accounts.items.length,1);
  const accountId=baseline.accounts.items[0].id;
  await nav('/app/preferences','Settings');await check(s=>document.querySelector(s)?.innerText.includes('No manual card statements yet.'),'empty card panel',panel);
  assert.equal(await evaluate(async()=>Boolean((await(await fetch('/api/v1/auth/me')).json()).features?.manualCardFixture)),true);
  await check(()=>Boolean(document.querySelector('section[aria-label="Personal CSV export"]')),'legacy CSV available for empty fixture');
  await check((s,id)=>[...document.querySelectorAll(s+' select[name=cardAccount] option')].some(o=>o.value===id),'own card option',panel,accountId);
  await fill(panel+' select[name=cardAccount]',accountId);
  await fill(panel+' input[name=cardPeriodStart]','2026-07-01');await fill(panel+' input[name=cardPeriodEnd]','2026-07-31');
  await fill(panel+' input[name=cardDueDate]','2026-08-10');await fill(panel+' input[name=cardBilled]','100.03');
  await fill(panel+' input[name=cardPrincipal]','90.02');await fill(panel+' input[name=cardMinimum]','10.01');
  assert.equal(await evaluate(s=>[...document.querySelectorAll(s+' button')].find(e=>e.textContent==='Save manual statement')?.disabled,panel),true);
  assert.deepEqual(await evaluate(async p=>(await(await fetch(p)).json()).statements,route),[]);
  await click(panel+' input[name=cardStatementConfirm]');await button('Save manual statement',panel+' button');
  await check(s=>document.querySelector(s)?.innerText.includes('Manual statement saved.')&&document.querySelector(s)?.innerText.includes('Billed: ₹100.03')&&document.querySelector(s)?.innerText.includes('Historical minimum at issue: ₹10.01'),'first statement recorded',panel);
  await fill(panel+' input[name=cardPeriodStart]','2026-07-31');await fill(panel+' input[name=cardPeriodEnd]','2026-08-31');
  await fill(panel+' input[name=cardDueDate]','2026-09-10');await fill(panel+' input[name=cardBilled]','100.03');
  await click(panel+' input[name=cardStatementConfirm]');await button('Save manual statement',panel+' button');
  await check(s=>document.querySelector(s+' [role=alert]')?.innerText.includes('overlaps'),'overlap denied',panel);
  assert.equal((await evaluate(async p=>(await(await fetch(p)).json()).statements,route)).length,1);
  await fill(panel+' input[name=cardPeriodStart]','2026-08-01');await click(panel+' input[name=cardStatementConfirm]');await button('Save manual statement',panel+' button');
  await check(s=>document.querySelector(s)?.innerText.includes('2026-08-01 to 2026-08-31')&&document.querySelector(s)?.innerText.includes('Historical minimum at issue: Unknown'),'second statement null minimum',panel);
  const statements=await evaluate(async p=>(await(await fetch(p)).json()).statements,route),a=statements.find(s=>s.periodEnd==='2026-07-31'),b=statements.find(s=>s.periodEnd==='2026-08-31');
  assert.equal(statements.length,2);assert.equal(a.billedAmountPaise,'10003');assert.equal(a.billedPrincipalPaise,'9002');assert.equal(a.minimumDueAtIssuePaise,'1001');assert.equal(b.minimumDueAtIssuePaise,null);
  await check(s=>document.querySelector(s)?.innerText.includes('Legacy personal CSV/XLSX cannot include these statements'),'legacy export unavailable',exportPanel);
  assert.equal(await evaluate(async()=> (await fetch('/api/v1/exports/personal.csv')).status),422);
  assert.equal(await evaluate(()=>Boolean(document.querySelector('section[aria-label="Personal CSV export"]'))),false);
  current='mobile credited amount and committed response recovery';
  await command('Emulation.setDeviceMetricsOverride',{width:390,height:844,mobile:true,deviceScaleFactor:1});await noOverflow();
  await evaluate(p=>{
    const upstream=window.fetch.bind(window);window.cardWrites=[];let lose=true;
    window.fetch=async(resource,options)=>{const response=await upstream(resource,options);
      if(resource===p&&options?.method==='POST'){const result=await response.clone().json();
        window.cardWrites.push({key:new Headers(options.headers).get('Idempotency-Key'),body:JSON.parse(options.body),status:response.status,result});
        if(response.status===201&&lose){lose=false;throw new TypeError('Synthetic committed card credit response lost');}}
      return response;};
  },credits);
  await fill(panel+' select[name=cardCreditTarget]',a.id);await fill(panel+' input[name=cardCreditedDate]','2026-08-02');
  await fill(panel+' input[name=cardCredited]','40.011');await click(panel+' input[name=cardCreditConfirm]');await button('Save manual credited amount',panel+' button');
  await check(s=>document.querySelector(s+' [role=alert]')?.innerText.includes('up to two decimals'),'invalid precision blocked',panel);
  assert.equal(await evaluate(()=>window.cardWrites.length),0);
  await fill(panel+' input[name=cardCredited]','40.01');
  assert.equal(await evaluate(s=>[...document.querySelectorAll(s+' button')].find(e=>e.textContent==='Save manual credited amount')?.disabled,panel),true);
  await click(panel+' input[name=cardCreditConfirm]');await button('Save manual credited amount',panel+' button');
  await check(s=>document.querySelector(s+' [role=alert]')?.innerText.includes('Could not confirm this manual card record.'),'ambiguous committed credit',panel);
  assert.equal(await evaluate(s=>[...document.querySelectorAll(s+' fieldset')].every(e=>e.disabled),panel),true);
  assert.equal(await evaluate(s=>document.querySelector(s+' button')?.disabled,exportPanel),true);
  await nav('/app/accounts','Accounts');await nav('/app/preferences','Settings');await button('Retry same manual card request',panel+' button');
  await check(s=>document.querySelector(s)?.innerText.includes('Manual credited amount saved.')&&document.querySelector(s)?.innerText.includes('Recorded credits: ₹40.01')&&document.querySelector(s)?.innerText.includes('Remaining recorded statement amount: ₹60.02'),'replay and exact remaining',panel);
  const writes=await evaluate(()=>window.cardWrites);assert.equal(writes.length,2);assert.deepEqual(writes[0],writes[1]);assert.equal(writes[0].status,201);
  const saved=writes[0].result;assert.equal(saved.id,writes[0].key);assert.equal(saved.amountCreditedPaise,'4001');
  assert.deepEqual(await evaluate(async p=>(await(await fetch(p)).json()).credits,route),[saved]);
  await fill(panel+' input[name=cardCredited]','60.03');await click(panel+' input[name=cardCreditConfirm]');await button('Save manual credited amount',panel+' button');
  await check(s=>document.querySelector(s+' [role=alert]')?.innerText.includes('cannot exceed'),'overcredit blocked',panel);
  assert.equal(await evaluate(()=>window.cardWrites.length),2);
  await fill(panel+' input[name=cardCredited]','60.02');await click(panel+' input[name=cardCreditConfirm]');await button('Save manual credited amount',panel+' button');
  await check(s=>document.querySelector(s)?.innerText.includes('Remaining recorded statement amount: ₹0.00')&&document.querySelector(s)?.innerText.includes('Remaining recorded statement amount: ₹100.03'),'separate statement amounts retained',panel);
  assert.deepEqual(await snapshot(),baseline);await noOverflow();await storage();
  await command('Emulation.setDeviceMetricsOverride',{...size,deviceScaleFactor:1});await noOverflow();
  pass('desktop card statement confirmation and overlap denial, mobile precision/overcredit, committed-response navigation replay and per-statement remaining; unchanged INR');
  current='actual standalone card Blob';
  await evaluate(()=>{
    window.cardDownload=null;const blobs=new Map(),create=URL.createObjectURL.bind(URL);
    URL.createObjectURL=function(blob){const href=create(blob);if(blob instanceof Blob)blobs.set(href,blob);return href;};
    const click=HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click=function(){
      if(this.download==='expenseer-manual-card-statement-fixture-v1.json'&&this.href.startsWith('blob:')){
        const file=blobs.get(this.href),captured={filename:this.download,blob:Boolean(file),body:null,parseFailed:!file};window.cardDownload=captured;
        if(file)void file.text().then(text=>JSON.parse(text)).then(body=>{captured.body=body;}).catch(()=>{captured.parseFailed=true;});return;
      }
      return click.call(this);
    };
  });
  await button('Download manual card JSON',exportPanel+' button');
  await check(s=>document.querySelector(s)?.innerText.includes('Manual card fixture JSON download started.'),'download started',exportPanel);
  await check(()=>Boolean(window.cardDownload?.body)||window.cardDownload?.parseFailed===true,'actual linked Blob captured');
  const captured=await evaluate(()=>window.cardDownload);assert.equal(captured.filename,'expenseer-manual-card-statement-fixture-v1.json');assert.equal(captured.blob,true);
  const expected=await evaluate(async p=>await(await fetch(p)).json(),route);assert.deepEqual(captured.body,expected);
  assert.equal(captured.body.format,'manual-card-statement-fixture-v1');assert.equal(captured.body.completePersonalExport,false);
  assert.equal(captured.body.statements.length,2);assert.equal(captured.body.credits.length,2);
  assert.equal(captured.body.projections[0].actualCardBalanceAvailable,false);assert.equal(captured.body.projections[0].lenderPayoffAvailable,false);assert.equal(captured.body.projections[0].aggregateAcrossStatementsAvailable,false);
  assert.equal(captured.body.projections[0].statements[0].remainingRecordedStatementPaise,'0');assert.equal(captured.body.projections[0].statements[1].remainingRecordedStatementPaise,'10003');
  current='second, nonfixture and conflicting owner isolation';
  await signOut();await signIn(second.email,second.password);await nav('/app/preferences','Settings');
  await check(s=>document.querySelector(s)?.innerText.includes('No manual card statements yet.'),'second owner empty',panel);
  assert.deepEqual(await evaluate(async p=>{const d=await(await fetch(p)).json();return[d.statements,d.credits,d.projections];},route),[[],[],[]]);
  await check(s=>document.querySelector(s)?.innerText.includes('Add an active INR credit card'),'second owner no card',panel);
  await signOut();await signIn(denied.email,denied.password);await nav('/app/preferences','Settings');
  assert.equal(await evaluate(s=>Boolean(document.querySelector(s)),panel),false);
  assert.deepEqual(await evaluate(async(p,d)=>[Boolean((await(await fetch('/api/v1/auth/me')).json()).features?.manualCardFixture),(await fetch(p)).status,(await fetch(d)).status],route,downloadPath),[false,404,404]);
  await signOut();await signIn(conflictOwner.email,conflictOwner.password);await nav('/app/preferences','Settings');
  assert.equal(await evaluate(s=>Boolean(document.querySelector(s)),panel),false);
  assert.equal(await evaluate(()=>Boolean(document.querySelector('section[aria-label="Personal CSV export"]'))),false);
  assert.deepEqual(await evaluate(async(p,d)=>[Boolean((await(await fetch('/api/v1/auth/me')).json()).features?.manualCardFixture),(await fetch(p)).status,(await fetch(d)).status,(await fetch('/api/v1/exports/personal.csv')).status],route,downloadPath),[false,422,422,422]);
  await signOut();await signIn(first.email,first.password);await nav('/app/preferences','Settings');
  await check(s=>document.querySelector(s)?.innerText.includes('Remaining recorded statement amount: ₹0.00'),'first owner restored',panel);
  assert.deepEqual(await snapshot(),baseline);await storage();await signOut();
  pass('actual card-only fixture Blob, exact statement history, second/denied/conflicting owners, no browser stores');
 }
} catch(error) {
 console.error('BROWSER HOLD '+input.stage+' at '+current+' ('+
   (/^(?:Timed out |CDP timeout|browser terminated|Browser evaluation failed|debugger socket)/.test(error.message)?error.message:error.name)+')');

 if(error?.name==='AssertionError' && typeof error.stack==='string'){
  const location=/\n\s+at [^\r\n]*\/ci\/m4-manual-card-browser\.mjs:(\d+):(\d+)\)?(?:\r?\n|$)/.exec(error.stack);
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
