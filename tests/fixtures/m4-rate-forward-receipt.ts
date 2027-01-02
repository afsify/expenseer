import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { Pool, PoolClient } from 'pg';
import { inTransaction } from '../../server/db.ts';
import { migrationNames, migrationRoot } from '../../server/migration-readiness.ts';

const script = '014_rate_check_flatten.forward.sql';
const scriptHash = 'd9c3648a3129e7217f4398a8234a6efe091ceeeeacfb53c31d2349e94830e7f6';
const legacyHash = '219c03b85f3929cff8c52e46b4c3c67b8198559a33e6d660ac204d0c13662200';
const checkName = 'foreign_currency_transfer_records_rate_target_per_source_check';
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');

async function referenceChecks(client: PoolClient) {
  // LIKE preserves the rate column's ordinal without importing the source CHECK.
  await client.query(`CREATE TEMP TABLE rate_forward_reference
    (LIKE public.foreign_currency_transfer_records) ON COMMIT DROP;
    ALTER TABLE pg_temp.rate_forward_reference
      ADD CONSTRAINT rate_legacy CHECK (char_length(rate_target_per_source) BETWEEN 1 AND 22
        AND rate_target_per_source ~ '^(0|[1-9][0-9]{0,8})([.][0-9]{1,12})?$'
        AND rate_target_per_source !~ '[^0-9.]' AND rate_target_per_source::numeric > 0),
      ADD CONSTRAINT rate_forward CHECK (char_length(rate_target_per_source) >= 1
        AND char_length(rate_target_per_source) <= 22
        AND rate_target_per_source ~ '^(0|[1-9][0-9]{0,8})([.][0-9]{1,12})?$'
        AND rate_target_per_source !~ '[^0-9.]' AND rate_target_per_source::numeric > 0)`);
  const { rows } = await client.query<{ name: string; tree: string }>(`
    SELECT conname AS name, conbin::text AS tree FROM pg_constraint
    WHERE conrelid='pg_temp.rate_forward_reference'::regclass AND conname IN ('rate_legacy','rate_forward')`);
  const pre = rows.find(row => row.name === 'rate_legacy')?.tree;
  const post = rows.find(row => row.name === 'rate_forward')?.tree;
  if (rows.length !== 2 || !pre || !post || pre === post) throw new Error('Rate reference shape unavailable.');
  return { pre, post };
}

async function targetTree(client: PoolClient) {
  const { rows } = await client.query<{ tree: string }>(`
    SELECT c.conbin::text AS tree FROM pg_constraint c
    JOIN pg_class t ON t.oid=c.conrelid
    JOIN pg_attribute a ON a.attrelid=t.oid AND a.attname='rate_target_per_source'
    WHERE t.oid='public.foreign_currency_transfer_records'::regclass AND t.relkind='r'
      AND t.relowner=current_user::regrole AND c.conname=$1 AND c.contype='c'
      AND c.convalidated AND c.conislocal AND NOT c.connoinherit AND c.coninhcount=0
      AND a.attnotnull AND NOT a.attisdropped AND a.atttypid='pg_catalog.text'::regtype
      AND a.atttypmod=-1 AND c.conkey=ARRAY[a.attnum]`, [checkName]);
  if (rows.length !== 1 || !rows[0].tree) throw new Error('Expected exact rate CHECK catalog identity.');
  return rows[0].tree;
}

/** Disposable backup fixture only. The ordinary migrator never imports this. */
export async function applyRateForwardWithReceipt(pool: Pool, approval: 'disposable-rate-forward') {
  if (approval !== 'disposable-rate-forward' || process.env.CI !== 'true' || process.env.GITHUB_ACTIONS !== 'true'
      || process.env.GITHUB_REF !== 'refs/heads/m4-currency-backup-restore-qualification'
      || process.env.EXPENSEER_CI_M4_BACKUP_RESTORE !== '1' || process.env.DATABASE_URL !== undefined) {
    throw new Error('Disposable rate release required.');
  }
  const root = new URL('../../server/m4/release/', import.meta.url);
  const [sql, legacy] = await Promise.all([
    readFile(new URL(script, root)), readFile(new URL('014_foreign_currency_transfers.up.sql', root)),
  ]);
  if (hash(sql) !== scriptHash || hash(legacy) !== legacyHash) throw new Error('Rate release checksum mismatch.');
  const names = await migrationNames();
  if (names.length !== 12 || names.some((name,i) => !name.startsWith(String(i+1).padStart(3,'0')+'_'))) {
    throw new Error('Expected 001–012 migration inventory.');
  }
  const expected = await Promise.all(names.map(async name => ({ name,
    checksum: hash((await readFile(new URL(name, migrationRoot), 'utf8')).replaceAll('\r\n','\n')),
  })));
  return inTransaction(pool, async client => {
    await client.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
    const { rows: [identity] } = await client.query<{ safe: boolean }>(`SELECT
      current_database()='expenseer_test' AND current_user='expenseer_test' AND session_user=current_user
      AND host(inet_server_addr())='127.0.0.1' AND inet_server_port()=55432
      AND current_setting('server_version_num')='170012'
      AND NOT has_database_privilege(current_user,'expenseer_dev','CONNECT')
      AND NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname=current_user
        AND (rolsuper OR rolcreatedb OR rolcreaterole OR rolbypassrls)) AS safe`);
    if (identity?.safe !== true) throw new Error('Disposable database identity mismatch.');
    await client.query("SELECT pg_advisory_xact_lock(hashtext('expenseer:migrations:v1'))");
    await client.query('SET LOCAL search_path TO pg_catalog,public');
    const { rows: applied } = await client.query<{ name: string; checksum: string }>(
      'SELECT name,checksum FROM public.expenseer_migrations ORDER BY name');
    if (applied.length !== expected.length || applied.some((row,i) =>
      row.name !== expected[i].name || row.checksum !== expected[i].checksum)) throw new Error('Migration history mismatch.');
    await client.query('LOCK TABLE ONLY public.foreign_currency_transfer_records IN ACCESS EXCLUSIVE MODE');
    await client.query('LOCK TABLE ONLY fx_rate_rehearsal.receipts IN EXCLUSIVE MODE');
    const { pre,post } = await referenceChecks(client);
    const current = await targetTree(client);
    const receipt = { script_hash: scriptHash, predecessor_hash: legacyHash, preimage_hash: hash(pre), postimage_hash: hash(post) };
    const { rows } = await client.query<typeof receipt>(`
      SELECT script_hash,predecessor_hash,preimage_hash,postimage_hash FROM fx_rate_rehearsal.receipts WHERE release_id=$1`, [script]);
    if (rows.length) {
      if (rows.length !== 1 || current !== post || rows[0].script_hash !== receipt.script_hash
          || rows[0].predecessor_hash !== receipt.predecessor_hash || rows[0].preimage_hash !== receipt.preimage_hash
          || rows[0].postimage_hash !== receipt.postimage_hash) throw new Error('Rate receipt and catalog disagree.');
      return 'already-applied' as const;
    }
    if (current !== pre) throw new Error('Exact legacy rate CHECK required before applying.');
    await client.query(sql.toString('utf8'));
    if (await targetTree(client) !== post) throw new Error('Exact forward rate CHECK was not installed.');
    const inserted = await client.query(`INSERT INTO fx_rate_rehearsal.receipts
      (release_id,script_hash,predecessor_hash,preimage_hash,postimage_hash) VALUES ($1,$2,$3,$4,$5)`,
    [script,receipt.script_hash,receipt.predecessor_hash,receipt.preimage_hash,receipt.postimage_hash]);
    if (inserted.rowCount !== 1) throw new Error('Rate receipt was not written.');
    return 'applied' as const;
  });
}
