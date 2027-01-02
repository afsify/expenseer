import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp,readFile,realpath,stat,rm,access } from 'node:fs/promises';
import { constants } from 'node:fs';
import { basename,isAbsolute,join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';

type Reply={id:number;error?:unknown;result:unknown};
export async function withHouseholdBrowser(base:string,run:(driver:{
  open:(token:string,householdId:string,mobile:boolean)=>Promise<void>;
  openManagement:(credentials:{bearer:string;csrf:string},role:'owner'|'target',mobile:boolean,discardFirstSuccess?:boolean)=>Promise<void>;
  fill:(selector:string,value:string)=>Promise<void>;
  text:(selector:string)=>Promise<string>;
  click:(selector:string)=>Promise<void>;
  expectText:(selector:string,value:string)=>Promise<void>;
  expectAbsent:(selector:string)=>Promise<void>;
  noOverflow:()=>Promise<void>;
})=>Promise<void>){
  const executable=process.env.EXPENSEER_CI_BROWSER;
  if(process.platform!=='linux'||process.getuid?.()===0||!executable||!isAbsolute(executable)||!/^http:\/\/127\.0\.0\.1:[0-9]+$/.test(base))throw new Error('Disposable browser only');
  const chrome=await realpath(executable);
  if(!/^(chrome|chromium|chromium-browser|google-chrome(?:-stable)?)$/.test(basename(chrome))||!(await stat(chrome)).isFile())throw new Error('Unexpected browser executable');
  await access(chrome,constants.X_OK);
  const profile=await mkdtemp(join(tmpdir(),'expenseer-ci-browser-'));
  const browser=spawn(chrome,['--headless=new','--remote-debugging-port=0','--remote-debugging-address=127.0.0.1',
    '--user-data-dir='+profile,'--no-first-run','--no-default-browser-check','--disable-background-networking','--disable-component-update',
    '--disable-sync','--disable-extensions','--disable-default-apps','--no-service-autorun','--proxy-server=http://127.0.0.1:9',
    '--proxy-bypass-list=127.0.0.1','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1','about:blank'],{detached:true,stdio:'ignore'});
  let startError=false,connection:WebSocket|undefined;
  browser.on('error',()=>{startError=true;});
  const stopped=new Promise<void>(resolve=>browser.once('exit',()=>resolve()));
  const until=async(check:()=>Promise<boolean>,label:string,attempts=48)=>{
    for(let i=0;i<attempts;i++){
      if(startError||browser.exitCode!==null||browser.signalCode!==null)throw new Error('Browser terminated');
      if(await check())return;
      await delay(125);
    }
    throw new Error('Browser timeout '+label);
  };
  try{
    let port=0;
    await until(async()=>{
      const file=await readFile(join(profile,'DevToolsActivePort'),'utf8').catch(()=>'');
      const value=file.split(/\r?\n/)[0];if(!/^\d+$/.test(value))return false;
      port=Number(value);return port>0&&port<=65535;
    },'debug port',200);
    const targets=await fetch('http://127.0.0.1:'+port+'/json/list',{signal:AbortSignal.timeout(5000)}).then(r=>r.json()) as {type:string;webSocketDebuggerUrl:string}[];
    const ws=targets.find(t=>t.type==='page')?.webSocketDebuggerUrl;
    assert.ok(ws);assert.equal(new URL(ws).origin,'ws://127.0.0.1:'+port);
    const socket=new WebSocket(ws);connection=socket;
    await new Promise<void>((resolve,reject)=>{
      const timer=setTimeout(()=>reject(new Error('CDP connect timeout')),5000);
      socket.addEventListener('open',()=>{clearTimeout(timer);resolve();},{once:true});
      socket.addEventListener('error',()=>{clearTimeout(timer);reject(new Error('CDP connect failed'));},{once:true});
    });
    let sequence=0;
    const pending=new Map<number,{resolve:(value:unknown)=>void;reject:(reason:Error)=>void;timer:ReturnType<typeof setTimeout>}>();
    socket.addEventListener('message',event=>{
      const message=JSON.parse(String(event.data)) as Reply;
      const task=pending.get(message.id);if(!task)return;
      pending.delete(message.id);clearTimeout(task.timer);
      if(message.error)task.reject(new Error('CDP failed'));else task.resolve(message.result);
    });
    const command=(method:string,params:Record<string,unknown>={})=>new Promise<unknown>((resolve,reject)=>{
      const id=++sequence;const timer=setTimeout(()=>{pending.delete(id);reject(new Error('CDP command timeout'));},5000);
      pending.set(id,{resolve,reject,timer});socket.send(JSON.stringify({id,method,params}));
    });
    const evaluate=async<T>(expression:string):Promise<T>=>{
      const reply=await command('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true}) as {exceptionDetails?:unknown;result:{value:T}};
      if(reply.exceptionDetails)throw new Error('Browser evaluation failed');
      return reply.result.value;
    };
    await command('Page.enable');await command('Runtime.enable');
    let script:string|undefined;
    let identity=0;
    const navigate=async(source:string,path:string,heading:string,mobile:boolean)=>{
      await command('Page.navigate',{url:'about:blank'});
      if(script)await command('Page.removeScriptToEvaluateOnNewDocument',{identifier:script});
      await command('Emulation.setDeviceMetricsOverride',{width:mobile?390:1440,height:mobile?844:900,deviceScaleFactor:1,mobile});

      script=(await command('Page.addScriptToEvaluateOnNewDocument',{source}) as {identifier:string}).identifier;
      await command('Page.navigate',{url:base+path});
      await until(()=>evaluate<boolean>("document.querySelector('h1')?.textContent==="+JSON.stringify(heading)),'view');
      await command('Page.removeScriptToEvaluateOnNewDocument',{identifier:script});script=undefined;
    };
    const open=(token:string,householdId:string,mobile:boolean)=>navigate('window.__expenseerSyntheticRead='+JSON.stringify({token,householdId,identityKey:String(++identity)})+';','/fixture-ui','Shared accounts',mobile);
    const openManagement=(credentials:{bearer:string;csrf:string},role:'owner'|'target',mobile:boolean,discardFirstSuccess=false)=>navigate('window.__expenseerManagement='+JSON.stringify({...credentials,role,identityKey:String(++identity),discardFirstSuccess})+';','/fixture-management','Household management',mobile);
    const fill=async(selector:string,value:string)=>{
      await until(()=>evaluate<boolean>('Boolean(document.querySelector('+JSON.stringify(selector)+'))'),'field');
      await evaluate('('+String((s:string,v:string)=>{const node=document.querySelector(s);if(!(node instanceof HTMLInputElement||node instanceof HTMLSelectElement))throw new Error('missing field');const proto=node instanceof HTMLSelectElement?HTMLSelectElement.prototype:HTMLInputElement.prototype;Object.getOwnPropertyDescriptor(proto,'value')?.set?.call(node,v);node.dispatchEvent(new Event('input',{bubbles:true}));node.dispatchEvent(new Event('change',{bubbles:true}));})+')('+JSON.stringify(selector)+','+JSON.stringify(value)+')');
    };
    const text=(selector:string)=>evaluate<string>('document.querySelector('+JSON.stringify(selector)+')?.textContent??""');
    const click=async(selector:string)=>{
      await until(()=>evaluate<boolean>('Boolean(document.querySelector('+JSON.stringify(selector)+'))'),'control');
      await evaluate('document.querySelector('+JSON.stringify(selector)+').click()');
    };
    const expectText=(selector:string,value:string)=>until(async()=>await text(selector)===value,'text');
    const expectAbsent=(selector:string)=>until(()=>evaluate<boolean>('!document.querySelector('+JSON.stringify(selector)+')'),'absent');
    const noOverflow=()=>until(()=>evaluate<boolean>('document.documentElement.scrollWidth<=innerWidth+1'),'layout');
    await run({open,openManagement,fill,text,click,expectText,expectAbsent,noOverflow});
  }finally{
    connection?.close();
    if(browser.pid){try{process.kill(-browser.pid,'SIGTERM');}catch{/* already stopped */}}
    await Promise.race([stopped,delay(1500)]);
    if(browser.pid&&browser.exitCode===null&&browser.signalCode===null){try{process.kill(-browser.pid,'SIGKILL');}catch{/* already stopped */}}
    await Promise.race([stopped,delay(1500)]);
    await rm(profile,{recursive:true,force:true,maxRetries:4,retryDelay:200});
  }
}
