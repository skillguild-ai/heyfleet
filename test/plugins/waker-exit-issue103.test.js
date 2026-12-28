// Tests of stopping an in-flight wake child when its
// tool server exits or its waker stops (Codex `codex queue`, Copilot
// `github session send`).
//
// Requirement:
//   A wake in flight when its server exits (Codex `codex queue`, Copilot
//   `github session send`) loses its 15 s time limit, because that timer lives
//   in the exiting server: a harmless child ended at 16.2 s with nobody to stop
//   it. Stop that child before the exit. Its outcome is uncertain, so the
//   claims, the attempt and the hold stay.
//
// Spec: docs/design.md (wake table normative
//   rules): "An attempt whose delivery is uncertain (a timeout, or a crash
//   between the send and its record) keeps its claim, so the notice is
//   announced at most once per chat; it stays unread and shows at the next
//   inbox call. When a mailroom loses the lease after it has claimed notices
//   for a chat, before the wake is sent or while it is in flight, the old round
//   writes nothing more: its claims, attempt and hold stay; those notices get no wake and no hint of their own,
//   stay unread for that chat's inbox, and a later hint for that chat counts
//   them; one line is logged."
//
// Never runs real codex, github, gcloud, agentapi, or orca. Never touches
// /tmp or ~/.heyfleet; all scratch files and stores live under <repo>/.tmp.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { attemptCount, claimAnnouncements, listUnread } from '../../core/notices.js';
import { startCodexToolServer } from '../../plugins/codex/scripts/server.js';
import {
  codexQueue,
  startWaker as startCodexWaker,
} from '../../plugins/codex/scripts/waker.js';
import * as codexWakerNs from '../../plugins/codex/scripts/waker.js';
import { startCopilotToolServer } from '../../plugins/copilot/scripts/server.js';
import {
  APP_EXECUTABLE,
  copilotSend,
  startWaker as startCopilotWaker,
} from '../../core/copilot-waker.js';
import * as copilotWakerNs from '../../core/copilot-waker.js';
import { scratch, waitFor, sleep } from '../core/helpers/procs.js';

// Since 2026-12-28 each wake keeps its own record (wakeRecords) instead of
// one hold per chat; both wakers' wakeRecords are looked up when called, so
// that a waker without it fails the test that needs it, by name. A stop while
// the line or send is in flight leaves no record that can retry; in Codex the
// line's record stays, for its start and its opening.
const recordsOf = (ns, store, chat) => {
  assert.equal(typeof ns.wakeRecords, 'function', 'the waker exports wakeRecords');
  return ns.wakeRecords(store, chat);
};
const codexRecords = (store, chat) => recordsOf(codexWakerNs, store, chat);
const copilotRecords = (store, chat) => recordsOf(copilotWakerNs, store, chat);
// A record that can still give a retry: promoted, and keeping a notice.
const canRetry = (records) => records.filter((r) => r.pending !== true && (r.ids ?? []).length > 0);
import { mcpStreams, mcpClient } from '../core/helpers/mcp-client.js';
import { fakeGoogle } from '../core/helpers/google.js';
import { certs, MINUTE } from '../core/helpers/messages.js';
import {
  APP_CODEX,
  FAST,
  TOKENS,
  makeHome,
  within,
  codexStore,
  setIdentity as setCodexIdentity,
  unreadLine,
} from './codex/helpers.js';
import {
  copilotStore,
  setIdentity as setCopilotIdentity,
  CHAT_1,
  CHAT_2,
} from './copilot/helpers.js';
import { claimedIds, logRecorder, assertOneLine } from './copilot/waker-helpers.js';

const execFileAsync = promisify(execFile);
const posixOnly = { skip: process.platform === 'win32', timeout: 30_000 };
const shQuote = (str) => `'${str.replace(/'/g, `'\\''`)}'`;

const leaseHolder = (store) =>
  store.db.prepare('SELECT holder FROM lease WHERE one = 1').get()?.holder ?? null;

const noticeState = (store, id) =>
  store.db.prepare('SELECT state FROM messages WHERE message_id = ?').get(id)?.state;

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error?.code === 'ESRCH') return false;
    throw error;
  }
}

function readPid(file) {
  const pid = Number(fs.readFileSync(file, 'utf8').trim());
  assert.ok(Number.isInteger(pid) && pid > 1, `valid child PID in ${file}, got ${pid}`);
  return pid;
}

function readLaunches(file) {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line));
}

// One log line for an in-flight wake stopped on server exit (either lease-loss
// in flight or stopped/uncertain wake), naming the bot and chat and leaking no
// notice body. Rejects definite-failure ("not queued" / "not sent") messages.
function assertOneInFlightLogLine(lines, { bot, chat, secrets }) {
  assertOneLine(lines, secrets);
  const line = lines[0];
  assert.ok(line.includes(bot), `log line names bot ${bot}: ${JSON.stringify(line)}`);
  assert.ok(line.includes(chat), `log line names chat ${chat}: ${JSON.stringify(line)}`);
  assert.match(
    line,
    /\b(lease\b.*\b(lost|loss|released)|in[- ]flight|stopped|timed out|cancelled|canceled|aborted|may have been|may not have been)\b/i,
    `log line describes lost-lease or in-flight uncertain wake: ${JSON.stringify(line)}`,
  );
}

// Writes a harmless Node surrogate that traps SIGTERM, atomically publishes its
// PID to pidFile, records every launch to launchesFile, and sleeps 20 s before
// writing markerFile (never reached when killed). Also creates an executable
// wrapper at <dir>/ChatGPT.app/Contents/Resources/codex-cli/codex that exec's
// Node in-place (preserving PID) so Codex's default codexQueue runs it directly.
function makeHangingSurrogate(t, s, name) {
  const dir = path.join(s.dir, name);
  fs.mkdirSync(dir, { recursive: true });
  const scriptPath = path.join(dir, 'hanging-surrogate.mjs');
  const pidFile = path.join(dir, 'child.pid');
  const pidsFile = path.join(dir, 'all.pids');
  const launchesFile = path.join(dir, 'launches.jsonl');
  const markerFile = path.join(dir, 'finished.marker');

  const source = [
    "import fs from 'node:fs';",
    `const pidFile = ${JSON.stringify(pidFile)};`,
    `const pidsFile = ${JSON.stringify(pidsFile)};`,
    `const launchesFile = ${JSON.stringify(launchesFile)};`,
    `const markerFile = ${JSON.stringify(markerFile)};`,
    "process.on('SIGTERM', () => {});",
    'fs.appendFileSync(pidsFile, `${process.pid}\\n`);',
    'fs.appendFileSync(launchesFile, `${JSON.stringify({ pid: process.pid, argv: process.argv.slice(2) })}\\n`);',
    'const tmp = `${pidFile}.${process.pid}.tmp`;',
    'fs.writeFileSync(tmp, `${process.pid}\\n`);',
    'fs.renameSync(tmp, pidFile);',
    'setTimeout(() => {',
    "  fs.writeFileSync(markerFile, 'completed\\n');",
    '  process.exit(0);',
    '}, 20_000);',
    '',
  ].join('\n');
  fs.writeFileSync(scriptPath, source);

  const codexDir = path.join(dir, 'ChatGPT.app', 'Contents', 'Resources', 'codex-cli');
  fs.mkdirSync(codexDir, { recursive: true });
  const codexPath = path.join(codexDir, 'codex');
  fs.writeFileSync(
    codexPath,
    `#!/bin/sh\nexec ${shQuote(process.execPath)} ${shQuote(scriptPath)} "$@"\n`,
  );
  fs.chmodSync(codexPath, 0o755);

  const trackedPids = new Set();
  const trackPid = (pid) => {
    if (Number.isInteger(pid) && pid > 1) trackedPids.add(pid);
  };
  const collectPids = () => {
    for (const file of [pidFile, pidsFile]) {
      if (!fs.existsSync(file)) continue;
      for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
        const pid = Number(line.trim());
        if (Number.isInteger(pid) && pid > 1) trackedPids.add(pid);
      }
    }
    return [...trackedPids];
  };
  const killAll = () => {
    for (const pid of collectPids()) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // already exited
      }
    }
  };
  s.onCleanup(killAll);
  t.after(async () => {
    killAll();
    for (const pid of collectPids()) {
      await waitFor(() => !isAlive(pid), {
        timeoutMs: 2000,
        intervalMs: 10,
        what: `surrogate child ${pid} to exit`,
      }).catch(() => {});
    }
  });

  return { scriptPath, codexPath, pidFile, launchesFile, markerFile, trackPid, killAll };
}

// Writes a harmless Node surrogate that records its invocation and exits 0.
function makeFastExitSurrogate(s, name) {
  const dir = path.join(s.dir, name);
  fs.mkdirSync(dir, { recursive: true });
  const scriptPath = path.join(dir, 'fast-surrogate.mjs');
  const launchesFile = path.join(dir, 'launches.jsonl');
  const doneFile = path.join(dir, 'done.pid');

  const source = [
    "import fs from 'node:fs';",
    `const launchesFile = ${JSON.stringify(launchesFile)};`,
    `const doneFile = ${JSON.stringify(doneFile)};`,
    'fs.appendFileSync(launchesFile, `${JSON.stringify({ pid: process.pid, argv: process.argv.slice(2) })}\\n`);',
    'const tmp = `${doneFile}.${process.pid}.tmp`;',
    'fs.writeFileSync(tmp, `${process.pid}\\n`);',
    'fs.renameSync(tmp, doneFile);',
    'process.exit(0);',
    '',
  ].join('\n');
  fs.writeFileSync(scriptPath, source);

  const codexDir = path.join(dir, 'ChatGPT.app', 'Contents', 'Resources', 'codex-cli');
  fs.mkdirSync(codexDir, { recursive: true });
  const codexPath = path.join(codexDir, 'codex');
  fs.writeFileSync(
    codexPath,
    `#!/bin/sh\nexec ${shQuote(process.execPath)} ${shQuote(scriptPath)} "$@"\n`,
  );
  fs.chmodSync(codexPath, 0o755);

  return { scriptPath, codexPath, launchesFile, doneFile };
}

// ============================================================ 1. Codex server exit

test('Codex startCodexToolServer (default queue): stdin EOF stops and reaps in-flight SIGTERM-trapping child before server.closed resolves, keeps claims/attempt/hold, releases lease, skips second chat, and logs one line', posixOnly, async (t) => {
  const s = scratch(t, 'issue103-codex-srv-');
  const surrogate = makeHangingSurrogate(t, s, 'codex-surrogate');
  const b = makeHome(s, 'home', 'codex', { machine: 'mac-b', account: 'b-msg@example.com' });
  const google = fakeGoogle({ emptyWaitMs: 20 });
  google.addSubscription(`inbox-${b.id}`);
  google.addSubscription(`dir-${b.id}`);

  const base = Date.now() - MINUTE;
  const ctx = codexStore(s, b.home, { base });
  await setCodexIdentity(ctx.store, 'chat-kq', 'kq');
  await setCodexIdentity(ctx.store, 'chat-ops', 'ops');

  const secretWake = 'codex-exit-secret-wake-kq-103';
  const secretPassive = 'codex-exit-secret-passive-kq-103';
  const secretOps = 'codex-exit-secret-wake-ops-103';
  const [nWake, nPassive, nOps] = await ctx.seed(
    [
      { n: 1, toBot: 'kq', wake: true, body: secretWake },
      { n: 2, toBot: 'kq', wake: false, body: secretPassive },
      { n: 3, toBot: 'ops', wake: true, body: secretOps },
    ],
    { now: base + 1000 },
  );
  ctx.lease.release();

  const logs = logRecorder();
  const errors = [];
  const { input, output } = mcpStreams();
  const client = mcpClient(input, output);
  // No `queue` option passed: exercises the server's real default codexQueue(parentExecutable).
  const server = await startCodexToolServer({
    home: b.home,
    env: {},
    parentExecutable: surrogate.codexPath,
    input,
    output,
    pubsub: google.client('codex'),
    tokens: TOKENS,
    certs,
    wakeEveryMs: 20,
    log: logs.log,
    mailroom: { ...FAST, onError: (e) => errors.push(e) },
  });

  let ended = false;
  try {
    assert.equal(server.on, true, 'set-up: bundled codex path turns the Codex server on');
    await client.initialize();
    await waitFor(() => fs.existsSync(surrogate.pidFile), {
      timeoutMs: 10_000,
      what: 'default codexQueue to launch the surrogate child',
    });
    const childPid = readPid(surrogate.pidFile);
    surrogate.trackPid(childPid);
    assert.equal(isAlive(childPid), true, 'set-up: surrogate child is alive before stdin EOF');
    assert.ok(leaseHolder(ctx.store), 'set-up: server holds the lease while wake is in flight');

    ended = true;
    client.end();
    await within(server.closed, 5000, 'Codex server.closed after stdin EOF');

    assert.equal(
      isAlive(childPid),
      false,
      'in-flight Codex wake child must be stopped and reaped before server.closed resolves',
    );
    assert.equal(
      fs.existsSync(surrogate.markerFile),
      false,
      'stopped Codex child must not write its completion marker',
    );
    assert.deepEqual(
      claimedIds(ctx.store, 'chat-kq'),
      [nWake.id, nPassive.id].sort(),
      'claims in announced must stay for both notices on uncertain exit',
    );
    assert.equal(
      attemptCount(ctx.store, { messageId: nWake.id, chat: 'chat-kq', channel: 'queue' }),
      1,
      'attempt count must stay 1',
    );
    const kept = codexRecords(ctx.store, 'chat-kq');
    assert.equal(kept.length, 1, `the line's record for chat-kq must stay: ${JSON.stringify(kept)}`);
    assert.deepEqual(canRetry(kept), [], 'and it gives no retry');
    assert.equal(noticeState(ctx.store, nWake.id), 'unread', 'the notice must stay unread');
    assert.equal(noticeState(ctx.store, nPassive.id), 'unread', 'the notice for information must stay unread');
    assert.equal(
      claimAnnouncements(ctx.store, { chat: 'chat-kq' }).claimed,
      0,
      'claimed notices get no duplicate hint of their own',
    );
    assert.equal(leaseHolder(ctx.store), null, 'lease must be released on exit');

    const launches = readLaunches(surrogate.launchesFile);
    assert.equal(launches.length, 1, 'second chat must not be woken on server exit');
    assert.deepEqual(claimedIds(ctx.store, 'chat-ops'), [], 'second chat has no claims');
    assert.equal(
      attemptCount(ctx.store, { messageId: nOps.id, chat: 'chat-ops', channel: 'queue' }),
      0,
      'second chat has 0 attempts',
    );
    assert.deepEqual(codexRecords(ctx.store, 'chat-ops'), [], 'second chat has no record');
    assert.equal(noticeState(ctx.store, nOps.id), 'unread', 'second chat notice stays unread');

    assertOneInFlightLogLine(logs.lines, {
      bot: 'kq',
      chat: 'chat-kq',
      secrets: [secretWake, secretPassive, secretOps],
    });
    assert.deepEqual(errors, [], 'no mailroom errors');
  } finally {
    if (!ended) {
      client.end();
      await within(server.closed, 5000, 'Codex server cleanup close').catch(() => {});
    }
  }
});

// ============================================================ 2. Copilot server exit

test('Copilot startCopilotToolServer (copilotSend surrogate): stdin EOF stops and reaps in-flight SIGTERM-trapping child before server.closed resolves, keeps claims/attempt/hold, releases lease, skips second chat, and logs one line', posixOnly, async (t) => {
  const s = scratch(t, 'issue103-copilot-srv-');
  const surrogate = makeHangingSurrogate(t, s, 'copilot-surrogate');
  const b = makeHome(s, 'home', 'copilot', { machine: 'mac-b', account: 'b-msg@example.com' });
  const google = fakeGoogle({ emptyWaitMs: 20 });
  google.addSubscription(`inbox-${b.id}`);
  google.addSubscription(`dir-${b.id}`);

  const base = Date.now() - MINUTE;
  const ctx = copilotStore(s, b.home, { base });
  await setCopilotIdentity(ctx.store, CHAT_1, 'kq');
  await setCopilotIdentity(ctx.store, CHAT_2, 'ops');

  const secretWake = 'copilot-exit-secret-wake-kq-103';
  const secretPassive = 'copilot-exit-secret-passive-kq-103';
  const secretOps = 'copilot-exit-secret-wake-ops-103';
  const [nWake, nPassive, nOps] = await ctx.seed(
    [
      { n: 1, toBot: 'kq', wake: true, body: secretWake },
      { n: 2, toBot: 'kq', wake: false, body: secretPassive },
      { n: 3, toBot: 'ops', wake: true, body: secretOps },
    ],
    { now: base + 1000 },
  );
  ctx.lease.release();

  const runCalls = [];
  // Pass copilotSend's real execFile options through unchanged and preserve `.child`.
  const run = (file, args, options) => {
    runCalls.push([file, args, options]);
    return execFileAsync(process.execPath, [surrogate.scriptPath, ...args], options);
  };

  const logs = logRecorder();
  const errors = [];
  const { input, output } = mcpStreams();
  const client = mcpClient(input, output);
  const server = await startCopilotToolServer({
    home: b.home,
    env: {},
    gate: () => true,
    input,
    output,
    pubsub: google.client('copilot'),
    tokens: TOKENS,
    certs,
    send: copilotSend(APP_EXECUTABLE, { run }),
    ready: async () => true,
    wakeEveryMs: 20,
    log: logs.log,
    mailroom: { ...FAST, onError: (e) => errors.push(e) },
  });

  let ended = false;
  try {
    assert.equal(server.on, true, 'set-up: Copilot server is on');
    await client.initialize();
    await waitFor(() => fs.existsSync(surrogate.pidFile), {
      timeoutMs: 10_000,
      what: 'copilotSend to launch the surrogate child',
    });
    const childPid = readPid(surrogate.pidFile);
    surrogate.trackPid(childPid);
    assert.equal(isAlive(childPid), true, 'set-up: surrogate child is alive before stdin EOF');
    assert.ok(leaseHolder(ctx.store), 'set-up: server holds the lease while wake is in flight');

    ended = true;
    client.end();
    await within(server.closed, 5000, 'Copilot server.closed after stdin EOF');

    assert.equal(
      isAlive(childPid),
      false,
      'in-flight Copilot wake child must be stopped and reaped before server.closed resolves',
    );
    assert.equal(
      fs.existsSync(surrogate.markerFile),
      false,
      'stopped Copilot child must not write its completion marker',
    );
    assert.deepEqual(
      claimedIds(ctx.store, CHAT_1),
      [nWake.id, nPassive.id].sort(),
      'claims in announced must stay for both notices on uncertain exit',
    );
    assert.equal(
      attemptCount(ctx.store, { messageId: nWake.id, chat: CHAT_1, channel: 'send' }),
      1,
      'attempt count must stay 1',
    );
    assert.deepEqual(canRetry(copilotRecords(ctx.store, CHAT_1)), [], 'no record for CHAT_1 that can retry');
    assert.equal(noticeState(ctx.store, nWake.id), 'unread', 'the notice must stay unread');
    assert.equal(noticeState(ctx.store, nPassive.id), 'unread', 'the notice for information must stay unread');
    assert.equal(
      claimAnnouncements(ctx.store, { chat: CHAT_1 }).claimed,
      0,
      'claimed notices get no duplicate hint of their own',
    );
    assert.equal(leaseHolder(ctx.store), null, 'lease must be released on exit');

    assert.equal(runCalls.length, 1, 'copilotSend ran once; second chat was not woken');
    assert.equal(runCalls[0][0], APP_EXECUTABLE, 'copilotSend targeted the real app executable');
    assert.equal(readLaunches(surrogate.launchesFile).length, 1, 'only one surrogate child launched');
    assert.deepEqual(claimedIds(ctx.store, CHAT_2), [], 'second chat has no claims');
    assert.equal(
      attemptCount(ctx.store, { messageId: nOps.id, chat: CHAT_2, channel: 'send' }),
      0,
      'second chat has 0 attempts',
    );
    assert.deepEqual(copilotRecords(ctx.store, CHAT_2), [], 'second chat has no record');
    assert.equal(noticeState(ctx.store, nOps.id), 'unread', 'second chat notice stays unread');

    assertOneInFlightLogLine(logs.lines, {
      bot: 'kq',
      chat: CHAT_1,
      secrets: [secretWake, secretPassive, secretOps],
    });
    assert.deepEqual(errors, [], 'no mailroom errors');
  } finally {
    if (!ended) {
      client.end();
      await within(server.closed, 5000, 'Copilot server cleanup close').catch(() => {});
    }
  }
});

// ============================================================ 3. Direct startWaker.stop()

test('Codex startWaker.stop() with codexQueue: kills and reaps in-flight SIGTERM-trapping child before resolving (even with lease still held), keeps claims/attempt/hold, and does not wake a second chat', posixOnly, async (t) => {
  const s = scratch(t, 'issue103-codex-waker-');
  const surrogate = makeHangingSurrogate(t, s, 'codex-direct');
  const home = path.join(s.dir, 'home');
  const base = Date.now() - MINUTE;
  const ctx = codexStore(s, home, { base });
  await setCodexIdentity(ctx.store, 'chat-kq', 'kq');
  await setCodexIdentity(ctx.store, 'chat-ops', 'ops');

  const secretWake = 'codex-waker-stop-secret-kq-103';
  const secretPassive = 'codex-waker-stop-passive-kq-103';
  const secretOps = 'codex-waker-stop-secret-ops-103';
  const [nWake, nPassive, nOps] = await ctx.seed(
    [
      { n: 1, toBot: 'kq', wake: true, body: secretWake },
      { n: 2, toBot: 'kq', wake: false, body: secretPassive },
      { n: 3, toBot: 'ops', wake: true, body: secretOps },
    ],
    { now: base + 1000 },
  );
  // Keep ctx.lease held to prove waker.stop() itself kills the child and treats
  // the outcome as uncertain without relying on lease release.

  const logs = logRecorder();
  const errors = [];
  const waker = startCodexWaker({
    store: ctx.store,
    lease: ctx.lease,
    queue: codexQueue(surrogate.codexPath),
    everyMs: 20,
    log: logs.log,
    onError: (e) => errors.push(e),
  });

  let stopped = false;
  try {
    await waitFor(() => fs.existsSync(surrogate.pidFile), {
      timeoutMs: 10_000,
      what: 'direct Codex waker to launch surrogate child',
    });
    const childPid = readPid(surrogate.pidFile);
    surrogate.trackPid(childPid);
    assert.equal(isAlive(childPid), true, 'set-up: surrogate child is alive before waker.stop()');

    stopped = true;
    await within(Promise.resolve(waker.stop()), 5000, 'Codex waker.stop()');

    assert.equal(
      isAlive(childPid),
      false,
      'in-flight Codex child must be killed and reaped before waker.stop() resolves',
    );
    assert.equal(
      fs.existsSync(surrogate.markerFile),
      false,
      'stopped Codex child must not write its marker',
    );
    assert.deepEqual(
      claimedIds(ctx.store, 'chat-kq'),
      [nWake.id, nPassive.id].sort(),
      'claims stay when waker.stop() interrupts an in-flight wake',
    );
    assert.equal(
      attemptCount(ctx.store, { messageId: nWake.id, chat: 'chat-kq', channel: 'queue' }),
      1,
      'attempt count stays 1',
    );
    const kept = codexRecords(ctx.store, 'chat-kq');
    assert.equal(kept.length, 1, `the line's record stays: ${JSON.stringify(kept)}`);
    assert.deepEqual(canRetry(kept), [], 'and it gives no retry');
    assert.equal(noticeState(ctx.store, nWake.id), 'unread', 'the notice stays unread');
    assert.equal(noticeState(ctx.store, nPassive.id), 'unread', 'the notice for information stays unread');

    assert.equal(readLaunches(surrogate.launchesFile).length, 1, 'second chat must not be woken');
    assert.deepEqual(claimedIds(ctx.store, 'chat-ops'), [], 'second chat has no claims');
    assert.equal(
      attemptCount(ctx.store, { messageId: nOps.id, chat: 'chat-ops', channel: 'queue' }),
      0,
      'second chat has 0 attempts',
    );
    assert.deepEqual(codexRecords(ctx.store, 'chat-ops'), [], 'second chat has no record');
    for (const line of logs.lines) {
      for (const secret of [secretWake, secretPassive, secretOps]) {
        assert.ok(!line.includes(secret), `no notice text in log: ${line}`);
      }
    }
    assert.deepEqual(errors, [], 'no waker errors');
  } finally {
    if (!stopped) await within(Promise.resolve(waker.stop()), 5000, 'Codex waker cleanup').catch(() => {});
  }
});

test('Copilot startWaker.stop() with copilotSend: kills and reaps in-flight SIGTERM-trapping child before resolving (even with lease still held), keeps claims/attempt/hold, and does not wake a second chat', posixOnly, async (t) => {
  const s = scratch(t, 'issue103-copilot-waker-');
  const surrogate = makeHangingSurrogate(t, s, 'copilot-direct');
  const home = path.join(s.dir, 'home');
  const base = Date.now() - MINUTE;
  const ctx = copilotStore(s, home, { base });
  await setCopilotIdentity(ctx.store, CHAT_1, 'kq');
  await setCopilotIdentity(ctx.store, CHAT_2, 'ops');

  const secretWake = 'copilot-waker-stop-secret-kq-103';
  const secretPassive = 'copilot-waker-stop-passive-kq-103';
  const secretOps = 'copilot-waker-stop-secret-ops-103';
  const [nWake, nPassive, nOps] = await ctx.seed(
    [
      { n: 1, toBot: 'kq', wake: true, body: secretWake },
      { n: 2, toBot: 'kq', wake: false, body: secretPassive },
      { n: 3, toBot: 'ops', wake: true, body: secretOps },
    ],
    { now: base + 1000 },
  );
  // Keep ctx.lease held to prove waker.stop() itself kills the child and treats
  // the outcome as uncertain without relying on lease release.

  const runCalls = [];
  const run = (file, args, options) => {
    runCalls.push([file, args, options]);
    return execFileAsync(process.execPath, [surrogate.scriptPath, ...args], options);
  };

  const logs = logRecorder();
  const errors = [];
  const waker = startCopilotWaker({
    store: ctx.store,
    lease: ctx.lease,
    send: copilotSend(APP_EXECUTABLE, { run }),
    everyMs: 20,
    log: logs.log,
    onError: (e) => errors.push(e),
  });

  let stopped = false;
  try {
    await waitFor(() => fs.existsSync(surrogate.pidFile), {
      timeoutMs: 10_000,
      what: 'direct Copilot waker to launch surrogate child',
    });
    const childPid = readPid(surrogate.pidFile);
    surrogate.trackPid(childPid);
    assert.equal(isAlive(childPid), true, 'set-up: surrogate child is alive before waker.stop()');

    stopped = true;
    await within(Promise.resolve(waker.stop()), 5000, 'Copilot waker.stop()');

    assert.equal(
      isAlive(childPid),
      false,
      'in-flight Copilot child must be killed and reaped before waker.stop() resolves',
    );
    assert.equal(
      fs.existsSync(surrogate.markerFile),
      false,
      'stopped Copilot child must not write its marker',
    );
    assert.deepEqual(
      claimedIds(ctx.store, CHAT_1),
      [nWake.id, nPassive.id].sort(),
      'claims stay when waker.stop() interrupts an in-flight wake',
    );
    assert.equal(
      attemptCount(ctx.store, { messageId: nWake.id, chat: CHAT_1, channel: 'send' }),
      1,
      'attempt count stays 1',
    );
    assert.deepEqual(canRetry(copilotRecords(ctx.store, CHAT_1)), [], 'no record for CHAT_1 that can retry');
    assert.equal(noticeState(ctx.store, nWake.id), 'unread', 'the notice stays unread');
    assert.equal(noticeState(ctx.store, nPassive.id), 'unread', 'the notice for information stays unread');

    assert.equal(runCalls.length, 1, 'second chat must not be woken');
    assert.equal(readLaunches(surrogate.launchesFile).length, 1, 'only one surrogate child launched');
    assert.deepEqual(claimedIds(ctx.store, CHAT_2), [], 'second chat has no claims');
    assert.equal(
      attemptCount(ctx.store, { messageId: nOps.id, chat: CHAT_2, channel: 'send' }),
      0,
      'second chat has 0 attempts',
    );
    assert.deepEqual(copilotRecords(ctx.store, CHAT_2), [], 'second chat has no record');
    for (const line of logs.lines) {
      for (const secret of [secretWake, secretPassive, secretOps]) {
        assert.ok(!line.includes(secret), `no notice text in log: ${line}`);
      }
    }
    assert.deepEqual(errors, [], 'no waker errors');
  } finally {
    if (!stopped) await within(Promise.resolve(waker.stop()), 5000, 'Copilot waker cleanup').catch(() => {});
  }
});

// ============================================================ 4. Contrast: stdin open, normal exit 0

test('Contrast (Codex): with stdin kept open, a default-queue surrogate exiting 0 completes cleanly, keeps claims/attempt/hold, and logs nothing', posixOnly, async (t) => {
  const s = scratch(t, 'issue103-codex-ok-');
  const surrogate = makeFastExitSurrogate(s, 'codex-fast');
  const b = makeHome(s, 'home', 'codex', { machine: 'mac-b', account: 'b-msg@example.com' });
  const google = fakeGoogle({ emptyWaitMs: 20 });
  google.addSubscription(`inbox-${b.id}`);
  google.addSubscription(`dir-${b.id}`);

  const base = Date.now() - MINUTE;
  const ctx = codexStore(s, b.home, { base });
  await setCodexIdentity(ctx.store, 'chat-kq', 'kq');

  const secretBody = 'codex-contrast-secret-body-103';
  const [nWake] = await ctx.seed([{ n: 1, toBot: 'kq', wake: true, body: secretBody }], { now: base + 1000 });
  ctx.lease.release();

  const logs = logRecorder();
  const errors = [];
  const { input, output } = mcpStreams();
  const client = mcpClient(input, output);
  const server = await startCodexToolServer({
    home: b.home,
    env: {},
    parentExecutable: surrogate.codexPath,
    input,
    output,
    pubsub: google.client('codex'),
    tokens: TOKENS,
    certs,
    wakeEveryMs: 20,
    log: logs.log,
    mailroom: { ...FAST, onError: (e) => errors.push(e) },
  });

  try {
    assert.equal(server.on, true);
    await client.initialize();
    await waitFor(() => fs.existsSync(surrogate.doneFile), {
      timeoutMs: 10_000,
      what: 'fast-exit Codex surrogate to run',
    });
    const childPid = readPid(surrogate.doneFile);
    await waitFor(() => !isAlive(childPid), {
      timeoutMs: 5000,
      intervalMs: 10,
      what: 'fast-exit Codex surrogate to be reaped',
    });
    await sleep(100);

    const launches = readLaunches(surrogate.launchesFile);
    assert.equal(launches.length, 1, 'surrogate ran once');
    assert.deepEqual(launches[0].argv.slice(0, 4), ['queue', '--thread', 'chat-kq', '--message']);
    assert.ok(launches[0].argv[4].startsWith(unreadLine(1, 'kq')), launches[0].argv[4]);
    assert.ok(!launches[0].argv[4].includes(secretBody), 'no notice text in wake message');
    assert.deepEqual(claimedIds(ctx.store, 'chat-kq'), [nWake.id], 'claim kept after clean exit 0');
    assert.equal(
      attemptCount(ctx.store, { messageId: nWake.id, chat: 'chat-kq', channel: 'queue' }),
      1,
      'attempt count is 1',
    );
    assert.equal(canRetry(codexRecords(ctx.store, 'chat-kq')).length, 1, 'the line\'s record, with its retry, kept after clean exit 0');
    assert.deepEqual(
      listUnread(ctx.store, { chat: 'chat-kq' }).map((n) => n.messageId),
      [nWake.id],
      'notice stays unread for inbox',
    );
    assert.deepEqual(logs.lines, [], '0 error log lines on clean wake');
    assert.deepEqual(errors, [], 'no mailroom errors');
  } finally {
    client.end();
    await within(server.closed, 5000, 'Codex contrast server.closed');
  }
  assert.deepEqual(logs.lines, [], 'still 0 log lines after clean shutdown with no wake in flight');
});

test('Contrast (Copilot): with stdin kept open, a copilotSend surrogate exiting 0 completes cleanly, keeps claims/attempt/hold, and logs nothing', { timeout: 30_000 }, async (t) => {
  const s = scratch(t, 'issue103-copilot-ok-');
  const surrogate = makeFastExitSurrogate(s, 'copilot-fast');
  const b = makeHome(s, 'home', 'copilot', { machine: 'mac-b', account: 'b-msg@example.com' });
  const google = fakeGoogle({ emptyWaitMs: 20 });
  google.addSubscription(`inbox-${b.id}`);
  google.addSubscription(`dir-${b.id}`);

  const base = Date.now() - MINUTE;
  const ctx = copilotStore(s, b.home, { base });
  await setCopilotIdentity(ctx.store, CHAT_1, 'kq');

  const secretBody = 'copilot-contrast-secret-body-103';
  const [nWake] = await ctx.seed([{ n: 1, toBot: 'kq', wake: true, body: secretBody }], { now: base + 1000 });
  ctx.lease.release();

  let settled = 0;
  const run = (_file, args, options) => {
    const pending = execFileAsync(process.execPath, [surrogate.scriptPath, ...args], options);
    pending.then(
      () => { settled += 1; },
      () => { settled += 1; },
    );
    return pending;
  };

  const logs = logRecorder();
  const errors = [];
  const { input, output } = mcpStreams();
  const client = mcpClient(input, output);
  const server = await startCopilotToolServer({
    home: b.home,
    env: {},
    gate: () => true,
    input,
    output,
    pubsub: google.client('copilot'),
    tokens: TOKENS,
    certs,
    send: copilotSend(APP_EXECUTABLE, { run }),
    ready: async () => true,
    wakeEveryMs: 20,
    log: logs.log,
    mailroom: { ...FAST, onError: (e) => errors.push(e) },
  });

  try {
    assert.equal(server.on, true);
    await client.initialize();
    await waitFor(() => settled === 2 && fs.existsSync(surrogate.doneFile), {
      timeoutMs: 10_000,
      what: 'fast-exit Copilot surrogate to complete the send and the read of the queue',
    });
    await sleep(50);

    const launches = readLaunches(surrogate.launchesFile);
    assert.equal(launches.length, 2, 'surrogate ran for one send, then for one read of the queue');
    assert.deepEqual(launches[1].argv, ['session', 'queue', CHAT_1, '--json']);
    assert.deepEqual(launches[0].argv.slice(0, 3), ['session', 'send', CHAT_1]);
    assert.ok(launches[0].argv[3].startsWith(unreadLine(1, 'kq')), launches[0].argv[3]);
    assert.ok(!launches[0].argv[3].includes(secretBody), 'no notice text in wake message');
    assert.deepEqual(claimedIds(ctx.store, CHAT_1), [nWake.id], 'claim kept after clean exit 0');
    assert.equal(
      attemptCount(ctx.store, { messageId: nWake.id, chat: CHAT_1, channel: 'send' }),
      1,
      'attempt count is 1',
    );
    assert.equal(canRetry(copilotRecords(ctx.store, CHAT_1)).length, 1, 'the wake\'s record, with its retry, kept after clean exit 0');
    assert.deepEqual(
      listUnread(ctx.store, { chat: CHAT_1 }).map((n) => n.messageId),
      [nWake.id],
      'notice stays unread for inbox',
    );
    assert.deepEqual(logs.lines, [], '0 error log lines on clean wake');
    assert.deepEqual(errors, [], 'no mailroom errors');
  } finally {
    client.end();
    await within(server.closed, 5000, 'Copilot contrast server.closed');
  }
  assert.deepEqual(logs.lines, [], 'still 0 log lines after clean shutdown with no wake in flight');
});

// ============================================================ 5. Pre-aborted signal

test("pre-aborted signal: codexQueue and copilotSend start no child (run not called) and resolve 'unknown', while an unaborted signal runs once and returns true", async (t) => {
  await t.test('codexQueue', async () => {
    const runs = [];
    const run = async (...args) => {
      runs.push(args);
      return { stdout: '', stderr: '' };
    };
    const sender = codexQueue(APP_CODEX, { run });

    const aborted = new AbortController();
    aborted.abort();
    const outcome = await sender('chat-1', 'heyfleet: 1 unread for kq', { signal: aborted.signal });
    assert.equal(outcome, 'unknown', "already-aborted signal must resolve 'unknown'");
    assert.equal(runs.length, 0, 'already-aborted signal must not invoke run');

    const live = new AbortController();
    const ok = await sender('chat-1', 'heyfleet: 1 unread for kq', { signal: live.signal });
    assert.equal(ok, true, 'unaborted signal must return true');
    assert.equal(runs.length, 1, 'unaborted signal must invoke run once');
  });

  await t.test('copilotSend', async () => {
    const runs = [];
    const run = async (...args) => {
      runs.push(args);
      return { stdout: '', stderr: '' };
    };
    const sender = copilotSend(APP_EXECUTABLE, { run });

    const aborted = new AbortController();
    aborted.abort();
    const outcome = await sender('chat-1', 'heyfleet: 1 unread for kq', { signal: aborted.signal });
    assert.equal(outcome, 'unknown', "already-aborted signal must resolve 'unknown'");
    assert.equal(runs.length, 0, 'already-aborted signal must not invoke run');

    const live = new AbortController();
    const ok = await sender('chat-1', 'heyfleet: 1 unread for kq', { signal: live.signal });
    assert.equal(ok, true, 'unaborted signal must return true');
    assert.deepEqual(
      runs.map(([file, args]) => [file, args]),
      [
        [APP_EXECUTABLE, ['session', 'send', 'chat-1', 'heyfleet: 1 unread for kq']],
        [APP_EXECUTABLE, ['session', 'queue', 'chat-1', '--json']],
      ],
      'unaborted signal must invoke run once for the send, then once to read the queue',
    );
  });
});
