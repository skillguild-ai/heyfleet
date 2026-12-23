// Tests of a Google login that ran out, in the two mailrooms of the Orca plugin: plugins/orca/bin/
// mailroom.js (startOrcaMailroom and main) and bin/copilot.js.
//
// Requirement: spec message-delivery "A Google login that ran out is shown":
//   the log lines of the mailrooms, and Orca's status bar item
//   (the `status` requests of main() to the worker).
//
// Real stores in a scratch home; Google in memory behind a gate that plays "no
// token" with the TokenError of the plugin's own core copy. The orca CLI is a
// stand-in, and Copilot's `send` and `ready` too, so no program runs.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import readline from 'node:readline';
import { PassThrough } from 'node:stream';
import { startOrcaMailroom, main } from '../../../plugins/orca/bin/mailroom.js';
import { startCopilotMailroom } from '../../../plugins/orca/bin/copilot.js';
import { TokenError } from '../../../plugins/orca/core/gcloud-tokens.js';
import { createTools } from '../../../plugins/orca/core/tools.js';
import { scratch, sleep, waitFor } from '../../core/helpers/procs.js';
import { ACCOUNT_A, MINUTE, certs } from '../../core/helpers/messages.js';
import {
  PROBLEM, ENDED, STARTED, STEADY, NO_TOKENS, loginKey, writeKey, within, gated,
} from '../../core/helpers/login-issue173.js';
import { A, fakeOrca, orcaStore } from './helpers.js';
import { copilotSetUp, googleForA } from './copilot-helpers.js';

// Only an upper limit: on 2026-12-22 a busy runner took more than 20 s for a step
// that is due after a few seconds.
const LONG = 60_000;
const T = { timeout: 180_000 };
const WELL = { state: 'well', today: 0 }; // no notice comes in here
const LOGIN = { state: 'login', problem: PROBLEM };

function orcaHome(t, prefix) {
  const s = scratch(t, prefix);
  const home = path.join(s.dir, 'home');
  const ctx = orcaStore(s, home, { base: Date.now() - MINUTE, identity: true });
  ctx.lease.release();
  return { s, home, store: ctx.store };
}

async function startOrca(t, home, gate, options = {}) {
  let running;
  t.after(() => running && within(running.stop(), 10_000, 'stop()').catch(() => {}));
  const lines = [];
  const pubsub = gated(googleForA().client('orca'), gate, { TokenError });
  running = await startOrcaMailroom({
    home,
    orcaBin: '/nonexistent/orca',
    orca: fakeOrca().orca,
    openTerminal: async () => { throw new Error('no terminal in this test'); },
    closeTerminal: async () => {},
    pubsub,
    tokens: NO_TOKENS,
    certs,
    mailroom: { ...STEADY, loginTries: 2 },
    statusEveryMs: 600_000, // so what is shown was told at once, not found by a later look
    log: (line) => lines.push(line),
    ...options,
  });
  return { ...running, lines, pubsub };
}

describe('a Google login that ran out, the mailrooms of the Orca plugin', { concurrency: true }, () => {
  test('Orca\'s mailroom logs one line at the start and one at the end, and tells showStatus of each at once', T, async (t) => {
    const w = orcaHome(t, 'issue173-orca-');
    let out = true;
    const shown = [];
    const room = await startOrca(t, w.home, () => out, { showStatus: (status) => shown.push(status) });
    await waitFor(() => shown.length > 1, { timeoutMs: LONG, what: 'the start' });
    await sleep(200);
    assert.deepEqual(shown, [WELL, LOGIN]);
    assert.deepEqual(room.lines, [`heyfleet mailroom: ${STARTED}`]);
    assert.notEqual(loginKey(w.store), null);
    out = false;
    await waitFor(() => shown.length > 2, { timeoutMs: LONG, what: 'the end' });
    await sleep(200);
    assert.deepEqual(shown, [WELL, LOGIN, WELL]);
    assert.deepEqual(room.lines, [`heyfleet mailroom: ${STARTED}`, `heyfleet mailroom: ${ENDED}`]);
    assert.equal(loginKey(w.store), null);
  });

  test('without showStatus the log lines come all the same', T, async (t) => {
    const w = orcaHome(t, 'issue173-orca-');
    let out = true;
    const room = await startOrca(t, w.home, () => out);
    await waitFor(() => room.lines.length > 0, { timeoutMs: LONG, what: 'the start' });
    out = false;
    await waitFor(() => room.lines.length > 1, { timeoutMs: LONG, what: 'the end' });
    assert.deepEqual(room.lines, [`heyfleet mailroom: ${STARTED}`, `heyfleet mailroom: ${ENDED}`]);
  });

  test('started again while the login counts as failed, and the login works by then: the status bar item ends on all is well', T, async (t) => {
    const w = orcaHome(t, 'issue173-orca-');
    writeKey(w.store); // by the mailroom process before this one
    const shown = [];
    const room = await startOrca(t, w.home, () => false, { showStatus: (status) => shown.push(status) });
    await waitFor(() => room.lines.length > 0, { timeoutMs: LONG, what: 'the end' });
    await sleep(200);
    assert.deepEqual(shown.at(-1), WELL);
    // Until the first request has its token, the login counts as failed.
    assert.deepEqual(shown.slice(0, -1), shown.length > 1 ? [LOGIN] : []);
    assert.deepEqual(room.lines, [`heyfleet mailroom: ${ENDED}`]);
    assert.equal(loginKey(w.store), null);
  });

  // main() takes no loginTries, so this one waits for the default five (15 s).
  test('main() sends the worker one `status` request for each change, also when the worker answers that it could not show it', T, async (t) => {
    const w = orcaHome(t, 'issue173-main-');
    const input = new PassThrough();
    const output = new PassThrough();
    const requests = [];
    readline.createInterface({ input: output }).on('line', (line) => {
      const request = JSON.parse(line);
      requests.push(request);
      const answer = requests.length < 3 ? { ok: false, error: 'the host has no status bar' } : { ok: true };
      input.write(`${JSON.stringify({ id: request.id, ...answer })}\n`);
    });
    let out = true;
    const ended = main({
      home: w.home,
      input,
      output,
      orca: fakeOrca().orca,
      orcaBin: '/nonexistent/orca',
      tokens: NO_TOKENS,
      certs,
      makePubSub: () => gated(googleForA().client('orca'), () => out, { TokenError }),
    });
    ended.catch(() => {});
    t.after(async () => {
      input.end();
      await within(ended, 10_000, 'main()').catch(() => {});
    });
    await waitFor(() => requests.length > 1, { timeoutMs: LONG, what: 'the request about the failed login' });
    out = false;
    // The next pull is up to 16 s away; a notice goes out at once, and it has a token.
    const tools = createTools({ store: w.store, identity: A, address: 'owner/mac-a/orca', account: ACCOUNT_A });
    const sent = await tools.send({ from: 'kb', reply_to: 'owner/mac-a/orca/kb', to: 'owner/mac-b/codex/kb', body: 'hello' });
    assert.equal(sent.status, 'published', sent.text);
    await waitFor(() => requests.length > 2, { timeoutMs: LONG, what: 'the request about the login that works' });
    await sleep(200);
    assert.deepEqual(requests.map(({ id, ...rest }) => rest), [WELL, LOGIN, WELL].map((status) => ({ op: 'status', ...status })));
    assert.ok(requests.every((r) => Number.isInteger(r.id)) && new Set(requests.map((r) => r.id)).size === 3, 'each with an id of its own');
    input.end();
    await within(ended, 10_000, 'main() to end when its input ends');
  });

  test('Copilot\'s mailroom logs one line at the start and one at the end', T, async (t) => {
    const w = await copilotSetUp(t, 'issue173-copilot-');
    let out = true;
    const lines = [];
    const child = await startCopilotMailroom({
      home: w.home,
      pubsub: gated(w.google.client('copilot'), () => out, { TokenError }),
      tokens: NO_TOKENS,
      certs,
      send: async () => true,
      ready: async () => false,
      wakeEveryMs: 50,
      log: (line) => lines.push(line),
      mailroom: { ...STEADY, loginTries: 2 },
    });
    t.after(() => within(child.stop(), 10_000, 'stop()').catch(() => {}));
    await waitFor(() => lines.length > 0, { timeoutMs: LONG, what: 'the start' });
    await sleep(200);
    assert.deepEqual(lines, [`heyfleet Copilot mailroom: ${STARTED}`]);
    assert.notEqual(loginKey(w.store), null);
    out = false;
    await waitFor(() => lines.length > 1, { timeoutMs: LONG, what: 'the end' });
    await sleep(200);
    assert.deepEqual(lines, [`heyfleet Copilot mailroom: ${STARTED}`, `heyfleet Copilot mailroom: ${ENDED}`]);
    assert.equal(loginKey(w.store), null);
  });
});
