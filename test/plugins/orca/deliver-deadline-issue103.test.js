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
import path from 'node:path';
import { spawn } from 'node:child_process';
import { deliverMail } from '../../../plugins/orca/lib/deliver.js';
import { wakeDue } from '../../../plugins/orca/lib/waker.js';
import { scratch, sleep, waitFor } from '../../core/helpers/procs.js';
import {
  KQ_ID, OPS_ID, OWN_S, T0,
  fakeOrcaBin, terminals, listTree, within,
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

// Holds Date.now(), from which deliverMail counts its deadline, until the test
// moves it: no deadline passes while a real child runs, however slow it is or
// however long this process stands still. Timers stay real, so a wait that has a
// time limit still ends by it. Put back when the test ends.
function holdDeadline(t) {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  return { move: (ms) => { now += ms; } };
}

function world(t, orcaOptions = {}) {
  // Before scratch: clean-ups run in this order, and a fake orca that still
  // starts writes in the folder that scratch removes.
  const term = terminals(t);
  const s = scratch(t, 'orca-deliver-103-');
  const botFolder = path.join(s.dir, 'home', '.orca', 'bots', 'kq');
  fs.mkdirSync(botFolder, { recursive: true });
  const dir = path.join(s.dir, 'mail');
  fs.mkdirSync(dir, { recursive: true });
  const fake = fakeOrcaBin(path.join(s.dir, 'fake-orca'), orcaOptions);
  return { s, botFolder, dir, fake, term };
}

// ------------------------------------------------------------ 1. stalled openTerminal

test('openTerminal never answers: resolves uncertain by timeoutMs, skips closeTerminal, cleans dir, and ignores a later rejection', posixSend, async (t) => {
  const w = world(t, { stdout: OK('unused'), code: 0 });
  const unhandled = trackUnhandled(t);
  const open = deferred();
  const openCalls = [];
  const closed = [];

  const result = await within(
    deliverMail({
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
    }),
    1500,
    'deliverMail with stalled openTerminal',
  );

  assert.deepEqual(pick(result), { outcome: 'uncertain' });
  assert.equal(openCalls.length, 1, 'openTerminal was called once');
  assert.deepEqual(closed, [], 'closeTerminal is not called when openTerminal never answered');
  assert.deepEqual(listTree(w.dir), [], 'temp files in dir are cleaned up');

  open.reject(new Error('late openTerminal failure'));
  await sleep(20);
  assert.deepEqual(unhandled, [], 'a late openTerminal rejection causes no unhandled rejection');
});

// ------------------------------------------------------------ 2. prompt openTerminal rejection

test('openTerminal rejecting promptly before timeoutMs still resolves failed and cleans dir', posixSend, async (t) => {
  const w = world(t, { stdout: OK('unused'), code: 0 });
  const openCalls = [];
  const closed = [];

  const result = await within(
    deliverMail({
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
    }),
    1500,
    'deliverMail with promptly rejecting openTerminal',
  );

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
  const clock = holdDeadline(t);

  const result = await within(
    deliverMail({
      orcaBin: w.fake.bin,
      botId: KQ_ID,
      chatId: null,
      text: TEXT,
      path: w.botFolder,
      dir: w.dir,
      openTerminal: w.term.openTerminal,
      closeTerminal: (id) => {
        closed.push(id);
        clock.move(timeoutMs - 50); // the deadline comes 50 ms after this call
        return close.promise;
      },
      timeoutMs,
      pollMs: 10,
    }),
    2500,
    'deliverMail with stalled closeTerminal after delivered',
  );

  assert.deepEqual(pick(result), { outcome: 'delivered', messageId: 'msg-close-delivered' });
  assert.equal(w.term.opened.length, 1, 'one terminal was opened');
  assert.deepEqual(closed, [w.term.opened[0].terminalId], 'closeTerminal was called with the opened terminal id');
  assert.deepEqual(listTree(w.dir), [], 'temp files in dir are cleaned up');

  close.reject(new Error('late closeTerminal failure'));
  await sleep(20);
  assert.deepEqual(unhandled, [], 'a late closeTerminal rejection causes no unhandled rejection');
});

// ------------------------------------------------------------ 4. stalled closeTerminal after refused

test('closeTerminal never answers after refused: drops wait by deadline, preserves refused, cleans dir, and ignores a later rejection', posixOnly, async (t) => {
  const w = world(t, { stdout: REFUSED('runtime_error'), stderr: 'error: no chat\n', code: 1 });
  const unhandled = trackUnhandled(t);
  const close = deferred();
  const closed = [];
  const timeoutMs = 600;
  const clock = holdDeadline(t);

  const result = await within(
    deliverMail({
      orcaBin: w.fake.bin,
      botId: KQ_ID,
      chatId: OWN_S,
      text: TEXT,
      path: w.botFolder,
      dir: w.dir,
      openTerminal: w.term.openTerminal,
      closeTerminal: (id) => {
        closed.push(id);
        clock.move(timeoutMs - 50); // the deadline comes 50 ms after this call
        return close.promise;
      },
      timeoutMs,
      pollMs: 10,
    }),
    2500,
    'deliverMail with stalled closeTerminal after refused',
  );

  assert.deepEqual(pick(result), { outcome: 'refused', errorCode: 'runtime_error' });
  assert.equal(w.term.opened.length, 1, 'one terminal was opened');
  assert.deepEqual(closed, [w.term.opened[0].terminalId], 'closeTerminal was called with the opened terminal id');
  assert.deepEqual(listTree(w.dir), [], 'temp files in dir are cleaned up');

  close.reject(new Error('late closeTerminal failure'));
  await sleep(20);
  assert.deepEqual(unhandled, [], 'a late closeTerminal rejection causes no unhandled rejection');
});

// ------------------------------------------------------------ 5. stalled closeTerminal after polling timeout

test('closeTerminal never answers after polling timeout: calls closeTerminal, drops wait without hanging, returns uncertain, and cleans dir', posixOnly, async (t) => {
  const w = world(t, { stdout: OK('msg-late'), code: 0, sleepSeconds: 30 });
  const unhandled = trackUnhandled(t);
  const close = deferred();
  const closed = [];

  const result = await within(
    deliverMail({
      orcaBin: w.fake.bin,
      botId: KQ_ID,
      chatId: null,
      text: TEXT,
      path: w.botFolder,
      dir: w.dir,
      openTerminal: w.term.openTerminal,
      closeTerminal: (id) => {
        closed.push(id);
        return close.promise;
      },
      timeoutMs: 80,
      pollMs: 10,
    }),
    1500,
    'deliverMail with stalled closeTerminal after polling timeout',
  );

  assert.deepEqual(pick(result), { outcome: 'uncertain' });
  assert.equal(w.term.opened.length, 1, 'one terminal was opened');
  assert.deepEqual(closed, [w.term.opened[0].terminalId], 'closeTerminal was called with the opened terminal id');
  assert.deepEqual(listTree(w.dir), [], 'temp files in dir are cleaned up');

  close.reject(new Error('late closeTerminal failure after timeout'));
  await sleep(20);
  assert.deepEqual(unhandled, [], 'a late closeTerminal rejection causes no unhandled rejection');
});

// ------------------------------------------------------------ 6. wakeDue integration

test('wakeDue with real deliverMail: stalled openTerminal for kq stays uncertain and unread while ops still delivers and is read', posixOnly, async (t) => {
  const s = scratch(t, 'orca-deliver-103-wake-');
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
  const term = terminals(s);
  const kqOpen = deferred();
  const logged = [];
  holdDeadline(t); // for ops's real child; kq's stalled open ends by its real timer

  const deliver = ({ botId, chatId, text, path: botDir }) =>
    deliverMail({
      orcaBin: fake.bin,
      botId,
      chatId,
      text,
      path: botDir,
      dir: mailDir,
      openTerminal: (opts) => (opts.path === kq.path ? kqOpen.promise : term.openTerminal(opts)),
      closeTerminal: term.closeTerminal,
      timeoutMs: 600,
      pollMs: 10,
    });

  const results = await within(
    wakeDue(ctx.store, {
      lease: ctx.lease,
      bots: new Map([['kq', kq], ['ops', ops]]),
      deliver,
      now: NOW,
      log: (...args) => logged.push(args),
    }),
    3000,
    'wakeDue with stalled openTerminal on kq',
  );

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
  await sleep(20);
  assert.deepEqual(unhandled, [], 'a late openTerminal rejection causes no unhandled rejection');
});

// ------------------------------------------------------------ 7. late openTerminal closes terminal

test('late openTerminal resolving with a terminalId after timeoutMs closes that terminal once without blocking', posixSend, async (t) => {
  const w = world(t, { stdout: OK('unused'), code: 0 });
  const unhandled = trackUnhandled(t);
  const open = deferred();
  const close = deferred();
  const closed = [];

  const result = await within(
    deliverMail({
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
    }),
    1500,
    'deliverMail with late-resolving openTerminal',
  );

  assert.deepEqual(pick(result), { outcome: 'uncertain' });
  assert.deepEqual(closed, [], 'closeTerminal is not called before openTerminal resolves');
  assert.deepEqual(listTree(w.dir), [], 'temp files in dir are cleaned up');

  open.resolve({ terminalId: 'term-late-1' });
  await waitFor(() => closed.length > 0, { timeoutMs: 1000, intervalMs: 10, what: 'late closeTerminal call' });
  await sleep(20);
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
      const open = deferred();
      const closed = [];

      const result = await within(
        deliverMail({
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
        }),
        1500,
        `deliverMail with late openTerminal (${label})`,
      );

      assert.deepEqual(pick(result), { outcome: 'uncertain' });
      assert.deepEqual(closed, [], 'closeTerminal not called before late open resolves');

      open.resolve({ terminalId: 'term-late-err' });
      await waitFor(() => closed.length > 0, { timeoutMs: 1000, intervalMs: 10, what: `late closeTerminal call (${label})` });
      await sleep(30);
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
      const open = deferred();
      const closed = [];

      const result = await within(
        deliverMail({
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
        }),
        1500,
        `deliverMail with late openTerminal returning ${label}`,
      );

      assert.deepEqual(pick(result), { outcome: 'uncertain' });
      open.resolve(lateValue);
      await sleep(30);
      assert.deepEqual(closed, [], `closeTerminal must not be called when late open resolves ${label}`);
      assert.deepEqual(unhandled, [], 'no unhandled rejection');
    });
  }
});

// ------------------------------------------------------------ 10. contrast: timely openTerminal closes once

test('openTerminal resolving before timeoutMs still calls closeTerminal once, not twice', posixOnly, async (t) => {
  const w = world(t, { stdout: OK('msg-timely-once'), code: 0 });
  const closed = [];
  holdDeadline(t);

  const result = await within(
    deliverMail({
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
    }),
    2500,
    'deliverMail with timely openTerminal',
  );

  assert.deepEqual(pick(result), { outcome: 'delivered', messageId: 'msg-timely-once' });
  assert.equal(w.term.opened.length, 1, 'one terminal was opened');
  assert.deepEqual(closed, [w.term.opened[0].terminalId], 'closeTerminal was called once');
  await sleep(50);
  assert.deepEqual(closed, [w.term.opened[0].terminalId], 'closeTerminal is not called a second time');
});

// ------------------------------------------------------------ 11. command still running at deadline ends later

test('command still running at timeoutMs and ending later leaves nothing in dir', posixOnly, async (t) => {
  const w = world(t);
  const startedFile = path.join(w.s.dir, 'started');
  const gateFile = path.join(w.s.dir, 'gate');
  const gatedBin = path.join(w.s.dir, 'fake-orca-gated');
  fs.writeFileSync(
    gatedBin,
    [
      '#!/bin/sh',
      `: > '${startedFile}'`,
      `while [ ! -f '${gateFile}' ]; do sleep 0.02; done`,
      `printf '%s\\n' '${OK('msg-late-exit').trim()}'`,
      'exit 0',
      '',
    ].join('\n'),
  );
  fs.chmodSync(gatedBin, 0o755);

  let proc = null;
  let exited = null;
  w.s.onCleanup(async () => {
    if (proc && proc.exitCode === null && proc.signalCode === null) {
      try { process.kill(-proc.pid, 'SIGKILL'); } catch { /* already gone */ }
      await exited;
    }
  });

  const timeoutMs = 500;
  const clock = holdDeadline(t);
  const result = await within(
    deliverMail({
      orcaBin: gatedBin,
      botId: KQ_ID,
      chatId: null,
      text: TEXT,
      path: w.botFolder,
      dir: w.dir,
      openTerminal: async ({ path: cwd, command }) => {
        proc = spawn('/bin/sh', ['-c', command], {
          cwd,
          env: { PATH: '/usr/bin:/bin', HOME: cwd },
          detached: true,
          stdio: 'ignore',
        });
        exited = new Promise((resolve) => proc.once('exit', resolve));
        proc.once('error', () => {});
        // The deadline passes once the command runs (or did not start in 2 s).
        waitFor(() => fs.existsSync(startedFile), { timeoutMs: 2000, intervalMs: 10, what: 'gated orca to start' })
          .catch(() => {})
          .then(() => clock.move(timeoutMs));
        return { terminalId: null }; // no closeTerminal kill; command stays alive past deadline
      },
      closeTerminal: async () => {},
      timeoutMs,
      pollMs: 10,
    }),
    2500,
    'deliverMail with command still running past deadline',
  );

  assert.deepEqual(pick(result), { outcome: 'uncertain' });
  assert.equal(fs.existsSync(startedFile), true, 'set-up: command was running before the deadline');
  assert.equal(proc.exitCode, null, 'set-up: shell is still running after deliverMail returned');

  fs.writeFileSync(gateFile, 'go\n');
  await within(exited, 3000, 'late shell process to exit');
  assert.deepEqual(listTree(w.dir), [], 'nothing left in dir after late command exits');
});

// ------------------------------------------------------------ 12. shell starts only after deadline

test('shell starting after timeoutMs never runs the send and leaves nothing in dir', posixOnly, async (t) => {
  const w = world(t, { stdout: OK('msg-late-start'), code: 0 });
  const open = deferred();
  let captured = null;

  const result = await within(
    deliverMail({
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
    }),
    1500,
    'deliverMail with openTerminal holding command past deadline',
  );

  assert.deepEqual(pick(result), { outcome: 'uncertain' });
  assert.ok(captured && typeof captured.command === 'string', 'set-up: openTerminal captured command');
  assert.deepEqual(listTree(w.dir), [], 'dir is clean at deadline');

  const proc = spawn('/bin/sh', ['-c', captured.command], {
    cwd: captured.path,
    env: { PATH: '/usr/bin:/bin', HOME: captured.path },
    stdio: 'ignore',
  });
  const exited = new Promise((resolve) => proc.once('exit', resolve));
  await within(exited, 3000, 'late-started shell to exit');

  assert.equal(w.fake.ran(), false, 'late-started shell must not execute the send');
  assert.deepEqual(listTree(w.dir), [], 'late-started shell must leave nothing in dir');
});

// ------------------------------------------------------------ 13. exact timeoutMs bound via mock timers

test('openTerminal is bounded by timeoutMs itself, not longer (deterministic mock timers)', posixSend, async (t) => {
  const w = world(t, { stdout: OK('unused'), code: 0 });
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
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
