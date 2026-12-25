// Tests of the Antigravity sidecar waker
// (plugins/antigravity/sidecars/mailroom/waker.js):
//   CHANNEL, wakeMessage, isLoopbackAddress, conversationChecker,
//   agentapiSender, wakeDue, startAntigravityWaker.
//
// Spec: openspec/specs/harness-plugins/spec.md "Antigravity plugin in the desktop app
//   only" (scenarios "Idle chat, wake on", "Closed chat"), "Names, not bots";
//   openspec/specs/message-delivery/spec.md "Every notice wakes its chat";
//   docs/design.md "Each plugin" (Antigravity: the wake, claim and send).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { markRead, attemptCount } from '../../../core/notices.js';
import { readAll } from '../../core/helpers/read-all.js';
import { removeFriend } from '../../../core/friends.js';
import { Lease } from '../../../core/lease.js';
import { openStore } from '../../../core/store.js';
import { scratch, sleep, waitFor } from '../../core/helpers/procs.js';
import { C, T0, MINUTE, HOUR } from '../../core/helpers/messages.js';
import {
  loadWaker, loadPreInvocation,
  antigravityStore, setIdentity, preInvocationInput, hintEnvelope, unreadLine,
  sendRecorder, checkRecorder,
} from './helpers.js';

const NOW = T0 + 5 * MINUTE;
const posixOnly = { skip: process.platform === 'win32', timeout: 30_000 };

function world(t) {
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

test('conversationChecker POSTs GetConversation with CSRF header & redirect error: open on 200, gone on 404/closed/archived, error on non-loopback/500/network', async () => {
  const { conversationChecker } = await loadWaker();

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
  const rOpen = await checkOpen('conv-1');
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
  assert.equal((await check404('conv-missing')).status, 'gone');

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
    assert.equal((await check('conv-closed')).status, 'gone', `closed payload ${JSON.stringify(payload)}`);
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
    assert.equal((await check('conv-1')).status, 'error', `bad lsAddress ${String(badAddr)}`);
  }
  assert.equal(called, false, 'fetch never called for non-loopback or missing lsAddress');

  // 5) HTTP 500 or network failure -> error
  const check500 = conversationChecker({
    lsAddress: '127.0.0.1:4321',
    csrfToken: 'tok',
    fetch: async () => new Response('boom', { status: 500 }),
  });
  assert.equal((await check500('conv-1')).status, 'error');

  const checkNet = conversationChecker({
    lsAddress: '127.0.0.1:4321',
    csrfToken: 'tok',
    fetch: async () => { throw new Error('ECONNREFUSED'); },
  });
  assert.equal((await checkNet('conv-1')).status, 'error');
});

// ============================================================ agentapiSender

const FAKE_EXE = '/Applications/Antigravity.app/Contents/Resources/bin/antigravity';

test('agentapiSender runs plain `exe agentapi send-message <id> <msg>` (never --as-user, shell: false) and maps exit/error/timeout', async () => {
  const { agentapiSender } = await loadWaker();
  const runs = [];
  const run = async (...args) => {
    runs.push(args);
    return { stdout: '{}', stderr: '' };
  };
  const msg = 'heyfleet: 1 unread for kq. Check inbox; "quoted" $HOME';
  const send = agentapiSender({ exe: FAKE_EXE, run, timeoutMs: 2345 });
  assert.equal(await send('conv-99', msg), true);
  assert.equal(runs.length, 1);
  const [file, argv, opts] = runs[0];
  assert.equal(file, FAKE_EXE);
  assert.deepEqual(argv, ['agentapi', 'send-message', 'conv-99', msg]);
  assert.ok(!argv.includes('--as-user'), 'never passes --as-user');
  assert.equal(opts.shell, false);
  assert.equal(opts.timeout, 2345);

  // Default timeout is 15000 ms
  const runsDefault = [];
  await agentapiSender({ exe: FAKE_EXE, run: async (...a) => { runsDefault.push(a); return {}; } })('c', 'm');
  assert.equal(runsDefault[0][2].timeout, 15000);

  // Non-zero exit, spawn error, throwing run -> false
  const err = (props) => Object.assign(new Error('Command failed'), props);
  for (const [label, failRun] of [
    ['non-zero exit', async () => { throw err({ code: 1, killed: false, signal: null }); }],
    ['spawn error', async () => { throw err({ code: 'ENOENT' }); }],
    ['sync throw', () => { throw new Error('boom'); }],
  ]) {
    assert.equal(await agentapiSender({ exe: FAKE_EXE, run: failRun })('conv-1', 'm'), false, label);
  }

  // Timeout (killed: true) -> 'unknown'
  const timedOut = async () => { throw err({ killed: true, signal: 'SIGTERM', code: null }); };
  assert.equal(await agentapiSender({ exe: FAKE_EXE, run: timedOut })('conv-1', 'm'), 'unknown');

  // Missing or non-absolute exe -> false without calling run
  for (const badExe of [null, undefined, '', 'antigravity', './agentapi']) {
    let ran = false;
    const s = agentapiSender({ exe: badExe, run: async () => { ran = true; return {}; } });
    assert.equal(await s('conv-1', 'm'), false, `rejects exe ${String(badExe)}`);
    assert.equal(ran, false);
  }
});

test('agentapiSender with a real executable: exit 0 -> true, exit 3 -> false, slow -> unknown', posixOnly, async (t) => {
  const { agentapiSender } = await loadWaker();
  const s = scratch(t, 'issue31-agentapi-');
  const makeExe = (name, { code = 0, sleepSeconds = 0 } = {}) => {
    const dir = path.join(s.dir, name);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'agentapi-exe');
    const argsFile = path.join(dir, 'args');
    const tail = sleepSeconds ? `exec sleep ${sleepSeconds}` : `exit ${code}`;
    fs.writeFileSync(file, `#!/bin/sh\nfor a in "$@"; do printf '%s\\n' "$a"; done > "${argsFile}"\n${tail}\n`);
    fs.chmodSync(file, 0o755);
    return { file, argsFile };
  };

  const ok = makeExe('ok', { code: 0 });
  const msg = 'heyfleet: 1 unread for kq. "q" $HOME';
  assert.equal(await agentapiSender({ exe: ok.file, timeoutMs: 10_000 })('conv-1', msg), true);
  assert.equal(fs.readFileSync(ok.argsFile, 'utf8'), ['agentapi', 'send-message', 'conv-1', msg].join('\n') + '\n');

  const fail = makeExe('fail', { code: 3 });
  assert.equal(await agentapiSender({ exe: fail.file, timeoutMs: 10_000 })('conv-1', 'm'), false);

  const slow = makeExe('slow', { sleepSeconds: 20 });
  assert.equal(await agentapiSender({ exe: slow.file, timeoutMs: 300 })('conv-1', 'm'), 'unknown');

  const missing = path.join(s.dir, 'does-not-exist');
  assert.equal(await agentapiSender({ exe: missing, timeoutMs: 10_000 })('conv-1', 'm'), false);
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
  const res1 = await wakeDue(w.ctx.store, {
    lease: w.ctx.lease,
    checkChat: check.checkChat,
    sendMessage: send.sendMessage,
    now: NOW,
    log: (...a) => logged.push(a),
  });
  assert.deepEqual(res1, [{ name: 'kq', chat: 'conv-closed', ok: false, gone: true }]);
  assert.deepEqual(check.calls, ['conv-closed']);
  assert.deepEqual(send.calls, [], 'sendMessage MUST NOT be called for a closed chat');
  assert.equal(logged.length, 1, 'logs one line');
  assert.ok(!logged[0].join(' ').includes('SECRET-CLOSED-BODY'), 'no notice body in log');
  assert.equal(attemptCount(w.ctx.store, { messageId: made.id, chat: 'conv-closed', channel: CHANNEL }), 1, 'attempt recorded');

  // Repeated wakeDue does not spin calling checkChat again for the same notice.
  const res2 = await wakeDue(w.ctx.store, {
    lease: w.ctx.lease,
    checkChat: check.checkChat,
    sendMessage: send.sendMessage,
    now: NOW + 1000,
    log: () => {},
  });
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
  const res = await wakeDue(w.ctx.store, {
    lease: w.ctx.lease,
    checkChat: check.checkChat,
    sendMessage: send.sendMessage,
    now: NOW,
    log: (...a) => logged.push(a),
  });
  assert.deepEqual(res, [{ name: 'kq', chat: 'conv-1', ok: false }]);
  assert.deepEqual(send.calls, []);
  assert.equal(logged.length, 1);
  assert.ok(!logged[0].join(' ').includes('ERR-BODY'));
  assert.equal(attemptCount(w.ctx.store, { messageId: made.id, chat: 'conv-1', channel: CHANNEL }), 1);
  assert.equal(w.ctx.store.db.prepare('SELECT count(*) AS n FROM announced').get().n, 0);
  // Does not spin on next round
  assert.deepEqual(
    await wakeDue(w.ctx.store, { lease: w.ctx.lease, checkChat: check.checkChat, sendMessage: send.sendMessage, now: NOW + 1000, log: () => {} }),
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
  const res = await wakeDue(w.ctx.store, {
    lease: w.ctx.lease,
    checkChat: check.checkChat,
    sendMessage: send.sendMessage,
    now: NOW,
    log: () => {},
  });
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
  const round = (now) => wakeDue(w.ctx.store, { lease: w.ctx.lease, checkChat: check.checkChat, sendMessage: send.sendMessage, now, log: () => {} });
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
    const round = (now) => wakeDue(w.ctx.store, { lease: w.ctx.lease, checkChat: check.checkChat, sendMessage: send.sendMessage, now, log: () => {} });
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
    const looking = Promise.withResolvers();
    const answer = Promise.withResolvers();
    const checkChat = () => {
      looking.resolve();
      return answer.promise;
    };
    const send = sendRecorder(true);
    const round = (now) => wakeDue(w.ctx.store, { lease: w.ctx.lease, checkChat, sendMessage: send.sendMessage, now, log: () => {} });

    const first = round(NOW);
    await Promise.race([looking.promise, first.then(() => assert.fail('set-up: the round ended without a look at the chat'))]);
    assert.deepEqual(claimed(), [], 'set-up: not claimed before the hint');
    assert.deepEqual(hint(NOW + 100), hintEnvelope(unreadLine(1, 'kq')), 'set-up: the turn gives the hint');
    answer.resolve({ status: 'open', runState: 'IDLE' });

    assert.deepEqual(await first, []);
    assert.equal(send.calls.length, 0, 'no wake beside the hint');
    assert.deepEqual(claimed(), [[made.id, 'conv-1']], 'the claim of the hint stays');
    for (const later of [1000, 2000]) assert.deepEqual(await round(NOW + later), []);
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
  const res = await wakeDue(w.ctx.store, {
    lease: w.ctx.lease,
    checkChat: check.checkChat,
    sendMessage: send.sendMessage,
    now: NOW,
    log: (...a) => logged.push(a),
  });
  assert.deepEqual(res, [{ name: 'kq', chat: 'conv-1', ok: false }]);
  assert.equal(logged.length, 1);
  assert.ok(!logged[0].join(' ').includes('FAIL-BODY'));

  // Not retried on next wakeDue round.
  const send2 = sendRecorder(true);
  assert.deepEqual(
    await wakeDue(w.ctx.store, { lease: w.ctx.lease, checkChat: check.checkChat, sendMessage: send2.sendMessage, now: NOW + 100, log: () => {} }),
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
  const res = await wakeDue(w.ctx.store, {
    lease: w.ctx.lease,
    checkChat: check.checkChat,
    sendMessage: send.sendMessage,
    now: NOW,
    log: (...a) => logged.push(a),
  });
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
  const res1 = await wakeDue(w.ctx.store, {
    lease: w.ctx.lease,
    checkChat: check.checkChat,
    sendMessage: send.sendMessage,
    now: NOW,
    log: () => {},
  });
  assert.deepEqual([...res1].sort(byChat), [
    { name: 'kq', chat: 'conv-home', ok: true },
    { name: 'main', chat: 'conv-main', ok: true },
    { name: 'kq', chat: 'conv-rev', ok: true },
  ]);

  // Set-up-later chat for kx/home gets its own wake for the notice main was already woken for.
  w.take('conv-kx', 'kx');
  const send2 = sendRecorder(true);
  const res2 = await wakeDue(w.ctx.store, {
    lease: w.ctx.lease,
    checkChat: check.checkChat,
    sendMessage: send2.sendMessage,
    now: NOW + 1000,
    log: () => {},
  });
  assert.deepEqual(res2, [{ name: 'kx', chat: 'conv-kx', ok: true }]);

  // Live fallback function: routes unknown ky to 'triage' (ignoring default 'main').
  await w.ctx.seed([{ n: 4, toBot: 'ky', wake: true }], { now: NOW + 1500 });
  let fb = 'triage';
  const send3 = sendRecorder(true);
  const res3 = await wakeDue(w.ctx.store, {
    lease: w.ctx.lease,
    checkChat: check.checkChat,
    sendMessage: send3.sendMessage,
    now: NOW + 2000,
    fallback: () => fb,
    log: () => {},
  });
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
        await wakeDue(w.ctx.store, { lease: w.ctx.lease, checkChat: check.checkChat, sendMessage: send.sendMessage, now: c.now, log: () => {} }),
        [{ name: 'kq', chat: 'conv-kq', ok: true }],
      );
      assert.deepEqual(send.calls.map(([chat]) => chat), ['conv-kq']);
    });
  }
});

test('wakeDue stops without waking or committing when lease is lost', async (t) => {
  const { wakeDue } = await loadWaker();
  const w = world(t);
  w.take('conv-1', 'kq');
  await w.ctx.seed([{ n: 1, toBot: 'kq', wake: true }]);

  // Another holder takes the lease while checkChat is in flight.
  const otherStore = openStore(w.ctx.file);
  w.s.onCleanup(() => otherStore.close());
  const thief = new Lease(otherStore, { holder: 'thief', takeoverMs: 0, renewMs: 60_000 });
  w.s.onCleanup(() => thief.release());

  const send = sendRecorder(true);
  const checkChat = async () => {
    assert.equal(thief.tryAcquire(), true, 'set-up: thief takes lease mid-check');
    return { status: 'open', runState: 'IDLE' };
  };
  const res = await wakeDue(w.ctx.store, {
    lease: w.ctx.lease,
    checkChat,
    sendMessage: send.sendMessage,
    now: NOW,
    log: () => {},
  });
  assert.deepEqual(res, []);
  assert.deepEqual(send.calls, [], 'sendMessage never called after lease lost');
  assert.equal(w.ctx.store.db.prepare('SELECT count(*) AS n FROM announced').get().n, 0, 'nothing committed after lease lost');
});

test('startAntigravityWaker runs rounds every everyMs, never two at once, and stops on stop()', { timeout: 20_000 }, async (t) => {
  const { startAntigravityWaker } = await loadWaker();
  const w = world(t);
  w.take('conv-kq', 'kq');
  w.take('conv-ops', 'ops');
  await w.ctx.seed([{ n: 1, toBot: 'kq', wake: true }]);

  let inFlight = 0;
  let maxInFlight = 0;
  const calls = [];
  const sendMessage = async (chat, msg) => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    calls.push([chat, msg]);
    await sleep(250);
    inFlight -= 1;
    return true;
  };
  const running = startAntigravityWaker({
    store: w.ctx.store,
    lease: w.ctx.lease,
    checkChat: async () => ({ status: 'open', runState: 'IDLE' }),
    sendMessage,
    everyMs: 10,
    clock: () => NOW,
    log: () => {},
  });
  let stopped = false;
  t.after(() => { if (!stopped) running.stop(); });

  await waitFor(() => calls.length >= 1, { timeoutMs: 5000, what: 'kq wake' });
  await w.ctx.seed([{ n: 2, toBot: 'ops', wake: true }], { now: NOW });
  await waitFor(() => calls.length >= 2, { timeoutMs: 5000, what: 'ops wake' });
  assert.deepEqual(calls.map(([c]) => c), ['conv-kq', 'conv-ops']);
  assert.equal(maxInFlight, 1, 'never two rounds overlapping');

  running.stop();
  stopped = true;
  w.take('conv-late', 'late');
  await w.ctx.seed([{ n: 3, toBot: 'late', wake: true }], { now: NOW });
  await sleep(600);
  assert.deepEqual(calls.map(([c]) => c), ['conv-kq', 'conv-ops'], 'no wakes after stop()');
});
