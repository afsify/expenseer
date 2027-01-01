import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { consumeToken, register } from '../server/auth.ts';
import { localDatabaseUrl } from '../server/config.ts';
import { database, inTransaction } from '../server/db.ts';
import { createTransaction, dashboard, voidTransaction } from '../server/ledger.ts';
import { readCategoryReport } from '../server/m2/category-query.ts';
import { readPersonalCsv } from '../server/m2/personal-export.ts';
import { readPersonalXlsx } from '../server/m3/personal-xlsx.ts';
import { readPersonalCurrencyJson } from '../server/m4/personal-currency-export.ts';
import { foreignCurrencyAccounts } from '../server/m4/foreign-currency-accounts.ts';
import { migrate } from '../server/migrate.ts';
import { migrationNames, migrationHealth } from '../server/migration-readiness.ts';
import { categories as listCategories, createAccount, createCategory, updateAccount } from '../server/model.ts';
import type { Scope } from '../server/model.ts';

test('currency-aware JSON export preserves complete legacy scope and segregated foreign accounts', async () => {
  assert.equal(process.env.CI, 'true');
  assert.equal(process.env.GITHUB_ACTIONS, 'true');
  assert.equal(process.env.GITHUB_REF, 'refs/heads/m4-personal-currency-export-qualification');
  assert.equal(process.env.GITHUB_REF_TYPE, 'branch');
  assert.equal(process.env.EXPENSEER_CI_M4_CURRENCY_EXPORT, '1');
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
    const first=await owner(1), second=await owner(2), denied=await owner(3), admin=await owner(4);
    const create=(name:string,opening:string)=>inTransaction(pool,client=>createAccount(client,first.workspaceId,{name,kind:'cash',opening}));
    const cash=await create('=2+2','75.00'), savings=await create('Fictional INR destination','0.00');
    const category=await inTransaction(pool,client=>createCategory(client,first.workspaceId,{name:'Fictional INR expense',kind:'expense'}));
    const incomeCategory=await inTransaction(pool,client=>createCategory(client,first.workspaceId,{name:'Fictional INR income',kind:'income'}));
    const occurredAt='2026-08-01T00:00:00+05:30', utc='2026-07-31T18:30:00.000Z';
    const expense=await inTransaction(pool,client=>createTransaction(client,first.workspaceId,{kind:'expense',accountId:cash.id,
      categoryId:category.id,amount:'2.05',occurredAt,notes:'=2+2\nFictional expense'}));
    const income=await inTransaction(pool,client=>createTransaction(client,first.workspaceId,{kind:'income',accountId:cash.id,
      categoryId:incomeCategory.id,amount:'90000000000000.00',occurredAt,notes:'Fictional voided income'}));
    const voided=await inTransaction(pool,client=>voidTransaction(client,first.workspaceId,income.id,income.version));
    const transfer=await inTransaction(pool,client=>createTransaction(client,first.workspaceId,{kind:'transfer',accountId:cash.id,
      destinationId:savings.id,amount:'1.00',occurredAt,notes:'Fictional transfer'}));
    const dormant=await create('Fictional archived account','-0.01');
    const archived=await inTransaction(pool,client=>updateAccount(client,first.workspaceId,dormant.id,{version:dormant.version,archived:true}));
    const otherCash=await inTransaction(pool,client=>createAccount(client,second.workspaceId,{name:'Fictional second INR',kind:'cash',opening:'3.00'}));
    const range={from:'2026-08-01T00:00:00+05:30',to:'2026-09-01T00:00:00+05:30'};
    const expectedCategories=(await listCategories(pool,first.workspaceId)).sort((a,b)=>a.id.localeCompare(b.id));
    const before=await dashboard(pool,first.workspaceId,'2026-08');
    const report=await readCategoryReport(pool,first,range);
    const csv=await readPersonalCsv(pool,first), xlsx=await readPersonalXlsx(pool,first);
    const otherCsv=await readPersonalCsv(pool,second), otherXlsx=await readPersonalXlsx(pool,second);
    const release={enabled:true,exportContract:'personal-currency-v2'};
    await assert.rejects(readPersonalCurrencyJson(pool,first),{code:'not_found'});
    await assert.rejects(readPersonalCurrencyJson(pool,first,release),{code:'not_found'});

    const up=await readFile(new URL('../server/m4/release/013_foreign_currency_accounts.up.sql',import.meta.url),'utf8');
    await inTransaction(pool,async client=>{await client.query(up);});
    assert.deepEqual(await migrationNames(),names);
    assert.deepEqual(await migrate(pool),[]);
    assert.equal((await migrationHealth(query=>pool.query<{name:string}>(query))).status,200);
    assert.equal(await readPersonalCsv(pool,first),csv);
    assert.deepEqual(await readPersonalXlsx(pool,first),xlsx);
    await assert.rejects(readPersonalCurrencyJson(pool,first,release),{code:'not_found'});
    await pool.query(`INSERT INTO public.foreign_currency_release_permits(workspace_id,owner_user_id,export_contract)
      VALUES ($1,$2,'personal-currency-v2'),($3,$4,'personal-currency-v2'),($5,$6,'personal-currency-v2')`,
    [first.workspaceId,first.userId,second.workspaceId,second.userId,admin.workspaceId,admin.userId]);
    await pool.query('INSERT INTO public.operational_admins(user_id) VALUES ($1)',[admin.userId]);
    const beforeForeign=JSON.parse(await readPersonalCurrencyJson(pool,first,release));
    assert.deepEqual(beforeForeign.foreignOpeningAccounts,[]);
    assert.equal(await readPersonalCsv(pool,first),csv);
    assert.deepEqual(await readPersonalXlsx(pool,first),xlsx);

    const svc=foreignCurrencyAccounts(pool,release);
    // Deliberately reuse an INR record ID in the distinct foreign namespace.
    const usd=await svc.create(first,{id:cash.id,name:'=2+2',currencyCode:'USD',openingAmount:'-12.05',kind:'cash'});
    const jpy=await svc.create(first,{id:randomUUID(),name:'Fictional JPY',currencyCode:'JPY',openingAmount:'9000000000000000',kind:'cash'});
    const kwd=await svc.create(first,{id:randomUUID(),name:'Fictional KWD',currencyCode:'KWD',openingAmount:'0.001',kind:'cash'});
    await assert.rejects(readPersonalCsv(pool,first),{code:'currency_export_required',status:422});
    await assert.rejects(readPersonalXlsx(pool,first),{code:'currency_export_required',status:422});
    // Presence in a different workspace must not suppress complete legacy exports.
    assert.equal(await readPersonalCsv(pool,second),otherCsv);
    assert.deepEqual(await readPersonalXlsx(pool,second),otherXlsx);
    const other=await svc.create(second,{id:randomUUID(),name:'Fictional second foreign',currencyCode:'EUR',openingAmount:'5.00',kind:'cash'});
    assert.equal((JSON.parse(await readPersonalCurrencyJson(pool,second,release))).foreignOpeningAccounts[0].id,other.id);
    await assert.rejects(readPersonalCurrencyJson(pool,{workspaceId:first.workspaceId,userId:second.userId},release),{code:'not_found'});
    await assert.rejects(readPersonalCurrencyJson(pool,denied,release),{code:'not_found'});
    await assert.rejects(readPersonalCurrencyJson(pool,admin,release),{code:'not_found'});
    await assert.rejects(readPersonalCurrencyJson(pool,first,{enabled:true,exportContract:'other'}),{code:'not_found'});
    await assert.rejects(readPersonalCurrencyJson(pool,first),{code:'not_found'});

    const bytes=await readPersonalCurrencyJson(pool,first,release);
    assert.equal(bytes,await readPersonalCurrencyJson(pool,first,release));
    const document=JSON.parse(bytes);
    assert.deepEqual(Object.keys(document),['format','inrLedger','foreignOpeningAccounts']);
    assert.equal(document.format,'personal-currency-v2');
    assert.deepEqual(document.inrLedger,beforeForeign.inrLedger);
    assert.deepEqual([document.inrLedger.currencyCode,document.inrLedger.minorDigits],['INR',2]);
    const byId=<T extends {id:string}>(rows:T[],id:string)=>rows.find(row=>row.id===id);
    const {accounts,categories,transactions}=document.inrLedger;
    assert.equal(accounts.length,3);
    assert.deepEqual(categories,expectedCategories);
    assert.equal(transactions.length,3);
    assert.deepEqual(byId(accounts,cash.id),{id:cash.id,name:'=2+2',kind:'cash',currencyCode:'INR',minorDigits:2,
      openingMinor:'7500',balanceMinor:'7195',archivedAt:null,version:cash.version});
    assert.deepEqual(byId(accounts,savings.id),{id:savings.id,name:'Fictional INR destination',kind:'cash',currencyCode:'INR',minorDigits:2,
      openingMinor:'0',balanceMinor:'100',archivedAt:null,version:savings.version});
    assert.deepEqual(byId(accounts,archived.id),{id:archived.id,name:'Fictional archived account',kind:'cash',currencyCode:'INR',minorDigits:2,
      openingMinor:'-1',balanceMinor:'-1',archivedAt:new Date(archived.archivedAt!).toISOString(),version:archived.version});
    assert.deepEqual(byId(categories,category.id),{id:category.id,name:category.name,kind:'expense',archivedAt:null,version:category.version});
    assert.deepEqual(byId(categories,incomeCategory.id),{id:incomeCategory.id,name:incomeCategory.name,kind:'income',archivedAt:null,version:incomeCategory.version});
    assert.deepEqual(byId(transactions,expense.id),{id:expense.id,kind:'expense',currencyCode:'INR',minorDigits:2,
      accountId:cash.id,destinationId:null,categoryId:category.id,amountMinor:'205',occurredAt:utc,voidedAt:null,notes:expense.notes,version:expense.version});
    assert.deepEqual(byId(transactions,voided.id),{id:voided.id,kind:'income',currencyCode:'INR',minorDigits:2,
      accountId:cash.id,destinationId:null,categoryId:incomeCategory.id,amountMinor:'9000000000000000',occurredAt:utc,
      voidedAt:new Date(voided.voidedAt!).toISOString(),notes:voided.notes,version:voided.version});
    assert.deepEqual(byId(transactions,transfer.id),{id:transfer.id,kind:'transfer',currencyCode:'INR',minorDigits:2,
      accountId:cash.id,destinationId:savings.id,categoryId:null,amountMinor:'100',occurredAt:utc,voidedAt:null,notes:transfer.notes,version:transfer.version});
    const foreign=document.foreignOpeningAccounts;
    assert.deepEqual(foreign.map((row:{id:string})=>row.id),[jpy.id,kwd.id,usd.id]);
    for (const account of [jpy,kwd,usd]) {
      const row=foreign.find((item:{id:string})=>item.id===account.id);
      const {createdAt,...actual}=row;
      assert.equal(new Date(createdAt).toISOString(),createdAt);
      assert.deepEqual(actual,{id:account.id,name:account.name,kind:account.kind,currencyCode:account.currencyCode,
        minorDigits:account.minorDigits,openingMinor:account.openingMinor,version:1,archivedAt:null});
    }
    assert.equal(jpy.openingMinor,'9000000000000000');
    assert.ok(!bytes.includes(first.workspaceId)&&!bytes.includes(first.userId)&&!bytes.includes(other.id)&&!bytes.includes(otherCash.id));
    assert.deepEqual(await dashboard(pool,first.workspaceId,'2026-08'),before);
    assert.deepEqual(await readCategoryReport(pool,first,range),report);

    // An archived foreign row still requires v2. Bypass service only for this
    // disposable fixture; production exposes no foreign archive operation.
    await pool.query('UPDATE public.foreign_currency_accounts SET archived_at=now(),version=2 WHERE workspace_id=$1',[first.workspaceId]);
    const archivedForeign=JSON.parse(await readPersonalCurrencyJson(pool,first,release)).foreignOpeningAccounts;
    assert.equal(archivedForeign.length,3);
    assert.ok(archivedForeign.every((row:{archivedAt:string;version:number})=>row.version===2&&typeof row.archivedAt==='string'));
    await assert.rejects(readPersonalCsv(pool,first),{code:'currency_export_required'});
    await assert.rejects(readPersonalXlsx(pool,first),{code:'currency_export_required'});
    // Bounded complete snapshot: 1001 rows must NOT return a truncated file.
    await pool.query(`INSERT INTO public.foreign_currency_accounts(workspace_id,owner_user_id,id,name,kind,currency_code,minor_digits,opening_minor)
      SELECT $1,$2,gen_random_uuid(),'Fictional bounded ' || n,'cash','USD',2,1 FROM generate_series(1,998) n`,[first.workspaceId,first.userId]);
    await assert.rejects(readPersonalCurrencyJson(pool,first,release),{code:'currency_export_unavailable',status:422});
  } finally { await pool.end(); }
});
