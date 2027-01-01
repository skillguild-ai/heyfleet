// Tests of a Google login that ran out, the tool server
// (core/tool-server.js): its log lines,
// and that every chat's server says it, whichever process runs the mailroom.
//
// Requirement: spec message-delivery "A Google login that ran out is shown"
//   (scenarios "Login ran out overnight", "Login works again" and "Another
//   process runs the mailroom").
//
// Tool servers in process, on one scratch home, over MCP streams, with the
// in-memory Google behind a gate. The last test runs the real program with a
// stand-in for gcloud on its PATH; it never gets a token, so it asks Google
// nothing.
//
// Time (2027-01-01): no real time decides a result here. Until then these
// tests slept on the real clock and waited through the real pauses after
// failed tries. Now each test puts Date, setTimeout, setInterval and
// performance.now on one clock that only it moves, before any store or server
// exists, and moves it one millisecond at a time. "X happens at N ms", counted
// from the start, means: not at any millisecond before N, and there at N. "X
// does not happen" is checked at every millisecond of a span, next to
// something that did happen in that span. The real program gets such a clock
// of its own, from a module that the test preloads into it. A reply, a
// message or an exit is waited for as an event; the only real time left is the
// safety bound of such a wait (a monotonic clock and a count of looks,
// helpers/procs.js waitFor) and the limit of each test.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { startToolServer } from '../../core/tool-server.js';
import { loadOrCreateIdentity } from '../../core/identity.js';
import { openStore } from '../../core/store.js';
import { scratch, repoRoot, waitFor } from './helpers/procs.js';
import { NOW, certs } from './helpers/messages.js';
import { idText } from './helpers/peers.js';
import { fakeGoogle } from './helpers/google.js';
import { mcpStreams, mcpClient } from './helpers/mcp-client.js';
import {
  PROBLEM, ENDED, STARTED, STEADY, NO_TOKENS, ACCOUNT, MARKER, loginKey, gated, standInGcloud,
} from './helpers/login-issue173.js';

// Only a safety limit: a run that it stops has no result.
const T = { timeout: 180_000 };
const SEND = { from: 'kq-a', reply_to: 'owner/mac-a/claude-code/kq-a', to: 'owner/mac-b/codex/kq', body: 'hello' };
const NOT_FRIENDS = 'not sent: not friends yet';
const NO_INBOX = 'this chat has no name, so it has no inbox';

// How long the fake Google holds an empty pull, and so how long a server may
// take to close while one is in flight.
const EMPTY_WAIT_MS = 10;
// Beyond any pause that a server of these tests can have pending.
const LONG_AFTER_MS = 60_000;

// The real timers, kept before a test puts the timers on its own clock.
const realSetImmediate = setImmediate;
const realSetTimeout = setTimeout;
const turn = () => new Promise((resolve) => realSetImmediate(resolve));
const realPause = () => new Promise((resolve) => realSetTimeout(resolve, 1));

// Waits for a real event. The bound only stops a hang.
const realEvent = (done, what) =>
  waitFor(done, { timeoutMs: 30_000, what, pause: realPause }).catch((error) => assert.fail(error.message));

// What `promise` gives, waited for without moving any clock.
async function reply(promise, what) {
  let out = null;
  promise.then((value) => { out = { value }; }, (error) => { out = { error }; });
  await realEvent(() => out !== null, what);
  if (out.error) throw out.error;
  return out.value;
}

// Puts Date, setTimeout, setInterval and performance.now of this process on a
// clock that only the test moves.
function ownClock(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: NOW });
  syncBuiltinESMExports(); // the product's named imports from node:timers/promises too
  t.mock.method(performance, 'now', () => Date.now());
  const clock = {
    now: () => Date.now() - NOW, // ms that the test has moved the clock
    // Lets all that is due run, without moving the clock.
    async settle() {
      for (let i = 0; i < 4; i += 1) {
        t.mock.timers.tick(0);
        await turn();
      }
    },
    // Moves the clock by ms, one millisecond at a time; after each one, when all
    // that it started has run, calls each().
    async advance(ms, each = () => {}) {
      for (let i = 0; i < ms; i += 1) {
        t.mock.timers.tick(1);
        await clock.settle();
        each();
      }
    },
    // done() becomes true at `at` ms, and at no millisecond before; each() is
    // called at every one before.
    async happensAt(at, done, what, each = () => {}) {
      const notYet = () => {
        assert.equal(Boolean(done()), false, `${what}: already at ${clock.now()} ms, due at ${at} ms`);
        each();
      };
      await clock.settle();
      assert.ok(clock.now() < at, `${what}: the clock is at ${clock.now()} ms, not before ${at} ms`);
      notYet();
      await clock.advance(at - 1 - clock.now(), notYet);
      await clock.advance(1);
      assert.equal(Boolean(done()), true, `${what}: not there at ${at} ms`);
    },
    // Moves the clock by at most ms until `promise` settles; gives its value.
    async within(promise, ms, what) {
      let out = null;
      promise.then((value) => { out = { value }; }, (error) => { out = { error }; });
      await clock.settle();
      for (let i = 0; i < ms && !out; i += 1) await clock.advance(1);
      assert.ok(out, `${what} did not finish within ${ms} ms of the clock`);
      if (out.error) throw out.error;
      return out.value;
    },
  };
  return clock;
}

function world(t) {
  const clock = ownClock(t);
  const s = scratch(t, 'issue173-server-');
  const servers = [];
  const stores = [];
  // Ends every server on the test's clock, and checks that none pulls later.
  s.onCleanup(async () => {
    try {
      await clock.within(Promise.all(servers.map((x) => x.end())), EMPTY_WAIT_MS, 'the end of the servers');
      const pulls = () => servers.map((x) => x.pubsub.count('pull'));
      const atEnd = pulls();
      await clock.advance(50, () => assert.deepEqual(pulls(), atEnd, 'an ended server pulls no more'));
      t.mock.timers.tick(LONG_AFTER_MS);
      await clock.settle();
      assert.deepEqual(pulls(), atEnd, 'an ended server pulls no more, however late');
    } finally {
      for (const store of stores) store.close();
      t.mock.timers.reset();
      syncBuiltinESMExports();
    }
  });
  const home = path.join(s.dir, 'home');
  const dir = path.join(home, '.heyfleet', 'claude-code');
  const id = idText(loadOrCreateIdentity(dir).id);
  const config = { v: 1, harness: 'claude-code', person: 'owner', machine: 'mac-a', project: 'heyfleet-test', account: ACCOUNT, robot: null };
  fs.writeFileSync(path.join(dir, 'config.json'), `${JSON.stringify(config)}\n`);
  const google = fakeGoogle({ emptyWaitMs: EMPTY_WAIT_MS });
  google.addSubscription(`inbox-${id}`);
  google.addSubscription(`dir-${id}`);
  const start = async ({ gate = () => false, mailroom = {} } = {}) => {
    const { input, output } = mcpStreams();
    const client = mcpClient(input, output, { timeoutMs: null });
    const log = [];
    const pubsub = gated(google.client('server'), gate);
    const server = await reply(startToolServer({
      harness: 'claude-code', home, input, output, pubsub, tokens: NO_TOKENS, certs,
      stderr: { write: (text) => log.push(text) },
      mailroom: { ...STEADY, loginTries: 2, ...mailroom },
    }), 'the tool server to start');
    const one = {
      server, client, log, pubsub,
      // Resolves when the server has closed; on the test's clock, see clock.within.
      end: () => {
        client.end();
        return server.closed;
      },
    };
    servers.push(one);
    await reply(client.initialize(), 'initialize');
    await clock.settle();
    return one;
  };
  return { clock, s, stores, home, dir, id, start };
}

// What `send` and `inbox` answer in a chat of this server.
async function answers(client) {
  const send = await reply(client.call('send', SEND), 'send');
  const inbox = await reply(client.call('inbox'), 'inbox');
  assert.equal(send.isError, true, 'the send was refused, as ever');
  assert.equal(inbox.isError, false);
  return [send.content[0].text, inbox.content[0].text];
}
const USUAL = [NOT_FRIENDS, NO_INBOX];
const FAILED = [`${NOT_FRIENDS}\n${PROBLEM}`, `${PROBLEM}\n\n${NO_INBOX}`];

// How much of its clock the real program may still take to end, once its server
// is done: a few ms, far below the 5 s after which it ends in any case.
const EXIT_WITHIN_MS = 10;

// Preloaded into the real program. Its Date, setTimeout, setInterval and
// performance.now run on a clock that only the test moves, over the IPC
// channel; each answer tells the pauses that the program has asked for, and
// what it has written on standard error. What a run of gcloud answers is handed
// on only when the test moves the clock, after what is due then has run: so
// which calls share one run does not depend on how fast that run was. A run has
// no deadline on the real clock, and one that a signal ended is told; one that
// is left when the program ends is counted and then killed.
//
// When its standard input has ended and all that is due has run, its clock
// standing still, it tells how many database connections are open and how many
// runs of gcloud are unfinished; at its end it leaves the same in
// program-end.json, since it may end before a message of it has gone
// (2027-01-01).
const PROGRAM_CLOCK = `
import childProcess from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { mock } from 'node:test';
import timers from 'node:timers/promises';

const realSetImmediate = setImmediate;
const realSetTimeout = setTimeout;
const turn = () => new Promise((resolve) => realSetImmediate(resolve));
const realPause = () => new Promise((resolve) => realSetTimeout(resolve, 1));
const start = Date.now();
mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: start });
mock.method(performance, 'now', () => Date.now());

const pauses = [];
const pause = timers.setTimeout;
timers.setTimeout = (ms, ...rest) => {
  pauses.push(ms);
  return pause(ms, ...rest);
};

let running = 0;
const done = [];
const runs = new Set();
const signalled = [];
const execFile = childProcess.execFile;
childProcess.execFile = (file, args, options, callback) => {
  running += 1;
  const run = execFile(file, args, { ...options, timeout: 0 }, (...answer) => {
    running -= 1;
    done.push(() => callback(...answer));
  });
  runs.add(run);
  run.once('exit', (code, signal) => {
    runs.delete(run);
    if (signal) signalled.push(signal);
  });
  return run;
};
syncBuiltinESMExports();

const connections = new Set();
for (const name of ['exec', 'prepare']) {
  const use = DatabaseSync.prototype[name];
  DatabaseSync.prototype[name] = function (...args) {
    connections.add(this);
    return use.apply(this, args);
  };
}
const state = () => ({ at: Date.now() - start, open: [...connections].filter((db) => db.isOpen).length, signalled, unfinished: running });

let written = '';
const write = process.stderr.write.bind(process.stderr);
process.stderr.write = (text, ...rest) => {
  written += text;
  return write(text, ...rest);
};

// Lets all that is due run, gcloud too, without moving the clock.
async function settle() {
  for (;;) {
    for (let i = 0; i < 4; i += 1) {
      mock.timers.tick(0);
      await turn();
    }
    while (running > 0) await realPause();
    if (done.length === 0) return;
    done.shift()();
  }
}

process.on('message', async ({ to, end }) => {
  if (end) process.exit(1); // the test is over and the program is still there
  await settle();
  while (Date.now() - start < to) {
    mock.timers.tick(1);
    await settle();
  }
  process.send({ ...state(), pauses, written });
});
process.stdin.once('end', () => realSetImmediate(async () => {
  await settle();
  process.send({ stood: state() });
}));
process.once('disconnect', () => process.exit(1)); // the test itself is gone
process.on('exit', () => {
  const left = state(); // before the kill: what the program leaves unfinished
  for (const run of runs) run.kill('SIGKILL');
  fs.writeFileSync(new URL('./program-end.json', import.meta.url), JSON.stringify(left));
});
`;

// One test at a time: the mock clock belongs to the whole process.
describe('a Google login that ran out: the tool server', () => {
  test('one line on stderr when the failure starts and one when it ends; send and inbox say it in between, also in another chat\'s server', T, async (t) => {
    const w = world(t);
    let out = true;
    const one = await w.start({ gate: () => out });
    assert.equal(one.server.mailroom.state, 'active', 'the server runs the mailroom');
    const two = await w.start(); // another chat's server: it waits for the lease
    assert.deepEqual(await answers(two.client), USUAL);
    const inboxPulls = () => one.pubsub.count('pull', `inbox-${w.id}`);
    await w.clock.happensAt(1000, () => one.log.length > 0, 'the line at the start');
    assert.deepEqual(await answers(one.client), FAILED);
    assert.deepEqual(await answers(two.client), FAILED);
    assert.ok(!(await reply(two.client.text('whoami'), 'whoami')).includes(PROBLEM), 'whoami stays as it is');
    await w.clock.happensAt(3000, () => inboxPulls() >= 3, 'a third failed try');
    assert.deepEqual(one.log, [`heyfleet tool server: ${STARTED}\n`]);
    out = false;
    await w.clock.happensAt(7000, () => one.log.length > 1, 'the line at the end');
    const both = [`heyfleet tool server: ${STARTED}\n`, `heyfleet tool server: ${ENDED}\n`];
    const pulls = inboxPulls();
    await w.clock.advance(200, () => assert.deepEqual(one.log, both));
    assert.ok(inboxPulls() > pulls, 'the pulls went on');
    assert.deepEqual(one.log, both);
    assert.deepEqual(await answers(one.client), USUAL);
    assert.deepEqual(await answers(two.client), USUAL);
    assert.deepEqual(two.log, [], 'the server without the mailroom logs nothing');
    assert.equal(two.pubsub.tries.length, 0);
    assert.deepEqual(one.client.checkOnlyJsonLines(), [], 'only MCP on standard output');
  });

  test('after the server that saw the login fail has ended, a new chat\'s server still says it', T, async (t) => {
    const w = world(t);
    const one = await w.start({ gate: () => true });
    await w.clock.happensAt(1000, () => one.log.length > 0, 'the line at the start');
    await w.clock.within(one.end(), EMPTY_WAIT_MS, 'the end of the server');
    // Someone else holds the lease from here on, so the new server never runs
    // the mailroom itself.
    const store = openStore(path.join(w.dir, 'store.db'));
    w.stores.push(store);
    store.db.prepare(`UPDATE lease SET holder = 'someone else', heartbeat = ?`).run(Date.now());
    const two = await w.start();
    assert.deepEqual(await answers(two.client), FAILED);
    assert.equal(two.server.mailroom.state, 'standby');
    assert.equal(two.pubsub.tries.length, 0, 'it never asks Google');
    assert.notEqual(loginKey(store), null);
  });

  test('a caller\'s own mailroom.onLogin gets both calls, and stderr gets no line', T, async (t) => {
    const w = world(t);
    let out = true;
    const told = [];
    const one = await w.start({ gate: () => out, mailroom: { onLogin: (...args) => told.push(args) } });
    const noLine = () => assert.deepEqual(one.log, []);
    await w.clock.happensAt(1000, () => told.length > 0, 'the start', noLine);
    out = false;
    await w.clock.happensAt(3000, () => told.length > 1, 'the end', noLine);
    assert.deepEqual(told, [[PROBLEM, STARTED], [null, ENDED]]);
    assert.deepEqual(one.log, []);
  });

  test('the real program with a gcloud that prints the account and fails: after about 15 s one line on standard error, and send and inbox say it; nothing gcloud printed gets out', {
    timeout: 90_000,
    skip: process.platform === 'win32' ? 'the stand-in for gcloud is a shell script' : false,
  }, async (t) => {
    const w = world(t);
    const gcloud = standInGcloud(w.s.dir, 'fail');
    const preload = path.join(w.s.dir, 'program-clock.mjs');
    fs.writeFileSync(preload, PROGRAM_CLOCK);
    const program = path.join(repoRoot, 'core', 'tool-server.js');
    const child = spawn(process.execPath, ['--import', pathToFileURL(preload).href, program, '--harness', 'claude-code', '--home', w.home], {
      cwd: w.s.dir,
      env: { HOME: w.home, PATH: `${gcloud.bin}${path.delimiter}/usr/bin${path.delimiter}/bin` },
      stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
    });
    let exit = null; // set once the process has ended and its pipes are read
    const closed = new Promise((resolve) => child.once('close', (code, signal) => {
      exit = { code, signal };
      resolve();
    }));
    t.after(async () => {
      // A program that is still there is told to end, and so ends its runs of
      // gcloud (see PROGRAM_CLOCK); one that does not is killed.
      if (child.connected) child.send({ end: true }, () => {});
      await realEvent(() => exit !== null, 'the end of the program').catch(() => {});
      child.kill('SIGKILL');
      await closed;
    });
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', (text) => { stderr += text; });

    // Moves the program's clock to `to` ms after its start, and says what it
    // told then. Its standard error comes by another pipe, so the test waits
    // until it has all that the program says it wrote.
    const moveTo = async (to) => {
      let told = null;
      child.once('message', (message) => { told = message; });
      child.send({ to }, () => {}); // a program that has ended shows below
      await realEvent(() => told !== null || exit !== null, `the program's clock at ${to} ms`);
      assert.ok(told, `the program ended (code ${exit?.code}): ${stderr}`);
      assert.deepEqual(told.signalled, [], 'a signal ended a run of gcloud: that is no login outcome');
      assert.equal(told.at, to);
      await realEvent(() => stderr.length >= told.written.length, 'its standard error');
      assert.equal(stderr, told.written);
      return told;
    };
    // The inbox and the directory each ask for the same pause after a failed try.
    const both = (...ms) => ms.flatMap((pause) => [pause, pause]);
    const line = `heyfleet tool server: ${STARTED}\n`;

    const client = mcpClient(child.stdin, child.stdout, { timeoutMs: null });
    await reply(client.initialize(), 'initialize');
    await moveTo(0);
    assert.deepEqual(await answers(client), USUAL, 'nothing yet');

    const before = await moveTo(14_999);
    assert.equal(before.written, '', 'no line after four failed tries');
    assert.deepEqual(before.pauses, both(1000, 2000, 4000, 8000), 'the fifth try is due after 15 s of pauses');
    assert.equal(gcloud.runs().length, 4);
    assert.deepEqual(await answers(client), USUAL);

    await moveTo(15_000);
    assert.equal(stderr, line, 'one line at the fifth failed try');
    assert.equal(gcloud.runs().length, 5, `gcloud ran ${gcloud.runs().length} times`);
    assert.deepEqual(await answers(client), FAILED);

    // A sixth failed try, 16 s later, gives no second line.
    assert.deepEqual((await moveTo(30_999)).pauses, both(1000, 2000, 4000, 8000, 16_000));
    assert.equal(gcloud.runs().length, 5);
    assert.deepEqual((await moveTo(31_000)).pauses, both(1000, 2000, 4000, 8000, 16_000, 32_000));
    assert.equal(gcloud.runs().length, 6, 'the sixth try');
    assert.equal(stderr, line);

    // The end of its input ends it. Its server is done with its clock standing
    // still: the mailroom has stopped and then the store is closed, so that no
    // database connection is open. The process may then take EXIT_WITHIN_MS of
    // its clock to end.
    const programEnd = () => {
      const file = path.join(w.s.dir, 'program-end.json');
      return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
    };
    let stood = null;
    child.on('message', (message) => { stood = message.stood ?? stood; });
    client.end();
    await realEvent(() => stood !== null || exit !== null, 'the end of its input');
    assert.deepEqual(stood ?? programEnd(), { at: 31_000, open: 0, signalled: [], unfinished: 0 }, 'the server is done, with the clock standing still');
    if (exit === null) {
      let moved = false; // it answers only if it is still there at that time
      child.once('message', () => { moved = true; });
      child.send({ to: 31_000 + EXIT_WITHIN_MS }, () => {});
      await realEvent(() => moved || exit !== null, 'the exit');
    }
    assert.ok(exit, `the program did not end within ${EXIT_WITHIN_MS} ms of its clock`);
    assert.deepEqual(exit, { code: 0, signal: null });
    assert.deepEqual(programEnd()?.signalled, []);
    assert.equal(programEnd()?.unfinished, 0, 'the program ended with no run of gcloud left to kill');
    assert.equal(stderr, line);
    assert.ok(!client.raw.includes(MARKER) && !stderr.includes(MARKER), 'nothing gcloud printed');
    assert.ok(!stderr.includes(ACCOUNT), 'no account in the log');
    assert.deepEqual(client.checkOnlyJsonLines(), [], 'only MCP on standard output');
  });
});
