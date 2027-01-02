// Tests of the untold wake outcomes across the Codex mailroom's background
// process and the tool servers: the process keeps a row for each line it
// cannot write (plugins/codex/scripts/mailroom.js startCodexMailroom), and a
// tool server writes it through writeLine and deletes it
// (plugins/codex/scripts/server.js startCodexToolServer, options writeLine
// and untoldEveryMs).
// Requirement: openspec/changes/codex-mailroom-lives-with-the-app
//   (specs/harness-plugins/spec.md, scenario "A wake fails while no chat with
//   the plugin is loaded"; PRIVACY.md "A failed wake that the app was not told
//   about yet"), agreed by the maintainer on 2026-12-27.
//
// Written from the requirement and the public interface only, before the code.
// No network, no live app: a fake Google, the test tokens, stand-ins for the
// queue, `alive` and `lookUp`, no opener. Every home is a scratch folder
// under <repo>/.tmp.
//
// Time (2027-01-01): each test holds the clock before anything under test
// starts (fixtures/held-clock.js), so timers, leases and the fake Google's
// empty pulls move only when the test moves them. The per-test timeout is only
// a safety limit.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { claimMailroomProcess, startCodexMailroom } from '../../../plugins/codex/scripts/mailroom.js';
import { UNTOLD_PREFIX } from '../../../plugins/codex/scripts/untold.js';
import { startCodexToolServer } from '../../../plugins/codex/scripts/server.js';
import { scratch } from '../../core/helpers/procs.js';
import { certs, MINUTE, NOW } from '../../core/helpers/messages.js';
import { fakeGoogle } from '../../core/helpers/google.js';
import { mcpStreams, mcpClient } from '../../core/helpers/mcp-client.js';
import { heldClock } from '../../core/fixtures/held-clock.js';
import { pullsOut, watch } from '../../core/fixtures/held-watch.js';
import { APP_CODEX, FAST, TOKENS, makeHome, codexStore, setIdentity, queueRecorder } from './helpers.js';

const APP_PID = 4242;
const APP_LOOK = Object.freeze({ executable: APP_CODEX, args: [APP_CODEX, 'app-server'], startedAt: 'Sun Dec 27 09:00:00 2026' });
const SOON = 5000;
const EMPTY_WAIT_MS = 20;
const T = { timeout: 30_000 };
const NOT_QUEUED = (bot, chat) => `heyfleet: wake for ${bot} not queued to chat ${chat}; the hint shows at its next prompt`;
const UNKNOWN = (bot, chat) => `heyfleet: wake for ${bot} in chat ${chat} may not have been queued; its notices stay unread for inbox`;

const untoldRows = (store) => store.db
  .prepare(`SELECT key, value FROM state WHERE key LIKE '${UNTOLD_PREFIX}%' ORDER BY key`)
  .all()
  .map((row) => ({ key: row.key, value: JSON.parse(row.value) }));
const keyOf = (message, chat) => `${UNTOLD_PREFIX}${message}:${chat}`;
const putRow = (store, message, chat, value) => store.setState(keyOf(message, chat), JSON.stringify(value));

// A set-up Codex home on a held clock, chat-kq holding kq/home, notices
// seeded, no lease held. Tracks opened DatabaseSync handles so a failed body
// or close releases leases and closes SQLite handles before scratch removes
// the folder; clean runs skip forced closes so product close bugs stay visible
// (2027-01-01).
async function withWorld(t, { notices = [] } = {}, body) {
  const s = scratch(t, 'issue121-untold-srv-');
  const clock = heldClock(t, NOW);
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

  const opened = [];
  const register = (entry) => {
    entry.closed = false;
    entry.attempted = false;
    entry.settled = false;
    const markClosed = () => { entry.closed = true; };
    Promise.resolve(entry.done).then(markClosed, markClosed);
    opened.push(entry);
    return entry;
  };

  let done = false;
  let w;
  try {
    const b = makeHome(s, 'home', 'codex', { machine: 'mac-b', account: 'b-msg@example.com' });
    const google = fakeGoogle({ emptyWaitMs: EMPTY_WAIT_MS });
    google.addSubscription(`inbox-${b.id}`);
    google.addSubscription(`dir-${b.id}`);
    const base = Date.now() - MINUTE;
    const ctx = codexStore(s, b.home, { base });
    await setIdentity(ctx.store, 'chat-kq', 'kq');
    const seeded = notices.length > 0 ? await ctx.seed(notices, { now: base + 1000 }) : [];
    ctx.lease.release();

    // The background run, in this process, with a token claimed as a tool server does.
    const startProcess = async (options = {}) => {
      const pubsub = google.client('background');
      const outMs = pullsOut(pubsub, EMPTY_WAIT_MS);
      const handle = await startCodexMailroom({
        home: b.home, env: {}, appServerPid: APP_PID, token: claimMailroomProcess(ctx.store), lookUp: () => APP_LOOK, alive: () => true,
        watchEveryMs: 20, lookCloserMs: 30, renewMs: 50, pubsub, tokens: TOKENS, certs,
        queue: queueRecorder(true).queue, opener: null, wakeEveryMs: 20, mailroom: FAST,
        ...options,
      });
      let stopping = null;
      let stopPromise = null;
      const callStop = () => {
        if (!stopPromise) {
          try {
            stopPromise = Promise.resolve(handle.stop());
          } catch (error) {
            stopPromise = Promise.reject(error);
          }
          // Observe immediately so an already-rejected stop never triggers an
          // unhandled rejection while runDue() ticks (2027-01-01).
          stopPromise.catch(() => {});
        }
        return stopPromise;
      };
      const entry = register({
        label: 'background',
        done: handle.ended,
        outMs,
        forcePrep: () => { callStop(); },
        release: () => handle.mailroom?.lease?.release(),
        closeStore: () => handle.mailroom?.lease?.store?.close(),
        close: () => {
          entry.attempted = true;
          stopping ??= (async () => {
            const p = callStop();
            await clock.runDue();
            await clock.finish(p, 'a handle to stop', outMs());
            entry.settled = true;
          })();
          return stopping;
        },
      });
      return handle;
    };

    // Tracks a tool server started directly (for custom Pub/Sub wrappers).
    const trackServer = ({ server, client, outMs, label = 'tool-server', forcePrep = null }) => {
      let ended = null;
      const entry = register({
        label,
        done: server.closed,
        outMs,
        forcePrep: () => {
          forcePrep?.();
          client.end();
        },
        release: () => server.mailroom?.lease?.release(),
        closeStore: () => server.mailroom?.lease?.store?.close(),
        close: () => {
          entry.attempted = true;
          ended ??= (async () => {
            client.end();
            await clock.runDue();
            await clock.finish(server.closed, 'the tool server to close', outMs());
            entry.settled = true;
          })();
          return ended;
        },
      });
      return entry.close;
    };

    // A tool server, initialized; end() closes it (once).
    const toolServer = async (options = {}) => {
      const { input, output } = mcpStreams();
      const client = mcpClient(input, output, { timeoutMs: null });
      const pubsub = google.client('tool-server');
      const outMs = pullsOut(pubsub, EMPTY_WAIT_MS);
      const server = await startCodexToolServer({
        home: b.home, env: {}, parentExecutable: APP_CODEX, input, output, pubsub, tokens: TOKENS, certs,
        queue: queueRecorder(true).queue, wakeEveryMs: 20, log: () => {}, mailroom: FAST,
        ...options,
      });
      const end = trackServer({ server, client, outMs });
      const initPromise = client.initialize();
      initPromise.catch(() => {});
      await clock.finish(initPromise, 'tool server initialize', 10_000);
      return { client, server, end };
    };

    const stopAll = async () => {
      for (const entry of opened) await entry.close();
    };

    w = { s, clock, b, google, ctx, store: ctx.store, seeded, startProcess, toolServer, trackServer, stopAll };
    await body(w);
    done = true;
  } finally {
    const problems = [];
    try {
      if (done && w) {
        for (const entry of opened) await entry.close().catch((error) => problems.push(error));
      }
      // On a failed body or failed close, close any mailroom, lease, and SQLite
      // handle left open by a hung or delayed stop before scratch removes the
      // folder; green runs skip this so the product itself must close them
      // (2027-01-01).
      if (!done || problems.length > 0) {
        for (const entry of opened) {
          if (entry.settled) continue;
          try { entry.forcePrep?.(); } catch {}
          if (!entry.attempted && !entry.closed) {
            try {
              await clock.runDue();
              await clock.finish(entry.done, `${entry.label}: cleanup close`, Math.min(200, Math.max(entry.outMs(), 200)));
            } catch {}
          }
          if (!entry.closed) {
            try { entry.release?.(); } catch {}
            try { entry.closeStore?.(); } catch {}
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

// A writeLine stand-in: records each text; the calls numbered in failAt (1-based) throw.
function lines({ failAt = [] } = {}) {
  const texts = [];
  let calls = 0;
  return {
    texts,
    writeLine: (text) => {
      calls += 1;
      if (failAt.includes(calls)) throw new Error('EPIPE: the log is gone');
      texts.push(text);
    },
    get calls() { return calls; },
  };
}

// ============================================================ the background process keeps the rows

test('the background process keeps a row { kind: not-queued, at } for each notice of a failed wake, with no tool server, and still calls its log option', T, async (t) => {
  await withWorld(t, { notices: [{ n: 1, toBot: 'kq', wake: true, body: 'secret body 121' }, { n: 2, toBot: 'kq', wake: true, body: 'secret body 122' }] }, async (w) => {
    const logged = [];
    const q = queueRecorder(false);
    const before = Date.now();
    const handle = await w.startProcess({ queue: q.queue, log: (...args) => logged.push(args) });
    assert.equal(handle.running, true, 'set-up: the process runs');
    await w.clock.until(() => untoldRows(w.store).length === 2, 'two rows', SOON);
    const rows = untoldRows(w.store);
    assert.deepEqual(rows.map((r) => r.key).sort(), w.seeded.map((m) => keyOf(m.id, 'chat-kq')).sort());
    for (const { value } of rows) {
      assert.deepEqual(Object.keys(value).sort(), ['at', 'kind'], 'only the kind and the time');
      assert.equal(value.kind, 'not-queued');
      assert.ok(value.at >= before && value.at <= Date.now(), 'at is the time of the failure');
    }
    assert.ok(!JSON.stringify(rows).includes('secret body'), 'no notice text');
    await w.clock.until(() => logged.length >= 1, 'the log option to be called', SOON);
    assert.equal(logged[0][0], NOT_QUEUED('kq', 'chat-kq'), 'with the line');
  });
});

test('the background process keeps a row { kind: unknown, at } for an uncertain wake', T, async (t) => {
  await withWorld(t, { notices: [{ n: 1, toBot: 'kq', wake: true }] }, async (w) => {
    const handle = await w.startProcess({ queue: queueRecorder('unknown').queue });
    assert.equal(handle.running, true);
    await w.clock.until(() => untoldRows(w.store).length === 1, 'a row', SOON);
    const [row] = untoldRows(w.store);
    assert.equal(row.key, keyOf(w.seeded[0].id, 'chat-kq'));
    assert.equal(row.value.kind, 'unknown');
  });
});

test('a queued wake of the background process keeps no row', T, async (t) => {
  await withWorld(t, { notices: [{ n: 1, toBot: 'kq', wake: true }] }, async (w) => {
    const q = queueRecorder(true);
    await w.startProcess({ queue: q.queue });
    await w.clock.until(() => q.calls.length >= 1, 'the wake', SOON);
    await watch(w.clock, 200, () => {
      assert.deepEqual(untoldRows(w.store), [], 'a queued wake: no row');
    });
  });
});

test('a tool server\'s own waker writes its line to its log directly and keeps no row', T, async (t) => {
  await withWorld(t, { notices: [{ n: 1, toBot: 'kq', wake: true }] }, async (w) => {
    const logged = [];
    const out = lines();
    const ts = await w.toolServer({ queue: queueRecorder(false).queue, log: (...args) => logged.push(args), writeLine: out.writeLine, untoldEveryMs: 30 });
    await w.clock.until(() => ts.server.mailroom.state === 'active', 'the tool server to hold the lease', SOON);
    await w.clock.until(() => logged.some(([line]) => line === NOT_QUEUED('kq', 'chat-kq')), 'its own line', SOON);
    await watch(w.clock, 200, () => {
      assert.deepEqual(untoldRows(w.store), [], 'no row');
      assert.deepEqual(out.texts, [], 'nothing through writeLine');
    });
  });
});

// ============================================================ the tool server writes them

test('a row written before a tool server starts gives one line through writeLine at its start, and the row is gone', T, async (t) => {
  await withWorld(t, {}, async (w) => {
    const at = Date.now() - 1000; // one wake: both rows have one time
    putRow(w.store, 'a1'.repeat(16), 'chat-kq', { kind: 'not-queued', at });
    putRow(w.store, 'b2'.repeat(16), 'chat-kq', { kind: 'not-queued', at });
    const out = lines();
    await w.toolServer({ writeLine: out.writeLine }); // the default untoldEveryMs (5 s): only the call at the start
    await w.clock.until(() => out.texts.length >= 1, 'the line at the start', 1000);
    assert.deepEqual(out.texts, [`${NOT_QUEUED('kq', 'chat-kq')}\n`]);
    assert.deepEqual(untoldRows(w.store), [], 'the rows deleted');
  });
});

test('a row written while a tool server runs gives one line within about untoldEveryMs', T, async (t) => {
  await withWorld(t, {}, async (w) => {
    const out = lines();
    await w.toolServer({ writeLine: out.writeLine, untoldEveryMs: 50 });
    await w.clock.advance(100);
    putRow(w.store, 'a1'.repeat(16), 'chat-kq', { kind: 'unknown', at: Date.now() });
    await w.clock.until(() => out.texts.length >= 1, 'the line', 1000);
    await watch(w.clock, 200, () => {
      assert.deepEqual(out.texts, [`${UNKNOWN('kq', 'chat-kq')}\n`], 'once');
      assert.deepEqual(untoldRows(w.store), []);
    });
  });
});

test('a writeLine that throws leaves the row, and a later call writes it', T, async (t) => {
  await withWorld(t, {}, async (w) => {
    putRow(w.store, 'a1'.repeat(16), 'chat-kq', { kind: 'not-queued', at: Date.now() });
    const out = lines({ failAt: [1] });
    const seen = []; // the rows at the start of each write
    const writeLine = (text) => {
      seen.push(untoldRows(w.store).length);
      return out.writeLine(text);
    };
    const ts = await w.toolServer({ writeLine, untoldEveryMs: 50 });
    await w.clock.until(() => out.texts.length >= 1, 'a later call to write it', 2000);
    assert.ok(out.calls >= 2, 'tried again after the failure');
    assert.equal(seen[1], 1, 'the row stayed after the failed write');
    assert.deepEqual(out.texts, [`${NOT_QUEUED('kq', 'chat-kq')}\n`]);
    assert.deepEqual(untoldRows(w.store), []);
    const listPromise = ts.client.request('tools/list');
    listPromise.catch(() => {});
    assert.ok((await w.clock.finish(listPromise, 'tools/list reply', 10_000)).result.tools.length > 0, 'the server still answers');
  });
});

test('two tool servers that start at once write the line once', T, async (t) => {
  await withWorld(t, {}, async (w) => {
    putRow(w.store, 'a1'.repeat(16), 'chat-kq', { kind: 'not-queued', at: Date.now() });
    putRow(w.store, 'b2'.repeat(16), 'chat-kq', { kind: 'unknown', at: Date.now() + 1 });
    const a = lines();
    const b = lines();
    await Promise.all([w.toolServer({ writeLine: a.writeLine, untoldEveryMs: 30 }), w.toolServer({ writeLine: b.writeLine, untoldEveryMs: 30 })]);
    await w.clock.until(() => untoldRows(w.store).length === 0, 'the rows to be written', 2000);
    await watch(w.clock, 200, () => {
      assert.deepEqual([...a.texts, ...b.texts].sort(), [`${NOT_QUEUED('kq', 'chat-kq')}\n`, `${UNKNOWN('kq', 'chat-kq')}\n`].sort(), 'each line once');
    });
  });
});

test('a tool server that is off or not set up writes nothing and leaves the rows; none after close', T, async (t) => {
  await withWorld(t, {}, async (w) => {
    const bare = path.join(w.s.dir, 'bare');
    fs.mkdirSync(bare);
    putRow(w.store, 'a1'.repeat(16), 'chat-kq', { kind: 'not-queued', at: Date.now() });
    for (const [name, options] of [
      ['under Orca', { env: { ORCA_AGENT_SESSION_ID: 'x' } }],
      ['terminal codex parent', { parentExecutable: '/opt/homebrew/bin/codex' }],
      ['not set up', { home: bare }],
    ]) {
      const out = lines();
      const ts = await w.toolServer({ writeLine: out.writeLine, untoldEveryMs: 20, ...options });
      await watch(w.clock, 200, () => {
        assert.equal(out.calls, 0, `${name}: writeLine never called`);
        assert.equal(untoldRows(w.store).length, 1, `${name}: the row stays`);
      });
      await ts.end();
      assert.equal(out.calls, 0, `${name}: writeLine never called`);
      assert.equal(untoldRows(w.store).length, 1, `${name}: the row stays`);
    }

    // After close: a row that comes later is not written by a closed server.
    const out = lines();
    const ts = await w.toolServer({ writeLine: out.writeLine, untoldEveryMs: 20 });
    await w.clock.until(() => out.texts.length === 1, 'set-up: the open server writes the row', 1000);
    const callsBeforeEnd = out.calls;
    await ts.end();
    assert.equal(out.calls, callsBeforeEnd, 'no call during close');
    putRow(w.store, 'b2'.repeat(16), 'chat-kq', { kind: 'unknown', at: Date.now() });
    await watch(w.clock, 200, () => {
      assert.equal(out.calls, callsBeforeEnd, 'no call after close');
      assert.equal(untoldRows(w.store).length, 1, 'the later row stays');
    });
  });
});

// The window between the end of the input and the close of the store: a card
// publish held open keeps the close waiting (core's tool server closes its
// store only after its mailroom stopped, and a stop lets a publish under way
// finish). onCall is not used for this: core calls it without waiting for
// what it gives back.
test('a tool server writes no untold line after its input ended, while its close still waits and its store is open', T, async (t) => {
  await withWorld(t, {}, async (w) => {
    const inner = w.google.client('tool-server');
    const outMs = pullsOut(inner, EMPTY_WAIT_MS);
    const started = [];
    let open;
    const gate = new Promise((resolve) => { open = resolve; });
    const held = Object.create(inner);
    held.publish = async (...args) => {
      started.push(args[0]);
      await gate;
      return inner.publish(...args);
    };
    const out = lines();
    const { input, output } = mcpStreams();
    const client = mcpClient(input, output, { timeoutMs: null });
    const server = await startCodexToolServer({
      home: w.b.home, env: {}, parentExecutable: APP_CODEX, input, output, pubsub: held, tokens: TOKENS, certs,
      queue: queueRecorder(true).queue, wakeEveryMs: 20, log: () => {}, mailroom: FAST,
      writeLine: out.writeLine, untoldEveryMs: 30,
    });
    const end = w.trackServer({ server, client, outMs, forcePrep: open });
    let closed = false;
    server.closed.then(() => { closed = true; }, () => { closed = true; });
    const initPromise = client.initialize();
    initPromise.catch(() => {});
    await w.clock.finish(initPromise, 'tool server initialize', 10_000);
    await w.clock.until(() => server.mailroom.state === 'active', 'set-up: the tool server holds the lease', SOON);
    await w.clock.until(() => started.length >= 1, 'set-up: a publish to be held open', SOON);
    // The contrast: while the input is open, a row is written out.
    putRow(w.store, 'a1'.repeat(16), 'chat-kq', { kind: 'not-queued', at: Date.now() });
    await w.clock.until(() => out.texts.length === 1, 'set-up: the open server writes a row', 1000);

    const callsBeforeEnd = out.calls;
    client.end();
    await w.clock.runDue();
    assert.equal(out.calls, callsBeforeEnd, 'writeLine not called right after the input ended');
    await watch(w.clock, 50, () => {
      assert.equal(closed, false, 'set-up: the close still waits for the publish');
      assert.equal(out.calls, callsBeforeEnd, 'writeLine not called after the input ended');
    });
    putRow(w.store, 'b2'.repeat(16), 'chat-kq', { kind: 'unknown', at: Date.now() });
    await watch(w.clock, 400, () => { // more than ten times untoldEveryMs, with the publish still held
      assert.equal(closed, false, 'set-up: the close still waits for the publish');
      assert.equal(out.calls, callsBeforeEnd, 'writeLine not called after the input ended');
      assert.equal(untoldRows(w.store).length, 1, 'the later row stays for the next tool server');
    });
    open();
    await end();
  });
});

// ============================================================ end to end

test('scenario "A wake fails while no chat with the plugin is loaded": the process\'s queue fails with no tool server; the next tool server writes the one line and the rows are gone', T, async (t) => {
  await withWorld(t, { notices: [{ n: 1, toBot: 'kq', wake: true, body: 'secret body 121' }, { n: 2, toBot: 'kq', wake: true, body: 'secret body 122' }] }, async (w) => {
    const handle = await w.startProcess({ queue: queueRecorder(false).queue });
    assert.equal(handle.running, true, 'set-up: the process runs');
    await w.clock.until(() => untoldRows(w.store).length === 2, 'the rows of the failed wake', SOON);

    const out = lines();
    const ts = await w.toolServer({ writeLine: out.writeLine, untoldEveryMs: 30 });
    await w.clock.until(() => out.texts.length >= 1, 'the line', SOON);
    await watch(w.clock, 200, () => {
      assert.deepEqual(out.texts, [`${NOT_QUEUED('kq', 'chat-kq')}\n`], 'one line for the one wake');
      assert.ok(!out.texts.join('').includes('secret body'), 'no notice text');
      assert.deepEqual(untoldRows(w.store), [], 'the rows deleted');
    });
    assert.equal(ts.server.mailroom.state, 'standby', 'the tool server stays a standby while the process runs');
  });
});
