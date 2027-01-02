import type { Pool } from 'pg';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomBytes,timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { executeHouseholdFixtureCommand } from './household-command-fixture.ts';

const actorShape=z.strictObject({syntheticOnly:z.literal(true),verified:z.literal(true),householdId:z.uuid(),principalId:z.uuid(),generationId:z.uuid().nullable()});
function fixtureProcess(){
  const ui=process.env.GITHUB_REF==='refs/heads/m5-household-management-ui-qualification'&&process.env.EXPENSEER_CI_M5_HOUSEHOLD_MANAGEMENT_UI==='1';
  const http=process.env.GITHUB_REF==='refs/heads/m5-household-command-http-qualification'&&process.env.EXPENSEER_CI_M5_HOUSEHOLD_MANAGEMENT_UI===undefined;
  if(process.env.CI!=='true'||process.env.GITHUB_ACTIONS!=='true'||process.env.GITHUB_REF_TYPE!=='branch'
    ||(!http&&!ui)||process.env.EXPENSEER_CI_M5_HOUSEHOLD_COMMAND_HTTP!=='1'
    ||process.env.EXPENSEER_CI_M5_HOUSEHOLD_COMMANDS!=='1'||process.env.DATABASE_URL!==undefined||process.platform!=='linux'||process.getuid?.()===0)
    throw new Error('Disposable household HTTP command qualification required.');
}
/** Strictly disposable same-origin HTTP rehearsal. The fixture harness creates
 * process-only credentials for immutable actor/generation objects. They cannot
 * be issued by a request or used as production identities. No real contact,
 * invitation delivery, tokens in DB, user data or financial operation. */
export async function createHouseholdFixtureCommandServer(pool:Pool,browserBundle?:Buffer){
  fixtureProcess();
  const uiMode=process.env.GITHUB_REF==='refs/heads/m5-household-management-ui-qualification';
  if(uiMode!==Boolean(browserBundle)||browserBundle&&(browserBundle.length<1||browserBundle.length>2000000))throw new Error('Fixture UI bundle required only in UI branch.');
  const actors=new Map<string,{actor:z.infer<typeof actorShape>;csrf:string}>();
  const issueFixtureSession=(raw:unknown)=>{
    fixtureProcess();
    if(actors.size>=100)throw new Error('Fixture identity bound.');
    const actor=actorShape.parse(raw);
    const bearer=randomBytes(32).toString('hex'),csrf=randomBytes(32).toString('hex');
    actors.set(bearer,{actor,csrf});return {bearer,csrf};
  };
  let base='';
  const server=createServer(async(req,res)=>{
    const reply=(status:number,body:unknown)=>{
      res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Connection':'close'});
      res.end(JSON.stringify(body));
    };
    try{
      fixtureProcess();
      if(uiMode&&browserBundle&&req.socket.remoteAddress==='127.0.0.1'&&req.method==='GET'&&(req.url==='/fixture-management'||req.url==='/fixture-management.js')){
        res.writeHead(200,{'Content-Type':req.url==='/fixture-management'?'text/html; charset=utf-8':'text/javascript; charset=utf-8','Cache-Control':'no-store',
          'X-Content-Type-Options':'nosniff','Content-Security-Policy':"default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'"});
        res.end(req.url==='/fixture-management'?'<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Household management fixture</title><div id="root"></div><script src="/fixture-management.js" defer></script></html>':browserBundle);return;
      }
      if(req.socket.remoteAddress!=='127.0.0.1'||req.method!=='POST'||req.url!=='/fixture/household/commands'){
        reply(404,{error:'not_found'});return;
      }
      const single=(name:string)=>{
        const values=req.headersDistinct[name];return values?.length===1?values[0]:null;
      };
      const origin=single('origin'),host=single('host');
      if(origin!==base||host!==new URL(base).host){reply(403,{error:'origin_denied'});return;}
      const authorization=single('authorization'),session=authorization?.startsWith('Bearer ')?actors.get(authorization.slice(7)):undefined;
      if(!session){reply(401,{error:'unauthorized'});return;}
      const csrf=single('x-csrf-token');
      if(!csrf||!/^[a-f0-9]{64}$/.test(csrf)||!timingSafeEqual(Buffer.from(csrf,'hex'),Buffer.from(session.csrf,'hex'))){
        reply(403,{error:'csrf_denied'});return;
      }
      const key=single('idempotency-key'),parsedKey=z.uuid().safeParse(key);
      const contentLength=single('content-length');
      if(!parsedKey.success||single('content-type')!=='application/json'||!contentLength||!/^\d{1,5}$/.test(contentLength)||req.headers['transfer-encoding']){
        reply(400,{error:'invalid_command'});return;
      }
      const expected=Number(contentLength);
      if(expected<2||expected>8192){reply(413,{error:'invalid_command'});return;}
      const chunks:Buffer[]=[];let size=0;
      for await(const chunk of req){
        const bytes=Buffer.isBuffer(chunk)?chunk:Buffer.from(chunk);size+=bytes.length;
        if(size>expected||size>8192){reply(413,{error:'invalid_command'});return;}
        chunks.push(bytes);
      }
      if(size!==expected){reply(400,{error:'invalid_command'});return;}
      let input:unknown;
      try{input=JSON.parse(Buffer.concat(chunks).toString('utf8'));}catch{reply(400,{error:'invalid_command'});return;}
      const result=await executeHouseholdFixtureCommand(pool,session.actor,parsedKey.data,input);
      reply(200,{syntheticOnly:true,receipt:result});
    }catch(error){
      // Static response codes only. No raw error, field values, identity or DB information.
      if(error instanceof z.ZodError)reply(400,{error:'invalid_command'});
      else if(error instanceof Error&&error.message==='fixture_command_denied')reply(403,{error:'command_denied'});
      else if(error instanceof Error&&error.message==='fixture_idempotency_mismatch')reply(409,{error:'idempotency_mismatch'});
      else reply(503,{error:'fixture_unavailable'});
    }
  });
  server.requestTimeout=10000;server.headersTimeout=5000;server.maxHeadersCount=40;
  await new Promise<void>((resolve,reject)=>{
    server.once('error',reject);
    server.listen(0,'127.0.0.1',()=>{server.off('error',reject);resolve();});
  });
  base='http://127.0.0.1:'+(server.address() as AddressInfo).port;
  return {base,issueFixtureSession,close:()=>new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()))};
}
