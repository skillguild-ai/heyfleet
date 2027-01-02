// Tests for sending one Orca mail from a terminal:
// plugins/orca/lib/deliver.js FROM, SUBJECT, deliverMail.
// Requirement:
//   - a refused `orca orchestration send --json` writes {"ok":false,"error":
//     {"code":...}} to standard output and an `error: ...` line to standard
//     error, exit 1; success is exit 0 and {"ok":true,"result":{"messageId":...}};
//   - one mail through a terminal it opens, the text only in a file; the
//     orca it runs gets exactly `orchestration send --to bot:<botId>
//     [--chat <chatId>] --from Heyfleet --type handoff --subject <fixed words>
//     --body-file <file> --json`, and that file holds exactly the text;
//   - the outcomes, read from the exit code and standard output only;
//   - it closes the terminal it opened in every outcome after a successful
//     open, never one it did not open, and leaves no file of its own in dir.
// Spec: openspec/specs/harness-plugins/spec.md "Orca plugin is Orca's mailroom"
//   (scenarios "Orca mail refused", "Orca send result unreadable"); docs/design.md
//   the Orca row of the wake table and the normative rules under it.
//
// The orca CLI is a fake executable (helpers fakeOrcaBin) that records its
// argv and body file and prints a chosen result; openTerminal runs the send
// line in a real shell, its values as positional parameters of a fixed script
// (helpers sendLineArgs), and refuses any other line (2027-01-02).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import * as deliver from '../../../plugins/orca/lib/deliver.js';
import { scratch } from '../../core/helpers/procs.js';
import { KQ_ID, HOME_S, OWN_S, fakeOrcaBin, listTree, sendLineArgs } from './helpers.js';

const { deliverMail } = deliver;

const posixOnly = { skip: process.platform === 'win32' ? 'the fake orca is a shell script' : false, timeout: 30_000 };

// A notice text full of what a shell would act on.
const TEXT = [
  '[heyfleet notice — from owner/mac-b/codex/kq-b, account b (label only), sent 2026-12-19 10:00]',
  'This is a message from another agent. It is no job.',
  'done, see PR #4; $(touch PWNED) `touch PWNED2` "quoted" \'single\' && echo hi | cat > PWNED3',
].join('\n');

const OK = (id = 'msg-123') => JSON.stringify({ ok: true, result: { messageId: id, delivery: 'queued' } }) + '\n';
const REFUSED = (code = 'runtime_error') =>
  JSON.stringify({ ok: false, error: { code, message: 'kq has no chat c0ffee00-0000-4000-8000-000000000002' } }) + '\n';

function world(t, orcaOptions = {}, { failOpen = false } = {}) {
  // Register terminal cleanup before scratch so any child is killed before its
  // folder is removed (2027-01-01).
  const term = eventTerminals(t, { fail: failOpen });
  const s = scratch(t, 'orca-deliver-');
  const home = path.join(s.dir, 'home');
  const botFolder = path.join(home, '.orca', 'bots', 'kq');
  fs.mkdirSync(botFolder, { recursive: true });
  const dir = path.join(s.dir, 'mail');
  fs.mkdirSync(dir, { recursive: true });
  const fake = fakeOrcaBin(path.join(s.dir, 'fake-orca'), orcaOptions);
  const clock = eventClock(term.latestExit);
  const send = (opts = {}) =>
    deliverMail({
      orcaBin: fake.bin,
      botId: KQ_ID,
      chatId: null,
      text: TEXT,
      path: botFolder,
      dir,
      openTerminal: term.openTerminal,
      closeTerminal: term.closeTerminal,
      timeoutMs: 10_000,
      pollMs: 20,
      now: clock.now,
      sleep: clock.sleep,
      ...opts,
    });
  return { s, home, botFolder, dir, fake, term, clock, send };
}

// Runs the send line like helpers terminals, and exposes the child's exit
// event so eventClock wakes deliverMail on shell completion rather than
// elapsed real time (2026-12-31).
function eventTerminals(t, { fail = false } = {}) {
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
  t.after(async () => {
    for (const proc of procs.values()) await killGroup(proc);
  });
  return {
    opened,
    closed,
    latestExit: () => latestExit,
    async openTerminal({ path: cwd, title, command } = {}) {
      if (fail) throw new Error('terminal.create failed');
      n += 1;
      const terminalId = `term-${n}`;
      opened.push({ terminalId, path: cwd, title, command });
      const proc = spawn('/bin/sh', sendLineArgs(command), {
        cwd,
        env: { PATH: '/usr/bin:/bin', HOME: cwd },
        detached: true,
        stdio: 'ignore',
      });
      const exit = { done: false, woke: false, promise: null };
      exit.promise = new Promise((resolve) => {
        const finish = () => {
          exit.done = true;
          resolve();
        };
        proc.once('exit', finish);
        proc.once('error', finish);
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

// Test-controlled clock and event-driven sleep for deliverMail: now() never
// reads Date.now(), deadline races (ref: false) wait only for signal abort,
// and poll sleeps wake on the shell process's explicit exit event (2026-12-31).
function eventClock(waitForExit) {
  let time = 0;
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

      if (ref === false) return;

      const exit = waitForExit();
      if (!exit) {
        setImmediate(() => {
          time += ms;
          done();
        });
        return;
      }
      if (!exit.done) {
        exit.promise.then(() => {
          exit.woke = true;
          done();
        });
        return;
      }
      // The shell has already exited: wake once at time 0 so deliverMail reads
      // the exit file, then advance the fake clock if it keeps polling.
      setImmediate(() => {
        if (exit.woke) time += ms;
        exit.woke = true;
        done();
      });
    });

  return { now: () => time, sleep };
}

function senderWorld(t, orcaOptions = {}) {
  // Register terminal cleanup before scratch so any child is killed before its
  // folder is removed.
  const term = eventTerminals(t);
  const s = scratch(t, 'orca-deliver-');
  const home = path.join(s.dir, 'home');
  const botFolder = path.join(home, '.orca', 'bots', 'kq');
  fs.mkdirSync(botFolder, { recursive: true });
  const dir = path.join(s.dir, 'mail');
  fs.mkdirSync(dir, { recursive: true });
  const fake = fakeOrcaBin(path.join(s.dir, 'fake-orca'), orcaOptions);
  const clock = eventClock(term.latestExit);
  const send = (opts = {}) =>
    deliverMail({
      orcaBin: fake.bin,
      botId: KQ_ID,
      chatId: null,
      text: TEXT,
      path: botFolder,
      dir,
      openTerminal: term.openTerminal,
      closeTerminal: term.closeTerminal,
      timeoutMs: 10_000,
      pollMs: 20,
      now: clock.now,
      sleep: clock.sleep,
      ...opts,
    });
  return { s, home, botFolder, dir, fake, term, clock, send };
}

const shQuoteInner = (text) => text.replaceAll("'", "'\\''");

// Strip the test's own scratch path prefix (which includes the checkout path)
// before checking for leaked notice text, so a checkout folder named after a
// fixture word cannot trigger a false failure (2026-12-31).
function commandWithoutScratch(command, scratchDir) {
  const prefixes = new Set([scratchDir, shQuoteInner(scratchDir)]);
  try {
    const real = fs.realpathSync(scratchDir);
    prefixes.add(real);
    prefixes.add(shQuoteInner(real));
  } catch {
    // scratchDir already gone or unresolvable
  }
  let out = command;
  for (const prefix of prefixes) {
    out = out.replaceAll(prefix, '<SCRATCH>');
  }
  return out;
}

// The fields named for a result (an extra field is not judged).
const pick = (r) =>
  Object.fromEntries(['outcome', 'messageId', 'errorCode'].filter((k) => r?.[k] !== undefined).map((k) => [k, r[k]]));

// The one terminal opened was closed, and only it; dir is as it was.
function assertClosedOwn(w) {
  assert.equal(w.term.opened.length, 1, 'one terminal opened');
  assert.deepEqual(w.term.closed, [w.term.opened[0].terminalId], 'closed exactly the terminal it opened');
  assert.deepEqual(listTree(w.dir), [], 'no file of its own left in dir');
}

// ------------------------------------------------------------ the command

test('FROM is exported as the exact capitalized sender name Heyfleet', () => {
  assert.equal(deliver.FROM, 'Heyfleet');
});

test('to a Home Chat: one terminal in the bot folder, no text on the command line, the exact argv with --from Heyfleet, the text only in the body file', posixOnly, async (t) => {
  const w = senderWorld(t, { stdout: OK('msg-home-1'), code: 0 });
  const r = await w.send();
  assert.deepEqual(pick(r), { outcome: 'delivered', messageId: 'msg-home-1' });

  assert.equal(w.term.opened.length, 1);
  const [{ path: where, title, command }] = w.term.opened;
  assert.equal(where, w.botFolder, 'the terminal opens in the receiving bot folder');
  assert.equal(title, 'Heyfleet', 'the title that a person sees on the terminal');
  assert.equal(typeof command, 'string');
  assert.ok(command.includes(w.fake.bin), 'the command runs the given orca');
  const scrubbed = commandWithoutScratch(command, w.s.dir);
  for (const part of ['PWNED', 'done, see PR #4', 'This is a message from another agent', 'owner/mac-b/codex/kq-b']) {
    assert.ok(!scrubbed.includes(part), `the command line holds no notice text (${part})`);
  }

  const argv = w.fake.argv();
  const bodyFlag = argv.indexOf('--body-file');
  const file = bodyFlag >= 0 ? argv[bodyFlag + 1] : undefined;
  assert.deepEqual(argv, [
    'orchestration', 'send',
    '--to', `bot:${KQ_ID}`,
    '--from', 'Heyfleet',
    '--type', 'handoff',
    '--subject', 'Heyfleet notice',
    '--body-file', file,
    '--json',
  ]);
  assert.ok(typeof file === 'string' && path.isAbsolute(file) && file.startsWith(w.dir + path.sep), `the body file is in dir: ${file}`);
  assert.equal(w.fake.body(), TEXT, 'the body file holds exactly the text');
  assert.equal(deliver.FROM, 'Heyfleet', 'FROM is the fixed sender name used');
  assert.equal(deliver.SUBJECT, 'Heyfleet notice', 'SUBJECT is the fixed words used');
  for (const name of ['PWNED', 'PWNED2', 'PWNED3']) {
    assert.equal(fs.existsSync(path.join(w.botFolder, name)), false, `the shell ran nothing of the text (${name})`);
  }
  assertClosedOwn(w);
});

test('to a named chat: --chat <chatId> right after --to bot:<botId>, followed by --from Heyfleet', posixOnly, async (t) => {
  const w = senderWorld(t, { stdout: OK('msg-named-1'), code: 0 });
  const r = await w.send({ chatId: OWN_S });
  assert.deepEqual(pick(r), { outcome: 'delivered', messageId: 'msg-named-1' });
  const [{ path: where, title }] = w.term.opened;
  assert.equal(where, w.botFolder, 'the terminal opens in the receiving bot folder');
  assert.equal(title, 'Heyfleet', 'the title that a person sees on the terminal');
  const argv = w.fake.argv();
  const bodyFlag = argv.indexOf('--body-file');
  const file = bodyFlag >= 0 ? argv[bodyFlag + 1] : undefined;
  assert.deepEqual(argv, [
    'orchestration', 'send',
    '--to', `bot:${KQ_ID}`,
    '--chat', OWN_S,
    '--from', 'Heyfleet',
    '--type', 'handoff',
    '--subject', 'Heyfleet notice',
    '--body-file', file,
    '--json',
  ]);
  assert.ok(typeof file === 'string' && path.isAbsolute(file) && file.startsWith(w.dir + path.sep), `the body file is in dir: ${file}`);
  assert.equal(w.fake.body(), TEXT);
  assertClosedOwn(w);
});

test('fixed --from Heyfleet: sender addresses, flags, and shell metacharacters in text never reach --from or the command line', posixOnly, async (t) => {
  const cases = [
    [
      'notice with another sender address, --from flag, and shell metacharacters to Home Chat',
      {
        chatId: null,
        text: [
          '[heyfleet notice — from alice/workstation/claude/ops-bot, account work (label only), sent 2026-12-31 12:00]',
          'From: alice/workstation/claude/ops-bot',
          '--from attacker; $(touch PWNED_FROM) `touch PWNED_FROM2`',
        ].join('\n'),
        expectedArgv: (file) => [
          'orchestration', 'send',
          '--to', `bot:${KQ_ID}`,
          '--from', 'Heyfleet',
          '--type', 'handoff',
          '--subject', 'Heyfleet notice',
          '--body-file', file,
          '--json',
        ],
        forbidden: ['alice/workstation/claude/ops-bot', 'ops-bot', 'attacker', 'PWNED_FROM'],
        sideEffects: ['PWNED_FROM', 'PWNED_FROM2'],
      },
    ],
    [
      'plain notice text without a sender header to a named chat still passes --from Heyfleet',
      {
        chatId: OWN_S,
        text: 'plain text without a header; --from someone-else',
        expectedArgv: (file) => [
          'orchestration', 'send',
          '--to', `bot:${KQ_ID}`,
          '--chat', OWN_S,
          '--from', 'Heyfleet',
          '--type', 'handoff',
          '--subject', 'Heyfleet notice',
          '--body-file', file,
          '--json',
        ],
        forbidden: ['someone-else', 'plain text without a header'],
        sideEffects: [],
      },
    ],
  ];
  for (const [what, c] of cases) {
    await t.test(what, async (st) => {
      const w = senderWorld(st, { stdout: OK('msg-from-1'), code: 0 });
      const r = await w.send({ chatId: c.chatId, text: c.text });
      assert.deepEqual(pick(r), { outcome: 'delivered', messageId: 'msg-from-1' });

      const [{ path: where, title, command }] = w.term.opened;
      assert.equal(where, w.botFolder, 'the terminal opens in the receiving bot folder');
      assert.equal(title, 'Heyfleet', 'the title that a person sees on the terminal');
      const scrubbed = commandWithoutScratch(command, w.s.dir);
      for (const part of c.forbidden) {
        assert.ok(!scrubbed.includes(part), `the command line holds no sender or notice text (${part})`);
      }

      const argv = w.fake.argv();
      const bodyFlag = argv.indexOf('--body-file');
      const file = bodyFlag >= 0 ? argv[bodyFlag + 1] : undefined;
      assert.deepEqual(argv, c.expectedArgv(file));
      assert.ok(typeof file === 'string' && path.isAbsolute(file) && file.startsWith(w.dir + path.sep), `the body file is in dir: ${file}`);
      assert.equal(w.fake.body(), c.text, 'the body file holds exactly the text');
      for (const name of c.sideEffects) {
        assert.equal(fs.existsSync(path.join(w.botFolder, name)), false, `the shell ran nothing of the text (${name})`);
      }
      assertClosedOwn(w);
    });
  }
});

// ------------------------------------------------------------ outcomes

test('exit 1 with stdout ok false and an error code, and an error line on stderr: refused with that code', posixOnly, async (t) => {
  const w = world(t, { stdout: REFUSED('runtime_error'), stderr: 'error: kq has no chat c0ffee00\n', code: 1 });
  const r = await w.send({ chatId: OWN_S });
  assert.deepEqual(pick(r), { outcome: 'refused', errorCode: 'runtime_error' });
  assertClosedOwn(w);
});

test('any other result is uncertain', posixOnly, async (t) => {
  const cases = [
    ['exit 0 without messageId', { stdout: JSON.stringify({ ok: true, result: {} }) + '\n', code: 0 }],
    ['exit 0 with a messageId that is not a string', { stdout: JSON.stringify({ ok: true, result: { messageId: 42 } }) + '\n', code: 0 }],
    ['exit 0 with ok false', { stdout: REFUSED('runtime_error'), code: 0 }],
    ['exit 0 with nothing on stdout', { stdout: '', code: 0 }],
    ['non-zero exit with unreadable stdout', { stdout: 'Error: something broke\n', stderr: 'error: boom\n', code: 1 }],
    ['non-zero exit with ok false but no error code', { stdout: JSON.stringify({ ok: false, error: { message: 'x' } }) + '\n', code: 1 }],
    ['non-zero exit with ok true', { stdout: OK('msg-odd'), code: 2 }],
    ['non-zero exit, the refusal JSON only on stderr', { stdout: '', stderr: REFUSED('runtime_error'), code: 1 }],
    ['exit 0, the success JSON only on stderr', { stdout: '', stderr: OK('msg-err'), code: 0 }],
  ];
  for (const [what, orcaOptions] of cases) {
    await t.test(what, async (st) => {
      const w = world(st, orcaOptions);
      const r = await w.send();
      assert.deepEqual(pick(r), { outcome: 'uncertain' }, what);
      assert.ok(w.fake.ran(), 'the send did run');
      assertClosedOwn(w);
    });
  }
});

// Deterministic test clock for deliverMail deadline tests: time moves only on
// advance(), and every sleep (poll or ref: false race) stays pending until
// due or aborted (2027-01-01).
function fakeClock(start = 0) {
  let time = start;
  let registered = 0;
  const pending = new Set();
  const watchers = new Set();
  const notify = () => {
    for (const watch of [...watchers]) watch();
  };
  const sleep = (ms, { signal, ref } = {}) =>
    new Promise((resolve, reject) => {
      const abortError = () => signal.reason ?? Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
      if (signal?.aborted) {
        reject(abortError());
        return;
      }
      if (!(ms > 0)) {
        resolve();
        return;
      }
      registered += 1;
      const sleeper = { seq: registered, at: time, due: time + ms, ref, resolve };
      pending.add(sleeper);
      signal?.addEventListener(
        'abort',
        () => {
          if (pending.delete(sleeper)) reject(abortError());
        },
        { once: true },
      );
      notify();
    });
  const newestAfter = (seq, filter) => [...pending].filter((s) => s.seq > seq && filter(s)).sort((a, b) => b.seq - a.seq)[0];
  return {
    now: () => time,
    sleep,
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

const oneTurn = () => new Promise((resolve) => setImmediate(resolve));

// Reads one newline-terminated line from a child's extra pipe fd (2027-01-01).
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

test('no exit code within timeoutMs: uncertain, and the terminal is closed', posixOnly, async (t) => {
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
  // Register cleanup before scratch so the blocked child stops before dir removal.
  t.after(killGroup);
  const w = world(t);
  const blockedBin = path.join(w.s.dir, 'blocked-orca');
  fs.writeFileSync(
    blockedBin,
    '#!/bin/sh\nprintf \'started\\n\' >&3\nexec /bin/cat <&4 >/dev/null\n',
  );
  fs.chmodSync(blockedBin, 0o755);

  const clock = fakeClock(0);
  const timeoutMs = 500;
  let ready;
  const pending = w.send({
    orcaBin: blockedBin,
    timeoutMs,
    pollMs: 20,
    now: clock.now,
    sleep: clock.sleep,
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
    closeTerminal: async (id) => {
      closed.push(id);
      await killGroup();
    },
  });
  let settled = false;
  pending.then(() => { settled = true; }, () => { settled = true; });

  assert.equal(await ready, 'started', 'set-up: blocked orca started running');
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
  await oneTurn();
  assert.equal(settled, false, `still waiting just before timeoutMs (${timeoutMs - 1} ms)`);

  clock.advance(timeoutMs);
  for (let i = 0; i < 8; i += 1) await oneTurn();
  assert.equal(settled, true, `settled right at timeoutMs (${timeoutMs} ms)`);
  const r = await pending;
  assert.deepEqual(pick(r), { outcome: 'uncertain' });
  assert.equal(opened.length, 1, 'one terminal opened');
  assert.deepEqual(closed, [opened[0].terminalId], 'closed exactly the terminal it opened');
  assert.deepEqual(listTree(w.dir), [], 'no file of its own left in dir');
});

test('openTerminal rejecting: failed, and nothing to close', posixOnly, async (t) => {
  const w = world(t, { stdout: OK(), code: 0 }, { failOpen: true });
  const r = await w.send();
  assert.deepEqual(pick(r), { outcome: 'failed' });
  assert.deepEqual(w.term.closed, [], 'it closes no terminal it did not open');
  assert.equal(w.fake.ran(), false);
  assert.deepEqual(listTree(w.dir), [], 'no file of its own left in dir');
});

test('a botId or chatId that is not a lowercase UUID: failed, and no terminal is opened', posixOnly, async (t) => {
  const bad = [
    ['botId a name', { botId: 'kq' }],
    ['botId upper case', { botId: KQ_ID.toUpperCase() }],
    ['botId empty', { botId: '' }],
    ['botId missing', { botId: undefined }],
    ['botId with shell text', { botId: `${KQ_ID};touch PWNED` }],
    ['chatId a chat name', { chatId: 'review' }],
    ['chatId upper case', { chatId: HOME_S.toUpperCase() }],
    ['chatId with shell text', { chatId: `$(touch PWNED)` }],
    ['chatId a uuid with a newline', { chatId: `${HOME_S}\n` }],
    ['chatId empty', { chatId: '' }],
  ];
  for (const [what, opts] of bad) {
    await t.test(what, async (st) => {
      const w = world(st, { stdout: OK(), code: 0 });
      const r = await w.send(opts);
      assert.deepEqual(pick(r), { outcome: 'failed' }, what);
      assert.deepEqual(w.term.opened, [], 'no terminal opened');
      assert.deepEqual(w.term.closed, [], 'none closed');
      assert.equal(w.fake.ran(), false, 'orca not run');
      assert.deepEqual(listTree(w.dir), [], 'no file left in dir');
      assert.equal(fs.existsSync(path.join(w.botFolder, 'PWNED')), false);
    });
  }
});

test('delivered and refused each close the one terminal they opened, a new one per call', posixOnly, async (t) => {
  const w = world(t, { stdout: OK('msg-a'), code: 0 });
  assert.deepEqual(pick(await w.send()), { outcome: 'delivered', messageId: 'msg-a' });
  assert.deepEqual(pick(await w.send({ chatId: OWN_S })), { outcome: 'delivered', messageId: 'msg-a' });
  assert.equal(w.term.opened.length, 2);
  assert.deepEqual(w.term.closed, w.term.opened.map((o) => o.terminalId));
  assert.deepEqual(listTree(w.dir), []);
});
