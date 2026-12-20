// Tests for review round 1 of PR 68 (issue 65): runPass (findings 1-5) and the
// bin/reopen.js helpers runTool and killTools (finding 6).
//
// Review: work/review-pr-68/review.md. Interface: work/issue-65-reopen/
//   interface-r1.md (R1 the order of the last checks; R2 the chosen chat is
//   pinned; R3 putting the screen back; R4 a failure before the open puts the
//   attempt back; R5 a stale reservation, STALE_MS; runTool, killTools).
// Spec: specs/harness-plugins/spec.md "A stopped Claude Code home chat is
//   reopened when the Mac is idle" ("checked again right before the reopen
//   with nothing in between"; "if keyboard or mouse input came after the
//   reopen, it SHALL leave the screen as it is").
//
// The runPass seam is the fake world of reopen-world.js: a fake clock, and
// fakes for every Mac function, with a hook into each call. "The last
// screen()" is the screen() call made with the new attempt in the store and
// before the open. The bin/reopen.js helpers are loaded in a child process
// with a scratch HOME and no PATH, as in worker-reopen.test.js; they run only
// /bin/echo, /bin/sh and /bin/sleep, with a sleep time unique to this run, and
// every such process left is killed when the test ends.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { scratch, repoRoot } from '../../core/helpers/procs.js';
import { within } from './helpers.js';
import {
  world, lib, assertNothing, assertOpened, CLAUDE, CHROME, TERMINAL, MIN, HOUR, GAP, RESTORE, T0,
  reopenKey, linkOf, localOf,
} from './reopen-world.js';

const T = { timeout: 30_000 };

// Runs fn once, inside the first call of `name` made with the attempt for
// `local` written (its value no longer `before`) and before the open.
function insideLast(w, name, local, fn, { before = null } = {}) {
  let done = false;
  const previous = w.onCall;
  w.onCall = async (called, ww, info) => {
    if (previous) await previous(called, ww, info);
    if (done || called !== name || ww.openedYet) return;
    if (ww.state(reopenKey(local)) === before) return;
    done = true;
    await fn(ww);
  };
  return () => done;
}

// A stopped home chat for kb, and another chat's archived record in the same
// folder, so the records folder stays when kb's record goes.
function kbWorld(t) {
  const w = world(t);
  const kb = w.stopped('sess-kb', 'kb');
  w.record({ local: localOf('other'), cli: 'sess-other', isArchived: true });
  return { w, kb };
}

// ============================================================ R1: the order of the last checks

test('R1 the last three calls before the open are screen(), idleMs(), open()', T, async (t) => {
  const { w, kb } = kbWorld(t);
  assertOpened(w, await w.run(), kb);
  const i = w.calls.findIndex((c) => c[0] === 'open');
  assert.deepEqual(w.calls.slice(i - 2, i + 1).map((c) => c[0]), ['screen', 'idleMs', 'open'], JSON.stringify(w.calls));
});

test('R1 input made inside the last screen() is seen by the idle check after it: nothing opened, the attempt removed', T, async (t) => {
  const { w, kb } = kbWorld(t);
  const hit = insideLast(w, 'screen', kb.local, (ww) => { ww.lastInput = ww.clock; });
  const result = await w.run();
  assert.equal(hit(), true, 'set-up: the last screen() was reached with the attempt written');
  assertNothing(w, result);
  assert.equal(w.state(reopenKey(kb.local)), null);
});

// Each change is made inside the last screen() call; R1 says the store and
// records reads come after it.
for (const [label, change] of [
  ['the record is deleted', (w, kb) => fs.rmSync(kb.file)],
  ['the record is archived', (w, kb) => w.record({ local: kb.local, cli: kb.session, isArchived: true })],
  ['the record is marked interrupted by a quit', (w, kb) => w.record({ local: kb.local, cli: kb.session, interruptedByQuitAt: T0 })],
  ['the record becomes unreadable', (w, kb) => w.record({ local: kb.local, cli: kb.session, raw: '{ not json' })],
  ['kb/home moves to another chat', (w) => w.hold('sess-kb-2', 'kb')],
  ['the chat\'s process is alive again', (w, kb) => w.alive.add(kb.pid)],
  ['a new live process is recorded', (w, kb) => { w.proc(kb.session, 84001, kb.local); w.alive.add(84001); }],
  ['a live waiter is recorded', (w, kb) => { w.waiter(kb.session, 84002); w.alive.add(84002); }],
  ['a second record names the same session_id', (w, kb) => w.record({ local: localOf('twin'), cli: kb.session })],
  ['another record lists the session_id among its earlier ids', (w, kb) => w.record({ local: localOf('newer'), cli: 'sess-kb-new', previousCliSessionIds: [kb.session] })],
  ['records appear under a second account', (w) => w.record({ local: localOf('acct2'), cli: 'sess-acct2', account: 'acct-2' })],
]) {
  test(`R1/R2 ${label} inside the last screen(): nothing opened, the attempt removed, the pass ends`, T, async (t) => {
    const { w, kb } = kbWorld(t);
    const hit = insideLast(w, 'screen', kb.local, (ww) => change(ww, kb));
    const result = await w.run();
    assert.equal(hit(), true, 'set-up: the last screen() was reached with the attempt written');
    assertNothing(w, result);
    assert.equal(w.state(reopenKey(kb.local)), null, 'the attempt is removed (it was absent)');
  });
}

test('R1/R2 the record archived inside the last screen(), with an older attempt (2 h ago): the key goes back to exactly that value', T, async (t) => {
  const { w, kb } = kbWorld(t);
  const earlier = JSON.stringify({ at: T0 - 2 * HOUR });
  w.setState(reopenKey(kb.local), earlier);
  const hit = insideLast(w, 'screen', kb.local, (ww) => ww.record({ local: kb.local, cli: kb.session, isArchived: true }), { before: earlier });
  const result = await w.run();
  assert.equal(hit(), true);
  assertNothing(w, result);
  assert.equal(w.state(reopenKey(kb.local)), earlier);
});

// ============================================================ R2: the chosen chat is pinned

test('R2 the app replaces the chat\'s record by another local id during the 60 s (local null recorded): that chat is skipped, no attempt for either id; the next candidate is opened', T, async (t) => {
  const w = world(t);
  const kb = w.stopped('sess-kb', 'kb', { local: localOf('one'), recordedLocal: null });
  const qa = w.stopped('sess-qa', 'qa');
  w.setState(reopenKey(qa.local), JSON.stringify({ at: T0 - 2 * HOUR })); // kb is tried first
  w.onSleep = (ms, ww) => {
    if (ms !== GAP) return;
    fs.rmSync(kb.file);
    ww.record({ local: localOf('new'), cli: 'sess-kb' });
  };
  const result = await w.run();
  assertOpened(w, result, qa);
  assert.equal(w.state(reopenKey(localOf('one'))), null);
  assert.equal(w.state(reopenKey(localOf('new'))), null);
});

test('R2 the same, with no other candidate: nothing opened, no attempt left', T, async (t) => {
  const w = world(t);
  const kb = w.stopped('sess-kb', 'kb', { local: localOf('one'), recordedLocal: null });
  w.onSleep = (ms, ww) => {
    if (ms !== GAP) return;
    fs.rmSync(kb.file);
    ww.record({ local: localOf('new'), cli: 'sess-kb' });
  };
  assertNothing(w, await w.run());
  assert.equal(w.state(reopenKey(localOf('one'))), null);
  assert.equal(w.state(reopenKey(localOf('new'))), null);
});

test('R2 a record that has the session_id both as cliSessionId and in previousCliSessionIds counts as ids changed: skipped; qa/home is opened', T, async (t) => {
  const w = world(t);
  const kb = w.stopped('sess-kb', 'kb', { record: { previousCliSessionIds: ['sess-older', 'sess-kb'] } });
  const qa = w.stopped('sess-qa', 'qa');
  assertOpened(w, await w.run(), qa);
  assert.equal(w.state(reopenKey(kb.local)), null);
});

// ============================================================ R3: putting the screen back

test('R3 Claude was shown behind Chrome; the owner switches to Terminal during the screen read at 15 s: no activate', T, async (t) => {
  const w = world(t);
  w.screen = { running: true, hidden: false, front: CHROME };
  const kb = w.stopped('sess-kb', 'kb');
  w.onCall = (name, ww) => {
    if (name === 'screen' && ww.openedYet) {
      ww.lastInput = ww.clock;
      ww.screen.front = TERMINAL;
    }
  };
  assertOpened(w, await w.run(), kb);
  assert.deepEqual(w.named('hide'), []);
  assert.deepEqual(w.named('activate'), [], 'Terminal stays in front');
  assert.equal(w.screen.front, TERMINAL);
});

test('R3 Claude was hidden; input comes during the hide: Claude is hidden, but no app is switched', T, async (t) => {
  const w = world(t);
  w.hideBringsBack = false;
  const kb = w.stopped('sess-kb', 'kb');
  w.onCall = (name, ww) => {
    if (name === 'hide') ww.lastInput = ww.clock;
  };
  assertOpened(w, await w.run(), kb);
  assert.equal(w.named('hide').length, 1);
  assert.deepEqual(w.named('activate'), []);
});

test('R3 idle time unknown at 15 s: neither hide nor activate', T, async (t) => {
  const w = world(t);
  w.hideBringsBack = false;
  const kb = w.stopped('sess-kb', 'kb');
  w.idle = (ww) => (ww.openedYet ? null : ww.clock - ww.lastInput);
  assertOpened(w, await w.run(), kb);
  assert.deepEqual(w.named('hide'), []);
  assert.deepEqual(w.named('activate'), []);
});

test('R3 idle time unknown only at the check after the hide: Claude is hidden, no activate', T, async (t) => {
  const w = world(t);
  w.hideBringsBack = false;
  const kb = w.stopped('sess-kb', 'kb');
  let afterOpen = 0;
  w.idle = (ww) => {
    if (!ww.openedYet) return ww.clock - ww.lastInput;
    afterOpen += 1;
    return afterOpen === 1 ? ww.clock - ww.lastInput : null;
  };
  assertOpened(w, await w.run(), kb);
  assert.equal(afterOpen, 2, 'idleMs read twice after the open');
  assert.equal(w.named('hide').length, 1, 'hidden: no input at the first check');
  assert.deepEqual(w.named('activate'), [], 'no activate when the idle time is unknown');
});

test('R3 the order after the open: sleep(15 s), idleMs, hide, screen, idleMs, activate', T, async (t) => {
  const w = world(t);
  w.hideBringsBack = false;
  const kb = w.stopped('sess-kb', 'kb');
  assertOpened(w, await w.run(), kb);
  assert.deepEqual(w.callsAfterOpen(), [['sleep', RESTORE], ['idleMs'], ['hide'], ['screen'], ['idleMs'], ['activate', CHROME]]);
});

test('R3 no front app at the last check (front null): activate is never called with null', T, async (t) => {
  const w = world(t);
  w.hideBringsBack = false;
  w.screen = { running: true, hidden: true, front: null };
  const kb = w.stopped('sess-kb', 'kb');
  assertOpened(w, await w.run(), kb);
  assert.ok(w.named('activate').every((c) => c[1] !== null && c[1] !== undefined && c[1] !== CLAUDE), JSON.stringify(w.named('activate')));
});

// ============================================================ R4: a failure before the open

async function failsBeforeOpen(t, name, { earlier = null } = {}) {
  const { w, kb } = kbWorld(t);
  if (earlier !== null) w.setState(reopenKey(kb.local), earlier);
  const hit = insideLast(w, name, kb.local, () => {
    throw new Error(`${name} timed out (osascript)`);
  }, { before: earlier });
  const out = await w.settle();
  assert.equal(hit(), true, `set-up: the last ${name}() was reached with the attempt written`);
  if (!out.error) assert.equal(out.result?.opened, null, 'resolves with opened null, or rejects');
  assert.deepEqual(w.opens(), [], 'nothing opened');
  assert.deepEqual(w.named('hide'), []);
  assert.deepEqual(w.named('activate'), []);
  assert.equal(w.state(reopenKey(kb.local)), earlier, 'the attempt is put back');
}

test('R4 screen() throws after the attempt is written: nothing opened, the attempt removed', T, async (t) => {
  await failsBeforeOpen(t, 'screen');
});

test('R4 idleMs() throws after the attempt is written: nothing opened, the attempt removed', T, async (t) => {
  await failsBeforeOpen(t, 'idleMs');
});

test('R4 screen() throws after the attempt is written, with an older attempt: the key goes back to it', T, async (t) => {
  await failsBeforeOpen(t, 'screen', { earlier: JSON.stringify({ at: T0 - 2 * HOUR }) });
});

test('R4 the records folder cannot be read at the last check: nothing opened, the attempt removed', T, async (t) => {
  const { w, kb } = kbWorld(t);
  const dir = path.dirname(kb.file);
  const hit = insideLast(w, 'screen', kb.local, () => fs.chmodSync(dir, 0o000));
  let out;
  try {
    out = await w.settle();
  } finally {
    fs.chmodSync(dir, 0o755);
  }
  assert.equal(hit(), true);
  if (!out.error) assert.equal(out.result?.opened, null);
  assert.deepEqual(w.opens(), []);
  assert.equal(w.state(reopenKey(kb.local)), null);
});

test('R4 open() throws: the attempt stays', T, async (t) => {
  const { w, kb } = kbWorld(t);
  w.openThrows = new Error('open failed');
  await w.settle();
  assert.deepEqual(w.opens(), [linkOf(kb.local)], 'open was called once');
  assert.deepEqual(w.attempt(kb.local), { at: T0 + GAP }, 'the attempt is kept once open may have run');
});

// ============================================================ R5: a stale reservation

test('R5 reopen.js exports STALE_MS = 30 000', T, async () => {
  const L = await lib();
  assert.equal(L.STALE_MS, 30_000);
});

for (const [label, where, jump] of [
  ['61 minutes inside the last screen() (a suspended pass)', 'screen', 61 * MIN],
  ['31 s inside the last idleMs()', 'idleMs', 31_000],
  ['back by 1 s inside the last idleMs()', 'idleMs', -1000],
]) {
  test(`R5 the clock jumps ${label}: nothing opened, the attempt removed`, T, async (t) => {
    const { w, kb } = kbWorld(t);
    const hit = insideLast(w, where, kb.local, (ww) => { ww.clock += jump; });
    const result = await w.run();
    assert.equal(hit(), true);
    assertNothing(w, result);
    assert.equal(w.state(reopenKey(kb.local)), null);
  });
}

test('R5 the clock moves exactly 30 s inside the last idleMs(): still opened', T, async (t) => {
  const { w, kb } = kbWorld(t);
  const hit = insideLast(w, 'idleMs', kb.local, (ww) => { ww.clock += 30_000; });
  assertOpened(w, await w.run(), kb);
  assert.equal(hit(), true);
});

test('R5 after a pass abandoned for a clock jump, the chat is opened once by the next pass, not twice within the hour', T, async (t) => {
  const { w, kb } = kbWorld(t);
  insideLast(w, 'screen', kb.local, (ww) => { ww.clock += 61 * MIN; });
  assert.equal((await w.run()).opened, null, 'the first pass abandons the stale reservation');
  w.onCall = null;
  w.clock += 5 * MIN;
  assertOpened(w, await w.run(), kb);
  w.clock += 6 * MIN;
  assert.equal((await w.run()).opened, null, 'not again 6 minutes later');
  assert.deepEqual(w.opens(), [linkOf(kb.local)]);
});

// ============================================================ runTool and killTools (finding 6)

const REOPEN_BIN = path.join(repoRoot, 'plugins', 'orca', 'bin', 'reopen.js');
let seq = 0;
const tag = () => `41.${process.pid}${(seq += 1)}`; // a sleep time unique to this run

function pids(pattern) {
  try {
    return execFileSync('/usr/bin/pgrep', ['-f', pattern], { encoding: 'utf8' }).split('\n').filter(Boolean).map(Number);
  } catch {
    return []; // pgrep exits 1 when nothing matches
  }
}

// Runs `body` (module code with `m` = bin/reopen.js and `tools.pgrep`) in a
// child with a scratch HOME and no PATH; resolves what it prints after
// "RESULT ". Every process matching one of `tags` is killed when the test ends.
async function inChild(t, body, tags = []) {
  const s = scratch(t, 'issue65-r1-tools-');
  const home = path.join(s.dir, 'home');
  fs.mkdirSync(home);
  const file = path.join(s.dir, 'scenario.mjs');
  fs.writeFileSync(file, `
import { execFileSync } from 'node:child_process';
const m = await import(${JSON.stringify(pathToFileURL(REOPEN_BIN).href)});
const tools = {
  pgrep(pattern) {
    try { return execFileSync('/usr/bin/pgrep', ['-f', pattern], { encoding: 'utf8' }).split('\\n').filter(Boolean).length; } catch { return 0; }
  },
  async until(fn, ms = 3000) {
    const end = Date.now() + ms;
    while (!fn()) { if (Date.now() > end) return false; await new Promise((r) => setTimeout(r, 20)); }
    return true;
  },
  settle: (p) => p.then((v) => ({ ok: true, value: v }), (e) => ({ ok: false, error: String(e?.message ?? e) })),
};
const result = await (async () => { ${body} })();
process.stdout.write('RESULT ' + JSON.stringify(result) + '\\n');
process.exit(0);
`);
  const child = spawn(process.execPath, [file], {
    cwd: s.dir,
    env: { HOME: home, PATH: path.join(s.dir, 'no-bin') },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (d) => { stdout += d; });
  child.stderr.setEncoding('utf8').on('data', (d) => { stderr += d; });
  const exited = new Promise((resolve) => child.once('close', (code, signal) => resolve({ code, signal })));
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
    for (const x of tags) for (const pid of pids(`sleep ${x}`)) {
      try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
    }
  });
  const done = await within(exited, 20_000, 'the scenario child to exit');
  const line = stdout.split('\n').find((l) => l.startsWith('RESULT '));
  assert.ok(line, `the scenario printed its result (code ${done.code}, stderr ${JSON.stringify(stderr)})`);
  return JSON.parse(line.slice('RESULT '.length));
}

test('runTool runs the file with its arguments and no shell, and resolves its standard output', T, async (t) => {
  const out = await inChild(t, `
    if (typeof m.runTool !== 'function') return 'no runTool export';
    return tools.settle(m.runTool('/bin/echo', ['hello', '$HOME;', '\`x\`', 'a b']));
  `);
  assert.deepEqual(out, { ok: true, value: 'hello $HOME; `x` a b\n' });
});

test('runTool rejects on a non-zero exit and on a spawn error', T, async (t) => {
  const out = await inChild(t, `
    if (typeof m.runTool !== 'function') return 'no runTool export';
    return [
      (await tools.settle(m.runTool('/bin/sh', ['-c', 'exit 3']))).ok,
      (await tools.settle(m.runTool('/no/such/tool-r1', []))).ok,
    ];
  `);
  assert.deepEqual(out, [false, false]);
});

test('runTool at its time limit kills the process and rejects soon, also one that ignores SIGTERM', T, async (t) => {
  const plain = tag();
  const stubborn = tag();
  const out = await inChild(t, `
    if (typeof m.runTool !== 'function') return 'no runTool export';
    const t0 = Date.now();
    const a = await tools.settle(m.runTool('/bin/sleep', [${JSON.stringify(plain)}], { timeoutMs: 300 }));
    const ta = Date.now() - t0;
    const t1 = Date.now();
    const b = await tools.settle(m.runTool('/bin/sh', ['-c', 'trap "" TERM; exec /bin/sleep ${stubborn}'], { timeoutMs: 300 }));
    const tb = Date.now() - t1;
    await tools.until(() => tools.pgrep('sleep ${plain}') === 0 && tools.pgrep('sleep ${stubborn}') === 0, 1000);
    return { a: a.ok, ta, b: b.ok, tb, left: tools.pgrep('sleep ${plain}') + tools.pgrep('sleep ${stubborn}') };
  `, [plain, stubborn]);
  assert.notEqual(typeof out, 'string', out);
  assert.equal(out.a, false, 'the plain sleep: rejected');
  assert.equal(out.b, false, 'the one that ignores SIGTERM: rejected');
  assert.ok(out.ta < 3000, `rejected soon after the limit (${out.ta} ms)`);
  assert.ok(out.tb < 3000, `rejected soon after the limit, not after its 41 s (${out.tb} ms)`);
  assert.equal(out.left, 0, 'neither process is left running');
  assert.deepEqual([...pids(`sleep ${plain}`), ...pids(`sleep ${stubborn}`)], [], 'none left after the child ended');
});

test('killTools kills every process runTool started that still runs, returns how many, and their promises reject', T, async (t) => {
  const one = tag();
  const two = tag();
  const out = await inChild(t, `
    if (typeof m.runTool !== 'function' || typeof m.killTools !== 'function') return 'no runTool or killTools export';
    await m.runTool('/bin/echo', ['done']);
    const before = await m.killTools();
    const p1 = tools.settle(m.runTool('/bin/sleep', [${JSON.stringify(one)}], { timeoutMs: 60000 }));
    const p2 = tools.settle(m.runTool('/bin/sh', ['-c', 'trap "" TERM; exec /bin/sleep ${two}'], { timeoutMs: 60000 }));
    const started = await tools.until(() => tools.pgrep('sleep ${one}') === 1 && tools.pgrep('sleep ${two}') === 1);
    const killed = await m.killTools();
    const t0 = Date.now();
    const [r1, r2] = await Promise.race([
      Promise.all([p1, p2]),
      new Promise((r) => setTimeout(() => r([{ ok: 'pending' }, { ok: 'pending' }]), 3000)),
    ]);
    const settledMs = Date.now() - t0;
    await tools.until(() => tools.pgrep('sleep ${one}') === 0 && tools.pgrep('sleep ${two}') === 0, 1000);
    const left = tools.pgrep('sleep ${one}') + tools.pgrep('sleep ${two}');
    const after = await m.killTools();
    return { before, started, killed, r1: r1.ok, r2: r2.ok, settledMs, left, after };
  `, [one, two]);
  assert.notEqual(typeof out, 'string', out);
  assert.equal(out.before, 0, 'a finished runTool is not counted');
  assert.equal(out.started, true, 'set-up: both processes ran');
  assert.equal(out.killed, 2, 'killTools returns 2');
  assert.equal(out.r1, false, 'the first runTool rejects');
  assert.equal(out.r2, false, 'the one that ignores SIGTERM rejects too');
  assert.equal(out.left, 0, 'both processes are gone');
  assert.equal(out.after, 0, 'nothing left to kill');
  assert.deepEqual([...pids(`sleep ${one}`), ...pids(`sleep ${two}`)], []);
});
