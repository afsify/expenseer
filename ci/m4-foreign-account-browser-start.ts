import { fileURLToPath } from 'node:url';
import { readFile } from 'node:fs/promises';
import { createApp } from '../server/app.ts';
import { localDatabaseUrl } from '../server/config.ts';
import { database, inTransaction } from '../server/db.ts';
import { requireFixtureDatabase, requireFixtureProcess } from '../server/m4/foreign-account-drafts.ts';
import { migrate } from '../server/migrate.ts';

// Only the dedicated push-triggered CI branch can start this disposable server.
requireFixtureProcess();
const mode = process.argv[2];
const paired = process.env.GITHUB_REF === 'refs/heads/m4-foreign-transfer-ui-qualification';
if ((!paired && process.env.GITHUB_REF !== 'refs/heads/m4-foreign-account-ui-qualification')
    || (paired && (process.env.EXPENSEER_CI_M4_FOREIGN_TRANSFERS !== '1' || process.env.EXPENSEER_CI_M4_FOREIGN_TRANSFER_UI !== '1'))
    || process.env.EXPENSEER_CI_M4_FOREIGN_DRAFT_UI !== '1'
    || process.env.EXPENSEER_LOCAL_TEST !== '1' || process.env.NODE_ENV !== 'development'
    || (process.env.EXPENSEER_MODE !== undefined && process.env.EXPENSEER_MODE !== 'local')
    || process.env.DATABASE_URL !== undefined || process.env.EXPENSEER_PREVIEW_INGRESS_TOKEN !== undefined
    || process.env.EXPENSEER_PREVIEW_DATABASE_URL !== undefined || process.env.EXPENSEER_PREVIEW_PG_PASSWORD !== undefined
    || process.argv.length !== 3 || (mode !== 'fixture' && mode !== 'ordinary')) {
  throw new Error('The M4 browser rehearsal requires its isolated CI branch and disposable local mode.');
}
const url = localDatabaseUrl(process.env.TEST_DATABASE_URL, 'expenseer_test');
const target = new URL(url);
if (target.hostname !== '127.0.0.1' || target.port !== '55432' || target.username !== 'expenseer_test'
    || !/^[A-F0-9]{48}$/.test(target.password)) throw new Error('Unexpected disposable database identity.');
const pool = database(url);
try {
  await inTransaction(pool, requireFixtureDatabase, true);
  await migrate(pool);
  if (mode === 'fixture') {
    const ddl = await readFile(new URL('../server/m4/foreign-account-draft-fixture.sql', import.meta.url), 'utf8');
    await inTransaction(pool, async client => {
      await requireFixtureDatabase(client);
      await client.query(ddl);
      await client.query("INSERT INTO expenseer_m4_fixture.currency_units (code, minor_digits) VALUES ('QAA',0), ('QAB',2), ('QAC',3)");
      if (paired) await client.query(await readFile(new URL('../server/m4/foreign-transfer-draft-fixture.sql', import.meta.url), 'utf8'));
    });
  }
} catch {
  await pool.end().catch(() => undefined);
  throw new Error('Disposable M4 browser fixture initialization failed.');
}
pool.on('error', () => { console.error('Disposable M4 browser database closed.'); });
const app = createApp({
  pool, origin: 'http://127.0.0.1:4173', localTest: true, enablePersonalCsv: true,
  ...(mode === 'fixture' ? { foreignAccountDraftFixture: 'synthetic-only' as const } : {}),
  ...(mode === 'fixture' && paired ? { foreignTransferDraftFixture: 'synthetic-only' as const } : {}),
  staticDirectory: fileURLToPath(new URL('../dist/', import.meta.url)),
});
const server = app.listen(4173, '127.0.0.1', () => console.log('Disposable M4 browser fixture started.'));
server.on('error', async () => {
  console.error('Disposable M4 browser fixture failed to bind.');
  await pool.end();
  process.exitCode = 1;
});
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => server.close(() => { void pool.end(); }));
}
