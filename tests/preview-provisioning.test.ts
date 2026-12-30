import assert from 'node:assert/strict';
import test from 'node:test';
import { loadManagedPreviewOwner } from '../server/config.ts';
import { fictionalReviewers } from '../server/provision-managed-preview.ts';

const owner = {
  EXPENSEER_MODE: 'hosted-preview-managed', EXPENSEER_PROVISION_PREVIEW: 'fictional-only',
  EXPENSEER_PREVIEW_PG_HOST: 'pg-preview.example.test', EXPENSEER_PREVIEW_PG_PORT: '55434',
  EXPENSEER_PREVIEW_PG_DATABASE: 'expenseer_preview', EXPENSEER_PREVIEW_PG_USER: 'expenseer_preview_owner',
  EXPENSEER_PREVIEW_OWNER_PASSWORD: 'fictional-not-a-credential',
};

test('owner configuration refuses missing opt-in, URL fallbacks, runtime credentials and insecure transport', () => {
  for (const [overrides, message] of [
    [{ EXPENSEER_PROVISION_PREVIEW: undefined }, /Explicit fictional preview/],
    [{ DATABASE_URL: 'fictional-url' }, /Explicit fictional preview/],
    [{ TEST_DATABASE_URL: 'fictional-url' }, /Explicit fictional preview/],
    [{ EXPENSEER_PREVIEW_PG_PASSWORD: 'fictional-runtime' }, /Explicit fictional preview/],
    [{ EXPENSEER_PREVIEW_DATABASE_URL: 'fictional-url' }, /without connection URL/],
    [{ NODE_TLS_REJECT_UNAUTHORIZED: '0' }, /explicit TLS configuration/],
    [{ EXPENSEER_PREVIEW_PG_HOST: '127.0.0.1' }, /exact managed PostgreSQL DNS hostname/],
    [{ EXPENSEER_PREVIEW_PG_USER: 'expenseer_preview_runtime' }, /dedicated preview database and restricted runtime role/],
    [{ EXPENSEER_PREVIEW_PG_CA_PEM: 'fictional-invalid-ca' }, /trusted managed PostgreSQL CA/],
  ] as const) {
    assert.throws(() => loadManagedPreviewOwner({ ...owner, ...overrides }),
      (error: unknown) => error instanceof Error && message.test(error.message) && !error.message.includes('fictional-'));
  }
});

test('reviewer identities are fixed and independently supplied secrets are required', () => {
  assert.throws(() => fictionalReviewers({}));
  const first = 'a'.repeat(64);
  const second = 'b'.repeat(64);
  const choices = { EXPENSEER_PREVIEW_REVIEWER_ONE_PASSWORD: first, EXPENSEER_PREVIEW_REVIEWER_TWO_PASSWORD: second };
  assert.deepEqual(fictionalReviewers(choices).map(({ email }) => email),
    ['expenseer-reviewer-1@example.test', 'expenseer-reviewer-2@example.test']);
  assert.throws(() => fictionalReviewers({ ...choices, EXPENSEER_PREVIEW_REVIEWER_TWO_PASSWORD: first }));
  assert.throws(() => fictionalReviewers({ ...choices, EXPENSEER_PREVIEW_OWNER_PASSWORD: second }));
});
