// Tests of the errors of googleCerts() (core/account-proof.js): a CertsError
// whose message says in fixed words why Google's public keys did not come, so
// that a log may carry it. What fetch or the answer said is never in it.
//
// Written by another author than the code, from the interface. When it fetches,
// caches and times out is tested in account-proof.test.js.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import { googleCerts } from '../../core/account-proof.js';

const RAW = 'RAW-REASON-4242 of someone.private@example.com';
const START = "could not fetch Google's certs: ";

async function reasonOf(fetch, { timeoutMs = 5000 } = {}) {
  let error;
  try {
    await googleCerts({ fetch, timeoutMs })();
  } catch (thrown) {
    error = thrown;
  }
  assert.ok(error instanceof Error, 'it rejects with an Error');
  assert.ok(!inspect(error, { depth: 10, showHidden: true }).includes('RAW-REASON'), `nothing of the raw reason: ${inspect(error)}`);
  assert.ok(!('cause' in error), 'no cause');
  assert.ok(error.message.startsWith(START), error.message);
  assert.equal(error.name, 'CertsError');
  return error.message.slice(START.length);
}

// As the real fetch: it rejects with the signal's own reason when that aborts.
const untilAborted = (signal) =>
  new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });

describe('googleCerts: why the keys did not come', () => {
  test('fetch rejects: no connection', async () => {
    assert.equal(await reasonOf(async () => { throw new TypeError(`fetch failed: ${RAW}`, { cause: Object.assign(new Error(RAW), { code: 'ENOTFOUND' }) }); }), 'no connection');
  });

  for (const status of [403, 404, 500, 503]) {
    test(`the answer ${status}: its number, not its body`, async () => {
      assert.equal(await reasonOf(async () => new Response(RAW, { status, statusText: 'RAW-REASON' })), `HTTP ${status}`);
    });
  }

  for (const [what, body] of [
    ['no JSON', `<html>${RAW}`],
    ['an empty body', ''],
    ['JSON with no keys', JSON.stringify({ error: RAW })],
    ['an empty list of keys', JSON.stringify({ keys: [], note: RAW })],
    ['null', 'null'],
  ]) {
    test(`${what}: no usable keys`, async () => {
      assert.equal(await reasonOf(async () => new Response(body)), 'no usable keys');
    });
  }

  for (const [what, fetch] of [
    ['never answers and ignores the signal', () => new Promise(() => {})],
    ['rejects when the signal aborts', (_url, { signal }) => untilAborted(signal)],
    ['answers, but its body ends with the signal', async (_url, { signal }) => ({ ok: true, status: 200, headers: new Headers(), json: () => untilAborted(signal) })],
  ]) {
    test(`a fetch that ${what}: timed out`, async () => {
      assert.equal(await reasonOf(fetch, { timeoutMs: 100 }), 'timed out');
    });
  }

  // Which of the words fits is open; none of the raw ones may come through.
  test('a connection that breaks in the body: one of the fixed reasons', async () => {
    const broken = () => new Response(new ReadableStream({ start: (stream) => stream.error(new TypeError(`terminated: ${RAW}`)) }));
    assert.match(await reasonOf(async () => broken()), /^(no connection|no usable keys)$/);
  });
});
