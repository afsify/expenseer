import { fileURLToPath } from 'node:url';
import { createApp } from '../server/app.ts';
import { consumeToken, register } from '../server/auth.ts';
import { localDatabaseUrl } from '../server/config.ts';
import { database, inTransaction } from '../server/db.ts';
import { migrationNames } from '../server/migration-readiness.ts';

const mode=process.argv[2];
if (process.env.CI!=='true' || process.env.GITHUB_ACTIONS!=='true'
    || process.env.GITHUB_REF_TYPE!=='branch' || process.env.GITHUB_REF!=='refs/heads/m4-real-currency-v3-admission-qualification'
    || process.env.EXPENSEER_CI_M4_REAL_CURRENCY_API!=='1' || process.env.EXPENSEER_CI_M4_REAL_CURRENCY_UI!=='1' || process.env.EXPENSEER_CI_M4_REAL_TRANSFER_API!=='1' || process.env.EXPENSEER_CI_M4_V3_ACCOUNT_ADMISSION!=='1'
    || process.env.DATABASE_URL!==undefined || process.env.EXPENSEER_PREVIEW_INGRESS_TOKEN!==undefined
    || process.env.EXPENSEER_PREVIEW_DATABASE_URL!==undefined || process.env.EXPENSEER_PREVIEW_PG_PASSWORD!==undefined
    || process.argv.length!==3 || (mode!=='fixture' && mode!=='ordinary')) throw new Error('Isolated real currency UI CI required.');
const url=localDatabaseUrl(process.env.TEST_DATABASE_URL,'expenseer_test');
const target=new URL(url);
if(target.hostname!=='127.0.0.1'||target.port!=='55432'||target.username!=='expenseer_test'
   ||!/^[A-F0-9]{48}$/.test(target.password)) throw new Error('Disposable DB identity required.');
const pool=database(url);
try {
  const identity=await pool.query(`SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname=current_user
    AND current_database()='expenseer_test' AND current_user='expenseer_test' AND current_user=session_user
    AND inet_server_addr()=inet '127.0.0.1' AND inet_server_port()=55432
    AND NOT r.rolsuper AND NOT r.rolcreatedb AND NOT r.rolcreaterole AND NOT r.rolbypassrls
    AND NOT has_database_privilege(current_user,'expenseer_dev','CONNECT')`);
  if(identity.rowCount!==1) throw new Error('Disposable DB role required.');
  const expected=await migrationNames();
  const names=(await pool.query<{name:string}>('SELECT name FROM public.expenseer_migrations ORDER BY name')).rows.map(row=>row.name);
  // Prior isolated HTTP test must have completed migration 001-012 and explicit 013 and 014.
  if(expected.length!==12||JSON.stringify(expected)!==JSON.stringify(names)) throw new Error('Missing qualified migration baseline.');
  const relations=await pool.query(`SELECT pg_catalog.to_regclass('public.foreign_currency_accounts') IS NOT NULL
    AND pg_catalog.to_regclass('public.foreign_currency_release_permits') IS NOT NULL
    AND pg_catalog.to_regclass('public.foreign_currency_transfer_records') IS NOT NULL
    AND pg_catalog.to_regclass('public.foreign_currency_transfer_release_permits') IS NOT NULL AS present`);
  if(relations.rows[0]?.present!==true) throw new Error('Missing qualified release schema.');
  if(mode==='fixture') {
    const chunks: Buffer[]=[];
    for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
    const input=JSON.parse(Buffer.concat(chunks).toString('utf8')) as { actors?: {email:string;password:string}[] };
    const actors=input.actors;
    if(!Array.isArray(actors)||actors.length!==3||new Set(actors.map(row=>row.email)).size!==3
      ||actors.some(row=>!/^smoke-m4-real-[a-z0-9-]+@example\.test$/.test(row.email)||!/^[A-F0-9]{48}$/.test(row.password))) {
      throw new Error('Expected three separate fictional owners.');
    }
    for(const [index,actor] of actors.entries()) {
      const issued=await register(pool,{email:actor.email,password:actor.password,name:'Fictional currency UI owner '+(index+1)},true);
      if(!issued.localToken) throw new Error('Fictional enrollment failed.');
      await consumeToken(pool,'verify',issued.localToken);
      if(index<2) await inTransaction(pool,async client=>{
        const result=await client.query(`INSERT INTO public.foreign_currency_release_permits(workspace_id,owner_user_id,export_contract)
          SELECT m.workspace_id,m.user_id,'personal-currency-v2' FROM public.memberships m
          JOIN public.users u ON u.id=m.user_id WHERE u.email=$1 AND u.verified_at IS NOT NULL AND m.role='owner'`,[actor.email]);
        if(result.rowCount!==1) throw new Error('Disposable permit provision failed.');
        const pair=await client.query(`INSERT INTO public.foreign_currency_transfer_release_permits(workspace_id,owner_user_id,account_export_contract,export_contract)
          SELECT m.workspace_id,m.user_id,'personal-currency-v2','personal-currency-v3' FROM public.memberships m JOIN public.users u ON u.id=m.user_id
          WHERE u.email=$1 AND u.verified_at IS NOT NULL AND m.role='owner'`,[actor.email]);
        if(pair.rowCount!==1) throw new Error('Disposable transfer permit provision failed.');
      });
    }
  }
} catch {
  await pool.end().catch(()=>undefined);
  throw new Error('Disposable real currency UI preparation failed.');
}
pool.on('error',()=>console.error('Disposable real currency UI database closed.'));
const app=createApp({pool,origin:'http://127.0.0.1:4173',localTest:true,enablePersonalCsv:true,
  ...(mode==='fixture'?{realCurrencyReleaseFixture:'synthetic-only' as const,realCurrencyTransferReleaseFixture:'synthetic-only' as const}:{}),
  staticDirectory:fileURLToPath(new URL('../dist/',import.meta.url))});
const server=app.listen(4173,'127.0.0.1',()=>console.log('Disposable real currency UI started.'));
server.on('error',async()=>{console.error('Disposable real currency UI failed to bind.');await pool.end();process.exitCode=1;});
for(const signal of ['SIGINT','SIGTERM'] as const) process.once(signal,()=>server.close(()=>{void pool.end();}));
