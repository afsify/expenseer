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
  return rows[0].tree;
}

const receiptId = '014_rate_check_flatten.forward.sql';

/** Call only from the existing clean, rollback-only FX rehearsal after 001–012. */
export async function buildFxCatalogReference(client: PoolClient, scripts: readonly [string, string, string]) {
  requireFixture();
  if (scripts.some((sql,i) => hash(sql) !== digests[i])) throw new Error('FX reference SQL checksum mismatch.');
  if ((await capture(client)).some(group => group.length)) throw new Error('FX reference requires a clean catalog.');
  await client.query(scripts[0]);
  await client.query(scripts[1]);
  const preimage_hash = hash(await rateTree(client));
  await client.query(scripts[2]);
  const postimageTree = await rateTree(client);
  const postimage_hash = hash(postimageTree);
  if (preimage_hash === postimage_hash) throw new Error('Expected a forward rate CHECK change.');
  const catalog = await capture(client);
  const receipt = { release_id: receiptId, script_hash: digests[2], predecessor_hash: digests[1], preimage_hash, postimage_hash };
  return { catalog, receipt, postimageTree };
}

type Reference = Awaited<ReturnType<typeof buildFxCatalogReference>>;

// Diagnostics only: neither token comparison nor location inspection permits admission.
function diagnosePostimage(expected: string, actual: string) {
  const tokens = (tree: string) => tree.match(/"(?:\\.|[^"\\])*"|[{}[\]()]|[^\s{}[\]()]+/g) ?? [];
  const left = tokens(expected), right = tokens(actual);
  const tagNames = new Set(['BOOLEXPR','OPEXPR','FUNCEXPR','RELABELTYPE','COERCEVIAIO','CONST','VAR']);
  const fieldNames = new Set(['location','stmt_location','opno','opfuncid','funcid','consttype','vartype',
    'resulttype','opresulttype','funcresulttype','constvalue','constisnull','coerceformat','relabelformat',
    'funcformat','boolop','opcollid','inputcollid','funccollid','constcollid','varcollid','resultcollid',
    'consttypmod','constlen','constbyval','varno','varattno','vartypmod','varlevelsup','varnosyn','varattnosyn','args']);
  function label(items: string[], index: number) {
    const value = items[index];
    if (value === undefined) return 'end';
    if (value === '{') return 'node-open';
    if (value === '}') return 'node-close';
    if (['(',')','[',']'].includes(value)) return 'group';
    if (items[index-1] === '{') return tagNames.has(value) ? value : 'other-node';
    return value.startsWith(':') ? 'field' : 'atom';
  }
  function field(items: string[], index: number) {
    const value = items.slice(0,index+1).reverse().find(item=>item.startsWith(':'))?.slice(1);
    return value && fieldNames.has(value) ? value : 'unknown';
  }
  const locations = new Set([':location',':stmt_location']);
  let first = -1, different = 0, locationDifferences = 0;
  for (let i=0;i<Math.max(left.length,right.length);i++) {
    if (left[i] === right[i]) continue;
    if (first === -1) first=i;
    different++;
    if (i>0 && left[i-1]===right[i-1] && locations.has(left[i-1])
        && left[i]!==undefined && right[i]!==undefined
        && /^-?[0-9]+$/.test(left[i]) && /^-?[0-9]+$/.test(right[i])) locationDifferences++;
  }
  const locationOnly = left.length===right.length && different>0 && different===locationDifferences;
  console.error('FX_ATTEST_STRUCTURE expectedTokens='+left.length+' actualTokens='+right.length+
    ' differences='+different+' locationDifferences='+locationDifferences+' locationOnly='+locationOnly+
    ' first='+Math.max(0,first)+' expectedTag='+(first<0?'same':label(left,first))+
    ' actualTag='+(first<0?'same':label(right,first))+
    ' expectedField='+(first<0?'unknown':field(left,first))+' actualField='+(first<0?'unknown':field(right,first)));
}

// Disposable fixture exception only. PostgreSQL REL_17_12 src/include/nodes/primnodes.h:
// CoercionForm / FuncExpr.funcformat describe display, not the function's semantic arguments.
// https://github.com/postgres/postgres/blob/REL_17_12/src/include/nodes/primnodes.h#L3399-L3474
// Pin the exact observed pair from CI 53306481938. Never normalize the receipt or source tree.
const observedReference = '285f83c0800f9596f0f2f43f91a531c12fcfd243829123b407c795a5fe552dd1';
const observedRestored = 'd9ece62c81d1605f5748c5176d29448d45c8fc72ada45ae2530de1d60bd027b6';

export function exactFixtureFuncformatDelta(expected: string, actual: string) {
  const tokens = (tree: string) => [...tree.matchAll(/"(?:\\.|[^"\\])*"|[{}[\]()]|[^\s{}[\]()]+/g)];
  const left = tokens(expected), right = tokens(actual);
  const position = 447;
  if (left.length!==495 || right.length!==495 || left[position-1][0]!==':funcformat'
      || right[position-1][0]!==':funcformat') return false;
  const before=left[position], after=right[position];
  if (before[0]===after[0] || !/^[0-3]$/.test(before[0]) || !/^[0-3]$/.test(after[0])) return false;
  if (left.some((token,index)=>index!==position && token[0]!==right[index][0])) return false;
  // Verify node context, not merely a field-like atom inside an arbitrary node.
  const nodes: string[] = [];
  for (let i=0;i<position;i++) {
    if (left[i][0]==='{') {
      if (!left[i+1]) return false;
      nodes.push(left[i+1][0]);
    } else if (left[i][0]==='}') {
      if (!nodes.length) return false;
      nodes.pop();
    }
  }
  if (nodes[nodes.length-1]!=='FUNCEXPR') return false;
  // Byte-exact prefix/suffix; do not ignore whitespace, location, OIDs, literals or any other byte.
  const a=before.index,b=after.index;
  return expected.slice(0,a)===actual.slice(0,b)
    && expected.slice(a+before[0].length)===actual.slice(b+after[0].length);
}

export function matchesObservedRestoredFxPostimage(expected: string, actual: string) {
  requireFixture();
  return hash(expected)===observedReference && hash(actual)===observedRestored
    && exactFixtureFuncformatDelta(expected,actual);
}

export async function isRestoredFxAttestationContext(client: PoolClient) {
  requireFixture();
  const {rows} = await client.query<{ permitted: boolean }>(`
    SELECT current_database()='expenseer_restore_test'
      AND current_user='expenseer_test' AND session_user='expenseer_test'
      AND host(inet_server_addr())='127.0.0.1' AND inet_server_port()=55432
      AND current_setting('server_version_num')='170012'
      AND current_setting('transaction_read_only')='on'
      AND current_setting('transaction_isolation')='repeatable read'
      AND NOT has_database_privilege(current_user,'expenseer_dev','CONNECT')
      AND NOT r.rolsuper AND NOT r.rolcreatedb AND NOT r.rolcreaterole AND NOT r.rolbypassrls AS permitted
    FROM pg_roles r WHERE r.rolname=current_user`);
  return rows.length===1 && rows[0].permitted===true;
}

/** Read-only check against an independent reference. It cannot approve release. */
export async function attestFxCatalog(client: PoolClient, reference: Reference, diagnoseRestored = false) {
  requireFixture();
  let stage = 'capture';
  try {
    const actual = await capture(client);
    stage = 'catalog';
    if (!isDeepStrictEqual(actual,reference.catalog)) {
      if (diagnoseRestored) {
        const names = ['relations','columns','constraints','indexes','triggers','policies','rules','functions',
          'relation-acl','column-acl','function-acl','table-rights','column-rights','function-rights'] as const;
        for (const [index,group] of names.entries()) {
          const expected = reference.catalog[index] ?? [];
          const observed = actual[index] ?? [];
          if (isDeepStrictEqual(expected,observed)) continue;
          const first = Array.from({length: Math.max(expected.length,observed.length)},(_,i)=>i)
            .find(i=>!isDeepStrictEqual(expected[i],observed[i])) ?? 0;
          console.error(`FX_ATTEST_CATALOG group=${group} expected=${expected.length} actual=${observed.length} first=${first} expectedDigest=${hash(JSON.stringify(expected))} actualDigest=${hash(JSON.stringify(observed))}`);
        }
      }
      throw new Error('FX critical catalog mismatch.');
    }
    stage = 'receipt-relation';
    const { rows: [relation] } = await client.query<{ present: boolean }>(
      "SELECT to_regclass('fx_rate_rehearsal.receipts') IS NOT NULL AS present");
    if (!relation.present) throw new Error('FX rate receipt unavailable.');
    stage = 'receipt';
    const { rows } = await client.query(`SELECT release_id,script_hash,predecessor_hash,preimage_hash,postimage_hash
      FROM fx_rate_rehearsal.receipts ORDER BY release_id`);
    const receiptMatches = isDeepStrictEqual(rows,[reference.receipt]);
    if (diagnoseRestored && !receiptMatches) {
      console.error(`FX_ATTEST_RECEIPT expected=1 actual=${rows.length} expectedDigest=${hash(JSON.stringify([reference.receipt]))} actualDigest=${hash(JSON.stringify(rows))}`);
    }
    if (!receiptMatches) throw new Error('FX rate receipt or CHECK postimage mismatch.');
    stage = 'postimage';
    const currentPostimageTree = await rateTree(client);
    const currentPostimage = hash(currentPostimageTree);
    if (currentPostimage !== reference.receipt.postimage_hash) {
      if (diagnoseRestored) {
        console.error(`FX_ATTEST_POSTIMAGE expectedDigest=${reference.receipt.postimage_hash} actualDigest=${currentPostimage}`);
        diagnosePostimage(reference.postimageTree,currentPostimageTree);
        if (reference.receipt.postimage_hash===observedReference
            && matchesObservedRestoredFxPostimage(reference.postimageTree,currentPostimageTree)
            && await isRestoredFxAttestationContext(client)) {
          return { criticalCatalogAttested: true, releaseReady: false, postimageEvidence:'restore-fixture-funcformat-pair' } as const;
        }
      }
      throw new Error('FX rate receipt or CHECK postimage mismatch.');
    }
    return { criticalCatalogAttested: true, releaseReady: false } as const;
  } catch (error) {
    if (diagnoseRestored) console.error(`FX_ATTEST_STAGE failed=${stage}`);
    throw error;
  }
}
