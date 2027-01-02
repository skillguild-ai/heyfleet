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
//
// Time (2027-01-01): no real time decides a result here. Date, setTimeout,
// setInterval and performance.now are on a clock that only the test moves
// (fixtures/held-clock.js), held before any lease, store or mailroom exists.
// Each wait is bounded on that clock and fails by assertion if it runs out;
// absence windows are checked after every millisecond while pulls are shown to
// run. Per-test timeouts are only safety limits.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import readline from 'node:readline';
import { PassThrough } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';
import util from 'node:util';
import { startOrcaMailroom, main } from '../../../plugins/orca/bin/mailroom.js';
import { startCopilotMailroom } from '../../../plugins/orca/bin/copilot.js';
import { TokenError } from '../../../plugins/orca/core/gcloud-tokens.js';
import { createTools } from '../../../plugins/orca/core/tools.js';
import { idText } from '../../../core/friends.js';
import { scratch } from '../../core/helpers/procs.js';
import { ACCOUNT_A, MINUTE, NOW, certs } from '../../core/helpers/messages.js';
import {
  PROBLEM, ENDED, STARTED, STEADY, NO_TOKENS, loginKey, writeKey, gated,
} from '../../core/helpers/login-issue173.js';
import { heldClock } from '../../core/fixtures/held-clock.js';
import { pullsOut, watch } from '../../core/fixtures/held-watch.js';
import { A, fakeOrca, orcaStore } from './helpers.js';
import { googleForA, writeCopilotIdentity } from './copilot-helpers.js';
import { copilotStore } from '../copilot/helpers.js';

const T = { timeout: 180_000 };
const EMPTY_WAIT_MS = 20;
const AFTER_LINE_MS = 200;
const INBOX_A = `inbox-${idText(A.id)}`;
const WELL = { state: 'well', today: 0 }; // no notice comes in here
const LOGIN = { state: 'login', problem: PROBLEM };

// Observe a call immediately so synchronous throws (including falsy values)
// fail fast by assertion and rejected promises never surface as unhandled
// rejections (2027-01-02).
function startTracked(fn, what) {
  const seen = { settled: false, ok: false, value: undefined, error: undefined };
  let promise;
  try {
    promise = fn();
  } catch (error) {
    assert.fail(`${what}: threw synchronously: ${util.inspect(error)}`);
  }
  Promise.resolve(promise).then(
    (value) => Object.assign(seen, { settled: true, ok: true, value }),
    (error) => Object.assign(seen, { settled: true, ok: false, error }),
  );
  return seen;
}

function assertResolved(seen, what) {
  if (seen.ok) return seen.value;
  if (seen.error instanceof assert.AssertionError) throw seen.error;
  assert.fail(`${what}: rejected with ${util.inspect(seen.error)}`);
}

// Tracks SQLite handles opened during a test and closes any still open on a
// failed run before scratch removes the directory. Clean passing runs skip
// this so any store.close() omitted by the product remains visible (2027-01-01).
function trackDbsForFailure(t, s) {
  const dbs = new Set();
  const state = { clean: false };
  const origExec = DatabaseSync.prototype.exec;
  const origPrepare = DatabaseSync.prototype.prepare;
  DatabaseSync.prototype.exec = function exec(...args) {
    dbs.add(this);
    return origExec.apply(this, args);
  };
  DatabaseSync.prototype.prepare = function prepare(...args) {
    dbs.add(this);
    return origPrepare.apply(this, args);
  };
  s.onCleanup(() => {
    if (state.clean) return;
    for (const db of dbs) {
      try { if (db.isOpen) db.close(); } catch {}
    }
  });
  t.after(() => {
    DatabaseSync.prototype.exec = origExec;
    DatabaseSync.prototype.prepare = origPrepare;
  });
  return state;
}

function orcaHome(t, prefix) {
  const s = scratch(t, prefix);
  const dbs = trackDbsForFailure(t, s);
  const clock = heldClock(t, NOW);
  const home = path.join(s.dir, 'home');
  const ctx = orcaStore(s, home, { base: NOW - MINUTE, identity: true });
  ctx.lease.release();
  return { s, dbs, clock, home, store: ctx.store };
}

async function startOrca(w, gate, options = {}) {
  const lines = [];
  const pubsub = gated(googleForA().client('orca'), gate, { TokenError });
  const pullsStillOut = pullsOut(pubsub, EMPTY_WAIT_MS);
  const running = await startOrcaMailroom({
    home: w.home,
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
  let stopped = false;
  const stop = async (what = 'stop()') => {
    const seen = startTracked(() => running.stop(), what);
    await w.clock.until(() => seen.settled, what, pullsStillOut());
    assertResolved(seen, what);
    stopped = true;
  };
  w.s.onCleanup(async () => {
    if (stopped) return;
    try {
      const seen = startTracked(() => running.stop(), 'cleanup stop()');
      await w.clock.until(() => seen.settled, 'cleanup stop()', Math.max(pullsStillOut(), 200));
    } catch {}
    try { running.mailroom?.lease?.release(); } catch {}
  });
  return { ...running, stop, lines, pubsub, pullsStillOut };
}

describe('a Google login that ran out, the mailrooms of the Orca plugin', () => {
  test('Orca\'s mailroom logs one line at the start and one at the end, and tells showStatus of each at once', T, async (t) => {
    const w = orcaHome(t, 'issue173-orca-');
    let out = true;
    const shown = [];
    const room = await startOrca(w, () => out, { showStatus: (status) => shown.push(status) });
    const inboxPulls = () => room.pubsub.count('pull', INBOX_A);

    await w.clock.until(() => shown.length > 1, 'the start', 20_000);
    const onlyStarted = () => {
      assert.deepEqual(shown, [WELL, LOGIN]);
      assert.deepEqual(room.lines, [`heyfleet mailroom: ${STARTED}`]);
    };
    await watch(w.clock, AFTER_LINE_MS, onlyStarted);
    const triedAtStart = inboxPulls();
    await w.clock.until(() => inboxPulls() > triedAtStart, 'the next try of the failed pull', 5000);
    await watch(w.clock, AFTER_LINE_MS, onlyStarted);
    assert.notEqual(loginKey(w.store), null);

    out = false;
    await w.clock.until(() => shown.length > 2, 'the end', 20_000);
    const bothDone = () => {
      assert.deepEqual(shown, [WELL, LOGIN, WELL]);
      assert.deepEqual(room.lines, [`heyfleet mailroom: ${STARTED}`, `heyfleet mailroom: ${ENDED}`]);
    };
    await watch(w.clock, AFTER_LINE_MS, bothDone);
    const pulledBeforeCheck = inboxPulls();
    await w.clock.until(() => inboxPulls() > pulledBeforeCheck, 'inbox pull runs again after recovery', 10_000);
    const workedAtEnd = room.pubsub.withToken;
    const pulledAtEnd = inboxPulls();
    await watch(w.clock, AFTER_LINE_MS, bothDone);
    assert.ok(inboxPulls() > pulledAtEnd + 1 && room.pubsub.withToken > workedAtEnd + 1, 'set-up: more pulls got a token in that span');
    assert.equal(loginKey(w.store), null);

    const callsBeforeStop = room.pubsub.tries.length;
    await room.stop('stop()');
    await watch(w.clock, AFTER_LINE_MS, () => {
      assert.equal(room.pubsub.tries.length, callsBeforeStop, 'no call to Google after stop()');
      bothDone();
    });
    w.dbs.clean = true;
  });

  test('without showStatus the log lines come all the same', T, async (t) => {
    const w = orcaHome(t, 'issue173-orca-');
    let out = true;
    const room = await startOrca(w, () => out);
    await w.clock.until(() => room.lines.length > 0, 'the start', 20_000);
    out = false;
    await w.clock.until(() => room.lines.length > 1, 'the end', 20_000);
    assert.deepEqual(room.lines, [`heyfleet mailroom: ${STARTED}`, `heyfleet mailroom: ${ENDED}`]);

    const callsBeforeStop = room.pubsub.tries.length;
    await room.stop('stop()');
    await watch(w.clock, AFTER_LINE_MS, () => {
      assert.equal(room.pubsub.tries.length, callsBeforeStop, 'no call to Google after stop()');
      assert.deepEqual(room.lines, [`heyfleet mailroom: ${STARTED}`, `heyfleet mailroom: ${ENDED}`]);
    });
    w.dbs.clean = true;
  });

  test('started again while the login counts as failed, and the login works by then: the status bar item shows the failure, then that all is well', T, async (t) => {
    const w = orcaHome(t, 'issue173-orca-');
    writeKey(w.store); // by the mailroom process before this one
    const shown = [];
    const room = await startOrca(w, () => false, { showStatus: (status) => shown.push(status) });
    const inboxPulls = () => room.pubsub.count('pull', INBOX_A);

    await w.clock.until(() => room.lines.length > 0, 'the end', 20_000);
    const workedAtEnd = room.pubsub.withToken;
    const pulledAtEnd = inboxPulls();
    const recovered = () => {
      // Until the first request has its token, the login counts as failed.
      assert.deepEqual(shown, [LOGIN, WELL]);
      assert.deepEqual(room.lines, [`heyfleet mailroom: ${ENDED}`]);
    };
    await watch(w.clock, AFTER_LINE_MS, recovered);
    assert.ok(inboxPulls() > pulledAtEnd + 1 && room.pubsub.withToken > workedAtEnd + 1, 'set-up: more pulls got a token in that span');
    assert.equal(loginKey(w.store), null);

    const callsBeforeStop = room.pubsub.tries.length;
    await room.stop('stop()');
    await watch(w.clock, AFTER_LINE_MS, () => {
      assert.equal(room.pubsub.tries.length, callsBeforeStop, 'no call to Google after stop()');
      recovered();
    });
    w.dbs.clean = true;
  });

  // main() takes no loginTries, so this one advances through the default five (15 s on the held clock).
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
    let pubsub = null;
    let pullsStillOut = () => 0;
    const ended = startTracked(() => main({
      home: w.home,
      input,
      output,
      orca: fakeOrca().orca,
      orcaBin: '/nonexistent/orca',
      tokens: NO_TOKENS,
      certs,
      makePubSub: () => {
        pubsub = gated(googleForA().client('orca'), () => out, { TokenError });
        pullsStillOut = pullsOut(pubsub, EMPTY_WAIT_MS);
        return pubsub;
      },
    }), 'main()');
    let stopped = false;
    w.s.onCleanup(async () => {
      if (stopped) return;
      input.end();
      try {
        await w.clock.until(() => ended.settled, 'cleanup main()', Math.max(pullsStillOut(), 200));
      } catch {}
    });

    await w.clock.until(() => requests.length > 1 || ended.settled, 'the request about the failed login', 30_000);
    if (ended.settled) assertResolved(ended, 'main() before failed login request');
    out = false;
    // The next pull is up to 16 s away; a notice goes out at once, and it has a token.
    const tools = createTools({ store: w.store, identity: A, address: 'owner/mac-a/orca', account: ACCOUNT_A });
    const sentSeen = startTracked(
      () => tools.send({ from: 'kq', reply_to: 'owner/mac-a/orca/kq', to: 'owner/mac-b/codex/kq', body: 'hello' }),
      'tools.send()',
    );
    await w.clock.until(() => sentSeen.settled, 'tools.send()', 5000);
    const sent = assertResolved(sentSeen, 'tools.send()');
    assert.equal(sent.status, 'published', sent.text);
    await w.clock.until(() => requests.length > 2 || ended.settled, 'the request about the login that works', 30_000);
    if (ended.settled) assertResolved(ended, 'main() before recovery request');

    const expectedRequests = [WELL, LOGIN, WELL].map((status) => ({ op: 'status', ...status }));
    const checkRequests = () => {
      assert.deepEqual(requests.map(({ id, ...rest }) => rest), expectedRequests);
    };
    await watch(w.clock, AFTER_LINE_MS, checkRequests);
    const workedAtEnd = pubsub.withToken;
    await w.clock.until(() => pubsub.withToken > workedAtEnd, 'a pull after recovery gets a token', 30_000);
    await watch(w.clock, AFTER_LINE_MS, checkRequests);
    assert.ok(requests.every((r) => Number.isInteger(r.id)) && new Set(requests.map((r) => r.id)).size === 3, 'each with an id of its own');

    const callsBeforeStop = pubsub.tries.length;
    const reqsBeforeStop = requests.length;
    input.end();
    await w.clock.until(() => ended.settled, 'main() to end when its input ends', pullsStillOut());
    assertResolved(ended, 'main() to end when its input ends');
    stopped = true;
    await watch(w.clock, AFTER_LINE_MS, () => {
      assert.equal(pubsub.tries.length, callsBeforeStop, 'no call to Google after input.end()');
      assert.equal(requests.length, reqsBeforeStop, 'no status request after input.end()');
    });
    w.dbs.clean = true;
  });

  test('Copilot\'s mailroom logs one line at the start and one at the end', T, async (t) => {
    const s = scratch(t, 'issue173-copilot-');
    const dbs = trackDbsForFailure(t, s);
    const clock = heldClock(t, NOW);
    const home = path.join(s.dir, 'home');
    writeCopilotIdentity(home);
    const ctx = copilotStore(s, home, { base: NOW - MINUTE });
    ctx.lease.release();
    const google = googleForA();

    let out = true;
    const lines = [];
    const pubsub = gated(google.client('copilot'), () => out, { TokenError });
    const pullsStillOut = pullsOut(pubsub, EMPTY_WAIT_MS);
    const inboxPulls = () => pubsub.count('pull', INBOX_A);
    const child = await startCopilotMailroom({
      home,
      pubsub,
      tokens: NO_TOKENS,
      certs,
      send: async () => true,
      ready: async () => false,
      wakeEveryMs: 50,
      log: (line) => lines.push(line),
      mailroom: { ...STEADY, loginTries: 2 },
    });
    let stopped = false;
    const stop = async (what = 'stop()') => {
      const seen = startTracked(() => child.stop(), what);
      await clock.until(() => seen.settled, what, pullsStillOut());
      assertResolved(seen, what);
      stopped = true;
    };
    s.onCleanup(async () => {
      if (stopped) return;
      try {
        const seen = startTracked(() => child.stop(), 'cleanup stop()');
        await clock.until(() => seen.settled, 'cleanup stop()', Math.max(pullsStillOut(), 200));
      } catch {}
      try { child.mailroom?.lease?.release(); } catch {}
    });

    const started = `heyfleet Copilot mailroom: ${STARTED}`;
    const endedLine = `heyfleet Copilot mailroom: ${ENDED}`;
    await clock.until(() => lines.length > 0, 'the start', 20_000);
    const onlyStarted = () => assert.deepEqual(lines, [started]);
    await watch(clock, AFTER_LINE_MS, onlyStarted);
    const triedAtStart = inboxPulls();
    await clock.until(() => inboxPulls() > triedAtStart, 'the next try of the failed pull', 5000);
    await watch(clock, AFTER_LINE_MS, onlyStarted);
    assert.notEqual(loginKey(ctx.store), null);

    out = false;
    await clock.until(() => lines.length > 1, 'the end', 20_000);
    const bothDone = () => assert.deepEqual(lines, [started, endedLine]);
    await watch(clock, AFTER_LINE_MS, bothDone);
    const pulledBeforeCheck = inboxPulls();
    await clock.until(() => inboxPulls() > pulledBeforeCheck, 'inbox pull runs again after recovery', 10_000);
    const workedAtEnd = pubsub.withToken;
    const pulledAtEnd = inboxPulls();
    await watch(clock, AFTER_LINE_MS, bothDone);
    assert.ok(inboxPulls() > pulledAtEnd + 1 && pubsub.withToken > workedAtEnd + 1, 'set-up: more pulls got a token in that span');
    assert.equal(loginKey(ctx.store), null);

    const callsBeforeStop = pubsub.tries.length;
    await stop('stop()');
    await watch(clock, AFTER_LINE_MS, () => {
      assert.equal(pubsub.tries.length, callsBeforeStop, 'no call to Google after stop()');
      assert.deepEqual(lines, [started, endedLine]);
    });
    dbs.clean = true;
  });
});
