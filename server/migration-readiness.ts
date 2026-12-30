import { readdir } from 'node:fs/promises';

export const migrationRoot = new URL('../migrations/', import.meta.url);

export async function migrationNames(): Promise<string[]> {
  return (await readdir(migrationRoot)).filter(name => /^\d{3}_[a-z_]+\.sql$/.test(name)).sort();
}

type QueryMigrationNames = (sql: string) => Promise<{ rows: { name: string }[] }>;

export async function migrationHealth(query: QueryMigrationNames) {
  try {
    const required = await migrationNames();
    const { rows } = await query('SELECT name FROM expenseer_migrations');
    const applied = new Set(rows.map(row => row.name));
    if (required.length > 0 && required.every(name => applied.has(name))) {
      return { status: 200, body: { status: 'ok', milestone: 'M1' } };
    }
  } catch {
    // Keep file-system and database errors out of the public response.
  }
  return { status: 503, body: { error: {
    code: 'database_unavailable', message: 'The local database is unavailable. Check the server configuration and migrations.',
  } } };
}
