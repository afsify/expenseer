import pg from 'pg';
import type { Pool, PoolClient } from 'pg';
import { checkServerIdentity } from 'node:tls';
import type { ManagedPreviewDatabase } from './config.ts';

export function database(connection: string | ManagedPreviewDatabase | ManagedPreviewDatabase<'expenseer_preview_owner'>): Pool {
  const credentials = typeof connection === 'string' ? { connectionString: connection } : {
    host: connection.host, port: connection.port, database: connection.database,
    user: connection.user, password: connection.password,
    options: connection.user === 'expenseer_preview_owner' ? '-c search_path=public' : '-c search_path=pg_catalog,public',
    sslnegotiation: 'postgres' as const,
    ssl: {
      ca: [...connection.ca], rejectUnauthorized: true, minVersion: 'TLSv1.2' as const,
      servername: connection.host,
      checkServerIdentity: (_servername: string, certificate: Parameters<typeof checkServerIdentity>[1]) =>
        checkServerIdentity(connection.host, certificate),
    },
  };
  return new pg.Pool({
    ...credentials, max: 10, connectionTimeoutMillis: 3000,
    statement_timeout: 15000, idle_in_transaction_session_timeout: 15000,
    application_name: 'expenseer-m1',
  });
}

export async function inTransaction<T>(
  pool: Pool, execute: (client: PoolClient) => Promise<T>, readSnapshot = false,
): Promise<T> {
  const client = await pool.connect();
  let discard: Error | undefined;
  try {
    await client.query(readSnapshot ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY' : 'BEGIN');
    const result = await execute(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackError) {
      discard = rollbackError as Error;
    }
    throw error;
  } finally {
    client.release(discard);
  }
}
