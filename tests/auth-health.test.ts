import assert from 'node:assert/strict';
import test from 'node:test';
import { canSubmitAuth, readAuthAvailability } from '../web/auth-health.ts';

const healthy = { status: 'ok', milestone: 'M1' };
const outage = { error: { code: 'database_unavailable' } };
const signal = new AbortController().signal;

test('confirmed HTTP 200 health permits form interaction when idle', async () => {
  const availability = await readAuthAvailability(signal, async (url, options) => {
    assert.equal(url, '/api/v1/health');
    assert.equal(options?.method ?? 'GET', 'GET');
    assert.equal(options?.signal, signal);
    return Response.json(healthy);
  });
  assert.equal(availability, 'available');
  assert.equal(canSubmitAuth(availability, false), true);
  assert.equal(canSubmitAuth(availability, true), false);
});

test('HTTP 503 database_unavailable blocks submissions', async () => {
  const availability = await readAuthAvailability(signal, async () => Response.json(outage, { status: 503 }));
  assert.equal(availability, 'unavailable');
  assert.equal(canSubmitAuth(availability, false), false);
});

test('network failure leaves availability unconfirmed and blocks submissions', async () => {
  const availability = await readAuthAvailability(signal, async () => { throw new TypeError('Fetch failed'); });
  assert.equal(availability, 'unconfirmed');
  assert.equal(canSubmitAuth(availability, false), false);
});

test('malformed, unexpected and ambiguous health responses fail closed', async () => {
  const cases = {
    'malformed JSON': new Response('{', { status: 200 }),
    'missing body': new Response(null, { status: 204 }),
    'null body': Response.json(null),
    'unexpected success status': Response.json(healthy, { status: 201 }),
    'wrong milestone': Response.json({ status: 'ok', milestone: 'M2' }),
    'missing milestone': Response.json({ status: 'ok' }),
    'unexpected status body': Response.json({ status: 'unexpected', milestone: 'M1' }),
    'uncategorized HTTP 503': Response.json({ error: { code: 'unknown' } }, { status: 503 }),
    'outage body on HTTP 200': Response.json(outage),
  };
  for (const [label, response] of Object.entries(cases)) {
    const availability = await readAuthAvailability(signal, async () => response);
    assert.equal(availability, 'unconfirmed', label);
    assert.equal(canSubmitAuth(availability, false), false, label);
  }
});

test('submission remains blocked during a synthetic retry until health is confirmed', async () => {
  const first = await readAuthAvailability(signal, async () => Response.json(outage, { status: 503 }));
  assert.equal(canSubmitAuth(first, false), false);

  let finishHealthCheck!: (response: Response) => void;
  const response = new Promise<Response>(resolve => { finishHealthCheck = resolve; });
  const pendingCheck = readAuthAvailability(signal, async () => response);
  assert.equal(canSubmitAuth('checking', false), false);
  finishHealthCheck(Response.json(healthy));
  assert.equal(canSubmitAuth(await pendingCheck, false), true);
});
