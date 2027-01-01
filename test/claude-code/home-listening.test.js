// Tests that the Claude Code home chat keeps listening.
// The Stop hook's waiter, at the end of its lifetime with nothing to announce,
// wakes the chat that holds a bot's `home` once with a fixed short line
// (RENEW_LINE), so the chat ends a tiny turn and its Stop arms a new waiter.
//
// Under test: the waiter, the renewal and RENEW_LINE.
// Spec: openspec/specs/harness-plugins/spec.md "The Claude Code home chat keeps
//   listening" (scenarios "Idle for a day", "Home moved before the renewal");
//   docs/design.md, the Claude Code row of the wake table.
//
// The seam: the waiter in this process, with short lifetimes; identities set
// with whoami through the hook and the tool server (helpers whoamiAs); pids
// made up and isAlive injected. Where a test must show that only the waiter's
// last check at its lifetime end catches a change, pollMs is far longer than
// lifetimeMs, so no poll falls between the change and the end.
// Every waiter here is on the test's clock (helpers holdClock), and the test
// moves that clock to the waiter's lifetime end: on a real clock an act had to
// land inside a few hundred ms of the lifetime, and a waiter waited it out in
// real time (2027-01-01: the last three such waiters moved onto the clock).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync, StatementSync, constants } from 'node:sqlite';
import {
  plugin, makeHome, holdStore, startServer, envOf, ON_ENV, storeFile, PLUGIN_DIR,
  promptInput, stopInput, promptHint, hintText, assertNoBody, whoamiAs, identityOf,
  timed, turn, turnsUntil, holdClock, advance, follow, endsIn, settlesTo,
} from './helpers.js';

const P1 = 70001; // the chats' Claude Code process
const W1 = 72001; // waiter pids
const W2 = 72002;
const W3 = 72003;
const FAST = { pollMs: 20 };
const SLOW = { pollMs: 5000 }; // no poll between arming and the lifetime end
const LIFE = 400; // a short lifetime, in ms
const T = { timeout: 30_000 };

// isAlive with a set of dead pids that a test can change.
function liveness() {
  const dead = new Set();
  return { isAlive: (pid) => !dead.has(pid), kill: (pid) => dead.add(pid), dead };
}

// A set-up home, the test's store, a tool server for whoami, and a waiter
// starter for any chat (its promise, not awaited). Waiters still running when
// the test ends are aborted.
async function world(t) {
  const ctx = makeHome(t, { prefix: 'issue44-cc-' });
  const db = holdStore(ctx);
  const srv = await startServer(ctx);
  const env = envOf(ctx.home, ON_ENV);
  const P = await plugin();
  const stop = new AbortController();
  t.after(() => stop.abort());
  const live = liveness();
  const waiter = (session, selfPid, extra = {}) =>
    P.waiter({ env, home: ctx.home, input: stopInput(session), parentPid: P1, selfPid, isAlive: live.isAlive, signal: stop.signal, ...FAST, ...extra });
  const prompt = (session) => P.promptHook({ env, home: ctx.home, input: promptInput(session), parentPid: P1, isAlive: live.isAlive });
  return { ctx, db, srv, env, P, live, waiter, prompt };
}

// The exported renewal line, checked to be a string first.
function renewLine(P) {
  assert.equal(typeof P.RENEW_LINE, 'string', 'plugin.js exports RENEW_LINE, a string');
  return P.RENEW_LINE;
}
const renewal = (P) => ({ code: 2, stderr: renewLine(P) + '\n' });

// endsIn for waiters started at the same moment: moves the clock over `ms` in
// steps of one fast poll; each must still wait 1 ms before the end and end
// with it. Returns what each gave.
async function bothEndIn(t, waiters, ms, what) {
  await advance(t, ms - 1, FAST.pollMs);
  assert.deepEqual(waiters.map((seen) => seen.settled), waiters.map(() => false), `${what} still wait 1 ms before their lifetime ends`);
  await advance(t, 1);
  assert.deepEqual(waiters.map((seen) => seen.settled), waiters.map(() => true), `${what} ended at their lifetime end`);
  for (const seen of waiters) if (seen.error) throw seen.error;
  return waiters.map((seen) => seen.value);
}

// ============================================================ the renewal

// Spec "Idle for a day" (with a short lifetime): the renewal comes at the end
// of the full lifetime, never earlier.
test('a home chat idle to the end of its waiter\'s lifetime gets { code: 2, stderr: RENEW_LINE + "\\n" }, not before the lifetime ends, claiming nothing', T, async (t) => {
  const { ctx, db, srv, P, waiter } = await world(t);
  await whoamiAs(ctx, srv, 'chat-1', 'kq');
  await srv.end();
  holdClock(t);
  const { value, ms } = await timed(() => endsIn(t, follow(waiter('chat-1', W1, { lifetimeMs: LIFE })), LIFE, FAST.pollMs));
  assert.deepEqual(value, renewal(P));
  assert.ok(ms >= LIFE - 50, `it waited out its full lifetime (${ms} ms of ${LIFE})`);
  assert.deepEqual(db.announced(), [], 'the renewal claims nothing');
});

test('RENEW_LINE is one line starting with "heyfleet:", the same for two bots\' home chats, with no bot name, no count and no notice text', T, async (t) => {
  const { ctx, db, srv, P, waiter, prompt } = await world(t);
  const line = renewLine(P);
  assert.ok(line.startsWith('heyfleet:'), `starts with heyfleet: (${JSON.stringify(line)})`);
  assert.ok(!line.includes('\n'), 'one line');

  // Two bots with names that no ordinary word contains; the first has two
  // unread notices that a prompt has hinted already, the second none.
  await whoamiAs(ctx, srv, 'chat-1', 'kq7q');
  await whoamiAs(ctx, srv, 'chat-2', 'wx9z');
  await db.put({ bot: 'kq7q', wake: false, body: 'BODY-one for kq7q' });
  await db.put({ bot: 'kq7q', wake: false, body: 'BODY-two for kq7q' });
  assert.equal(await prompt('chat-1'), promptHint('kq7q', 2), 'set-up: both hinted');
  await srv.end();
  holdClock(t);
  const waiters = [follow(waiter('chat-1', W1, { lifetimeMs: LIFE })), follow(waiter('chat-2', W2, { lifetimeMs: LIFE }))];
  const [one, two] = await bothEndIn(t, waiters, LIFE, 'both waiters');
  assert.deepEqual(one, renewal(P), 'kq7q/home: the renewal, not the hint for its two unread');
  assert.deepEqual(two, renewal(P), 'wx9z/home: the same line');
  for (const bot of ['kq7q', 'wx9z']) assert.ok(!line.includes(bot), `no bot name (${bot})`);
  assert.notEqual(line, hintText('kq7q', 2), 'not the hint');
  assert.ok(!line.includes(hintText('kq7q', 2)), 'no hint inside it');
  assertNoBody(line, db.bodies(), 'RENEW_LINE');
});

test('a named chat (kq/review) gets { code: 0, stderr: "" } at its lifetime end, while kq/home gets the renewal', T, async (t) => {
  const { ctx, db, srv, P, waiter } = await world(t);
  await whoamiAs(ctx, srv, 'chat-home', 'kq');
  await whoamiAs(ctx, srv, 'chat-rev', 'kq', 'review');
  await srv.end();
  holdClock(t);
  const waiters = [follow(waiter('chat-rev', W1, { lifetimeMs: LIFE })), follow(waiter('chat-home', W2, { lifetimeMs: LIFE }))];
  const [rev, home] = await bothEndIn(t, waiters, LIFE, 'kq/review\'s and kq/home\'s waiters');
  assert.deepEqual(rev, { code: 0, stderr: '' }, 'no renewal for a named chat');
  assert.deepEqual(home, renewal(P), 'the contrast: kq/home is renewed');
  assert.deepEqual(db.announced(), []);
});

// Spec "Home moved before the renewal". pollMs is far longer than the
// lifetime, so only the waiter's check at its lifetime end can see the move.
test('a chat whose kq/home moved to another chat while its waiter ran gets no renewal: { code: 0, stderr: "" }; the new holder gets it', T, async (t) => {
  const { ctx, db, srv, P, waiter } = await world(t);
  await whoamiAs(ctx, srv, 'chat-1', 'kq');
  holdClock(t); // the tool server stays: whoami below needs none of its timers
  const running = follow(waiter('chat-1', W1, { ...SLOW, lifetimeMs: 800 }));
  await advance(t, 150);
  assert.equal(running.settled, false, 'chat 1\'s waiter is armed');
  await whoamiAs(ctx, srv, 'chat-2', 'kq'); // chat 2 takes kq/home during the wait
  assert.equal(await identityOf(ctx, 'chat-1'), null, 'set-up: chat 1 holds nothing now');
  assert.deepEqual(await endsIn(t, running, 650), { code: 0, stderr: '' }, 'no renewal for chat 1');
  assert.deepEqual(db.announced(), []);

  const second = follow(waiter('chat-2', W2, { lifetimeMs: LIFE }));
  assert.deepEqual(await endsIn(t, second, LIFE, FAST.pollMs), renewal(P), 'the contrast: chat 2, which holds kq/home now, is renewed');
});

test('a home chat whose process is gone at the lifetime end gets no renewal: { code: 0, stderr: "" }', T, async (t) => {
  const { ctx, db, srv, waiter, live } = await world(t);
  await whoamiAs(ctx, srv, 'chat-1', 'kq');
  await srv.end();
  holdClock(t);
  const running = follow(waiter('chat-1', W1, { ...SLOW, lifetimeMs: 800 }));
  await advance(t, 150);
  assert.equal(running.settled, false, 'armed');
  live.kill(P1); // only the check at the lifetime end can see it
  assert.deepEqual(await endsIn(t, running, 650), { code: 0, stderr: '' });
  assert.deepEqual(db.announced(), []);
});

test('an aborted waiter of a home chat gives no renewal: { code: 0, stderr: "" }', T, async (t) => {
  const { ctx, db, srv, waiter } = await world(t);
  await whoamiAs(ctx, srv, 'chat-1', 'kq');
  await srv.end();
  holdClock(t);
  const controller = new AbortController();
  const running = follow(waiter('chat-1', W1, { lifetimeMs: 600, signal: controller.signal }));
  await advance(t, 150, FAST.pollMs);
  assert.equal(running.settled, false, 'armed');
  controller.abort();
  await settlesTo(running, { code: 0, stderr: '' }, 'the waiter ends on abort, with no timer');
  await advance(t, 600, FAST.pollMs); // past where its lifetime would have ended
  assert.deepEqual(db.announced(), []);
});

// At that last check a notice newly due still wins. The
// notice is stored after the waiter armed, with no poll before the end.
for (const [what, wake] of [['a notice', true], ['a notice for information', false]]) test(`${what} stored just before the lifetime end wins over the renewal: the waiter gives the hint and claims it`, T, async (t) => {
  const { ctx, db, srv, P, waiter } = await world(t);
  await whoamiAs(ctx, srv, 'chat-1', 'kq');
  await srv.end();
  holdClock(t);
  const running = follow(waiter('chat-1', W1, { ...SLOW, lifetimeMs: 800 }));
  await advance(t, 150);
  assert.equal(running.settled, false, 'armed');
  const id = await db.put({ bot: 'kq', wake });
  const value = await endsIn(t, running, 650);
  assert.deepEqual(value, { code: 2, stderr: `${hintText('kq', 1)}\n` }, 'the hint, not the renewal line');
  assert.notEqual(value.stderr, renewLine(P) + '\n');
  assert.deepEqual(db.announced(), [{ message_id: id, chat_id: 'chat-1' }], 'claimed for chat 1');
  assert.equal(db.stateOf(id), 'unread');
});

test('the renewal claims and reads nothing: the announced table is unchanged and every notice stays unread', T, async (t) => {
  const { ctx, db, srv, P, waiter, prompt } = await world(t);
  await whoamiAs(ctx, srv, 'chat-1', 'kq');
  const claimedBefore = [await db.put({ bot: 'kq', wake: false }), await db.put({ bot: 'kq', wake: true })];
  assert.equal(await prompt('chat-1'), promptHint('kq', 2), 'set-up: both notices already claimed for chat 1');
  const other = await db.put({ bot: 'kx', wake: true }); // a bot nobody set up, no fallback chat
  const before = db.announced();
  await srv.end();
  holdClock(t);
  assert.deepEqual(await endsIn(t, follow(waiter('chat-1', W1, { lifetimeMs: LIFE })), LIFE, FAST.pollMs), renewal(P));
  assert.deepEqual(db.announced(), before, 'the announced table is unchanged');
  for (const id of [...claimedBefore, other]) assert.equal(db.stateOf(id), 'unread', `${id} stays unread`);
});

// Spec "Idle for a day", with short lifetimes: after the renewal a new waiter
// arms, and a notice after that still wakes it. isAlive is true for
// every pid, so only the cleared record lets the next waiters arm.
test('after a renewal the next Stop arms a new waiter, which renews again, and a later notice still wakes it', T, async (t) => {
  const { ctx, db, srv, P, waiter, prompt } = await world(t);
  await whoamiAs(ctx, srv, 'chat-1', 'kq');
  await srv.end();
  holdClock(t);
  const first = follow(waiter('chat-1', W1, { lifetimeMs: LIFE }));
  assert.deepEqual(await endsIn(t, first, LIFE, FAST.pollMs), renewal(P), 'day one: the renewal');
  assert.equal(await prompt('chat-1'), '', 'the renewal\'s tiny turn: nothing to hint');

  const second = follow(waiter('chat-1', W2, { lifetimeMs: LIFE }));
  await advance(t, 150, FAST.pollMs);
  assert.equal(second.settled, false, 'the next Stop arms a new waiter');
  assert.deepEqual(await endsIn(t, second, LIFE - 150, FAST.pollMs), renewal(P), 'day two: renewed again');

  const third = follow(waiter('chat-1', W3));
  await advance(t, 200, FAST.pollMs);
  assert.equal(third.settled, false, 'a third waiter arms');
  const id = await db.put({ bot: 'kq', wake: true });
  assert.deepEqual(await endsIn(t, third, FAST.pollMs), { code: 2, stderr: `${hintText('kq', 1)}\n` }, 'a notice still wakes it, at its next poll');
  assert.deepEqual(db.announced(), [{ message_id: id, chat_id: 'chat-1' }]);
});

// The last check runs in one transaction under the store's write
// lock. isAlive is called inside it; there, a write from another connection
// with a zero busy timeout gets SQLITE_BUSY.
test('the check at the lifetime end reads the chat\'s identity and liveness inside one write transaction', T, async (t) => {
  const { ctx, srv, P, waiter } = await world(t);
  await whoamiAs(ctx, srv, 'chat-1', 'kq');
  const probe = new DatabaseSync(storeFile(ctx.home), { timeout: 0 });
  ctx.s.onCleanup(() => probe.close());
  const seen = [];
  const tryWrite = () => {
    try {
      probe.exec('BEGIN IMMEDIATE');
      probe.exec('ROLLBACK');
      return 'write-possible';
    } catch (error) {
      const code = error.errcode & 0xff;
      if (code === 5 || code === 6) return 'busy';
      throw error;
    }
  };
  await srv.end();
  holdClock(t);
  const running = follow(waiter('chat-1', W1, { ...SLOW, lifetimeMs: 600, isAlive: () => { seen.push(tryWrite()); return true; } }));
  await advance(t, 150);
  assert.equal(running.settled, false, 'armed');
  const armed = seen.length;
  assert.deepEqual(await endsIn(t, running, 450), renewal(P));
  assert.ok(seen.length > armed, `isAlive was called at the lifetime end (${armed} calls at arming, ${seen.length} in all)`);
  assert.deepEqual([...new Set(seen)], ['busy'], 'every isAlive call came inside a write transaction');
});

// ============================================================ the record goes with the decision

// When the waiter decides to resolve 2 (the hint or
// the renewal), it clears its own record (state key claude-code/waiter/<chat>)
// in the same write transaction as that last look, and opens no further write
// transaction. Here another connection takes the store's write lock as soon as
// that look's transaction lets go (a microtask queued from inside it, through
// isAlive) and holds it; the waiter's result must not wait for that lock.
// Only a write can wait for it (SQLite's busy wait, a real-time wait inside
// the write), so the tests watch every statement that a connection of this
// process runs, and SQLite itself judges whether each one is a read: between
// the lock and the result, no connection but the test's own runs a statement
// that is not a read (2027-01-01: this replaced a check of the real time
// between the two; a first spy that looked for five leading keywords missed a
// write with a comment before it). The waiter gets busyTimeoutMs 0, so a wrong
// write fails at once instead of blocking 5 s.
// Limit: a second write that follows the look in the same synchronous stretch
// (no await between) runs before any microtask, so in one process these tests
// cannot tell it from a write in the look's own transaction; only another
// process racing for the lock could. They catch a waiter that yields (awaits)
// between its deciding look and a further write.
const waiterKey = (chat) => `claude-code/waiter/${chat}`;

// The actions of SQLite's authorizer that only read.
const READ_ACTIONS = new Set([constants.SQLITE_SELECT, constants.SQLITE_READ, constants.SQLITE_FUNCTION, constants.SQLITE_RECURSIVE]);
const onlyReads = (actions) => actions.length > 0 && actions.every(([code]) => READ_ACTIONS.has(code));

// Notes every statement that a connection of this process runs, through
// DatabaseSync exec and StatementSync run, get, all and iterate, with its
// connection, its text, and the actions SQLite compiled it into: each
// connection gets an authorizer that notes them and answers as the
// connection's own authorizer does (SQLITE_OK when it has none). `read` is
// true only when every action only reads; anything else is not a read: a
// write, a transaction, a pragma, or a statement the spy did not see compiled.
// A statement is noted before it runs, so a write that waits for a lock is
// noted too: through run, get and all when it is called, and through iterate
// at the first step of its iterator, since SQLite runs the statement only
// then (a write happens at the first step); an iterator that is never stepped
// runs nothing and is not noted. An exec text is compiled statement by
// statement as it runs, so it is noted, with the actions of all its
// statements, when it ends or fails. Put back when the test ends.
function spyStatements(t) {
  const D = DatabaseSync.prototype;
  const S = StatementSync.prototype;
  const kept = { exec: D.exec, prepare: D.prepare, setAuthorizer: D.setAuthorizer, run: S.run, get: S.get, all: S.all, iterate: S.iterate };
  const seen = [];
  const compiled = new WeakMap(); // statement -> { db, actions }
  const theirs = new Map(); // connection -> its own authorizer
  let actions = null; // the actions of what SQLite compiles now
  const authorizer = (db) => (...args) => {
    actions?.push([args[0], args[1]]);
    const own = theirs.get(db);
    return typeof own === 'function' ? own(...args) : constants.SQLITE_OK;
  };
  const watch = (db) => {
    if (theirs.has(db)) return;
    theirs.set(db, null);
    kept.setAuthorizer.call(db, authorizer(db));
  };
  const note = (db, sql, of) => seen.push({ db, sql: String(sql), actions: of, read: onlyReads(of) });
  D.setAuthorizer = function setAuthorizer(own) {
    theirs.set(this, own);
    return kept.setAuthorizer.call(this, authorizer(this));
  };
  D.prepare = function prepare(sql, ...rest) {
    watch(this);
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
    watch(this);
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
  t.after(() => {
    Object.assign(D, { exec: kept.exec, prepare: kept.prepare, setAuthorizer: kept.setAuthorizer });
    Object.assign(S, { run: kept.run, get: kept.get, all: kept.all, iterate: kept.iterate });
    for (const [db, own] of theirs) if (db.isOpen) kept.setAuthorizer.call(db, own ?? null);
  });
  return seen;
}

// `inner`, an iterator of StatementSync iterate, as an iterator that calls
// `first` once, just before its first step. next and return (and throw, had the
// original one) are passed on, so values, early exit and the clean-up that
// return does stay as they were; it is an Iterator, as the original is, so
// spreading, for-of and the iterator helpers step it through its own next.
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

// The spy's judgement, on a connection of its own: every way a write can be
// written counts as not a read, as does a statement compiled before the spy;
// plain reads count as reads.
test('the statement spy: writes with a comment, in lower case, after spaces, under WITH or with RETURNING are not reads; plain SELECTs are', (t) => {
  const d = new DatabaseSync(':memory:');
  t.after(() => d.close());
  d.exec('CREATE TABLE state (key TEXT PRIMARY KEY, value TEXT)');
  const early = d.prepare('SELECT value FROM state');
  const seen = spyStatements(t);
  const writes = [
    "/* cleanup */ DELETE FROM state WHERE key = 'x'",
    "-- note\nUPDATE state SET value = 'v' WHERE key = 'x'",
    "delete from state where key = 'x'",
    " \n\tDELETE FROM state WHERE key = 'x'",
    "WITH gone(key) AS (SELECT 'x') DELETE FROM state WHERE key IN (SELECT key FROM gone)",
    "DELETE FROM state WHERE key = 'x' RETURNING key",
    "INSERT OR IGNORE INTO state VALUES ('a', 'b')",
    "REPLACE INTO state VALUES ('a', 'c')",
  ];
  const reads = ["SELECT value FROM state WHERE key = 'x'", 'select count(*) from state', "  /* why */ SELECT key FROM state"];
  const judged = [];
  const judge = (sql, how, fn) => {
    const before = seen.length;
    fn();
    assert.equal(seen.length, before + 1, `${how} of ${JSON.stringify(sql)} adds one note of its own`);
    const last = seen.at(-1);
    judged.push([sql, how, last.sql === sql ? last.read : `noted as ${last.sql}`]);
  };
  for (const sql of [...writes, ...reads]) {
    for (const how of ['run', 'get', 'all']) judge(sql, how, () => d.prepare(sql)[how]());
    judge(sql, 'iterate', () => [...d.prepare(sql).iterate()]);
    judge(sql, 'exec', () => d.exec(sql));
  }
  for (const sql of ["SELECT 1; /* x */ delete from state where key = 'x'", 'SELECT 1; SELECT 2', 'BEGIN IMMEDIATE', 'COMMIT']) judge(sql, 'exec', () => d.exec(sql));
  judge(early.sourceSQL, 'all, compiled before the spy', () => early.all());
  assert.deepEqual(judged, [
    ...writes.flatMap((sql) => ['run', 'get', 'all', 'iterate', 'exec'].map((how) => [sql, how, false])),
    ...reads.flatMap((sql) => ['run', 'get', 'all', 'iterate', 'exec'].map((how) => [sql, how, true])),
    ["SELECT 1; /* x */ delete from state where key = 'x'", 'exec', false],
    ['SELECT 1; SELECT 2', 'exec', true],
    ['BEGIN IMMEDIATE', 'exec', false],
    ['COMMIT', 'exec', false],
    ['SELECT value FROM state', 'all, compiled before the spy', false],
  ]);
});

// An iterator is noted when it is first stepped, where SQLite runs its
// statement, not when it is made: a write made into an iterator before the
// lock and stepped under it must fall in the lock's window. The wrapped
// iterator gives what the original gives, however it is used.
test('the statement spy notes an iterator at its first step, not when it is made, and the iterator works as the original does', (t) => {
  const d = new DatabaseSync(':memory:');
  t.after(() => d.close());
  d.exec("CREATE TABLE state (key TEXT PRIMARY KEY, value TEXT); INSERT INTO state VALUES ('a', '1'), ('b', '2'), ('c', '3')");
  const SELECT = 'SELECT key FROM state ORDER BY key';
  const uses = (statement) => {
    const out = {};
    let it = statement.iterate();
    out.self = it[Symbol.iterator]() === it;
    out.tag = Object.prototype.toString.call(it);
    out.spread = [...it];
    it = statement.iterate();
    out.steps = [it.next(), typeof it.return === 'function' ? it.return() : 'no return', it.next()];
    it = statement.iterate();
    out.early = [];
    for (const row of it) {
      out.early.push(row);
      break;
    }
    out.afterBreak = it.next();
    out.again = [...statement.iterate()];
    out.helpers = statement.iterate().map((row) => row.key).take(2).toArray();
    out.hasThrow = typeof statement.iterate().throw;
    return out;
  };
  const original = uses(d.prepare(SELECT));
  const seen = spyStatements(t);
  assert.deepEqual(uses(d.prepare(SELECT)), original, 'the wrapped iterator gives what the original gives');

  const write = d.prepare("DELETE FROM state WHERE key = 'b' RETURNING key");
  const before = seen.length;
  const made = write.iterate();
  assert.equal(seen.length, before, 'making the iterator notes nothing');
  const marker = seen.length; // the marker: the iterator was made before it, and is first stepped after it
  const step = made.next();
  assert.deepEqual([step.done, { ...step.value }], [false, { key: 'b' }], 'its first step runs the DELETE');
  assert.deepEqual(seen.slice(marker).map((entry) => [entry.sql, entry.read]), [[write.sourceSQL, false]], 'the first step, after the marker, is noted, and as not a read');
  made.next();
  assert.equal(seen.length, marker + 1, 'a later step adds no note');
  const unused = d.prepare("DELETE FROM state WHERE key = 'c'").iterate();
  assert.equal(seen.length, marker + 1, 'an iterator that is never stepped is never noted');
  assert.equal(typeof unused.next, 'function');
  assert.deepEqual(d.prepare('SELECT key FROM state ORDER BY key').all().map((row) => row.key), ['a', 'c'], 'the unstepped DELETE ran nothing');
});

async function lockedAfterLastLook(t, { path: route }) {
  const seen = spyStatements(t); // before the test opens any connection
  const { ctx, db, srv, P, waiter } = await world(t);
  await whoamiAs(ctx, srv, 'chat-1', 'kq');
  await srv.end();
  holdClock(t);
  const other = new DatabaseSync(storeFile(ctx.home), { timeout: 0 });
  const mine = (connection) => connection === other || connection === db.store.db;
  let holding = false;
  const release = () => {
    if (holding) other.exec('ROLLBACK');
    holding = false;
  };
  ctx.s.onCleanup(() => {
    release();
    other.close();
  });
  const record = () => db.store.db.prepare('SELECT value FROM state WHERE key = ?').get(waiterKey('chat-1'))?.value;

  // The connection whose write transaction isAlive is called in: the waiter's.
  const looking = () => [...new Set(seen.map((entry) => entry.db))].find((c) => c !== undefined && !mine(c) && c.isOpen && c.isTransaction) ?? null;
  const began = (connection) => seen.some((entry) => entry.db === connection && entry.actions.some(([code, op]) => code === constants.SQLITE_TRANSACTION && op === 'BEGIN'));

  let armed = false;
  let queued = false;
  let lastLook = null; // the waiter's connection, in its deciding look
  let atLock = null; // how many statements were noted when the lock was taken
  let lockError = null;
  const isAlive = () => {
    if (armed && !queued) {
      queued = true;
      lastLook = looking();
      queueMicrotask(() => {
        try {
          other.exec('BEGIN IMMEDIATE');
          holding = true;
          atLock = seen.length;
        } catch (error) {
          lockError = error;
        }
      });
    }
    return true;
  };
  const extra = { busyTimeoutMs: 0, ...(route === 'renewal' ? { ...SLOW, lifetimeMs: 600, isAlive } : { isAlive }) };
  let atResult = null;
  let heldAtResult = false;
  let recordAtResolve;
  const atEnd = () => {
    atResult = seen.length;
    heldAtResult = holding;
  };
  const running = follow(waiter('chat-1', W1, extra).then(
    (value) => {
      atEnd();
      recordAtResolve = record();
      return value;
    },
    (error) => {
      atEnd();
      throw error;
    },
  ));
  await advance(t, 160, FAST.pollMs);
  assert.equal(running.settled, false, 'armed');
  assert.notEqual(record(), undefined, 'set-up: the armed waiter has its record');
  let id;
  if (route === 'hint') id = await db.put({ bot: 'kq', wake: true });
  armed = true;

  let value;
  try {
    value = await endsIn(t, running, route === 'renewal' ? 600 - 160 : FAST.pollMs); // the lifetime end, or the next poll
  } catch (error) {
    if (!running.error) throw error; // endsIn's own check; the waiter's error is thrown below
  }
  release();
  assert.equal(lockError, null, `the other connection took the write lock right after the last look (${lockError?.message})`);
  assert.equal(heldAtResult, true, 'the lock was taken before the waiter resolved');
  assert.ok(lastLook !== null && began(lastLook), 'contrast: the spy saw the waiter\'s connection begin the write transaction of its last look, before the lock');
  const whileHeld = seen.slice(atLock, atResult).filter((entry) => !mine(entry.db));
  assert.deepEqual(
    whileHeld.filter((entry) => !entry.read).map((entry) => entry.sql),
    [],
    `the held lock did not delay the result: no connection but the test's ran a statement that is not a read between the lock and the result (all they ran then: ${JSON.stringify(whileHeld.map((entry) => entry.sql))})`,
  );
  if (running.error) throw running.error;
  if (route === 'renewal') assert.deepEqual(value, renewal(P));
  else assert.deepEqual(value, { code: 2, stderr: `${hintText('kq', 1)}\n` });
  assert.equal(recordAtResolve, undefined, 'the waiter\'s record is gone when it resolves');
  if (route === 'hint') assert.deepEqual(db.announced(), [{ message_id: id, chat_id: 'chat-1' }]);
}

test('renewal: the waiter\'s record is cleared with its last look, and a write lock taken right after that look does not delay the result', T, async (t) => {
  await lockedAfterLastLook(t, { path: 'renewal' });
});

test('wake hint: the waiter\'s record is cleared with its claim, and a write lock taken right after that look does not delay the result', T, async (t) => {
  await lockedAfterLastLook(t, { path: 'hint' });
});

// ============================================================ the hook's time limit

// hooks.json keeps the Stop hook's timeout 86400 s.
test('hooks.json keeps the Stop hook\'s timeout at 86400, async with asyncRewake', () => {
  const hooks = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, 'hooks', 'hooks.json'), 'utf8'));
  const stop = hooks.hooks.Stop[0].hooks[0];
  assert.equal(stop.timeout, 86400);
  assert.equal(stop.async, true);
  assert.equal(stop.asyncRewake, true);
});

// The default lifetimeMs is 86_340_000 ms (under
// the hook's 86400 s). With Node's mock timers (Date, setTimeout, setInterval)
// and a pollMs longer than a day, a home chat's waiter with no lifetimeMs stays
// pending at 86_339_999 ms and renews at 86_340_000 ms. The tool server is
// ended before the clock is mocked, so only the waiter's timers are on it.
// setImmediate stays real: the test yields with it.
test('a home chat\'s waiter with the default lifetime stays pending at 86_339_999 ms and renews at 86_340_000 ms (mock clock)', T, async (t) => {
  const { ctx, db, srv, P, waiter } = await world(t);
  await whoamiAs(ctx, srv, 'chat-1', 'kq');
  await srv.end();
  const line = renewLine(P);
  const record = () => db.store.db.prepare('SELECT value FROM state WHERE key = ?').get(waiterKey('chat-1'))?.value;

  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: Date.now() });
  let result;
  const running = waiter('chat-1', W1, { pollMs: 86_400_000 }); // no lifetimeMs: the default
  running.then((value) => { result = value; }, (error) => { result = { error }; });
  assert.ok(await turnsUntil(() => record() !== undefined || result !== undefined), 'set-up: the waiter armed (its record is written)');
  for (let i = 0; i < 50; i += 1) await turn(); // let it schedule its wait
  assert.equal(result, undefined, 'pending once armed');

  t.mock.timers.tick(86_339_999);
  for (let i = 0; i < 200; i += 1) await turn();
  assert.equal(result, undefined, 'still pending at 86_339_999 ms');

  t.mock.timers.tick(1);
  assert.ok(await turnsUntil(() => result !== undefined), 'resolved at 86_340_000 ms');
  assert.deepEqual(result, { code: 2, stderr: line + '\n' }, 'the renewal at the default lifetime end');
  assert.deepEqual(db.announced(), []);
});
