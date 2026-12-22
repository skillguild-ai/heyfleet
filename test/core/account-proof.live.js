// Live test of the Google account proof (issue 7). Run only by `npm run test:live`.
// It runs the real gcloud as the owner's login, impersonating the robot account.
// Tokens stay in memory: they are never printed, logged, written to a file or
// put into an assertion message. Every assertion that touches a token uses
// assert.ok with fixed text, so a failure cannot echo it.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createTokenHelper } from '../../core/gcloud-tokens.js';
import { OUTCOMES, audienceFor, checkAccountProof, googleCerts } from '../../core/account-proof.js';
import { requireLiveEnv } from './helpers/live-env.js';

const { project: PROJECT, robot: ROBOT } = requireLiveEnv();
const TIMEOUT = 120_000;

const helper = createTokenHelper();
const certs = googleCerts();
const signedBytes = randomBytes(64);
let account; // the owner's gcloud account, an email (not a secret, not a token)
let idToken; // fetched once, shared by the ID-token tests

before(async () => {
  const { stdout } = await promisify(execFile)('gcloud', ['config', 'get-value', 'account'], {
    timeout: 30_000,
  });
  account = stdout.trim();
  assert.ok(account.includes('@'), 'gcloud has an active account');
  idToken = await helper.idToken({ account, impersonate: ROBOT, audience: audienceFor(signedBytes) });
}, { timeout: TIMEOUT });

test('a robot ID token for these bytes is verified by Google', { timeout: TIMEOUT }, async () => {
  assert.ok(typeof idToken === 'string' && idToken.length > 0, 'got an ID token');
  const result = await checkAccountProof({ token: idToken, signedBytes, label: ROBOT, certs });
  assert.equal(result.outcome, OUTCOMES.VERIFIED);
  assert.equal(result.reason, 'ok');
});

test('the same token on other bytes does not match', { timeout: TIMEOUT }, async () => {
  const other = randomBytes(64);
  const result = await checkAccountProof({ token: idToken, signedBytes: other, label: ROBOT, certs });
  assert.equal(result.outcome, OUTCOMES.MISMATCH);
  assert.equal(result.reason, 'aud');
});

test('the same token with another account label does not match', { timeout: TIMEOUT }, async () => {
  const result = await checkAccountProof({
    token: idToken,
    signedBytes,
    label: `someone-else@${PROJECT}.iam.gserviceaccount.com`,
    certs,
  });
  assert.equal(result.outcome, OUTCOMES.MISMATCH);
  assert.equal(result.reason, 'email');
});

test('a robot access token is cached and accepted by Pub/Sub', { timeout: TIMEOUT }, async () => {
  const first = await helper.accessToken({ account, impersonate: ROBOT });
  assert.ok(typeof first === 'string' && first.length > 0, 'got an access token');
  const second = await helper.accessToken({ account, impersonate: ROBOT });
  assert.ok(first === second, 'the second call returns the cached token');

  const res = await fetch(`https://pubsub.googleapis.com/v1/projects/${PROJECT}/topics/messages`, {
    headers: { Authorization: `Bearer ${first}` },
  });
  await res.body?.cancel();
  // 200: the topic exists; 404: not made yet; 403: the robot may only publish
  // and subscribe. Each means Google accepted the token. 401 means it did not.
  assert.ok(res.status !== 401, 'Pub/Sub did not accept the access token (401)');
  assert.ok([200, 403, 404].includes(res.status), `unexpected status ${res.status}`);
});
