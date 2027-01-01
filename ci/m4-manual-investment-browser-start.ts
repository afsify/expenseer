import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createApp } from '../server/app.ts';
import { consumeToken, register } from '../server/auth.ts';
import { localDatabaseUrl } from '../server/config.ts';
import { database } from '../server/db.ts';
import { migrationNames } from '../server/migration-readiness.ts';

const mode=process.argv[2];
if(process.env.CI!=='true'||process.env.GITHUB_ACTIONS!=='true'||process.env.GITHUB_REF_TYPE!=='branch'
  ||process.env.GITHUB_REF!=='refs/heads/m4-manual-investment-ui-qualification'||process.env.EXPENSEER_CI_M4_INVESTMENT_FIXTURE!=='1'
  ||process.env.EXPENSEER_CI_M4_INVESTMENT_API!=='1'||process.env.EXPENSEER_CI_M4_INVESTMENT_UI!=='1'
  ||process.env.DATABASE_URL!==undefined||process.env.EXPENSEER_PREVIEW_INGRESS_TOKEN!==undefined
  ||process.env.EXPENSEER_PREVIEW_DATABASE_URL!==undefined||process.env.EXPENSEER_PREVIEW_PG_PASSWORD!==undefined
  ||process.argv.length!==3||(mode!=='fixture'&&mode!=='ordinary'))throw new Error('Isolated manual investment UI CI required.');
const url=localDatabaseUrl(process.env.TEST_DATABASE_URL,'expenseer_test'),target=new URL(url);
if(target.hostname!=='127.0.0.1'||target.port!=='55432'||target.username!=='expenseer_test'||!/^[A-F0-9]{48}$/.test(target.password))throw new Error('Disposable DB identity required.');
const pool=database(url);
try{
  const identity=await pool.query(`SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname=current_user
    AND current_database()='expenseer_test' AND current_user='expenseer_test' AND current_user=session_user
    AND inet_server_addr()=inet '127.0.0.1' AND inet_server_port()=55432
    AND NOT r.rolsuper AND NOT r.rolcreatedb AND NOT r.rolcreaterole AND NOT r.rolbypassrls
    AND NOT has_database_privilege(current_user,'expenseer_dev','CONNECT')`);
  if(identity.rowCount!==1)throw new Error('Disposable DB role required.');
  const expected=await migrationNames(),names=(await pool.query<{name:string}>('SELECT name FROM public.expenseer_migrations ORDER BY name')).rows.map(row=>row.name);
  if(expected.length!==12||JSON.stringify(expected)!==JSON.stringify(names))throw new Error('Missing qualified migration baseline.');
  const schema=await pool.query(`SELECT to_regclass('expenseer_investment_fixture.holdings') IS NOT NULL
    AND to_regclass('expenseer_investment_fixture.valuations') IS NOT NULL AS present`);
  if(schema.rows[0]?.present!==true)throw new Error('Missing qualified fixture schema.');
  if(mode==='fixture'){
    const chunks:Buffer[]=[];for await(const chunk of process.stdin)chunks.push(Buffer.from(chunk));
    const input=JSON.parse(Buffer.concat(chunks).toString('utf8')) as {actors?:{email:string;password:string}[]};
    const actors=input.actors;
    if(!Array.isArray(actors)||actors.length!==4||new Set(actors.map(row=>row.email)).size!==4||actors.some((row,i)=>
      !/^smoke-m4-investment-[a-z0-9-]+@example\.(?:test|invalid)$/.test(row.email)||!row.email.endsWith(i===2?'@example.invalid':'@example.test')||!/^[A-F0-9]{48}$/.test(row.password)))throw new Error('Expected isolated fictional browser actors.');
    for(const [index,actor] of actors.entries()){
      const enrollEmail=index===2?actor.email.replace('@example.invalid','@example.test'):actor.email;
      const issued=await register(pool,{email:enrollEmail,password:actor.password,name:'Fictional investment UI owner '+(index+1)},true);
      if(!issued.localToken)throw new Error('Fictional enrollment failed.');
      await consumeToken(pool,'verify',issued.localToken);
      if(index===2){
        const changed=await pool.query('UPDATE public.users SET email=$1 WHERE email=$2 AND verified_at IS NOT NULL',[actor.email,enrollEmail]);
        if(changed.rowCount!==1)throw new Error('Disposable denied actor not prepared.');
      }
      if(index===3){
        const conflict=await pool.query(`INSERT INTO expenseer_debt_fixture.debts(workspace_id,owner_user_id,id,label,opening_date,opening_principal_paise)
          SELECT m.workspace_id,m.user_id,$2,'Fictional conflict','2026-08-01',1 FROM public.memberships m JOIN public.users u ON u.id=m.user_id
          WHERE u.email=$1 AND u.verified_at IS NOT NULL AND m.role='owner'`,[actor.email,randomUUID()]);
        if(conflict.rowCount!==1)throw new Error('Disposable incompatible actor not prepared.');
      }
    }
  }
}catch{await pool.end().catch(()=>undefined);throw new Error('Disposable manual investment UI preparation failed.');}
pool.on('error',()=>console.error('Disposable manual investment UI database closed.'));
const app=createApp({pool,origin:'http://127.0.0.1:4173',localTest:true,enablePersonalCsv:true,
  ...(mode==='fixture'?{manualInvestmentFixtureMode:'synthetic-only' as const}:{}),staticDirectory:fileURLToPath(new URL('../dist/',import.meta.url))});
const server=app.listen(4173,'127.0.0.1',()=>console.log('Disposable manual investment UI started.'));
server.on('error',async()=>{console.error('Disposable manual investment UI failed to bind.');await pool.end();process.exitCode=1;});
for(const signal of ['SIGINT','SIGTERM'] as const)process.once(signal,()=>server.close(()=>{void pool.end();}));
