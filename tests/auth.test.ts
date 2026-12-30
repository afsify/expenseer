import assert from 'node:assert/strict';
import test from 'node:test';
import { loadConfig, localDatabaseUrl } from '../server/config.ts';
import { fixedWindow, hashPassword, matchesToken, mayIssueLocalToken, newToken, readSessionCookie, sha256, verifyPassword } from '../server/security.ts';

test('passwords use independent salts and verification rejects wrong or malformed records', async () => {
  const password = 'expenseer-fictional-₨';
  const [first, second] = await Promise.all([hashPassword(password), hashPassword(password)]);
  assert.match(first, /^scrypt-v1:[a-f0-9]{32}:[a-f0-9]{128}$/);
  assert.notEqual(first, second);
  assert.equal(await verifyPassword(password, first), true);
  assert.equal(await verifyPassword('wrong password', first), false);
  assert.equal(await verifyPassword(password), false);
});

test('session and CSRF tokens have strong independent values and reject duplicate cookies', () => {
  const token = newToken();
  const csrf = newToken();
  assert.notEqual(token, csrf);
  assert.notEqual(token, sha256(token));
  assert.equal(readSessionCookie('elsewhere=x; expenseer_session=' + token), token);
  assert.equal(readSessionCookie('expenseer_session=' + token + '; expenseer_session=' + csrf), undefined);
  assert.equal(readSessionCookie('expenseer_session=not-a-token'), undefined);
  assert.equal(matchesToken(csrf, csrf), true);
  assert.equal(matchesToken(token, csrf), false);
  assert.equal(matchesToken(undefined, csrf), false);
});

test('local delivery and database targeting fail closed', () => {
  const DATABASE_URL = 'postgresql://expenseer_dev@127.0.0.1:5432/expenseer_dev';
  assert.equal(loadConfig({ DATABASE_URL }).localTest, false);
  assert.equal(loadConfig({ DATABASE_URL, EXPENSEER_LOCAL_TEST: '1', NODE_ENV: 'production' }).localTest, false);
  assert.equal(loadConfig({ DATABASE_URL, EXPENSEER_LOCAL_TEST: '1', NODE_ENV: 'test' }).localTest, true);
  assert.equal(mayIssueLocalToken(true, 'fixture@example.test'), true);
  assert.equal(mayIssueLocalToken(true, 'fixture@example.com'), false);
  assert.equal(mayIssueLocalToken(false, 'fixture@example.test'), false);
  assert.throws(() => loadConfig({ DATABASE_URL, HOST: '0.0.0.0' }));
  assert.throws(() => localDatabaseUrl(DATABASE_URL, 'expenseer_test'));
  assert.throws(() => localDatabaseUrl('postgresql://expenseer_dev@postgres.example.test/expenseer_dev', 'expenseer_dev'));
  assert.throws(() => localDatabaseUrl(DATABASE_URL + '?host=external', 'expenseer_dev'));
});

test('rate limits expire and bound key allocation', () => {
  const allow = fixedWindow(2, 100, 2);
  assert.equal(allow('one', 1), true);
  assert.equal(allow('one', 2), true);
  assert.equal(allow('one', 3), false);
  assert.equal(allow('two', 3), true);
  assert.equal(allow('three', 4), false);
  assert.equal(allow('three', 102), true);
});