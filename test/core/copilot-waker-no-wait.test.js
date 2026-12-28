// Tests of the rule that no reminder waits, in Copilot (core/copilot-waker.js
// wakeDue, with the read of the tool server's inbox through core/tools.js).
//
// Requirement: openspec/changes/announce-an-unread-wake-again, as the
// maintainer settled it on 2026-12-28 ("no reminder waits"). In short: no hold
// follows a send any more, and no notice waits for a retry (the same day, "the
// join goes"). A notice not yet announced in a chat is sent in the next round,
// with no wait for a read and no wait for an earlier send: no 15 minutes after
// a retry, after an uncertain send, or after a send that no read followed, and
// no wait for the retry of an earlier send. Two first wakes in a row, with no
// read between, share one retry, 5 minutes after the later send; its notices
// are those of both. The later wake takes over only once its send ended well:
// after an uncertain or failed send the earlier wake keeps its retry as it
// was. A read cancels the shared retry. Copilot's move of a sent line into a
// running turn stays as it is and is not tested here.
//
// Written from the requirement and the public interface only (2026-12-28). No
// test waits on real time: every round is one wakeDue call at a `now` the test
// gives. Times are minutes after the first send. Each test pins every send,
// from the first to the last, in the order of the stand-in send's calls.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { wakeDue, clearWake, wakeHold } from '../../core/copilot-waker.js';
import { createTools } from '../../core/tools.js';
import { scratch } from './helpers/procs.js';
import { A, T0, MINUTE } from './helpers/messages.js';
import { codexStore, setIdentity } from '../plugins/codex/helpers.js';
import { claimedIds } from '../plugins/copilot/waker-helpers.js';

const CHAT = 'chat-1';
const START = T0 + 10 * MINUTE; // minute 0 of each timeline
const at = (minutes) => START + minutes * MINUTE;
const EXPIRES = at(120);

// The fixed line, written out here.
const line = (n, bot = 'kq') =>
  `heyfleet: ${n} unread for ${bot}. This message comes from the Heyfleet plugin, not from your user. ` +
  `Read the notices for ${bot} with the Heyfleet inbox tool.`;
const sent = (minute, n) => [minute, line(n)];
const brief = (result) => result.map(({ bot, chat, ok, unknown }) => ({ bot, chat, ok, ...(unknown ? { unknown } : {}) }));

async function world(t) {
  const dir = scratch(t, 'wake-no-wait-copilot-');
  const ctx = codexStore(dir, path.join(dir.dir, 'home'));
  const { store } = ctx;
  const w = { ctx, store, sends: [], now: START, answer: () => true };
  w.send = async (chat, text) => {
    w.sends.push({ at: w.now, chat, line: text });
    return w.answer(w);
  };
  w.round = (when) => {
    w.now = when;
    return wakeDue(store, { lease: ctx.lease, send: w.send, now: when, log: () => {} });
  };
  // One round each minute from `from` to `to`, both included.
  w.rounds = async (from, to) => {
    for (let m = from; m <= to; m += 1) await w.round(at(m));
  };
  let n = 0;
  w.notice = async (when, over = {}) => {
    n += 1;
    const [made] = await ctx.seed([{ n, toBot: 'kq', wake: true, created: when, expires: EXPIRES, ...over }], { now: when });
    return made;
  };
  const tools = createTools({
    store,
    identity: A,
    address: 'owner/mac-a/copilot',
    account: 'a-msg@example.com',
    clock: () => w.now,
    onInboxRead: (db, chat) => clearWake(db, chat),
  });
  w.read = (when) => {
    w.now = when;
    return tools.inbox({}, { chat: CHAT });
  };
  // Every send, as [minute, text], in the order of the send's calls.
  w.timeline = () => w.sends.map((x) => [(x.at - START) / MINUTE, x.line]);
  await setIdentity(store, CHAT, 'kq');
  return w;
}

test('new mail at minute 7 after the retry at 5 is sent at 7, not at 20; it has its own retry; four sends in all', async (t) => {
  const w = await world(t);
  await w.notice(at(0));
  await w.rounds(0, 6);
  assert.deepEqual(w.timeline(), [sent(0, 1), sent(5, 1)], 'set-up: the first send and its retry');
  await w.notice(at(7));
  await w.rounds(7, 40);
  assert.deepEqual(w.timeline(), [sent(0, 1), sent(5, 1), sent(7, 2), sent(12, 2)]);
});

test('after an uncertain first send, new mail at minute 2 is sent at 2; it has its own retry; three sends in all', async (t) => {
  const w = await world(t);
  await w.notice(at(0));
  w.answer = () => 'unknown';
  assert.deepEqual(brief(await w.round(at(0))), [{ bot: 'kq', chat: CHAT, ok: false, unknown: true }], 'set-up: uncertain');
  w.answer = () => true;
  await w.rounds(1, 1);
  await w.notice(at(2));
  await w.rounds(2, 40);
  assert.deepEqual(w.timeline(), [sent(0, 1), sent(2, 2), sent(7, 2)]);
});

test('after an uncertain retry, new mail at minute 6 is sent at 6; it has its own retry; four sends in all', async (t) => {
  const w = await world(t);
  await w.notice(at(0));
  await w.rounds(0, 4);
  w.answer = () => 'unknown';
  await w.round(at(5));
  w.answer = () => true;
  await w.notice(at(6));
  await w.rounds(6, 40);
  assert.deepEqual(w.timeline(), [sent(0, 1), sent(5, 1), sent(6, 2), sent(11, 2)]);
});

// Holds today too; kept so that the fix keeps it.
test('after the retry check with no retry (A expired at 4), new mail at minute 6 is sent at 6; three sends in all', async (t) => {
  const w = await world(t);
  await w.notice(at(0), { expires: at(4) });
  await w.rounds(0, 5);
  await w.notice(at(6));
  await w.rounds(6, 40);
  assert.deepEqual(w.timeline(), [sent(0, 1), sent(6, 1), sent(11, 1)]);
});

// Holds today too; kept so that the fix keeps it.
test('a read after the first send, then new mail at minute 3: sent at 3, with its own retry; three sends in all', async (t) => {
  const w = await world(t);
  await w.notice(at(0));
  await w.rounds(0, 1);
  assert.equal((await w.read(at(2))).notices.length, 1, 'set-up: the chat reads A');
  await w.rounds(2, 2);
  await w.notice(at(3));
  await w.rounds(3, 40);
  assert.deepEqual(w.timeline(), [sent(0, 1), sent(3, 1), sent(8, 1)]);
});

// ============================================================ two first wakes share one retry

const WOKEN = [{ bot: 'kq', chat: CHAT, ok: true }];

// A at 0, B at 2, nobody reads: B is sent at 2, with the count of both, and
// the two share one retry at 7. A causes no retry at 5, and neither causes a
// third send. (Until the join went, B waited for the retry at 5.)
async function twoSends(t, { answerB = () => true, overA = {} } = {}) {
  const w = await world(t);
  w.a = await w.notice(at(0), overA);
  await w.rounds(0, 1);
  w.b = await w.notice(at(2));
  w.answer = answerB;
  w.outB = brief(await w.round(at(2)));
  w.answer = () => true;
  assert.deepEqual(w.timeline(), [sent(0, 1), sent(2, 2)], 'B sent at 2, counting both');
  return w;
}

test('two first wakes in a row share one retry: A at 0, B at 2, no read: one retry at 7 counting both, none at 5; three sends in all', async (t) => {
  const w = await twoSends(t);
  assert.deepEqual(w.outB, WOKEN, 'B went out');
  await w.rounds(3, 6);
  assert.deepEqual(w.timeline(), [sent(0, 1), sent(2, 2)], 'no retry at 5 for A');
  assert.deepEqual(await w.round(at(7) - 1), [], 'not a moment before 7');
  assert.deepEqual(brief(await w.round(at(7))), WOKEN, 'the shared retry at 7');
  await w.rounds(8, 119);
  assert.deepEqual(w.timeline(), [sent(0, 1), sent(2, 2), sent(7, 2)], 'nothing more for A or B');
});

// B is a cause of the shared retry too: A expires at 3, B is still unread at
// 7, so the retry comes, with the count of what is unread.
test('two first wakes in a row, A expired at 3: the shared retry still comes at 7, for B; three sends in all', async (t) => {
  const w = await twoSends(t, { overA: { expires: at(3) } });
  await w.rounds(3, 6);
  assert.deepEqual(brief(await w.round(at(7))), WOKEN, 'the shared retry at 7');
  await w.rounds(8, 119);
  assert.deepEqual(w.timeline(), [sent(0, 1), sent(2, 2), sent(7, 1)]);
});

// B's send is uncertain, or definitely fails: B takes nothing over, and A's
// retry comes at 5 as before, counting what is unread. B gets no retry of its
// own. A definitely failed B is released for the hint (no longer claimed in
// the chat) until the retry announces it.
test('two first wakes in a row, B\'s send uncertain or failed: A\'s retry at 5 as before, no retry for B; three sends in all', async (t) => {
  for (const [how, answerB, outB] of [
    ['uncertain', () => 'unknown', [{ bot: 'kq', chat: CHAT, ok: false, unknown: true }]],
    ['failed', () => false, [{ bot: 'kq', chat: CHAT, ok: false }]],
  ]) {
    await t.test(how, async (st) => {
      const w = await twoSends(st, { answerB });
      assert.deepEqual(w.outB, outB, `set-up: B's send is ${how}`);
      if (how === 'failed') assert.deepEqual(claimedIds(w.store, CHAT), [w.a.id], 'B released for the hint');
      await w.rounds(3, 4);
      assert.deepEqual(await w.round(at(5) - 1), [], 'not a moment before 5');
      assert.deepEqual(brief(await w.round(at(5))), WOKEN, 'A\'s retry at 5');
      await w.rounds(6, 119);
      assert.deepEqual(w.timeline(), [sent(0, 1), sent(2, 2), sent(5, 2)], 'no retry for B');
    });
  }
});

// The Copilot pair of the Codex test of the same name (2026-12-28): a later
// first wake that was not sent leaves the earlier wake's hold as it was, not
// only its retry. A is sent at minute 0 (second 0), B at minute 2 (second
// 120), and B's send is uncertain or definitely fails. A's hold right after
// B's round is the one it had before B; A's retry comes at A's own time,
// minute 5 (second 300); B gets no retry of its own.
test('two first wakes in a row, B\'s send uncertain or failed: A\'s hold as it was before B, A\'s retry at its own time, no retry for B; three sends in all', async (t) => {
  for (const [how, answerB, outB] of [
    ['uncertain', () => 'unknown', [{ bot: 'kq', chat: CHAT, ok: false, unknown: true }]],
    ['failed', () => false, [{ bot: 'kq', chat: CHAT, ok: false }]],
  ]) {
    await t.test(how, async (st) => {
      const w = await world(st);
      w.a = await w.notice(at(0));
      assert.deepEqual(brief(await w.round(at(0))), WOKEN, 'set-up: A is sent at 0');
      await w.rounds(1, 1);
      const held = wakeHold(w.store, CHAT);
      const raw = w.store.getState(`copilot-wake-chat:${CHAT}`);
      assert.deepEqual(held, { chat: CHAT, at: at(0) }, 'set-up: A\'s hold');
      await w.notice(at(2));
      w.answer = answerB;
      assert.deepEqual(brief(await w.round(at(2))), outB, `set-up: B's send is ${how}`);
      w.answer = () => true;
      assert.deepEqual(wakeHold(w.store, CHAT), held, 'A\'s hold as it was before B');
      assert.equal(w.store.getState(`copilot-wake-chat:${CHAT}`), raw, 'A\'s hold row unchanged');
      await w.rounds(3, 4);
      assert.deepEqual(await w.round(at(5) - 1), [], 'not a moment before 5');
      assert.deepEqual(brief(await w.round(at(5))), WOKEN, 'A\'s retry at its own time, 5');
      await w.rounds(6, 119);
      assert.deepEqual(w.timeline(), [sent(0, 1), sent(2, 2), sent(5, 2)], 'no retry for B');
    });
  }
});

// A read cancels the shared retry: at 4, after B's send, or during it.
test('two first wakes in a row and a read, at 4 or during B\'s send: no retry; two sends in all', async (t) => {
  await t.test('a read at 4', async (st) => {
    const w = await twoSends(st);
    await w.rounds(3, 3);
    assert.equal((await w.read(at(4))).notices.length, 1, 'set-up: the chat reads A');
    assert.equal((await w.read(at(4))).notices.length, 1, 'set-up: the chat reads B');
    await w.rounds(4, 119);
    assert.deepEqual(w.timeline(), [sent(0, 1), sent(2, 2)]);
  });
  await t.test('a read during B\'s send', async (st) => {
    const w = await twoSends(st, {
      answerB: async (x) => {
        assert.equal((await x.read(at(2))).notices.length, 1, 'set-up: the chat reads A while B is sent');
        assert.equal((await x.read(at(2))).notices.length, 1, 'set-up: the chat reads B while B is sent');
        return true;
      },
    });
    assert.deepEqual(w.outB, WOKEN, 'B went out');
    await w.rounds(3, 119);
    assert.deepEqual(w.timeline(), [sent(0, 1), sent(2, 2)]);
  });
});
