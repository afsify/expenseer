import assert from 'node:assert/strict';
import { lookup } from 'node:dns/promises';
import test from 'node:test';
import { loadRuntimeConfig } from '../server/config.ts';
import { database, inTransaction } from '../server/db.ts';

const goodName = 'pg-preview.example.test';
const wrongName = 'wrong-preview.example.test';

function managed(env: NodeJS.ProcessEnv) {
  const result = loadRuntimeConfig(env).managedDatabase;
  if (!result) throw new Error('Missing synthetic managed database configuration.');
  return result;
}

function fixture() {
  if (process.env.CI !== 'true' || process.env.GITHUB_ACTIONS !== 'true'
      || process.env.EXPENSEER_MODE !== 'hosted-preview-managed'
      || process.env.EXPENSEER_PREVIEW_PG_HOST !== goodName
      || !process.env.EXPENSEER_CI_OTHER_CA_PEM || !process.env.EXPENSEER_CI_PLAINTEXT_PORT) {
    throw new Error('This suite requires the dedicated GitHub Actions synthetic TLS fixture.');
  }
  return process.env;
}

async function loopbackOnly(host: string) {
  const addresses = await lookup(host, { all: true });
  if (!addresses.length || addresses.some(entry => entry.address !== '127.0.0.1')) {
    throw new Error('CI fixture hostname must resolve only to IPv4 loopback.');
  }
}

test('rejects missing or conflicting managed configuration without logging inputs', () => {
  const env = fixture();
  for (const overrides of [
    { EXPENSEER_PREVIEW_PG_HOST: '127.0.0.1' },
    { EXPENSEER_PREVIEW_PG_PORT: undefined },
    { EXPENSEER_PREVIEW_PG_CA_PEM: undefined },
    { EXPENSEER_PREVIEW_PG_PASSWORD: undefined },
    { EXPENSEER_PREVIEW_DATABASE_URL: 'synthetic-sentinel' },
    { DATABASE_URL: 'synthetic-sentinel' },
    { NODE_TLS_REJECT_UNAUTHORIZED: '0' },
  ]) {
    assert.throws(() => managed({ ...env, ...overrides }),
      (error: unknown) => error instanceof Error && !error.message.includes('synthetic-sentinel'));
  }
});

test('verifies TLS with the configured CA and DNS name and uses ordinary transactions', async () => {
  const config = managed(fixture());
  await loopbackOnly(config.host);
  const pool = database(config);
  try {
    const result = await inTransaction(pool, client => client.query<{ tls: boolean; restricted: boolean }>(`
      SELECT EXISTS (SELECT 1 FROM pg_stat_ssl WHERE pid = pg_backend_pid() AND ssl) AS tls,
        current_user = 'expenseer_preview_runtime' AND current_database() = 'expenseer_preview'
        AND NOT has_schema_privilege(current_user, 'public', 'CREATE') AS restricted`));
    assert.deepEqual(result.rows, [{ tls: true, restricted: true }]);
  } finally {
    await pool.end();
  }
});

test('rejects wrong DNS, an unrelated CA, and a plaintext-only server', async () => {
  const env = fixture();
  for (const [overrides, expected] of [
    [{ EXPENSEER_PREVIEW_PG_HOST: wrongName }, 'ERR_TLS_CERT_ALTNAME_INVALID'],
    [{ EXPENSEER_PREVIEW_PG_CA_PEM: env.EXPENSEER_CI_OTHER_CA_PEM }, 'untrusted'],
    [{ EXPENSEER_PREVIEW_PG_PORT: env.EXPENSEER_CI_PLAINTEXT_PORT }, 'plaintext'],
  ] as const) {
    const config = managed({ ...env, ...overrides });
    await loopbackOnly(config.host);
    const pool = database(config);
    try {
      await assert.rejects(async () => { await pool.query('SELECT 1'); }, (error: unknown) => {
        if (!(error instanceof Error)) return false;
        const { code } = error as Error & { code?: string };
        if (expected === 'untrusted') return ['UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'SELF_SIGNED_CERT_IN_CHAIN',
          'UNABLE_TO_GET_ISSUER_CERT_LOCALLY'].includes(code ?? '');
        if (expected === 'plaintext') return error.message === 'The server does not support SSL connections';
        return code === expected;
      });
    } finally {
      await pool.end();
    }
  }
});
