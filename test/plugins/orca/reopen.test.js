// Tests of the reopener on the Orca side: one pass,
// runPass in plugins/orca/lib/reopen.js, with every Mac function faked.
//
// Covered: runPass, the constants, app
//   records, pass-wide checks, per-chat checks, two looks, the reopen.
// Spec: openspec/specs/harness-plugins/spec.md "A stopped Claude Code home chat is
//   reopened when the Mac is idle" and its scenarios; docs/design.md "Reopening a
//   stopped Claude Code home chat when the Mac is idle", "What is built".
//
// The seam: a scratch home set up for claude-code (helpers makeHome) whose
// store.db the test opens; chats through core setChat (what whoami stores);
// the process and waiter records written with store.setState under the
// plugin's keys; the app's chat records as JSON files under a scratch
// sessionsDir. The clock is fake: sleep(ms) only moves it on. idleMs is
// computed from the time of the last input on that clock. screen, hide,
// activate and open are fakes that record each call in order; open makes
// Claude the front app and shows it, as seen on a real Mac on 2026-12-20. Nothing here
// reaches the real Mac.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { openStore } from '../../../core/store.js';
import { setChat } from '../../../core/chats.js';
import { repoRoot } from '../../core/helpers/procs.js';
import { makeHome, emptyHome, storeFile, agentDir, snapshot } from '../../claude-code/helpers.js';

const LIB = path.join(repoRoot, 'plugins', 'orca', 'lib', 'reopen.js');
// Loaded per test, so a missing module fails each test by name.
const lib = () => import(pathToFileURL(LIB).href);

const CLAUDE = 'com.anthropic.claudefordesktop';
const CHROME = 'com.google.Chrome';
const MIN = 60_000;
const HOUR = 60 * MIN;
const IDLE = 10 * MIN; // IDLE_MS
const GAP = MIN; // LOOK_GAP_MS
const RESTORE = 15_000; // RESTORE_MS
const T0 = Date.parse('2026-12-20T12:00:00.000Z');
const T = { timeout: 30_000 };

const chatKey = (chat) => `claude-code/chat/${chat}`;
const waiterKey = (chat) => `claude-code/waiter/${chat}`;
const reopenKey = (local) => `claude-code/reopen/${local}`;
const linkOf = (local) => `claude://code/continue?session=${local}`;
const localOf = (tag) => `local_${tag}-0000-4000-8000-000000000000`;
const SKIP = 'heyfleet reopen: skip';

let nextPid = 81000;

// ------------------------------------------------------------ the world

function world(t) {
  const ctx = makeHome(t, { prefix: 'issue65-reopen-', friend: false });
  const store = openStore(storeFile(ctx.home)); // makes store.db: the home is set up
  ctx.s.onCleanup(() => store.close());
  const sessionsDir = path.join(ctx.s.dir, 'sessions');

  const w = {
    ctx,
    home: ctx.home,
    store,
    sessionsDir,
    clock: T0,
    lastInput: T0 - 12 * MIN, // idle for 12 minutes
    screen: { running: true, hidden: true, front: CHROME },
    alive: new Set(),
    calls: [], // [name, arg?] in order
    logs: [],
    violations: [],
    hideBringsBack: true, // seen 2026-12-20: hiding Claude brought Chrome back by itself
    onSleep: null, // (ms, w) => void, before the clock moves on
    idle: null, // () => ms | null, in place of the clock's idle time
    onScreen: null, // (state, w) => state, in place of the screen state
    atOpen: [], // { url, at, attempt } per open
  };
  w.now = () => w.clock;
  w.state = (key) => store.getState(key);
  w.setState = (key, value) => store.setState(key, value);
  w.attempt = (local) => {
    const value = store.getState(reopenKey(local));
    return value === null ? null : JSON.parse(value);
  };
  w.fakes = {
    now: w.now,
    async sleep(ms) {
      w.calls.push(['sleep', ms]);
      if (w.onSleep) await w.onSleep(ms, w);
      w.clock += ms;
    },
    async idleMs() {
      w.calls.push(['idleMs']);
      if (w.idle) return w.idle(w);
      return w.lastInput === null ? null : w.clock - w.lastInput;
    },
    async screen() {
      w.calls.push(['screen']);
      const state = { ...w.screen };
      return w.onScreen ? w.onScreen(state, w) : state;
    },
    async hide() {
      w.calls.push(['hide']);
      w.screen.hidden = true;
      if (w.hideBringsBack && w.screen.front === CLAUDE) w.screen.front = w.frontBefore ?? CHROME;
    },
    async activate(bundleId) {
      w.calls.push(['activate', bundleId]);
      if (bundleId === CLAUDE) w.violations.push('activate was called with Claude\'s own bundle id');
      w.screen.front = bundleId;
    },
    async open(url) {
      w.calls.push(['open', url]);
      if (!w.screen.running) w.violations.push('open was called while Claude was not running');
      const local = String(url).split('session=')[1];
      w.atOpen.push({ url, at: w.clock, attempt: local ? store.getState(reopenKey(local)) : null });
      w.screen.front = CLAUDE;
      w.screen.hidden = false;
    },
    isAlive: (pid) => w.alive.has(pid),
    log: (line) => w.logs.push(line),
  };
  w.run = async (extra = {}) => {
    const { runPass } = await lib();
    const before = w.calls.length;
    const result = await runPass({ home: w.home, sessionsDir, ...w.fakes, ...extra });
    w.lastCalls = w.calls.slice(before);
    return result;
  };

  // A chat's identity (bot/name), as whoami stores it.
  w.hold = (session, bot, name = 'home') => setChat(store, { chat: session, bot, name });
  // The chat's process record.
  w.proc = (session, pid, local) => store.setState(chatKey(session), JSON.stringify({ pid, local }));
  // A waiter record, as the Claude Code plugin writes it.
  w.waiter = (session, pid) => store.setState(waiterKey(session), JSON.stringify({ pid }));
  // The app's record of a chat, as a JSON object (or raw text). isArchived is
  // false unless given; given as undefined, the field is left out.
  w.record = ({ local, cli, account = 'acct-1', org = 'org-1', file, raw, ...extra }) => {
    const dir = path.join(sessionsDir, account, org);
    fs.mkdirSync(dir, { recursive: true });
    const name = file ?? `${local}.json`;
    const text = raw ?? JSON.stringify({ sessionId: local, cliSessionId: cli, isArchived: false, ...extra }, null, 2);
    fs.writeFileSync(path.join(dir, name), text);
    return path.join(dir, name);
  };
  // A stopped home chat that passes every check: identity, a dead process
  // recorded with its local id, no waiter, and one app record, not archived.
  w.stopped = (session, bot, { name = 'home', local = localOf(session), recordedLocal = local, pid = (nextPid += 1), record = {} } = {}) => {
    w.hold(session, bot, name);
    w.proc(session, pid, recordedLocal);
    const file = record === null ? null : w.record({ local, cli: session, ...record });
    return { session, local, pid, file };
  };

  w.opens = () => w.calls.filter((c) => c[0] === 'open').map((c) => c[1]);
  w.named = (name) => w.calls.filter((c) => c[0] === name);
  w.sleeps = () => w.calls.filter((c) => c[0] === 'sleep').map((c) => c[1]);
  w.skipped = (session) => w.logs.some((line) => line.startsWith(`${SKIP} `) && line.includes(session));
  w.check = () => assert.deepEqual(w.violations, [], 'no forbidden call');
  return w;
}

// Nothing opened, shown or brought forward, and the result says so.
function assertNothing(w, result, what = 'nothing opened') {
  assert.equal(result?.opened, null, `${what}: result.opened is null`);
  assert.equal(typeof result.reason, 'string', 'result.reason is a string');
  assert.deepEqual(w.opens(), [], `${what}: open never called`);
  assert.deepEqual(w.named('hide'), [], `${what}: hide never called`);
  assert.deepEqual(w.named('activate'), [], `${what}: activate never called`);
  w.check();
}

function assertOpened(w, result, chat) {
  assert.deepEqual(result?.opened, { chat: chat.session, local: chat.local }, 'result.opened names the chat and its local id');
  assert.equal(typeof result.reason, 'string');
  assert.deepEqual(w.opens(), [linkOf(chat.local)], 'one open, with exactly the continue link');
  w.check();
}

// ============================================================ constants

test('reopen.js exports CLAUDE_BUNDLE, IDLE_MS, LOOK_GAP_MS, RESTORE_MS, RETRY_MS and REOPEN_KEY with their fixed values', T, async () => {
  const L = await lib();
  assert.equal(typeof L.runPass, 'function');
  assert.equal(L.CLAUDE_BUNDLE, CLAUDE);
  assert.equal(L.IDLE_MS, 600_000);
  assert.equal(L.LOOK_GAP_MS, 60_000);
  assert.equal(L.RESTORE_MS, 15_000);
  assert.equal(L.RETRY_MS, 3_600_000);
  assert.equal(L.REOPEN_KEY('local_abc'), 'claude-code/reopen/local_abc');
});

// ============================================================ the reopen

// Spec "Stopped home chat, nobody at the Mac".
test('a stopped home chat, Claude hidden, Chrome in front, idle 12 minutes: opened once with exactly its continue link, the attempt written first, the screen put back', T, async (t) => {
  const w = world(t);
  const kq = w.stopped('sess-kq', 'kq');
  const result = await w.run();
  assertOpened(w, result, kq);

  // Two looks 60 s apart, then 15 s before putting the screen back.
  assert.deepEqual(w.sleeps(), [GAP, RESTORE], 'sleep(60 s) between the looks, sleep(15 s) after the open');
  const iGap = w.calls.findIndex((c) => c[0] === 'sleep' && c[1] === GAP);
  const iOpen = w.calls.findIndex((c) => c[0] === 'open');
  const iRestore = w.calls.findIndex((c) => c[0] === 'sleep' && c[1] === RESTORE);
  assert.ok(iGap < iOpen && iOpen < iRestore, 'the 60 s sleep, then the open, then the 15 s sleep');
  const between = w.calls.slice(iGap + 1, iOpen).map((c) => c[0]);
  assert.ok(between.includes('screen') && between.includes('idleMs'), `the screen and idle time are read again before the open (${between})`);
  assert.ok(['screen', 'idleMs'].includes(w.calls[iOpen - 1][0]), `nothing else between the last check and the open (${w.calls[iOpen - 1][0]})`);

  // The attempt: in the store before the open, with the pass's now.
  assert.equal(w.atOpen.length, 1);
  assert.notEqual(w.atOpen[0].attempt, null, 'the attempt is in the store when open is called');
  assert.deepEqual(JSON.parse(w.atOpen[0].attempt), { at: T0 + GAP }, 'written with now() of the pass, after the 60 s look');
  assert.deepEqual(w.attempt(kq.local), { at: T0 + GAP }, 'and kept after the pass');

  // Claude was hidden: hidden again; hiding brought Chrome back, so no activate.
  const hides = w.calls.map((c, i) => (c[0] === 'hide' ? i : -1)).filter((i) => i >= 0);
  assert.equal(hides.length, 1, 'hide once');
  assert.ok(hides[0] > iRestore, 'after the 15 s');
  assert.deepEqual(w.named('activate'), [], 'Chrome is in front again already');
  assert.deepEqual(w.screen, { running: true, hidden: true, front: CHROME });

  const opened = w.logs.filter((line) => line.startsWith('heyfleet reopen: opened '));
  assert.equal(opened.length, 1, `one "opened" line: ${JSON.stringify(w.logs)}`);
  assert.ok(opened[0].includes('sess-kq') && opened[0].includes(kq.local), 'it names the session_id and the local id');
});

test('Claude hidden before, and hiding does not bring Chrome back: hide, then activate(Chrome) once', T, async (t) => {
  const w = world(t);
  w.hideBringsBack = false;
  const kq = w.stopped('sess-kq', 'kq');
  assertOpened(w, await w.run(), kq);
  const names = w.calls.map((c) => c[0]);
  const iHide = names.indexOf('hide');
  assert.ok(iHide >= 0, 'hide was called');
  assert.deepEqual(w.named('activate'), [['activate', CHROME]], 'activate with the app that was in front');
  assert.ok(names.indexOf('activate') > iHide, 'after the hide');
  assert.equal(w.screen.front, CHROME);
});

test('Claude shown behind Chrome (not hidden) before: hide is never called; activate(Chrome) brings Chrome back', T, async (t) => {
  const w = world(t);
  w.screen = { running: true, hidden: false, front: CHROME };
  const kq = w.stopped('sess-kq', 'kq');
  assertOpened(w, await w.run(), kq);
  assert.deepEqual(w.named('hide'), [], 'Claude was not hidden, so it is not hidden now');
  assert.deepEqual(w.named('activate'), [['activate', CHROME]]);
  assert.deepEqual(w.screen, { running: true, hidden: false, front: CHROME });
});

test('another app in front (not Chrome): that app is the one brought back', T, async (t) => {
  const w = world(t);
  w.hideBringsBack = false;
  w.screen = { running: true, hidden: true, front: 'com.apple.Terminal' };
  const kq = w.stopped('sess-kq', 'kq');
  assertOpened(w, await w.run(), kq);
  assert.deepEqual(w.named('activate'), [['activate', 'com.apple.Terminal']]);
});

// Spec "Owner comes back during the reopen".
test('input 5 s after the open: the screen is left alone (no hide, no activate); the chat was opened', T, async (t) => {
  const w = world(t);
  w.hideBringsBack = false;
  w.onSleep = (ms) => {
    if (ms === RESTORE) w.lastInput = w.clock + 5000; // the owner moves the mouse 5 s after the open
  };
  const kq = w.stopped('sess-kq', 'kq');
  const result = await w.run();
  assertOpened(w, result, kq);
  assert.deepEqual(w.named('hide'), [], 'no hide');
  assert.deepEqual(w.named('activate'), [], 'no app switch');
  assert.equal(w.screen.front, CLAUDE, 'Claude stays in front, as the owner found it');
});

test('a process record with local null: opened with the app record\'s sessionId', T, async (t) => {
  const w = world(t);
  const kq = w.stopped('sess-kq', 'kq', { recordedLocal: null });
  assertOpened(w, await w.run(), kq);
});

// ============================================================ pass-wide "no" at the start

// Spec "Claude not running".
test('Claude not running: nothing opened, nothing written, no sleep (Claude is never started)', T, async (t) => {
  const w = world(t);
  w.screen = { running: false, hidden: false, front: CHROME };
  const kq = w.stopped('sess-kq', 'kq');
  const result = await w.run();
  assertNothing(w, result);
  assert.deepEqual(w.sleeps(), [], 'the pass ends at once');
  assert.equal(w.attempt(kq.local), null, 'no attempt written');
});

// Spec "Claude in front".
test('Claude is the front app: nothing opened, Claude keeps showing its chat', T, async (t) => {
  const w = world(t);
  w.screen = { running: true, hidden: false, front: CLAUDE };
  const kq = w.stopped('sess-kq', 'kq');
  const result = await w.run();
  assertNothing(w, result);
  assert.deepEqual(w.sleeps(), []);
  assert.equal(w.attempt(kq.local), null);
  assert.deepEqual(w.screen, { running: true, hidden: false, front: CLAUDE });
});

// Spec "Owner at the Mac".
for (const [label, setIdle] of [
  ['input 4 minutes ago', (w) => { w.lastInput = T0 - 4 * MIN; }],
  ['input 599 999 ms ago', (w) => { w.lastInput = T0 - (IDLE - 1); }],
  ['idle time unknown (null)', (w) => { w.idle = () => null; }],
]) {
  test(`${label}: nothing opened, shown or brought forward`, T, async (t) => {
    const w = world(t);
    setIdle(w);
    const kq = w.stopped('sess-kq', 'kq');
    const result = await w.run();
    assertNothing(w, result);
    assert.deepEqual(w.sleeps(), []);
    assert.equal(w.attempt(kq.local), null);
  });
}

test('idle exactly 10 minutes (600 000 ms) is enough', T, async (t) => {
  const w = world(t);
  w.idle = () => IDLE; // also at the check right before the open and after it
  const kq = w.stopped('sess-kq', 'kq');
  assertOpened(w, await w.run(), kq);
});

test('records under two account folders: nothing opened, and one line starting "heyfleet reopen: skip"', T, async (t) => {
  const w = world(t);
  const kq = w.stopped('sess-kq', 'kq');
  w.record({ local: localOf('other'), cli: 'sess-other', account: 'acct-2' });
  const result = await w.run();
  assertNothing(w, result);
  assert.deepEqual(w.sleeps(), []);
  assert.equal(w.attempt(kq.local), null);
  assert.equal(w.logs.filter((line) => line.startsWith(SKIP)).length, 1, `one skip line: ${JSON.stringify(w.logs)}`);
});

test('records under two organization folders of one account: nothing opened', T, async (t) => {
  const w = world(t);
  w.stopped('sess-kq', 'kq');
  w.record({ local: localOf('other'), cli: 'sess-other', org: 'org-2' });
  assertNothing(w, await w.run());
});

test('no records folder (sessionsDir missing, or its folders hold no local_*.json): nothing opened', T, async (t) => {
  const w = world(t);
  w.hold('sess-kq', 'kq');
  w.proc('sess-kq', 81500, localOf('kq'));
  assertNothing(w, await w.run(), 'sessionsDir missing');

  const dir = path.join(w.sessionsDir, 'acct-1', 'org-1');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'archived-sessions.idx'), '');
  assertNothing(w, await w.run(), 'only an index file');
});

test('a second folder that holds no local_*.json does not count: the chat is opened', T, async (t) => {
  const w = world(t);
  const kq = w.stopped('sess-kq', 'kq');
  const other = path.join(w.sessionsDir, 'acct-2', 'org-1');
  fs.mkdirSync(other, { recursive: true });
  fs.writeFileSync(path.join(other, 'archived-sessions.idx'), '');
  assertOpened(w, await w.run(), kq);
});

// ============================================================ pass-wide "no" at the last check

test('Claude quits during the 60 s between the looks: nothing opened, no attempt left', T, async (t) => {
  const w = world(t);
  w.onSleep = (ms) => {
    if (ms === GAP) w.screen.running = false;
  };
  const kq = w.stopped('sess-kq', 'kq');
  const result = await w.run();
  assertNothing(w, result);
  assert.equal(w.state(reopenKey(kq.local)), null, 'the attempt is removed (it was absent)');
});

test('Claude comes to the front during the 60 s between the looks: nothing opened, no attempt left', T, async (t) => {
  const w = world(t);
  w.onSleep = (ms) => {
    if (ms === GAP) Object.assign(w.screen, { hidden: false, front: CLAUDE });
  };
  const kq = w.stopped('sess-kq', 'kq');
  assertNothing(w, await w.run());
  assert.equal(w.state(reopenKey(kq.local)), null);
  assert.equal(w.screen.front, CLAUDE);
});

// Spec "Owner comes back just before the reopen": the idle time is read after
// the attempt is in the store; there the owner has just moved the mouse.
test('input while the attempt is written: nothing opened, and the attempt is removed (absent, as before)', T, async (t) => {
  const w = world(t);
  const kq = w.stopped('sess-kq', 'kq');
  let sawAttempt = false;
  w.idle = (ww) => {
    if (ww.state(reopenKey(kq.local)) !== null) {
      sawAttempt = true;
      return 1000;
    }
    return ww.clock - ww.lastInput;
  };
  const result = await w.run();
  assert.equal(sawAttempt, true, 'idleMs was read with the attempt in the store');
  assertNothing(w, result);
  assert.equal(w.state(reopenKey(kq.local)), null, 'the attempt is removed');
});

test('input while the attempt is written, with an older attempt (2 h ago) recorded: the key goes back to exactly that value', T, async (t) => {
  const w = world(t);
  const kq = w.stopped('sess-kq', 'kq');
  const earlier = JSON.stringify({ at: T0 - 2 * HOUR });
  w.setState(reopenKey(kq.local), earlier);
  let sawAttempt = false;
  w.idle = (ww) => {
    if (ww.state(reopenKey(kq.local)) !== earlier) {
      sawAttempt = true;
      return 1000;
    }
    return ww.clock - ww.lastInput;
  };
  const result = await w.run();
  assert.equal(sawAttempt, true, 'idleMs was read with the new attempt in the store');
  assertNothing(w, result);
  assert.equal(w.state(reopenKey(kq.local)), earlier, 'back to the earlier value');
});

test('Claude quits while the attempt is written (screen read after it says not running): nothing opened, the attempt removed', T, async (t) => {
  const w = world(t);
  const kq = w.stopped('sess-kq', 'kq');
  let sawAttempt = false;
  w.onScreen = (state, ww) => {
    if (ww.state(reopenKey(kq.local)) !== null) {
      sawAttempt = true;
      return { ...state, running: false };
    }
    return state;
  };
  const result = await w.run();
  assert.equal(sawAttempt, true, 'screen was read with the attempt in the store');
  assertNothing(w, result);
  assert.equal(w.state(reopenKey(kq.local)), null);
});

test('records under a second account appear during the 60 s: nothing opened, no attempt left', T, async (t) => {
  const w = world(t);
  const kq = w.stopped('sess-kq', 'kq');
  w.onSleep = (ms) => {
    if (ms === GAP) w.record({ local: localOf('other'), cli: 'sess-other', account: 'acct-2' });
  };
  assertNothing(w, await w.run());
  assert.equal(w.state(reopenKey(kq.local)), null);
});

// ============================================================ per-chat "no": skip that chat, go on

// Each case: kq's chat fails one check; qa's stopped home chat passes all, and
// is the one opened.
async function skipsOnly(t, setUp, { logged = true } = {}) {
  const w = world(t);
  const kq = setUp(w);
  const qa = w.stopped('sess-qa', 'qa');
  const result = await w.run();
  assertOpened(w, result, qa);
  if (logged) assert.ok(w.skipped(kq.session ?? 'sess-kq'), `a skip line names sess-kq: ${JSON.stringify(w.logs)}`);
  assert.ok(!w.skipped('sess-qa'), 'qa is not skipped');
  return { w, kq, qa };
}

// Spec "Named chat".
test('a named chat (kq/review) is never a candidate; qa/home is opened', T, async (t) => {
  const { w, kq } = await skipsOnly(t, (ww) => ww.stopped('sess-kq', 'kq', { name: 'review' }), { logged: false });
  assert.equal(w.attempt(kq.local), null);
});

test('a chat with no identity (no row in chats) is not opened; qa/home is', T, async (t) => {
  await skipsOnly(t, (ww) => {
    ww.proc('sess-kq', 81600, localOf('sess-kq'));
    ww.record({ local: localOf('sess-kq'), cli: 'sess-kq' });
    return { session: 'sess-kq', local: localOf('sess-kq') };
  }, { logged: false });
});

test('a live waiter recorded: skipped; qa/home is opened', T, async (t) => {
  await skipsOnly(t, (ww) => {
    const kq = ww.stopped('sess-kq', 'kq');
    ww.waiter('sess-kq', 82001);
    ww.alive.add(82001);
    return kq;
  });
});

// More than a minute past its until, the process with that number is another
// program (2026-12-23: such a record kept the chat from ever being reopened).
test('a waiter recorded more than a minute past its until is no live one, though its process number is in use: the stopped chat is opened', T, async (t) => {
  const w = world(t);
  const kq = w.stopped('sess-kq', 'kq');
  w.setState(waiterKey('sess-kq'), JSON.stringify({ pid: 82003, until: w.now() - 61_000 }));
  w.alive.add(82003);
  assertOpened(w, await w.run(), kq);
});

for (const [label, until] of [['30 s past its until', -30_000], ['before its until', 3_600_000]]) {
  test(`a live waiter ${label}: skipped; qa/home is opened`, T, async (t) => {
    await skipsOnly(t, (ww) => {
      const kq = ww.stopped('sess-kq', 'kq');
      ww.setState(waiterKey('sess-kq'), JSON.stringify({ pid: 82004, until: ww.now() + until }));
      ww.alive.add(82004);
      return kq;
    });
  });
}

for (const [label, value] of [['an unparsable waiter record', 'not json {'], ['a waiter record whose pid is dead', JSON.stringify({ pid: 82002 })]]) {
  test(`${label} is no live waiter: the stopped chat is opened`, T, async (t) => {
    const w = world(t);
    const kq = w.stopped('sess-kq', 'kq');
    w.setState(waiterKey('sess-kq'), value);
    assertOpened(w, await w.run(), kq);
  });
}

// Spec "Turn running".
test('a live chat process (a turn running, no waiter): skipped; qa/home is opened', T, async (t) => {
  await skipsOnly(t, (ww) => {
    const kq = ww.stopped('sess-kq', 'kq');
    ww.alive.add(kq.pid);
    return kq;
  });
});

// Spec "Process not recorded".
test('no process recorded: skipped; qa/home is opened', T, async (t) => {
  await skipsOnly(t, (ww) => {
    ww.hold('sess-kq', 'kq');
    ww.record({ local: localOf('sess-kq'), cli: 'sess-kq' });
    return { session: 'sess-kq', local: localOf('sess-kq') };
  });
});

for (const [label, value] of [
  ['unparsable', 'not json {'],
  ['a pid that is not an integer', JSON.stringify({ pid: 'x', local: localOf('sess-kq') })],
  ['no pid', JSON.stringify({ local: localOf('sess-kq') })],
]) {
  test(`a process record with ${label}: skipped; qa/home is opened`, T, async (t) => {
    await skipsOnly(t, (ww) => {
      const kq = ww.stopped('sess-kq', 'kq');
      ww.setState(chatKey('sess-kq'), value);
      return kq;
    });
  });
}

// Spec "Archived or deleted chat": a deleted chat has no record.
test('no app record (the chat was deleted): skipped; qa/home is opened', T, async (t) => {
  await skipsOnly(t, (ww) => ww.stopped('sess-kq', 'kq', { record: null }));
});

test('two app records with the chat\'s cliSessionId: skipped; qa/home is opened', T, async (t) => {
  await skipsOnly(t, (ww) => {
    const kq = ww.stopped('sess-kq', 'kq', { recordedLocal: null });
    ww.record({ local: localOf('kq-twin'), cli: 'sess-kq' });
    return kq;
  });
});

for (const [label, raw] of [['not JSON', '{ "sessionId": "local_'], ['a JSON array', '[1, 2]'], ['JSON null', 'null'], ['a JSON string', '"sess-kq"']]) {
  test(`the chat's app record is ${label} (unreadable): skipped; qa/home is opened`, T, async (t) => {
    await skipsOnly(t, (ww) => ww.stopped('sess-kq', 'kq', { record: { raw } }));
  });
}

// Spec "Ids changed".
test('ids changed: another record lists the chat\'s session_id in previousCliSessionIds: skipped; qa/home is opened', T, async (t) => {
  await skipsOnly(t, (ww) => {
    const kq = ww.stopped('sess-kq', 'kq');
    ww.record({ local: localOf('kq-new'), cli: 'sess-kq-new', previousCliSessionIds: ['sess-older', 'sess-kq'] });
    return kq;
  });
});

test('ids changed: the session_id only in previousCliSessionIds of the record with the recorded local id: skipped; qa/home is opened', T, async (t) => {
  await skipsOnly(t, (ww) => {
    const kq = ww.stopped('sess-kq', 'kq', { record: null });
    ww.record({ local: kq.local, cli: 'sess-kq-new', previousCliSessionIds: ['sess-kq'] });
    return kq;
  });
});

test('ids changed: the recorded local id differs from the record\'s sessionId: skipped; qa/home is opened', T, async (t) => {
  await skipsOnly(t, (ww) => ww.stopped('sess-kq', 'kq', { recordedLocal: localOf('kq-elsewhere') }));
});

for (const [label, record] of [
  ['isArchived true', { isArchived: true }],
  ['isArchived missing', { isArchived: undefined }],
  ['isArchived "false" (a string)', { isArchived: 'false' }],
]) {
  test(`an app record with ${label}: skipped; qa/home is opened`, T, async (t) => {
    await skipsOnly(t, (ww) => ww.stopped('sess-kq', 'kq', { record }));
  });
}

// Spec "Turn cut short by a quit".
for (const [label, value] of [['a time', T0 - HOUR], ['an ISO date', '2026-12-20T10:00:00.000Z']]) {
  test(`interruptedByQuitAt set (${label}): skipped; qa/home is opened`, T, async (t) => {
    await skipsOnly(t, (ww) => ww.stopped('sess-kq', 'kq', { record: { interruptedByQuitAt: value } }));
  });
}

test('interruptedByQuitAt null does not block: the chat is opened', T, async (t) => {
  const w = world(t);
  const kq = w.stopped('sess-kq', 'kq', { record: { interruptedByQuitAt: null } });
  assertOpened(w, await w.run(), kq);
});

// Spec "At most once an hour".
test('an attempt 30 minutes ago: skipped; qa/home is opened; kq\'s attempt is unchanged', T, async (t) => {
  const recent = JSON.stringify({ at: T0 - 30 * MIN });
  const { w, kq } = await skipsOnly(t, (ww) => {
    const chat = ww.stopped('sess-kq', 'kq');
    ww.setState(reopenKey(chat.local), recent);
    return chat;
  });
  assert.equal(w.state(reopenKey(kq.local)), recent);
});

for (const [label, ago] of [['61 minutes', 61 * MIN], ['exactly one hour', HOUR]]) {
  test(`an attempt ${label} ago does not block: opened, and the attempt is now`, T, async (t) => {
    const w = world(t);
    const kq = w.stopped('sess-kq', 'kq');
    w.setState(reopenKey(kq.local), JSON.stringify({ at: T0 - ago }));
    assertOpened(w, await w.run(), kq);
    assert.deepEqual(w.attempt(kq.local), { at: T0 + GAP });
  });
}

test('the hour is kept by the app\'s local id: after the chat\'s session_id changed, an attempt 30 minutes ago on its local id still blocks it', T, async (t) => {
  const { w } = await skipsOnly(t, (ww) => {
    // The same desktop chat, now with session_id sess-kq-2 (its earlier one is gone from the store).
    const chat = ww.stopped('sess-kq-2', 'kq', { local: localOf('kq') });
    ww.setState(reopenKey(localOf('kq')), JSON.stringify({ at: T0 - 30 * MIN }));
    return chat;
  });
  assert.equal(w.state('claude-code/reopen/sess-kq-2'), null, 'nothing is keyed by the session_id');
});

test('after a reopen the attempt is keyed by the local id, not by the session_id', T, async (t) => {
  const w = world(t);
  const kq = w.stopped('sess-kq', 'kq');
  assertOpened(w, await w.run(), kq);
  assert.deepEqual(w.attempt(kq.local), { at: T0 + GAP });
  assert.equal(w.state(reopenKey('sess-kq')), null);
});

// Spec "A skipped chat does not hold up another".
test('an archived stopped chat first and an eligible one second: exactly one open, for the second', T, async (t) => {
  const w = world(t);
  const kq = w.stopped('sess-a-kq', 'kq', { record: { isArchived: true } });
  const qa = w.stopped('sess-b-qa', 'qa');
  const result = await w.run();
  assertOpened(w, result, qa);
  assert.equal(w.attempt(kq.local), null, 'no attempt for the archived chat');
  assert.ok(w.skipped('sess-a-kq'));
});

// ============================================================ the two looks

test('no chat passes the first look: the pass ends with no sleep and no open', T, async (t) => {
  const w = world(t);
  w.stopped('sess-kq', 'kq', { record: { isArchived: true } });
  const result = await w.run();
  assertNothing(w, result);
  assert.deepEqual(w.sleeps(), [], 'no sleep');
});

test('no chats at all: no sleep and no open', T, async (t) => {
  const w = world(t);
  w.record({ local: localOf('x'), cli: 'sess-x' });
  assertNothing(w, await w.run());
  assert.deepEqual(w.sleeps(), []);
});

for (const [label, change] of [
  ['its process is alive again', (w, kq) => w.alive.add(kq.pid)],
  ['a live waiter is recorded', (w) => { w.waiter('sess-kq', 82100); w.alive.add(82100); }],
  ['a new process is recorded and alive', (w, kq) => { w.proc('sess-kq', 82200, kq.local); w.alive.add(82200); }],
  ['the owner archived it', (w, kq) => w.record({ local: kq.local, cli: 'sess-kq', isArchived: true })],
  ['the owner deleted it', (w, kq) => fs.rmSync(kq.file)],
  ['its record shows a quit cut a turn short', (w, kq) => w.record({ local: kq.local, cli: 'sess-kq', interruptedByQuitAt: T0 })],
]) {
  test(`at the second look, 60 s later, ${label}: not opened, no attempt written`, T, async (t) => {
    const w = world(t);
    const kq = w.stopped('sess-kq', 'kq');
    w.onSleep = (ms) => {
      if (ms === GAP) change(w, kq);
    };
    const result = await w.run();
    assert.deepEqual(w.sleeps(), [GAP], 'one 60 s sleep between the looks');
    assertNothing(w, result);
    assert.equal(w.state(reopenKey(kq.local)), null);
  });
}

test('the first candidate is alive again at the second look; the next candidate is opened', T, async (t) => {
  const w = world(t);
  // kq was never tried, qa was tried 2 h ago: kq is tried first.
  const kq = w.stopped('sess-kq', 'kq');
  const qa = w.stopped('sess-qa', 'qa');
  w.setState(reopenKey(qa.local), JSON.stringify({ at: T0 - 2 * HOUR }));
  w.onSleep = (ms) => {
    if (ms === GAP) w.alive.add(kq.pid);
  };
  assertOpened(w, await w.run(), qa);
  assert.equal(w.attempt(kq.local), null);
});

// ============================================================ one per pass, in order

test('two eligible chats: one open per pass; the next pass opens the other; a third opens nothing (both tried within the hour)', T, async (t) => {
  const w = world(t);
  const kq = w.stopped('sess-kq', 'kq');
  const qa = w.stopped('sess-qa', 'qa');
  const first = await w.run();
  assert.equal(w.opens().length, 1, 'one open in the first pass');
  const firstChat = first.opened?.chat;
  assert.ok(['sess-kq', 'sess-qa'].includes(firstChat), `the first pass opened one of them (${JSON.stringify(first)})`);

  w.clock += 5 * MIN;
  const second = await w.run();
  assert.equal(w.opens().length, 2, 'one more open in the second pass');
  const expected = firstChat === 'sess-kq' ? qa : kq;
  assert.deepEqual(second.opened, { chat: expected.session, local: expected.local }, 'the other chat');
  assert.deepEqual(w.opens()[1], linkOf(expected.local));

  w.clock += 5 * MIN;
  const third = await w.run();
  assert.equal(third.opened, null, 'each was tried within the hour');
  assert.equal(w.opens().length, 2);
  w.check();
});

test('candidates are tried oldest last attempt first, never tried first', T, async (t) => {
  const w = world(t);
  const a = w.stopped('sess-a', 'aa');
  const b = w.stopped('sess-b', 'bb');
  const c = w.stopped('sess-c', 'cc');
  w.setState(reopenKey(a.local), JSON.stringify({ at: T0 - 3 * HOUR }));
  w.setState(reopenKey(b.local), JSON.stringify({ at: T0 - 2 * HOUR }));
  // c never tried.
  const order = [];
  for (let i = 0; i < 3; i += 1) {
    const result = await w.run();
    order.push(result.opened?.chat ?? null);
    w.clock += 5 * MIN;
  }
  assert.deepEqual(order, ['sess-c', 'sess-a', 'sess-b']);
  assert.deepEqual(w.opens(), [linkOf(c.local), linkOf(a.local), linkOf(b.local)]);
  w.check();
});

// ============================================================ not set up

test('not set up (no ~/.heyfleet/claude-code): nothing opened, nothing made', T, async (t) => {
  const ctx = emptyHome(t, 'issue65-reopen-');
  const w = world(t); // only for its fakes and sessionsDir
  w.record({ local: localOf('kq'), cli: 'sess-kq' });
  const result = await w.run({ home: ctx.home });
  assertNothing(w, result);
  assert.equal(fs.existsSync(agentDir(ctx.home)), false, 'no folder made');
});

for (const missing of ['identity.json', 'config.json', 'store.db']) {
  test(`not set up (no ${missing}): nothing opened, and no file is made or changed there`, T, async (t) => {
    const w = world(t);
    w.stopped('sess-kq', 'kq');
    w.store.close();
    for (const suffix of ['-wal', '-shm']) fs.rmSync(storeFile(w.home) + suffix, { force: true });
    fs.rmSync(path.join(agentDir(w.home), missing));
    const before = snapshot(agentDir(w.home));
    const result = await w.run();
    assertNothing(w, result);
    assert.deepEqual(snapshot(agentDir(w.home)), before, 'the folder is as it was');
  });
}
