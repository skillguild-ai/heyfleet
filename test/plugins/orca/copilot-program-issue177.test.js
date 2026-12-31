// Tests of plugins/orca/bin/copilot.js as a program, run by a real
// Node as the Orca plugin's worker runs it: standard input is a pipe that
// carries nothing; it ends, or SIGTERM comes, and the program gives the lease
// back and exits 0 within 5 s. Not set up: it exits 0 at once. And the worker
// with the real program.
//
// Requirement: there is one lease, and it is given back; Copilot not set up, or removed later.
//
// Each child has a scratch HOME, an empty PATH and a gcloud-dir with a fake
// gcloud, which records that it ran and then fails (or hangs). With no token no
// request can reach Google. There is no chat and no notice, so nothing is due
// and neither ps nor the app's github can be reached.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { scratch, waitFor, sleep } from '../../core/helpers/procs.js';
import { openStore } from '../../../core/store.js';
import { startWorker } from '../../../plugins/orca/worker.mjs';
import { C, hex } from '../../core/helpers/messages.js';
import { copilotDir, snapshot as treeOf } from '../copilot/helpers.js';
import { leaseHolder, pluginDir, within } from './helpers.js';
import { writeCopilotIdentity } from './copilot-helpers.js';

const PROGRAM = path.join(pluginDir, 'bin', 'copilot.js');
const T = { skip: process.platform === 'win32' ? 'the fake gcloud is a shell script' : false, timeout: 60_000 };
const LONG = 20_000;
// The program's own limit is 5 s; the rest is for a busy machine.
const EXIT_MS = 5000 + 2500;

// A home set up for Copilot with a fake gcloud. hang: gcloud never answers.
function setUp(t, { hang = false, identity = true } = {}) {
  const s = scratch(t, 'issue177-prog-');
  const home = path.join(s.dir, 'home');
  fs.mkdirSync(home);
  const empty = path.join(s.dir, 'empty-path');
  fs.mkdirSync(empty);
  const gcloudDir = path.join(s.dir, 'fake-gcloud');
  fs.mkdirSync(gcloudDir);
  const ran = path.join(gcloudDir, 'ran');
  fs.writeFileSync(
    path.join(gcloudDir, 'gcloud'),
    `#!/bin/sh\necho $$ >> '${ran}'\n${hang ? 'exec /bin/sleep 60' : 'echo "the fake gcloud gives no token" >&2\nexit 1'}\n`,
    { mode: 0o755 },
  );
  if (identity) {
    writeCopilotIdentity(home);
    fs.writeFileSync(path.join(copilotDir(home), 'gcloud-dir'), `${gcloudDir}\n`);
    fs.writeFileSync(path.join(copilotDir(home), 'node-path'), `${process.execPath}\n`);
    openStore(path.join(copilotDir(home), 'store.db')).close(); // so that a test can look at the lease
  }
  // A gcloud that hangs outlives the program that asked it: end it here,
  // before the scratch folder goes away.
  s.onCleanup(() => {
    if (!hang || !fs.existsSync(ran)) return;
    for (const pid of fs.readFileSync(ran, 'utf8').split('\n').filter(Boolean)) {
      try {
        process.kill(Number(pid), 'SIGKILL');
      } catch {
        // it ended
      }
    }
  });
  let look = null;
  s.onCleanup(() => look?.close());
  const holder = () => {
    if (!look) {
      look = openStore(path.join(copilotDir(home), 'store.db'));
    }
    return leaseHolder(look);
  };
  return {
    s, home, holder, env: { HOME: home, PATH: empty },
    gcloudRan: () => fs.existsSync(ran),
  };
}

// The program, as the worker starts it; killed when the test ends.
function run(t, w) {
  const child = spawn(process.execPath, [PROGRAM], { stdio: ['pipe', 'ignore', 'pipe'], cwd: path.dirname(PROGRAM), env: w.env });
  const p = { child, stderr: '' };
  child.stdin.on('error', () => {});
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (d) => { p.stderr += d; });
  child.stderr.on('error', () => {});
  p.ended = new Promise((resolve) => {
    child.once('error', (error) => resolve({ error }));
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
  w.s.onCleanup(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await p.ended;
  });
  return p;
}

async function holdsLease(w, p) {
  const early = p.ended.then((how) => { throw new Error(`the program ended early: ${JSON.stringify(how)}; stderr: ${p.stderr}`); });
  early.catch(() => {});
  return Promise.race([waitFor(() => w.holder(), { timeoutMs: LONG, what: 'the program to take the lease' }), early]);
}

async function exitsClean(w, p, what) {
  const from = performance.now();
  assert.deepEqual(await within(p.ended, LONG, `the exit after ${what}`), { code: 0, signal: null }, `stderr: ${p.stderr}`);
  const took = performance.now() - from;
  assert.ok(took < EXIT_MS, `within 5 s after ${what} (${Math.round(took)} ms)`);
  assert.equal(w.holder(), null, `the lease is free after ${what}`);
}

test('the program takes the lease and asks the gcloud of gcloud-dir for a token; when standard input ends it gives the lease back and exits 0', T, async (t) => {
  const w = setUp(t);
  const p = run(t, w);
  await holdsLease(w, p);
  await waitFor(() => w.gcloudRan(), { timeoutMs: LONG, what: 'gcloud to be asked (PATH has none)' });
  await waitFor(() => p.stderr.includes('\n'), { timeoutMs: LONG, what: 'the failure on standard error' });
  assert.equal(p.child.exitCode, null, 'a failing gcloud does not end it');
  p.child.stdin.end();
  await exitsClean(w, p, 'the end of standard input');
});

test('SIGTERM ends the program the same way', T, async (t) => {
  const w = setUp(t);
  const p = run(t, w);
  await holdsLease(w, p);
  p.child.kill('SIGTERM');
  await exitsClean(w, p, 'SIGTERM');
});

test('a gcloud that hangs does not hold the program back', T, async (t) => {
  const w = setUp(t, { hang: true });
  const p = run(t, w);
  await holdsLease(w, p);
  await waitFor(() => w.gcloudRan(), { timeoutMs: LONG, what: 'gcloud to hang' });
  p.child.stdin.end();
  await exitsClean(w, p, 'the end of standard input');
});

test('standard input that has ended before the program is up ends it too', T, async (t) => {
  const w = setUp(t);
  const p = run(t, w);
  p.child.stdin.end();
  assert.deepEqual(await within(p.ended, LONG, 'the exit'), { code: 0, signal: null }, `stderr: ${p.stderr}`);
  assert.equal(w.holder(), null, 'no lease is left');
});

test('the worker is gone, both pipes closed: a log line that nobody reads does not end the program before the lease is given back', T, async (t) => {
  const w = setUp(t);
  const p = run(t, w);
  p.child.stderr.destroy(); // the first failing gcloud is logged after this
  await holdsLease(w, p);
  await waitFor(() => w.gcloudRan(), { timeoutMs: LONG, what: 'gcloud to be asked' });
  await sleep(500); // an absence: the failure is logged meanwhile
  assert.equal(p.child.exitCode, null, 'it still runs');
  p.child.stdin.end();
  await exitsClean(w, p, 'the end of standard input');
});

test('not set up (an empty home, or only one of the two files): it exits 0 at once, with standard input still open, and creates nothing', T, async (t) => {
  for (const missing of ['both', 'config.json', 'identity.json']) {
    await t.test(`${missing} missing`, async (st) => {
      const w = setUp(st, { identity: missing !== 'both' });
      if (missing !== 'both') fs.rmSync(path.join(copilotDir(w.home), missing));
      const before = treeOf(w.home);
      const p = run(st, w);
      assert.deepEqual(await within(p.ended, LONG, 'the exit'), { code: 0, signal: null }, `stderr: ${p.stderr}`);
      assert.deepEqual(treeOf(w.home), before, 'home unchanged');
      assert.equal(w.gcloudRan(), false);
    });
  }
});

test('Copilot removed while the program runs: it exits 0 by itself, with standard input still open, and does not make the files again', T, async (t) => {
  const w = setUp(t);
  const p = run(t, w);
  await holdsLease(w, p);
  fs.rmSync(path.join(copilotDir(w.home), 'config.json'));
  fs.rmSync(path.join(copilotDir(w.home), 'identity.json'));
  assert.deepEqual(await within(p.ended, 40_000, 'the exit'), { code: 0, signal: null }, `stderr: ${p.stderr}`);
  assert.equal(w.holder(), null, 'the lease is free');
  for (const file of ['config.json', 'identity.json']) assert.equal(fs.existsSync(path.join(copilotDir(w.home), file)), false, file);
});

// The worker on its real defaults, but every child gets the scratch home: the
// worker itself passes no HOME, because in Orca it is the owner's.
test('the worker runs the real program: it takes Copilot\'s lease, though Orca itself is not set up, and stop() gives it back', T, async (t) => {
  const w = setUp(t);
  fs.mkdirSync(path.join(w.home, '.copilot'));
  fs.writeFileSync(path.join(w.home, '.copilot', 'settings.json'), JSON.stringify({ enabledPlugins: { 'heyfleet@heyfleet': true } }));
  const started = [];
  const logs = [];
  const worker = startWorker({
    host: { call: async () => ({}) },
    home: w.home,
    spawn: (file, args, options) => {
      const child = spawn(file, args, { ...options, env: w.env });
      const ended = new Promise((resolve) => child.once('close', (code, signal) => resolve({ code, signal })));
      const settled = new Promise((resolve) => {
        child.once('close', resolve);
        child.once('error', () => { if (!child.pid) resolve(); });
      });
      started.push({ file, args, child, ended, settled });
      return child;
    },
    log: (line) => logs.push(line),
  });
  w.s.onCleanup(async () => {
    try {
      await worker.stop();
    } finally {
      for (const { child, settled } of started) {
        if (child.pid && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        await settled;
      }
    }
  });
  await waitFor(() => w.holder(), { timeoutMs: LONG, what: `the lease; log: ${JSON.stringify(logs)}` });
  assert.deepEqual(started.map(({ file, args }) => [file, args]), [[process.execPath, [PROGRAM]]], 'one child, on Copilot\'s own node-path');
  await waitFor(() => logs.some((line) => !line.includes('--harness orca')), { timeoutMs: LONG, what: 'a line of the child in the log' });
  await within(worker.stop(), 10_000, 'stop()');
  assert.deepEqual(await within(started[0].ended, 1000, 'the program\'s end'), { code: 0, signal: null });
  assert.equal(w.holder(), null, 'the lease is free');
  assert.equal(started.length, 1);
});

// The set-up under a running child is
// replaced between two looks of the worker. Its own checks see nothing: the
// settings are the same and the files are there.
test('another set-up under the running program: the old store\'s lease is given back and a new program holds the lease of the new store, or works for the new identity', T, async (t) => {
  const cases = [
    ['the folder moved aside, the same identity and settings, a fresh store', (w, dir) => {
      const aside = `${dir}.aside`;
      fs.renameSync(dir, aside);
      fs.mkdirSync(dir, { mode: 0o700 });
      for (const file of ['identity.json', 'config.json', 'gcloud-dir', 'node-path']) fs.copyFileSync(path.join(aside, file), path.join(dir, file));
      openStore(path.join(dir, 'store.db')).close();
      return path.join(aside, 'store.db');
    }],
    ['another identity, the same settings and store', (w, dir) => {
      const seeds = { v: 1, id: hex(C.id), xwingSeed: hex(C.xwingSeed), ed25519Seed: hex(C.ed25519Seed), mldsaSeed: hex(C.mldsaSeed) };
      fs.writeFileSync(path.join(dir, 'identity.json.new'), `${JSON.stringify(seeds)}\n`, { mode: 0o600 });
      fs.renameSync(path.join(dir, 'identity.json.new'), path.join(dir, 'identity.json'));
      return null;
    }],
  ];
  for (const [what, replaceSetUp] of cases) {
    await t.test(what, async (st) => {
      const w = setUp(st);
      const dir = copilotDir(w.home);
      fs.mkdirSync(path.join(w.home, '.copilot'));
      fs.writeFileSync(path.join(w.home, '.copilot', 'settings.json'), JSON.stringify({ enabledPlugins: { 'heyfleet@heyfleet': true } }));
      const started = [];
      const worker = startWorker({
        host: { call: async () => ({}) },
        home: w.home,
        copilotEveryMs: 40,
        restartMs: 100,
        spawn: (file, args, options) => {
          const child = spawn(file, args, { ...options, env: w.env });
          const ended = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
          const settled = new Promise((resolve) => {
            child.once('exit', resolve);
            child.once('close', resolve);
            child.once('error', () => { if (!child.pid) resolve(); });
          });
          started.push({ child, ended, settled });
          return child;
        },
        log: () => {},
      });
      w.s.onCleanup(async () => {
        try {
          await worker.stop();
        } finally {
          for (const { child, settled } of started) {
            if (child.pid && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
            await settled;
          }
        }
      });
      // A connection for each look: the file at this path may be another one.
      const holderOf = (file) => {
        const store = openStore(file);
        try {
          return leaseHolder(store);
        } finally {
          store.close();
        }
      };
      const file = path.join(dir, 'store.db');
      const first = await waitFor(() => holderOf(file), { timeoutMs: LONG, what: 'the first program to take the lease' });

      const oldStore = replaceSetUp(w, dir);
      assert.deepEqual(await within(started[0].ended, LONG, 'the end of the first program'), { code: 0, signal: null });
      if (oldStore) assert.equal(holderOf(oldStore), null, 'the old store\'s lease is given back');
      const second = await waitFor(() => holderOf(file), { timeoutMs: LONG, what: 'the new program to take the lease' });
      assert.notEqual(second, first, 'another holder');
      await sleep(400); // an absence: about ten looks
      assert.equal(started.length, 2, 'one new program');
      assert.equal(holderOf(file), second, 'which keeps the lease');
      await within(worker.stop(), 10_000, 'stop()');
      assert.equal(holderOf(file), null);
    });
  }
});
