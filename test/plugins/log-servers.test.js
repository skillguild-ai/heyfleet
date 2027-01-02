// The tool `log` through each tool server, over MCP: core/tool-server.js
// (Claude Code, Codex, GitHub Copilot), plugins/orca/bin/server.js and
// plugins/antigravity/scripts/server.js (step 6 of the change
// hand-over-jobs-with-trust-per-friend).
// Written from the requirement, not from the code: spec harness-plugins "The
// same tools everywhere" (`log` shows the record of this app; the results are
// the same in every harness; scenario "The tools of a job": `log` is there;
// scenario "Tool server started before setup": every tool answers "not set
// up"); message-delivery "Both sides keep a record" (filters, the whole record
// by id, refusals); design.md of the change, decision 19 (a read-only tool with
// from, to, since, until and id, for the store of its own app).
// The homes are real setups with fake gcloud and Pub/Sub
// (test/core/helpers/connect-home.js); the notices go with the real tools,
// publisher and receiver before the tool server starts.
//
// Time (2027-01-01): each tool server runs on a held clock (fixtures/held-clock.js)
// installed right before it starts, and the Orca write-lock check proves no
// write lock is taken by combining SQLite's authorizer, a statement spy,
// PRAGMA busy_timeout = 0, an Atomics.wait spy, and a real held write lock
// with 0 ms of clock advance. The per-test timeout is only a safety limit.

process.env.TZ = 'UTC';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync, StatementSync, constants } from 'node:sqlite';
import { startToolServer, TOOL_DEFINITIONS } from '../../core/tool-server.js';
import { startOrcaToolServer } from '../../plugins/orca/bin/server.js';
import { startAntigravityToolServer } from '../../plugins/antigravity/scripts/server.js';
import { mcpStreams, mcpClient } from '../core/helpers/mcp-client.js';
import { connectHome } from '../core/helpers/connect-home.js';
import { SKIP } from '../core/helpers/setup-fakes.js';
import { certs, MINUTE, NOW } from '../core/helpers/messages.js';
import { fakeGoogle } from '../core/helpers/google.js';
import { assertNotSetUp } from '../core/helpers/not-set-up.js';
import { scratch } from '../core/helpers/procs.js';
import { heldClock } from '../core/fixtures/held-clock.js';
import { pullsOut, watch } from '../core/fixtures/held-watch.js';
import { APP_LS, TOKENS } from './antigravity/helpers.js';
import { issueTicket } from '../../core/chats.js';
import {
  KQ_ID, HOME_S, makeBotFolder, psOf, chatsOf, botHome, ownChat, fakeOrca, orcaStore,
} from './orca/helpers.js';

const T = { timeout: 90_000, skip: SKIP };
const FAST = { takeoverMs: 600_000, renewMs: 60_000, acquireEveryMs: 30, pollMs: 20, retryMs: 100, minEmptyGapMs: 10 };
const CLOSE_LIMIT_MS = 200;
const HARNESSES = ['claude-code', 'codex', 'copilot', 'orca', 'antigravity'];
const OTHER = { 'claude-code': 'codex', codex: 'claude-code', copilot: 'codex', orca: 'claude-code', antigravity: 'codex' };
const PROPERTIES = ['from', 'to', 'since', 'until', 'id'];
const textOf = (result) => result.content.map((c) => c.text).join('');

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

// One tool server of `harness` on `home`, on a held clock installed right
// before it starts and closed cleanly on that clock when the test ends.
async function serve(t, s, now, harness, home, { pubsub, tokens = TOKENS, emptyWaitMs = 1 } = {}) {
  const clock = heldClock(t, now);
  const forceCloseScratchDbs = trackScratchDbs(s, s.dir);
  const outMs = pubsub ? pullsOut(pubsub, emptyWaitMs) : () => 0;
  const { input, output } = mcpStreams();
  const rawClient = mcpClient(input, output, { timeoutMs: null });
  let server;
  if (harness === 'orca') {
    server = await startOrcaToolServer({ home, env: {}, orca: async () => ({ ok: false }), input, output, submitTimeoutMs: 300 });
  } else if (harness === 'antigravity') {
    server = await startAntigravityToolServer({
      home, env: {}, parentExecutable: APP_LS, input, output, pubsub, tokens, certs,
      submitTimeoutMs: 300, pollMs: 20, takeoverMs: 600_000, renewMs: 50, leaseRetryMs: 25,
    });
  } else {
    server = await startToolServer({ harness, home, input, output, pubsub, tokens, certs, mailroom: { ...FAST, onError: () => {} }, submitTimeoutMs: 300 });
  }
  s.onCleanup(async () => {
    try {
      const callsBefore = pubsub ? pubsub.calls.length : 0;
      rawClient.end();
      await assertShutdownFulfilled(clock, server.closed, `the ${harness} tool server to close`, Math.max(outMs(), CLOSE_LIMIT_MS));
      if (pubsub) {
        await watch(clock, 50, () => {
          assert.equal(pubsub.calls.length, callsBefore, `no Google call from ${harness} after close`);
        });
      }
    } catch (error) {
      forceCloseScratchDbs();
      throw error;
    }
  });
  await clock.finish(rawClient.initialize(), `${harness} initialize`, CLOSE_LIMIT_MS);
  await clock.runDue();
  return {
    ...rawClient,
    call: (name, args) => clock.finish(rawClient.call(name, args), `${harness} tools/call ${name}`, 500),
    request: (method, params, opts) => clock.finish(rawClient.request(method, params, opts), `${harness} ${method}`, 500),
  };
}

function assertLogDefinition(tools, where) {
  const log = tools.find((x) => x.name === 'log');
  assert.ok(log, `${where}: the tool log is listed`);
  assert.equal(log.inputSchema.type, 'object', where);
  assert.deepEqual(Object.keys(log.inputSchema.properties).sort(), [...PROPERTIES].sort(), `${where}: its five properties`);
  for (const name of PROPERTIES) {
    assert.equal(log.inputSchema.properties[name].type, 'string', `${where}: ${name} is a string`);
    assert.ok(log.inputSchema.properties[name].description?.length > 0, `${where}: ${name} has a description`);
  }
  assert.deepEqual(log.inputSchema.required ?? [], [], `${where}: nothing is required`);
  assert.ok(log.description.length > 0, `${where}: log has a description`);
  assert.doesNotMatch(log.description, /heyfleet log/, `${where}: it tells nobody to type a command`);
}

test('TOOL_DEFINITIONS has log, with from, to, since, until and id, all strings', () => {
  assertLogDefinition(TOOL_DEFINITIONS, 'core');
});

for (const harness of HARNESSES) {
  test(`${harness}: not set up, log is listed and answers the not-set-up text as an error`, T, async (t) => {
    const s = scratch(t, `log-bare-${harness}-`);
    const home = path.join(s.dir, 'home');
    fs.mkdirSync(home);
    const google = fakeGoogle({ emptyWaitMs: 20 });
    const client = await serve(t, s, NOW, harness, home, { pubsub: google.client(`${harness}-bare`), emptyWaitMs: 20 });
    assertNotSetUp(textOf(await client.call('inbox', {})), harness, 'set-up: the server is not set up');
    assertLogDefinition((await client.request('tools/list')).result.tools, harness);
    for (const args of [{}, { from: 'owner/mac-b/codex' }, { id: '0'.repeat(32) }]) {
      const r = await client.call('log', args);
      assert.equal(r.isError, true, `${harness} ${JSON.stringify(args)}: isError`);
      assertNotSetUp(textOf(r), harness, harness);
    }
  });
}

for (const harness of HARNESSES) {
  const other = OTHER[harness];
  test(`${harness}: log lists and answers over MCP, with what this app sent and received, its filters, an id, and its refusals`, T, async (t) => {
    const h = connectHome(t);
    await h.installAll(harness, other);
    h.befriend(harness, other);
    await h.noticeGoes(other, harness); // received here
    await h.noticeGoes(harness, other); // sent from here
    const here = h.me(harness).address;
    const there = h.me(other).address;
    const client = await serve(t, h.s, h.now(), harness, h.home, { pubsub: h.mail.client(`${harness}-server`), tokens: h.tokens, emptyWaitMs: 1 });
    const friends = await client.call('friends', { action: 'list' });
    assert.ok(textOf(friends).includes(there), `set-up: the server runs on the set-up home: ${textOf(friends)}`);

    assertLogDefinition((await client.request('tools/list')).result.tools, harness);

    const all = await client.call('log', {});
    assert.notEqual(all.isError, true, textOf(all));
    const lines = textOf(all).split('\n');
    assert.equal(lines.length, 2, textOf(all));
    const received = lines.find((l) => l.split('  ')[1] === 'received');
    const sent = lines.find((l) => l.split('  ')[1] === 'sent');
    assert.ok(received, `a received line: ${textOf(all)}`);
    assert.ok(sent, `a sent line: ${textOf(all)}`);
    assert.ok(received.includes(`  ${there}/alpha -> ${here}/main  |  message; read `), received);
    assert.ok(received.split('  |  ')[2].startsWith(`from ${other} to ${harness} at `), received);
    assert.ok(sent.includes(`  ${here}/alpha -> ${there}/main  |  message; `), sent);
    assert.ok(sent.split('  |  ')[2].startsWith(`from ${harness} to ${other} at `), sent);

    const fromThere = await client.call('log', { from: there });
    assert.equal(textOf(fromThere), received, 'from the other app: what was received from it');
    const toThere = await client.call('log', { to: `${there}/` });
    assert.equal(textOf(toThere), sent, 'to the other app: what was sent to it');
    const later = await client.call('log', { since: '2100-01-01' });
    assert.equal(textOf(later), 'no messages');
    assert.notEqual(later.isError, true);

    const id = received.split('  ')[2];
    assert.match(id, /^[0-9a-f]{32}$/);
    const detail = await client.call('log', { id });
    assert.notEqual(detail.isError, true, textOf(detail));
    const detailLines = textOf(detail).split('\n');
    for (const line of ['direction: received', `id: ${id}`, `from: ${there}/alpha`, `to: ${here}/main`, 'kind: message', 'Text:']) {
      assert.ok(detailLines.includes(line), `${line}:\n${textOf(detail)}`);
    }

    const unknown = await client.call('log', { id: '0'.repeat(32) });
    assert.equal(unknown.isError, true, 'a refusal is an error');
    assert.ok(textOf(unknown).startsWith('refused: no message with that id'), textOf(unknown));
    const badSince = await client.call('log', { since: 'last week' });
    assert.equal(badSince.isError, true);
    assert.ok(textOf(badSince).startsWith('refused: since must be'), textOf(badSince));
    const badUntil = await client.call('log', { until: '2027-01-15T10:00' });
    assert.equal(badUntil.isError, true);
    assert.ok(textOf(badUntil).startsWith('refused: until must be'), textOf(badUntil));
  });
}

// ============================================================ after the review (2026-12-25)
// design.md decision 52: log shows the record of the app and takes no caller,
// so no tool server asks who calls it: no chat_ticket is redeemed, and Orca's
// server runs no orca command and writes no row in chats for it. Decision 51:
// it reads in one read transaction and takes no write lock.

// Every row of every table, through a read-only connection.
function dumpFile(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const tables = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`).all();
    return Object.fromEntries(
      tables.map(({ name }) => [
        name,
        db.prepare(`SELECT * FROM "${name}"`).all().map((row) =>
          Object.fromEntries(Object.entries(row).map(([k, v]) => [k, v instanceof Uint8Array ? Buffer.from(v).toString('base64') : v])),
        ),
      ]),
    );
  } finally {
    db.close();
  }
}

// SQLite authorizer actions permitted for a read-only deferred transaction.
const READ_AUTH_ACTIONS = new Set([
  constants.SQLITE_SELECT,
  constants.SQLITE_READ,
  constants.SQLITE_FUNCTION,
  constants.SQLITE_RECURSIVE,
  constants.SQLITE_TRANSACTION,
]);
const WRITE_SQL = /\bBEGIN\s+(?:IMMEDIATE|EXCLUSIVE)\b|\b(?:INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER)\b/i;

function notedAtFirstStep(inner, first) {
  let stepped = false;
  const methods = {
    next(...args) {
      if (!stepped) {
        stepped = true;
        first();
      }
      return inner.next(...args);
    },
  };
  for (const name of ['return', 'throw']) {
    if (typeof inner[name] === 'function') methods[name] = (...args) => inner[name](...args);
  }
  const own = Object.fromEntries(Object.entries(methods).map(([name, value]) => [name, { value, writable: true, configurable: true }]));
  return Object.create(Object.create(Iterator.prototype, own));
}

// Captures every DatabaseSync connection and every SQL statement + SQLite
// authorizer action executed in this process; restores prototypes on s.onCleanup
// so nesting with trackScratchDbs stays strictly LIFO.
function spyStatements(s) {
  const D = DatabaseSync.prototype;
  const S = StatementSync.prototype;
  const kept = { exec: D.exec, prepare: D.prepare, setAuthorizer: D.setAuthorizer, run: S.run, get: S.get, all: S.all, iterate: S.iterate };
  const seen = [];
  const connections = new Set();
  const compiled = new WeakMap(); // statement -> { db, actions }
  const theirs = new Map(); // connection -> its own authorizer
  let actions = null;
  const authorizer = (db) => (...args) => {
    actions?.push([args[0], args[1]]);
    const own = theirs.get(db);
    return typeof own === 'function' ? own(...args) : constants.SQLITE_OK;
  };
  const observe = (db) => {
    connections.add(db);
    if (theirs.has(db)) return;
    theirs.set(db, null);
    kept.setAuthorizer.call(db, authorizer(db));
  };
  const note = (db, sql, of) => seen.push({ db, sql: String(sql), actions: of });
  D.setAuthorizer = function setAuthorizer(own) {
    connections.add(this);
    theirs.set(this, own);
    return kept.setAuthorizer.call(this, authorizer(this));
  };
  D.prepare = function prepare(sql, ...rest) {
    observe(this);
    const of = (actions = []);
    try {
      const statement = kept.prepare.call(this, sql, ...rest);
      compiled.set(statement, { db: this, actions: of });
      return statement;
    } finally {
      actions = null;
    }
  };
  D.exec = function exec(sql, ...rest) {
    observe(this);
    const of = (actions = []);
    try {
      return kept.exec.call(this, sql, ...rest);
    } finally {
      actions = null;
      note(this, sql, of);
    }
  };
  for (const name of ['run', 'get', 'all']) {
    S[name] = function (...args) {
      const statement = compiled.get(this);
      note(statement?.db, this.sourceSQL, statement?.actions ?? []);
      return kept[name].apply(this, args);
    };
  }
  S.iterate = function iterate(...args) {
    const statement = compiled.get(this);
    const sql = this.sourceSQL;
    return notedAtFirstStep(kept.iterate.apply(this, args), () => note(statement?.db, sql, statement?.actions ?? []));
  };
  s.onCleanup(() => {
    Object.assign(D, { exec: kept.exec, prepare: kept.prepare, setAuthorizer: kept.setAuthorizer });
    Object.assign(S, { run: kept.run, get: kept.get, all: kept.all, iterate: kept.iterate });
    for (const [db, own] of theirs) if (db.isOpen) kept.setAuthorizer.call(db, own ?? null);
  });
  return { seen, connections };
}

test('orca: log from the Home Chat of an Orca bot asks Orca nothing, writes no chats row, changes nothing, and answers at once while another connection holds a write lock', T, async (t) => {
  const s = scratch(t, 'log-orca-');
  const clock = heldClock(t, NOW);
  const home = path.join(s.dir, 'home');
  const base = NOW - MINUTE;
  const ctx = orcaStore(s, home, { base, identity: true });
  await ctx.seed([{ n: 1, toBot: 'kq', body: 'a notice in the record' }], { now: base + 1000 });
  ctx.lease.release();
  const kq = makeBotFolder(home, 'kq', KQ_ID);
  const kqChats = chatsOf('kq', [{ id: HOME_S, home: true }]);
  const fake = fakeOrca({ ps: psOf([botHome(kq.path, 'kq', [ownChat(HOME_S)])]), chats: { [KQ_ID]: kqChats, kq: kqChats } });
  assert.equal(ctx.store.db.prepare('SELECT count(*) AS n FROM chats').get().n, 0, 'set-up: no row in chats');

  const forceCloseScratchDbs = trackScratchDbs(s, s.dir);
  const spy = spyStatements(s);
  const { input, output } = mcpStreams();
  const client = mcpClient(input, output, { timeoutMs: null });
  const server = await startOrcaToolServer({ home, env: { PATH: '/usr/bin:/bin', ORCA_AGENT_SESSION_ID: HOME_S }, orca: fake.orca, input, output, submitTimeoutMs: 300 });
  s.onCleanup(async () => {
    try {
      client.end();
      await assertShutdownFulfilled(clock, server.closed, 'the orca tool server to close', CLOSE_LIMIT_MS);
    } catch (error) {
      forceCloseScratchDbs();
      throw error;
    }
  });
  await clock.finish(client.initialize(), 'the orca tool server to initialize', CLOSE_LIMIT_MS);

  const serverDb = [...spy.connections].find((db) => db !== ctx.store.db && db.isOpen);
  assert.ok(serverDb, 'set-up: captured the Orca tool server DatabaseSync connection');
  assert.equal(serverDb.prepare('PRAGMA busy_timeout').get().timeout, 5000, 'set-up: server connection defaults to busy_timeout 5000');

  const before = dumpFile(ctx.file);
  const callsBefore = fake.calls.length;
  const out = await clock.finish(client.call('log', {}), 'unlocked log call', 0);
  assert.notEqual(out.isError, true, textOf(out));
  assert.ok(textOf(out).includes('a notice in the record'), textOf(out));
  assert.deepEqual(fake.calls.slice(callsBefore), [], 'log runs no orca command');
  assert.deepEqual(dumpFile(ctx.file).chats, [], 'log writes no row in chats');
  assert.deepEqual(dumpFile(ctx.file), before, 'log changes no table');

  const other = new DatabaseSync(ctx.file, { timeout: 0 });
  s.onCleanup(() => {
    if (other.isOpen) {
      if (other.isTransaction) other.exec('ROLLBACK');
      other.close();
    }
  });
  other.exec('BEGIN IMMEDIATE');
  let committed = false;
  try {
    other.prepare("INSERT INTO state (key, value) VALUES ('log-test-lock', 'held')").run();
    const probe = new DatabaseSync(ctx.file, { timeout: 0 });
    try {
      assert.throws(() => probe.exec('BEGIN IMMEDIATE'), /database is locked/i, 'set-up: another writer sees the held write lock');
    } finally {
      probe.close();
    }

    let atomicsWaits = 0;
    const origAtomicsWait = Atomics.wait;
    t.mock.method(Atomics, 'wait', (...args) => {
      atomicsWaits += 1;
      return origAtomicsWait.apply(Atomics, args);
    });

    serverDb.exec('PRAGMA busy_timeout = 0');
    let serverSql;
    try {
      const sqlStart = spy.seen.length;
      const clockBefore = Date.now();
      const locked = await clock.finish(client.call('log', {}), 'locked log call', 0);
      serverSql = spy.seen.slice(sqlStart).filter((entry) => entry.db === serverDb);
      assert.equal(Date.now(), clockBefore, 'log resolves with 0 ms clock advance');
      assert.equal(atomicsWaits, 0, 'Atomics.wait is never called during log');
      assert.notEqual(locked.isError, true, textOf(locked));
      assert.ok(textOf(locked).includes('a notice in the record'), textOf(locked));
    } finally {
      serverDb.exec('PRAGMA busy_timeout = 5000');
    }

    assert.ok(serverSql.length > 0, 'set-up: SQL statements were captured on the server connection');
    const allActions = serverSql.flatMap((entry) => entry.actions);
    assert.ok(allActions.some(([code]) => code === constants.SQLITE_READ), 'SQLITE_READ was observed by the authorizer');
    assert.deepEqual(
      serverSql.filter((entry) => WRITE_SQL.test(entry.sql)).map((entry) => entry.sql),
      [],
      'zero write SQL statements ran during locked log',
    );
    assert.deepEqual(
      allActions.filter(([code]) => !READ_AUTH_ACTIONS.has(code)),
      [],
      'zero non-read SQLite authorizer actions ran during locked log',
    );

    other.exec('COMMIT');
    committed = true;
  } finally {
    if (!committed && other.isTransaction) other.exec('ROLLBACK');
  }

  assert.equal(
    ctx.store.db.prepare("SELECT value FROM state WHERE key = 'log-test-lock'").get()?.value,
    'held',
    'the held write transaction committed cleanly',
  );

  // The contrast: whoami from the same chat does ask Orca, so the fake works.
  const who = await clock.finish(client.call('whoami', {}), 'whoami contrast', CLOSE_LIMIT_MS);
  assert.notEqual(who.isError, true, textOf(who));
  assert.ok(fake.calls.length > callsBefore, 'whoami asks Orca');
});

for (const harness of ['claude-code', 'antigravity']) {
  test(`${harness}: log with a valid chat_ticket answers ok and leaves the ticket, which another tool call then redeems`, T, async (t) => {
    const h = connectHome(t);
    await h.install(harness);
    const here = h.me(harness).address;
    const client = await serve(t, h.s, h.now(), harness, h.home, { pubsub: h.mail.client(`${harness}-server`), tokens: h.tokens, emptyWaitMs: 1 });
    const chat = 'chat-asking-for-the-record';
    const ticket = h.withStore(harness, (store) => issueTicket(store, { chat }));
    assert.equal(typeof ticket, 'string', 'set-up: a ticket');
    const tickets = () => h.dump(harness).tickets.map((r) => r.ticket);
    assert.deepEqual(tickets(), [ticket], 'set-up: the ticket row is there');

    const out = await client.call('log', { chat_ticket: ticket });
    assert.notEqual(out.isError, true, textOf(out));
    assert.equal(textOf(out), 'no messages');
    assert.deepEqual(tickets(), [ticket], 'log leaves the ticket row in tickets');

    const named = await client.call('whoami', { name: 'kq', chat_ticket: ticket });
    assert.notEqual(named.isError, true, textOf(named));
    assert.ok(textOf(named).includes(`${here}/kq`), `the ticket still names the chat: ${textOf(named)}`);
    assert.deepEqual(tickets(), [], 'whoami redeemed it');
    assert.ok(h.dump(harness).chats.some((r) => r.chat_id === chat && r.bot === 'kq'), 'the chat of the ticket took the name');
  });
}
