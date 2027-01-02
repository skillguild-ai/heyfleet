// More tests for a pass of the reopener: runPass, and the
// bin/reopen.js helpers runTool and killTools.
//
// Covered: the order of the last checks; the chosen chat is
//   pinned; putting the screen back; a failure before the open puts the
//   attempt back; a stale reservation, STALE_MS; runTool, killTools.
// Spec: openspec/specs/harness-plugins/spec.md "A stopped Claude Code home chat is
//   reopened when the Mac is idle" ("checked again right before the reopen
//   with nothing in between"; "if keyboard or mouse input came after the
//   reopen, it SHALL leave the screen as it is").
//
// The runPass seam is the fake world of reopen-world.js: a fake clock, and
// fakes for every Mac function, with a hook into each call. "The last
// screen()" is the screen() call made with the new attempt in the store and
// before the open. The bin/reopen.js helpers are loaded in a child process
// with a scratch HOME and no PATH; they run only static Node stand-ins (and
// /bin/echo or /bin/sh where tested) with a unique tag per run, and every
// process left is killed when the test ends. No real-time waits or wall-clock
// assertions decide a verdict (2027-01-01).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { scratch, repoRoot, requireProcessList, pgrepPids } from '../../core/helpers/procs.js';
import { follow, turn } from '../../core/helpers/held-google.js';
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

// A stopped home chat for kq, and another chat's archived record in the same
// folder, so the records folder stays when kq's record goes.
function kqWorld(t) {
  const w = world(t);
  const kq = w.stopped('sess-kq', 'kq');
  w.record({ local: localOf('other'), cli: 'sess-other', isArchived: true });
  return { w, kq };
}

// ============================================================ the order of the last checks

test('the last three calls before the open are screen(), idleMs(), open()', T, async (t) => {
  const { w, kq } = kqWorld(t);
  assertOpened(w, await w.run(), kq);
  const i = w.calls.findIndex((c) => c[0] === 'open');
  assert.deepEqual(w.calls.slice(i - 2, i + 1).map((c) => c[0]), ['screen', 'idleMs', 'open'], JSON.stringify(w.calls));
});

test('input made inside the last screen() is seen by the idle check after it: nothing opened, the attempt removed', T, async (t) => {
  const { w, kq } = kqWorld(t);
  const hit = insideLast(w, 'screen', kq.local, (ww) => { ww.lastInput = ww.clock; });
  const result = await w.run();
  assert.equal(hit(), true, 'set-up: the last screen() was reached with the attempt written');
  assertNothing(w, result);
  assert.equal(w.state(reopenKey(kq.local)), null);
});

// Each change is made inside the last screen() call; the store and
// records reads come after it.
for (const [label, change] of [
  ['the record is deleted', (w, kq) => fs.rmSync(kq.file)],
  ['the record is archived', (w, kq) => w.record({ local: kq.local, cli: kq.session, isArchived: true })],
  ['the record is marked interrupted by a quit', (w, kq) => w.record({ local: kq.local, cli: kq.session, interruptedByQuitAt: T0 })],
  ['the record becomes unreadable', (w, kq) => w.record({ local: kq.local, cli: kq.session, raw: '{ not json' })],
  ['kq/home moves to another chat', (w) => w.hold('sess-kq-2', 'kq')],
  ['the chat\'s process is alive again', (w, kq) => w.alive.add(kq.pid)],
  ['a new live process is recorded', (w, kq) => { w.proc(kq.session, 84001, kq.local); w.alive.add(84001); }],
  ['a live waiter is recorded', (w, kq) => { w.waiter(kq.session, 84002); w.alive.add(84002); }],
  ['a second record names the same session_id', (w, kq) => w.record({ local: localOf('twin'), cli: kq.session })],
  ['another record lists the session_id among its earlier ids', (w, kq) => w.record({ local: localOf('newer'), cli: 'sess-kq-new', previousCliSessionIds: [kq.session] })],
  ['records appear under a second account', (w) => w.record({ local: localOf('acct2'), cli: 'sess-acct2', account: 'acct-2' })],
]) {
  test(`${label} inside the last screen(): nothing opened, the attempt removed, the pass ends`, T, async (t) => {
    const { w, kq } = kqWorld(t);
    const hit = insideLast(w, 'screen', kq.local, (ww) => change(ww, kq));
    const result = await w.run();
    assert.equal(hit(), true, 'set-up: the last screen() was reached with the attempt written');
    assertNothing(w, result);
    assert.equal(w.state(reopenKey(kq.local)), null, 'the attempt is removed (it was absent)');
  });
}

test('the record archived inside the last screen(), with an older attempt (2 h ago): the key goes back to exactly that value', T, async (t) => {
  const { w, kq } = kqWorld(t);
  const earlier = JSON.stringify({ at: T0 - 2 * HOUR });
  w.setState(reopenKey(kq.local), earlier);
  const hit = insideLast(w, 'screen', kq.local, (ww) => ww.record({ local: kq.local, cli: kq.session, isArchived: true }), { before: earlier });
  const result = await w.run();
  assert.equal(hit(), true);
  assertNothing(w, result);
  assert.equal(w.state(reopenKey(kq.local)), earlier);
});

// ============================================================ the chosen chat is pinned

test('the app replaces the chat\'s record by another local id during the 60 s (local null recorded): that chat is skipped, no attempt for either id; the next candidate is opened', T, async (t) => {
  const w = world(t);
  const kq = w.stopped('sess-kq', 'kq', { local: localOf('one'), recordedLocal: null });
  const qa = w.stopped('sess-qa', 'qa');
  w.setState(reopenKey(qa.local), JSON.stringify({ at: T0 - 2 * HOUR })); // kq is tried first
  w.onSleep = (ms, ww) => {
    if (ms !== GAP) return;
    fs.rmSync(kq.file);
    ww.record({ local: localOf('new'), cli: 'sess-kq' });
  };
  const result = await w.run();
  assertOpened(w, result, qa);
  assert.equal(w.state(reopenKey(localOf('one'))), null);
  assert.equal(w.state(reopenKey(localOf('new'))), null);
});

test('the same, with no other candidate: nothing opened, no attempt left', T, async (t) => {
  const w = world(t);
  const kq = w.stopped('sess-kq', 'kq', { local: localOf('one'), recordedLocal: null });
  w.onSleep = (ms, ww) => {
    if (ms !== GAP) return;
    fs.rmSync(kq.file);
    ww.record({ local: localOf('new'), cli: 'sess-kq' });
  };
  assertNothing(w, await w.run());
  assert.equal(w.state(reopenKey(localOf('one'))), null);
  assert.equal(w.state(reopenKey(localOf('new'))), null);
});

test('a record that has the session_id both as cliSessionId and in previousCliSessionIds counts as ids changed: skipped; qa/home is opened', T, async (t) => {
  const w = world(t);
  const kq = w.stopped('sess-kq', 'kq', { record: { previousCliSessionIds: ['sess-older', 'sess-kq'] } });
  const qa = w.stopped('sess-qa', 'qa');
  assertOpened(w, await w.run(), qa);
  assert.equal(w.state(reopenKey(kq.local)), null);
});

// ============================================================ putting the screen back

test('Claude was shown behind Chrome; the owner switches to Terminal during the screen read at 15 s: no activate', T, async (t) => {
  const w = world(t);
  w.screen = { running: true, hidden: false, front: CHROME };
  const kq = w.stopped('sess-kq', 'kq');
  w.onCall = (name, ww) => {
    if (name === 'screen' && ww.openedYet) {
      ww.lastInput = ww.clock;
      ww.screen.front = TERMINAL;
    }
  };
  assertOpened(w, await w.run(), kq);
  assert.deepEqual(w.named('hide'), []);
  assert.deepEqual(w.named('activate'), [], 'Terminal stays in front');
  assert.equal(w.screen.front, TERMINAL);
});

test('Claude was hidden; input comes during the hide: Claude is hidden, but no app is switched', T, async (t) => {
  const w = world(t);
  w.hideBringsBack = false;
  const kq = w.stopped('sess-kq', 'kq');
  w.onCall = (name, ww) => {
    if (name === 'hide') ww.lastInput = ww.clock;
  };
  assertOpened(w, await w.run(), kq);
  assert.equal(w.named('hide').length, 1);
  assert.deepEqual(w.named('activate'), []);
});

test('idle time unknown at 15 s: neither hide nor activate', T, async (t) => {
  const w = world(t);
  w.hideBringsBack = false;
  const kq = w.stopped('sess-kq', 'kq');
  w.idle = (ww) => (ww.openedYet ? null : ww.clock - ww.lastInput);
  assertOpened(w, await w.run(), kq);
  assert.deepEqual(w.named('hide'), []);
  assert.deepEqual(w.named('activate'), []);
});

test('idle time unknown only at the check after the hide: Claude is hidden, no activate', T, async (t) => {
  const w = world(t);
  w.hideBringsBack = false;
  const kq = w.stopped('sess-kq', 'kq');
  let afterOpen = 0;
  w.idle = (ww) => {
    if (!ww.openedYet) return ww.clock - ww.lastInput;
    afterOpen += 1;
    return afterOpen === 1 ? ww.clock - ww.lastInput : null;
  };
  assertOpened(w, await w.run(), kq);
  assert.equal(afterOpen, 2, 'idleMs read twice after the open');
  assert.equal(w.named('hide').length, 1, 'hidden: no input at the first check');
  assert.deepEqual(w.named('activate'), [], 'no activate when the idle time is unknown');
});

test('the order after the open: sleep(15 s), idleMs, hide, screen, idleMs, activate', T, async (t) => {
  const w = world(t);
  w.hideBringsBack = false;
  const kq = w.stopped('sess-kq', 'kq');
  assertOpened(w, await w.run(), kq);
  assert.deepEqual(w.callsAfterOpen(), [['sleep', RESTORE], ['idleMs'], ['hide'], ['screen'], ['idleMs'], ['activate', CHROME]]);
});

test('no front app at the last check (front null): activate is never called with null', T, async (t) => {
  const w = world(t);
  w.hideBringsBack = false;
  w.screen = { running: true, hidden: true, front: null };
  const kq = w.stopped('sess-kq', 'kq');
  assertOpened(w, await w.run(), kq);
  assert.ok(w.named('activate').every((c) => c[1] !== null && c[1] !== undefined && c[1] !== CLAUDE), JSON.stringify(w.named('activate')));
});

// ============================================================ a failure before the open

async function failsBeforeOpen(t, name, { earlier = null } = {}) {
  const { w, kq } = kqWorld(t);
  if (earlier !== null) w.setState(reopenKey(kq.local), earlier);
  const hit = insideLast(w, name, kq.local, () => {
    throw new Error(`${name} timed out (osascript)`);
  }, { before: earlier });
  const out = await w.settle();
  assert.equal(hit(), true, `set-up: the last ${name}() was reached with the attempt written`);
  if (!out.error) assert.equal(out.result?.opened, null, 'resolves with opened null, or rejects');
  assert.deepEqual(w.opens(), [], 'nothing opened');
  assert.deepEqual(w.named('hide'), []);
  assert.deepEqual(w.named('activate'), []);
  assert.equal(w.state(reopenKey(kq.local)), earlier, 'the attempt is put back');
}

test('screen() throws after the attempt is written: nothing opened, the attempt removed', T, async (t) => {
  await failsBeforeOpen(t, 'screen');
});

test('idleMs() throws after the attempt is written: nothing opened, the attempt removed', T, async (t) => {
  await failsBeforeOpen(t, 'idleMs');
});

test('screen() throws after the attempt is written, with an older attempt: the key goes back to it', T, async (t) => {
  await failsBeforeOpen(t, 'screen', { earlier: JSON.stringify({ at: T0 - 2 * HOUR }) });
});

// Windows ignores mode 000 on a folder, so the records stay readable there
// (2027-01-01).
const MODES_BIND = { ...T, skip: process.platform === 'win32' ? 'needs a user that file modes bind (not root, not Windows)' : false };

test('the records folder cannot be read at the last check: nothing opened, the attempt removed', MODES_BIND, async (t) => {
  const { w, kq } = kqWorld(t);
  const dir = path.dirname(kq.file);
  const hit = insideLast(w, 'screen', kq.local, () => fs.chmodSync(dir, 0o000));
  let out;
  try {
    out = await w.settle();
  } finally {
    fs.chmodSync(dir, 0o755);
  }
  assert.equal(hit(), true);
  if (!out.error) assert.equal(out.result?.opened, null);
  assert.deepEqual(w.opens(), []);
  assert.equal(w.state(reopenKey(kq.local)), null);
});

test('open() throws: the attempt stays', T, async (t) => {
  const { w, kq } = kqWorld(t);
  w.openThrows = new Error('open failed');
  await w.settle();
  assert.deepEqual(w.opens(), [linkOf(kq.local)], 'open was called once');
  assert.deepEqual(w.attempt(kq.local), { at: T0 + GAP }, 'the attempt is kept once open may have run');
});

// ============================================================ a stale reservation

test('reopen.js exports STALE_MS = 30 000', T, async () => {
  const L = await lib();
  assert.equal(L.STALE_MS, 30_000);
});

for (const [label, where, jump] of [
  ['61 minutes inside the last screen() (a suspended pass)', 'screen', 61 * MIN],
  ['31 s inside the last idleMs()', 'idleMs', 31_000],
  ['back by 1 s inside the last idleMs()', 'idleMs', -1000],
]) {
  test(`the clock jumps ${label}: nothing opened, the attempt removed`, T, async (t) => {
    const { w, kq } = kqWorld(t);
    const hit = insideLast(w, where, kq.local, (ww) => { ww.clock += jump; });
    const result = await w.run();
    assert.equal(hit(), true);
    assertNothing(w, result);
    assert.equal(w.state(reopenKey(kq.local)), null);
  });
}

test('the clock moves exactly 30 s inside the last idleMs(): still opened', T, async (t) => {
  const { w, kq } = kqWorld(t);
  const hit = insideLast(w, 'idleMs', kq.local, (ww) => { ww.clock += 30_000; });
  assertOpened(w, await w.run(), kq);
  assert.equal(hit(), true);
});

test('after a pass abandoned for a clock jump, the chat is opened once by the next pass, not twice within the hour', T, async (t) => {
  const { w, kq } = kqWorld(t);
  insideLast(w, 'screen', kq.local, (ww) => { ww.clock += 61 * MIN; });
  assert.equal((await w.run()).opened, null, 'the first pass abandons the stale reservation');
  w.onCall = null;
  w.clock += 5 * MIN;
  assertOpened(w, await w.run(), kq);
  w.clock += 6 * MIN;
  assert.equal((await w.run()).opened, null, 'not again 6 minutes later');
  assert.deepEqual(w.opens(), [linkOf(kq.local)]);
});

// ============================================================ runTool and killTools

const REOPEN_BIN = path.join(repoRoot, 'plugins', 'orca', 'bin', 'reopen.js');
const PROCS_HELPER = path.join(repoRoot, 'test', 'core', 'helpers', 'procs.js');
let seq = 0;
const tag = () => `reopen-r1-tag-${process.pid}-${(seq += 1)}`;

function pids(pattern) {
  return pgrepPids(pattern);
}

// Static stand-in child scripts (no dynamic interpolation, no timers): each
// emits one explicit readiness JSON line on stdout (after installing any
// SIGTERM handler) and stays alive on stdin until killed (2027-01-02).
const PLAIN_CHILD_SCRIPT = [
  '"use strict";',
  'process.stdout.write(JSON.stringify({ ready: true, pid: process.pid }) + "\\n");',
  'process.stdin.resume();',
  '',
].join('\n');

const STUBBORN_CHILD_SCRIPT = [
  '"use strict";',
  'process.on("SIGTERM", () => {});',
  'process.stdout.write(JSON.stringify({ ready: true, pid: process.pid }) + "\\n");',
  'process.stdin.resume();',
  '',
].join('\n');

// Static scenario runner for inChild: reads its configuration from
// process.env.TEST_SCENARIO_CONFIG so zero test values are interpolated into
// script source. Simulated timers are enabled before reopen.js is imported so
// the 300 ms tool timeout and the < 3000 ms rejection window are driven
// separately after explicit child readiness with zero polling loops (2027-01-02).
const SCENARIO_SCRIPT = [
  'import assert from "node:assert/strict";',
  'import childProcess from "node:child_process";',
  'import fs from "node:fs";',
  'import timersPromises from "node:timers/promises";',
  'import { mock } from "node:test";',
  'import { syncBuiltinESMExports } from "node:module";',
  'import { performance } from "node:perf_hooks";',
  '',
  'const cfg = JSON.parse(fs.readFileSync(process.env.TEST_SCENARIO_CONFIG, "utf8"));',
  'const { pgrepPids } = await import(cfg.procsUrl);',
  '',
  'const realSetImmediate = globalThis.setImmediate;',
  'const turn = () => new Promise((resolve) => realSetImmediate(resolve));',
  'const flush = async (n = 6) => {',
  '  for (let i = 0; i < n; i += 1) await turn();',
  '};',
  'const settle = (p) => p.then((v) => ({ ok: true, value: v }), (e) => ({ ok: false, error: String(e?.message ?? e) }));',
  'const follow = (p) => {',
  '  const seen = { settled: false, ok: false, value: undefined, error: undefined };',
  '  Promise.resolve(p).then(',
  '    (value) => Object.assign(seen, { settled: true, ok: true, value }),',
  '    (error) => Object.assign(seen, { settled: true, ok: false, error }),',
  '  );',
  '  return seen;',
  '};',
  '',
  'mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 1_800_000_000_000 });',
  'timersPromises.setTimeout = function simulatedSetTimeout(delay = 1, value, options) {',
  '  const signal = options?.signal;',
  '  if (signal?.aborted) {',
  '    return Promise.reject(signal.reason ?? Object.assign(new Error("The operation was aborted"), { name: "AbortError", code: "ABORT_ERR" }));',
  '  }',
  '  return new Promise((resolve, reject) => {',
  '    const ms = Math.max(0, Number(delay) || 0);',
  '    let done = false;',
  '    const onAbort = () => {',
  '      if (done) return;',
  '      done = true;',
  '      globalThis.clearTimeout(timer);',
  '      reject(signal.reason ?? Object.assign(new Error("The operation was aborted"), { name: "AbortError", code: "ABORT_ERR" }));',
  '    };',
  '    const timer = globalThis.setTimeout(() => {',
  '      if (done) return;',
  '      done = true;',
  '      signal?.removeEventListener("abort", onAbort);',
  '      resolve(value);',
  '    }, ms);',
  '    if (options?.ref === false) timer?.unref?.();',
  '    signal?.addEventListener("abort", onAbort, { once: true });',
  '  });',
  '};',
  'performance.now = () => Date.now();',
  '',
  'function isAlive(pid) {',
  '  try {',
  '    process.kill(pid, 0);',
  '    return true;',
  '  } catch (err) {',
  '    return err?.code === "EPERM";',
  '  }',
  '}',
  '',
  'const origExecFile = childProcess.execFile;',
  'let hook = null;',
  'const tracked = [];',
  'childProcess.execFile = function wrappedExecFile(file, args, options, callback) {',
  '  if (hook) return hook(origExecFile, this, file, args, options, callback);',
  '  return origExecFile.call(this, file, args, options, callback);',
  '};',
  'syncBuiltinESMExports();',
  '',
  'function trackChild(child) {',
  '  const kills = [];',
  '  const origKill = child.kill.bind(child);',
  '  child.kill = (sig) => {',
  '    kills.push(sig);',
  '    return origKill(sig);',
  '  };',
  '  let closedDone = false;',
  '  let resolveClosed;',
  '  const closed = new Promise((resolve) => { resolveClosed = resolve; });',
  '  const entry = { child, kills, exited: false, closed, ready: null };',
  '  const finish = (info) => {',
  '    if (closedDone) return;',
  '    closedDone = true;',
  '    entry.exited = true;',
  '    resolveClosed(info);',
  '  };',
  '  child.once("error", (error) => finish({ code: null, signal: null, error }));',
  '  child.once("close", (code, signal) => finish({ code, signal, error: null }));',
  '  tracked.push(entry);',
  '  return entry;',
  '}',
  '',
  'function watchReady(entry, label) {',
  '  let buf = "";',
  '  let settled = false;',
  '  return new Promise((resolve, reject) => {',
  '    const done = (fn, val) => {',
  '      if (settled) return;',
  '      settled = true;',
  '      fn(val);',
  '    };',
  '    entry.closed.then((info) => done(reject, new Error(`${label}: child exited before ready (code=${info.code}, signal=${info.signal}, error=${info.error?.message ?? null})`)));',
  '    entry.child.stdout?.on("data", (chunk) => {',
  '      if (settled) return;',
  '      buf += typeof chunk === "string" ? chunk : chunk.toString("utf8");',
  '      let nl;',
  '      while ((nl = buf.indexOf("\\n")) >= 0) {',
  '        const line = buf.slice(0, nl).trim();',
  '        buf = buf.slice(nl + 1);',
  '        if (!line) continue;',
  '        try {',
  '          const msg = JSON.parse(line);',
  '          if (msg?.ready === true && Number.isInteger(msg.pid)) {',
  '            done(resolve, msg.pid);',
  '            return;',
  '          }',
  '        } catch {}',
  '      }',
  '    });',
  '  });',
  '}',
  '',
  'const m = await import(cfg.reopenUrl);',
  '',
  'async function run() {',
  '  if (cfg.mode === "args") {',
  '    if (typeof m.runTool !== "function") return "no runTool export";',
  '    hook = (orig, ctx, file, args, options, cb) => orig.call(ctx, file, args, { ...(options ?? {}), timeout: 0 }, cb);',
  '    return settle(m.runTool(process.execPath, cfg.args));',
  '  }',
  '  if (cfg.mode === "rejects") {',
  '    if (typeof m.runTool !== "function") return "no runTool export";',
  '    hook = (orig, ctx, file, args, options, cb) => orig.call(ctx, file, args, { ...(options ?? {}), timeout: 0 }, cb);',
  '    return [',
  '      (await settle(m.runTool("/bin/sh", ["-c", "exit 3"]))).ok,',
  '      (await settle(m.runTool("/no/such/tool-r1", []))).ok,',
  '    ];',
  '  }',
  '  if (cfg.mode === "timeout") {',
  '    if (typeof m.runTool !== "function") return "no runTool export";',
  '    async function runOne(script, tagValue, label) {',
  '      let entry = null;',
  '      let hookError = null;',
  '      hook = (orig, ctx, file, args, options, cb) => {',
  '        try {',
  '          assert.equal(options?.timeout, 300, `${label}: execFile gets timeout: 300`);',
  '          assert.equal(options?.killSignal, "SIGKILL", `${label}: execFile gets killSignal: SIGKILL`);',
  '        } catch (err) {',
  '          hookError = err;',
  '          throw err;',
  '        }',
  '        const child = orig.call(ctx, file, args, { ...(options ?? {}), timeout: 0 }, cb);',
  '        entry = trackChild(child);',
  '        entry.ready = watchReady(entry, label);',
  '        const timer = globalThis.setTimeout(() => {',
  '          if (!entry.exited) child.kill(options.killSignal ?? "SIGTERM");',
  '        }, options.timeout);',
  '        entry.closed.then(() => globalThis.clearTimeout(timer));',
  '        return child;',
  '      };',
  '      const res = follow(m.runTool(process.execPath, [script, tagValue], { timeoutMs: 300 }));',
  '      if (hookError) throw hookError;',
  '      assert.ok(entry !== null, `${label}: execFile started a child`);',
  '      const pid = await entry.ready;',
  '      assert.equal(pgrepPids(tagValue).length, 1, `${label}: child process is visible`);',
  '      await flush();',
  '      assert.equal(res.settled, false, `${label}: runTool must not settle before timeout`);',
  '      assert.equal(isAlive(pid), true, `${label}: child is alive before timeout`);',
  '      mock.timers.tick(299);',
  '      await flush();',
  '      assert.equal(res.settled, false, `${label}: runTool must not settle before 300 ms`);',
  '      assert.equal(entry.child.killed, false, `${label}: child must not be killed before 300 ms`);',
  '      mock.timers.tick(1);',
  '      await flush();',
  '      assert.ok(entry.child.killed || entry.kills.includes("SIGKILL"), `${label}: child must be killed at 300 ms`);',
  '      const closeInfo = await entry.closed;',
  '      await flush();',
  '      for (let elapsed = 0; elapsed < 2999 && !res.settled; elapsed += 1) {',
  '        mock.timers.tick(1);',
  '        await flush(2);',
  '      }',
  '      assert.equal(res.settled, true, `${label}: runTool must reject in < 3000 ms after timeout kill`);',
  '      assert.equal(res.ok, false, `${label}: runTool must reject on timeout`);',
  '      while (pgrepPids(tagValue).length > 0) await turn();',
  '      return { ok: res.ok, signal: closeInfo.signal, alive: isAlive(pid), left: pgrepPids(tagValue).length };',
  '    }',
  '    const a = await runOne(cfg.plainScript, cfg.tag1, "plain");',
  '    const b = await runOne(cfg.stubbornScript, cfg.tag2, "stubborn");',
  '    return { a: a.ok, b: b.ok, signalA: a.signal, signalB: b.signal, aliveA: a.alive, aliveB: b.alive, left: a.left + b.left };',
  '  }',
  '  if (cfg.mode === "killTools") {',
  '    if (typeof m.runTool !== "function" || typeof m.killTools !== "function") return "no runTool or killTools export";',
  '    hook = (orig, ctx, file, args, options, cb) => orig.call(ctx, file, args, { ...(options ?? {}), timeout: 0 }, cb);',
  '    await m.runTool("/bin/echo", ["done"]);',
  '    const before = await m.killTools();',
  '    const entries = [];',
  '    let hookError = null;',
  '    hook = (orig, ctx, file, args, options, cb) => {',
  '      try {',
  '        assert.equal(options?.timeout, 60000, "execFile gets timeout: 60000");',
  '        assert.equal(options?.killSignal, "SIGKILL", "execFile gets killSignal: SIGKILL");',
  '      } catch (err) {',
  '        hookError = err;',
  '        throw err;',
  '      }',
  '      const child = orig.call(ctx, file, args, { ...(options ?? {}), timeout: 0 }, cb);',
  '      const entry = trackChild(child);',
  '      entry.ready = watchReady(entry, "killTools");',
  '      entries.push(entry);',
  '      return child;',
  '    };',
  '    const p1 = follow(m.runTool(process.execPath, [cfg.plainScript, cfg.tag1], { timeoutMs: 60000 }));',
  '    const p2 = follow(m.runTool(process.execPath, [cfg.stubbornScript, cfg.tag2], { timeoutMs: 60000 }));',
  '    if (hookError) throw hookError;',
  '    assert.equal(entries.length, 2, "both stand-in children started");',
  '    const [pid1, pid2] = await Promise.all(entries.map((e) => e.ready));',
  '    assert.equal(entries.some((e) => e.exited), false, "stand-in child exited before killTools");',
  '    assert.equal(pgrepPids(cfg.tag1).length, 1, "first stand-in child is visible");',
  '    assert.equal(pgrepPids(cfg.tag2).length, 1, "second stand-in child is visible");',
  '    const killed = await m.killTools();',
  '    assert.equal(killed, 2, "killTools must report 2 killed children before awaiting them");',
  '    assert.ok(entries.length === 2 && entries.every((e) => e.kills.includes("SIGKILL")), "killTools must send SIGKILL to both children");',
  '    const [c1, c2] = await Promise.all(entries.map((e) => e.closed));',
  '    await flush();',
  '    for (let elapsed = 0; elapsed < 2999 && !(p1.settled && p2.settled); elapsed += 1) {',
  '      mock.timers.tick(1);',
  '      await flush(2);',
  '    }',
  '    assert.equal(p1.settled && p2.settled, true, "killTools: runTool promises must reject in < 3000 ms");',
  '    while (pgrepPids(cfg.tag1).length > 0 || pgrepPids(cfg.tag2).length > 0) await turn();',
  '    const left = pgrepPids(cfg.tag1).length + pgrepPids(cfg.tag2).length;',
  '    const after = await m.killTools();',
  '    return {',
  '      before, started: true, killed, r1: p1.ok, r2: p2.ok,',
  '      signal1: c1.signal, signal2: c2.signal, alive1: isAlive(pid1), alive2: isAlive(pid2), left, after,',
  '    };',
  '  }',
  '  throw new Error(`unknown scenario mode: ${cfg.mode}`);',
  '}',
  '',
  'try {',
  '  const result = await run();',
  '  process.stdout.write("RESULT " + JSON.stringify(result) + "\\n");',
  '} finally {',
  '  for (const entry of tracked) {',
  '    if (!entry.exited && entry.child.pid !== undefined && entry.child.exitCode === null && entry.child.signalCode === null) {',
  '      try { entry.child.kill("SIGKILL"); } catch {}',
  '    }',
  '  }',
  '  await Promise.allSettled(tracked.map((entry) => entry.closed));',
  '  mock.timers.reset();',
  '}',
  '',
].join('\n');

// Runs a static scenario in a child with a scratch HOME and no PATH; resolves
// what it prints after "RESULT ". Every process matching one of `tags` is
// killed when the test ends.
async function inChild(t, config, tags = []) {
  const s = scratch(t, 'issue65-r1-tools-');
  const home = path.join(s.dir, 'home');
  fs.mkdirSync(home);
  const plainScript = path.join(s.dir, 'plain.cjs');
  const stubbornScript = path.join(s.dir, 'stubborn.cjs');
  fs.writeFileSync(plainScript, PLAIN_CHILD_SCRIPT);
  fs.writeFileSync(stubbornScript, STUBBORN_CHILD_SCRIPT);
  const scenarioFile = path.join(s.dir, 'scenario.mjs');
  fs.writeFileSync(scenarioFile, SCENARIO_SCRIPT);
  const configFile = path.join(s.dir, 'config.json');
  fs.writeFileSync(configFile, JSON.stringify({
    reopenUrl: pathToFileURL(REOPEN_BIN).href,
    procsUrl: pathToFileURL(PROCS_HELPER).href,
    plainScript,
    stubbornScript,
    ...config,
  }));

  const child = spawn(process.execPath, [scenarioFile], {
    cwd: s.dir,
    env: { HOME: home, PATH: path.join(s.dir, 'no-bin'), TEST_SCENARIO_CONFIG: configFile },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (d) => { stdout += d; });
  child.stderr.setEncoding('utf8').on('data', (d) => { stderr += d; });
  let exitedSettled = false;
  let resolveExited;
  const exited = new Promise((resolve) => { resolveExited = resolve; });
  const finish = (info) => {
    if (exitedSettled) return;
    exitedSettled = true;
    resolveExited(info);
  };
  child.once('error', (error) => finish({ code: null, signal: null, error }));
  child.once('close', (code, signal) => finish({ code, signal, error: null }));
  s.onCleanup(async () => {
    if (!exitedSettled && child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
      try { child.kill('SIGKILL'); } catch {}
    }
    await exited;
    for (const x of tags) for (const pid of pids(x)) {
      try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
    }
  });
  const seen = follow(exited);
  while (!seen.settled) {
    await turn();
    t.signal.throwIfAborted();
  }
  const done = seen.value;
  assert.equal(done.error, null, `the scenario child failed to spawn: ${done.error?.message}`);
  const line = stdout.split('\n').find((l) => l.startsWith('RESULT '));
  assert.ok(line, `the scenario printed its result (code ${done.code}, signal ${done.signal}, stderr ${JSON.stringify(stderr)})`);
  return JSON.parse(line.slice('RESULT '.length));
}

test('runTool runs the file with its arguments and no shell, and resolves its standard output', T, async (t) => {
  // This Node prints the arguments, since Windows has no /bin/echo
  // (2027-01-01). It joins them with spaces only when four arrive, so that a
  // split "a b" shows too.
  const print = "const a = process.argv.slice(1); process.stdout.write((a.length === 4 ? a.join(' ') : JSON.stringify(a)) + '\\n')";
  const args = ['-e', print, 'hello', '$HOME;', '`x`', 'a b'];
  const out = await inChild(t, { mode: 'args', args });
  assert.deepEqual(out, { ok: true, value: 'hello $HOME; `x` a b\n' });
});

test('runTool rejects on a non-zero exit and on a spawn error', T, async (t) => {
  const out = await inChild(t, { mode: 'rejects' });
  assert.deepEqual(out, [false, false]);
});

// The two tests below watch their processes with /usr/bin/pgrep, which Windows
// does not have (2027-01-01).
const WITH_PGREP = { ...T, skip: process.platform === 'win32' ? 'needs POSIX /usr/bin/pgrep' : false };

test('runTool at its time limit kills the process and rejects soon, also one that ignores SIGTERM', WITH_PGREP, async (t) => {
  requireProcessList({ tool: 'pgrep' });
  const plain = tag();
  const stubborn = tag();
  const out = await inChild(t, { mode: 'timeout', tag1: plain, tag2: stubborn }, [plain, stubborn]);
  assert.notEqual(typeof out, 'string', out);
  assert.equal(out.a, false, 'the plain child: rejected');
  assert.equal(out.b, false, 'the one that ignores SIGTERM: rejected');
  assert.equal(out.signalA, 'SIGKILL', 'the plain child was killed with SIGKILL');
  assert.equal(out.signalB, 'SIGKILL', 'the one that ignores SIGTERM was killed with SIGKILL');
  assert.equal(out.aliveA, false, 'the plain child is no longer alive');
  assert.equal(out.aliveB, false, 'the stubborn child is no longer alive');
  assert.equal(out.left, 0, 'neither process is left running');
  assert.deepEqual([...pids(plain), ...pids(stubborn)], [], 'none left after the child ended');
});

test('killTools kills every process runTool started that still runs, returns how many, and their promises reject', WITH_PGREP, async (t) => {
  requireProcessList({ tool: 'pgrep' });
  const one = tag();
  const two = tag();
  const out = await inChild(t, { mode: 'killTools', tag1: one, tag2: two }, [one, two]);
  assert.notEqual(typeof out, 'string', out);
  assert.equal(out.before, 0, 'a finished runTool is not counted');
  assert.equal(out.started, true, 'set-up: both processes ran');
  assert.equal(out.killed, 2, 'killTools returns 2');
  assert.equal(out.r1, false, 'the first runTool rejects');
  assert.equal(out.r2, false, 'the one that ignores SIGTERM rejects too');
  assert.equal(out.signal1, 'SIGKILL', 'the first child died from SIGKILL');
  assert.equal(out.signal2, 'SIGKILL', 'the stubborn child died from SIGKILL');
  assert.equal(out.alive1, false, 'the first child is gone');
  assert.equal(out.alive2, false, 'the stubborn child is gone');
  assert.equal(out.left, 0, 'both processes are gone');
  assert.equal(out.after, 0, 'nothing left to kill');
  assert.deepEqual([...pids(one), ...pids(two)], []);
});
