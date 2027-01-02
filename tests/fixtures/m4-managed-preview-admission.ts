import assert from 'node:assert/strict';
import type { Pool } from 'pg';
import { inTransaction } from '../../server/db.ts';
import { inspectManagedPreviewCatalog } from '../../server/provision-managed-preview.ts';

type Stage = 'baseline' | 'without-receipt' | 'with-receipt' | 'restored-receipt';

/** Probes only the existing catalog/pre-grant ACL boundary. */
export async function verifyManagedPreviewAdmission(pool: Pool, stage: Stage) {
  assert.equal(process.env.CI, 'true');
  assert.equal(process.env.GITHUB_ACTIONS, 'true');
  assert.equal(process.env.GITHUB_REF, 'refs/heads/m4-currency-backup-restore-qualification');
  assert.equal(process.env.EXPENSEER_CI_M4_BACKUP_RESTORE, '1');
  assert.equal(process.env.DATABASE_URL, undefined);
  const database = stage === 'restored-receipt' ? 'expenseer_restore_test' : 'expenseer_test';
  async function assertSyntheticIdentity() {
    const { rows } = await pool.query(`SELECT current_database() AS database, current_user AS role,
      session_user AS session_role, host(inet_server_addr()) AS host, inet_server_port() AS port,
      has_database_privilege(current_user,'expenseer_dev','CONNECT') AS dev_connect,
      EXISTS (SELECT 1 FROM pg_roles WHERE rolname='expenseer_preview_runtime' AND NOT rolcanlogin
        AND NOT rolsuper AND NOT rolcreatedb AND NOT rolcreaterole AND NOT rolbypassrls) AS no_login_acl_probe`);
    assert.deepEqual(rows, [{ database, role: 'expenseer_test', session_role: 'expenseer_test', host: '127.0.0.1',
      port: 55432, dev_connect: false, no_login_acl_probe: true }]);
  }
  await assertSyntheticIdentity();
  const inspect = () => inTransaction(pool, inspectManagedPreviewCatalog, true);
  if (stage === 'baseline') {
    assert.equal(await inspect(), 12);
    // An exact release-file digest in the ordinary ledger cannot authorize FX.
    // The rejection must roll back the disposable insertion before backup.
    await assert.rejects(inTransaction(pool, async client => {
      await client.query('INSERT INTO public.expenseer_migrations (name,checksum) VALUES ($1,$2)',
        ['014_foreign_currency_transfers.up.sql', '219c03b85f3929cff8c52e46b4c3c67b8198559a33e6d660ac204d0c13662200']);
      await inspectManagedPreviewCatalog(client);
      assert.fail('Unexpected admission with an extra release receipt.');
    }), { message: 'Unexpected preview migration metadata.' });
    assert.equal(await inspect(), 12);
    return;
  }
  if (stage === 'without-receipt') {
    const { rows } = await pool.query(`SELECT to_regclass('public.foreign_currency_accounts') IS NOT NULL AS accounts,
      to_regclass('public.foreign_currency_transfer_records') IS NOT NULL AS transfers,
      to_regclass('fx_rate_rehearsal.receipts') IS NULL AS no_receipt`);
    assert.deepEqual(rows, [{ accounts: true, transfers: true, no_receipt: true }]);
  } else {
    // The surrounding rehearsal already validates the postimage and receipt replay.
    const { rows } = await pool.query(`SELECT count(*)::int AS count FROM fx_rate_rehearsal.receipts
      WHERE release_id='014_rate_check_flatten.forward.sql'
        AND script_hash='d9c3648a3129e7217f4398a8234a6efe091ceeeeacfb53c31d2349e94830e7f6'
        AND predecessor_hash='219c03b85f3929cff8c52e46b4c3c67b8198559a33e6d660ac204d0c13662200'`);
    assert.deepEqual(rows, [{ count: 1 }]);
  }
  await assert.rejects(inspect(), { message: 'Unexpected objects in the preview schema.' });
}
