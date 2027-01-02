// Tests of the Copilot plugin's tool server while the GitHub Copilot app is
// still starting: plugins/copilot/scripts/server.js startCopilotToolServer and
// main.
//
// Requirement: a wake waits until the app has run for 20 seconds. On
// 2026-12-25 a notice came while the app was closed. The app opened, this
// server started within three seconds and ran `github session send` at once;
// the app cancelled the message, but the command ended with exit 0, so the
// notice counted as announced and was not tried again. While the server waits
// it writes nothing for the wake: an attempt, a claim or a hold would keep the
// later wake from being sent.
//
// The store, the mailroom, the waker and the question for the app's age are the
// real ones, over the in-memory Google. No server here is given `ready`, so
// what counts is what the server asks by itself. No program runs: execFile is
// replaced before the server is loaded and answers for /bin/ps with an app
// whose age is counted from appStartedAt, and every other way to start one is
// refused by the spawn guard of server-helpers.js.
//
// Time (2027-01-01): each test holds the clock before anything under test
// starts (fixtures/held-clock.js), so timers, leases, app age and the fake
// Google's empty pulls move only when the test moves them. A wait is a bound in
// milliseconds of that clock, and an assertion when it runs out. Something that
// must not happen is checked after every millisecond of its span. The per-test
// timeout is only a safety limit.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { scratch } from '../../core/helpers/procs.js';
import { certs, MINUTE, NOW } from '../../core/helpers/messages.js';
import { mcpStreams, mcpClient } from '../../core/helpers/mcp-client.js';
import { heldClock } from '../../core/fixtures/held-clock.js';
import { pullsOut, watch } from '../../core/fixtures/held-watch.js';
import { TOKENS } from '../codex/helpers.js';
import { publish, wakeLine } from '../orca/copilot-helpers.js';
import { CHAT_1, appAncestry, copilotStore, setIdentity } from './helpers.js';
import { APP, sendRecorder, snapshot } from './waker-helpers.js';
import {
  NO_APP, STEADY, spawnAttempts, gateWith, copilotHome, googleFor,
  holdOf, loadServer, noticeState,
} from './server-helpers.js';

const T = { timeout: 60_000 };
const SECOND = 1000;
const EMPTY_WAIT_MS = 20;

// ------------------------------------------------------------ the stand-in for execFile

let appStartedAt = 0;
const runs = []; // [program, its arguments], in order
const psRuns = () => runs.filter(([file]) => file === '/bin/ps').length;
const sendRuns = () => runs.filter(([file, args]) => file === APP && args[1] === 'send');

const two = (n) => String(n).padStart(2, '0');
function psOutput() {
  const age = Math.floor((Date.now() - appStartedAt) / SECOND);
  return `12-03:04:05 /sbin/launchd\n      ${two(Math.floor(age / 60))}:${two(age % 60)} ${APP}\n`;
}

async function answer(file, args) {
  runs.push([file, args]);
  if (file === '/bin/ps') return { stdout: psOutput(), stderr: '' };
  if (file === APP && args[1] === 'send') return { stdout: '', stderr: '' };
  if (file === APP && args[1] === 'queue') return { stdout: '{"items":[]}', stderr: '' };
  throw new Error(`the tests start no program: ${file} ${args}`);
}
const execFileStandIn = (file, args, options, callback) => {
  answer(file, args).then(({ stdout, stderr }) => callback?.(null, stdout, stderr), (error) => callback?.(error, '', ''));
  return { kill() {}, on() {}, once() {} };
};
execFileStandIn[promisify.custom] = answer;
childProcess.execFile = execFileStandIn;
syncBuiltinESMExports();

// ------------------------------------------------------------ set-up

// CHAT_1 is kq, and Google holds a notice for it that came while the app was
// closed. The app started appAge ago.
async function world(t, { appAge }) {
  const s = scratch(t, 'app-start-');
  const clock = heldClock(t, NOW);
  const b = copilotHome(s);
  const google = googleFor(b);
  const ctx = copilotStore(s, b.home, { base: NOW - MINUTE });
  await setIdentity(ctx.store, CHAT_1, 'kq');
  ctx.lease.release();
  const [id] = await publish(google, [{ n: 1, toBot: 'kq', wake: true }], b.identity);
  appStartedAt = Date.now() - appAge;
  runs.length = 0;
  return { s, clock, b, google, ctx, store: ctx.store, id, home: b.home };
}

async function withHeldServers(clock, body) {
  const opened = [];
  const dbs = new Set();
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

  async function openWith(start, label, outMs = () => 0) {
    const { input, output } = mcpStreams();
    const client = mcpClient(input, output, { timeoutMs: null });
    const server = await start({ input, output });
    const entry = {
      server,
      client,
      label,
      outMs,
      closed: false,
      attempted: false,
      settled: false,
      close: null,
    };
    const markClosed = () => { entry.closed = true; };
    Promise.resolve(server.closed).then(markClosed, markClosed);
    let closing = null;
    const close = () => {
      entry.attempted = true;
      closing ??= (async () => {
        client.end();
        await clock.runDue();
        await clock.finish(server.closed, `${label}: closed`, outMs());
        assert.deepEqual(client.checkOnlyJsonLines(), [], `${label}: only MCP on the output`);
        assert.deepEqual(spawnAttempts.splice(0), [], `${label}: no program started`);
        entry.settled = true;
      })();
      return closing;
    };
    entry.close = close;
    opened.push(entry);
    return { server, client, close };
  }

  async function open({ home, google, label = 'copilot', ...options }) {
    const { startCopilotToolServer } = await loadServer();
    const recorder = sendRecorder(true);
    const gate = await gateWith(appAncestry);
    const pubsub = google.client(label);
    const outMs = pullsOut(pubsub, EMPTY_WAIT_MS);
    const one = await openWith(
      ({ input, output }) =>
        startCopilotToolServer({
          home, env: {}, gate, appExecutable: NO_APP, input, output, pubsub, tokens: TOKENS, certs,
          send: recorder.send, ready: async () => true, wakeEveryMs: 20, log: () => {}, mailroom: STEADY, ...options,
        }),
      label,
      outMs,
    );
    return { ...one, pubsub, sent: recorder.calls };
  }

  let done = false;
  try {
    await body(open, openWith);
    done = true;
  } finally {
    const problems = [];
    try {
      if (done) {
        for (const entry of opened) await entry.close().catch((error) => problems.push(error));
      }
      // On a failed body or failed close, close any server lease and SQLite
      // handle left open by a hung or delayed stop before scratch removes the
      // folder; green runs skip this so the product itself must close them
      // (2027-01-01).
      if (!done || problems.length > 0) {
        for (const entry of opened) {
          if (entry.settled) continue;
          try { entry.client.end(); } catch {}
          if (!entry.attempted && !entry.closed) {
            try {
              await clock.runDue();
              await clock.finish(entry.server.closed, `${entry.label}: cleanup close`, Math.min(200, Math.max(entry.outMs(), 200)));
            } catch {}
          }
          if (!entry.closed) {
            try { entry.server.mailroom?.lease?.release(); } catch {}
            try { entry.server.mailroom?.lease?.store?.close(); } catch {}
          }
        }
        for (const db of dbs) {
          try { if (db.isOpen) db.close(); } catch {}
        }
      }
    } finally {
      DatabaseSync.prototype.exec = origExec;
      DatabaseSync.prototype.prepare = origPrepare;
    }
    if (done && problems.length > 0) throw problems[0];
  }
}

// What a wake writes in the store.
function wakeRows(store) {
  const { attempts, announced } = snapshot(store);
  return { attempts, announced, hold: holdOf(store, CHAT_1) };
}
const NOTHING = { attempts: [], announced: [], hold: null };

// ============================================================ the wake waits

test('an app that is still starting: the notice is stored, but nothing is sent and nothing is written for the wake; once the app has run for 20 seconds the notice wakes its chat, exactly once', T, async (t) => {
  const w = await world(t, { appAge: 3 * SECOND });
  await withHeldServers(w.clock, async (open) => {
    const { sent } = await open({ home: w.home, google: w.google, ready: undefined });
    // Waits for the n-th question, then for ten rounds: an absence.
    const stillWaits = async (n, age, limitMs) => {
      await w.clock.until(() => psRuns() >= n || sent.length > 0, `the server to ask for the app's age, at ${age}`, limitMs);
      await watch(w.clock, 200, () => {
        assert.deepEqual(sent, [], `nothing is sent to an app of ${age}`);
        assert.deepEqual(wakeRows(w.store), NOTHING, `nothing is written for the wake at ${age}`);
        assert.equal(noticeState(w.store, w.id), 'unread', 'the mailroom stored the notice');
        assert.equal(psRuns(), n, 'a no is kept: not every round runs ps');
      });
    };
    await stillWaits(1, '3 s', 1000);
    await stillWaits(2, '13 s', 11_000);

    await w.clock.until(() => sent.length > 0, 'the wake, with an app of 23 s', 11_000);
    await watch(w.clock, 200, () => {
      assert.deepEqual(sent, [[CHAT_1, wakeLine('kq', 1)]]);
    });
    assert.equal(psRuns(), 3);
    const { attempts, announced, hold } = wakeRows(w.store);
    assert.deepEqual(attempts, [{ message_id: w.id, chat_id: CHAT_1, channel: 'send', count: 1 }]);
    assert.deepEqual(announced, [{ message_id: w.id, chat_id: CHAT_1 }]);
    assert.ok(hold, 'the wake\'s record is kept after its wake (since 2026-12-28 the row holds records, not a hold)');
  });
  assert.deepEqual(sendRuns(), [], 'only the server\'s own send was used');
});

test('an app of 19 seconds still waits for the 20-second mark, then wakes once after the next check', T, async (t) => {
  const w = await world(t, { appAge: 19 * SECOND });
  await withHeldServers(w.clock, async (open) => {
    const { sent } = await open({ home: w.home, google: w.google, ready: undefined });
    await w.clock.until(() => psRuns() >= 1 || sent.length > 0, "the server to ask for the app's age, at 19 s", 500);
    assert.equal(Math.floor((Date.now() - appStartedAt) / SECOND), 19, 'set-up: first ps ran at 19 s');
    await watch(w.clock, 200, () => {
      assert.deepEqual(sent, [], 'nothing is sent to an app of 19 s');
      assert.deepEqual(wakeRows(w.store), NOTHING, 'nothing is written for the wake at 19 s');
      assert.equal(noticeState(w.store, w.id), 'unread', 'the mailroom stored the notice');
      assert.equal(psRuns(), 1, 'a no is kept: not every round runs ps');
    });

    await w.clock.until(() => sent.length > 0, 'the wake, with an app of 29 s', 11_000);
    await watch(w.clock, 200, () => {
      assert.deepEqual(sent, [[CHAT_1, wakeLine('kq', 1)]]);
    });
    assert.equal(psRuns(), 2);
    const { attempts, announced, hold } = wakeRows(w.store);
    assert.deepEqual(attempts, [{ message_id: w.id, chat_id: CHAT_1, channel: 'send', count: 1 }]);
    assert.deepEqual(announced, [{ message_id: w.id, chat_id: CHAT_1 }]);
    assert.ok(hold, 'the wake\'s record is kept after its wake');
  });
  assert.deepEqual(sendRuns(), [], 'only the server\'s own send was used');
});

test('an app that has run for long: its age is asked once and the chat is woken in that same round', T, async (t) => {
  const w = await world(t, { appAge: 600 * SECOND });
  await withHeldServers(w.clock, async (open) => {
    const { sent } = await open({ home: w.home, google: w.google, ready: undefined });
    await w.clock.until(() => sent.length > 0, 'the wake', 200);
    assert.deepEqual(sent, [[CHAT_1, wakeLine('kq', 1)]]);
    assert.equal(psRuns(), 1, 'the first answer was enough');
  });
});

// ============================================================ the real start

test('main, as the app starts it: it asks ps for the app\'s age before the app\'s own command, sends nothing while the app is starting, and sends once the app has run for 20 seconds', T, async (t) => {
  const w = await world(t, { appAge: 3 * SECOND });
  const { main } = await loadServer();
  await withHeldServers(w.clock, async (_open, openWith) => {
    const pubsub = w.google.client('main');
    const outMs = pullsOut(pubsub, EMPTY_WAIT_MS);
    const { client } = await openWith(({ input, output }) => {
      const closed = main({
        home: w.home, env: {}, gate: () => true, input, output, makePubSub: () => pubsub, tokens: TOKENS, certs,
      });
      closed.catch(() => {}); // told by withHeldServers, which waits for it
      return { closed };
    }, 'main', outMs);
    await w.clock.finish(client.initialize(), 'main: initialize', 0);
    await w.clock.until(() => runs.length > 0, 'the first program', 2000);
    assert.deepEqual(runs, [['/bin/ps', ['-xww', '-o', 'etime=,args=']]], 'the first program is ps, and no other');
    assert.deepEqual(wakeRows(w.store), NOTHING, 'nothing is written for the wake');
    assert.equal(noticeState(w.store, w.id), 'unread', 'the mailroom stored the notice');

    await w.clock.until(() => psRuns() >= 2 || sendRuns().length > 0, 'the second ps check while still starting', 12_000);
    assert.equal(psRuns(), 2, 'second ps check ran after againMs');
    assert.deepEqual(sendRuns(), [], 'still nothing sent while app is under 20 s');
    assert.deepEqual(wakeRows(w.store), NOTHING, 'still nothing written for the wake');
    assert.equal(noticeState(w.store, w.id), 'unread', 'the notice stays unread');

    await w.clock.until(() => sendRuns().length > 0, 'the app\'s own send', 12_000);
    assert.deepEqual(sendRuns(), [[APP, ['session', 'send', CHAT_1, wakeLine('kq', 1)]]]);
    assert.equal(psRuns(), 3);
  });
});
