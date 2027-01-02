// Tests for the Orca plugin's wake: plugins/orca/lib/waker.js
// CHANNEL, wakeDue, startWaker.
// Requirement:
//   - a notice routed to a bot's home goes to its Home Chat (deliver with
//     chatId null); claims and attempts for home are keyed orca-home:<bot>;
//     a notice for a name that is no Orca bot goes to the fallback's home;
//   - each current notice, one for information too (sent with fyi, stored with
//     wake: false), is delivered once to the chat the routing
//     picks, with the inbox wrapping of that notice as text;
//   - delivered -> read; refused or failed -> unread, claim released;
//     uncertain -> unread, claim kept, one log line; never twice to the same
//     chat (attempts per message, chat and channel);
//   - never expired or non-friend notices; nothing without the
//     lease; a named chat of a bot that is no Orca bot: failed,
//     released, unread. startWaker runs syncHomes and wakeDue each round.
// Spec: openspec/specs/harness-plugins/spec.md "Orca plugin is Orca's mailroom"
//   (scenarios "Notice to an Orca bot", "Notice to a named Orca chat", "Orca
//   mail refused", "Orca send result unreadable"); openspec/specs/message-delivery
//   "Routing on the receiving side"; docs/design.md the normative rules under the
//   wake table.
//
// Time (2027-01-01): the startWaker test runs on its own mock clock (Date,
// setTimeout, setInterval and performance.now synced into builtin ESM exports)
// and holds the first delivery open with an explicit gate promise instead of
// sleeping, so overlap and post-stop absence are checked deterministically.
//
// Notices are stored through receiveBatch in a real store (helpers
// orcaStore); home rows are written with core setChat (helpers holdHome), as
// syncHomes leaves them; deliver is a stand-in that records its calls. The
// expected text comes from core's wrapNotice over core's listUnread, the
// existing inbox wrapping.

process.env.TZ = 'UTC'; // the inbox wrapper prints the local time

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { performance } from 'node:perf_hooks';
import { CHANNEL, wakeDue, startWaker } from '../../../plugins/orca/lib/waker.js';
import { wrapNotice } from '../../../core/tools.js';
import { setChat, chatIdentity } from '../../../core/chats.js';
import { listUnread, attemptCount } from '../../../core/notices.js';
import { readAll } from '../../core/helpers/read-all.js';
import { LAST_MAIL, CLOSE, split } from '../../core/helpers/answers.js';
import { removeFriend } from '../../../core/friends.js';
import { Lease } from '../../../core/lease.js';
import { scratch } from '../../core/helpers/procs.js';
import { C, T0, MINUTE, HOUR } from '../../core/helpers/messages.js';
import {
  KQ_ID, HELPER_ID, OPS_ID, KX_ID, OWN_S, OWN2_S, WRAP,
  orcaStore, holdHome, announcedRows, messageState,
} from './helpers.js';

const NOW = T0 + 5 * MINUTE; // after the seeded notices arrived, before they expire
const REVIEW = OWN_S; // the Orca chat id that holds kq/review
const GONE = OWN2_S; // the Orca chat id that holds gone/review (no Orca bot "gone")
const START = new Date(2026, 11, 31, 12, 0, 0, 0).getTime();
const STOP_LIMIT_MS = 15_000;

const realSetImmediate = setImmediate;
const turn = () => new Promise((resolve) => realSetImmediate(resolve));
const TURNS = 6;

const formatReason = (reason) => (reason instanceof Error ? reason.stack ?? reason.message : String(reason));
const failWithReason = (what, reason) => {
  assert.fail(`${what} rejected: ${formatReason(reason)}`);
};

function ownClock(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: START });
  const perfNow = t.mock.method(performance, 'now', () => Date.now() - START);
  syncBuiltinESMExports();
  t.after(() => {
    perfNow.mock.restore();
    t.mock.timers.reset();
    syncBuiltinESMExports();
  });
  const clock = {
    async settle() {
      for (let i = 0; i < TURNS; i += 1) await turn();
    },
    async tick(ms) {
      t.mock.timers.tick(ms);
      await clock.settle();
    },
    async advance(totalMs, { stepMs = 10 } = {}) {
      await clock.settle();
      let moved = 0;
      while (moved < totalMs) {
        const step = Math.min(stepMs, totalMs - moved);
        moved += step;
        await clock.tick(step);
      }
    },
    async until(done, limitMs, { stepMs = 10 } = {}) {
      await clock.settle();
      let moved = 0;
      while (!done() && moved < limitMs) {
        const step = Math.min(stepMs, limitMs - moved);
        moved += step;
        await clock.tick(step);
      }
      return Boolean(done());
    },
    async runDue(action, what, limitMs = STOP_LIMIT_MS) {
      const outcome = { settled: false, rejected: false, reason: undefined };
      let promise;
      try {
        promise = typeof action === 'function' ? action() : action;
      } catch (reason) {
        outcome.settled = true;
        outcome.rejected = true;
        outcome.reason = reason;
      }
      if (!outcome.settled) {
        Promise.resolve(promise).then(
          () => { outcome.settled = true; },
          (reason) => {
            outcome.settled = true;
            outcome.rejected = true;
            outcome.reason = reason;
          },
        );
        const finished = await clock.until(() => outcome.settled, limitMs, { stepMs: 10 });
        assert.equal(finished, true, `${what} did not finish within ${limitMs} ms`);
      }
      if (outcome.rejected) failWithReason(what, outcome.reason);
    },
  };
  return clock;
}

const bot = (name, id) => ({ name, id, path: `/Users/someone/.orca/bots/${name}` });
const KQ = bot('kq', KQ_ID);
const HELPER = bot('shop-helper', HELPER_ID);
const OPS = bot('ops', OPS_ID);
const KX = bot('kx', KX_ID);

function world(t, { bots = [KQ, HELPER, OPS] } = {}) {
  const s = scratch(t, 'orca-wake-');
  const home = path.join(s.dir, 'home');
  const ctx = orcaStore(s, home);
  const map = new Map(bots.map((b) => [b.name, b]));
  for (const b of bots) holdHome(ctx.store, b.name);
  const calls = [];
  // A deliver stand-in: records each call and answers `answer` (an object or a function of the call).
  const deliverer = (answer = { outcome: 'delivered', messageId: 'orca-msg' }) => async (args) => {
    calls.push(args);
    return typeof answer === 'function' ? answer(args) : answer;
  };
  const wake = (deliver, opts = {}) => wakeDue(ctx.store, { lease: ctx.lease, bots: map, deliver, now: NOW, log: () => {}, ...opts });
  // The text inbox would show for each current notice routed to `chat`, by message id.
  const textsFor = (chat, ownBot, now = NOW) =>
    Object.fromEntries(listUnread(ctx.store, { chat, now }).map((n) => [n.messageId, wrapNotice(n, ownBot)]));
  return { s, home, ctx, map, calls, deliverer, wake, textsFor };
}

const byId = (a, b) => a.messageId.localeCompare(b.messageId);
const announced = (store, id, chat) => announcedRows(store).some((r) => r.message_id === id && r.chat_id === chat);

// ------------------------------------------------------------ where it goes, with what text

// Spec scenario "Notice to an Orca bot".
test('a notice for kq goes to kq\'s Home Chat (chatId null, kq\'s id and folder) with its inbox text, and is then read', async (t) => {
  const w = world(t);
  const [made] = await w.ctx.seed([{ n: 1, toBot: 'kq', wake: true, body: 'tests pass, see PR #4' }]);
  const texts = w.textsFor('orca-home:kq', 'kq');
  assert.ok(texts[made.id].includes(WRAP) && split(texts[made.id], LAST_MAIL).text === 'tests pass, see PR #4', 'set-up: the expected text');

  const result = await w.wake(w.deliverer({ outcome: 'delivered', messageId: 'orca-1' }));
  assert.deepEqual(w.calls, [{ botId: KQ_ID, chatId: null, text: texts[made.id], path: KQ.path }]);
  assert.deepEqual(result, [{ bot: 'kq', chat: 'orca-home:kq', messageId: made.id, outcome: 'delivered' }]);

  assert.equal(messageState(w.ctx.store, made.id), 'read', 'delivered: read');
  assert.deepEqual(readAll(w.ctx.store, { chat: 'orca-home:kq', now: NOW + 1000 }), [], 'a later inbox from the Home Chat does not show it');
  assert.deepEqual(await w.wake(w.deliverer(), { now: NOW + 2000 }), [], 'a later round delivers nothing');
  assert.equal(w.calls.length, 1);
});

// Spec scenario "Notice to a named Orca chat".
test('with kq/review held by an Orca chat: a notice for kq/review goes to that chat id, one for kq or kq/nobody to the Home Chat', async (t) => {
  const w = world(t);
  setChat(w.ctx.store, { chat: REVIEW, bot: 'kq', name: 'review' });
  const made = await w.ctx.seed([
    { n: 1, toBot: 'kq', toChat: 'review', wake: true, body: 'for review' },
    { n: 2, toBot: 'kq', wake: true, body: 'for home' },
    { n: 3, toBot: 'kq', toChat: 'nobody', wake: true, body: 'for nobody' },
  ]);
  const reviewTexts = w.textsFor(REVIEW, 'kq');
  const homeTexts = w.textsFor('orca-home:kq', 'kq');

  const result = await w.wake(w.deliverer());
  assert.deepEqual([...result].sort(byId), [
    { bot: 'kq', chat: REVIEW, messageId: made[0].id, outcome: 'delivered' },
    { bot: 'kq', chat: 'orca-home:kq', messageId: made[1].id, outcome: 'delivered' },
    { bot: 'kq', chat: 'orca-home:kq', messageId: made[2].id, outcome: 'delivered' },
  ]);
  const sorted = [...w.calls].sort((a, b) => a.text.localeCompare(b.text));
  assert.deepEqual(
    w.calls.find((c) => split(c.text, LAST_MAIL).text === 'for review'),
    { botId: KQ_ID, chatId: REVIEW, text: reviewTexts[made[0].id], path: KQ.path },
  );
  assert.deepEqual(
    w.calls.find((c) => split(c.text, LAST_MAIL).text === 'for home'),
    { botId: KQ_ID, chatId: null, text: homeTexts[made[1].id], path: KQ.path },
  );
  assert.deepEqual(
    w.calls.find((c) => split(c.text, LAST_MAIL).text === 'for nobody'),
    { botId: KQ_ID, chatId: null, text: homeTexts[made[2].id], path: KQ.path },
  );
  assert.equal(sorted.length, 3, 'each notice once');
});

test('two notices for kq are two mails, each with its own text only', async (t) => {
  const w = world(t);
  const made = await w.ctx.seed([
    { n: 1, toBot: 'kq', wake: true, body: 'first body' },
    { n: 2, toBot: 'kq', wake: true, body: 'second body' },
  ]);
  const texts = w.textsFor('orca-home:kq', 'kq');
  const result = await w.wake(w.deliverer());
  assert.equal(w.calls.length, 2);
  assert.deepEqual(w.calls.map((c) => c.text).sort(), [texts[made[0].id], texts[made[1].id]].sort());
  for (const c of w.calls) assert.ok(!(c.text.includes('first body') && c.text.includes('second body')), 'one notice per mail');
  assert.deepEqual(result.map((r) => r.messageId).sort(), [made[0].id, made[1].id].sort());
});

// The default fallback is main; another is given here.
test('a notice for a name that is no Orca bot goes to the fallback\'s Home Chat (fallback shop-helper), its text naming the addressee', async (t) => {
  const w = world(t);
  const [made] = await w.ctx.seed([{ n: 1, toBot: 'kx', wake: true, body: 'for kx' }]);
  const texts = Object.fromEntries(
    listUnread(w.ctx.store, { chat: 'orca-home:shop-helper', fallback: 'shop-helper', now: NOW }).map((n) => [n.messageId, wrapNotice(n, 'shop-helper')]),
  );
  assert.ok(texts[made.id].includes('for kx') && texts[made.id].includes(WRAP), 'set-up: the wrapping names the addressee');

  const result = await w.wake(w.deliverer(), { fallback: 'shop-helper' });
  assert.deepEqual(w.calls, [{ botId: HELPER_ID, chatId: null, text: texts[made.id], path: HELPER.path }]);
  assert.deepEqual(result, [{ bot: 'shop-helper', chat: 'orca-home:shop-helper', messageId: made.id, outcome: 'delivered' }]);
});

test('the fallback given is the one used: with fallback ops, a notice for kx goes to ops\'s Home Chat', async (t) => {
  const w = world(t);
  const [made] = await w.ctx.seed([{ n: 1, toBot: 'kx', wake: true }]);
  const texts = w.textsFor('orca-home:ops', 'ops');
  // listUnread with the default fallback would not route to ops; compute with ops.
  const opsTexts = Object.fromEntries(
    listUnread(w.ctx.store, { chat: 'orca-home:ops', fallback: 'ops', now: NOW }).map((n) => [n.messageId, wrapNotice(n, 'ops')]),
  );
  assert.deepEqual(texts, {}, 'set-up: by default it is not routed to ops');
  const result = await w.wake(w.deliverer(), { fallback: 'ops' });
  assert.deepEqual(w.calls, [{ botId: OPS_ID, chatId: null, text: opsTexts[made.id], path: OPS.path }]);
  assert.deepEqual(result, [{ bot: 'ops', chat: 'orca-home:ops', messageId: made.id, outcome: 'delivered' }]);
});

// ------------------------------------------------------------ outcomes

for (const [name, answer] of [
  ['refused', { outcome: 'refused', errorCode: 'runtime_error' }],
  ['failed', { outcome: 'failed' }],
]) {
  // Spec scenario "Orca mail refused".
  test(`${name}: the notice stays unread, its claim for that chat is released, and no later round sends it again`, async (t) => {
    const w = world(t);
    setChat(w.ctx.store, { chat: REVIEW, bot: 'kq', name: 'review' });
    const [made] = await w.ctx.seed([{ n: 1, toBot: 'kq', toChat: 'review', wake: true, body: 'please review' }]);
    const result = await w.wake(w.deliverer(answer));
    assert.deepEqual(result, [{ bot: 'kq', chat: REVIEW, messageId: made.id, outcome: name }]);
    assert.equal(w.calls.length, 1);
    assert.equal(messageState(w.ctx.store, made.id), 'unread');
    assert.equal(announced(w.ctx.store, made.id, REVIEW), false, 'no announced row for that pair');
    assert.equal(attemptCount(w.ctx.store, { messageId: made.id, chat: REVIEW, channel: 'orca-mail' }), 1, 'one attempt counted for that chat');
    assert.equal(CHANNEL, 'orca-mail', 'counted on the channel CHANNEL names');

    assert.deepEqual(await w.wake(w.deliverer(), { now: NOW + 1000 }), [], 'a later round does not try again');
    assert.equal(w.calls.length, 1, 'not delivered twice');
    const read = readAll(w.ctx.store, { chat: REVIEW, now: NOW + 2000 });
    assert.deepEqual(read.map((n) => n.messageId), [made.id], 'a later inbox from that chat shows it');
  });
}

// Spec scenario "Orca send result unreadable".
test('uncertain: the notice stays unread, the claim stays, one log line, and no later round sends it again', async (t) => {
  const w = world(t);
  const [made] = await w.ctx.seed([{ n: 1, toBot: 'kq', wake: true, body: 'the body' }]);
  const logged = [];
  const result = await w.wake(w.deliverer({ outcome: 'uncertain' }), { log: (...a) => logged.push(a) });
  assert.deepEqual(result, [{ bot: 'kq', chat: 'orca-home:kq', messageId: made.id, outcome: 'uncertain' }]);
  assert.equal(messageState(w.ctx.store, made.id), 'unread');
  assert.equal(announced(w.ctx.store, made.id, 'orca-home:kq'), true, 'the claim stays');
  assert.equal(logged.length, 1, 'one log line');
  const line = logged[0].map(String).join(' ');
  assert.ok(!line.trim().includes('\n'), `one line: ${JSON.stringify(line)}`);

  assert.deepEqual(await w.wake(w.deliverer(), { now: NOW + 1000 }), [], 'a later round does not try again');
  assert.equal(w.calls.length, 1, 'not delivered twice');
  assert.deepEqual(readAll(w.ctx.store, { chat: 'orca-home:kq', now: NOW + 2000 }).map((n) => n.messageId), [made.id], 'it shows at the next inbox');
});

test('attempts are per receiving chat: refused at the fallback\'s home (fallback shop-helper), then kx becomes an Orca bot and its own Home Chat gets the mail', async (t) => {
  const w = world(t);
  const [made] = await w.ctx.seed([{ n: 1, toBot: 'kx', wake: true, body: 'for kx' }]);
  assert.deepEqual(await w.wake(w.deliverer({ outcome: 'refused', errorCode: 'runtime_error' }), { fallback: 'shop-helper' }), [
    { bot: 'shop-helper', chat: 'orca-home:shop-helper', messageId: made.id, outcome: 'refused' },
  ]);
  assert.equal(w.calls[0].botId, HELPER_ID);

  // kx is now an Orca bot: its home row, as syncHomes leaves it.
  w.map.set('kx', KX);
  holdHome(w.ctx.store, 'kx');
  const texts = w.textsFor('orca-home:kx', 'kx', NOW + 1000);
  const result = await w.wake(w.deliverer(), { now: NOW + 1000, fallback: 'shop-helper' });
  assert.deepEqual(result, [{ bot: 'kx', chat: 'orca-home:kx', messageId: made.id, outcome: 'delivered' }]);
  assert.deepEqual(w.calls[1], { botId: KX_ID, chatId: null, text: texts[made.id], path: KX.path });
  assert.equal(messageState(w.ctx.store, made.id), 'read');
});

test('a delivered notice for kq is not read by kq/review, and a refused one for kq/review does not affect kq\'s', async (t) => {
  const w = world(t);
  setChat(w.ctx.store, { chat: REVIEW, bot: 'kq', name: 'review' });
  const made = await w.ctx.seed([
    { n: 1, toBot: 'kq', toChat: 'review', wake: true },
    { n: 2, toBot: 'kq', wake: true },
  ]);
  const result = await w.wake(w.deliverer((c) => (c.chatId === REVIEW ? { outcome: 'refused', errorCode: 'runtime_error' } : { outcome: 'delivered', messageId: 'm' })));
  assert.deepEqual([...result].sort(byId), [
    { bot: 'kq', chat: REVIEW, messageId: made[0].id, outcome: 'refused' },
    { bot: 'kq', chat: 'orca-home:kq', messageId: made[1].id, outcome: 'delivered' },
  ]);
  assert.equal(messageState(w.ctx.store, made[0].id), 'unread');
  assert.equal(messageState(w.ctx.store, made[1].id), 'read');
});

// ------------------------------------------------------------ notices for information

const FYI = 'For your information: the sender expects nothing back, so do not answer. If you waited for this, go on with your work.';

// Spec "A notice for information wakes too", "For information", "Something is
// expected". Orca has no hint, so a notice that brings no mail is told to nobody.
test('a notice for information is mailed like any other, one mail each, and only its mail says that nothing is expected', async (t) => {
  const w = world(t);
  const made = await w.ctx.seed([
    { n: 1, toBot: 'kq', wake: false, body: 'the build is done' },
    { n: 2, toBot: 'kq', wake: true, body: 'please review' },
  ]);
  const result = await w.wake(w.deliverer());
  assert.deepEqual([...result].sort(byId), made.map((m) => ({ bot: 'kq', chat: 'orca-home:kq', messageId: m.id, outcome: 'delivered' })).sort(byId));
  assert.deepEqual(w.calls.map((c) => [c.botId, c.chatId]), [[KQ_ID, null], [KQ_ID, null]]);
  const linesOf = (body) => w.calls.find((c) => split(c.text, LAST_MAIL).text === body).text.split('\n');
  const [infoHead, ...info] = linesOf('the build is done');
  assert.ok(infoHead.startsWith(`[heyfleet notice — for information, id ${made[0].id}, from `), infoHead);
  assert.deepEqual(info, [FYI, WRAP, LAST_MAIL, 'the build is done', CLOSE]);
  const [otherHead, ...other] = linesOf('please review');
  assert.ok(otherHead.startsWith(`[heyfleet notice — message ${made[1].id}, from `), otherHead);
  assert.deepEqual(other, [WRAP, LAST_MAIL, 'please review', CLOSE], 'nothing about what is expected');
  for (const m of made) assert.equal(messageState(w.ctx.store, m.id), 'read');
  assert.deepEqual(await w.wake(w.deliverer(), { now: NOW + 1000 }), [], 'each once');
});

test('a notice for information alone, which Orca refuses: one mail tried, its claim released, and it stays unread for inbox', async (t) => {
  const w = world(t);
  const [made] = await w.ctx.seed([{ n: 1, toBot: 'kq', wake: false }]);
  const refuse = w.deliverer({ outcome: 'refused', errorCode: 'runtime_error' });
  assert.deepEqual(await w.wake(refuse), [{ bot: 'kq', chat: 'orca-home:kq', messageId: made.id, outcome: 'refused' }]);
  assert.deepEqual(await w.wake(refuse, { now: NOW + 1000 }), []);
  assert.equal(w.calls.length, 1);
  assert.deepEqual(announcedRows(w.ctx.store), []);
  assert.deepEqual(readAll(w.ctx.store, { chat: 'orca-home:kq', now: NOW + 5000 }).map((n) => n.messageId), [made.id]);
});

// ------------------------------------------------------------ what is never delivered

test('expired and non-friend notices are not delivered (a due one beside them is)', async (t) => {
  const cases = [
    {
      name: 'expired at its expiry',
      seed: { n: 2, toBot: 'ops', wake: true, expires: T0 + HOUR },
      now: T0 + HOUR,
      expectedState: 'unread',
    },
    {
      name: 'from a removed friend',
      seed: { n: 2, from: C, toBot: 'ops', wake: true },
      after: (store) => removeFriend(store, { peerId: C.id, now: T0 + 3 * MINUTE }),
      now: NOW,
      expectedState: 'read',
    },
    {
      name: 'unread notice from a removed friend (written straight into the store)',
      seed: { n: 2, from: C, toBot: 'ops', wake: true },
      after: (store, made) => {
        removeFriend(store, { peerId: C.id, now: T0 + 3 * MINUTE });
        store.db.prepare("UPDATE messages SET state = 'unread' WHERE message_id = ?").run(made[1].id);
        assert.equal(messageState(store, made[1].id), 'unread', 'set-up: notice is still unread');
      },
      now: NOW,
      expectedState: 'unread',
    },
  ];
  for (const c of cases) {
    await t.test(c.name, async (st) => {
      const w = world(st);
      const made = await w.ctx.seed([{ n: 1, toBot: 'kq', wake: true, expires: T0 + 2 * HOUR }, c.seed]);
      c.after?.(w.ctx.store, made);
      const result = await w.wake(w.deliverer(), { now: c.now });
      assert.deepEqual(result, [{ bot: 'kq', chat: 'orca-home:kq', messageId: made[0].id, outcome: 'delivered' }]);
      assert.deepEqual(w.calls.map((x) => x.botId), [KQ_ID]);
      assert.equal(messageState(w.ctx.store, made[1].id), c.expectedState);
      assert.equal(announced(w.ctx.store, made[1].id, 'orca-home:ops'), false);
      assert.equal(attemptCount(w.ctx.store, { messageId: made[1].id, chat: 'orca-home:ops', channel: 'orca-mail' }), 0);
    });
  }
});

test('without the lease (another holder has it) nothing is delivered and nothing is claimed', async (t) => {
  const w = world(t);
  const [made] = await w.ctx.seed([{ n: 1, toBot: 'kq', wake: true }]);
  const notMine = new Lease(w.ctx.store, { holder: 'waker' }); // never acquired: 'seed' holds it
  w.s.onCleanup(() => notMine.release());
  let result;
  try {
    result = await w.wake(w.deliverer(), { lease: notMine });
  } catch {
    result = []; // stopping with an error is doing nothing too
  }
  assert.deepEqual(result, []);
  assert.deepEqual(w.calls, [], 'no delivery');
  assert.deepEqual(announcedRows(w.ctx.store), [], 'no claim');
  assert.equal(attemptCount(w.ctx.store, { messageId: made.id, chat: 'orca-home:kq', channel: 'orca-mail' }), 0, 'no attempt');
  assert.equal(messageState(w.ctx.store, made.id), 'unread');

  // The contrast: with the held lease the same notice is delivered.
  assert.deepEqual(await w.wake(w.deliverer()), [{ bot: 'kq', chat: 'orca-home:kq', messageId: made.id, outcome: 'delivered' }]);
  assert.equal(w.calls.length, 1);
});

// ------------------------------------------------------------ a named chat of no Orca bot

test('a notice for a named chat whose bot is no Orca bot is not delivered: failed, released, unread', async (t) => {
  const w = world(t);
  setChat(w.ctx.store, { chat: GONE, bot: 'gone', name: 'review' });
  const [made] = await w.ctx.seed([{ n: 1, toBot: 'gone', toChat: 'review', wake: true }]);
  const result = await w.wake(w.deliverer());
  assert.deepEqual(w.calls, [], 'no mail');
  const entry = result.find((r) => r.messageId === made.id);
  assert.ok(entry, `a result for the notice: ${JSON.stringify(result)}`);
  assert.equal(entry.outcome, 'failed');
  assert.equal(entry.chat, GONE);
  assert.equal(announced(w.ctx.store, made.id, GONE), false, 'released');
  assert.equal(messageState(w.ctx.store, made.id), 'unread');
  assert.deepEqual(chatIdentity(w.ctx.store, GONE), { bot: 'gone', name: 'review' }, 'the chat row stays as it was');
});

// ------------------------------------------------------------ startWaker

test('startWaker syncs the homes of the bots getBots gives and delivers each round, never two rounds at once, until stop()', { timeout: 20_000 }, async (t) => {
  const s = scratch(t, 'orca-wake-');
  const clock = ownClock(t);
  const base = Date.now() - MINUTE;
  const ctx = orcaStore(s, path.join(s.dir, 'home'), { base });
  // No home rows yet: startWaker's own syncHomes must make orca-home:kq.
  const [first] = await ctx.seed([{ n: 1, toBot: 'kq', wake: true }], { now: base + 1000 });
  const calls = [];
  let inFlight = 0;
  let maxInFlight = 0;
  let releaseFirst;
  let firstReleased = false;
  const firstGate = new Promise((resolve) => {
    releaseFirst = () => {
      firstReleased = true;
      resolve();
    };
  });
  let releaseStop;
  let stopReleased = false;
  const stopGate = new Promise((resolve) => {
    releaseStop = () => {
      stopReleased = true;
      resolve();
    };
  });
  const deliver = async (args) => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    calls.push(args);
    if (calls.length === 1) await firstGate; // hold the first send open while intervals tick
    if (calls.length === 3) await stopGate; // hold a later-round send open through stop()
    inFlight -= 1;
    return { outcome: 'delivered', messageId: `orca-${calls.length}` };
  };
  const bots = new Map([['kq', KQ], ['ops', OPS]]);
  const errors = [];
  const running = startWaker({ store: ctx.store, lease: ctx.lease, deliver, getBots: async () => bots, everyMs: 10, log: () => {}, onError: (e) => errors.push(e) });
  const stopState = { invoked: false, settled: false, rejected: false, reason: undefined };
  const invokeStop = () => {
    if (stopState.invoked) return;
    stopState.invoked = true;
    let raw;
    try {
      raw = running.stop();
    } catch (reason) {
      stopState.settled = true;
      stopState.rejected = true;
      stopState.reason = reason;
      return;
    }
    Promise.resolve(raw).then(
      () => { stopState.settled = true; },
      (reason) => {
        stopState.settled = true;
        stopState.rejected = true;
        stopState.reason = reason;
      },
    );
  };
  const awaitStop = async () => {
    invokeStop();
    if (!stopState.settled) {
      const finished = await clock.until(() => stopState.settled, STOP_LIMIT_MS, { stepMs: 10 });
      assert.equal(finished, true, `running.stop() did not finish within ${STOP_LIMIT_MS} ms`);
    }
    if (stopState.rejected) failWithReason('running.stop()', stopState.reason);
  };
  s.onCleanup(() => {
    if (!firstReleased) releaseFirst();
    if (!stopReleased) releaseStop();
    return awaitStop();
  });
  assert.equal(await clock.until(() => calls.length >= 1, 5000, { stepMs: 10 }), true, 'the mail for kq');
  assert.equal(inFlight, 1, 'set-up: first send is still in flight');
  // Seed a second due notice while the first send is held open at firstGate,
  // so an overlapping round would find unclaimed work and run deliver concurrently.
  const [second] = await ctx.seed([{ n: 2, toBot: 'ops', wake: true }], { now: Date.now() });
  // Advance across 15 overlapping everyMs: 10 intervals while the first send is held open.
  await clock.advance(150, { stepMs: 10 });
  assert.equal(maxInFlight, 1, 'never two rounds at once');
  assert.equal(calls.length, 1, 'no second send started while the first was in flight');
  releaseFirst();
  await clock.settle();
  assert.deepEqual(calls[0].botId, KQ_ID);
  assert.equal(calls[0].chatId, null);
  assert.deepEqual(chatIdentity(ctx.store, 'orca-home:kq'), { bot: 'kq', name: 'home' }, 'syncHomes ran');
  assert.equal(await clock.until(() => messageState(ctx.store, first.id) === 'read', 5000, { stepMs: 10 }), true, 'the notice to read as read');

  assert.equal(await clock.until(() => calls.length >= 2, 5000, { stepMs: 10 }), true, 'the mail for ops');
  assert.equal(calls[1].botId, OPS_ID);
  assert.equal(await clock.until(() => messageState(ctx.store, second.id) === 'read' && inFlight === 0, 5000, { stepMs: 10 }), true, 'round 1 finished');
  await clock.settle();
  assert.equal(maxInFlight, 1, 'never two rounds at once');

  // Seed a third notice after round 1 completed so only a new interval round
  // can pick it up, then hold that send open through stop() (2027-01-02).
  await ctx.seed([{ n: 3, toBot: 'kq', wake: true }], { now: Date.now() });
  assert.equal(await clock.until(() => calls.length >= 3, 5000, { stepMs: 10 }), true, 'a later round delivers the mail for kq');
  assert.equal(calls.length, 3, 'set-up: third send started');
  assert.equal(calls[2].botId, KQ_ID);
  assert.equal(inFlight, 1, 'set-up: third send is still in flight');
  assert.equal(maxInFlight, 1, 'never two rounds at once');

  const count = calls.length;
  invokeStop();
  await clock.advance(200, { stepMs: 10 });
  if (stopState.rejected) failWithReason('running.stop()', stopState.reason);
  assert.equal(stopState.settled, false, 'stop() waits for the send in flight');
  releaseStop();
  await awaitStop();
  assert.equal(inFlight, 0, 'the send in flight finished before stop() returned');
  await ctx.seed([{ n: 4, toBot: 'kq', wake: true }], { now: Date.now() });
  // An absence after stop(): 600 ms covers the full 200 + 400 ms post-stop window.
  await clock.advance(600, { stepMs: 10 });
  assert.equal(calls.length, count, 'nothing after stop()');
  assert.deepEqual(errors, []);
});
