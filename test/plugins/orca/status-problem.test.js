// Tests of when Orca's status bar item says that Heyfleet has a problem, with
// the real mailroom: plugins/orca/bin/mailroom.js (startOrcaMailroom with
// stuckMs, and the program itself with a damaged config.json).
//
// Written by another author than the code, from the requirement (spec
// harness-plugins "The Orca status bar item says what is going on", scenarios
// "Damaged settings" and "Settings changed under a running mailroom"; 2026-12-23:
// the item said that all is well while Heyfleet did not run) and the interface.
// The words of the item, and a mailroom that ends again and again, are in
// status-worker.test.js; the order of the states is in status.test.js.
//
// Google is in memory and fails when the test says so. The pauses of the pull
// loop after a failure are the real ones (1, 2, 4 s), so stuckMs is chosen
// around them.

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn as spawnProgram } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { startWorker } from '../../../plugins/orca/worker.mjs';
import { main, startOrcaMailroom } from '../../../plugins/orca/bin/mailroom.js';
import { PubSubError } from '../../../plugins/orca/core/pubsub.js';
import { TokenError } from '../../../plugins/orca/core/gcloud-tokens.js';
import { idText } from '../../../core/friends.js';
import { scratch, sleep, waitFor } from '../../core/helpers/procs.js';
import { MINUTE, certs } from '../../core/helpers/messages.js';
import { NO_TOKENS, PROBLEM, STEADY, gated } from '../../core/helpers/login-issue173.js';
import { FORBIDDEN_CLI } from '../../core/helpers/not-set-up.js';
import { A, fakeOrca, orcaDir, orcaStore, writeOrcaIdentity } from './helpers.js';
import { googleForA } from './copilot-helpers.js';

const T = { timeout: 120_000 };
const LONG = 60_000; // only an upper limit
const NEVER = 600_000;
const INBOX = `inbox-${idText(A.id)}`;
const DIRECTORY = `dir-${idText(A.id)}`;
const WELL = { state: 'well', today: 0 };
const STUCK = { state: 'problem' };
const LOGIN = { state: 'login', problem: PROBLEM };

const refusal = (sub) => new PubSubError('PERMISSION_DENIED', `pull ${sub}: HTTP 403 PERMISSION_DENIED`, 403);

// leaseHeld: another process holds the lease of the store, for the whole test.
function setUpHome(t, { leaseHeld = false } = {}) {
  const s = scratch(t, 'orca-problem-');
  const home = path.join(s.dir, 'home');
  const { lease } = orcaStore(s, home, { base: Date.now() - MINUTE, identity: true });
  if (!leaseHeld) lease.release();
  return { s, home, google: googleForA() };
}

// A running mailroom. pull(sub, n): the error of the n-th pull of that
// subscription, or nothing. noToken(sub, n): whether gcloud gives no token for
// it, so that nothing goes to Google. Of each inbox pull `pulls` keeps the time and
// whether Google answered it.
async function start(t, { pull = () => {}, noToken = () => false, stuckMs, leaseHeld }) {
  const w = setUpHome(t, { leaseHeld });
  const counts = new Map();
  Object.assign(w, { shown: [], times: [], pulls: [] });
  const client = w.google.client('orca', {
    pull(sub) {
      const n = (counts.get(sub) ?? 0) + 1;
      counts.set(sub, n);
      const error = pull(sub, n);
      if (sub === INBOX) w.pulls.push({ at: performance.now(), answered: !error });
      return error;
    },
  });
  const running = await startOrcaMailroom({
    home: w.home, orcaBin: '/nonexistent/orca', orca: fakeOrca().orca,
    openTerminal: async () => { throw new Error('no terminal in this test'); }, closeTerminal: async () => {},
    pubsub: gated(client, (op, sub, n) => op === 'pull' && noToken(sub, n), { TokenError }), tokens: NO_TOKENS, certs, mailroom: { ...STEADY, loginTries: 2 }, wakeEveryMs: 50, statusEveryMs: 20, stuckMs, log: () => {},
    showStatus(status) {
      w.shown.push(status);
      w.times.push(performance.now());
    },
  });
  w.s.onCleanup(() => running.stop());
  w.shows = (n, what) => waitFor(() => w.shown.length >= n, { timeoutMs: LONG, what });
  return w;
}

describe('a mailroom that runs and cannot work', { concurrency: true }, () => {
  test('Google refuses every pull of the inbox: a problem after stuckMs, not before, for as long as that lasts; the first answered pull ends it', T, async (t) => {
    let refuses = true;
    const w = await start(t, { stuckMs: 2000, pull: (sub) => (refuses && sub === INBOX ? refusal(sub) : undefined) });
    await w.shows(2, 'the problem');
    assert.ok(w.times[1] - w.pulls[0].at >= 1990, `after ${w.times[1] - w.pulls[0].at} ms`);
    const before = w.pulls.length;
    await waitFor(() => w.pulls.length > before, { timeoutMs: LONG, what: 'another refused pull' });
    await sleep(100); // an absence: five looks
    assert.deepEqual(w.shown, [WELL, STUCK]);
    refuses = false;
    await w.shows(3, 'the end of the problem');
    assert.deepEqual(w.shown, [WELL, STUCK, WELL]);
    assert.ok(w.pulls.some((p) => p.answered), 'not before an answer');
  });

  test('a problem and then pulls that Google answers: all is well, also when another part goes on failing', T, async (t) => {
    // The first pull of the inbox fails; the directory never works.
    const w = await start(t, { stuckMs: 2500, pull: (sub, n) => (sub === DIRECTORY || n === 1 ? refusal(sub) : undefined) });
    await waitFor(() => w.pulls.some((p) => p.answered), { timeoutMs: LONG, what: 'an answered pull' });
    await sleep(3500); // longer than stuckMs since the last problem of the inbox
    assert.deepEqual(w.shown, [WELL]);
  });

  test('Settings changed under a running mailroom: a problem after stuckMs, until they are as before', T, async (t) => {
    const w = await start(t, { stuckMs: 300 });
    await waitFor(() => w.pulls.filter((p) => p.answered).length > 2, { timeoutMs: LONG, what: 'the mailroom to pull' });
    assert.deepEqual(w.shown, [WELL]);
    const file = path.join(orcaDir(w.home), 'config.json');
    const good = fs.readFileSync(file, 'utf8');
    writeOrcaIdentity(w.home, { config: { machine: 'mac-z' } });
    await w.shows(2, 'the problem');
    await sleep(200); // an absence: ten looks
    assert.deepEqual(w.shown, [WELL, STUCK]);
    fs.writeFileSync(file, good);
    await w.shows(3, 'the end of the problem');
    assert.deepEqual(w.shown.slice(2), [WELL]);
  });

  // It never pulls, so no answered pull can end the problem.
  test('a mailroom that waits because another process holds the lease: damaged settings are a problem for as long as they last, and then all is well', T, async (t) => {
    const w = await start(t, { stuckMs: 300, leaseHeld: true });
    await sleep(600); // an absence: to wait for the lease is no problem
    assert.deepEqual(w.shown, [WELL]);
    const file = path.join(orcaDir(w.home), 'config.json');
    const good = fs.readFileSync(file, 'utf8');
    fs.writeFileSync(file, good.slice(0, -5));
    await w.shows(2, 'the problem');
    await sleep(600); // an absence: 30 looks
    assert.deepEqual(w.shown, [WELL, STUCK]);
    fs.writeFileSync(file, good);
    await w.shows(3, 'the end of the problem');
    await sleep(600);
    assert.deepEqual(w.shown, [WELL, STUCK, WELL]);
    assert.equal(w.pulls.length, 0, 'set-up: it never had the lease');
  });

  test('a login that failed is no problem of this kind, also when Google refused a pull before', T, async (t) => {
    for (const refusedFirst of [false, true]) {
      await t.test(`refused first: ${refusedFirst}`, async (sub) => {
        const began = performance.now();
        const w = await start(sub, { stuckMs: 5000, pull: refusal, noToken: (_sub, n) => !refusedFirst || n > 1 });
        await w.shows(2, 'the failed login');
        await sleep(Math.max(200, began + 6000 - performance.now())); // past stuckMs since the first pull
        assert.deepEqual(w.shown, [WELL, LOGIN], `refused first: ${refusedFirst}`);
      });
    }
  });
});

// The worker over the real program while config.json is damaged: it ends before
// it asks Google or gcloud for anything. After the repair the mailroom runs in
// this process, with the Google of this test.
test('Damaged settings: the item says so within a few starts, the log has one line, and after the repair all is well by itself', T, async (t) => {
  const w = setUpHome(t);
  const config = path.join(orcaDir(w.home), 'config.json');
  const good = fs.readFileSync(config, 'utf8');
  fs.writeFileSync(config, good.replace('"account": "', '"account": '));
  fs.writeFileSync(path.join(orcaDir(w.home), 'node-path'), `${process.execPath}\n`);
  let damaged = true;
  let starts = 0;
  const updates = [];
  const logs = [];
  const worker = startWorker({
    home: w.home,
    restartMs: 50, checkEveryMs: NEVER, reopenEveryMs: NEVER, copilotEveryMs: NEVER,
    log: (line) => logs.push(line),
    host: {
      async call(method, params) {
        assert.equal(method, 'statusBar.update');
        updates.push(params);
        return {};
      },
    },
    spawn(command, args, options) {
      starts += 1;
      if (damaged) return spawnProgram(command, args, { ...options, env: { HOME: w.home, USERPROFILE: w.home, PATH: '' } });
      const child = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), pid: 40175, exitCode: null, signalCode: null,
        kill: () => child.stdin.end(),
      });
      const end = (code) => {
        child.exitCode = code;
        child.emit('exit', code, null);
        child.emit('close', code, null);
      };
      main({
        home: w.home, input: child.stdin, output: child.stdout, orca: fakeOrca().orca, orcaBin: '/nonexistent/orca', tokens: NO_TOKENS, certs,
        makePubSub: () => w.google.client('orca'),
      }).then(() => end(0), () => end(1));
      return child;
    },
  });
  w.s.onCleanup(() => worker.stop());
  await waitFor(() => starts >= 5, { timeoutMs: LONG, what: 'four ends of the mailroom' });
  assert.deepEqual(updates.map((p) => p.text), ['Heyfleet problem']);
  assert.equal(logs.length, 1, JSON.stringify(logs));
  assert.match(logs[0], /config\.json/);
  assert.match(logs[0], /\bask\s+(?:your|their)\s+agent\b.*\bcheck\s+Heyfleet'?s?\s+status\b/i, logs[0]);
  assert.ok(logs[0].includes('Orca'), logs[0]);
  assert.doesNotMatch(logs[0], FORBIDDEN_CLI, logs[0]);
  fs.writeFileSync(config, good);
  damaged = false;
  await waitFor(() => updates.length > 1, { timeoutMs: LONG, what: 'the item after the repair' });
  assert.equal(updates.at(-1).text, 'Heyfleet');
});
