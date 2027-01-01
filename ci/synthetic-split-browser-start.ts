import { fileURLToPath } from 'node:url';
import { createApp } from '../server/app.ts';
import { loadConfig } from '../server/config.ts';
import { database } from '../server/db.ts';

// This entry point is never used by normal or hosted startup.
if (process.env.CI !== 'true' || process.env.GITHUB_ACTIONS !== 'true'
    || process.env.GITHUB_REF !== 'refs/heads/m3-expense-category-split-budget-qualification'
    || process.env.GITHUB_REF_TYPE !== 'branch' || process.platform !== 'linux' || process.getuid?.() === 0
    || (process.env.EXPENSEER_MODE !== undefined && process.env.EXPENSEER_MODE !== 'local')
    || process.env.NODE_ENV !== 'development' || process.env.EXPENSEER_LOCAL_TEST !== '1') {
  throw new Error('The disposable split browser fixture requires the isolated GitHub Actions branch.');
}
const config = loadConfig();
const url = new URL(config.databaseUrl);
if (!config.localTest || config.host !== '127.0.0.1' || config.port !== 4173
    || url.hostname !== '127.0.0.1' || url.port !== '55432' || url.username !== 'expenseer_dev'
    || url.pathname !== '/expenseer_dev' || !/^[A-F0-9]{48}$/.test(url.password)
    || process.env.EXPENSEER_PREVIEW_INGRESS_TOKEN !== undefined
    || process.env.EXPENSEER_PREVIEW_DATABASE_URL !== undefined) {
  throw new Error('The split browser fixture must use only its disposable loopback database.');
}
const pool = database(config.databaseUrl);
try {
  const identity = await pool.query(`SELECT 1 WHERE current_user = 'expenseer_dev'
    AND session_user = current_user AND current_database() = 'expenseer_dev'
    AND inet_server_addr() = inet '127.0.0.1' AND inet_server_port() = 55432`);
  if (identity.rowCount !== 1) throw new Error('Unexpected fixture database identity.');
} catch {
  await pool.end().catch(() => undefined);
  throw new Error('The split browser fixture could not verify its database identity.');
}
pool.on('error', () => { console.error('Disposable split browser fixture database closed.'); });
const app = createApp({
  pool, origin: config.origin, localTest: true, expenseSplitFixture: 'synthetic-only', enableCategoryReports: true,
  enableBudgets: true, enableReportingExclusions: true,
  staticDirectory: fileURLToPath(new URL('../dist/', import.meta.url)),
});
const server = app.listen(config.port, config.host, () => console.log('Disposable split browser fixture started.'));
server.on('error', async () => {
  console.error('Disposable split browser fixture failed to bind.');
  await pool.end();
  process.exitCode = 1;
});
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => server.close(() => { void pool.end(); }));
}
