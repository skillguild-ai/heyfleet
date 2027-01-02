// Tests of the start record that the Copilot plugin's tool server writes for
// its own chat (plugins/copilot/scripts/server.js startCopilotToolServer), and
// of the waker's check wired through core/copilot-server.js.
//
// Requirement: openspec/changes/copilot-says-when-its-tools-did-not-start,
// specs/harness-plugins/spec.md "Copilot says when it did not start Heyfleet's
// tools in a chat", and design.md "The record" and "The waker": when the
// server starts with its off-switch on, it writes
// <home>/.heyfleet/copilot/servers/<pid>.json = {"chat","pid","startedAt"}
// (chat from COPILOT_AGENT_SESSION_ID, null when there is none) before its
// other work, and removes the records whose process no longer runs. Off: no
// record. It writes the record only once Heyfleet is set up for Copilot
// (identity.json and config.json are there): a server that is not set up
// creates no files, and never <home>/.heyfleet/copilot. A record that
// cannot be written changes nothing else of the server. The waker of the
// server asks, by default, whether a server of the woken chat runs, from
// these records, after checkAfterMs.
//
// The spawn guard of server-helpers.js is on in this file: no program runs,
// except the one short child below that gives the pid of an ended process.
//
// Time (2027-01-01): each test holds the clock before anything under test
// starts (fixtures/held-clock.js), so timers, leases and the fake Google's
// empty pulls move only when the test moves them. A wait is a bound in
// milliseconds of that clock, and an assertion when it runs out. Something that
// must not happen is checked after every millisecond of its span. The per-test
// timeout is only a safety limit.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { scratch } from '../../core/helpers/procs.js';
import { assertNotSetUp } from '../../core/helpers/not-set-up.js';
import { certs, MINUTE, NOW } from '../../core/helpers/messages.js';
import { mcpStreams, mcpClient } from '../../core/helpers/mcp-client.js';
import { heldClock } from '../../core/fixtures/held-clock.js';
import { pullsOut, watch } from '../../core/fixtures/held-watch.js';
import { TOKENS, TOOL_NAMES } from '../codex/helpers.js';
import {
  CHAT_1, CHAT_2, appAncestry, cliAncestry, copilotDir, copilotStore, setIdentity, listTree,
} from './helpers.js';
import { logRecorder, sendRecorder } from './waker-helpers.js';
import {
  NO_APP, STEADY, realSpawn, spawnAttempts, gateWith, copilotHome, googleFor, homeState, loadServer,
} from './server-helpers.js';

const T = { timeout: 60_000 };
const EMPTY_WAIT_MS = 20;
const SOON_MS = 5000;
// Since GitHub Copilot shows its pages again (2026-12-27), its server lists the
// three choice tools and the three panel tools beside the five, once the app
// turns the server on, as in server.test.js.
const ON_TOOLS = [...TOOL_NAMES, 'choice_press', 'choice_state', 'open_panel', 'panel_change', 'panel_state', 'show_choice'].sort();

const noServerLine = (name, chat) =>
  `heyfleet: wake for ${name} sent to chat ${chat}, but Copilot did not start Heyfleet in that chat; its notices stay unread for inbox`;

const serversOf = (home) => path.join(copilotDir(home), 'servers');
const list = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir).sort() : []);
const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

// The pid of a process that has ended (the real spawn, past the guard).
async function deadPid(s) {
  const child = realSpawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
  const pid = child.pid;
  let closed = false;
  let settled;
  const ended = new Promise((done) => { settled = done; });
  s.onCleanup(async () => {
    if (!closed) {
      child.kill('SIGKILL');
      await ended;
    }
  });
  await new Promise((resolve, reject) => {
    child.once('error', (err) => {
      closed = true;
      settled();
      reject(err);
    });
    child.once('close', () => {
      closed = true;
      settled();
      resolve();
    });
  });
  assert.ok(Number.isInteger(pid) && pid > 0, 'set-up: the short child had a pid');
  return pid;
}

// A set-up home on a held clock.
function freeWorld(t) {
  const s = scratch(t, 'issue119-srv-');
  const clock = heldClock(t, NOW);
  const b = copilotHome(s);
  const google = googleFor(b);
  const ctx = copilotStore(s, b.home, { base: NOW - MINUTE });
  const seed = (list) => ctx.seed(list, { now: Date.now() });
  return { s, clock, b, google, ctx, seed, store: ctx.store };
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

// ============================================================ the record

test('on, with COPILOT_AGENT_SESSION_ID: a record of that chat and the server\'s pid, written by the time the server has started', T, async (t) => {
  const w = freeWorld(t);
  w.ctx.lease.release();
  await withHeldServers(w.clock, async (open) => {
    const { server } = await open({ home: w.b.home, google: w.google, env: { COPILOT_AGENT_SESSION_ID: CHAT_1 }, pid: 4242 });
    assert.equal(server.on, true);
    assert.deepEqual(list(serversOf(w.b.home)), ['4242.json']);
    const record = read(path.join(serversOf(w.b.home), '4242.json'));
    assert.deepEqual(Object.keys(record).sort(), ['chat', 'pid', 'startedAt'], 'nothing else in it');
    assert.equal(record.chat, CHAT_1);
    assert.equal(record.pid, 4242);
    assert.equal(record.startedAt, NOW, `startedAt ${record.startedAt} is the start`);
  });
});

test('on, with no pid given: the record names this process', T, async (t) => {
  const w = freeWorld(t);
  w.ctx.lease.release();
  await withHeldServers(w.clock, async (open) => {
    await open({ home: w.b.home, google: w.google, env: { COPILOT_AGENT_SESSION_ID: CHAT_2 } });
    assert.deepEqual(list(serversOf(w.b.home)), [`${process.pid}.json`]);
    const record = read(path.join(serversOf(w.b.home), `${process.pid}.json`));
    assert.equal(record.chat, CHAT_2);
    assert.equal(record.pid, process.pid);
  });
});

test('on, with no COPILOT_AGENT_SESSION_ID (or an empty one): a record with chat null', T, async (t) => {
  const s = scratch(t, 'issue119-srv-');
  const clock = heldClock(t, NOW);
  for (const [label, env] of [['missing', {}], ['empty', { COPILOT_AGENT_SESSION_ID: '' }]]) {
    const b = copilotHome(s, `home-${label}`);
    const google = googleFor(b);
    const ctx = copilotStore(s, b.home, { base: NOW - MINUTE });
    ctx.lease.release();
    await withHeldServers(clock, async (open) => {
      await open({ home: b.home, google, label, env, pid: 4243 });
      const record = read(path.join(serversOf(b.home), '4243.json'));
      assert.equal(record.chat, null, JSON.stringify(env));
      assert.equal(record.pid, 4243);
    });
  }
});

test('on: the records of ended servers are removed, those of running ones kept', T, async (t) => {
  const w = freeWorld(t);
  w.ctx.lease.release();
  const servers = serversOf(w.b.home);
  fs.mkdirSync(servers, { recursive: true });
  const gone = await deadPid(w.s);
  fs.writeFileSync(path.join(servers, `${gone}.json`), JSON.stringify({ chat: CHAT_2, pid: gone, startedAt: Date.now() - 60_000 }));
  fs.writeFileSync(path.join(servers, `${process.pid}.json`), JSON.stringify({ chat: CHAT_2, pid: process.pid, startedAt: Date.now() - 60_000 }));
  await withHeldServers(w.clock, async (open) => {
    await open({ home: w.b.home, google: w.google, env: { COPILOT_AGENT_SESSION_ID: CHAT_1 }, pid: 4244 });
    assert.deepEqual(list(servers), [`${process.pid}.json`, '4244.json'].sort());
  });
});

test('off: no record and nothing written, also with COPILOT_AGENT_SESSION_ID', T, async (t) => {
  const w = freeWorld(t);
  w.ctx.lease.release();
  w.store.close();
  const env = { COPILOT_AGENT_SESSION_ID: CHAT_1 };
  for (const [why, gate] of [
    ['gate false', () => false],
    ['an ORCA_ variable', null],
    ['the copilot command line', await gateWith(cliAncestry)],
  ]) {
    const before = homeState(w.b.home);
    await withHeldServers(w.clock, async (open) => {
      const one = await open({
        home: w.b.home, google: w.google, label: why, pid: 4245,
        env: why === 'an ORCA_ variable' ? { ...env, ORCA_PANE_KEY: 'x' } : env,
        ...(gate ? { gate } : {}),
      });
      assert.equal(one.server.on, false, why);
      await watch(w.clock, 100, () => {
        assert.equal(fs.existsSync(serversOf(w.b.home)), false, `${why}: no servers folder`);
        assert.deepEqual(homeState(w.b.home), before, `${why}: home unchanged`);
      });
    });
    assert.equal(fs.existsSync(serversOf(w.b.home)), false, `${why}: no servers folder`);
    assert.deepEqual(homeState(w.b.home), before, `${why}: home unchanged`);
  }
});

test('on, with no Copilot folder: no record, and nothing created; the server still answers not set up', T, async (t) => {
  const s = scratch(t, 'issue119-srv-');
  const clock = heldClock(t, NOW);
  const bare = path.join(s.dir, 'bare');
  fs.mkdirSync(bare);
  await withHeldServers(clock, async (open) => {
    const { server, client, close } = await open({ home: bare, google: googleFor(), env: { COPILOT_AGENT_SESSION_ID: CHAT_1 }, pid: 4246 });
    assert.equal(server.on, true);
    await clock.finish(client.initialize(), 'initialize', 0);
    const result = await clock.finish(client.call('whoami', {}), 'whoami', 0);
    assert.equal(result.isError, true);
    assertNotSetUp(result.content.map((c) => c.text).join(''), 'copilot');
    await close();
  });
  assert.deepEqual(listTree(bare), [], 'nothing under home');
});

// The spec: a tool server that is not set up creates no files; the record is
// written only once identity.json and config.json are both there.
test('on, but not set up (only the Copilot folder, or only one of identity.json and config.json): no record, nothing created, the server answers not set up', T, async (t) => {
  const s = scratch(t, 'issue119-srv-');
  const clock = heldClock(t, NOW);
  const onlyFolder = path.join(s.dir, 'only-folder');
  fs.mkdirSync(copilotDir(onlyFolder), { recursive: true });
  const noConfig = copilotHome(s, 'no-config');
  fs.rmSync(path.join(noConfig.dir, 'config.json'));
  const noIdentity = copilotHome(s, 'no-identity');
  fs.rmSync(path.join(noIdentity.dir, 'identity.json'));
  for (const [name, home] of [['only the Copilot folder', onlyFolder], ['no config.json', noConfig.home], ['no identity.json', noIdentity.home]]) {
    const before = homeState(home);
    await withHeldServers(clock, async (open) => {
      const { server, client, close } = await open({ home, google: googleFor(), label: name, env: { COPILOT_AGENT_SESSION_ID: CHAT_1 }, pid: 4247 });
      assert.equal(server.on, true, `${name}: on`);
      assert.equal(server.mailroom, null, `${name}: no mailroom`);
      await clock.finish(client.initialize(), `${name}: initialize`, 0);
      const result = await clock.finish(client.call('whoami', {}), `${name}: whoami`, 0);
      assert.equal(result.isError, true, name);
      assertNotSetUp(result.content.map((c) => c.text).join(''), 'copilot', name);
      await close();
    });
    assert.equal(fs.existsSync(serversOf(home)), false, `${name}: no servers folder`);
    assert.deepEqual(homeState(home), before, `${name}: nothing created`);
  }
});

test('a record that cannot be written (servers is a file) changes nothing else: the server is on with its tools and mailroom', T, async (t) => {
  const w = freeWorld(t);
  w.ctx.lease.release();
  fs.writeFileSync(serversOf(w.b.home), 'not a folder');
  await withHeldServers(w.clock, async (open) => {
    const { server, client } = await open({ home: w.b.home, google: w.google, env: { COPILOT_AGENT_SESSION_ID: CHAT_1 }, pid: 4248 });
    assert.equal(server.on, true);
    assert.ok(server.mailroom, 'a mailroom');
    await w.clock.finish(client.initialize(), 'initialize', 0);
    const listed = await w.clock.finish(client.request('tools/list'), 'tools/list', 0);
    assert.deepEqual(listed.result.tools.map((x) => x.name).sort(), ON_TOOLS);
  });
  assert.equal(fs.readFileSync(serversOf(w.b.home), 'utf8'), 'not a folder', 'left as it was');
});

// ============================================================ the waker's check, wired through

test('serverRuns and checkAfterMs reach the waker: a sent wake and no server gives the line', T, async (t) => {
  const w = freeWorld(t);
  await setIdentity(w.store, CHAT_1, 'kq');
  await w.seed([{ n: 1, toBot: 'kq', wake: true }]);
  w.ctx.lease.release();
  const log = logRecorder();
  const asked = [];
  await withHeldServers(w.clock, async (open) => {
    const { sent } = await open({
      home: w.b.home, google: w.google, env: { COPILOT_AGENT_SESSION_ID: CHAT_2 },
      log: log.log, checkAfterMs: 50, serverRuns: (chat) => { asked.push(chat); return false; },
    });
    await w.clock.until(() => sent.length > 0, 'the wake', SOON_MS);
    await watch(w.clock, 49, () => {
      assert.deepEqual(log.lines.filter((l) => l.includes('did not start Heyfleet')), [], 'no line before checkAfterMs');
      assert.deepEqual(asked, [], 'serverRuns not asked before checkAfterMs');
    });
    await w.clock.advance(1);
    assert.deepEqual(log.lines.filter((l) => l.includes('did not start Heyfleet')), [noServerLine('kq', CHAT_1)]);
    assert.deepEqual(asked, [CHAT_1]);
  });
});

for (const [what, env, line] of [
  ['another chat\'s server runs (this one\'s record names CHAT_2): the line', { COPILOT_AGENT_SESSION_ID: CHAT_2 }, true],
  ['the woken chat\'s own server runs (its record names CHAT_1): no line', { COPILOT_AGENT_SESSION_ID: CHAT_1 }, false],
  ['a server with no chat id runs: no line', {}, false],
]) {
  test(`the default serverRuns reads the start records: ${what}`, T, async (t) => {
    const w = freeWorld(t);
    await setIdentity(w.store, CHAT_1, 'kq');
    await w.seed([{ n: 1, toBot: 'kq', wake: true }]);
    w.ctx.lease.release();
    const log = logRecorder();
    await withHeldServers(w.clock, async (open) => {
      const { sent } = await open({ home: w.b.home, google: w.google, env, log: log.log, checkAfterMs: 50 });
      await w.clock.until(() => sent.length > 0, 'the wake', SOON_MS);
      if (line) {
        await watch(w.clock, 49, () => {
          assert.deepEqual(log.lines.filter((l) => l.includes('did not start Heyfleet')), [], 'no line before checkAfterMs');
        });
        await w.clock.advance(1);
        assert.deepEqual(log.lines.filter((l) => l.includes('did not start Heyfleet')), [noServerLine('kq', CHAT_1)]);
      } else {
        await watch(w.clock, 500, () => {
          assert.deepEqual(log.lines.filter((l) => l.includes('did not start Heyfleet')), [], JSON.stringify(log.lines));
        });
      }
    });
  });
}
