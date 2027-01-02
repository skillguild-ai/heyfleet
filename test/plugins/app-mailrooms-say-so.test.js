// Tests of what the three mailrooms that run without a tool server write to
// their logs when something fails: Orca's (plugins/orca/bin/mailroom.js),
// Copilot's in the Orca plugin (plugins/orca/bin/copilot.js) and Antigravity's
// (plugins/antigravity/sidecars/mailroom/main.js).
//
// Written by another author than the code, from the requirement (spec
// message-delivery "A mailroom that fails says so once") and the interface: one
// line for each new problem, not for each try, with the program's own
// beginning, words that hold nothing private, and heyfleet doctor for that app.
//
// The failures are real: an HTTP server that refuses, damaged files, a trigger
// in store.db. Google is else the in-memory fake, and `send`, `ready`,
// `checkChat` and `sendMessage` are stand-ins, so no app is reached.
// What each does when a message of a pull fails is in
// message-failure-one-line.test.js.
//
// Time (2027-01-01): each test puts Date, setTimeout, setInterval,
// AbortSignal.timeout and performance.now on one clock that only the test
// moves, before any home, lease or mailroom starts. Calls on the wire to the
// local refusing server and the fake orca shell child are waited for as real
// I/O without moving the test's clock. The per-test timeout is only a safety
// limit.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { idText, isFriend } from '../../core/friends.js';
import { startOrcaMailroom } from '../../plugins/orca/bin/mailroom.js';
import { startCopilotMailroom } from '../../plugins/orca/bin/copilot.js';
import { startAntigravityMailroom } from '../../plugins/antigravity/sidecars/mailroom/main.js';
import { A, C, NOW, ACCOUNT_B, DAY, HOUR, addOnly, certs as goodCerts, makeMessage, makeToken, mid, storeCardOf } from '../core/helpers/messages.js';
import { APP_NAME, FORBIDDEN_CLI } from '../core/helpers/not-set-up.js';
import { repoRoot, scratch, waitFor } from '../core/helpers/procs.js';
import { pullsOut, watch } from '../core/fixtures/held-watch.js';
import { FAST, KQ_ID, HOME_S, TOKENS, botHome, fakeOrca, fakeOrcaBin, makeBotFolder, ownChat, psOf, terminals } from './orca/helpers.js';
import { ACCOUNT, BROKEN_WRITE, INBOX, NOTICE, QUOTE, TOKEN, appHome, assertNothingPrivate, brokenCerts, countBrokenCommits } from './app-home.js';

const T = { timeout: 60_000 };
const EMPTY_WAIT_MS = 10; // matches appHome's fakeGoogle emptyWaitMs
const CLOSE_LIMIT_MS = 200;
const TRIES = 6;
const DIRECTORY = `dir-${idText(A.id)}`;
// Fast loops; a living holder keeps its lease, however slow the machine is.
const STEADY = { ...FAST, takeoverMs: 600_000, renewMs: 1000 };
const POSIX = process.platform === 'win32' ? 'the fake orca is a shell script' : false;

// Real timers, captured before any test puts timers on its own clock.
const realSetImmediate = setImmediate;
const realSetTimeout = setTimeout;
const turn = () => new Promise((resolve) => realSetImmediate(resolve));
const realPause = () => new Promise((resolve) => realSetTimeout(resolve, 1));
const realWork = (done, what) =>
  waitFor(done, { timeoutMs: 30_000, what, pause: realPause }).catch((error) => assert.fail(error.message));

// fetch reads setTimeout and clearTimeout from globalThis and may keep timers
// across tests; ignore clear calls for timers that this clock did not create
// so a stale undici clearTimeout never cancels a later test's mock timer
// (2027-01-01).
function clearOwnTimersOnly() {
  const mocked = { setTimeout, setInterval, clearTimeout, clearInterval };
  const own = new WeakSet();
  for (const [set, clear] of [['setTimeout', 'clearTimeout'], ['setInterval', 'clearInterval']]) {
    globalThis[set] = (...args) => {
      const timer = mocked[set](...args);
      own.add(timer);
      return timer;
    };
    globalThis[clear] = (timer) => {
      if (own.has(timer)) mocked[clear](timer);
    };
  }
  return () => Object.assign(globalThis, mocked);
}

// One held clock for a test: Date, setTimeout, setInterval, AbortSignal.timeout
// and performance.now move only when the test moves them, pausing while real
// local HTTP or child process I/O (`wire > 0`) is in flight.
function ownClock(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval', 'AbortSignal.timeout'], now: NOW });
  syncBuiltinESMExports();
  const restoreOwn = clearOwnTimersOnly();
  t.mock.method(performance, 'now', () => Date.now());
  t.after(() => {
    restoreOwn();
    t.mock.timers.reset();
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  const clock = {
    wire: 0,
    async settle() {
      do {
        if (clock.wire !== 0) await realWork(() => clock.wire === 0, 'in-flight local I/O');
        for (let i = 0; i < 4; i += 1) {
          t.mock.timers.tick(0);
          await turn();
        }
      } while (clock.wire !== 0);
    },
    async runDue() {
      t.mock.timers.tick(0);
      await clock.settle();
    },
    async advance(ms) {
      for (let i = 0; i < ms; i += 1) {
        t.mock.timers.tick(1);
        await clock.settle();
      }
    },
    async until(done, what, limitMs = 5000) {
      await clock.settle();
      for (let i = 0; i < limitMs && !done(); i += 1) await clock.advance(1);
      assert.ok(done(), `${what}: not within ${limitMs} ms of the test's clock`);
    },
    async finish(promise, what, limitMs = 5000) {
      let settled = false;
      const result = Promise.resolve(promise);
      const mark = () => { settled = true; };
      result.then(mark, mark);
      await clock.until(() => settled, what, limitMs);
      return result;
    },
  };
  return clock;
}

function onTheWire(client, clock) {
  const counted = (op) => async (...args) => {
    clock.wire += 1;
    try {
      return await client[op](...args);
    } finally {
      clock.wire -= 1;
    }
  };
  return Object.fromEntries(['publish', 'pull', 'acknowledge', 'seek'].map((op) => [op, counted(op)]));
}

// ---------------------------------------------------------------- the programs

// core: the plugin whose copy of core the program uses. start gives the
// program's own handle; wakes, when given, are the answers of its last step.
const PROGRAMS = {
  Orca: {
    from: 'heyfleet mailroom', harness: 'orca', core: 'orca', chat: 'orca-home:kq',
    start: (options) =>
      startOrcaMailroom({
        orcaBin: '/nonexistent/orca', orca: fakeOrca().orca, openTerminal: async () => { throw new Error('no terminal'); }, closeTerminal: async () => {}, ...options,
      }),
    // Orca wakes a chat with a mail, which the fake orca takes: then the notice is read.
    waking(t, s, w) {
      const kq = makeBotFolder(w.home, 'kq', KQ_ID);
      const { orca } = fakeOrca({ ps: psOf([botHome(kq.path, 'kq', [ownChat(HOME_S)])]) });
      const { bin } = fakeOrcaBin(path.join(s.dir, 'fake-orca'), { stdout: `${JSON.stringify({ ok: true, result: { messageId: 'mail-1' } })}\n` });
      const { opened, closed, openTerminal, closeTerminal } = terminals(s);
      const waitedOpenTerminal = async (args) => {
        w.clock.wire += 1;
        try {
          const res = await openTerminal(args);
          const match = /mv '([^']+)\.tmp' '([^']+)'/.exec(args.command);
          if (match) {
            const exitFile = match[2];
            await realWork(() => fs.existsSync(exitFile), 'fake orca terminal command to finish');
          }
          return res;
        } finally {
          w.clock.wire -= 1;
        }
      };
      const waitedCloseTerminal = async (id) => {
        w.clock.wire += 1;
        try {
          return await closeTerminal(id);
        } finally {
          w.clock.wire -= 1;
        }
      };
      return {
        options: { orca, orcaBin: bin, openTerminal: waitedOpenTerminal, closeTerminal: waitedCloseTerminal },
        opened: () => opened.length,
        woken: () => closed.length,
      };
    },
  },
  'Copilot in the Orca plugin': {
    from: 'heyfleet Copilot mailroom', harness: 'copilot', core: 'orca', chat: 'chat-1',
    start: (options) => startCopilotMailroom({ send: async () => true, ready: async () => true, ...options }),
    waking() {
      let woken = 0;
      return { options: { send: async () => { woken += 1; return true; } }, woken: () => woken };
    },
  },
  Antigravity: {
    from: 'heyfleet antigravity mailroom', harness: 'antigravity', core: 'antigravity', chat: 'chat-1',
    start: (options) =>
      startAntigravityMailroom({ env: {}, checkChat: async () => ({ status: 'open', runState: 'IDLE' }), sendMessage: async () => true, ...options }),
    waking() {
      let woken = 0;
      return { options: { sendMessage: async () => { woken += 1; return true; } }, woken: () => woken };
    },
  },
};
const APP = { Orca: 'Orca', Antigravity: 'Antigravity' };

function assertProblemLine(line, program, text, what = 'the mailroom has a problem') {
  assert.equal(typeof line, 'string');
  assert.ok(line.startsWith(`${program.from}: ${what}: ${text}.`), line);
  const app = APP_NAME[program.harness] ?? program.harness;
  assert.ok(line.includes(app), `names ${app}: ${line}`);
  assert.match(line, /\bask\s+(?:your|their)\s+agent\b.*\bcheck\s+Heyfleet'?s?\s+status\b/i, line);
  assert.doesNotMatch(line, FORBIDDEN_CLI, `no CLI command: ${line}`);
}

function assertProblemLines(lines, program, expected) {
  assert.equal(lines.length, expected.length, `expected ${expected.length} line(s), got:\n${lines.join('\n')}`);
  const remaining = [...lines];
  for (const [text, what = 'the mailroom has a problem'] of expected) {
    const idx = remaining.findIndex((l) => l.startsWith(`${program.from}: ${what}: ${text}.`));
    assert.ok(idx >= 0, `expected line for "${what}: ${text}" in:\n${lines.join('\n')}`);
    const [matched] = remaining.splice(idx, 1);
    assertProblemLine(matched, program, text, what);
  }
}

// Tracks open DatabaseSync connections under `dir` so a failed teardown can
// close leaked scratch handles before folder removal (2027-01-01). Never
// called on a clean teardown, keeping omitted product closes visible.
function trackScratchDbs(s, dir) {
  const root = path.resolve(dir) + path.sep;
  const D = DatabaseSync.prototype;
  const origExec = D.exec;
  const origPrepare = D.prepare;
  const dbs = new Set();
  const note = (db) => {
    if (!db || !db.isOpen) return;
    let loc;
    try {
      loc = db.location();
    } catch {
      return;
    }
    if (typeof loc === 'string' && loc !== '' && path.resolve(loc).startsWith(root)) dbs.add(db);
  };
  D.exec = function exec(...args) {
    note(this);
    return origExec.apply(this, args);
  };
  D.prepare = function prepare(...args) {
    note(this);
    return origPrepare.apply(this, args);
  };
  s.onCleanup(() => {
    D.exec = origExec;
    D.prepare = origPrepare;
  });
  return () => {
    for (const db of dbs) {
      if (!db.isOpen) continue;
      try {
        if (db.isTransaction) origExec.call(db, 'ROLLBACK');
      } catch {
        // best-effort rollback before closing
      }
      try {
        db.close();
      } catch {
        // best-effort close
      }
    }
  };
}

function formatRejection(reason) {
  if (reason instanceof Error) return reason.stack || reason.message;
  try {
    return typeof reason === 'string' ? JSON.stringify(reason) : String(reason);
  } catch {
    return Object.prototype.toString.call(reason);
  }
}

// Awaits shutdown settlement on the held clock and fails by assertion on any
// rejection (including falsy reasons) while preserving the rejection details
// (2027-01-01).
async function assertShutdownFulfilled(clock, promise, what, limitMs) {
  let settled = false;
  let rejected = false;
  let reason;
  let value;
  Promise.resolve(promise).then(
    (v) => {
      value = v;
      settled = true;
    },
    (r) => {
      rejected = true;
      reason = r;
      settled = true;
    },
  );
  await clock.runDue();
  await clock.until(() => settled, what, limitMs);
  if (rejected) {
    assert.fail(`${what}: rejected unexpectedly (${formatRejection(reason)})`);
  }
  return value;
}

function world(t, program) {
  const s = scratch(t, 'say-so-');
  const clock = ownClock(t);
  const forceCloseScratchDbs = trackScratchDbs(s, s.dir);
  const w = appHome(s, program.harness);
  return { s, clock, forceCloseScratchDbs, ...w, file: (name) => path.join(w.dir, name) };
}

// Runs the program over the home, gives body what it logs, and stops it on the
// test's clock with a tight stop bound and a post-stop silence check.
async function run(program, w, options, body) {
  const { wired = false, ...startOptions } = options;
  const lines = [];
  const pubsub = startOptions.pubsub ?? w.google.client('mailroom');
  const outMs = wired ? () => 0 : pullsOut(pubsub, EMPTY_WAIT_MS);
  let asks = 0;
  for (const op of ['publish', 'pull', 'acknowledge', 'seek']) {
    if (typeof pubsub[op] !== 'function') continue;
    const orig = pubsub[op].bind(pubsub);
    pubsub[op] = (...args) => {
      asks += 1;
      return orig(...args);
    };
  }
  const running = await program.start({ home: w.home, tokens: TOKENS, certs: goodCerts, wakeEveryMs: 20, mailroom: STEADY, log: (line) => lines.push(line), ...startOptions, pubsub });
  let bodyError = null;
  try {
    await body({ running, mailroom: running.mailroom, lines, pubsub, outMs });
  } catch (error) {
    bodyError = error;
    throw error;
  } finally {
    let settleError = null;
    if (!bodyError) {
      try {
        await w.clock.settle();
      } catch (error) {
        settleError = error;
      }
    }
    const asksAtStop = asks;
    try {
      await assertShutdownFulfilled(w.clock, running.stop(), 'mailroom stop', Math.max(outMs(), CLOSE_LIMIT_MS));
      if (!bodyError && !settleError) {
        await watch(w.clock, 100, () => {
          assert.equal(asks, asksAtStop, 'no Google call after stop');
        });
      }
    } catch (stopError) {
      w.forceCloseScratchDbs();
      if (!bodyError && !settleError) throw stopError;
    }
    if (bodyError) w.forceCloseScratchDbs();
    if (!bodyError && settleError) {
      w.forceCloseScratchDbs();
      throw settleError;
    }
  }
  for (const line of lines) {
    assert.equal(typeof line, 'string');
    assert.ok(!line.includes('\n'), `one line each: ${JSON.stringify(line)}`);
    assertNothingPrivate(line, w.home);
  }
}

const active = (clock, mailroom) => clock.until(() => mailroom.state === 'active', 'the mailroom to run', 5000);
const pullsAgain = async (clock, one) => {
  await active(clock, one.mailroom);
  const before = one.pubsub.pulls;
  await clock.until(() => one.pubsub.pulls > before + 2, 'the mailroom to pull again', 5000);
};

// How often this process read a file so far: each try of a mailroom reads the
// damaged file again.
function countReads(t, file) {
  const read = fs.readFileSync;
  let count = 0;
  t.mock.method(fs, 'readFileSync', function readFileSync(...args) {
    if (args[0] === file) count += 1;
    return read.apply(this, args);
  });
  return () => count;
}

async function several(clock, reads, what) {
  const before = reads();
  await clock.until(() => reads() >= before + 2 * TRIES, what, 10_000);
}

// ---------------------------------------------------------------- the mailroom

// Google's own server: it refuses each pull, with an answer that quotes what
// no line may show.
async function refusingGoogle(t, core, clock) {
  const { createPubSub } = await import(pathToFileURL(path.join(repoRoot, 'plugins', core, 'core', 'pubsub.js')).href);
  const pulls = new Map();
  const web = http.createServer((request, response) => {
    request.resume();
    request.on('end', () => {
      const pulled = /\/subscriptions\/([^/:]+):pull$/.exec(request.url);
      if (pulled) pulls.set(pulled[1], (pulls.get(pulled[1]) ?? 0) + 1);
      response.writeHead(pulled ? 403 : 200, { 'content-type': 'application/json' });
      response.end(JSON.stringify(pulled ? { error: { message: `${QUOTE} ${request.headers.authorization}` } } : { messageIds: ['1'] }));
    });
  });
  await new Promise((resolve) => web.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => {
    web.close(resolve);
    web.closeAllConnections();
  }));
  const tokens = { accessToken: async () => TOKEN };
  const raw = createPubSub({
    project: 'heyfleet-test',
    account: ACCOUNT,
    tokens,
    endpoint: `http://127.0.0.1:${web.address().port}`,
    timeoutSignal: () => new AbortController().signal,
  });
  return {
    pubsub: onTheWire(raw, clock),
    tries: (name) => pulls.get(name) ?? 0,
  };
}

// Sequential: mock timers belong to the whole process, and mocked backoff runs in milliseconds.
describe('Google refuses the pulls', () => {
  for (const [name, program] of Object.entries(PROGRAMS)) {
    test(`${name}: one line for each subscription over several tries`, T, async (t) => {
      const w = world(t, program);
      const google = await refusingGoogle(t, program.core, w.clock);
      await run(program, w, { pubsub: google.pubsub, wired: true }, async ({ lines }) => {
        await w.clock.until(() => [INBOX, DIRECTORY].every((sub) => google.tries(sub) >= 3), 'three refused pulls of each subscription', 10_000);
        assertProblemLines(lines, program, [DIRECTORY, INBOX].map((sub) => [`pull ${sub}: HTTP 403 PERMISSION_DENIED`]));
      });
    });

    test(`${name}: pulls that fail with an error that quotes a notice: one line with its kind`, T, async (t) => {
      const w = world(t, program);
      let tries = 0;
      const pubsub = w.google.client('mailroom', {
        pull(sub) {
          if (sub !== INBOX) return null;
          tries += 1;
          return new RangeError(`bad answer: ${QUOTE}`);
        },
      });
      await run(program, w, { pubsub }, async ({ lines }) => {
        await w.clock.until(() => tries >= 3, 'a third failed pull', 10_000);
        assertProblemLines(lines, program, [['RangeError']]);
      });
    });
  }
});

for (const [name, program] of Object.entries(PROGRAMS)) {
  describe(`${name}: the mailroom fails`, () => {
    test('identity.json is damaged while it runs: one line without the folder; it runs again after the repair', T, async (t) => {
      const w = world(t, program);
      const whole = fs.readFileSync(w.file('identity.json'));
      const reads = countReads(t, w.file('identity.json'));
      await run(program, w, {}, async (one) => {
        await active(w.clock, one.mailroom);
        fs.writeFileSync(w.file('identity.json'), `{ "xwingSeed": "${QUOTE}`);
        await several(w.clock, reads, 'several looks at identity.json');
        assertProblemLines(one.lines, program, [['identity.json is damaged or cannot be read']]);
        fs.writeFileSync(w.file('identity.json'), whole);
        await pullsAgain(w.clock, one);
        assert.equal(one.lines.length, 1, one.lines.join('\n'));
      });
    });

    test("a waiting hello whose check needs Google's public keys, in each turn: one line; the friendship is made after the repair", T, async (t) => {
      const w = world(t, program);
      const now = Date.now();
      addOnly(w.store, C, { now: now - DAY });
      const down = await brokenCerts(program.core, w.home);
      const hello = makeMessage({
        kind: 'hello', from: C, id: mid(0x55), created: now - 1000, expires: now + HOUR,
        token: (signed) => makeToken({ signed, email: ACCOUNT_B, iatMs: now - 1000, expMs: now + HOUR }),
      });
      await w.google.client('sender').publish('messages', [{ data: hello.pulled.data, attributes: hello.pulled.attributes }]);
      await run(program, w, { certs: down.certs }, async ({ lines }) => {
        const waiting = () => w.store.db.prepare('SELECT kind FROM pending WHERE message_id = ?').get(hello.idHex)?.kind;
        await w.clock.until(() => waiting() === 'waiting-hello', 'the hello to wait for its card', 5000);
        storeCardOf(w.store, C, { now: now - DAY });
        await w.clock.until(() => down.tries() >= TRIES, 'several failed checks', 5000);
        assertProblemLines(lines, program, [["could not fetch Google's certs: no connection"]]);
        down.repair();
        await w.clock.until(() => isFriend(w.store, C.id), 'the friendship after the repair', 5000);
        assert.equal(lines.length, 1, lines.join('\n'));
      });
    });

    test('config.json is damaged for several tries: one line; it stays up and runs again after the repair', T, async (t) => {
      const w = world(t, program);
      const whole = fs.readFileSync(w.file('config.json'));
      const reads = countReads(t, w.file('config.json'));
      await run(program, w, {}, async (one) => {
        await active(w.clock, one.mailroom);
        fs.writeFileSync(w.file('config.json'), `{ "account": "${ACCOUNT}", ${NOTICE}`);
        await w.clock.until(() => one.mailroom.state === 'standby', 'the mailroom to stand still', 5000);
        await several(w.clock, reads, 'several looks at config.json');
        assertProblemLines(one.lines, program, [['config.json could not be read or is not valid JSON']]);
        fs.writeFileSync(w.file('config.json'), whole);
        await pullsAgain(w.clock, one);
        assert.equal(one.lines.length, 1, one.lines.join('\n'));
      });
    });
  });

  // ---------------------------------------------------------------- the waker

  describe(`${name}: waking chats`, { skip: name === 'Orca' && POSIX }, () => {
    test('each round fails: one line over many rounds; the chat is woken after the repair', T, async (t) => {
      const w = world(t, program);
      await w.chatWithNotice(program.chat, 1);
      w.breakWrites('attempts');
      const { options, woken, opened = woken } = program.waking(t, w.s, w);
      await run(program, w, options, async ({ mailroom, lines }) => {
        const failed = countBrokenCommits(mailroom.lease);
        await w.clock.until(() => failed() >= 10, 'ten failed rounds', 5000);
        assert.equal(opened(), 0, 'set-up: no wake went out');
        assert.equal(woken(), 0, 'set-up: no wake went out');
        assertProblemLines(lines, program, [[BROKEN_WRITE, 'waking chats failed']]);
        w.repairWrites('attempts');
        await w.clock.until(() => woken() === 1, 'the wake after the repair', 5000);
        await w.clock.settle();
        assert.equal(lines.length, 1, lines.join('\n'));
      });
    });

    test('the mailroom fails for the same reason: a line of its own', T, async (t) => {
      const w = world(t, program);
      await w.chatWithNotice(program.chat, 1);
      w.breakWrites('attempts');
      w.breakWrites('messages');
      await w.publish(2);
      const { options } = program.waking(t, w.s, w);
      await run(program, w, options, async ({ lines }) => {
        await w.clock.until(() => lines.some((line) => line.includes('the mailroom')) && lines.some((line) => line.includes('waking')), 'both lines', 5000);
        assertProblemLines(lines, program, [[BROKEN_WRITE], [BROKEN_WRITE, 'waking chats failed']]);
        await watch(w.clock, 60, () => {
          assertProblemLines(lines, program, [[BROKEN_WRITE], [BROKEN_WRITE, 'waking chats failed']]);
        });
      });
    });
  });
}

for (const [name, app] of Object.entries(APP)) {
  const program = PROGRAMS[name];
  describe(`${name}: changed settings, and a caller's own onError`, () => {
    test('setup changed the address: one line over several tries, with what changed and what to do', T, async (t) => {
      const w = world(t, program);
      const reads = countReads(t, w.file('config.json'));
      await run(program, w, {}, async ({ mailroom, lines }) => {
        await active(w.clock, mailroom);
        const config = JSON.parse(fs.readFileSync(w.file('config.json'), 'utf8'));
        fs.writeFileSync(w.file('config.json'), JSON.stringify({ ...config, machine: 'mac-new' }));
        await w.clock.until(() => mailroom.state === 'standby', 'the mailroom to stop', 5000);
        await several(w.clock, reads, 'several looks at config.json');
        assertProblemLines(lines, program, [[`config.json changed address (machine); quit ${app} and open it again to restart it`]]);
        assert.ok(!lines[0].includes('mac-new'), 'no value');
      });
    });

    test('with mailroom.onError, each failed round of waking gives it the raw error, and nothing is logged', T, async (t) => {
      const w = world(t, program);
      await w.chatWithNotice(program.chat, 1);
      w.breakWrites('attempts');
      const errors = [];
      const { options } = program.waking(t, w.s, w);
      await run(program, w, { ...options, mailroom: { ...STEADY, onError: (error) => errors.push(error) } }, async ({ lines }) => {
        await w.clock.until(() => errors.length >= TRIES, `${TRIES} errors`, 5000);
        for (const error of errors) {
          assert.equal(error.code, 'ERR_SQLITE_ERROR');
          assert.equal(error.message, QUOTE, 'the error itself, with its own text');
        }
        assert.deepEqual(lines, []);
      });
    });

    test('with mailroom.onError, it gets each raw error of config.json, and nothing is logged', T, async (t) => {
      const w = world(t, program);
      const errors = [];
      await run(program, w, { mailroom: { ...STEADY, onError: (error) => errors.push(error) } }, async ({ mailroom, lines }) => {
        await active(w.clock, mailroom);
        fs.writeFileSync(w.file('config.json'), '{');
        await w.clock.until(() => errors.length >= TRIES, `${TRIES} errors`, 5000);
        for (const error of errors) assert.equal(error.code, 'HEYFLEET_CONFIG_UNREADABLE');
        assert.deepEqual(lines, []);
      });
    });
  });
}

// ---------------------------------------------------------------- one wake that fails

// These lines are about one chat or notice; they are no problem of a round.
describe('a single wake that fails keeps its own line', () => {
  const ID = '01'.repeat(16); // of the notice
  for (const [what, name, options, line] of [
    ['no terminal', 'Orca', {}, `heyfleet: notice ${ID} for kq not delivered as Orca mail (failed); it stays unread for the bot's inbox action`],
    ['refused', 'Copilot in the Orca plugin', { send: async () => false }, 'heyfleet: wake for kq not sent to chat chat-1; its notices stay unread for the next session start or inbox'],
    ['no clear answer', 'Copilot in the Orca plugin', { send: async () => 'unknown' }, 'heyfleet: wake for kq in chat chat-1 may not have been sent; its notices stay unread for inbox'],
    ['refused', 'Antigravity', { sendMessage: async () => false }, 'heyfleet: wake for kq not delivered to chat chat-1; the hint shows at its next turn'],
    ['no clear answer', 'Antigravity', { sendMessage: async () => 'unknown' }, 'heyfleet: wake for kq in chat chat-1 may not have been delivered; its notices stay unread for inbox'],
    ['a closed chat', 'Antigravity', { checkChat: async () => ({ status: 'gone' }) }, 'heyfleet: chat chat-1 is gone or closed; no wake for kq'],
    ['a chat that cannot be checked', 'Antigravity', { checkChat: async () => ({ status: 'error', reason: 'http 500' }) }, 'heyfleet: could not check chat chat-1 (http 500); no wake for kq; the hint shows at its next turn'],
  ]) {
    test(`${name}, ${what}`, T, async (t) => {
      const program = PROGRAMS[name];
      const w = world(t, program);
      await w.chatWithNotice(program.chat, 1);
      let more = {};
      if (name === 'Orca') {
        const kq = makeBotFolder(w.home, 'kq', KQ_ID);
        more = { orca: fakeOrca({ ps: psOf([botHome(kq.path, 'kq', [ownChat(HOME_S)])]) }).orca };
      }
      await run(program, w, { ...more, ...options }, async ({ mailroom, lines }) => {
        await w.clock.until(() => lines.length > 0, 'the line', 5000);
        const db = mailroom.lease.store.db;
        const { prepare } = db;
        let rounds = 0;
        t.mock.method(db, 'prepare', function (sql) {
          if (sql.startsWith('SELECT chat_id FROM chats ORDER BY')) rounds += 1;
          return prepare.call(this, sql);
        });
        await watch(w.clock, 200, () => {
          assert.deepEqual(lines, [line]);
        });
        assert.ok(rounds >= 8, `waker rounds ran across 200 ms: ${rounds}`);
      });
    });
  }
});

// ---------------------------------------------------------------- Copilot's own end

describe('Copilot in the Orca plugin: other settings, or none, end it without a line', () => {
  const program = PROGRAMS['Copilot in the Orca plugin'];
  const closes = (clock, running) => assertShutdownFulfilled(clock, running.closed, 'the mailroom to end', 5000);
  for (const [what, change] of [
    ['a changed address', (w) => fs.writeFileSync(w.file('config.json'), JSON.stringify({ ...JSON.parse(fs.readFileSync(w.file('config.json'), 'utf8')), machine: 'mac-new' }))],
    ['config.json gone', (w) => fs.rmSync(w.file('config.json'))],
    ['identity.json gone', (w) => fs.rmSync(w.file('identity.json'))],
  ]) {
    test(what, T, async (t) => {
      const w = world(t, program);
      await run(program, w, {}, async ({ running, mailroom, lines }) => {
        await active(w.clock, mailroom);
        change(w);
        await closes(w.clock, running);
        assert.deepEqual(lines, []);
      });
    });
  }

  // The mailroom's own loops sleep here, so only the waker can notice.
  test('the set-up is gone and a round of waking fails first', T, async (t) => {
    const w = world(t, program);
    await w.chatWithNotice(program.chat, 1);
    w.breakWrites('attempts');
    let appRuns = false;
    const asleep = { ...STEADY, pollMs: 600_000, retryMs: 600_000, minEmptyGapMs: 600_000 };
    await run(program, w, { ready: async () => appRuns, mailroom: asleep }, async ({ running, mailroom, lines, pubsub, outMs }) => {
      await active(w.clock, mailroom);
      await w.clock.until(() => pubsub.pulls >= 2, 'the first pull of each subscription', 5000);
      await w.clock.until(() => outMs() === 0, 'the two empty pulls to finish', CLOSE_LIMIT_MS);
      fs.rmSync(w.file('config.json'));
      appRuns = true;
      await closes(w.clock, running);
      assert.deepEqual(lines, []);
    });
  });
});

// ---------------------------------------------------------------- Antigravity's later start

describe('Antigravity: set up only after its start, and it cannot start with that', () => {
  const program = PROGRAMS.Antigravity;
  const assertNotYet = (line) => {
    assert.equal(typeof line, 'string');
    assert.ok(line.startsWith('heyfleet antigravity mailroom: '), line);
    assert.match(line, /\bnot set up\b/i, line);
    assert.doesNotMatch(line, FORBIDDEN_CLI, `not-set-up log must not name a CLI command: ${line}`);
  };

  // Each: damages the set-up, and gives its repair.
  const damageFile = (name, text) => (w) => {
    const whole = fs.readFileSync(w.file(name));
    fs.writeFileSync(w.file(name), text);
    return () => fs.writeFileSync(w.file(name), whole);
  };
  const FAULTS = [
    ['identity.json is damaged', damageFile('identity.json', `{ "xwingSeed": "${QUOTE}`), 'identity.json is damaged or cannot be read'],
    ['store.db is no database', (w) => {
      w.store.close();
      for (const end of ['-wal', '-shm']) fs.rmSync(w.file(`store.db${end}`), { force: true });
      return damageFile('store.db', QUOTE.repeat(20))(w);
    }, 'store.db: file is not a database'],
    // Which words name it is open; what it quotes may not come through.
    ['config.json is no JSON', damageFile('config.json', `{ "account": "${ACCOUNT}", ${NOTICE}`), null],
  ];

  // Not set up at the start; `body` runs once the damaged set-up is there and
  // was tried several times.
  async function later(t, damage, options, body) {
    const w = world(t, program);
    const repair = damage(w);
    fs.renameSync(w.file('config.json'), w.file('later.json'));
    const reads = countReads(t, w.file('config.json'));
    await run(program, w, { setupPollMs: 20, ...options }, async ({ running, lines }) => {
      assert.equal(running.ready, false, 'set-up: it waits');
      assert.equal(lines.length, 1, JSON.stringify(lines));
      assertNotYet(lines[0]);
      fs.renameSync(w.file('later.json'), w.file('config.json'));
      await several(w.clock, reads, 'several tries to start');
      await body({ running, lines });
      repair();
      await w.clock.until(() => running.ready && running.mailroom.state === 'active', 'the start after the repair', 5000);
      await body({ running, lines });
    });
  }

  for (const [what, damage, expectedText] of FAULTS) {
    test(`${what}: one line over several tries; the mailroom starts after the repair`, T, async (t) => {
      await later(t, damage, {}, async ({ lines }) => {
        assert.equal(lines.length, 2, `one more line, got:\n${lines.join('\n')}`);
        if (expectedText !== null) assertProblemLine(lines[1], program, expectedText);
        assert.ok(lines[1].startsWith(`${program.from}: the mailroom has a problem: `), lines[1]);
        assert.ok(lines[1].includes('Antigravity'), lines[1]);
        assert.match(lines[1], /\bask\s+(?:your|their)\s+agent\b.*\bcheck\s+Heyfleet'?s?\s+status\b/i, lines[1]);
        assert.doesNotMatch(lines[1], FORBIDDEN_CLI, lines[1]);
      });
    });
  }

  test('with mailroom.onError, it gets the raw error of each try, and nothing more is logged', T, async (t) => {
    const errors = [];
    await later(t, FAULTS[0][1], { mailroom: { ...STEADY, onError: (error) => errors.push(error) } }, async ({ lines }) => {
      assert.ok(errors.length >= 2, `each try: ${errors.length}`);
      for (const error of errors) assert.equal(error.code, 'HEYFLEET_IDENTITY');
      assert.equal(lines.length, 1, JSON.stringify(lines));
      assertNotYet(lines[0]);
    });
  });

  test('the very first try still rejects', T, async (t) => {
    const w = world(t, program);
    fs.writeFileSync(w.file('identity.json'), '{');
    const lines = [];
    await assert.rejects(program.start({ home: w.home, pubsub: w.google.client('mailroom'), tokens: TOKENS, certs: goodCerts, log: (line) => lines.push(line) }), { code: 'HEYFLEET_IDENTITY' });
    assert.deepEqual(lines, []);
  });
});
