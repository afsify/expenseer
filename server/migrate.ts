import { readFile } from 'node:fs/promises';
import type { Pool } from 'pg';
import { database, inTransaction } from './db.ts';
import { localDatabaseUrl } from './config.ts';
import { migrationNames, migrationRoot } from './migration-readiness.ts';
import { sha256 } from './security.ts';

export async function migrate(pool: Pool): Promise<string[]> {
  const files = await migrationNames();
  return inTransaction(pool, async client => {
    await client.query("SELECT pg_advisory_xact_lock(hashtext('expenseer:migrations:v1'))");
    await client.query(`CREATE TABLE IF NOT EXISTS expenseer_migrations (
      name text PRIMARY KEY, checksum char(64) NOT NULL, applied_at timestamptz NOT NULL DEFAULT now()
    )`);
    const applied = await client.query<{ name: string; checksum: string }>('SELECT name, checksum FROM expenseer_migrations');
    const checksums = new Map(applied.rows.map(row => [row.name, row.checksum]));
    for (const name of checksums.keys()) {
      if (!files.includes(name)) throw new Error('Applied migration is missing: ' + name);
    }
    const added: string[] = [];
    let sawUnapplied = false;
    for (const name of files) {
      const sql = (await readFile(new URL(name, migrationRoot), 'utf8')).replaceAll('\r\n', '\n');
      if (checksums.has(name)) {
        if (sawUnapplied || checksums.get(name) !== sha256(sql)) throw new Error('Migration order or checksum changed: ' + name);
        continue;
      }
      sawUnapplied = true;
      await client.query(sql);
      await client.query('INSERT INTO expenseer_migrations (name, checksum) VALUES ($1, $2)', [name, sha256(sql)]);
      added.push(name);
    }
    return added;
  });
}

if (import.meta.main) {
  const pool = database(localDatabaseUrl(process.env.DATABASE_URL, 'expenseer_dev'));
  try {
    const added = await migrate(pool);
    console.log(added.length ? added.join('\n') : 'Expenseer migrations are up to date.');
  } finally {
    await pool.end();
  }
}
