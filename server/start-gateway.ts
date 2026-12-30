import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { get } from 'node:http';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { loadRuntimeConfig } from './config.ts';
import { createReviewGateway } from './gateway.ts';

function port(value: string | undefined) {
  if (!value || !/^[1-9][0-9]{0,4}$/.test(value) || Number(value) > 65535) throw new Error('Set a valid gateway port.');
  return Number(value);
}

if (process.env.EXPENSEER_MODE !== 'hosted-preview-managed' || process.env.EXPENSEER_PREVIEW_INGRESS_TOKEN !== undefined) {
  throw new Error('The gateway requires managed preview mode and owns the ingress token.');
}
const publicPort = port(process.env.PORT);
const backendPort = port(process.env.EXPENSEER_GATEWAY_APP_PORT);
if (publicPort === backendPort) throw new Error('Gateway and loopback app ports must differ.');
const reviewKey = process.env.EXPENSEER_GATEWAY_REVIEW_KEY ?? '';
const ingressToken = randomBytes(32).toString('hex');
const childEnv: NodeJS.ProcessEnv = { ...process.env, PORT: String(backendPort), EXPENSEER_PREVIEW_INGRESS_TOKEN: ingressToken };
delete childEnv.EXPENSEER_GATEWAY_REVIEW_KEY;
const config = loadRuntimeConfig(childEnv);
const gateway = createReviewGateway({ origin: config.origin, backendPort, ingressToken, reviewKey });
const child = spawn(process.execPath, ['--experimental-strip-types', fileURLToPath(new URL('./start.ts', import.meta.url))],
  { env: childEnv, stdio: ['ignore', 'pipe', 'ignore'] });
let childBound = false;
createInterface({ input: child.stdout }).on('line', line => {
  if (line === 'Expenseer M1 listening at ' + config.origin) childBound = true;
});

let stopping = false;
function shutdown(failed: boolean) {
  if (stopping) return;
  stopping = true;
  if (failed) {
    process.exitCode = 1;
    console.error('Expenseer preview gateway could not continue.');
  }
  gateway.close();
  gateway.closeIdleConnections();
  child.kill('SIGTERM');
  const timer = setTimeout(() => {
    gateway.closeAllConnections();
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }, 5000);
  timer.unref();
}
child.once('error', () => shutdown(true));
child.once('exit', () => shutdown(true));
gateway.once('error', () => shutdown(true));
for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, () => shutdown(false));

function healthy() {
  return new Promise<boolean>(resolve => {
    const probe = get({ hostname: '127.0.0.1', port: backendPort, path: '/api/v1/health', agent: false,
      headers: { Host: new URL(config.origin).host, 'X-Forwarded-Proto': 'https', 'X-Expenseer-Ingress': ingressToken },
    }, response => {
      response.resume();
      response.once('end', () => resolve(response.statusCode === 200));
      response.once('error', () => resolve(false));
    });
    probe.setTimeout(1000, () => probe.destroy());
    probe.once('error', () => resolve(false));
  });
}

for (let attempt = 0; attempt < 30 && !stopping; attempt++) {
  const ready = childBound && await healthy();
  if (stopping) break;
  if (ready) {
    gateway.listen(publicPort, '0.0.0.0');
    break;
  }
  if (attempt === 29) shutdown(true);
  else await delay(250);
}
