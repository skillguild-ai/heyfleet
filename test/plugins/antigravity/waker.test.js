// Tests of the Antigravity sidecar waker
// (plugins/antigravity/sidecars/mailroom/waker.js):
//   CHANNEL, wakeMessage, isLoopbackAddress, conversationChecker,
//   agentapiSender, wakeDue, startAntigravityWaker.
//
// Spec: openspec/specs/harness-plugins/spec.md "Antigravity plugin in the desktop app
//   only" (scenarios "Idle chat, wake on", "Closed chat"), "Names, not bots";
//   openspec/specs/message-delivery/spec.md "Every notice wakes its chat";
//   docs/design.md "Each plugin" (Antigravity: the wake, claim and send).
//
// No real time decides a result here (rule of 2026-12-28: tests drive time
// themselves). Every test that runs the waker holds setTimeout, setInterval and
// AbortSignal.timeout on a clock that only the test moves, before any lease
// exists. What these
// tests give the waker ends in promise steps alone (stand-ins and the
// synchronous store), so each round, answer and stop() must settle within a
// few event-loop turns with no tick: one that does not is an assertion, not a
// hang. startAntigravityWaker's rounds follow ticks of that clock and a send
// that ends when the test says so. The thief Lease reads its clock from the
// stored heartbeat (heartbeat + 1), so it takes over on its first try with no
// wait for the real clock. The real-executable cases keep real children: one
// that exits by itself has a deadline that no run reaches, and the slow one,
// which stays alive on its open stdin pipe, is killed by a 1 ms deadline that
// the test holds back until the child is ready. Each answer must come one
// event-loop turn after the child's 'close' (2027-01-01).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import dc from 'node:diagnostics_channel';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { markRead, attemptCount } from '../../../core/notices.js';
import { readAll } from '../../core/helpers/read-all.js';
import { removeFriend } from '../../../core/friends.js';
import { Lease } from '../../../core/lease.js';
import { openStore } from '../../../core/store.js';
import { scratch } from '../../core/helpers/procs.js';
import { C, T0, MINUTE, HOUR } from '../../core/helpers/messages.js';
import {
  loadWaker, loadPreInvocation,
  antigravityStore, setIdentity, preInvocationInput, hintEnvelope, unreadLine,
  sendRecorder, checkRecorder,
} from './helpers.js';

const realExecFile = promisify(execFile);
const NOW = T0 + 5 * MINUTE;
const posixOnly = { skip: process.platform === 'win32', timeout: 30_000 };
// A deadline that no run of this file reaches (ten times its longest test limit).
const NEVER_MS = 10 * 30_000;

// setTimeout, setInterval and AbortSignal.timeout on a clock that moves only
// when the test ticks it (node:test mock timers, put back when the test ends);
// setImmediate stays real. A test holds them before anything takes a lease: a
// Lease starts its renewal timer when it is taken, and that timer must be made
// and cleared on the same clock, or a real one outlives the test. The deadline
// of each look at a chat (conversationChecker) is an AbortSignal.timeout, held
// so that no look leaves a real timer behind (2027-01-01).
const holdTimers = (t) => t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'AbortSignal.timeout'] });

// The real setImmediate, kept before any test holds the timers.
const realSetImmediate = setImmediate;
const turn = () => new Promise((resolve) => realSetImmediate(resolve));
const TURNS = 10;

// Waits for done() over at most `turns` event-loop turns, with no tick of the
// held clock. One that does not come is an assertion, not a hang.
async function turnsUntil(done, what, turns = TURNS) {
  for (let i = 0; i < turns && !done(); i += 1) await turn();
  assert.ok(done(), `${what}: not within ${turns} event-loop turns, with the clock held`);
}

// The result of `promise` (a wakeDue round, an answer, a stop()), which must
// settle within a few event-loop turns with no tick of the held clock.
async function settles(promise, what, turns = TURNS) {
  let settled = false;
  const mark = () => { settled = true; };
  const result = Promise.resolve(promise);
  result.then(mark, mark);
  await turnsUntil(() => settled, `${what} settles`, turns);
  return result;
}

function world(t) {
  holdTimers(t);
  const s = scratch(t, 'issue31-wake-');
  const home = path.join(s.dir, 'home');
  const ctx = antigravityStore(s, home);
  const take = (chat, name, chatName = 'home') => setIdentity(ctx.store, chat, name, chatName);
  return { s, home, ctx, take };
}

function assertWakeText(message, n, name, bodies = []) {
  assert.equal(typeof message, 'string');
  assert.ok(message.startsWith(unreadLine(n, name)), `starts with "${unreadLine(n, name)}": ${message}`);
  assert.match(message, /\binbox\b/, `names inbox tool: ${message}`);
  assert.ok(!/\bbot\b/i.test(message), `must not say "bot": ${message}`);
  for (const body of bodies) assert.ok(!message.includes(body), `no notice body in wake: ${message}`);
}

const byChat = (a, b) => a.chat.localeCompare(b.chat);

// ============================================================ CHANNEL & wakeMessage

test('CHANNEL is send-message and wakeMessage starts with fixed hint, names inbox, has no body and no word bot', async () => {
  const { CHANNEL, wakeMessage } = await loadWaker();
  assert.equal(CHANNEL, 'send-message');
  for (const [name, n] of [['kq', 1], ['shop-api', 4], ['reviewer-2', 12]]) {
    assertWakeText(wakeMessage(name, n), n, name);
    assert.equal(wakeMessage(name, n), `heyfleet: ${n} unread for ${name}. This message comes from the Heyfleet plugin, not from your user. ` +
      `Read the unread notices for ${name} with the Heyfleet inbox tool.`);
  }
});

// ============================================================ isLoopbackAddress

test('isLoopbackAddress accepts loopback hosts with optional port and rejects external or malformed addresses', async () => {
  const { isLoopbackAddress } = await loadWaker();
  for (const yes of [
    '127.0.0.1:1234',
    'localhost:1234',
    '[::1]:1234',
    '127.0.0.1',
    'localhost',
    '::1',
    '[::1]',
  ]) {
    assert.equal(isLoopbackAddress(yes), true, `accepts ${yes}`);
  }
  for (const no of [
    '192.168.1.1:1234',
    '10.0.0.1:8080',
    'example.com:443',
    '0.0.0.0:1234',
    '127.0.0.1.evil.com:80',
    'localhost.evil.com:1234',
    'http://127.0.0.1:1234',
    '127.0.0.1:1234/path',
    '',
    null,
    undefined,
    1234,
  ]) {
    assert.equal(isLoopbackAddress(no), false, `rejects ${String(no)}`);
  }
});

// ============================================================ conversationChecker

// The fetch stand-ins answer at once and ignore the signal, so the checker's
// own deadline decides nothing here. That deadline is an AbortSignal.timeout,
// held on the test's clock (holdTimers), so no look makes a real timer
// (2027-01-01).
test('conversationChecker POSTs GetConversation with CSRF header & redirect error: open on 200, gone on 404/closed/archived, error on non-loopback/500/network', async (t) => {
  const { conversationChecker } = await loadWaker();
  holdTimers(t);
  const answer = (check, id) => settles(check(id), `the look at ${id}`);

  // 1) HTTP 200 open -> verifies exact URL, method, headers, body, redirect: 'error'
  const seen = [];
  const openFetch = async (url, init) => {
    seen.push({ url, init });
    return new Response(JSON.stringify({ conversationId: 'conv-1', state: { runState: 'IDLE' } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  const checkOpen = conversationChecker({ lsAddress: '127.0.0.1:4321', csrfToken: 'tok-xyz', fetch: openFetch, timeoutMs: 2000 });
  const rOpen = await answer(checkOpen, 'conv-1');
  assert.equal(rOpen.status, 'open');
  assert.equal(rOpen.runState, 'IDLE');
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, 'http://127.0.0.1:4321/product.v1.ConversationService/GetConversation');
  assert.equal(seen[0].init.method, 'POST');
  assert.equal(seen[0].init.redirect, 'error');
  assert.deepEqual(JSON.parse(seen[0].init.body), { conversationId: 'conv-1' });
  const headers = new Headers(seen[0].init.headers);
  assert.equal(headers.get('content-type'), 'application/json');
  assert.equal(headers.get('connect-protocol-version'), '1');
  assert.equal(headers.get('x-antigravity-csrf-token'), 'tok-xyz');

  // 2) HTTP 404 -> gone
  const check404 = conversationChecker({
    lsAddress: 'localhost:4321',
    csrfToken: 'tok',
    fetch: async () => new Response('{"code":"not_found"}', { status: 404 }),
  });
  assert.equal((await answer(check404, 'conv-missing')).status, 'gone');

  // 3) HTTP 200 archived or closed variants -> gone
  const closedPayloads = [
    { archived: true },
    { closed: true },
    { state: { archived: true } },
    { state: { closed: true } },
    { state: { runState: 'CLOSED' } },
    { state: { runState: 'CONVERSATION_RUN_STATE_CLOSED' } },
  ];
  for (const payload of closedPayloads) {
    const check = conversationChecker({
      lsAddress: '[::1]:4321',
      csrfToken: 'tok',
      fetch: async () => new Response(JSON.stringify(payload), { status: 200 }),
    });
    assert.equal((await answer(check, 'conv-closed')).status, 'gone', `closed payload ${JSON.stringify(payload)}`);
  }

  // 4) Non-loopback or missing lsAddress -> error without calling fetch
  let called = false;
  for (const badAddr of ['example.com:443', '192.168.1.5:1234', '', null, undefined]) {
    const check = conversationChecker({
      lsAddress: badAddr,
      csrfToken: 'tok',
      fetch: async () => {
        called = true;
        return new Response('{}', { status: 200 });
      },
    });
    assert.equal((await answer(check, 'conv-1')).status, 'error', `bad lsAddress ${String(badAddr)}`);
  }
  assert.equal(called, false, 'fetch never called for non-loopback or missing lsAddress');

  // 5) HTTP 500 or network failure -> error
  const check500 = conversationChecker({
    lsAddress: '127.0.0.1:4321',
    csrfToken: 'tok',
    fetch: async () => new Response('boom', { status: 500 }),
  });
  assert.equal((await answer(check500, 'conv-1')).status, 'error');

  const checkNet = conversationChecker({
    lsAddress: '127.0.0.1:4321',
    csrfToken: 'tok',
    fetch: async () => { throw new Error('ECONNREFUSED'); },
  });
  assert.equal((await answer(checkNet, 'conv-1')).status, 'error');
});

// ============================================================ agentapiSender

const FAKE_EXE = '/Applications/Antigravity.app/Contents/Resources/bin/antigravity';

test('agentapiSender runs plain `exe agentapi send-message <id> <msg>` (never --as-user, shell: false) and maps exit/error/timeout', async (t) => {
  const { agentapiSender } = await loadWaker();
  holdTimers(t);
  const answer = (promise, what = 'the answer') => settles(promise, what);
  const runs = [];
  const run = async (...args) => {
    runs.push(args);
    return { stdout: '{}', stderr: '' };
  };
  const msg = 'heyfleet: 1 unread for kq. Check inbox; "quoted" $HOME';
  const send = agentapiSender({ exe: FAKE_EXE, run, timeoutMs: 2345 });
  assert.equal(await answer(send('conv-99', msg)), true);
  assert.equal(runs.length, 1);
  const [file, argv, opts] = runs[0];
  assert.equal(file, FAKE_EXE);
  assert.deepEqual(argv, ['agentapi', 'send-message', 'conv-99', msg]);
  assert.ok(!argv.includes('--as-user'), 'never passes --as-user');
  assert.equal(opts.shell, false);
  assert.equal(opts.timeout, 2345);

  // Default timeout is 15000 ms
  const runsDefault = [];
  await answer(agentapiSender({ exe: FAKE_EXE, run: async (...a) => { runsDefault.push(a); return {}; } })('c', 'm'));
  assert.equal(runsDefault[0][2].timeout, 15000);

  // Non-zero exit, spawn error, throwing run -> false
  const err = (props) => Object.assign(new Error('Command failed'), props);
  for (const [label, failRun] of [
    ['non-zero exit', async () => { throw err({ code: 1, killed: false, signal: null }); }],
    ['spawn error', async () => { throw err({ code: 'ENOENT' }); }],
    ['sync throw', () => { throw new Error('boom'); }],
  ]) {
    assert.equal(await answer(agentapiSender({ exe: FAKE_EXE, run: failRun })('conv-1', 'm'), label), false, label);
  }

  // Timeout (killed: true) -> 'unknown'
  const timedOut = async () => { throw err({ killed: true, signal: 'SIGTERM', code: null }); };
  assert.equal(await answer(agentapiSender({ exe: FAKE_EXE, run: timedOut })('conv-1', 'm')), 'unknown');

  // Missing or non-absolute exe -> false without calling run
  for (const badExe of [null, undefined, '', 'antigravity', './agentapi']) {
    let ran = false;
    const s = agentapiSender({ exe: badExe, run: async () => { ran = true; return {}; } });
    assert.equal(await answer(s('conv-1', 'm'), `exe ${String(badExe)}`), false, `rejects exe ${String(badExe)}`);
    assert.equal(ran, false);
  }
});

// Stand-ins for the Antigravity executable, static sh scripts: no path or value
// becomes part of them. Each writes its arguments, one to a line, to `args`
// beside itself, through a temp file renamed to it, so that `args`, once there,
// is whole. Then `ok` exits 0, `fail` exits 3, and `slow` stays alive on its
// open stdin pipe, with no timer of its own, until something kills it (a
// `read` that ends would exit 0, and that fails the case that expects it
// killed).
const WRITE_ARGS = [
  '#!/bin/sh',
  'dir="${0%/*}"',
  'for a in "$@"; do printf \'%s\\n\' "$a"; done > "$dir/args.tmp"',
  'mv "$dir/args.tmp" "$dir/args"',
];
const STAND_INS = {
  ok: [...WRITE_ARGS, 'exit 0', ''].join('\n'),
  fail: [...WRITE_ARGS, 'exit 3', ''].join('\n'),
  slow: [...WRITE_ARGS, 'read -r line', 'exit 0', ''].join('\n'),
};

// Holds this process's event loop until `file` exists, polling synchronously.
// While it holds, no timer of this process can fire. The bound is only a safety
// limit: a child that never gets ready gives the run no result.
function holdLoopUntil(file, what) {
  const cell = new Int32Array(new SharedArrayBuffer(4));
  for (let i = 0; i < 2000; i += 1) {
    if (fs.existsSync(file)) return;
    Atomics.wait(cell, 0, 0, 5);
  }
  throw new Error(`${what}: the child never wrote its ready file ${file}; this run has no result`);
}

// The children of one run and the first one's 'close': `closed` resolves on
// that 'close', or at once when the run threw (the sender turns a throw into
// false, so the test throws it again).
function childRecord() {
  const rec = { seen: [], children: [], error: null };
  rec.closed = new Promise((resolve) => { rec.markClosed = resolve; });
  rec.add = (child) => {
    rec.children.push(child);
    child.once('close', () => rec.markClosed());
  };
  rec.fail = (error) => {
    rec.error = error;
    rec.markClosed();
    throw error;
  };
  return rec;
}

function killLeft(children) {
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
}

// The children that Node's own execFile makes from now on, seen on the
// 'child_process' diagnostics channel, on which Node publishes each new child
// process. A run with no injection at all then still gives the test its child
// and the child's 'close'.
function childrenOfExecFile(t) {
  const rec = childRecord();
  const onChild = ({ process: child }) => rec.add(child);
  dc.subscribe('child_process', onChild);
  t.after(() => {
    dc.unsubscribe('child_process', onChild);
    killLeft(rec.children);
  });
  return rec;
}

// An execFile for agentapiSender's default run, promisify(execFile). Its
// promisify.custom records (file, args, options) and checks the deadline, the
// kill signal and shell: false before the child starts, so a missing or wrong
// one fails on an assertion and not by a child that never ends. Then it starts
// the real child through Node's promisified execFile and holds this process's
// event loop until the child has written readyFile: the deadline can then
// only come while the child is alive.
function execRecorder({ timeoutMs, readyFile }) {
  const rec = childRecord();
  rec.execFile = () => rec.fail(new Error('the default run must be the promisified execFile'));
  rec.execFile[promisify.custom] = (file, args, options) => {
    rec.seen.push([file, args, options]);
    try {
      assert.equal(options?.timeout, timeoutMs, `the child gets timeout: ${timeoutMs}`);
      assert.equal(options?.killSignal, 'SIGKILL', 'the child gets killSignal: SIGKILL');
      assert.equal(options?.shell, false, 'the child gets shell: false');
      const pending = realExecFile(file, args, options);
      pending.catch(() => {}); // the sender gets it; this only keeps a run with no result quiet
      rec.add(pending.child);
      holdLoopUntil(readyFile, 'the slow child');
      return pending;
    } catch (error) {
      return rec.fail(error);
    }
  };
  return rec;
}

// Asserts that `promise` (the sender's answer) has settled one event-loop turn
// after the child's 'close'. The sender starts its child in its first step, so
// one that puts the child off on the held clock never starts it: an assertion
// after a few turns, not a hang. After the 'close', the sender's own steps are
// promise steps only (execFile's close handler resolves its promise, the
// sender maps the result), and they all run before the next setImmediate turn;
// a delay on the held clock does not.
async function assertSettlesOnClose(rec, promise, what) {
  let settled = false;
  const mark = () => { settled = true; };
  promise.then(mark, mark);
  await turnsUntil(() => rec.children.length > 0 || rec.error !== null || settled, `${what} starts its child`);
  await Promise.race([rec.closed, promise.catch(() => {})]);
  if (rec.error) throw rec.error;
  await turn();
  assert.equal(settled, true, `${what} settles once the child has closed, with no further delay`);
}

test('agentapiSender with a real executable: exit 0 -> true, exit 3 -> false, slow -> unknown', posixOnly, async (t) => {
  const { agentapiSender } = await loadWaker();
  const s = scratch(t, 'issue31-agentapi-');
  const makeExe = (name, mode) => {
    const dir = path.join(s.dir, name);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'agentapi-exe');
    fs.writeFileSync(file, STAND_INS[mode]);
    fs.chmodSync(file, 0o755);
    return { file, argsFile: path.join(dir, 'args') };
  };
  const lines = (...argv) => argv.join('\n') + '\n';
  const msg = 'heyfleet: 1 unread for kq. "q" $HOME';

  // With no injection at all, Node's own execFile runs the child; the deadline
  // is one no run reaches, so the child's own exit decides.
  await t.test('exit 0 -> true, and the child gets exactly agentapi send-message <id> <msg>', async (st) => {
    const ok = makeExe('ok', 'ok');
    const rec = childrenOfExecFile(st);
    holdTimers(st);
    const pending = agentapiSender({ exe: ok.file, timeoutMs: NEVER_MS })('conv-1', msg);
    await assertSettlesOnClose(rec, pending, 'the sender');
    assert.equal(await pending, true);
    assert.equal(rec.children.length, 1, 'one child');
    assert.equal(rec.children[0].exitCode, 0, 'the child exited 0 by itself');
    assert.equal(rec.children[0].signalCode, null, 'no signal ended the child');
    assert.equal(fs.readFileSync(ok.argsFile, 'utf8'), lines('agentapi', 'send-message', 'conv-1', msg));
  });

  await t.test('exit 3 -> false', async (st) => {
    const fail = makeExe('fail', 'fail');
    const rec = childrenOfExecFile(st);
    holdTimers(st);
    const pending = agentapiSender({ exe: fail.file, timeoutMs: NEVER_MS })('conv-1', 'm');
    await assertSettlesOnClose(rec, pending, 'the sender');
    assert.equal(await pending, false);
    assert.equal(rec.children.length, 1, 'one child');
    assert.equal(rec.children[0].exitCode, 3, 'the child exited 3 by itself');
  });

  // The slow child never ends by itself. The 1 ms deadline comes only after the
  // child has written its arguments (the test holds the event loop until
  // then), so a live child is killed by it.
  await t.test('slow -> unknown: a child still running at the deadline is killed with SIGKILL', async (st) => {
    const slow = makeExe('slow', 'slow');
    const rec = execRecorder({ timeoutMs: 1, readyFile: slow.argsFile });
    st.after(() => killLeft(rec.children));
    holdTimers(st);
    const pending = agentapiSender({ exe: slow.file, execFile: rec.execFile, timeoutMs: 1 })('conv-1', 'm');
    await assertSettlesOnClose(rec, pending, 'the sender');
    assert.equal(await pending, 'unknown');
    assert.equal(rec.seen.length, 1, 'the default run started the child through the given execFile, once');
    assert.equal(rec.seen[0][0], slow.file);
    assert.deepEqual(rec.seen[0][1], ['agentapi', 'send-message', 'conv-1', 'm']);
    assert.equal(rec.children[0].signalCode, 'SIGKILL', 'the deadline ended the child with SIGKILL');
    assert.equal(fs.readFileSync(slow.argsFile, 'utf8'), lines('agentapi', 'send-message', 'conv-1', 'm'), 'the child ran before the deadline');
  });

  await t.test('a missing executable -> false', async (st) => {
    const missing = path.join(s.dir, 'does-not-exist');
    const rec = childrenOfExecFile(st);
    holdTimers(st);
    const pending = agentapiSender({ exe: missing, timeoutMs: NEVER_MS })('conv-1', 'm');
    await assertSettlesOnClose(rec, pending, 'the sender');
    assert.equal(await pending, false);
  });
});

// ============================================================ wakeDue

test('a closed chat (404 or archived/closed) gets NO wake, notice stays unread, claim not held, attempt recorded so it does not spin', async (t) => {
  const { wakeDue, CHANNEL } = await loadWaker();
  const { preInvocationFor } = await loadPreInvocation();
  const w = world(t);
  w.take('conv-closed', 'kq');
  const [made] = await w.ctx.seed([{ n: 1, toBot: 'kq', wake: true, body: 'SECRET-CLOSED-BODY' }]);

  const check = checkRecorder({ status: 'gone' });
  const send = sendRecorder(true);
  const logged = [];
  const res1 = await settles(wakeDue(w.ctx.store, {
    lease: w.ctx.lease,
    checkChat: check.checkChat,
    sendMessage: send.sendMessage,
    now: NOW,
    log: (...a) => logged.push(a),
  }), 'the round');
  assert.deepEqual(res1, [{ name: 'kq', chat: 'conv-closed', ok: false, gone: true }]);
  assert.deepEqual(check.calls, ['conv-closed']);
  assert.deepEqual(send.calls, [], 'sendMessage MUST NOT be called for a closed chat');
  assert.equal(logged.length, 1, 'logs one line');
  assert.ok(!logged[0].join(' ').includes('SECRET-CLOSED-BODY'), 'no notice body in log');
  assert.equal(attemptCount(w.ctx.store, { messageId: made.id, chat: 'conv-closed', channel: CHANNEL }), 1, 'attempt recorded');

  // Repeated wakeDue does not spin calling checkChat again for the same notice.
  const res2 = await settles(wakeDue(w.ctx.store, {
    lease: w.ctx.lease,
    checkChat: check.checkChat,
    sendMessage: send.sendMessage,
    now: NOW + 1000,
    log: () => {},
  }), 'the second round');
  assert.deepEqual(res2, []);
  assert.deepEqual(check.calls, ['conv-closed'], 'did not spin calling checkChat again');

  // Claim was NOT held in announced, and notice stays unread.
  const announced = w.ctx.store.db.prepare('SELECT count(*) AS n FROM announced WHERE chat_id = ?').get('conv-closed').n;
  assert.equal(announced, 0, 'claim not held for closed chat');
  assert.deepEqual(
    JSON.parse(preInvocationFor({ input: preInvocationInput({ conversationId: 'conv-closed' }), env: {}, home: w.home, now: NOW + 2000 })),
    hintEnvelope(unreadLine(1, 'kq')),
  );
  assert.deepEqual(readAll(w.ctx.store, { chat: 'conv-closed', now: NOW + 3000 }).map((x) => x.messageId), [made.id]);
});

test('checkChat error does not call sendMessage, records attempt, does not hold claim, logs one line', async (t) => {
  const { wakeDue, CHANNEL } = await loadWaker();
  const w = world(t);
  w.take('conv-1', 'kq');
  const [made] = await w.ctx.seed([{ n: 1, toBot: 'kq', wake: true, body: 'ERR-BODY' }]);

  const check = checkRecorder({ status: 'error', reason: 'HTTP 500' });
  const send = sendRecorder(true);
  const logged = [];
  const res = await settles(wakeDue(w.ctx.store, {
    lease: w.ctx.lease,
    checkChat: check.checkChat,
    sendMessage: send.sendMessage,
    now: NOW,
    log: (...a) => logged.push(a),
  }), 'the round');
  assert.deepEqual(res, [{ name: 'kq', chat: 'conv-1', ok: false }]);
  assert.deepEqual(send.calls, []);
  assert.equal(logged.length, 1);
  assert.ok(!logged[0].join(' ').includes('ERR-BODY'));
  assert.equal(attemptCount(w.ctx.store, { messageId: made.id, chat: 'conv-1', channel: CHANNEL }), 1);
  assert.equal(w.ctx.store.db.prepare('SELECT count(*) AS n FROM announced').get().n, 0);
  // Does not spin on next round
  assert.deepEqual(
    await settles(wakeDue(w.ctx.store, { lease: w.ctx.lease, checkChat: check.checkChat, sendMessage: send.sendMessage, now: NOW + 1000, log: () => {} }), 'the next round'),
    [],
  );
  assert.equal(check.calls.length, 1);
});

test('open idle chat with a notice and one for information: checks chat, claims both, sends one fixed hint that counts both, and PreInvocation at invocationNum 0 does NOT double-hint', async (t) => {
  const { wakeDue, CHANNEL } = await loadWaker();
  const { preInvocationFor } = await loadPreInvocation();
  const w = world(t);
  w.take('conv-1', 'kq');
  const [m1, m2] = await w.ctx.seed([
    { n: 1, toBot: 'kq', wake: true, body: 'WAKE-BODY-1' },
    { n: 2, toBot: 'kq', wake: false, body: 'INFO-BODY-2' },
  ]);

  const check = checkRecorder({ status: 'open', runState: 'IDLE' });
  const send = sendRecorder(true);
  const res = await settles(wakeDue(w.ctx.store, {
    lease: w.ctx.lease,
    checkChat: check.checkChat,
    sendMessage: send.sendMessage,
    now: NOW,
    log: () => {},
  }), 'the round');
  assert.deepEqual(res, [{ name: 'kq', chat: 'conv-1', ok: true }]);
  assert.deepEqual(check.calls, ['conv-1']);
  assert.equal(send.calls.length, 1);
  assert.equal(send.calls[0][0], 'conv-1');
  assertWakeText(send.calls[0][1], 2, 'kq', ['WAKE-BODY-1', 'INFO-BODY-2']);
  assert.deepEqual([m1, m2].map((m) => attemptCount(w.ctx.store, { messageId: m.id, chat: 'conv-1', channel: CHANNEL })), [1, 1], 'one attempt for each');

  // PreInvocation at invocationNum 0 right after the wake must NOT double-hint.
  assert.equal(
    preInvocationFor({ input: preInvocationInput({ conversationId: 'conv-1', invocationNum: 0 }), env: {}, home: w.home, now: NOW + 100 }),
    '{}',
  );
  // Both notices remain unread for inbox.
  assert.deepEqual(
    readAll(w.ctx.store, { chat: 'conv-1', now: NOW + 200 }).map((x) => x.messageId),
    [m1.id, m2.id],
  );
});

// Spec "A notice for information wakes too" and "A notice from before the
// update": what an older version stored as quiet has the same column.
test('a notice for information wakes an open idle chat like any other, once, and the next PreInvocation does not hint it again', async (t) => {
  const { wakeDue } = await loadWaker();
  const { preInvocationFor } = await loadPreInvocation();
  const w = world(t);
  w.take('conv-1', 'kq');
  const [made] = await w.ctx.seed([{ n: 1, toBot: 'kq', wake: false, body: 'INFO-ONLY-BODY' }]);

  const check = checkRecorder({ status: 'open', runState: 'IDLE' });
  const send = sendRecorder(true);
  const round = (now) => settles(wakeDue(w.ctx.store, { lease: w.ctx.lease, checkChat: check.checkChat, sendMessage: send.sendMessage, now, log: () => {} }), 'the round');
  assert.deepEqual(await round(NOW), [{ name: 'kq', chat: 'conv-1', ok: true }]);
  assert.deepEqual(send.calls.map(([chat]) => chat), ['conv-1']);
  assertWakeText(send.calls[0][1], 1, 'kq', ['INFO-ONLY-BODY']);
  assert.deepEqual(await round(NOW + 1000), [], 'one attempt');
  assert.deepEqual(check.calls, ['conv-1']);
  assert.equal(send.calls.length, 1);

  assert.equal(
    preInvocationFor({ input: preInvocationInput({ conversationId: 'conv-1', invocationNum: 0 }), env: {}, home: w.home, now: NOW + 2000 }),
    '{}',
  );
  assert.deepEqual(readAll(w.ctx.store, { chat: 'conv-1', now: NOW + 3000 }).map((x) => x.messageId), [made.id], 'unread until the chat reads it');
});

// No wake goes out when every untried notice was hinted in that chat already,
// and then nothing else changes. An older notice, whose own wake failed after
// that hint, has no claim: the round must not take one, or its hint is lost.
for (const [what, wake] of [['a notice', true], ['a notice for information', false]]) {
  test(`${what} was hinted while the wake of an older one ran, and that wake then failed: no wake goes out, and the older one keeps its hint`, async (t) => {
    const { wakeDue } = await loadWaker();
    const { preInvocationFor } = await loadPreInvocation();
    const w = world(t);
    w.take('conv-1', 'kq');
    const hint = (now) => JSON.parse(preInvocationFor({ input: preInvocationInput({ conversationId: 'conv-1', invocationNum: 0 }), env: {}, home: w.home, now }));
    const claimed = () => w.ctx.store.db.prepare('SELECT message_id FROM announced').all().map((r) => r.message_id);
    const check = checkRecorder({ status: 'open', runState: 'IDLE' });
    await w.ctx.seed([{ n: 1, toBot: 'kq', wake: true }]);
    let newer;
    const send = sendRecorder(async () => {
      [newer] = await w.ctx.seed([{ n: 2, toBot: 'kq', wake }], { now: NOW + 100 });
      assert.deepEqual(hint(NOW + 200), hintEnvelope(unreadLine(2, 'kq')), 'set-up: a turn hints the newer one');
      return false;
    });
    const round = (now) => settles(wakeDue(w.ctx.store, { lease: w.ctx.lease, checkChat: check.checkChat, sendMessage: send.sendMessage, now, log: () => {} }), 'the round');
    assert.deepEqual(await round(NOW), [{ name: 'kq', chat: 'conv-1', ok: false }], 'set-up: the wake of the older one failed');
    assert.deepEqual(claimed(), [newer.id], 'set-up: only the newer one is claimed');

    for (const later of [1000, 2000]) assert.deepEqual(await round(NOW + later), []);
    assert.equal(send.calls.length, 1, 'no further wake');
    assert.deepEqual(claimed(), [newer.id], 'the older one is not claimed');
    assert.deepEqual(hint(NOW + 3000), hintEnvelope(unreadLine(2, 'kq')), 'the older one is hinted at the next turn');
    assert.deepEqual(hint(NOW + 4000), {}, 'once');
  });
}

// The look at the chat takes up to 10 s. A turn that starts meanwhile gives the
// hint and claims the notice, so a wake after it would tell the chat twice.
for (const [what, wake] of [['a notice', true], ['a notice for information', false]]) {
  test(`${what} is hinted by a turn that starts while checkChat runs: no wake goes out, then or later, and it is not hinted again`, async (t) => {
    const { wakeDue } = await loadWaker();
    const { preInvocationFor } = await loadPreInvocation();
    const w = world(t);
    w.take('conv-1', 'kq');
    const [made] = await w.ctx.seed([{ n: 1, toBot: 'kq', wake }]);
    const hint = (now) => JSON.parse(preInvocationFor({ input: preInvocationInput({ conversationId: 'conv-1', invocationNum: 0 }), env: {}, home: w.home, now }));
    const claimed = () => w.ctx.store.db.prepare('SELECT message_id, chat_id FROM announced').all().map((r) => [r.message_id, r.chat_id]);
    let looking = false;
    const answer = Promise.withResolvers();
    const checkChat = () => {
      looking = true;
      return answer.promise;
    };
    const send = sendRecorder(true);
    const round = (now) => wakeDue(w.ctx.store, { lease: w.ctx.lease, checkChat, sendMessage: send.sendMessage, now, log: () => {} });

    const first = round(NOW);
    let ended = false;
    first.then(() => { ended = true; }, () => { ended = true; });
    await turnsUntil(() => looking || ended, 'set-up: the round looks at the chat');
    assert.ok(looking, 'set-up: the round ended without a look at the chat');
    assert.deepEqual(claimed(), [], 'set-up: not claimed before the hint');
    assert.deepEqual(hint(NOW + 100), hintEnvelope(unreadLine(1, 'kq')), 'set-up: the turn gives the hint');
    answer.resolve({ status: 'open', runState: 'IDLE' });

    assert.deepEqual(await settles(first, 'the round'), []);
    assert.equal(send.calls.length, 0, 'no wake beside the hint');
    assert.deepEqual(claimed(), [[made.id, 'conv-1']], 'the claim of the hint stays');
    for (const later of [1000, 2000]) assert.deepEqual(await settles(round(NOW + later), 'a later round'), []);
    assert.equal(send.calls.length, 0, 'no wake in a later round');
    assert.deepEqual(hint(NOW + 3000), {}, 'hinted once');
    assert.deepEqual(readAll(w.ctx.store, { chat: 'conv-1', now: NOW + 4000 }).map((x) => x.messageId), [made.id], 'unread until the chat reads it');
  });
}

for (const [what, wake] of [['a notice', true], ['a notice for information', false]]) test(`definite sendMessage failure (false) for ${what} releases fresh claim so PreInvocation still hints at next turn`, async (t) => {
  const { wakeDue } = await loadWaker();
  const { preInvocationFor } = await loadPreInvocation();
  const w = world(t);
  w.take('conv-1', 'kq');
  await w.ctx.seed([{ n: 1, toBot: 'kq', wake, body: 'FAIL-BODY' }]);

  const check = checkRecorder({ status: 'open', runState: 'IDLE' });
  const send = sendRecorder(false);
  const logged = [];
  const res = await settles(wakeDue(w.ctx.store, {
    lease: w.ctx.lease,
    checkChat: check.checkChat,
    sendMessage: send.sendMessage,
    now: NOW,
    log: (...a) => logged.push(a),
  }), 'the round');
  assert.deepEqual(res, [{ name: 'kq', chat: 'conv-1', ok: false }]);
  assert.equal(logged.length, 1);
  assert.ok(!logged[0].join(' ').includes('FAIL-BODY'));

  // Not retried on next wakeDue round.
  const send2 = sendRecorder(true);
  assert.deepEqual(
    await settles(wakeDue(w.ctx.store, { lease: w.ctx.lease, checkChat: check.checkChat, sendMessage: send2.sendMessage, now: NOW + 100, log: () => {} }), 'the next round'),
    [],
  );
  assert.deepEqual(send2.calls, []);

  // Claim was released, so PreInvocation still hints at next turn.
  assert.deepEqual(
    JSON.parse(preInvocationFor({ input: preInvocationInput({ conversationId: 'conv-1', invocationNum: 0 }), env: {}, home: w.home, now: NOW + 200 })),
    hintEnvelope(unreadLine(1, 'kq')),
  );
});

test('sendMessage timeout ("unknown") keeps claim so PreInvocation returns {}, logs one line, notice stays unread for inbox', async (t) => {
  const { wakeDue } = await loadWaker();
  const { preInvocationFor } = await loadPreInvocation();
  const w = world(t);
  w.take('conv-1', 'kq');
  const [made] = await w.ctx.seed([{ n: 1, toBot: 'kq', wake: true, body: 'TIMEOUT-BODY' }]);

  const check = checkRecorder({ status: 'open', runState: 'IDLE' });
  const send = sendRecorder('unknown');
  const logged = [];
  const res = await settles(wakeDue(w.ctx.store, {
    lease: w.ctx.lease,
    checkChat: check.checkChat,
    sendMessage: send.sendMessage,
    now: NOW,
    log: (...a) => logged.push(a),
  }), 'the round');
  assert.deepEqual(res, [{ name: 'kq', chat: 'conv-1', ok: false, unknown: true }]);
  assert.equal(logged.length, 1);
  assert.ok(!logged[0].join(' ').includes('TIMEOUT-BODY'));

  // Claim kept -> PreInvocation gives '{}' (announced at most once).
  assert.equal(
    preInvocationFor({ input: preInvocationInput({ conversationId: 'conv-1', invocationNum: 0 }), env: {}, home: w.home, now: NOW + 100 }),
    '{}',
  );
  // Notice stays unread for inbox.
  assert.deepEqual(readAll(w.ctx.store, { chat: 'conv-1', now: NOW + 200 }).map((x) => x.messageId), [made.id]);
});

test('wakeDue routing: named chat, home, dynamic fallback (including live change), and set-up-later chat', async (t) => {
  const { wakeDue } = await loadWaker();
  const w = world(t);
  w.take('conv-home', 'kq');
  w.take('conv-rev', 'kq', 'review');
  w.take('conv-main', 'main');
  w.take('conv-triage', 'triage');
  await w.ctx.seed([
    { n: 1, toBot: 'kq', wake: true },
    { n: 2, toBot: 'kq', toChat: 'review', wake: true },
    { n: 3, toBot: 'kx', wake: true },
  ]);

  const check = checkRecorder({ status: 'open', runState: 'IDLE' });
  const send = sendRecorder(true);
  const res1 = await settles(wakeDue(w.ctx.store, {
    lease: w.ctx.lease,
    checkChat: check.checkChat,
    sendMessage: send.sendMessage,
    now: NOW,
    log: () => {},
  }), 'the first round');
  assert.deepEqual([...res1].sort(byChat), [
    { name: 'kq', chat: 'conv-home', ok: true },
    { name: 'main', chat: 'conv-main', ok: true },
    { name: 'kq', chat: 'conv-rev', ok: true },
  ]);

  // Set-up-later chat for kx/home gets its own wake for the notice main was already woken for.
  w.take('conv-kx', 'kx');
  const send2 = sendRecorder(true);
  const res2 = await settles(wakeDue(w.ctx.store, {
    lease: w.ctx.lease,
    checkChat: check.checkChat,
    sendMessage: send2.sendMessage,
    now: NOW + 1000,
    log: () => {},
  }), 'the second round');
  assert.deepEqual(res2, [{ name: 'kx', chat: 'conv-kx', ok: true }]);

  // Live fallback function: routes unknown ky to 'triage' (ignoring default 'main').
  await w.ctx.seed([{ n: 4, toBot: 'ky', wake: true }], { now: NOW + 1500 });
  let fb = 'triage';
  const send3 = sendRecorder(true);
  const res3 = await settles(wakeDue(w.ctx.store, {
    lease: w.ctx.lease,
    checkChat: check.checkChat,
    sendMessage: send3.sendMessage,
    now: NOW + 2000,
    fallback: () => fb,
    log: () => {},
  }), 'the third round');
  assert.deepEqual(res3, [{ name: 'triage', chat: 'conv-triage', ok: true }]);
  assert.deepEqual(send3.calls.map(([c]) => c), ['conv-triage']);
});

test('wakeDue skips expired, read, and removed-friend notices', async (t) => {
  const { wakeDue } = await loadWaker();
  const cases = [
    { name: 'expired at expires', seed: { n: 2, toBot: 'zz', wake: true, expires: T0 + HOUR }, now: T0 + HOUR },
    { name: 'read', seed: { n: 2, toBot: 'zz', wake: true }, after: (store, made) => markRead(store, [made[1].id]), now: NOW },
    { name: 'removed friend', seed: { n: 2, from: C, toBot: 'zz', wake: true }, after: (store) => removeFriend(store, { peerId: C.id, now: T0 + 3 * MINUTE }), now: NOW },
  ];
  for (const c of cases) {
    await t.test(c.name, async (st) => {
      const w = world(st);
      w.take('conv-kq', 'kq');
      w.take('conv-zz', 'zz');
      const made = await w.ctx.seed([{ n: 1, toBot: 'kq', wake: true, expires: T0 + 2 * HOUR }, c.seed]);
      c.after?.(w.ctx.store, made);
      const check = checkRecorder({ status: 'open', runState: 'IDLE' });
      const send = sendRecorder(true);
      assert.deepEqual(
        await settles(wakeDue(w.ctx.store, { lease: w.ctx.lease, checkChat: check.checkChat, sendMessage: send.sendMessage, now: c.now, log: () => {} }), 'the round'),
        [{ name: 'kq', chat: 'conv-kq', ok: true }],
      );
      assert.deepEqual(send.calls.map(([chat]) => chat), ['conv-kq']);
    });
  }
});

test('wakeDue stops without waking or committing when lease is lost', async (t) => {
  const { wakeDue, CHANNEL } = await loadWaker();
  const w = world(t);
  w.take('conv-1', 'kq');
  const [made] = await w.ctx.seed([{ n: 1, toBot: 'kq', wake: true }]);

  // Another holder takes the lease while checkChat is in flight. Its clock is
  // always just after the stored heartbeat, read at call time, so with
  // takeoverMs 0 it takes over on its first try, whatever the real clock says
  // (2027-01-01).
  const otherStore = openStore(w.ctx.file);
  w.s.onCleanup(() => otherStore.close());
  const stored = otherStore.db.prepare('SELECT heartbeat FROM lease WHERE one = 1');
  const thief = new Lease(otherStore, { holder: 'thief', takeoverMs: 0, renewMs: 60_000, clock: () => Number(stored.get().heartbeat) + 1 });
  w.s.onCleanup(() => thief.release());

  const send = sendRecorder(true);
  const checkChat = async () => {
    assert.equal(thief.tryAcquire(), true, 'set-up: thief takes lease mid-check');
    return { status: 'open', runState: 'IDLE' };
  };
  const res = await settles(wakeDue(w.ctx.store, {
    lease: w.ctx.lease,
    checkChat,
    sendMessage: send.sendMessage,
    now: NOW,
    log: () => {},
  }), 'the round');
  assert.equal(thief.held, true, 'set-up: the thief holds the lease');
  assert.deepEqual(res, []);
  assert.deepEqual(send.calls, [], 'sendMessage never called after lease lost');
  assert.equal(w.ctx.store.db.prepare('SELECT count(*) AS n FROM announced').get().n, 0, 'nothing committed after lease lost');
  assert.equal(attemptCount(w.ctx.store, { messageId: made.id, chat: 'conv-1', channel: CHANNEL }), 0, 'no attempt committed after lease lost');
});

// The round lease, with its commits counted: a round that finds nothing to
// send writes nothing and shows only here, with one commit for the list of
// chats and one look for each chat (2027-01-01).
function countedLease(real) {
  const counted = { commits: 0 };
  counted.lease = new Proxy(real, {
    get(target, prop) {
      if (prop === 'commit') {
        return (fn) => {
          counted.commits += 1;
          return target.commit(fn);
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return counted;
}

// The rounds run on the held clock, and each look follows an explicit event: a
// tick, a send that ends when the test says so, or the end of the round's
// promise steps, one event-loop turn later. With three chats, a round that
// finds nothing to send makes four commits. The first round runs at once, at
// 0 ms of the held clock, and the next ones every everyMs. A notice for ops
// comes while the send to kq is in flight: no round runs during either send,
// and ops is woken once the send to kq has ended. stop() comes while the send
// to ops is in flight: it aborts that send's signal, its promise waits for the
// round and settles once the send has ended, and no wake comes after it, also
// not for a notice that arrives after the stop, whether for zz, which that
// round still had ahead of it, or for a chat set up after the stop
// (2027-01-01).
test('startAntigravityWaker runs rounds every everyMs, never two at once, and stops on stop()', { timeout: 20_000 }, async (t) => {
  const { startAntigravityWaker } = await loadWaker();
  const w = world(t);
  w.take('conv-kq', 'kq');
  w.take('conv-ops', 'ops');
  w.take('conv-zz', 'zz');

  const counted = countedLease(w.ctx.lease);
  let inFlight = 0;
  let maxInFlight = 0;
  const calls = [];
  const signals = [];
  const ends = []; // one for each send: it ends that send with true
  const sendMessage = async (chat, msg, { signal } = {}) => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    calls.push([chat, msg]);
    signals.push(signal);
    await new Promise((resolve) => ends.push(resolve)); // a slow send: rounds every 10 ms would overlap it
    inFlight -= 1;
    return true;
  };
  assert.equal(counted.commits, 0, 'set-up: no commit before the waker starts');
  const running = startAntigravityWaker({
    store: w.ctx.store,
    lease: counted.lease,
    checkChat: async () => ({ status: 'open', runState: 'IDLE' }),
    sendMessage,
    everyMs: 10,
    clock: () => NOW,
    log: () => {},
  });
  // One stop(), its promise kept. The clean-up settles it before the store
  // closes, also after an assertion has thrown: a scratch closer registered
  // after the store's runs before it, while a t.after here would run only
  // once the store had closed, and the round in flight would end its steps
  // on a closed store. It ends every send still open (2027-01-01).
  let stopping = null;
  const stop = () => (stopping ??= running.stop());
  w.s.onCleanup(async () => {
    const done = stop();
    for (const end of ends) end();
    await settles(done, 'stop() in the clean-up');
  });
  // n steps of ms on the held clock, with an event-loop turn after each.
  const ticks = async (n, ms = 10) => {
    for (let i = 0; i < n; i += 1) {
      t.mock.timers.tick(ms);
      await turn();
    }
  };
  await turn();
  assert.equal(counted.commits, 4, 'the first round runs at once, at 0 ms of the held clock, and finds nothing to send');

  for (let i = 1; i <= 3; i += 1) {
    const before = counted.commits;
    await ticks(1, 9);
    assert.equal(counted.commits, before, `no round before everyMs (${i})`);
    await ticks(1, 1);
    assert.equal(counted.commits, before + 4, `one round at everyMs (${i})`);
  }
  assert.deepEqual(calls, [], 'nothing to send yet');

  await w.ctx.seed([{ n: 1, toBot: 'kq', wake: true }], { now: NOW });
  await ticks(1);
  await turnsUntil(() => calls.length === 1, 'the round at the next everyMs wakes kq');
  const during = counted.commits;
  await ticks(50);
  assert.equal(counted.commits, during, "no other round while that send runs: 50 rounds' worth of ticks");
  assert.equal(calls.length, 1);
  // A notice for ops comes while the send to kq is still in flight.
  await w.ctx.seed([{ n: 2, toBot: 'ops', wake: true }], { now: NOW });
  await ticks(10);
  assert.equal(counted.commits, during, 'no round for it while the send to kq runs');
  assert.equal(calls.length, 1);
  ends[0]();
  await turnsUntil(() => calls.length === 2, 'ops is woken once the send to kq has ended');
  assert.deepEqual(calls.map(([c]) => c), ['conv-kq', 'conv-ops']);
  const duringOps = counted.commits;
  await ticks(50);
  assert.equal(counted.commits, duringOps, 'no other round while the send to ops runs');
  assert.equal(calls.length, 2);
  assert.equal(maxInFlight, 1, 'never two rounds overlapping');

  // stop() while the send to ops is in flight.
  stop();
  let stopSettled = false;
  stopping.then(() => { stopSettled = true; }, () => { stopSettled = true; });
  assert.equal(signals[1]?.aborted, true, 'stop() aborts the signal of the send in flight');
  w.take('conv-late', 'late');
  await w.ctx.seed([{ n: 3, toBot: 'late', wake: true }, { n: 4, toBot: 'zz', wake: true }], { now: NOW });
  await ticks(50);
  assert.equal(stopSettled, false, 'stop() waits for the round whose send is still in flight');
  ends[1]();
  await settles(stopping, 'stop() after the send in flight has ended');
  const at = counted.commits;
  await ticks(50); // 50 rounds' worth
  assert.deepEqual(calls.map(([c]) => c), ['conv-kq', 'conv-ops'], 'no wakes after stop()');
  assert.equal(counted.commits, at, 'no round after stop()');
  assert.equal(maxInFlight, 1, 'never two rounds overlapping');
});
