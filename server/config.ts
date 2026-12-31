import { X509Certificate } from 'node:crypto';
import { isIP } from 'node:net';
import { tokenPattern } from './security.ts';

export function localDatabaseUrl(raw: string | undefined, database: 'expenseer_dev' | 'expenseer_test'): string {
  if (!raw) throw new Error('Set the dedicated local PostgreSQL URL for ' + database + '.');
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('Set a valid local PostgreSQL URL for ' + database + '.');
  }
  if (!['postgres:', 'postgresql:'].includes(url.protocol)
    || !['127.0.0.1', '[::1]'].includes(url.hostname)
    || url.pathname !== '/' + database || !url.username || url.search || url.hash) {
    throw new Error('Use a literal loopback PostgreSQL URL for the dedicated database ' + database + '.');
  }
  return raw;
}

export function loadConfig(env = process.env) {
  const host = env.HOST ?? '127.0.0.1';
  if (host !== '127.0.0.1') throw new Error('Expenseer M1 binds to 127.0.0.1.');
  const port = Number(env.PORT ?? '4173');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Set PORT to a valid TCP port.');
  return {
    host, port, origin: 'http://' + host + ':' + port,
    localTest: env.EXPENSEER_LOCAL_TEST === '1' && ['development', 'test', undefined].includes(env.NODE_ENV),
    databaseUrl: localDatabaseUrl(env.DATABASE_URL, 'expenseer_dev'),
  };
}
export function loadRuntimeConfig(env = process.env) {
  const mode = env.EXPENSEER_MODE ?? 'local';
  if (mode === 'local') return { ...loadConfig(env), hostedIngressToken: undefined, managedDatabase: undefined };
  if (mode !== 'hosted-preview' && mode !== 'hosted-preview-managed') {
    throw new Error('Choose a supported Expenseer runtime mode.');
  }
  if ((env.HOST !== undefined && env.HOST !== '127.0.0.1') || env.EXPENSEER_LOCAL_TEST === '1'
      || env.DATABASE_URL !== undefined || env.TEST_DATABASE_URL !== undefined) {
    throw new Error('Hosted preview requires loopback ingress, synthetic codes off, and dedicated database configuration.');
  }

  const port = Number(env.PORT ?? '4173');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Set PORT to a valid TCP port.');
  const origin = env.EXPENSEER_PREVIEW_ORIGIN;
  const url = parsePreviewUrl(origin, 'Set the canonical HTTPS preview origin.');
  if (url.origin !== origin || url.protocol !== 'https:' || url.username || url.password || url.port
      || isIP(url.hostname) || url.hostname.length > 253
      || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}$/.test(url.hostname)
      || url.hostname.endsWith('-')) {
    throw new Error('Set the canonical HTTPS preview origin.');
  }

  const hostedIngressToken = env.EXPENSEER_PREVIEW_INGRESS_TOKEN;
  if (!hostedIngressToken || hostedIngressToken.length !== 64 || !tokenPattern.test(hostedIngressToken)) {
    throw new Error('Set the dedicated preview ingress token.');
  }
  const preview = { host: '127.0.0.1', port, origin: url.origin, localTest: false, hostedIngressToken };
  if (mode === 'hosted-preview-managed') {
    return { ...preview, managedDatabase: loadManagedDatabase(env, 'expenseer_preview_runtime',
      'EXPENSEER_PREVIEW_PG_PASSWORD'), databaseUrl: undefined };
  }
  const databaseUrl = env.EXPENSEER_PREVIEW_DATABASE_URL;
  const db = parsePreviewUrl(databaseUrl, 'Set the dedicated loopback preview database URL.');
  if (!databaseUrl || !['postgres:', 'postgresql:'].includes(db.protocol) || db.hostname !== '127.0.0.1' || db.port !== '55433'
      || db.pathname !== '/expenseer_preview' || db.username !== 'expenseer_preview_runtime'
      || !db.password || db.href.includes('?') || db.href.includes('#')) {
    throw new Error('Set the dedicated loopback preview database URL.');
  }
  return { ...preview, databaseUrl, managedDatabase: undefined };
}

type PreviewRole = 'expenseer_preview_runtime' | 'expenseer_preview_owner';
export type ManagedPreviewDatabase<Role extends PreviewRole = 'expenseer_preview_runtime'> = Readonly<{
  host: string; port: number; database: 'expenseer_preview'; user: Role;
  ca: readonly string[]; password: () => string;
}>;

export function loadManagedPreviewOwner(env: NodeJS.ProcessEnv) {
  if (env.EXPENSEER_PROVISION_PREVIEW !== 'fictional-only' || env.EXPENSEER_MODE !== 'hosted-preview-managed'
      || env.DATABASE_URL !== undefined || env.TEST_DATABASE_URL !== undefined
      || env.EXPENSEER_PREVIEW_PG_PASSWORD !== undefined || env.EXPENSEER_LOCAL_TEST === '1') {
    throw new Error('Explicit fictional preview provisioning is required.');
  }
  return loadManagedDatabase(env, 'expenseer_preview_owner', 'EXPENSEER_PREVIEW_OWNER_PASSWORD');
}

function loadManagedDatabase<Role extends PreviewRole>(
  env: NodeJS.ProcessEnv, role: Role, passwordKey: string,
): ManagedPreviewDatabase<Role> {
  if (env.EXPENSEER_PREVIEW_DATABASE_URL !== undefined || env.NODE_TLS_REJECT_UNAUTHORIZED === '0'
      || env.PGREPLICATION || env.PGBINARY) {
    throw new Error('Managed preview requires explicit TLS configuration without connection URL or driver overrides.');
  }
  const host = env.EXPENSEER_PREVIEW_PG_HOST;
  if (!host || host.length > 253 || isIP(host) || host.endsWith('.localhost')
      || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}$/.test(host)
      || host.endsWith('-') || /\s/.test(host)) {
    throw new Error('Set the exact managed PostgreSQL DNS hostname.');
  }
  const rawPort = env.EXPENSEER_PREVIEW_PG_PORT;
  const port = Number(rawPort);
  if (!rawPort || !Number.isInteger(port) || port < 1 || port > 65535 || String(port) !== rawPort) {
    throw new Error('Set the explicit managed PostgreSQL port.');
  }
  const database = env.EXPENSEER_PREVIEW_PG_DATABASE;
  const user = env.EXPENSEER_PREVIEW_PG_USER;
  if (database !== 'expenseer_preview' || user !== role) {
    throw new Error('Set the dedicated preview database and restricted runtime role.');
  }
  const password = () => {
    const secret = env[passwordKey];
    // eslint-disable-next-line no-control-regex -- Reject control characters in the managed database password.
    if (!secret || secret.length > 4096 || /[\u0000-\u001f\u007f]/.test(secret)) {
      throw new Error('Supply the managed PostgreSQL password separately.');
    }
    return secret;
  };
  password();
  return Object.freeze({ host, port, database, user: role, ca: managedCa(env.EXPENSEER_PREVIEW_PG_CA_PEM), password });
}

function managedCa(raw: string | undefined): readonly string[] {
  const error = () => new Error('Supply a trusted managed PostgreSQL CA certificate bundle in PEM format.');
  if (!raw || raw.length > 65_536) throw error();
  const certificates = raw.match(/-----BEGIN CERTIFICATE-----[\sA-Za-z0-9+/=]+-----END CERTIFICATE-----/g);
  if (!certificates?.length || raw.replace(/\s/g, '') !== certificates.join('').replace(/\s/g, '')) throw error();
  try {
    if (certificates.some(pem => !new X509Certificate(pem).ca)) throw error();
  } catch {
    throw error();
  }
  return Object.freeze(certificates);
}

function parsePreviewUrl(raw: string | undefined, message: string): URL {
  // eslint-disable-next-line no-control-regex -- Reject controls and spaces before URL parsing can normalize them.
  if (!raw || /[\u0000-\u0020\u007f]/.test(raw)) throw new Error(message);
  try {
    return new URL(raw);
  } catch {
    throw new Error(message);
  }
}
