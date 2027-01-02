import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { PoolClient } from 'pg';

const digests = [
  '271f7fd316cacc5438f4900baae6fb53b1bbd93d3703ca0f5225a06b79593b38',
  '219c03b85f3929cff8c52e46b4c3c67b8198559a33e6d660ac204d0c13662200',
  'd9c3648a3129e7217f4398a8234a6efe091ceeeeacfb53c31d2349e94830e7f6',
] as const;
const hash = (value: string) => createHash('sha256').update(value).digest('hex');

function requireFixture() {
  if (process.env.CI !== 'true' || process.env.GITHUB_ACTIONS !== 'true'
      || process.env.GITHUB_REF !== 'refs/heads/m4-currency-backup-restore-qualification'
      || process.env.EXPENSEER_CI_M4_BACKUP_RESTORE !== '1' || process.env.DATABASE_URL !== undefined) {
    throw new Error('Disposable FX catalog fixture required.');
  }
}

const fxRelations = `WITH fx AS (SELECT c.* FROM pg_class c
  WHERE c.relnamespace='public'::regnamespace AND starts_with(c.relname,'foreign_currency_')
    AND c.relkind IN ('r','v','p','m','f','S'))`;
const fxFunctions = `WITH routines AS (SELECT p.* FROM pg_proc p
  WHERE p.pronamespace='public'::regnamespace
    AND (p.proname='reject_foreign_currency_transfer_mutation' OR starts_with(p.proname,'foreign_currency_')))`;

async function capture(client: PoolClient) {
  await client.query('SET LOCAL search_path TO pg_catalog,public');
  const queries = [
    fxRelations + ` SELECT relname,relkind,relpersistence,relrowsecurity,relforcerowsecurity,reloptions,
      pg_get_userbyid(relowner) AS owner,CASE WHEN relkind='v' THEN pg_get_viewdef(oid) END AS definition
      FROM fx ORDER BY relname`,
    fxRelations + ` SELECT f.relname,a.attnum,a.attname,format_type(a.atttypid,a.atttypmod) AS type,
      a.attnotnull,a.attgenerated,a.attidentity,a.attisdropped,n.nspname AS collation_schema,c.collname,
      pg_get_expr(d.adbin,d.adrelid) AS default_expression
      FROM fx f JOIN pg_attribute a ON a.attrelid=f.oid AND a.attnum>0
      LEFT JOIN pg_attrdef d ON d.adrelid=f.oid AND d.adnum=a.attnum
      LEFT JOIN pg_collation c ON c.oid=a.attcollation LEFT JOIN pg_namespace n ON n.oid=c.collnamespace
      ORDER BY f.relname,a.attnum`,
    fxRelations + ` SELECT f.relname,c.conname,c.contype,c.convalidated,c.condeferrable,c.condeferred,c.connoinherit,
      pg_get_constraintdef(c.oid) AS definition FROM fx f JOIN pg_constraint c ON c.conrelid=f.oid
      ORDER BY f.relname,c.conname`,
    fxRelations + ` SELECT f.relname,c.relname AS index_name,i.indisvalid,i.indisready,pg_get_indexdef(i.indexrelid) AS definition
      FROM fx f JOIN pg_index i ON i.indrelid=f.oid JOIN pg_class c ON c.oid=i.indexrelid
      ORDER BY f.relname,c.relname`,
    fxRelations + ` SELECT f.relname,t.tgname,t.tgenabled,pg_get_triggerdef(t.oid) AS definition
      FROM fx f JOIN pg_trigger t ON t.tgrelid=f.oid AND NOT t.tgisinternal ORDER BY f.relname,t.tgname`,
    fxRelations + ` SELECT f.relname,p.polname,pg_get_expr(p.polqual,p.polrelid) AS qual,
      pg_get_expr(p.polwithcheck,p.polrelid) AS with_check FROM fx f JOIN pg_policy p ON p.polrelid=f.oid
      ORDER BY f.relname,p.polname`,
    fxRelations + ` SELECT f.relname,r.rulename,pg_get_ruledef(r.oid) AS definition
      FROM fx f JOIN pg_rewrite r ON r.ev_class=f.oid ORDER BY f.relname,r.rulename`,
    fxFunctions + ` SELECT proname,pg_get_function_identity_arguments(oid) AS args,
      pg_get_functiondef(oid) AS definition,pg_get_userbyid(proowner) AS owner
      FROM routines ORDER BY proname,args`,
    fxRelations + ` SELECT f.relname,pg_get_userbyid(a.grantor) AS grantor,
      CASE WHEN a.grantee=0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END AS grantee,
      a.privilege_type,a.is_grantable FROM fx f
      CROSS JOIN LATERAL aclexplode(coalesce(f.relacl,acldefault(CASE WHEN f.relkind='S' THEN 's' ELSE 'r' END::"char",f.relowner))) a
      ORDER BY f.relname,grantor,grantee,a.privilege_type,a.is_grantable`,
    fxRelations + ` SELECT f.relname,c.attname,pg_get_userbyid(a.grantor) AS grantor,
      CASE WHEN a.grantee=0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END AS grantee,
      a.privilege_type,a.is_grantable FROM fx f JOIN pg_attribute c ON c.attrelid=f.oid AND c.attnum>0
      CROSS JOIN LATERAL aclexplode(c.attacl) a
      ORDER BY f.relname,c.attname,grantor,grantee,a.privilege_type,a.is_grantable`,
    fxFunctions + ` SELECT f.proname,pg_get_function_identity_arguments(f.oid) AS args,
      pg_get_userbyid(a.grantor) AS grantor,CASE WHEN a.grantee=0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END AS grantee,
      a.privilege_type,a.is_grantable FROM routines f
      CROSS JOIN LATERAL aclexplode(coalesce(f.proacl,acldefault('f',f.proowner))) a
      ORDER BY f.proname,args,grantor,grantee,a.privilege_type,a.is_grantable`,
    fxRelations + ` SELECT f.relname,p.right_name,
      has_table_privilege('expenseer_preview_runtime',f.oid,p.right_name) AS permitted,
      has_table_privilege('expenseer_preview_runtime',f.oid,p.right_name||' WITH GRANT OPTION') AS delegated
      FROM fx f CROSS JOIN unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER','MAINTAIN']) p(right_name)
      WHERE f.relkind IN ('r','v') ORDER BY f.relname,p.right_name`,
    fxRelations + ` SELECT f.relname,a.attnum,p.right_name,
      has_column_privilege('expenseer_preview_runtime',f.oid,a.attnum,p.right_name) AS permitted,
      has_column_privilege('expenseer_preview_runtime',f.oid,a.attnum,p.right_name||' WITH GRANT OPTION') AS delegated
      FROM fx f JOIN pg_attribute a ON a.attrelid=f.oid AND a.attnum>0 AND NOT a.attisdropped
      CROSS JOIN unnest(ARRAY['SELECT','INSERT','UPDATE','REFERENCES']) p(right_name)
      WHERE f.relkind IN ('r','v') ORDER BY f.relname,a.attnum,p.right_name`,
    fxFunctions + ` SELECT proname,pg_get_function_identity_arguments(oid) AS args,
      has_function_privilege('expenseer_preview_runtime',oid,'EXECUTE') AS permitted,
      has_function_privilege('expenseer_preview_runtime',oid,'EXECUTE WITH GRANT OPTION') AS delegated
      FROM routines ORDER BY proname,args`,
  ];
  const groups = [];
  for (const sql of queries) groups.push((await client.query(sql)).rows);
  return groups;
}

async function rateTree(client: PoolClient) {
  const { rows } = await client.query<{ tree: string }>(`
    SELECT conbin::text AS tree FROM pg_constraint
    WHERE conrelid='public.foreign_currency_transfer_records'::regclass
      AND conname='foreign_currency_transfer_records_rate_target_per_source_check'
      AND contype='c' AND convalidated`);
  if (rows.length !== 1 || !rows[0].tree) throw new Error('Rate CHECK reference unavailable.');
  return hash(rows[0].tree);
}

const receiptId = '014_rate_check_flatten.forward.sql';

/** Call only from the existing clean, rollback-only FX rehearsal after 001–012. */
export async function buildFxCatalogReference(client: PoolClient, scripts: readonly [string, string, string]) {
  requireFixture();
  if (scripts.some((sql,i) => hash(sql) !== digests[i])) throw new Error('FX reference SQL checksum mismatch.');
  if ((await capture(client)).some(group => group.length)) throw new Error('FX reference requires a clean catalog.');
  await client.query(scripts[0]);
  await client.query(scripts[1]);
  const preimage_hash = await rateTree(client);
  await client.query(scripts[2]);
  const postimage_hash = await rateTree(client);
  if (preimage_hash === postimage_hash) throw new Error('Expected a forward rate CHECK change.');
  const catalog = await capture(client);
  const receipt = { release_id: receiptId, script_hash: digests[2], predecessor_hash: digests[1], preimage_hash, postimage_hash };
  return { catalog, receipt };
}

type Reference = Awaited<ReturnType<typeof buildFxCatalogReference>>;

/** Read-only check against an independent reference. It cannot approve release. */
export async function attestFxCatalog(client: PoolClient, reference: Reference) {
  requireFixture();
  if (!isDeepStrictEqual(await capture(client),reference.catalog)) throw new Error('FX critical catalog mismatch.');
  const { rows: [relation] } = await client.query<{ present: boolean }>(
    "SELECT to_regclass('fx_rate_rehearsal.receipts') IS NOT NULL AS present");
  if (!relation.present) throw new Error('FX rate receipt unavailable.');
  const { rows } = await client.query(`SELECT release_id,script_hash,predecessor_hash,preimage_hash,postimage_hash
    FROM fx_rate_rehearsal.receipts ORDER BY release_id`);
  if (!isDeepStrictEqual(rows,[reference.receipt]) || await rateTree(client) !== reference.receipt.postimage_hash) {
    throw new Error('FX rate receipt or CHECK postimage mismatch.');
  }
  return { criticalCatalogAttested: true, releaseReady: false } as const;
}
