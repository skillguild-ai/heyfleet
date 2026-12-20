// A fake world for runPass (plugins/orca/lib/reopen.js), for the review
// round 1 tests of issue 65. Not a test file (no .test.js suffix). The same
// world as in reopen.test.js, plus a hook into every fake call (w.onCall), so
// a test can change the store, the app's records, the clock or the input time
// inside a given call, or make that call throw.
//
// Interface: work/issue-65-reopen/interface.md B1 and interface-r1.md R1-R5.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { openStore } from '../../../core/store.js';
import { setChat } from '../../../core/chats.js';
import { repoRoot } from '../../core/helpers/procs.js';
import { makeHome, storeFile } from '../../claude-code/helpers.js';

export const LIB = path.join(repoRoot, 'plugins', 'orca', 'lib', 'reopen.js');
// Loaded per test, so a missing export fails each test by name.
export const lib = () => import(pathToFileURL(LIB).href);

export const CLAUDE = 'com.anthropic.claudefordesktop';
export const CHROME = 'com.google.Chrome';
export const TERMINAL = 'com.apple.Terminal';
export const MIN = 60_000;
export const HOUR = 60 * MIN;
export const IDLE = 10 * MIN;
export const GAP = MIN;
export const RESTORE = 15_000;
export const STALE = 30_000;
export const T0 = Date.parse('2026-12-20T12:00:00.000Z');
export const SKIP = 'agent-msg reopen: skip';

export const chatKey = (chat) => `claude-code/chat/${chat}`;
export const waiterKey = (chat) => `claude-code/waiter/${chat}`;
export const reopenKey = (local) => `claude-code/reopen/${local}`;
export const linkOf = (local) => `claude://code/continue?session=${local}`;
export const localOf = (tag) => `local_${tag}-0000-4000-8000-000000000000`;

let nextPid = 83000;

export function world(t, { prefix = 'issue65-r1-' } = {}) {
  const ctx = makeHome(t, { prefix, friend: false });
  const store = openStore(storeFile(ctx.home));
  ctx.s.onCleanup(() => store.close());
  const sessionsDir = path.join(ctx.s.dir, 'sessions');

  const w = {
    ctx,
    home: ctx.home,
    store,
    sessionsDir,
    clock: T0,
    lastInput: T0 - 12 * MIN,
    screen: { running: true, hidden: true, front: CHROME },
    alive: new Set(),
    calls: [],
    logs: [],
    violations: [],
    hideBringsBack: true,
    onSleep: null, // (ms, w) => void, before the clock moves on
    // (name, w, info) => void, at the start of each fake call: name is
    // 'screen', 'idleMs', 'hide', 'activate' or 'open'; info.n is the number of
    // earlier calls of that name. It may change the world or throw.
    onCall: null,
    idle: null, // () => ms | null, in place of the clock's idle time
    openThrows: null, // an Error that open throws, after it is recorded
    atOpen: [],
    openedYet: false,
  };
  w.now = () => w.clock;
  w.state = (key) => store.getState(key);
  w.setState = (key, value) => store.setState(key, value);
  w.attempt = (local) => {
    const value = store.getState(reopenKey(local));
    return value === null ? null : JSON.parse(value);
  };
  const counts = {};
  const enter = async (name) => {
    counts[name] = (counts[name] ?? 0) + 1;
    if (w.onCall) await w.onCall(name, w, { n: counts[name] - 1 });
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
      await enter('idleMs');
      if (w.idle) return w.idle(w);
      return w.lastInput === null ? null : w.clock - w.lastInput;
    },
    async screen() {
      w.calls.push(['screen']);
      await enter('screen');
      return { ...w.screen };
    },
    async hide() {
      w.calls.push(['hide']);
      await enter('hide');
      w.screen.hidden = true;
      if (w.hideBringsBack && w.screen.front === CLAUDE) w.screen.front = w.frontBefore ?? CHROME;
    },
    async activate(bundleId) {
      w.calls.push(['activate', bundleId]);
      await enter('activate');
      if (bundleId === CLAUDE) w.violations.push('activate was called with Claude\'s own bundle id');
      if (bundleId === null || bundleId === undefined) w.violations.push(`activate was called with ${bundleId}`);
      w.screen.front = bundleId;
    },
    async open(url) {
      w.calls.push(['open', url]);
      if (!w.screen.running) w.violations.push('open was called while Claude was not running');
      const local = String(url).split('session=')[1];
      w.atOpen.push({ url, at: w.clock, attempt: local ? store.getState(reopenKey(local)) : null });
      w.openedYet = true;
      await enter('open');
      w.screen.front = CLAUDE;
      w.screen.hidden = false;
      if (w.openThrows) throw w.openThrows;
    },
    isAlive: (pid) => w.alive.has(pid),
    log: (line) => w.logs.push(line),
  };
  // Runs one pass. Resolves { result } or { error } (a rejection), so a test
  // can accept either where the interface allows both.
  w.settle = async (extra = {}) => {
    const { runPass } = await lib();
    try {
      return { result: await runPass({ home: w.home, sessionsDir, ...w.fakes, ...extra }) };
    } catch (error) {
      return { error };
    }
  };
  w.run = async (extra = {}) => {
    const out = await w.settle(extra);
    if (out.error) throw out.error;
    return out.result;
  };

  w.hold = (session, bot, name = 'home') => setChat(store, { chat: session, bot, name });
  w.proc = (session, pid, local) => store.setState(chatKey(session), JSON.stringify({ pid, local }));
  w.waiter = (session, pid) => store.setState(waiterKey(session), JSON.stringify({ pid }));
  w.recordPath = (local, { account = 'acct-1', org = 'org-1' } = {}) => path.join(sessionsDir, account, org, `${local}.json`);
  // The app's record of a chat; isArchived is false unless given (given as
  // undefined, the field is left out).
  w.record = ({ local, cli, account = 'acct-1', org = 'org-1', file, raw, ...extra }) => {
    const dir = path.join(sessionsDir, account, org);
    fs.mkdirSync(dir, { recursive: true });
    const name = file ?? `${local}.json`;
    const text = raw ?? JSON.stringify({ sessionId: local, cliSessionId: cli, isArchived: false, ...extra }, null, 2);
    fs.writeFileSync(path.join(dir, name), text);
    return path.join(dir, name);
  };
  w.stopped = (session, bot, { name = 'home', local = localOf(session), recordedLocal = local, pid = (nextPid += 1), record = {} } = {}) => {
    w.hold(session, bot, name);
    w.proc(session, pid, recordedLocal);
    const file = record === null ? null : w.record({ local, cli: session, ...record });
    return { session, local, pid, file };
  };

  w.opens = () => w.calls.filter((c) => c[0] === 'open').map((c) => c[1]);
  w.named = (name) => w.calls.filter((c) => c[0] === name);
  w.callsAfterOpen = () => {
    const i = w.calls.findIndex((c) => c[0] === 'open');
    return i < 0 ? [] : w.calls.slice(i + 1);
  };
  w.check = () => assert.deepEqual(w.violations, [], 'no forbidden call');
  return w;
}

export function assertNothing(w, result, what = 'nothing opened') {
  assert.equal(result?.opened, null, `${what}: result.opened is null`);
  assert.deepEqual(w.opens(), [], `${what}: open never called`);
  assert.deepEqual(w.named('hide'), [], `${what}: hide never called`);
  assert.deepEqual(w.named('activate'), [], `${what}: activate never called`);
  w.check();
}

export function assertOpened(w, result, chat) {
  assert.deepEqual(result?.opened, { chat: chat.session, local: chat.local }, 'result.opened names the chat and its local id');
  assert.deepEqual(w.opens(), [linkOf(chat.local)], 'one open, with exactly the continue link');
  w.check();
}
