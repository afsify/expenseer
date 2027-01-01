import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { consumeToken, register } from '../server/auth.ts';
import { localDatabaseUrl } from '../server/config.ts';
import { database, inTransaction } from '../server/db.ts';
import { createTransaction, dashboard } from '../server/ledger.ts';
import { readCategoryReport } from '../server/m2/category-query.ts';
import { readPersonalCsv } from '../server/m2/personal-export.ts';
import { readPersonalXlsx } from '../server/m3/personal-xlsx.ts';
import { foreignCurrencyAccounts } from '../server/m4/foreign-currency-accounts.ts';
import { migrate } from '../server/migrate.ts';
import { migrationNames, migrationHealth } from '../server/migration-readiness.ts';
import { createAccount, createCategory } from '../server/model.ts';
import type { Scope } from '../server/model.ts';

test('prospective real currency account upgrade from 12, safe empty rollback, explicit release permit, exact manual preview and legacy isolation', async () => {
  assert.equal(process.env.CI, 'true');
  assert.equal(process.env.GITHUB_ACTIONS, 'true');
  assert.equal(process.env.GITHUB_REF, 'refs/heads/m4-real-currency-account-release-qualification');
  assert.equal(process.env.GITHUB_REF_TYPE, 'branch');
  assert.equal(process.env.EXPENSEER_CI_M4_REAL_ACCOUNT_RELEASE, '1');
  const url = localDatabaseUrl(process.env.TEST_DATABASE_URL, 'expenseer_test');
  const address = new URL(url);
  assert.equal(address.hostname, '127.0.0.1');
  assert.equal(address.port, '55432');
  assert.equal(address.username, 'expenseer_test');
  assert.match(address.password, /^[A-F0-9]{48}$/);
  const pool = database(url);
  try {
    const identity = await pool.query(`SELECT current_database() AS database,current_user AS role,
      host(inet_server_addr()) AS host,inet_server_port() AS port,
      has_database_privilege(current_user,'expenseer_dev','CONNECT') AS dev_connect,
      (SELECT rolsuper FROM pg_roles WHERE rolname=current_user) AS superuser`);
    assert.deepEqual(identity.rows,[{database:'expenseer_test',role:'expenseer_test',host:'127.0.0.1',port:55432,dev_connect:false,superuser:false}]);
    const names = await migrationNames();
    assert.equal(names.length, 12);
    assert.deepEqual(await migrate(pool), names);
    const baselineMigration = (await pool.query('SELECT name,checksum FROM public.expenseer_migrations ORDER BY name')).rows;

    async function owner(n: number): Promise<Scope> {
      const email = 'm4-real-release-' + randomUUID() + '@example.test';
      const issued = await register(pool, { email, password: randomUUID(), name: 'Fictional release owner ' + n }, true);
      assert.ok(issued.localToken);
      await consumeToken(pool, 'verify', issued.localToken);
      const { rows: [scope] } = await pool.query<Scope>(`SELECT m.workspace_id AS "workspaceId",m.user_id AS "userId"
        FROM public.memberships m JOIN public.users u ON u.id=m.user_id WHERE u.email=$1 AND u.verified_at IS NOT NULL`, [email]);
      assert.ok(scope);
      return scope;
    }
    const first = await owner(1);
    const second = await owner(2);
    const deniedOwner = await owner(3);
    const usdOwner = await owner(4);
    const cash = await inTransaction(pool, client => createAccount(client, first.workspaceId, { name:'Fictional INR cash',kind:'cash',opening:'75.00' }));
    const category = await inTransaction(pool,client=>createCategory(client,first.workspaceId,{name:'Fictional INR expense',kind:'expense'}));
    await inTransaction(pool,client=>createTransaction(client,first.workspaceId,{kind:'expense',accountId:cash.id,
      categoryId:category.id,amount:'2.05',occurredAt:'2026-08-01T00:00:00+05:30',notes:'Fictional INR item'}));
    const range={from:'2026-08-01T00:00:00+05:30',to:'2026-09-01T00:00:00+05:30'};
    const ledgerBefore=await dashboard(pool,first.workspaceId,'2026-08');
    const reportBefore=await readCategoryReport(pool,first,range);
    const csvBefore=await readPersonalCsv(pool,first);
    const xlsxBefore=await readPersonalXlsx(pool,first);
    assert.equal(ledgerBefore.netBalancePaise,'7295');

    const unavailable = foreignCurrencyAccounts(pool);
    await assert.rejects(unavailable.list(first), { code:'not_found' });
    const up=await readFile(new URL('../server/m4/release/013_foreign_currency_accounts.up.sql',import.meta.url),'utf8');
    const down=await readFile(new URL('../server/m4/release/013_foreign_currency_accounts.down.sql',import.meta.url),'utf8');
    const apply=(sql:string)=>inTransaction(pool,async client=>{await client.query(sql);});
    await apply(up);
    assert.deepEqual(await migrationNames(), names);
    assert.deepEqual(await migrate(pool), []);
    assert.deepEqual((await pool.query('SELECT name,checksum FROM public.expenseer_migrations ORDER BY name')).rows,baselineMigration);
    assert.equal((await migrationHealth(query=>pool.query<{name:string}>(query))).status,200);
    assert.deepEqual((await pool.query('SELECT code,minor_digits FROM public.foreign_currency_units ORDER BY code')).rows,
      [{code:'AED',minor_digits:2},{code:'EUR',minor_digits:2},{code:'GBP',minor_digits:2},{code:'JPY',minor_digits:0},{code:'KWD',minor_digits:3},{code:'USD',minor_digits:2}]);
    assert.equal((await pool.query('SELECT count(*)::int AS count FROM public.foreign_currency_release_permits')).rows[0].count,0);
    const grants=await pool.query(`SELECT count(*)::int AS count FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) acl
      WHERE c.relnamespace='public'::regnamespace AND c.relname IN ('foreign_currency_units','foreign_currency_accounts','foreign_currency_release_permits')
      AND acl.grantee=0`);
    assert.equal(grants.rows[0].count,0);
    await apply(down);
    assert.equal((await pool.query("SELECT to_regclass('public.foreign_currency_accounts') AS relation")).rows[0].relation,null);
    assert.deepEqual((await pool.query('SELECT name,checksum FROM public.expenseer_migrations ORDER BY name')).rows,baselineMigration);
    assert.equal(await readPersonalCsv(pool,first),csvBefore);
    assert.deepEqual(await readPersonalXlsx(pool,first),xlsxBefore);
    await apply(up);
    assert.equal(await readPersonalCsv(pool,first),csvBefore);
    assert.deepEqual(await readPersonalXlsx(pool,first),xlsxBefore);

    const configured=foreignCurrencyAccounts(pool,{enabled:true,exportContract:'personal-currency-v2'});
    const proposed=(name:string,currencyCode:string,openingAmount:string)=>({id:randomUUID(),name,currencyCode,openingAmount,kind:'cash'});
    await assert.rejects(configured.create(first,proposed('Fictional denied USD','USD','1.00')),{code:'not_found'});
    const direct=(scope:Scope,ownerId:string,code:string,digits:number,minor:string)=>pool.query(`INSERT INTO public.foreign_currency_accounts
      (workspace_id,owner_user_id,id,name,kind,currency_code,minor_digits,opening_minor)
      VALUES ($1,$2,$3,'Fictional direct account','cash',$4,$5,$6)`,
    [scope.workspaceId,ownerId,randomUUID(),code,digits,minor]);
    await assert.rejects(direct(first,first.userId,'USD',2,'100'),{code:'23503'});
    await assert.rejects(pool.query(`INSERT INTO public.foreign_currency_release_permits VALUES ($1,$2,'personal-currency-v2')`,
      [first.workspaceId,second.userId]),{code:'23503'});

    // Qualification only: simulate future coordinated release permits for disposable owners.
    // No production permit provisioner is present, and legacy CSV/XLSX are not a complete
    // foreign-account export. They are checked only before this synthetic activation.
    await pool.query(`INSERT INTO public.foreign_currency_release_permits (workspace_id,owner_user_id,export_contract)
      VALUES ($1,$2,'personal-currency-v2'),($3,$4,'personal-currency-v2'),($5,$6,'personal-currency-v2')`,
    [first.workspaceId,first.userId,second.workspaceId,second.userId,usdOwner.workspaceId,usdOwner.userId]);
    await assert.rejects(apply(down),{code:'23514'});
    await assert.rejects(unavailable.list(first),{code:'not_found'});
    await assert.rejects(foreignCurrencyAccounts(pool,{enabled:true,exportContract:'unknown'}).list(first),{code:'not_found'});
    await assert.rejects(configured.list(deniedOwner),{code:'not_found'});
    await assert.rejects(configured.list({workspaceId:first.workspaceId,userId:second.userId}),{code:'not_found'});
    await pool.query('INSERT INTO public.operational_admins(user_id) VALUES ($1)',[usdOwner.userId]);
    await assert.rejects(configured.list(usdOwner),{code:'not_found'});

    const input=proposed('Fictional USD account','USD','12.05');
    const [usd,replay]=await Promise.all([configured.create(first,input),configured.create(first,input)]);
    assert.deepEqual(usd,replay);
    assert.deepEqual(usd,{id:input.id,name:'Fictional USD account',kind:'cash',currencyCode:'USD',
      minorDigits:2,openingMinor:'1205',openingAmount:'12.05',version:1,archivedAt:null});
    await assert.rejects(configured.create(first,{...input,openingAmount:'12.06'}),{code:'idempotency_mismatch'});
    const jpy=await configured.create(first,proposed('Fictional JPY account','JPY','9000000000000000'));
    const kwd=await configured.create(first,proposed('Fictional KWD account','KWD','-0.001'));
    const foreign=await configured.create(second,proposed('Fictional other USD','USD','5.00'));
    assert.deepEqual([jpy,kwd].map(row=>[row.currencyCode,row.minorDigits,row.openingMinor,row.openingAmount]),
      [['JPY',0,'9000000000000000','9000000000000000'],['KWD',3,'-1','-0.001']]);
    assert.deepEqual(await configured.list(first),[jpy,kwd,usd]);
    assert.deepEqual(await configured.list(second),[foreign]);
    await assert.rejects(configured.read(second,usd.id),{code:'not_found'});
    await assert.rejects(configured.create(first,proposed('Fictional incompatible INR','INR','1.00')),{code:'invalid_input'});
    await assert.rejects(configured.create(first,proposed('Fictional invalid precision','JPY','1.01')),{code:'invalid_input'});
    await assert.rejects(configured.create(first,proposed('Fictional invalid bound','USD','90000000000000.01')),{code:'invalid_input'});
    await assert.rejects(direct(first,second.userId,'USD',2,'100'),{code:'23503'});
    await assert.rejects(direct(first,first.userId,'USD',3,'100'),{code:'23503'});
    await assert.rejects(direct(first,first.userId,'USD',2,'9000000000000001'),{code:'23514'});
    await assert.rejects(pool.query("INSERT INTO public.foreign_currency_units VALUES ('INR',2)"),{code:'23514'});

    const manual={sourceId:usd.id,targetId:kwd.id,sourceAmount:'12.05',rateTargetMajorPerSourceMajor:'0.125'};
    const preview=await configured.preview(first,manual);
    assert.deepEqual(preview,{sourceId:usd.id,targetId:kwd.id,sourceCurrency:'USD',targetCurrency:'KWD',previewOnly:true,
      sourceMinor:'1205',targetMinor:'1506',sourceAmount:'12.05',targetAmount:'1.506',sourceDigits:2,targetDigits:3,
      rateTargetMajorPerSourceMajor:'0.125',rounded:true});
    const tie=await configured.preview(first,{sourceId:jpy.id,targetId:usd.id,sourceAmount:'1',rateTargetMajorPerSourceMajor:'0.005'});
    assert.deepEqual([tie.sourceCurrency,tie.targetCurrency,tie.sourceMinor,tie.targetMinor,tie.rounded],['JPY','USD','1','1',true]);
    await assert.rejects(configured.preview(first,{...manual,targetId:foreign.id}),{code:'not_found'});
    await assert.rejects(configured.preview(first,{...manual,targetId:cash.id}),{code:'not_found'});
    await assert.rejects(configured.preview(first,{...manual,targetId:usd.id}),{code:'invalid_fx_quote'});
    await assert.rejects(configured.preview(first,{...manual,rateTargetMajorPerSourceMajor:'0'}),{code:'invalid_fx_quote'});
    assert.deepEqual(await configured.list(first),[jpy,kwd,usd]);
    await assert.rejects(apply(down),{code:'23514'});
    assert.deepEqual(await configured.list(first),[jpy,kwd,usd]);
    assert.deepEqual(await dashboard(pool,first.workspaceId,'2026-08'),ledgerBefore);
    assert.deepEqual(await readCategoryReport(pool,first,range),reportBefore);
    assert.deepEqual((await pool.query('SELECT name,checksum FROM public.expenseer_migrations ORDER BY name')).rows,baselineMigration);
    assert.equal((await pool.query('SELECT count(*)::int AS count FROM public.ledger_entries WHERE workspace_id=$1',[first.workspaceId])).rows[0].count,1);
  } finally { await pool.end(); }
});
