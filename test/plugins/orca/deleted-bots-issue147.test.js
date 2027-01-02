// Tests of the names of a deleted bot: a named chat of an Orca bot is a route only
// while its bot is in Orca's list. plugins/orca/lib/bots.js GONE_AFTER_LISTS,
// botWatch, syncHomes; lib/waker.js startWaker({ gone }); bin/mailroom.js
// startOrcaMailroom({ botsEveryMs, goneAfterLists }).
//
// Requirement: a chat of a deleted Orca bot does not keep the notices for
//   its name:
//   - gone(bot, setAt) is true only when the bot was in none of the last
//     goneAfterLists good lists, that many were seen, and the chat took its
//     name before the oldest of them was asked for;
//   - a bot home that Orca lists counts as listed, also when its bot.json
//     cannot be read;
//   - a failed list counts for nothing and changes no row, and the last good
//     list stays in use;
//   - a named chat of a bot that is listed stays, open or closed.
// Spec: openspec/specs/harness-plugins/spec.md "Orca plugin is Orca's mailroom" (only a
//   bot that Orca lists as a bot home counts as an Orca bot; a name that is no
//   Orca bot goes to the fallback's Home Chat).
//
// The mailroom tests count lists, not time: Orca's answer to each `worktree
// ps` is chosen by its number, and the rows of `chats` are read each time
// Orca is asked. So a slow machine changes nothing in what they see. Google is
// the in-memory fake; a send runs a fake orca in a terminal stand-in.

process.env.TZ = 'UTC';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
// As namespaces, so a missing export fails its own tests and not the file.
import * as botsLib from '../../../plugins/orca/lib/bots.js';
import { startWaker } from '../../../plugins/orca/lib/waker.js';
import { startOrcaMailroom } from '../../../plugins/orca/bin/mailroom.js';
import { setChat, chatIdentity } from '../../../core/chats.js';
import { openStore } from '../../../core/store.js';
import { idText } from '../../../core/friends.js';
import { LAST_MAIL, split } from '../../core/helpers/answers.js';
import { scratch } from '../../core/helpers/procs.js';
import { certs, MINUTE } from '../../core/helpers/messages.js';
import { fakeGoogle } from '../../core/helpers/google.js';
import { heldClock } from '../../core/fixtures/held-clock.js';
import { watch, pullsOut } from '../../core/fixtures/held-watch.js';
import {
  A, T0, HOUR, notice, KQ_ID, HELPER_ID, OPS_ID, HOME_S, OWN_S, OWN2_S, WORKER_S, HELPER_S, UNKNOWN_S, FAST, TOKENS,
  makeBotFolder, botPath, psOf, botHome, ownChat, fakeOrcaBin, orcaStore, writeOrcaIdentity,
  messageState, leaseHolder, sendLineArgs,
} from './helpers.js';

const { syncHomes } = botsLib;
const GONE_ID = OPS_ID; // the Orca id the bot "gone" had
const GONE_S = UNKNOWN_S; // the Orca chat id that holds gone/review
const LATE_S = WORKER_S; // another chat id, for a name taken later

function botWatch(options) {
  assert.equal(typeof botsLib.botWatch, 'function', 'bots.js exports botWatch');
  return options === undefined ? botsLib.botWatch() : botsLib.botWatch(options);
}

const chatRows = (store) =>
  store.db.prepare('SELECT chat_id, bot, name FROM chats ORDER BY chat_id').all().map((r) => ({ ...r }));

// ------------------------------------------------------------ botWatch

// A home with bot folders on disk; list(names) is a good answer that lists them.
function listsIn(t, names = ['kq', 'gone']) {
  const s = scratch(t, 'issue147-watch-');
  const home = path.join(s.dir, 'home');
  for (const name of names) makeBotFolder(home, name, name === 'kq' ? KQ_ID : GONE_ID);
  const list = (listed) => psOf(listed.map((name) => botHome(botPath(home, name), name)));
  return { home, list };
}

test('GONE_AFTER_LISTS is 21: 21 lists 30 s apart span at least 10 minutes', () => {
  assert.equal(botsLib.GONE_AFTER_LISTS, 21);
});

test('botWatch: a bot that leaves the list is gone after goneAfterLists good lists without it, not one before; a listed bot is never gone', (t) => {
  const { home, list } = listsIn(t);
  const watch = botWatch({ goneAfterLists: 3 });
  assert.equal(watch.gone('gone', 0), false, 'no list seen yet');
  watch.saw({ ps: list(['kq', 'gone']), home, at: 1000 });
  assert.equal(watch.gone('gone', 0), false, 'listed');
  watch.saw({ ps: list(['kq']), home, at: 2000 });
  assert.equal(watch.gone('gone', 0), false, 'one list without it');
  watch.saw({ ps: list(['kq']), home, at: 3000 });
  assert.equal(watch.gone('gone', 0), false, 'two lists without it');
  watch.saw({ ps: list(['kq']), home, at: 4000 });
  assert.equal(watch.gone('gone', 0), true, 'three lists without it');
  assert.equal(watch.gone('kq', 0), false, 'kq was listed each time');
  watch.saw({ ps: list(['kq']), home, at: 5000 });
  assert.equal(watch.gone('gone', 0), true, 'and it stays gone');
});

test('botWatch: a bot that was never listed is gone only once goneAfterLists good lists were seen', (t) => {
  const { home, list } = listsIn(t);
  const watch = botWatch({ goneAfterLists: 3 });
  for (const [at, expected] of [[1000, false], [2000, false], [3000, true]]) {
    watch.saw({ ps: list(['kq']), home, at });
    assert.equal(watch.gone('gone', 0), expected, `after the list at ${at}`);
  }
});

test('botWatch: a bot that comes back starts again from zero', (t) => {
  const { home, list } = listsIn(t);
  const watch = botWatch({ goneAfterLists: 3 });
  let at = 0;
  const see = (names) => watch.saw({ ps: list(names), home, at: (at += 1000) });
  for (let round = 0; round < 3; round += 1) {
    see(['kq', 'gone']);
    see(['kq']);
    see(['kq']);
    assert.equal(watch.gone('gone', 0), false, `round ${round + 1}: two lists without it since it was back`);
  }
  see(['kq']);
  assert.equal(watch.gone('gone', 0), true, 'three in a row');
  see(['kq', 'gone']);
  assert.equal(watch.gone('gone', 0), false, 'also after it was gone, it is back at once');
});

test('botWatch: only lists asked for after the name was taken count: a name taken at or after the time of the oldest of the last goneAfterLists lists is kept', (t) => {
  const { home, list } = listsIn(t);
  const watch = botWatch({ goneAfterLists: 3 });
  for (const at of [1000, 2000, 3000, 4000, 5000]) watch.saw({ ps: list(['kq']), home, at });
  // The last three lists: 3000, 4000 and 5000.
  assert.equal(watch.gone('gone', 2999), true, 'taken before the oldest of them was asked for');
  assert.equal(watch.gone('gone', 3000), false, 'taken at that time');
  assert.equal(watch.gone('gone', 4500), false, 'taken between two of them');
  assert.equal(watch.gone('gone', 5000), false, 'taken at the time of the newest');
  assert.equal(watch.gone('gone', 5500), false, 'taken after all of them');
  watch.saw({ ps: list(['kq']), home, at: 6000 });
  assert.equal(watch.gone('gone', 3000), true, 'one list later, three were asked for after 3000');
  assert.equal(watch.gone('gone', 4000), false, 'and only two after 4000');
});

test('botWatch: after many lists, the chat of a new bot keeps its name over short lists until 21 were asked for after it took it', (t) => {
  const { home, list } = listsIn(t);
  const watch = botWatch();
  let at = 0;
  const see = (names) => watch.saw({ ps: list(names), home, at: (at += 30_000) });
  for (let n = 0; n < 40; n += 1) see(['kq']);
  const setAt = at + 10_000;
  assert.equal(watch.gone('gone', setAt), false, 'just taken');
  for (let n = 1; n <= 20; n += 1) {
    see(['kq']);
    assert.equal(watch.gone('gone', setAt), false, `after ${n} short lists`);
  }
  see(['kq']);
  assert.equal(watch.gone('gone', setAt), true, 'after 21');
});

test('botWatch: a bot that came back after a long time, whose chat then took its name, is not gone by one short list; the count runs from the last list with it', (t) => {
  const { home, list } = listsIn(t);
  const watch = botWatch({ goneAfterLists: 3 });
  let at = 0;
  const see = (names) => watch.saw({ ps: list(names), home, at: (at += 1000) });
  see(['kq', 'gone']);
  for (let n = 0; n < 10; n += 1) see(['kq']);
  const setAt = at + 500;
  see(['kq']);
  assert.equal(watch.gone('gone', setAt), false, 'one short list');
  see(['kq', 'gone']);
  see(['kq']);
  see(['kq']);
  assert.equal(watch.gone('gone', setAt), false, 'two lists without it since it was listed');
  see(['kq']);
  assert.equal(watch.gone('gone', setAt), true, 'three');
});

test('botWatch: a bot home that Orca lists counts as listed though its bot.json is broken, has no id or is missing', (t) => {
  for (const [what, botJson] of [['broken', '{ "id": "0b5e'], ['no id', { name: 'gone' }], ['missing', null]]) {
    const { home, list } = listsIn(t, ['kq']);
    makeBotFolder(home, 'gone', GONE_ID, { botJson });
    const watch = botWatch({ goneAfterLists: 2 });
    for (let at = 1000; at <= 6000; at += 1000) watch.saw({ ps: list(['kq', 'gone']), home, at });
    assert.equal(watch.gone('gone', 0), false, `bot.json ${what}`);
  }
});

test('botWatch: only a bot home at ~/.orca/bots/<name> counts as listed', (t) => {
  const { home } = listsIn(t);
  const watch = botWatch({ goneAfterLists: 2 });
  const ps = psOf([
    botHome(botPath(home, 'kq'), 'kq'),
    { path: botPath(home, 'gone'), botHome: false, bot: 'gone', agents: [] },
    botHome(path.join(home, 'elsewhere', 'gone'), 'gone'),
  ]);
  for (const at of [1000, 2000]) watch.saw({ ps, home, at });
  assert.equal(watch.gone('gone', 0), true);
  assert.equal(watch.gone('kq', 0), false);
});

test('botWatch: with no option it takes 21 lists', (t) => {
  const { home, list } = listsIn(t);
  const watch = botWatch();
  for (let n = 1; n <= 21; n += 1) {
    assert.equal(watch.gone('gone', 0), false, `after ${n - 1} lists`);
    watch.saw({ ps: list(['kq']), home, at: n * 30_000 });
  }
  assert.equal(watch.gone('gone', 0), true, 'after 21 lists');
});

// ------------------------------------------------------------ syncHomes

function storeIn(t) {
  const s = scratch(t, 'issue147-sync-');
  const store = openStore(path.join(s.dir, 'store.db'));
  s.onCleanup(() => store.close());
  syncHomes(store, [{ name: 'kq' }, { name: 'gone' }]);
  setChat(store, { chat: OWN_S, bot: 'kq', name: 'review', now: 1111 });
  setChat(store, { chat: GONE_S, bot: 'gone', name: 'review', now: 2222 });
  setChat(store, { chat: LATE_S, bot: 'gone', name: 'late', now: 3333 });
  return store;
}

test('syncHomes removes exactly the named chats for which gone(bot, set_at) is true, and the homes as before', (t) => {
  const store = storeIn(t);
  syncHomes(store, [{ name: 'kq' }], { gone: (bot, setAt) => bot === 'gone' && setAt < 3000 });
  assert.deepEqual(chatRows(store), [
    { chat_id: OWN_S, bot: 'kq', name: 'review' },
    { chat_id: LATE_S, bot: 'gone', name: 'late' },
    { chat_id: 'orca-home:kq', bot: 'kq', name: 'home' },
  ].sort((a, b) => (a.chat_id < b.chat_id ? -1 : 1)));
});

test('syncHomes with a gone that says yes to all keeps the home of each bot given', (t) => {
  const store = storeIn(t);
  syncHomes(store, [{ name: 'kq' }], { gone: () => true });
  assert.deepEqual(chatRows(store), [{ chat_id: 'orca-home:kq', bot: 'kq', name: 'home' }]);
});

test('syncHomes with no gone, or one that says no, keeps every named chat', (t) => {
  for (const options of [undefined, {}, { gone: () => false }]) {
    const store = storeIn(t);
    if (options === undefined) syncHomes(store, [{ name: 'kq' }]);
    else syncHomes(store, [{ name: 'kq' }], options);
    assert.deepEqual(chatRows(store).map((r) => r.chat_id).sort(), [OWN_S, GONE_S, LATE_S, 'orca-home:kq'].sort());
  }
});

// ------------------------------------------------------------ startWaker

test('startWaker gives gone to its home sync: the chat of a deleted bot loses its name, and its waiting notice goes to the fallback\'s Home Chat', { timeout: 30_000 }, async (t) => {
  const s = scratch(t, 'issue147-waker-');
  const clock = heldClock(t, T0);
  const home = path.join(s.dir, 'home');
  const base = T0 - MINUTE;
  const ctx = orcaStore(s, home, { base });
  const bots = new Map([
    ['kq', makeBotFolder(home, 'kq', KQ_ID)],
    ['shop-helper', makeBotFolder(home, 'shop-helper', HELPER_ID)],
  ]);
  setChat(ctx.store, { chat: GONE_S, bot: 'gone', name: 'review', now: base });
  setChat(ctx.store, { chat: OWN_S, bot: 'kq', name: 'review', now: base });
  const [made] = await ctx.seed([{ n: 1, toBot: 'gone', toChat: 'review', wake: true, body: 'for gone' }], { now: base + 1000 });
  const calls = [];
  const waker = startWaker({
    store: ctx.store,
    lease: ctx.lease,
    deliver: async (args) => {
      calls.push(args);
      return { outcome: 'delivered', messageId: 'orca-1' };
    },
    getBots: async () => bots,
    gone: (bot) => bot === 'gone',
    everyMs: 10,
    fallback: 'shop-helper',
    log: () => {},
  });
  let stoppedCleanly = false;
  s.onCleanup(async () => {
    if (!stoppedCleanly) await clock.finish(waker.stop(), 'waker.stop()');
  });
  await clock.until(() => messageState(ctx.store, made.id) === 'read', 'the notice for gone/review to be delivered', 8000);
  assert.equal(chatIdentity(ctx.store, GONE_S), null, 'the row of gone/review went');
  assert.deepEqual(chatIdentity(ctx.store, OWN_S), { bot: 'kq', name: 'review' }, 'kq/review stays');
  assert.deepEqual(calls.map((c) => [c.botId, c.chatId]), [[HELPER_ID, null]], 'once, to the Home Chat of the fallback');

  const callsBeforeStop = calls.length;
  await clock.finish(waker.stop(), 'waker.stop()');
  stoppedCleanly = true;
  await clock.runDue();
  await watch(clock, 10, () => {
    assert.equal(calls.length, callsBeforeStop, 'no late wake after waker.stop()');
  });
});

// ------------------------------------------------------------ the whole mailroom

const THROWS = new Error('orca: not running');

// Runs each deliverMail send line in a real shell in its own process group,
// passing its values as positional parameters of a fixed script (helpers
// sendLineArgs) and refusing any other line, and tracks in-flight child exit
// promises so the held clock pauses while an OS shell child finishes writing
// mail.exit (2027-01-02).
function trackedTerminals() {
  const opened = [];
  const closed = [];
  const procs = new Map();
  const inFlight = new Set();
  let n = 0;
  const killGroup = async (proc) => {
    if (proc.pid && proc.exitCode === null && proc.signalCode === null) {
      try {
        process.kill(-proc.pid, 'SIGKILL');
      } catch {
        // already gone
      }
    }
    if (inFlight.has(proc.exited)) {
      await proc.exited;
    }
  };
  const drain = async () => {
    for (;;) {
      const active = [...procs.values()].filter(
        (proc) => (proc.exitCode === null && proc.signalCode === null) || inFlight.has(proc.exited),
      );
      if (active.length === 0) break;
      await Promise.all(active.map((proc) => killGroup(proc)));
    }
  };
  return {
    opened,
    closed,
    drain,
    hasInFlight: () => inFlight.size > 0,
    async waitInFlight() {
      while (inFlight.size > 0) await Promise.all([...inFlight]);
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
      const exited = new Promise((resolve) => {
        const finish = () => {
          inFlight.delete(exited);
          resolve();
        };
        proc.once('exit', finish);
        proc.once('error', finish);
      });
      proc.exited = exited;
      inFlight.add(exited);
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

// Abortable wait on the held clock (never calls clock.advance re-entrantly).
function clockDelay(ms, signal) {
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason ?? new Error('aborted'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

// A mailroom over a home whose folders are kq, shop-helper (the fallback) and
// gone; the named chats kq/review, kq/old and gone/review hold their names since
// before it starts. answer(i) is Orca's answer to the i-th `worktree ps`
// (0, 1, …); an Error is thrown. seen[i] is the set of chat ids in `chats` when
// Orca was asked for the i-th time, so after the i answers before it.
async function mailroom(t, { answer, goneAfterLists = 3, seed = [], goneBotJson } = {}) {
  const term = trackedTerminals();
  const s = scratch(t, 'issue147-mailroom-');
  const clock = heldClock(t, T0);
  const home = path.join(s.dir, 'home');
  const base = T0 - MINUTE;
  const ctx = orcaStore(s, home, { base, identity: true });
  // Drain terminals after running.stop(), post-stop assertions, and check.close(),
  // but before ctx.lease.release(), ctx.store.close(), and scratch rmSync (2027-01-01).
  s.onCleanup(() => term.drain());
  writeOrcaIdentity(home, { config: { fallback: 'shop-helper' } });
  const kq = makeBotFolder(home, 'kq', KQ_ID);
  const helper = makeBotFolder(home, 'shop-helper', HELPER_ID);
  const gone = makeBotFolder(home, 'gone', GONE_ID, { botJson: goneBotJson });
  setChat(ctx.store, { chat: OWN_S, bot: 'kq', name: 'review', now: base }); // open: Orca shows it
  setChat(ctx.store, { chat: OWN2_S, bot: 'kq', name: 'old', now: base }); // closed: Orca shows it nowhere
  setChat(ctx.store, { chat: GONE_S, bot: 'gone', name: 'review', now: base });
  const made = seed.length ? await ctx.seed(seed, { now: base + 1000 }) : [];
  ctx.lease.release();

  const rows = [botHome(kq.path, 'kq', [ownChat(HOME_S), ownChat(OWN_S)]), botHome(helper.path, 'Shop Helper', [ownChat(HELPER_S)])];
  const lists = {
    without: psOf(rows),
    with: psOf([...rows, botHome(gone.path, 'gone', [ownChat(GONE_S)])]),
  };
  const check = openStore(ctx.file);
  s.onCleanup(() => check.close());
  const seen = [];
  const orca = async (args, { signal } = {}) => {
    assert.deepEqual(args.filter((a) => a !== '--json'), ['worktree', 'ps'], 'only lookups of the list');
    const i = seen.length;
    seen.push(new Set(chatRows(check).map((r) => r.chat_id)));
    // From the second answer on the mailroom holds the lease, so its rounds write.
    // Honor abort so shutdown settles cleanly even when the lease is unavailable.
    if (i === 1) {
      while (leaseHolder(check) === null) {
        signal?.throwIfAborted();
        await clockDelay(20, signal);
      }
    }
    const given = await answer(i, { store: check, lists, signal });
    if (given instanceof Error) throw given;
    return structuredClone(given);
  };
  const orcaBin = fakeOrcaBin(path.join(s.dir, 'fake-orca'), { stdout: JSON.stringify({ ok: true, result: { messageId: 'orca-mail-1' } }) + '\n' });
  const google = fakeGoogle({ emptyWaitMs: 20 });
  google.addSubscription(`inbox-${idText(A.id)}`);
  google.addSubscription(`dir-${idText(A.id)}`);
  const pubsub = google.client('orca');
  const outPulls = pullsOut(pubsub, 20);
  const errors = [];
  const running = await startOrcaMailroom({
    home, orcaBin: orcaBin.bin, orca, openTerminal: term.openTerminal, closeTerminal: term.closeTerminal,
    pubsub, tokens: TOKENS, certs, mailroom: { ...FAST, onError: (e) => errors.push(e.message) },
    wakeEveryMs: 10, botsEveryMs: 10, goneAfterLists, log: () => {},
  });
  let stoppedCleanly = false;
  // Failure-only cleanup: release and close the mailroom lease/store only if
  // normal stop() failed, so clean passes never mask a product close bug.
  s.onCleanup(() => {
    if (stoppedCleanly) return;
    try { running.mailroom?.lease?.release?.(); } catch {}
    try { running.mailroom?.lease?.store?.close?.(); } catch {}
  });
  // Normal stop (runs before failure-only cleanup, check.close(), and rmSync).
  s.onCleanup(async () => {
    const openedBefore = term.opened.length;
    const seenBefore = seen.length;
    const pullsBefore = pubsub.calls.length;
    const waitMs = Math.max(20, outPulls()) + 50;
    const assertNoLateCalls = (cause) => {
      try {
        assert.equal(term.opened.length, openedBefore, 'no late terminal open after stop');
        assert.equal(seen.length, seenBefore, 'no late Orca list lookup after stop');
        assert.equal(pubsub.calls.length, pullsBefore, 'no late Pub/Sub call after stop');
      } catch (assertionErr) {
        if (cause === undefined) throw assertionErr;
        Object.defineProperty(assertionErr, 'cause', {
          value: cause,
          writable: true,
          enumerable: false,
          configurable: true,
        });
        throw assertionErr;
      }
    };
    try {
      await clock.finish(running.stop(), 'running.stop()', waitMs);
    } catch (err) {
      // Check recorded calls even when stop() rejects, preserving err as cause (2027-01-01).
      assertNoLateCalls(err);
      throw err;
    }
    stoppedCleanly = true;
    await clock.runDue();
    await watch(clock, 20, () => assertNoLateCalls());
  });

  // Drives the held clock until done() holds, pausing the clock whenever a
  // real OS shell child spawned by openTerminal is finishing.
  const waitUntil = async (done, what, limitMs = 20_000) => {
    await clock.runDue();
    for (let i = 0; i < limitMs && !done(); i += 1) {
      if (term.hasInFlight()) {
        await term.waitInFlight();
        await clock.runDue();
        if (done()) return;
      }
      await clock.advance(1);
    }
    if (term.hasInFlight()) {
      await term.waitInFlight();
      await clock.runDue();
    }
    assert.ok(done(), `${what}: not within ${limitMs} ms of the test's clock`);
  };

  return {
    check,
    seen,
    made,
    term,
    orcaBin,
    errors,
    gonePath: gone.path,
    holds: (chat) => chatIdentity(check, chat) !== null,
    waitUntil,
    asked: (n) => waitUntil(() => seen.length >= n, `Orca to be asked for its list ${n} times`),
    untilGone: () => waitUntil(() => chatIdentity(check, GONE_S) === null, 'the row of gone/review to go', 8000),
    async publish({ n, ...rest }) {
      const now = Date.now();
      const m = notice({ n, wake: true, created: now - 1000, expires: now + HOUR, ...rest });
      await google.client('sender').publish('messages', [{ data: m.pulled.data, attributes: m.pulled.attributes }]);
      return m.idHex;
    },
  };
}

const posix = { skip: process.platform === 'win32' ? 'the fake orca is a shell script' : false, timeout: 60_000 };

// The mail of the i-th terminal: which bot, and whether it names a chat.
const mailTo = (opened) => ({ bot: opened.command.match(/--to bot:(\S+)/)?.[1], chat: opened.command.match(/--chat (\S+)/)?.[1] ?? null });

test('a bot leaves Orca\'s list for good: the row of gone/review goes, a notice to gone/review reaches the fallback\'s Home Chat, and the chats of kq stay, open or closed', posix, async (t) => {
  const w = await mailroom(t, { answer: (i, { lists }) => (i === 0 ? lists.with : lists.without) });
  await w.untilGone();
  // Lists 1, 2 and 3 were without it: before the third, the row was there.
  for (const i of [0, 1, 2, 3]) assert.ok(w.seen[i].has(GONE_S), `after ${i} answers the row is still there`);
  const id = await w.publish({ n: 1, toBot: 'gone', toChat: 'review', body: 'the build is done' });
  await w.waitUntil(() => messageState(w.check, id) === 'read', 'the notice for gone/review to be delivered', 15_000);
  assert.deepEqual(w.term.opened.map(mailTo), [{ bot: HELPER_ID, chat: null }], 'one mail, to the Home Chat of the fallback');
  assert.equal(split(w.orcaBin.body(), LAST_MAIL).text, 'the build is done', 'with the text of the notice');
  assert.ok(w.holds(OWN_S), 'the open chat kq/review keeps its name');
  assert.ok(w.holds(OWN2_S), 'the closed chat kq/old keeps its name');
  assert.deepEqual(w.errors, []);
});

test('a notice that already waits for gone/review reaches the fallback once the row goes', posix, async (t) => {
  const w = await mailroom(t, {
    answer: (i, { lists }) => lists.without,
    seed: [{ n: 1, toBot: 'gone', toChat: 'review', wake: true, body: 'it waited' }],
  });
  const [made] = w.made;
  await w.waitUntil(() => messageState(w.check, made.id) === 'read', 'the waiting notice to be delivered', 10_000);
  assert.deepEqual(w.term.opened.map(mailTo), [{ bot: HELPER_ID, chat: null }], 'one mail, to the Home Chat of the fallback');
  assert.equal(split(w.orcaBin.body(), LAST_MAIL).text, 'it waited');
  assert.equal(w.holds(GONE_S), false);
});

test('a bot missing from fewer lists that comes back keeps its row, and the count starts again from zero', posix, async (t) => {
  // Two lists without it, twice, each time back; then gone for good.
  const script = ['with', 'without', 'without', 'with', 'without', 'without', 'with'];
  const w = await mailroom(t, { answer: (i, { lists }) => lists[script[i] ?? 'without'] });
  await w.untilGone();
  await w.asked(script.length + 3);
  for (let i = 0; i < script.length + 3; i += 1) assert.ok(w.seen[i].has(GONE_S), `after ${i} answers the row is still there`);
});

test('failed lists count for nothing and change no row: only good lists without the bot make it gone', posix, async (t) => {
  const FAILED = [
    THROWS,
    { ok: false, error: { code: 'runtime_unavailable', message: 'Orca is not running' } },
    { ok: true, result: {} },
    { ok: true, result: { worktrees: null } },
    { ok: true },
    { result: { worktrees: [] } },
    null,
  ];
  // Good lists: 0 (with it), then three without it, with every failure in between.
  const script = ['with', ...FAILED, ...FAILED, 'without', ...FAILED, 'without', ...FAILED, 'without'];
  const w = await mailroom(t, { answer: (i, { lists }) => (typeof script[i] === 'string' ? lists[script[i]] : i < script.length ? script[i] : lists.without) });
  await w.asked(script.length);
  for (let i = 0; i < script.length; i += 1) assert.ok(w.seen[i].has(GONE_S), `after ${i} answers (the last: ${JSON.stringify(script[i - 1]) ?? 'an error'}) gone/review keeps its row`);
  // The last good list stays in use: kq's home row, once there, never goes.
  const first = w.seen.findIndex((ids) => ids.has('orca-home:kq'));
  assert.ok(first >= 0 && first < script.length - 8, `set-up: the home of kq is held during the failures (from ask ${first})`);
  for (let i = first; i < script.length; i += 1) assert.ok(w.seen[i].has('orca-home:kq'), `after ${i} answers kq/home is still held`);
  assert.deepEqual(w.errors, []);
  await w.untilGone();
});

test('a bot.json that cannot be read for many lists, while Orca lists the bot home: the row stays; it goes when Orca no longer lists it', posix, async (t) => {
  let listed = true;
  const w = await mailroom(t, { goneBotJson: '{ "id": "0b5e', answer: (i, { lists }) => (listed ? lists.with : lists.without) });
  await w.asked(w.seen.length + 6);
  fs.rmSync(path.join(w.gonePath, 'bot.json'));
  await w.asked(w.seen.length + 6);
  assert.ok(w.holds(GONE_S), 'after many lists the row is still there');
  listed = false;
  await w.untilGone();
});

// The chat LATE_S takes gone/late while Orca is asked for list number TAKEN, so
// after that list was asked for and before the next one is.
const takesLateAt = (TAKEN, script = []) => async (i, { store, lists, signal }) => {
  if (i === TAKEN) {
    setChat(store, { chat: LATE_S, bot: 'gone', name: 'late' });
    await clockDelay(20, signal); // so a time taken after the answer would be later
  }
  return lists[script[i - TAKEN] ?? 'without'];
};
const TAKEN = 8; // well after the first three lists

test('a chat that takes the name of a deleted bot while Orca is asked keeps it until goneAfterLists lists were asked for after that', posix, async (t) => {
  const w = await mailroom(t, { answer: takesLateAt(TAKEN) });
  await w.asked(TAKEN + 4);
  assert.equal(w.seen[TAKEN].has(GONE_S), false, 'set-up: the older chat of the bot has lost its name already');
  // Lists TAKEN + 1, + 2 and + 3 were asked for after it; list TAKEN before.
  for (let i = TAKEN + 1; i <= TAKEN + 3; i += 1) assert.ok(w.seen[i].has(LATE_S), `after ${i - TAKEN - 1} lists asked for since, it keeps its name`);
  await w.waitUntil(() => !w.holds(LATE_S), 'the third of those lists to take the name', 8000);
});

test('the chat of a new bot takes its name after many lists without that bot: short lists do not take it, and once the bot is listed the count starts again', posix, async (t) => {
  const script = ['without', 'without', 'with', 'without', 'without', 'with'];
  const w = await mailroom(t, { answer: takesLateAt(TAKEN, script) });
  await w.asked(TAKEN + script.length + 3);
  assert.equal(w.seen[TAKEN].has(GONE_S), false, 'set-up: a chat with an older name of that bot has lost it');
  for (let i = TAKEN + 1; i < TAKEN + script.length + 3; i += 1) assert.ok(w.seen[i].has(LATE_S), `after ${i} answers gone/late keeps its name`);
  await w.waitUntil(() => !w.holds(LATE_S), 'three lists in a row without the bot to take the name', 8000);
});
