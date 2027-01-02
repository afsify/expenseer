import { createServer } from 'node:http';
import type { IncomingMessage,ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { database } from '../../server/db.ts';

const audience='sealed-writer-fixture-v1';
const credential=z.string().regex(/^[a-f0-9]{64}$/);
const uuid=z.uuid();
const command=z.strictObject({kind:z.enum(['fixture-fx','fixture-legacy']),value:z.enum(['a','b','c']),key:uuid});
const forward=command.extend({proof:z.string().regex(/^[a-f0-9-]{72}$/),workspaceId:uuid,audience:z.literal(audience)});
const result=z.strictObject({syntheticOnly:z.literal(true),id:uuid});
const base=z.strictObject({dbUrl:z.string(),peer:credential});
const inputShape=z.discriminatedUnion('mode',[
  base.extend({mode:z.literal('writer')}),
  base.extend({mode:z.literal('broker'),writerOrigin:z.string().regex(/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/),
    callers:z.array(z.strictObject({credential,workspaceId:uuid,principalId:uuid})).min(1).max(10)}),
]);
function requireFixture(){
  if(process.env.CI!=='true'||process.env.GITHUB_ACTIONS!=='true'||process.env.GITHUB_REF_TYPE!=='branch'
    ||process.env.GITHUB_REF!=='refs/heads/m4-sealed-authority-handoff-qualification'||process.env.EXPENSEER_CI_SEALED_HANDOFF!=='1'
    ||process.env.DATABASE_URL!==undefined||process.env.TEST_DATABASE_URL!==undefined
    ||process.env.EXPENSEER_CI_BROKER_PASSWORD!==undefined||process.env.EXPENSEER_CI_WRITER_PASSWORD!==undefined||process.env.EXPENSEER_CI_RUNTIME_PASSWORD!==undefined
    ||process.platform!=='linux'||process.getuid?.()===0)throw new Error('fixture_only');
}
function token(req:IncomingMessage){
  const headers=req.headersDistinct.authorization;
  if(headers?.length!==1||!/^Bearer [a-f0-9]{64}$/.test(headers[0]))return null;
  return headers[0].slice(7);
}
const equal=(a:string,b:string)=>timingSafeEqual(Buffer.from(a,'hex'),Buffer.from(b,'hex'));
function header(req:IncomingMessage,name:string){
  const values=req.headersDistinct[name];return values?.length===1?values[0]:null;
}
function send(res:ServerResponse,status:number,body:unknown){
  res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Connection':'close'});
  res.end(JSON.stringify(body));
}
async function body(req:IncomingMessage){
  const raw=header(req,'content-length');
  if(header(req,'content-type')!=='application/json'||!raw||!/^\d{1,5}$/.test(raw)||req.headers['transfer-encoding'])throw new Error('invalid');
  const n=Number(raw);if(n<2||n>8192)throw new Error('invalid');
  const parts:Buffer[]=[];let read=0;
  for await(const chunk of req){
    const b=Buffer.isBuffer(chunk)?chunk:Buffer.from(chunk);read+=b.length;if(read>n)throw new Error('invalid');parts.push(b);
  }
  if(read!==n)throw new Error('invalid');
  return JSON.parse(Buffer.concat(parts).toString('utf8')) as unknown;
}
function dbError(error:unknown){
  const code=typeof error==='object'&&error!==null&&'code' in error?error.code:undefined;
  return code==='42501'?403:code==='23505'?409:code==='23514'?422:503;
}
const failure=(status:number)=>({error:status===400?'invalid_command':status===401?'unauthorized':status===403?'authority_denied':
  status===409?'idempotency_mismatch':status===422?'admission_denied':status===404?'not_found':'fixture_unavailable'});

async function start(){
  requireFixture();
  const chunks:Buffer[]=[];let size=0;
  for await(const chunk of process.stdin){const b=Buffer.isBuffer(chunk)?chunk:Buffer.from(chunk);size+=b.length;if(size>16000)throw new Error('fixture_input');chunks.push(b);}
  const input=inputShape.parse(JSON.parse(Buffer.concat(chunks).toString('utf8')));
  const expectedRole=input.mode==='broker'?'expenseer_fx_broker_test':'expenseer_fx_writer_test';
  const dbUrl=new URL(input.dbUrl);
  if(dbUrl.protocol!=='postgres:'||dbUrl.username!==expectedRole||dbUrl.hostname!=='127.0.0.1'||dbUrl.port!=='55432'||dbUrl.pathname!=='/expenseer_test'
    ||!/^[A-F0-9]{48}$/.test(dbUrl.password)||dbUrl.search||dbUrl.hash)throw new Error('fixture_db');
  if(input.mode==='broker'&&(new Set(input.callers.map(c=>c.credential)).size!==input.callers.length||input.callers.some(c=>equal(c.credential,input.peer))
    ||new URL(input.writerOrigin).origin!==input.writerOrigin))throw new Error('fixture_identity');
  const pool=database(dbUrl.href);
  let server:ReturnType<typeof createServer>|undefined;
  try{
    const identity=await pool.query(`SELECT 1 FROM pg_roles WHERE rolname=current_user AND current_user=$1 AND current_user=session_user
      AND current_database()='expenseer_test' AND inet_server_addr()=inet '127.0.0.1' AND inet_server_port()=55432
      AND NOT rolsuper AND NOT rolbypassrls AND NOT rolcreatedb AND NOT rolcreaterole AND NOT rolreplication
      AND NOT EXISTS(SELECT 1 FROM pg_auth_members WHERE member=pg_roles.oid)
      AND NOT has_database_privilege(current_user,'expenseer_dev','CONNECT')`,[expectedRole]);
    if(identity.rowCount!==1)throw new Error('fixture_db');
    let origin='';
    server=createServer(async(req,res)=>{
      try{
        requireFixture();
        if(req.socket.remoteAddress!=='127.0.0.1'||req.method!=='POST'||req.url!==(input.mode==='broker'?'/fixture/broker/command':'/fixture/writer/command')
          ||header(req,'host')!==new URL(origin).host){send(res,404,failure(404));return;}
        const presented=token(req);
        if(!presented){send(res,401,failure(401));return;}
        if(input.mode==='writer'){
          // Only dedicated peer credential. This is a synthetic channel, not
          // production auth; the sealed DB function still independently checks
          // proof scope/expiry/generation/command/key/audience and admission.
          if(!equal(presented,input.peer)){send(res,401,failure(401));return;}
          let request:z.infer<typeof forward>;
          try{request=forward.parse(await body(req));}catch{send(res,400,failure(400));return;}
          try{
            const created=await pool.query<{id:string}>('SELECT expenseer_authority_fixture.write_record($1,$2,$3,$4,$5,$6) AS id',
              [request.proof,request.workspaceId,request.kind,request.value,request.key,request.audience]);
            if(created.rowCount!==1)throw new Error('fixture_receipt');
            send(res,200,result.parse({syntheticOnly:true,id:created.rows[0].id}));
          }catch(error){const status=dbError(error);send(res,status,failure(status));}
          return;
        }
        // Caller identity is independent of any legacy runtime DB session.
        // No caller-supplied principal, workspace, proof, writer URL/audience.
        const caller=input.callers.find(c=>equal(c.credential,presented));
        if(!caller){send(res,401,failure(401));return;}
        let request:z.infer<typeof command>;
        try{request=command.parse(await body(req));}catch{send(res,400,failure(400));return;}
        let proof:string;
        try{
          const issued=await pool.query<{proof:string}>('SELECT expenseer_authority_fixture.issue_proof($1,$2,$3,$4,$5,$6,$7) AS proof',
            [caller.workspaceId,caller.principalId,request.kind,request.value,request.key,audience,30]);
          if(issued.rowCount!==1)throw new Error('fixture_proof');
          proof=issued.rows[0].proof;
        }catch(error){const status=dbError(error);send(res,status,failure(status));return;}
        // Private fixed peer channel; opaque proof never returned to caller.
        const forwarded=forward.parse({...request,proof,workspaceId:caller.workspaceId,audience});
        const response=await fetch(input.writerOrigin+'/fixture/writer/command',{method:'POST',redirect:'error',
          headers:{Authorization:'Bearer '+input.peer,'Content-Type':'application/json'},body:JSON.stringify(forwarded),
          signal:AbortSignal.timeout(5000)});
        if(response.status!==200){
          const status=[400,401,403,409,422].includes(response.status)?response.status:503;
          await response.body?.cancel();send(res,status,failure(status));return;
        }
        const receipt=result.parse(await response.json());
        send(res,200,receipt);
      }catch{send(res,503,failure(503));}
    });
    server.requestTimeout=10000;server.headersTimeout=5000;server.maxHeadersCount=30;
    const listener=server;
    await new Promise<void>((resolve,reject)=>{listener.once('error',reject);listener.listen(0,'127.0.0.1',()=>{listener.off('error',reject);resolve();});});
    const {port} = listener.address() as AddressInfo; origin='http://127.0.0.1:'+port;
    // No fixture credential, proof, ID, scope, request, or database URL in logs.
    process.stdout.write('READY '+port+'\n');
    let stopping=false;
    const close=()=>{if(stopping)return;stopping=true;listener.close(()=>{void pool.end().then(()=>{process.exitCode=0;},()=>{process.exitCode=1;});});};
    process.once('SIGTERM',close);process.once('SIGINT',close);
  }catch{
    server?.close();await pool.end();throw new Error('fixture_start');
  }
}
void start().catch(()=>{process.stderr.write('Synthetic handoff fixture failed to start\n');process.exitCode=1;});
