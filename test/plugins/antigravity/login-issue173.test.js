// Tests of the log of Antigravity's mailroom: plugins/antigravity/
// sidecars/mailroom/main.js startAntigravityMailroom.
//
// Requirement: spec message-delivery "A Google login that ran out is shown".
//
// A real store in a scratch home; Google in memory behind a gate that plays "no
// token" with the TokenError of the plugin's own core copy. No program runs.
//
// Time (2027-01-01): no real time decides a result here. Date, setTimeout,
// setInterval and performance.now are on a clock that only the test moves
// (fixtures/held-clock.js), held before any lease, store or mailroom exists, so
// the pauses after failed pulls (1, 2, 4 s) pass on it. Each wait is up to a time
// of that clock and one that runs out is an assertion; that a line is not
// repeated is checked after each millisecond of a span in which pulls are shown
// to have run. The only real time left is the safety limit of the test.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { openStore } from '../../../core/store.js';
import { scratch } from '../../core/helpers/procs.js';
import { certs, NOW } from '../../core/helpers/messages.js';
import { fakeGoogle } from '../../core/helpers/google.js';
import { ENDED, STARTED, STEADY, NO_TOKENS, ACCOUNT, loginKey, gated } from '../../core/helpers/login-issue173.js';
import { heldClock } from '../../core/fixtures/held-clock.js';
import { pullsOut, watch } from '../../core/fixtures/held-watch.js';
import { antigravityStoreFile, checkRecorder, loadMailroom, makeHome, pluginDir, sendRecorder } from './helpers.js';

// How long the fake Google holds an empty pull, on the test's clock.
const EMPTY_WAIT_MS = 20;
// Watched after a line: many times the 30 ms between two pulls.
const AFTER_LINE_MS = 200;

test('Antigravity\'s mailroom logs one line when the login fails and one when it works again', { timeout: 60_000 }, async (t) => {
  const { startAntigravityMailroom } = await loadMailroom();
  const { TokenError } = await import(pathToFileURL(path.join(pluginDir, 'core', 'gcloud-tokens.js')).href);
  const s = scratch(t, 'issue173-agy-');
  const clock = heldClock(t, NOW);
  const agy = makeHome(s, 'home', 'antigravity', { machine: 'mac-a', account: ACCOUNT });
  const google = fakeGoogle({ emptyWaitMs: EMPTY_WAIT_MS });
  google.addSubscription(`inbox-${agy.id}`);
  google.addSubscription(`dir-${agy.id}`);
  let out = true;
  const lines = [];
  const pubsub = gated(google.client('sidecar'), () => out, { TokenError });
  const pullsStillOut = pullsOut(pubsub, EMPTY_WAIT_MS);
  const inboxPulls = () => pubsub.count('pull', `inbox-${agy.id}`);
  const sidecar = await startAntigravityMailroom({
    home: agy.home,
    env: {},
    pubsub,
    tokens: NO_TOKENS,
    certs,
    checkChat: checkRecorder().checkChat,
    sendMessage: sendRecorder().sendMessage,
    wakeEveryMs: 50,
    log: (line) => lines.push(line),
    mailroom: { ...STEADY, loginTries: 2 },
  });
  // A stop may wait for the pulls that are out, and no longer.
  const stop = (what) => clock.finish(sidecar.stop(), what, pullsStillOut());
  s.onCleanup(() => stop('stop() at the end'));
  assert.equal(sidecar.ready, true);
  const store = openStore(antigravityStoreFile(agy.home));
  s.onCleanup(() => store.close());
  const started = `heyfleet antigravity mailroom: ${STARTED}`;
  const ended = `heyfleet antigravity mailroom: ${ENDED}`;

  await clock.until(() => lines.length > 0, 'the start', 20_000);
  const onlyStarted = () => assert.deepEqual(lines, [started]);
  await watch(clock, AFTER_LINE_MS, onlyStarted);
  // The failed pull is tried again, and that try, which also gets no token,
  // logs no second line.
  const triedAtStart = inboxPulls();
  await clock.until(() => inboxPulls() > triedAtStart, 'the next try of the failed pull', 5000);
  await watch(clock, AFTER_LINE_MS, onlyStarted);
  assert.notEqual(loginKey(store), null);

  out = false;
  await clock.until(() => lines.length > 1, 'the end', 20_000);
  const workedAtEnd = pubsub.withToken;
  const pulledAtEnd = inboxPulls();
  await watch(clock, AFTER_LINE_MS, () => assert.deepEqual(lines, [started, ended]));
  assert.ok(inboxPulls() > pulledAtEnd + 1 && pubsub.withToken > workedAtEnd + 1, 'set-up: more pulls got a token in that span');
  assert.equal(loginKey(store), null);

  await stop('stop()');
  const calls = pubsub.tries.length;
  await watch(clock, AFTER_LINE_MS, () => {
    assert.equal(pubsub.tries.length, calls, 'no call to Google after stop()');
    assert.deepEqual(lines, [started, ended]);
  });
});
