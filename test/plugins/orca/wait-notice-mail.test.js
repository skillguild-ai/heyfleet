// Tests that Heyfleet itself sends a waiting notice when Orca delivers a
// waiting job as Orca mail (2026-12-25):
// - `wakeDue` with `address` & `kick` queues one `fyi: true` waiting notice in
//   `outbox` in the same transaction as marking the job read, naming `Orca` and
//   `<bot>/<chat>` (Home Chat, named chat, and fallback bot), and calls `kick`
//   after commit.
// - None on `refused`, `failed`, `uncertain`, or lease loss.
// - None if the job was already marked read before `deliver` returned
//   `delivered` (e.g. via `inbox`), so at most one waiting notice is sent.
// - None for allowed-in-advance jobs, `fyi: true` notices, job ends, or reports.
// - Skipped silently when `reply_to` belongs to no friend (unknown, empty/null,
//   unconfirmed, removed, duplicate), and the delivered Orca mail omits
//   "Heyfleet tells the sender that it waits." (uses `WAITS_LATER`).
// - Reading the waiting notice via Orca mail is for information and queues no
//   read or second waiting notice.
// - `startWaker` and `startOrcaMailroom` wire `address` and `kick` end-to-end.
// Spec: openspec message-delivery "A job starts at once only with permission in
// advance" (scenario "Orca mail").

process.env.TZ = 'UTC';

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { wakeDue, startWaker } from '../../../plugins/orca/lib/waker.js';
import { startOrcaMailroom } from '../../../plugins/orca/bin/mailroom.js';
import { allow } from '../../../core/allow.js';
import { setChat } from '../../../core/chats.js';
import { removeFriend, idText } from '../../../core/friends.js';
import { openStore } from '../../../core/store.js';
import { Lease } from '../../../core/lease.js';
import { open } from '../../../core/seal.js';
import { decodeSigned } from '../../../core/wire.js';
import { receiveBatch } from '../../../core/receive.js';
import { createTools } from '../../../core/tools.js';
import { scratch, waitFor } from '../../core/helpers/procs.js';
import {
  A, B, C, T0, MINUTE, HOUR, DAY, ADDRESS, ACCOUNT_A, REPLY_TO, SUBSCRIPTION, certs, hex, notice, fakePubSub,
} from '../../core/helpers/messages.js';
import { addOn, befriendOn, peer } from '../../core/helpers/peers.js';
import { fakeGoogle } from '../../core/helpers/google.js';
import { readRequests, sentRows } from '../../core/helpers/read-report.js';
import { endOf, messageRow, noticeRows } from '../../core/helpers/ends.js';
import { CLOSE_INFO, LAST_MAIL, WAITS_FIRST, WAITS_LATER, closeWaits, split } from '../../core/helpers/answers.js';
import {
  KB_ID, HELPER_ID, HOME_S, OWN_S, FAST, TOKENS,
  orcaStore, holdHome, makeBotFolder, psOf, botHome, ownChat, fakeOrca, fakeOrcaBin, terminals, messageState, within,
} from './helpers.js';

const T = { timeout: 60_000 };
const posixOnly = { skip: process.platform === 'win32' ? 'the fake orca is a shell script' : false, timeout: 60_000 };
const ID_B = idText(B.id);
const NOW = T0 + 5 * MINUTE;
const ORCA_ADDRESS = 'owner/mac-a/orca';
const BOTS = new Map([
  ['kb', { name: 'kb', id: KB_ID, path: '/Users/someone/.orca/bots/kb' }],
  ['main', { name: 'main', id: HELPER_ID, path: '/Users/someone/.orca/bots/main' }],
]);

function setupOrca(t, { bots = ['kb', 'main'], base = T0 } = {}) {
  const s = scratch(t, 'orca-wait-notice-');
  const ctx = orcaStore(s, path.join(s.dir, 'home'), { base });
  for (const b of bots) holdHome(ctx.store, b);
  return { s, ctx };
}

// Seeds notices with full control over `replyTo` (orcaStore.seed does not forward replyTo).
async function seedWith(ctx, list, { now = ctx.base + 2 * MINUTE } = {}) {
  const made = list.map((over) => {
    const m = notice({
      from: B,
      toBot: 'kb',
      toChat: '',
      wake: true,
      created: ctx.base + over.n,
      expires: ctx.base + DAY,
      ...over,
    });
    return { id: m.idHex, body: over.body ?? '', m };
  });
  const out = await receiveBatch({
    lease: ctx.lease,
    pubsub: fakePubSub(),
    subscription: SUBSCRIPTION,
    identity: A,
    batch: made.map((x) => x.m.pulled),
    now,
    certs,
  });
  assert.deepEqual(out.results.map((r) => r.result), made.map(() => 'stored'), 'set-up: seeded through receiveBatch');
  return made;
}

function unframe(buffer) {
  const parts = [];
  for (let at = 0; at < buffer.length;) {
    const length = buffer.readUInt32BE(at);
    parts.push(buffer.subarray(at + 4, at + 4 + length));
    at += 4 + length;
  }
  return parts;
}

describe('Heyfleet waiting notice through Orca wakeDue', () => {
  test('waiting job delivered to Home Chat, named chat, and fallback bot queues one fyi notice naming Orca and <bot>/<chat>, with kick after commit', T, async (t) => {
    const cases = [
      ['Home Chat', { toBot: 'kb', toChat: '', replyTo: REPLY_TO }, B, 'kb', 'home', 'kb-b', 'home', undefined],
      ['named chat', { toBot: 'kb', toChat: 'review', replyTo: `${ADDRESS.get(C)}/ops/pr` }, C, 'kb', 'review', 'ops', 'pr', undefined],
      ['fallback bot', { toBot: 'kx', toChat: '', replyTo: REPLY_TO }, B, 'main', 'home', 'kb-b', 'home', 'main'],
    ];

    for (const [label, seedOver, targetPeer, expectedBot, expectedChat, expectedToBot, expectedToChat, fallback] of cases) {
      const { ctx } = setupOrca(t);
      if (expectedChat === 'review') setChat(ctx.store, { chat: OWN_S, bot: 'kb', name: 'review', now: T0 });
      const [made] = await seedWith(ctx, [{ n: 1, wake: true, body: `job for ${label}`, expires: T0 + DAY, ...seedOver }]);

      const kickSnapshots = [];
      const deliveredTexts = [];
      await wakeDue(ctx.store, {
        lease: ctx.lease,
        bots: BOTS,
        fallback,
        address: ORCA_ADDRESS,
        kick: () => {
          kickSnapshots.push({
            state: messageState(ctx.store, made.id),
            notices: noticeRows(ctx.store).length,
            reads: readRequests(ctx.store).length,
          });
        },
        now: NOW,
        log: () => {},
        deliver: async ({ text }) => {
          deliveredTexts.push(text);
          return { outcome: 'delivered', messageId: 'm-1' };
        },
      });

      assert.equal(deliveredTexts.length, 1, label);
      const deliveredSplit = split(deliveredTexts[0], LAST_MAIL);
      assert.ok(deliveredSplit.head.includes(WAITS_FIRST), `${label}: confirmed friend uses WAITS_FIRST`);
      assert.equal(deliveredSplit.close, closeWaits(made.id), label);

      const rows = noticeRows(ctx.store);
      assert.equal(rows.length, 1, `${label}: expected 1 waiting notice in outbox`);
      assert.deepEqual(sentRows(ctx.store), [], `${label}: waiting notice adds no sent row`);
      const { payload } = rows[0];
      assert.deepEqual(
        {
          to: payload.to,
          fromBot: payload.fromBot,
          toBot: payload.toBot,
          toChat: payload.toChat,
          replyTo: payload.replyTo,
          fyi: payload.fyi,
          wake: payload.wake,
          toAddress: payload.toAddress,
          fromAddress: payload.fromAddress,
          body: payload.body,
          waitsFor: payload.waitsFor,
        },
        {
          to: hex(targetPeer.id),
          fromBot: expectedBot,
          toBot: expectedToBot,
          toChat: expectedToChat,
          replyTo: `${ORCA_ADDRESS}/${expectedBot}/${expectedChat}`,
          fyi: true,
          wake: false,
          toAddress: ADDRESS.get(targetPeer),
          fromAddress: ORCA_ADDRESS,
          body: `Your job ${made.id} waits there for the user's yes. Your user can answer in Orca, in the chat ${expectedBot}/${expectedChat}.`,
          waitsFor: made.id,
        },
        label,
      );
      assert.ok(kickSnapshots.length >= 1, `${label}: kick called`);
      assert.deepEqual(kickSnapshots.at(-1), { state: 'read', notices: 1, reads: 1 }, `${label}: kick called after commit`);
    }
  });

  test('no waiting notice on refused, failed, uncertain, or lease loss', T, async (t) => {
    for (const outcome of ['refused', 'failed', 'uncertain', 'lease-lost']) {
      const { s, ctx } = setupOrca(t);
      await ctx.seed([{ n: 1, toBot: 'kb', wake: true, body: `case ${outcome}`, expires: T0 + DAY }]);
      let kicks = 0;
      await wakeDue(ctx.store, {
        lease: ctx.lease,
        bots: BOTS,
        address: ORCA_ADDRESS,
        kick: () => { kicks += 1; },
        now: NOW,
        log: () => {},
        deliver: async () => {
          if (outcome === 'lease-lost') {
            const other = openStore(ctx.file);
            s.onCleanup(() => other.close());
            const stolen = new Lease(other, { holder: 'thief', takeoverMs: 0, renewMs: 60_000 });
            assert.equal(stolen.tryAcquire(), true);
            return { outcome: 'delivered', messageId: 'm-lost' };
          }
          return { outcome };
        },
      });
      assert.deepEqual(noticeRows(ctx.store), [], `${outcome}: no waiting notice queued`);
      assert.deepEqual(readRequests(ctx.store), [], `${outcome}: no read queued`);
      assert.equal(kicks, 0, `${outcome}: kick not called`);
    }

    // Contrast: a delivered waiting job DOES queue 1 waiting notice and call kick.
    const { ctx } = setupOrca(t);
    await seedWith(ctx, [{ n: 9, toBot: 'kb', wake: true, replyTo: REPLY_TO, body: 'delivered contrast' }]);
    let kicks = 0;
    await wakeDue(ctx.store, {
      lease: ctx.lease,
      bots: BOTS,
      address: ORCA_ADDRESS,
      kick: () => { kicks += 1; },
      now: NOW,
      log: () => {},
      deliver: async () => ({ outcome: 'delivered', messageId: 'm-contrast' }),
    });
    assert.equal(noticeRows(ctx.store).length, 1, 'contrast: delivered waiting job queues 1 waiting notice');
    assert.ok(kicks >= 1, 'contrast: kick called on delivered waiting job');
  });

  test('if the job was already marked read (via inbox) before deliver returns delivered, wakeDue does NOT queue a second waiting notice', T, async (t) => {
    const { ctx } = setupOrca(t);
    const [made] = await ctx.seed([{ n: 1, toBot: 'kb', wake: true, body: 'race with inbox', expires: T0 + DAY }]);
    const tools = createTools({ store: ctx.store, identity: A, address: ORCA_ADDRESS, account: ACCOUNT_A, clock: () => NOW });

    await wakeDue(ctx.store, {
      lease: ctx.lease,
      bots: BOTS,
      address: ORCA_ADDRESS,
      kick: () => {},
      now: NOW,
      log: () => {},
      deliver: async () => {
        // While Orca mail is in flight, the bot reads the job via inbox (which marks it read and queues 1 waiting notice).
        const r = await tools.inbox({}, { chat: 'orca-home:kb' });
        assert.equal(r.status, 'ok');
        assert.equal(noticeRows(ctx.store).length, 1, 'set-up: inbox queued 1 waiting notice');
        return { outcome: 'delivered', messageId: 'm-race' };
      },
    });

    assert.equal(noticeRows(ctx.store).length, 1, 'wakeDue must not queue a second waiting notice');
    assert.equal(readRequests(ctx.store).length, 1, 'no second read queued');
  });

  test('no waiting notice for allowed-in-advance job, fyi notice, end of a job, or report; reading a waiting notice via Orca mail triggers none', T, async (t) => {
    const { ctx } = setupOrca(t);
    allow(ctx.store, { from: ID_B, name: 'kb', now: T0 - DAY });

    // Allowed job from B, fyi from C (also simulates receiving a waiting notice!), report, and end.
    const [advJob, fyiNotice] = await ctx.seed([
      { n: 1, from: B, toBot: 'kb', wake: true, body: 'allowed job', expires: T0 + DAY },
      { n: 2, from: C, toBot: 'kb', wake: false, body: 'Your job aaaa waits there for the user\'s yes. Your user can answer in Codex, in the chat kb/home.', expires: T0 + DAY },
    ]);
    ctx.store.db.prepare(
      `INSERT INTO messages (message_id, kind, from_id, from_bot, to_bot, to_chat, body, created, expires, state, wake, account, outcome)
       VALUES ('report-1', 'report', '', '', 'kb', '', 'Your notice was not read', ?, ?, 'unread', 1, '', '')`,
    ).run(T0, T0 + DAY);
    ctx.store.db.prepare(
      `INSERT INTO messages (message_id, kind, from_id, from_bot, from_address, to_bot, to_chat, reply_to, body, created, expires, state, wake, account, outcome)
       VALUES ('end-1', 'end', ?, 'kb-b', ?, 'kb', '', ?, 'done', ?, ?, 'unread', 1, '', '')`,
    ).run(ID_B, `${ADDRESS.get(B)}/kb-b`, REPLY_TO, T0, T0 + DAY);

    const mails = [];
    await wakeDue(ctx.store, {
      lease: ctx.lease,
      bots: BOTS,
      address: ORCA_ADDRESS,
      kick: () => {},
      now: NOW,
      log: () => {},
      deliver: async ({ text }) => {
        mails.push(text);
        return { outcome: 'delivered', messageId: `m-${mails.length}` };
      },
    });

    assert.equal(messageState(ctx.store, advJob.id), 'read');
    assert.equal(messageState(ctx.store, fyiNotice.id), 'read');
    const fyiMail = mails.find((m) => m.includes('waits there for the user\'s yes'));
    assert.ok(fyiMail, 'set-up: waiting notice delivered');
    assert.equal(split(fyiMail, LAST_MAIL).close, CLOSE_INFO);
    assert.deepEqual(noticeRows(ctx.store), [], 'none of allowed/fyi/report/end queued a waiting notice');

    // Contrast: a waiting job from C (not allowed) DOES queue one waiting notice.
    const [waitJob] = await seedWith(ctx, [{ n: 3, from: C, toBot: 'kb', wake: true, replyTo: `${ADDRESS.get(C)}/ops/home`, body: 'needs yes', expires: T0 + DAY }]);
    await wakeDue(ctx.store, {
      lease: ctx.lease,
      bots: BOTS,
      address: ORCA_ADDRESS,
      kick: () => {},
      now: NOW + MINUTE,
      log: () => {},
      deliver: async () => ({ outcome: 'delivered', messageId: 'm-wait' }),
    });
    assert.equal(messageRow(ctx.store, waitJob.id).start, 'waits');
    assert.equal(noticeRows(ctx.store).length, 1, 'contrast: waiting job from C queued 1 waiting notice');
  });

  test('when reply_to belongs to no friend (unknown, empty/null, unconfirmed, removed, duplicate), Orca mail uses WAITS_LATER, omits "Heyfleet tells the sender that it waits.", and queues no waiting notice', T, async (t) => {
    const { ctx } = setupOrca(t);
    const unconfirmed = peer(0x77, 'owner/mac-unconf-orca/codex');
    const removedPeer = peer(0x78, 'owner/mac-rem-orca/codex');
    const dup1 = peer(0x79, 'owner/mac-dup-orca/codex');
    const dup2 = peer(0x7a, 'owner/mac-dup-orca/codex');
    addOn(ctx.store, A, unconfirmed);
    befriendOn(ctx.store, A, removedPeer);
    removeFriend(ctx.store, { peerId: removedPeer.id, now: T0 - MINUTE });
    befriendOn(ctx.store, A, dup1);
    befriendOn(ctx.store, A, dup2);

    const made = await seedWith(ctx, [
      { n: 1, toBot: 'kb', wake: true, replyTo: 'ghost/no-mac/codex/x/home', body: 'unknown' },
      { n: 2, toBot: 'kb', wake: true, body: 'null-reply-to' },
      { n: 3, toBot: 'kb', wake: true, body: 'empty-reply-to' },
      { n: 4, toBot: 'kb', wake: true, replyTo: `${ADDRESS.get(unconfirmed)}/x/home`, body: 'unconfirmed' },
      { n: 5, toBot: 'kb', wake: true, replyTo: `${ADDRESS.get(removedPeer)}/x/home`, body: 'removed' },
      { n: 6, toBot: 'kb', wake: true, replyTo: `${ADDRESS.get(dup1)}/x/home`, body: 'duplicate' },
    ]);
    ctx.store.db.prepare(`UPDATE messages SET reply_to = NULL WHERE message_id = ?`).run(made[1].id);
    ctx.store.db.prepare(`UPDATE messages SET reply_to = '' WHERE message_id = ?`).run(made[2].id);

    const badTexts = [];
    await wakeDue(ctx.store, {
      lease: ctx.lease,
      bots: BOTS,
      address: ORCA_ADDRESS,
      kick: () => {},
      now: NOW,
      log: () => {},
      deliver: async ({ text }) => {
        badTexts.push(text);
        return { outcome: 'delivered', messageId: `m-ok-${badTexts.length}` };
      },
    });

    assert.equal(badTexts.length, made.length, 'every no-friend job was delivered as Orca mail');
    for (let i = 0; i < made.length; i += 1) {
      const m = made[i];
      const parsed = split(badTexts[i], LAST_MAIL);
      assert.equal(parsed.text, m.body, m.body);
      assert.equal(parsed.close, closeWaits(m.id), m.body);
      assert.ok(parsed.head.includes(WAITS_LATER), `${m.body}: uses WAITS_LATER when no waiting notice will be queued:\n${parsed.head.join('\n')}`);
      assert.ok(!badTexts[i].includes('Heyfleet tells the sender'), `${m.body}: omits "Heyfleet tells the sender" when nothing is queued`);
      assert.equal(messageState(ctx.store, m.id), 'read', m.id);
      assert.equal(messageRow(ctx.store, m.id).start, 'waits', m.id);
    }
    assert.equal(readRequests(ctx.store).length, made.length, 'reads still queued');
    assert.deepEqual(noticeRows(ctx.store), [], 'no waiting notice queued for any unsendable reply_to');

    // Contrast: a valid reply_to belonging to confirmed friend B uses WAITS_FIRST and queues 1 waiting notice.
    const [validMade] = await seedWith(ctx, [{ n: 7, toBot: 'kb', wake: true, replyTo: REPLY_TO, body: 'valid reply_to' }]);
    const validTexts = [];
    await wakeDue(ctx.store, {
      lease: ctx.lease,
      bots: BOTS,
      address: ORCA_ADDRESS,
      kick: () => {},
      now: NOW + MINUTE,
      log: () => {},
      deliver: async ({ text }) => {
        validTexts.push(text);
        return { outcome: 'delivered', messageId: 'm-valid' };
      },
    });
    assert.equal(validTexts.length, 1, 'contrast: valid job delivered');
    assert.ok(split(validTexts[0], LAST_MAIL).head.includes(WAITS_FIRST), 'contrast: confirmed friend uses WAITS_FIRST');
    assert.ok(validTexts[0].includes('Heyfleet tells the sender that it waits.'), 'contrast: confirmed friend includes waiting-notice sentence');
    assert.equal(noticeRows(ctx.store).length, 1, 'contrast: valid reply_to queues 1 waiting notice');
    assert.equal(noticeRows(ctx.store)[0].payload.waitsFor, validMade.id, 'contrast: waitsFor carries job id');
  });
});

describe('startWaker and startOrcaMailroom wire address and kick for waiting notices', () => {
  test('startWaker forwards address and kick to wakeDue when delivering a waiting job', T, async (t) => {
    const base = Date.now() - MINUTE;
    const { ctx } = setupOrca(t, { base });
    const [made] = await seedWith(ctx, [{ n: 1, toBot: 'kb', wake: true, body: 'via startWaker', created: base, expires: base + DAY }], { now: base + 1000 });
    let kicks = 0;
    const waker = startWaker({
      store: ctx.store,
      lease: ctx.lease,
      getBots: () => BOTS,
      address: ORCA_ADDRESS,
      kick: () => { kicks += 1; },
      everyMs: 20,
      log: () => {},
      deliver: async () => ({ outcome: 'delivered', messageId: 'm-sw' }),
    });
    t.after(() => waker.stop());

    await waitFor(() => messageState(ctx.store, made.id) === 'read', { timeoutMs: 5000, what: 'job delivered via startWaker' });
    const rows = noticeRows(ctx.store);
    assert.equal(rows.length, 1, 'startWaker queued 1 waiting notice');
    assert.equal(
      rows[0].payload.body,
      `Your job ${made.id} waits there for the user's yes. Your user can answer in Orca, in the chat kb/home.`,
    );
    assert.ok(kicks >= 1, 'startWaker called kick');
  });

  test('startOrcaMailroom publishes the waiting notice to Google after Orca accepts a waiting job mail', posixOnly, async (t) => {
    const s = scratch(t, 'orca-mr-wait-notice-');
    const home = path.join(s.dir, 'home');
    const base = Date.now() - MINUTE;
    const ctx = orcaStore(s, home, { base, identity: true });
    ctx.lease.release();
    const kb = makeBotFolder(home, 'kb', KB_ID);
    const fake = fakeOrca({ ps: psOf([botHome(kb.path, 'kb', [ownChat(HOME_S)])]) });
    const orcaBin = fakeOrcaBin(path.join(s.dir, 'fake-orca'), { stdout: JSON.stringify({ ok: true, result: { messageId: 'orca-m-1' } }) + '\n', code: 0 });
    const term = terminals(t);
    const google = fakeGoogle({ emptyWaitMs: 20 });
    google.addSubscription(`inbox-${idText(A.id)}`);
    google.addSubscription(`dir-${idText(A.id)}`);
    const errors = [];

    const running = await startOrcaMailroom({
      home,
      orcaBin: orcaBin.bin,
      orca: fake.orca,
      openTerminal: term.openTerminal,
      closeTerminal: term.closeTerminal,
      pubsub: google.client('orca'),
      tokens: TOKENS,
      certs,
      mailroom: { ...FAST, onError: (e) => errors.push(e) },
      wakeEveryMs: 20,
      botsEveryMs: 50,
      log: () => {},
    });
    t.after(() => within(running.stop(), 10_000, 'stop()'));

    const check = openStore(ctx.file);
    s.onCleanup(() => check.close());

    const now = Date.now();
    const m = notice({ n: 1, toBot: 'kb', wake: true, body: 'please audit this change', created: now - 1000, expires: now + HOUR });
    await google.client('sender').publish('messages', [{ data: m.pulled.data, attributes: m.pulled.attributes }]);

    await waitFor(() => messageState(check, m.idHex) === 'read', { timeoutMs: 15_000, what: 'job delivered to Orca' });
    await waitFor(
      () => google.published.some((p) => p.topic === 'messages' && p.message.attributes.k === 'notice' && p.message.attributes.to === idText(B.id)),
      { timeoutMs: 15_000, what: 'waiting notice published back to sender' },
    );

    const outNotice = google.published.find((p) => p.topic === 'messages' && p.message.attributes.k === 'notice' && p.message.attributes.to === idText(B.id));
    const [signed] = unframe(Buffer.from(open(B.xwingSeed, outNotice.message.attributes, outNotice.message.data)));
    const decoded = decodeSigned(signed);
    assert.equal(decoded.kind, 'notice');
    assert.equal(decoded.payload.wake, false, 'waiting notice is for information (wake: false)');
    assert.equal(decoded.payload.fromBot, 'kb');
    assert.equal(decoded.payload.body, `Your job ${m.idHex} waits there for the user's yes. Your user can answer in Orca, in the chat kb/home.`);
    assert.deepEqual(errors.map((e) => e.message), [], 'no mailroom errors');
  });
});
