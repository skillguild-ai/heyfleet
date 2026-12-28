// Tests of the child stdio maxBuffer limit across senders
// (Antigravity agentapiSender, Codex codexQueue, Copilot copilotSend).
//
// Requirement:
//   A child that Node stops for too much output fails with
//   `ERR_CHILD_PROCESS_STDIO_MAXBUFFER`, without `killed` or `signal`.
//   The sender must answer `'unknown'` (not `false`), so wakeDue keeps its
//   claims in `announced` (and the wake hold in Codex/Copilot) and the notice
//   is announced at most once per chat while staying unread for inbox.
//
// Spec: docs/design.md (wake table normative
//   rules): "An attempt whose delivery is uncertain (a timeout, or a crash
//   between the send and its record) keeps its claim, so the notice is
//   announced at most once per chat; it stays unread and shows at the next
//   inbox call."
//
// Never runs real agentapi, codex, github, gcloud, or orca. Never touches
// /tmp or ~/.heyfleet; all scratch stores live under <repo>/.tmp.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { attemptCount, claimAnnouncements, listUnread } from '../../core/notices.js';
import { readAll } from '../core/helpers/read-all.js';

// Since 2026-12-28 each wake keeps its own record (wakeRecords) instead of
// one hold per chat; both wakers' wakeRecords are looked up when called, so
// that a waker without it fails the test that needs it, by name.
const recordsOf = (ns, store, chat) => {
  assert.equal(typeof ns.wakeRecords, 'function', 'the waker exports wakeRecords');
  return ns.wakeRecords(store, chat);
};
const codexRecords = (store, chat) => recordsOf(codexWakerNs, store, chat);
const copilotRecords = (store, chat) => recordsOf(copilotWakerNs, store, chat);
// A record that can still give a retry: promoted, and keeping a notice.
const canRetry = (records) => records.filter((r) => r.pending !== true && (r.ids ?? []).length > 0);
import { scratch } from '../core/helpers/procs.js';
import { T0, MINUTE } from '../core/helpers/messages.js';
import {
  agentapiSender,
  wakeDue as antigravityWakeDue,
  CHANNEL as ANTIGRAVITY_CHANNEL,
} from '../../plugins/antigravity/sidecars/mailroom/waker.js';
import {
  codexQueue,
  wakeDue as codexWakeDue,
} from '../../plugins/codex/scripts/waker.js';
import * as codexWakerNs from '../../plugins/codex/scripts/waker.js';
import {
  APP_EXECUTABLE as COPILOT_APP,
  copilotSend,
  wakeDue as copilotWakeDue,
} from '../../core/copilot-waker.js';
import * as copilotWakerNs from '../../core/copilot-waker.js';
import {
  antigravityStore,
  setIdentity as setAgIdentity,
  APP_LS as AG_EXE,
} from './antigravity/helpers.js';
import {
  codexStore,
  setIdentity as setCodexIdentity,
  APP_CODEX,
} from './codex/helpers.js';
import {
  copilotStore,
  setIdentity as setCopilotIdentity,
  CHAT_1 as COPILOT_CHAT,
} from './copilot/helpers.js';
import { claimedIds, logRecorder, assertOneLine } from './copilot/waker-helpers.js';

const realExecFile = promisify(execFile);
const NOW = T0 + 5 * MINUTE;
const OVERFLOW_BYTES = 1024 * 1024 + 4096;

function maxBufferErrors() {
  return [
    [
      'stdout maxBuffer with killed: false and signal: null',
      Object.assign(new Error('stdout maxBuffer length exceeded'), {
        code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
        killed: false,
        signal: null,
      }),
    ],
    [
      'stderr maxBuffer with killed: false and signal: null',
      Object.assign(new Error('stderr maxBuffer length exceeded'), {
        code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
        killed: false,
        signal: null,
      }),
    ],
    [
      'stdout maxBuffer RangeError without killed or signal properties',
      Object.assign(new RangeError('stdout maxBuffer length exceeded'), {
        code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
      }),
    ],
  ];
}

function exitOneError() {
  return Object.assign(new Error('Command failed: exit 1'), {
    code: 1,
    killed: false,
    signal: null,
    stdout: '',
    stderr: 'failed',
  });
}

function enoentError(exe) {
  return Object.assign(new Error(`spawn ${exe} ENOENT`), {
    code: 'ENOENT',
    errno: -2,
    syscall: `spawn ${exe}`,
    path: exe,
  });
}

// Wraps promisify(execFile) to launch a harmless Node child that writes more
// than Node's default 1 MiB maxBuffer to `stream` ('stdout' or 'stderr'),
// passing the sender's options through unchanged. Records the raw error from
// Node so the caller can prove ERR_CHILD_PROCESS_STDIO_MAXBUFFER actually fired.
function makeRealOverflowRunner(t, stream) {
  const children = [];
  t.after(() => {
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
      }
    }
  });
  const script = `process.${stream}.write(Buffer.alloc(${OVERFLOW_BYTES}, 120))`;
  const calls = [];
  let rawError = null;
  const run = async (file, args, options) => {
    calls.push([file, args, options]);
    const pending = realExecFile(process.execPath, ['-e', script], options);
    children.push(pending.child);
    try {
      return await pending;
    } catch (error) {
      rawError = error;
      throw error;
    }
  };
  return {
    run,
    calls,
    get rawError() {
      return rawError;
    },
  };
}

function assertRealMaxBufferError(error, label) {
  assert.ok(error, `${label}: real child must have rejected`);
  assert.equal(
    error.code,
    'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
    `${label}: expected ERR_CHILD_PROCESS_STDIO_MAXBUFFER, got ${error.code}`,
  );
  assert.notEqual(error.killed, true, `${label}: real maxBuffer error does not set killed: true`);
  assert.ok(!error.signal, `${label}: real maxBuffer error does not set signal`);
}

// ============================================================ (a) Unit tests with injected run

test("agentapiSender returns 'unknown' on ERR_CHILD_PROCESS_STDIO_MAXBUFFER", async () => {
  for (const [label, err] of maxBufferErrors()) {
    let called = 0;
    const send = agentapiSender({
      exe: AG_EXE,
      run: async () => {
        called += 1;
        throw err;
      },
    });
    const outcome = await send('conv-1', 'heyfleet: 1 unread for kq');
    assert.equal(called, 1, label);
    assert.equal(outcome, 'unknown', `${label}: must return 'unknown'`);
  }
});

test('agentapiSender contrast: nonzero exit (1) and ENOENT return false, exit 0 returns true', async () => {
  const failExit = agentapiSender({
    exe: AG_EXE,
    run: async () => { throw exitOneError(); },
  });
  assert.equal(await failExit('conv-1', 'msg'), false, 'exit 1 returns false');

  const failSpawn = agentapiSender({
    exe: AG_EXE,
    run: async () => { throw enoentError(AG_EXE); },
  });
  assert.equal(await failSpawn('conv-1', 'msg'), false, 'ENOENT returns false');

  const ok = agentapiSender({
    exe: AG_EXE,
    run: async () => ({ stdout: '', stderr: '' }),
  });
  assert.equal(await ok('conv-1', 'msg'), true, 'exit 0 returns true');
});

test("codexQueue returns 'unknown' on ERR_CHILD_PROCESS_STDIO_MAXBUFFER", async () => {
  for (const [label, err] of maxBufferErrors()) {
    let called = 0;
    const queue = codexQueue(APP_CODEX, {
      run: async () => {
        called += 1;
        throw err;
      },
    });
    const outcome = await queue('chat-1', 'heyfleet: 1 unread for kq');
    assert.equal(called, 1, label);
    assert.equal(outcome, 'unknown', `${label}: must return 'unknown'`);
  }
});

test('codexQueue contrast: nonzero exit (1) and ENOENT return false, exit 0 returns true', async () => {
  const failExit = codexQueue(APP_CODEX, {
    run: async () => { throw exitOneError(); },
  });
  assert.equal(await failExit('chat-1', 'msg'), false, 'exit 1 returns false');

  const failSpawn = codexQueue(APP_CODEX, {
    run: async () => { throw enoentError(APP_CODEX); },
  });
  assert.equal(await failSpawn('chat-1', 'msg'), false, 'ENOENT returns false');

  const ok = codexQueue(APP_CODEX, {
    run: async () => ({ stdout: '', stderr: '' }),
  });
  assert.equal(await ok('chat-1', 'msg'), true, 'exit 0 returns true');
});

test("copilotSend returns 'unknown' on ERR_CHILD_PROCESS_STDIO_MAXBUFFER", async () => {
  for (const [label, err] of maxBufferErrors()) {
    let called = 0;
    const send = copilotSend(COPILOT_APP, {
      run: async () => {
        called += 1;
        throw err;
      },
    });
    const outcome = await send(COPILOT_CHAT, 'heyfleet: 1 unread for kq');
    assert.equal(called, 1, label);
    assert.equal(outcome, 'unknown', `${label}: must return 'unknown'`);
  }
});

test('copilotSend contrast: nonzero exit (1) and ENOENT return false, exit 0 returns true', async () => {
  const failExit = copilotSend(COPILOT_APP, {
    run: async () => { throw exitOneError(); },
  });
  assert.equal(await failExit(COPILOT_CHAT, 'msg'), false, 'exit 1 returns false');

  const failSpawn = copilotSend(COPILOT_APP, {
    run: async () => { throw enoentError(COPILOT_APP); },
  });
  assert.equal(await failSpawn(COPILOT_CHAT, 'msg'), false, 'ENOENT returns false');

  const ok = copilotSend(COPILOT_APP, {
    run: async () => ({ stdout: '', stderr: '' }),
  });
  assert.equal(await ok(COPILOT_CHAT, 'msg'), true, 'exit 0 returns true');
});

// ============================================================ (b) Real Node child overflow tests

test("agentapiSender returns 'unknown' when a real Node child exceeds execFile maxBuffer on stdout or stderr", { timeout: 20_000 }, async (t) => {
  for (const stream of ['stdout', 'stderr']) {
    await t.test(stream, async (st) => {
      const runner = makeRealOverflowRunner(st, stream);
      const send = agentapiSender({ exe: AG_EXE, run: runner.run, timeoutMs: 10_000 });
      const outcome = await send('conv-1', 'heyfleet: 1 unread for kq');
      assert.equal(runner.calls.length, 1, `${stream}: run once`);
      assertRealMaxBufferError(runner.rawError, `agentapiSender ${stream}`);
      assert.equal(outcome, 'unknown', `agentapiSender ${stream} overflow must return 'unknown'`);
    });
  }
});

test("codexQueue returns 'unknown' when a real Node child exceeds execFile maxBuffer on stdout or stderr", { timeout: 20_000 }, async (t) => {
  for (const stream of ['stdout', 'stderr']) {
    await t.test(stream, async (st) => {
      const runner = makeRealOverflowRunner(st, stream);
      const queue = codexQueue(APP_CODEX, { run: runner.run, timeoutMs: 10_000 });
      const outcome = await queue('chat-1', 'heyfleet: 1 unread for kq');
      assert.equal(runner.calls.length, 1, `${stream}: run once`);
      assertRealMaxBufferError(runner.rawError, `codexQueue ${stream}`);
      assert.equal(outcome, 'unknown', `codexQueue ${stream} overflow must return 'unknown'`);
    });
  }
});

test("copilotSend returns 'unknown' when a real Node child exceeds execFile maxBuffer on stdout or stderr", { timeout: 20_000 }, async (t) => {
  for (const stream of ['stdout', 'stderr']) {
    await t.test(stream, async (st) => {
      const runner = makeRealOverflowRunner(st, stream);
      const send = copilotSend(COPILOT_APP, { run: runner.run, timeoutMs: 10_000 });
      const outcome = await send(COPILOT_CHAT, 'heyfleet: 1 unread for kq');
      assert.equal(runner.calls.length, 1, `${stream}: run once`);
      assertRealMaxBufferError(runner.rawError, `copilotSend ${stream}`);
      assert.equal(outcome, 'unknown', `copilotSend ${stream} overflow must return 'unknown'`);
    });
  }
});

// ============================================================ (c) End-to-end waker seam tests (wakeDue)

test('Antigravity wakeDue keeps announced claims and unread notice when agentapiSender hits ERR_CHILD_PROCESS_STDIO_MAXBUFFER', { timeout: 20_000 }, async (t) => {
  const s = scratch(t, 'issue103-ag-');
  const home = path.join(s.dir, 'home');
  const ctx = antigravityStore(s, home);
  const chat = 'conv-1';
  setAgIdentity(ctx.store, chat, 'kq');

  const secretWake = 'antigravity-secret-wake-body-103';
  const secretPassive = 'antigravity-secret-passive-body-103';
  const [wakeNotice, passiveNotice] = await ctx.seed([
    { n: 1, toBot: 'kq', wake: true, body: secretWake },
    { n: 2, toBot: 'kq', wake: false, body: secretPassive },
  ]);

  const runner = makeRealOverflowRunner(t, 'stdout');
  const sendMessage = agentapiSender({ exe: AG_EXE, run: runner.run, timeoutMs: 10_000 });
  const logs = logRecorder();

  const tried = await antigravityWakeDue(ctx.store, {
    lease: ctx.lease,
    checkChat: async () => ({ status: 'open', runState: 'IDLE' }),
    sendMessage,
    now: NOW,
    log: logs.log,
  });

  assertRealMaxBufferError(runner.rawError, 'Antigravity wakeDue');
  assert.deepEqual(tried, [{ name: 'kq', chat, ok: false, unknown: true }]);
  assert.deepEqual(
    claimedIds(ctx.store, chat),
    [wakeNotice.id, passiveNotice.id].sort(),
    'claims in announced must stay after maxBuffer overflow',
  );
  assert.deepEqual(
    [wakeNotice, passiveNotice].map((n) => attemptCount(ctx.store, { messageId: n.id, chat, channel: ANTIGRAVITY_CHANNEL })),
    [1, 1],
    'attempt count must be 1, for the notice for information too',
  );
  assert.deepEqual(
    listUnread(ctx.store, { chat, now: NOW }).map((n) => n.messageId).sort(),
    [wakeNotice.id, passiveNotice.id].sort(),
    'notices must stay unread',
  );
  assert.equal(
    claimAnnouncements(ctx.store, { chat, now: NOW }).claimed,
    0,
    'no duplicate announcement claim after uncertain delivery',
  );
  assertOneLine(logs.lines, [secretWake, secretPassive]);
  assert.deepEqual(
    readAll(ctx.store, { chat, now: NOW }).map((n) => n.messageId).sort(),
    [wakeNotice.id, passiveNotice.id].sort(),
    'notices still show at the next inbox call',
  );
});

test('Codex wakeDue keeps announced claims, wake hold, and unread notice when codexQueue hits ERR_CHILD_PROCESS_STDIO_MAXBUFFER', { timeout: 20_000 }, async (t) => {
  const s = scratch(t, 'issue103-codex-');
  const home = path.join(s.dir, 'home');
  const ctx = codexStore(s, home);
  const chat = 'chat-1';
  await setCodexIdentity(ctx.store, chat, 'kq');

  const secretWake = 'codex-secret-wake-body-103';
  const secretPassive = 'codex-secret-passive-body-103';
  const [wakeNotice, passiveNotice] = await ctx.seed([
    { n: 1, toBot: 'kq', wake: true, body: secretWake },
    { n: 2, toBot: 'kq', wake: false, body: secretPassive },
  ]);

  const runner = makeRealOverflowRunner(t, 'stdout');
  const queue = codexQueue(APP_CODEX, { run: runner.run, timeoutMs: 10_000 });
  const logs = logRecorder();

  const tried = await codexWakeDue(ctx.store, {
    lease: ctx.lease,
    queue,
    now: NOW,
    log: logs.log,
  });

  assertRealMaxBufferError(runner.rawError, 'Codex wakeDue');
  assert.deepEqual(tried, [{ bot: 'kq', chat, ok: false, unknown: true }]);
  assert.deepEqual(
    claimedIds(ctx.store, chat),
    [wakeNotice.id, passiveNotice.id].sort(),
    'claims in announced must stay after maxBuffer overflow',
  );
  // An uncertain line keeps its record, with no notice to retry (2026-12-28).
  assert.deepEqual(
    codexRecords(ctx.store, chat).map(({ at, ids }) => ({ at, ids })),
    [{ at: NOW, ids: [] }],
    'the line\'s record must stay after maxBuffer overflow, with no retry',
  );
  assert.deepEqual(
    [wakeNotice, passiveNotice].map((n) => attemptCount(ctx.store, { messageId: n.id, chat, channel: 'queue' })),
    [1, 1],
    'attempt count must be 1, for the notice for information too',
  );
  assert.deepEqual(
    listUnread(ctx.store, { chat, now: NOW }).map((n) => n.messageId).sort(),
    [wakeNotice.id, passiveNotice.id].sort(),
    'notices must stay unread',
  );
  assert.equal(
    claimAnnouncements(ctx.store, { chat, now: NOW }).claimed,
    0,
    'no duplicate announcement claim after uncertain delivery',
  );
  assertOneLine(logs.lines, [secretWake, secretPassive]);
  assert.deepEqual(
    readAll(ctx.store, { chat, now: NOW }).map((n) => n.messageId).sort(),
    [wakeNotice.id, passiveNotice.id].sort(),
    'notices still show at the next inbox call',
  );
});

test('Copilot wakeDue keeps announced claims, wake hold, and unread notice when copilotSend hits ERR_CHILD_PROCESS_STDIO_MAXBUFFER', { timeout: 20_000 }, async (t) => {
  const s = scratch(t, 'issue103-copilot-');
  const home = path.join(s.dir, 'home');
  const ctx = copilotStore(s, home);
  const chat = COPILOT_CHAT;
  await setCopilotIdentity(ctx.store, chat, 'kq');

  const secretWake = 'copilot-secret-wake-body-103';
  const secretPassive = 'copilot-secret-passive-body-103';
  const [wakeNotice, passiveNotice] = await ctx.seed([
    { n: 1, toBot: 'kq', wake: true, body: secretWake },
    { n: 2, toBot: 'kq', wake: false, body: secretPassive },
  ]);

  const runner = makeRealOverflowRunner(t, 'stdout');
  const send = copilotSend(COPILOT_APP, { run: runner.run, timeoutMs: 10_000 });
  const logs = logRecorder();

  const tried = await copilotWakeDue(ctx.store, {
    lease: ctx.lease,
    send,
    now: NOW,
    log: logs.log,
  });

  assertRealMaxBufferError(runner.rawError, 'Copilot wakeDue');
  assert.deepEqual(tried, [{ bot: 'kq', chat, ok: false, unknown: true }]);
  assert.deepEqual(
    claimedIds(ctx.store, chat),
    [wakeNotice.id, passiveNotice.id].sort(),
    'claims in announced must stay after maxBuffer overflow',
  );
  // Copilot keeps no hold since 2026-12-28; an uncertain send earns no retry.
  assert.deepEqual(canRetry(copilotRecords(ctx.store, chat)), [], 'no record that can retry after maxBuffer overflow');
  assert.deepEqual(
    [wakeNotice, passiveNotice].map((n) => attemptCount(ctx.store, { messageId: n.id, chat, channel: 'send' })),
    [1, 1],
    'attempt count must be 1, for the notice for information too',
  );
  assert.deepEqual(
    listUnread(ctx.store, { chat, now: NOW }).map((n) => n.messageId).sort(),
    [wakeNotice.id, passiveNotice.id].sort(),
    'notices must stay unread',
  );
  assert.equal(
    claimAnnouncements(ctx.store, { chat, now: NOW }).claimed,
    0,
    'no duplicate announcement claim after uncertain delivery',
  );
  assertOneLine(logs.lines, [secretWake, secretPassive]);
  assert.deepEqual(
    readAll(ctx.store, { chat, now: NOW }).map((n) => n.messageId).sort(),
    [wakeNotice.id, passiveNotice.id].sort(),
    'notices still show at the next inbox call',
  );
});
