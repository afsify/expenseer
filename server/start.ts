import { fileURLToPath } from 'node:url';
import { createApp } from './app.ts';
import { loadRuntimeConfig } from './config.ts';
import { database } from './db.ts';

const config = loadRuntimeConfig();
const connection = config.managedDatabase ?? config.databaseUrl;
if (!connection) throw new Error('Missing Expenseer database configuration.');
const pool = database(connection);
pool.on('error', (error: Error & { code?: string }) => {
  console.error('Expenseer database connection closed', error.code ?? error.name);
});
if (config.hostedIngressToken !== undefined) {
  try {
    const transport = config.managedDatabase
      ? 'EXISTS (SELECT 1 FROM pg_stat_ssl WHERE pid = pg_backend_pid() AND ssl)'
      : "inet_server_addr() = inet '127.0.0.1' AND inet_server_port() = 55433";
    const identity = await pool.query(`SELECT 1 FROM pg_roles r
      WHERE r.rolname = current_user AND current_user = session_user
      AND current_user = 'expenseer_preview_runtime' AND current_database() = 'expenseer_preview'
      AND (${transport})
      AND NOT r.rolsuper AND NOT r.rolcreaterole AND NOT r.rolcreatedb
      AND NOT r.rolreplication AND NOT r.rolbypassrls
      AND NOT EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.member = r.oid)
      AND NOT has_database_privilege(current_user, current_database(), 'CREATE')
      AND NOT has_schema_privilege(current_user, 'public', 'CREATE')`);
    if (identity.rowCount !== 1) throw new Error('Unexpected preview database identity.');
  } catch {
    await pool.end().catch(() => undefined);
    throw new Error('Hosted preview could not verify its dedicated database and restricted role.');
  }
}
const app = createApp({
  pool, origin: config.origin, localTest: config.localTest,
  hostedIngressToken: config.hostedIngressToken,
  enableCsvImport: config.localTest && process.env.EXPENSEER_M2_CSV_IMPORT === '1',
  enableCategoryReports: config.localTest && process.env.EXPENSEER_M2_CATEGORY_REPORTS === '1',
  enableReconciliation: config.localTest && process.env.EXPENSEER_M2_RECONCILIATION === '1',
  enablePersonalCsv: config.localTest && process.env.EXPENSEER_M2_PERSONAL_CSV === '1',
  enableLabels: config.localTest && process.env.EXPENSEER_M2_LABELS === '1',
  enableBudgets: config.localTest && process.env.EXPENSEER_M3_BUDGETS === '1',
  enableGoals: config.localTest && process.env.EXPENSEER_M3_GOALS === '1',
  enablePlannedPayments: config.localTest && process.env.EXPENSEER_M3_PLANNED_PAYMENTS === '1',
  enableRecurringReminders: config.localTest && process.env.EXPENSEER_M3_RECURRING_REMINDERS === '1',
  enableTransactionTemplates: config.localTest && process.env.EXPENSEER_M3_TRANSACTION_TEMPLATES === '1',
  enableExpenseForecast: config.localTest && process.env.EXPENSEER_M3_EXPENSE_FORECAST === '1',
  enableSavedHistoryFilters: config.localTest && process.env.EXPENSEER_M3_SAVED_HISTORY_FILTERS === '1',
  enableCategoryRules: config.localTest && process.env.EXPENSEER_M3_CATEGORY_RULES === '1',
  enableReportingExclusions: config.localTest && process.env.EXPENSEER_M2_REPORTING_EXCLUSIONS === '1',
  enableBulkExpenseCategory: config.localTest && process.env.EXPENSEER_M3_BULK_EXPENSE_CATEGORY === '1',
  staticDirectory: fileURLToPath(new URL('../dist/', import.meta.url)),
});
const server = app.listen(config.port, config.host, () => console.log('Expenseer M1 listening at ' + config.origin));
server.on('error', async (error: Error & { code?: string }) => {
  console.error('Expenseer failed to bind:', error.code ?? error.name);
  await pool.end();
  process.exitCode = 1;
});
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => server.close(() => { void pool.end(); }));
}
