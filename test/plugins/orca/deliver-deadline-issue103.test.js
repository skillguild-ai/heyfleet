// Tests of the delivery deadline: bounding openTerminal and closeTerminal by
// it in plugins/orca/lib/deliver.js, and verifying wakeDue
// in plugins/orca/lib/waker.js does not stall when one bot's openTerminal
// never answers.
//
// Requirement:
//   - openTerminal that does not answer by timeoutMs -> outcome 'uncertain'
//     (not 'failed'), closeTerminal not called, temp files in dir cleaned up,
//     no unhandled rejection if openTerminal rejects later.
//   - openTerminal that rejects before timeoutMs -> outcome 'failed',
//     closeTerminal not called, temp files in dir cleaned up.
//   - closeTerminal that does not answer by the deadline -> dropped without
//     hanging, preserving the delivery outcome ('delivered', 'refused', or
//     'uncertain' after polling timeout), temp files in dir cleaned up, no
//     unhandled rejection if closeTerminal rejects later.
//   - wakeDue with real deliverMail -> a stalled openTerminal for one bot
//     leaves its notice unread and claimed ('uncertain') and does not stall
//     delivery to the next bot.
//   - late openTerminal follow-up -> when openTerminal resolves AFTER timeoutMs
//     with a non-empty terminalId, closeTerminal(terminalId) is called once
//     without blocking and without unhandled rejections (whether closeTerminal
//     rejects asynchronously, throws synchronously, or never settles); no close
//     when terminalId is missing/null/empty; resolving before timeoutMs still
//     closes exactly once.
//   - what is left in dir -> each delivery uses its own
//     folder inside dir removed in finally so a command finishing late or a
//     shell starting late leaves nothing in dir and a late-starting shell never
//     runs the send; openTerminal is bounded by timeoutMs itself (not longer).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { deliverMail } from '../../../plugins/orca/lib/deliver.js';
import { wakeDue } from '../../../plugins/orca/lib/waker.js';
import { scratch } from '../../core/helpers/procs.js';
import { heldClock } from '../../core/fixtures/held-clock.js';
import {
  KQ_ID, OPS_ID, OWN_S, T0,
  fakeOrcaBin, listTree, sendLineArgs,
  makeBotFolder, orcaStore, holdHome, announcedRows, messageState,
} from './helpers.js';

const posixOnly = { skip: process.platform === 'win32' ? 'the fake orca is a shell script' : false, timeout: 30_000 };
// The send takes only paths that start with "/" and types a POSIX shell line,
// so on Windows it fails before any terminal is opened (2027-01-01).
const posixSend = { skip: process.platform === 'win32' ? 'the Orca plugin\'s send runs in a POSIX shell' : false, timeout: 30_000 };
const TEXT = 'done, see PR #103';
const NOW = T0 + 5 * 60_000;
const OK = (id = 'msg-103') => JSON.stringify({ ok: true, result: { messageId: id } }) + '\n';
const REFUSED = (code = 'runtime_error') =>
  JSON.stringify({ ok: false, error: { code, message: 'kq has no chat' } }) + '\n';

const pick = (r) =>
  Object.fromEntries(['outcome', 'messageId', 'errorCode'].filter((k) => r?.[k] !== undefined).map((k) => [k, r[k]]));

const oneTurn = () => new Promise((resolve) => setImmediate(resolve));
const flushTurns = async (count = 8) => {
  for (let i = 0; i < count; i += 1) await oneTurn();
};

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function trackUnhandled(t) {
  const errors = [];
  const onUnhandled = (reason) => { errors.push(reason); };
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.off('unhandledRejection', onUnhandled));
  return errors;
}

// Deterministic test clock for deliverMail: now() never reads Date.now(), and
// sleeps stay pending until advance() reaches their due time or their signal
// aborts. When waitForExit is supplied and a real shell child is in flight,
// poll sleeps (ref !== false) wake on the child's exit event without moving
// the clock (2027-01-01).
function fakeClock(start = 0, waitForExit = null) {
  let time = start;
  let registered = 0;
  const pending = new Set();
  const watchers = new Set();
  const notify = () => {
    for (const watch of [...watchers]) watch();
  };
  const abortError = (signal) =>
    signal.reason ?? Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
  const sleep = (ms, { signal, ref } = {}) =>
    new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(abortError(signal));
        return;
      }
      if (!(ms > 0)) {
        resolve();
        return;
      }
      if (ref !== false && waitForExit) {
        const exit = waitForExit();
        if (exit) {
          let settled = false;
          const onAbort = () => {
            if (settled) return;
            settled = true;
            reject(abortError(signal));
          };
          const done = () => {
            if (settled) return;
            settled = true;
            signal?.removeEventListener('abort', onAbort);
            resolve();
          };
          signal?.addEventListener('abort', onAbort, { once: true });
          if (!exit.done) {
            exit.promise.then(() => {
              exit.woke = true;
              done();
            });
            return;
          }
          setImmediate(() => {
            if (exit.woke) time += ms;
            exit.woke = true;
            done();
          });
          return;
        }
      }
      registered += 1;
      const sleeper = { seq: registered, at: time, due: time + ms, ref, resolve };
      pending.add(sleeper);
      signal?.addEventListener(
        'abort',
        () => {
          if (pending.delete(sleeper)) reject(abortError(signal));
        },
        { once: true },
      );
      notify();
    });
  const newestAfter = (seq, filter) => [...pending].filter((s) => s.seq > seq && filter(s)).sort((a, b) => b.seq - a.seq)[0];
  return {
    now: () => time,
    sleep,
    jump(to) {
      time = to;
    },
    hasPending(filter = () => true) {
      for (const s of pending) {
        if (filter(s)) return true;
      }
      return false;
    },
    advance(to) {
      time = to;
      for (const s of [...pending]) {
        if (s.due <= time) {
          pending.delete(s);
          s.resolve();
        }
      }
    },
    sleeperAfter(seq, filter = () => true) {
      return new Promise((resolve) => {
        const watch = () => {
          const s = newestAfter(seq, filter);
          if (s) {
            watchers.delete(watch);
            resolve(s);
          }
        };
        watchers.add(watch);
        watch();
      });
    },
  };
}

function readLine(stream, label) {
  return new Promise((resolve, reject) => {
    let buf = '';
    const onData = (chunk) => {
      buf += chunk;
      const idx = buf.indexOf('\n');
      if (idx >= 0) {
        cleanup();
        resolve(buf.slice(0, idx));
      }
    };
    const onEnd = () => {
      cleanup();
      reject(new Error(`ended before ${label} line`));
    };
    const onError = (err) => {
      cleanup();
      reject(err);
    };
    const cleanup = () => {
      stream.off('data', onData);
      stream.off('end', onEnd);
      stream.off('error', onError);
    };
    stream.on('data', onData);
    stream.once('end', onEnd);
    stream.once('error', onError);
  });
}

// Runs each deliverMail send line in a real shell in its own process group,
// passing its values as positional parameters of a fixed script (helpers
// sendLineArgs) and refusing any other line, and exposes the child's exit
// event so fakeClock wakes deliverMail on shell completion rather than
// elapsed real time (2027-01-02).
function eventTerminals(t) {
  const opened = [];
  const closed = [];
  const procs = new Map();
  let latestExit = null;
  let n = 0;
  const killGroup = async (proc) => {
    if (proc.exitCode === null && proc.signalCode === null) {
      try {
        process.kill(-proc.pid, 'SIGKILL');
      } catch {
        // already gone
      }
      await proc.exited;
    }
  };
  const cleanup = async () => {
    for (const proc of procs.values()) await killGroup(proc);
  };
  if (typeof t.onCleanup === 'function') t.onCleanup(cleanup);
  else t.after(cleanup);
  return {
    opened,
    closed,
    latestExit: () => latestExit,
    async waitLatestExit() {
      assert.ok(latestExit, 'set-up: a terminal was opened');
      await latestExit.promise;
      if (latestExit.error) throw latestExit.error;
    },
    async openTerminal({ path: cwd, title, command } = {}) {
      n += 1;
      const terminalId = `term-${n}`;
      opened.push({ terminalId, path: cwd, title, command });
      const proc = spawn('/bin/sh', sendLineArgs(command), {
        cwd,
        env: { PATH: '/usr/bin:/bin', HOME: cwd },
        detached: true,
        stdio: 'ignore',
      });
      const exit = { done: false, woke: false, code: null, signal: null, error: null, promise: null };
      exit.promise = new Promise((resolve) => {
        const finish = (code, signal, error) => {
          if (exit.done) return;
          exit.done = true;
          exit.code = code ?? null;
          exit.signal = signal ?? null;
          exit.error = error ?? null;
          resolve();
        };
        proc.once('exit', (code, signal) => finish(code, signal, null));
        proc.once('error', (err) => finish(null, null, err));
      });
      proc.exited = exit.promise;
      latestExit = exit;
      procs.set(terminalId, proc);
      return { terminalId };
    },
    async closeTerminal(terminalId) {
      closed.push(terminalId);
      const proc = procs.get(terminalId);
      if (proc) await killGroup(proc);
    },
  };
}

function world(t, orcaOptions = {}) {
  // Before scratch: clean-ups run in this order, and a fake orca that still
  // starts writes in the folder that scratch removes.
  const term = eventTerminals(t);
  const s = scratch(t, 'orca-deliver-103-');
  const botFolder = path.join(s.dir, 'home', '.orca', 'bots', 'kq');
  fs.mkdirSync(botFolder, { recursive: true });
  const dir = path.join(s.dir, 'mail');
  fs.mkdirSync(dir, { recursive: true });
  const fake = fakeOrcaBin(path.join(s.dir, 'fake-orca'), orcaOptions);
  return { s, botFolder, dir, fake, term };
}

async function waitForCalls(check, what, maxTurns = 200) {
  for (let i = 0; i < maxTurns && !check(); i += 1) await oneTurn();
  assert.ok(check(), `expected ${what}`);
}

// ------------------------------------------------------------ 1. stalled openTerminal

test('openTerminal never answers: resolves uncertain by timeoutMs, skips closeTerminal, cleans dir, and ignores a later rejection', posixSend, async (t) => {
  const w = world(t, { stdout: OK('unused'), code: 0 });
  const unhandled = trackUnhandled(t);
  const clock = fakeClock(0);
  const open = deferred();
  const openCalls = [];
  const closed = [];
  let settled = false;

  const pending = deliverMail({
    orcaBin: w.fake.bin,
    botId: KQ_ID,
    chatId: null,
    text: TEXT,
    path: w.botFolder,
    dir: w.dir,
    openTerminal: (opts) => {
      openCalls.push(opts);
      return open.promise;
    },
    closeTerminal: async (id) => { closed.push(id); },
    timeoutMs: 80,
    pollMs: 10,
    now: clock.now,
    sleep: clock.sleep,
  }).then((r) => {
    settled = true;
    return r;
  });

  await flushTurns();
  assert.equal(settled, false, 'still pending at t = 0');
  clock.advance(79);
  await flushTurns();
  assert.equal(settled, false, 'still pending at timeoutMs - 1 (79 ms)');

  clock.advance(80);
  await flushTurns();
  assert.equal(settled, true, 'settled right at timeoutMs (80 ms)');
  const result = await pending;
  assert.deepEqual(pick(result), { outcome: 'uncertain' });
  assert.equal(openCalls.length, 1, 'openTerminal was called once');
  assert.deepEqual(closed, [], 'closeTerminal is not called when openTerminal never answered');
  assert.deepEqual(listTree(w.dir), [], 'temp files in dir are cleaned up');

  open.reject(new Error('late openTerminal failure'));
  await flushTurns();
  clock.advance(100);
  await flushTurns();
  assert.deepEqual(unhandled, [], 'a late openTerminal rejection causes no unhandled rejection');
});

// ------------------------------------------------------------ 2. prompt openTerminal rejection

test('openTerminal rejecting promptly before timeoutMs still resolves failed and cleans dir', posixSend, async (t) => {
  const w = world(t, { stdout: OK('unused'), code: 0 });
  const clock = fakeClock(0);
  const openCalls = [];
  const closed = [];

  const result = await deliverMail({
    orcaBin: w.fake.bin,
    botId: KQ_ID,
    chatId: null,
    text: TEXT,
    path: w.botFolder,
    dir: w.dir,
    openTerminal: async (opts) => {
      openCalls.push(opts);
      throw new Error('terminal.create refused');
    },
    closeTerminal: async (id) => { closed.push(id); },
    timeoutMs: 5000,
    pollMs: 10,
    now: clock.now,
    sleep: clock.sleep,
  });

  assert.deepEqual(pick(result), { outcome: 'failed' });
  assert.equal(openCalls.length, 1, 'openTerminal was called once');
  assert.deepEqual(closed, [], 'closeTerminal is not called when openTerminal rejected');
  assert.deepEqual(listTree(w.dir), [], 'temp files in dir are cleaned up');
});

// ------------------------------------------------------------ 3. stalled closeTerminal after delivered

test('closeTerminal never answers after delivered: drops wait by deadline, preserves delivered, cleans dir, and ignores a later rejection', posixOnly, async (t) => {
  const w = world(t, { stdout: OK('msg-close-delivered'), code: 0 });
  const unhandled = trackUnhandled(t);
  const close = deferred();
  const closed = [];
  const timeoutMs = 600;
  const clock = fakeClock(0, w.term.latestExit);
  let settled = false;

  const pending = deliverMail({
    orcaBin: w.fake.bin,
    botId: KQ_ID,
    chatId: null,
    text: TEXT,
    path: w.botFolder,
    dir: w.dir,
    openTerminal: async (opts) => {
      const opened = await w.term.openTerminal(opts);
      // Advance 550 ms before returning so poll and close share the 600 ms deadline (2027-01-01).
      clock.jump(timeoutMs - 50);
      return opened;
    },
    closeTerminal: (id) => {
      closed.push(id);
      return close.promise;
    },
    timeoutMs,
    pollMs: 10,
    now: clock.now,
    sleep: clock.sleep,
  }).then((r) => {
    settled = true;
    return r;
  });

  await flushTurns();
  assert.equal(w.term.opened.length, 1, 'one terminal was opened');
  await w.term.waitLatestExit();
  await flushTurns();
  assert.deepEqual(closed, [w.term.opened[0].terminalId], 'closeTerminal was called with the opened terminal id');
  assert.equal(settled, false, 'still waiting while closeTerminal has not answered');
  assert.equal(
    clock.hasPending((s) => s.ref === false && s.due === timeoutMs),
    true,
    'closeTerminal wait is bounded by the original deadline',
  );
  clock.advance(timeoutMs - 1);
  await flushTurns();
  assert.equal(settled, false, `still waiting just before deadline (${timeoutMs - 1} ms)`);

  clock.advance(timeoutMs);
  await flushTurns();
  assert.equal(settled, true, `settled right at deadline (${timeoutMs} ms)`);
  const result = await pending;
  assert.deepEqual(pick(result), { outcome: 'delivered', messageId: 'msg-close-delivered' });
  assert.equal(w.term.opened.length, 1, 'one terminal was opened');
  assert.deepEqual(closed, [w.term.opened[0].terminalId], 'closeTerminal was called with the opened terminal id');
  assert.deepEqual(listTree(w.dir), [], 'temp files in dir are cleaned up');

  close.reject(new Error('late closeTerminal failure'));
  await flushTurns();
  clock.advance(timeoutMs + 20);
  await flushTurns();
  assert.deepEqual(unhandled, [], 'a late closeTerminal rejection causes no unhandled rejection');
});

// ------------------------------------------------------------ 4. stalled closeTerminal after refused

test('closeTerminal never answers after refused: drops wait by deadline, preserves refused, cleans dir, and ignores a later rejection', posixOnly, async (t) => {
  const w = world(t, { stdout: REFUSED('runtime_error'), stderr: 'error: no chat\n', code: 1 });
  const unhandled = trackUnhandled(t);
  const close = deferred();
  const closed = [];
  const timeoutMs = 600;
  const clock = fakeClock(0, w.term.latestExit);
  let settled = false;

  const pending = deliverMail({
    orcaBin: w.fake.bin,
    botId: KQ_ID,
    chatId: OWN_S,
    text: TEXT,
    path: w.botFolder,
    dir: w.dir,
    openTerminal: async (opts) => {
      const opened = await w.term.openTerminal(opts);
      // Advance 550 ms before returning so poll and close share the 600 ms deadline (2027-01-01).
      clock.jump(timeoutMs - 50);
      return opened;
    },
    closeTerminal: (id) => {
      closed.push(id);
      return close.promise;
    },
    timeoutMs,
    pollMs: 10,
    now: clock.now,
    sleep: clock.sleep,
  }).then((r) => {
    settled = true;
    return r;
  });

  await flushTurns();
  assert.equal(w.term.opened.length, 1, 'one terminal was opened');
  await w.term.waitLatestExit();
  await flushTurns();
  assert.deepEqual(closed, [w.term.opened[0].terminalId], 'closeTerminal was called with the opened terminal id');
  assert.equal(settled, false, 'still waiting while closeTerminal has not answered');
  assert.equal(
    clock.hasPending((s) => s.ref === false && s.due === timeoutMs),
    true,
    'closeTerminal wait is bounded by the original deadline',
  );
  clock.advance(timeoutMs - 1);
  await flushTurns();
  assert.equal(settled, false, `still waiting just before deadline (${timeoutMs - 1} ms)`);

  clock.advance(timeoutMs);
  await flushTurns();
  assert.equal(settled, true, `settled right at deadline (${timeoutMs} ms)`);
  const result = await pending;
  assert.deepEqual(pick(result), { outcome: 'refused', errorCode: 'runtime_error' });
  assert.equal(w.term.opened.length, 1, 'one terminal was opened');
  assert.deepEqual(closed, [w.term.opened[0].terminalId], 'closeTerminal was called with the opened terminal id');
  assert.deepEqual(listTree(w.dir), [], 'temp files in dir are cleaned up');

  close.reject(new Error('late closeTerminal failure'));
  await flushTurns();
  clock.advance(timeoutMs + 20);
  await flushTurns();
  assert.deepEqual(unhandled, [], 'a late closeTerminal rejection causes no unhandled rejection');
});

// ------------------------------------------------------------ 5. stalled closeTerminal after polling timeout

test('closeTerminal never answers after polling timeout: calls closeTerminal, drops wait without hanging, returns uncertain, and cleans dir', posixOnly, async (t) => {
  const opened = [];
  const closed = [];
  let proc = null;
  let exited = null;
  const killGroup = async () => {
    if (proc && proc.exitCode === null && proc.signalCode === null) {
      try {
        process.kill(-proc.pid, 'SIGKILL');
      } catch {
        // already gone
      }
      await exited;
    }
    proc?.stdio?.[3]?.destroy();
    proc?.stdio?.[4]?.destroy();
  };
  t.after(killGroup);
  const w = world(t);
  const blockedBin = path.join(w.s.dir, 'blocked-orca');
  fs.writeFileSync(
    blockedBin,
    '#!/bin/sh\nprintf \'started\\n\' >&3\nexec /bin/cat <&4 >/dev/null\n',
  );
  fs.chmodSync(blockedBin, 0o755);

  const unhandled = trackUnhandled(t);
  const close = deferred();
  const clock = fakeClock(0);
  const timeoutMs = 80;
  let ready;
  let settled = false;

  const pending = deliverMail({
    orcaBin: blockedBin,
    botId: KQ_ID,
    chatId: null,
    text: TEXT,
    path: w.botFolder,
    dir: w.dir,
    openTerminal: async ({ path: cwd, title, command }) => {
      opened.push({ terminalId: 'term-1', path: cwd, title, command });
      proc = spawn('/bin/sh', sendLineArgs(command), {
        cwd,
        env: { PATH: '/usr/bin:/bin', HOME: cwd },
        detached: true,
        stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'],
      });
      exited = new Promise((resolve) => {
        proc.once('exit', resolve);
        proc.once('error', resolve);
      });
      ready = readLine(proc.stdio[3], 'started');
      return { terminalId: 'term-1' };
    },
    closeTerminal: (id) => {
      closed.push(id);
      return close.promise;
    },
    timeoutMs,
    pollMs: 10,
    now: clock.now,
    sleep: clock.sleep,
  }).then((r) => {
    settled = true;
    return r;
  });

  assert.equal(await ready, 'started', 'set-up: blocked orca started');
  let seq = 0;
  for (;;) {
    const poll = await Promise.race([
      clock.sleeperAfter(seq, (s) => s.ref !== false),
      pending.then((early) => {
        throw new Error(`deliverMail settled early: ${JSON.stringify(pick(early))}`);
      }),
    ]);
    seq = poll.seq;
    if (poll.due >= timeoutMs) break;
    clock.advance(poll.due);
    await oneTurn();
  }
  clock.advance(timeoutMs - 1);
  await flushTurns();
  assert.equal(settled, false, `still waiting just before timeoutMs (${timeoutMs - 1} ms)`);

  clock.advance(timeoutMs);
  await flushTurns();
  assert.equal(settled, true, `settled right at deadline (${timeoutMs} ms)`);
  const result = await pending;
  assert.deepEqual(pick(result), { outcome: 'uncertain' });
  assert.equal(opened.length, 1, 'one terminal was opened');
  assert.deepEqual(closed, [opened[0].terminalId], 'closeTerminal was called with the opened terminal id');
  assert.deepEqual(listTree(w.dir), [], 'temp files in dir are cleaned up');

  close.reject(new Error('late closeTerminal failure after timeout'));
  await flushTurns();
  clock.advance(timeoutMs + 20);
  await flushTurns();
  assert.deepEqual(unhandled, [], 'a late closeTerminal rejection causes no unhandled rejection');
});

// ------------------------------------------------------------ 6. wakeDue integration

test('wakeDue with real deliverMail: stalled openTerminal for kq stays uncertain and unread while ops still delivers and is read', posixOnly, async (t) => {
  const term = eventTerminals(t);
  const s = scratch(t, 'orca-deliver-103-wake-');
  heldClock(t, NOW);
  const unhandled = trackUnhandled(t);
  const home = path.join(s.dir, 'home');
  const kq = makeBotFolder(home, 'kq', KQ_ID);
  const ops = makeBotFolder(home, 'ops', OPS_ID);
  const ctx = orcaStore(s, home);
  holdHome(ctx.store, 'kq');
  holdHome(ctx.store, 'ops');

  const [kqNotice, opsNotice] = await ctx.seed([
    { n: 1, toBot: 'kq', wake: true, body: 'notice for kq with stalled open' },
    { n: 2, toBot: 'ops', wake: true, body: 'notice for ops that should deliver' },
  ]);

  const mailDir = path.join(s.dir, 'mail');
  fs.mkdirSync(mailDir, { recursive: true });
  const fake = fakeOrcaBin(path.join(s.dir, 'fake-orca'), { stdout: OK('orca-ops-1'), code: 0 });
  const kqOpen = deferred();
  const kqStarted = deferred();
  let kqDone = false;
  const logged = [];
  const clock = fakeClock(0, term.latestExit);

  const deliver = ({ botId, chatId, text, path: botDir }) => {
    const p = deliverMail({
      orcaBin: fake.bin,
      botId,
      chatId,
      text,
      path: botDir,
      dir: mailDir,
      openTerminal: (opts) => {
        if (opts.path === kq.path) {
          kqStarted.resolve();
          return kqOpen.promise;
        }
        return term.openTerminal(opts);
      },
      closeTerminal: term.closeTerminal,
      timeoutMs: 600,
      pollMs: 10,
      now: clock.now,
      sleep: clock.sleep,
    });
    if (botId === KQ_ID) {
      p.then(
        () => { kqDone = true; },
        () => { kqDone = true; },
      );
    }
    return p;
  };

  const wakePromise = wakeDue(ctx.store, {
    lease: ctx.lease,
    bots: new Map([['kq', kq], ['ops', ops]]),
    deliver,
    now: NOW,
    log: (...args) => logged.push(args),
  });

  await kqStarted.promise;
  await flushTurns();
  assert.equal(messageState(ctx.store, kqNotice.id), 'unread', 'kq notice still unread before deadline');
  clock.advance(599);
  await flushTurns();
  assert.equal(kqDone, false, 'kq deliverMail still pending at 599 ms');
  assert.equal(announcedRows(ctx.store).some((r) => r.message_id === kqNotice.id), true, 'kq claim held at 599 ms');
  assert.equal(term.opened.length, 0, 'ops has not run before kq hits timeoutMs (600 ms)');

  clock.advance(600);
  await flushTurns();
  assert.equal(kqDone, true, 'kq deliverMail settled right at timeoutMs (600 ms)');
  const results = await wakePromise;

  const byBot = [...results].sort((a, b) => a.bot.localeCompare(b.bot));
  assert.deepEqual(byBot, [
    { bot: 'kq', chat: 'orca-home:kq', messageId: kqNotice.id, outcome: 'uncertain' },
    { bot: 'ops', chat: 'orca-home:ops', messageId: opsNotice.id, outcome: 'delivered' },
  ]);

  assert.equal(messageState(ctx.store, kqNotice.id), 'unread', 'kq notice remains unread');
  assert.equal(
    announcedRows(ctx.store).some((r) => r.message_id === kqNotice.id && r.chat_id === 'orca-home:kq'),
    true,
    'kq claim is kept in announced',
  );
  assert.equal(logged.length, 1, 'one log line for kq uncertain delivery');

  assert.equal(messageState(ctx.store, opsNotice.id), 'read', 'ops notice is marked read');
  assert.equal(fake.ran(), true, 'ops notice actually invoked orca');
  assert.ok(fake.argv().includes(`bot:${OPS_ID}`), 'orca targeted ops');
  assert.ok(fake.body().includes('notice for ops that should deliver'), 'orca sent ops notice body');
  assert.equal(term.opened.length, 1, 'only ops opened a terminal');
  assert.deepEqual(term.closed, [term.opened[0].terminalId], 'ops terminal was closed');
  assert.deepEqual(listTree(mailDir), [], 'no temp files left in mailDir');

  kqOpen.reject(new Error('late kq openTerminal failure'));
  await flushTurns();
  clock.advance(620);
  await flushTurns();
  assert.deepEqual(unhandled, [], 'a late openTerminal rejection causes no unhandled rejection');
});

// ------------------------------------------------------------ 7. late openTerminal closes terminal

test('late openTerminal resolving with a terminalId after timeoutMs closes that terminal once without blocking', posixSend, async (t) => {
  const w = world(t, { stdout: OK('unused'), code: 0 });
  const unhandled = trackUnhandled(t);
  const clock = fakeClock(0);
  const open = deferred();
  const close = deferred();
  const closed = [];
  let settled = false;

  const pending = deliverMail({
    orcaBin: w.fake.bin,
    botId: KQ_ID,
    chatId: null,
    text: TEXT,
    path: w.botFolder,
    dir: w.dir,
    openTerminal: () => open.promise,
    closeTerminal: (id) => {
      closed.push(id);
      return close.promise; // never settles on its own
    },
    timeoutMs: 80,
    pollMs: 10,
    now: clock.now,
    sleep: clock.sleep,
  }).then((r) => {
    settled = true;
    return r;
  });

  await flushTurns();
  clock.advance(79);
  await flushTurns();
  assert.equal(settled, false, 'still pending at timeoutMs - 1');
  clock.advance(80);
  await flushTurns();
  assert.equal(settled, true, 'settled right at timeoutMs (80 ms)');
  const result = await pending;

  assert.deepEqual(pick(result), { outcome: 'uncertain' });
  assert.deepEqual(closed, [], 'closeTerminal is not called before openTerminal resolves');
  assert.deepEqual(listTree(w.dir), [], 'temp files in dir are cleaned up');

  open.resolve({ terminalId: 'term-late-1' });
  await waitForCalls(() => closed.length > 0, 'late closeTerminal call');
  await flushTurns();
  clock.advance(100);
  await flushTurns();
  assert.deepEqual(closed, ['term-late-1'], 'closeTerminal was called once with the late terminalId');
  assert.deepEqual(unhandled, [], 'no unhandled rejection');
});

// ------------------------------------------------------------ 8. late openTerminal close errors

test('late openTerminal closeTerminal async rejection and sync throw cause no unhandled rejection', posixSend, async (t) => {
  const cases = [
    ['async rejection', () => Promise.reject(new Error('late async close failure'))],
    ['sync throw', () => { throw new Error('late sync close failure'); }],
  ];

  for (const [label, failClose] of cases) {
    await t.test(label, async (st) => {
      const w = world(st, { stdout: OK('unused'), code: 0 });
      const unhandled = trackUnhandled(st);
      const clock = fakeClock(0);
      const open = deferred();
      const closed = [];
      let settled = false;

      const pending = deliverMail({
        orcaBin: w.fake.bin,
        botId: KQ_ID,
        chatId: null,
        text: TEXT,
        path: w.botFolder,
        dir: w.dir,
        openTerminal: () => open.promise,
        closeTerminal: (id) => {
          closed.push(id);
          return failClose();
        },
        timeoutMs: 80,
        pollMs: 10,
        now: clock.now,
        sleep: clock.sleep,
      }).then((r) => {
        settled = true;
        return r;
      });

      await flushTurns();
      clock.advance(79);
      await flushTurns();
      assert.equal(settled, false, 'still pending at timeoutMs - 1');
      clock.advance(80);
      await flushTurns();
      assert.equal(settled, true, 'settled right at timeoutMs (80 ms)');
      const result = await pending;

      assert.deepEqual(pick(result), { outcome: 'uncertain' });
      assert.deepEqual(closed, [], 'closeTerminal not called before late open resolves');

      open.resolve({ terminalId: 'term-late-err' });
      await waitForCalls(() => closed.length > 0, `late closeTerminal call (${label})`);
      await flushTurns();
      clock.advance(110);
      await flushTurns();
      assert.deepEqual(closed, ['term-late-err'], 'closeTerminal was called once with the late terminalId');
      assert.deepEqual(unhandled, [], `no unhandled rejection on late closeTerminal ${label}`);
    });
  }
});

// ------------------------------------------------------------ 9. late openTerminal without terminalId

test('late openTerminal resolving without a non-empty terminalId never calls closeTerminal', posixSend, async (t) => {
  const cases = [
    ['{ terminalId: null }', { terminalId: null }],
    ['{}', {}],
    ['{ terminalId: "" }', { terminalId: '' }],
  ];

  for (const [label, lateValue] of cases) {
    await t.test(label, async (st) => {
      const w = world(st, { stdout: OK('unused'), code: 0 });
      const unhandled = trackUnhandled(st);
      const clock = fakeClock(0);
      const open = deferred();
      const closed = [];
      let settled = false;

      const pending = deliverMail({
        orcaBin: w.fake.bin,
        botId: KQ_ID,
        chatId: null,
        text: TEXT,
        path: w.botFolder,
        dir: w.dir,
        openTerminal: () => open.promise,
        closeTerminal: async (id) => { closed.push(id); },
        timeoutMs: 80,
        pollMs: 10,
        now: clock.now,
        sleep: clock.sleep,
      }).then((r) => {
        settled = true;
        return r;
      });

      await flushTurns();
      clock.advance(79);
      await flushTurns();
      assert.equal(settled, false, 'still pending at timeoutMs - 1');
      clock.advance(80);
      await flushTurns();
      assert.equal(settled, true, 'settled right at timeoutMs (80 ms)');
      const result = await pending;

      assert.deepEqual(pick(result), { outcome: 'uncertain' });
      open.resolve(lateValue);
      await flushTurns();
      clock.advance(110);
      await flushTurns();
      assert.deepEqual(closed, [], `closeTerminal must not be called when late open resolves ${label}`);
      assert.deepEqual(unhandled, [], 'no unhandled rejection');
    });
  }
});

// ------------------------------------------------------------ 10. contrast: timely openTerminal closes once

test('openTerminal resolving before timeoutMs still calls closeTerminal once, not twice', posixOnly, async (t) => {
  const w = world(t, { stdout: OK('msg-timely-once'), code: 0 });
  const closed = [];
  const clock = fakeClock(0, w.term.latestExit);

  const result = await deliverMail({
    orcaBin: w.fake.bin,
    botId: KQ_ID,
    chatId: null,
    text: TEXT,
    path: w.botFolder,
    dir: w.dir,
    openTerminal: w.term.openTerminal,
    closeTerminal: async (id) => {
      closed.push(id);
      await w.term.closeTerminal(id);
    },
    timeoutMs: 600,
    pollMs: 10,
    now: clock.now,
    sleep: clock.sleep,
  });

  assert.deepEqual(pick(result), { outcome: 'delivered', messageId: 'msg-timely-once' });
  assert.equal(w.term.opened.length, 1, 'one terminal was opened');
  assert.deepEqual(closed, [w.term.opened[0].terminalId], 'closeTerminal was called once');
  await flushTurns();
  clock.advance(50);
  await flushTurns();
  assert.deepEqual(closed, [w.term.opened[0].terminalId], 'closeTerminal is not called a second time');
});

// ------------------------------------------------------------ 11. command still running at deadline ends later

test('command still running at timeoutMs and ending later leaves nothing in dir', posixOnly, async (t) => {
  let proc = null;
  let exited = null;
  const killGroup = async () => {
    if (proc && proc.exitCode === null && proc.signalCode === null) {
      try { process.kill(-proc.pid, 'SIGKILL'); } catch { /* already gone */ }
      await exited;
    }
    proc?.stdio?.[3]?.destroy();
    proc?.stdio?.[4]?.destroy();
  };
  t.after(killGroup);

  const w = world(t);
  const gatedBin = path.join(w.s.dir, 'fake-orca-gated');
  // Static script: reads its success JSON from TEST_OK_JSON, signals on fd 3,
  // and blocks on fd 4 until the test releases it.
  fs.writeFileSync(
    gatedBin,
    '#!/bin/sh\nprintf \'started\\n\' >&3\n/bin/cat <&4 >/dev/null\nprintf \'%s\\n\' "$TEST_OK_JSON"\nexit 0\n',
  );
  fs.chmodSync(gatedBin, 0o755);

  const timeoutMs = 500;
  const clock = fakeClock(0);
  let ready;
  let settled = false;

  const pending = deliverMail({
    orcaBin: gatedBin,
    botId: KQ_ID,
    chatId: null,
    text: TEXT,
    path: w.botFolder,
    dir: w.dir,
    openTerminal: async ({ path: cwd, command }) => {
      proc = spawn('/bin/sh', sendLineArgs(command), {
        cwd,
        env: { PATH: '/usr/bin:/bin', HOME: cwd, TEST_OK_JSON: OK('msg-late-exit').trim() },
        detached: true,
        stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'],
      });
      exited = new Promise((resolve) => {
        proc.once('exit', resolve);
        proc.once('error', resolve);
      });
      ready = readLine(proc.stdio[3], 'started');
      return { terminalId: null }; // no closeTerminal kill; command stays alive past deadline
    },
    closeTerminal: async () => {},
    timeoutMs,
    pollMs: 10,
    now: clock.now,
    sleep: clock.sleep,
  }).then((r) => {
    settled = true;
    return r;
  });

  assert.equal(await ready, 'started', 'set-up: command was running before the deadline');
  let seq = 0;
  for (;;) {
    const poll = await Promise.race([
      clock.sleeperAfter(seq, (s) => s.ref !== false),
      pending.then((early) => {
        throw new Error(`deliverMail settled early: ${JSON.stringify(pick(early))}`);
      }),
    ]);
    seq = poll.seq;
    if (poll.due >= timeoutMs) break;
    clock.advance(poll.due);
    await oneTurn();
  }
  clock.advance(timeoutMs - 1);
  await flushTurns();
  assert.equal(settled, false, `still pending at timeoutMs - 1 (${timeoutMs - 1} ms)`);

  clock.advance(timeoutMs);
  await flushTurns();
  assert.equal(settled, true, `settled right at deadline (${timeoutMs} ms)`);
  const result = await pending;
  assert.deepEqual(pick(result), { outcome: 'uncertain' });
  assert.equal(proc.exitCode, null, 'set-up: shell is still running after deliverMail returned');

  proc.stdio[4].end();
  await exited;
  assert.deepEqual(listTree(w.dir), [], 'nothing left in dir after late command exits');
});

// ------------------------------------------------------------ 12. shell starts only after deadline

test('shell starting after timeoutMs never runs the send and leaves nothing in dir', posixOnly, async (t) => {
  const w = world(t, { stdout: OK('msg-late-start'), code: 0 });
  const clock = fakeClock(0);
  const open = deferred();
  let captured = null;
  let settled = false;

  const pending = deliverMail({
    orcaBin: w.fake.bin,
    botId: KQ_ID,
    chatId: null,
    text: TEXT,
    path: w.botFolder,
    dir: w.dir,
    openTerminal: (opts) => {
      captured = opts;
      return open.promise;
    },
    closeTerminal: async () => {},
    timeoutMs: 80,
    pollMs: 10,
    now: clock.now,
    sleep: clock.sleep,
  }).then((r) => {
    settled = true;
    return r;
  });

  await flushTurns();
  clock.advance(79);
  await flushTurns();
  assert.equal(settled, false, 'still pending at timeoutMs - 1');
  clock.advance(80);
  await flushTurns();
  assert.equal(settled, true, 'settled right at timeoutMs (80 ms)');
  const result = await pending;

  assert.deepEqual(pick(result), { outcome: 'uncertain' });
  assert.ok(captured && typeof captured.command === 'string', 'set-up: openTerminal captured command');
  assert.deepEqual(listTree(w.dir), [], 'dir is clean at deadline');

  const proc = spawn('/bin/sh', sendLineArgs(captured.command), {
    cwd: captured.path,
    env: { PATH: '/usr/bin:/bin', HOME: captured.path },
    stdio: 'ignore',
  });
  const exit = await new Promise((resolve, reject) => {
    proc.once('exit', (code, signal) => resolve({ code, signal }));
    proc.once('error', reject);
  });
  assert.ok(proc.pid > 0, 'late-started shell actually spawned');
  assert.equal(exit.signal, null, 'late-started shell exited without a signal');
  assert.equal(typeof exit.code, 'number', 'late-started shell reported an exit code');

  assert.equal(w.fake.ran(), false, 'late-started shell must not execute the send');
  assert.deepEqual(listTree(w.dir), [], 'late-started shell must leave nothing in dir');
});

// ------------------------------------------------------------ 13. exact timeoutMs bound via mock timers

test('openTerminal is bounded by timeoutMs itself, not longer (deterministic mock timers)', posixSend, async (t) => {
  const w = world(t, { stdout: OK('unused'), code: 0 });
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.timers.reset();
    syncBuiltinESMExports();
  });
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  const open = deferred();
  let settled = false;
  let result;

  const p = deliverMail({
    orcaBin: w.fake.bin,
    botId: KQ_ID,
    chatId: null,
    text: TEXT,
    path: w.botFolder,
    dir: w.dir,
    openTerminal: () => open.promise,
    closeTerminal: async () => {},
    timeoutMs: 1000,
    pollMs: 10,
  }).then((r) => {
    settled = true;
    result = r;
  });

  await flush();
  assert.equal(settled, false, 'still pending at t=0');

  t.mock.timers.tick(999);
  await flush();
  assert.equal(settled, false, 'still pending at timeoutMs - 1 (999 ms)');

  t.mock.timers.tick(1);
  await flush();
  assert.equal(settled, true, 'settled right at timeoutMs (1000 ms)');
  await p;
  assert.deepEqual(pick(result), { outcome: 'uncertain' });
  assert.deepEqual(listTree(w.dir), [], 'temp files cleaned up');
});
