// The line of a waiting job in Orca mail and inbox when the choice is on
// (step 7 of the change hand-over-jobs-with-trust-per-friend, after the review
// of 2026-12-25; CHOICE_SWITCH.orca switched on after the first round of live
// checks on 2026-12-26): wakeDue, startWaker (plugins/orca/lib/waker.js) and
// startOrcaToolServer (plugins/orca/bin/server.js) take an optional `choice`
// that overrides CHOICE_SWITCH.orca. With choice left out or true, the mail
// and inbox of a waiting job name show_choice; with choice false, they ask in
// words.
// Written from the requirement and the interface, not from the code: spec
// chat-views "Where each app shows the choice and the panel"; message-delivery
// "Reading a notice" (Orca mail carries the same text as inbox); design.md
// decisions 18 and 55.
//
// Jobs are stored through receiveBatch in a real Orca store (helpers
// orcaStore), as in jobs-mail.test.js; deliver is a stand-in that records each
// mail.

process.env.TZ = 'UTC';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { wakeDue, startWaker } from '../../../plugins/orca/lib/waker.js';
import { startOrcaToolServer } from '../../../plugins/orca/bin/server.js';
import { localTime } from '../../../core/sent.js';
import { receiveBatch } from '../../../core/receive.js';
import { scratch } from '../../core/helpers/procs.js';
import { heldClock } from '../../core/fixtures/held-clock.js';
import { mcpStreams, mcpClient } from '../../core/helpers/mcp-client.js';
import { A, B, T0, SECOND, MINUTE, DAY, ADDRESS, ACCOUNT_B, REPLY_TO, SUBSCRIPTION, certs, fakePubSub } from '../../core/helpers/messages.js';
import { jobFrom } from '../../core/helpers/ends.js';
import { LAST_MAIL, closeWaits, JOB_WAITS_TOLD, JOB_WAITS, JOB_WHEN_OVER } from '../../core/helpers/answers.js';
import { JOB_CHOICE_TOLD_ORCA, JOB_CHOICE_ORCA } from '../../core/helpers/choice-page.js';
import { KQ_ID, HOME_S, makeBotFolder, psOf, chatsOf, botHome, ownChat, fakeOrca, orcaStore, holdHome } from './helpers.js';

const T = { timeout: 30_000 };
const OWN = 'owner/mac-a/orca';
const ARRIVED = T0 + MINUTE;
const NOW = T0 + 5 * MINUTE;
const FROM_B = `${ADDRESS.get(B)}/kq-b`;
const BODY = 'run the tests and send me the result';
const jobFirst = (id, created) =>
  `[heyfleet notice — job ${id}, from ${FROM_B}, Heyfleet: no valid version received, reply to ${REPLY_TO}, account ${ACCOUNT_B} (label only), sent ${localTime(created)}]`;

function world(t, { heldAt } = {}) {
  const s = scratch(t, 'orca-choice-');
  // Held before the lease is made, which takes Date.now as it is then (2027-01-02).
  const held = heldAt === undefined ? null : heldClock(t, heldAt);
  const ctx = orcaStore(s, path.join(s.dir, 'home'));
  holdHome(ctx.store, 'kq');
  const bots = new Map([['kq', { name: 'kq', id: KQ_ID, path: path.join(s.dir, 'bots', 'kq') }]]);
  const mails = [];
  const w = { s, held, ctx, store: ctx.store, bots, mails };
  w.deliver = async (call) => {
    mails.push(call);
    return { outcome: 'delivered', messageId: `orca-mail-${mails.length}` };
  };
  w.wake = (opts = {}) =>
    wakeDue(ctx.store, { lease: ctx.lease, bots, deliver: w.deliver, now: NOW, log: () => {}, address: OWN, kick: () => {}, ...opts });
  w.arrive = async (opts = {}) => {
    const job = jobFrom({ created: ARRIVED - SECOND, body: BODY, ...opts });
    const out = await receiveBatch({ lease: ctx.lease, pubsub: fakePubSub(), subscription: SUBSCRIPTION, identity: A, batch: [job.pulled], now: ARRIVED, certs });
    assert.equal(out.results[0].result, 'stored', `set-up: stored (${out.results[0].reason})`);
    return job.idHex;
  };
  return w;
}

test('wakeDue with choice left out (the default) or true: the mail of a job that waits says to call show_choice and wait, and that Heyfleet tells the sender', T, async (t) => {
  for (const opts of [{}, { choice: true }]) {
    await t.test(JSON.stringify(opts), async (st) => {
      const w = world(st);
      const id = await w.arrive();
      await w.wake(opts);
      assert.equal(w.mails.length, 1, JSON.stringify(opts));
      assert.equal(w.mails[0].text, [jobFirst(id, ARRIVED - SECOND), JOB_CHOICE_TOLD_ORCA, JOB_WHEN_OVER, LAST_MAIL, BODY, closeWaits(id)].join('\n'), JSON.stringify(opts));
    });
  }
});

test('wakeDue with choice left out or true, a reply-to that cannot be told: the show_choice line without the sentence that Heyfleet tells the sender', T, async (t) => {
  for (const opts of [{}, { choice: true }]) {
    await t.test(JSON.stringify(opts), async (st) => {
      const w = world(st);
      const id = await w.arrive({ replyTo: 'owner/mac-z/codex/kq-b/home' });
      await w.wake(opts);
      assert.equal(w.mails[0].text.split('\n')[1], JOB_CHOICE_ORCA, JSON.stringify(opts));
      assert.equal(w.mails[0].text.split('\n').at(-1), closeWaits(id), JSON.stringify(opts));
    });
  }
});

test('wakeDue with choice false: overrides the switch and asks in words', T, async (t) => {
  const w = world(t);
  const id = await w.arrive();
  await w.wake({ choice: false });
  assert.equal(w.mails[0].text, [jobFirst(id, ARRIVED - SECOND), JOB_WAITS_TOLD, JOB_WHEN_OVER, LAST_MAIL, BODY, closeWaits(id)].join('\n'));
  assert.ok(!w.mails[0].text.includes('show_choice'));
});

test('wakeDue with choice false, a reply-to that cannot be told: the line that asks in words without the sentence', T, async (t) => {
  const w = world(t);
  await w.arrive({ replyTo: 'owner/mac-z/codex/kq-b/home' });
  await w.wake({ choice: false });
  assert.equal(w.mails[0].text.split('\n')[1], JOB_WAITS);
});

for (const [what, extra, line] of [
  ['choice true', { choice: true }, JOB_CHOICE_TOLD_ORCA],
  ['choice left out', {}, JOB_CHOICE_TOLD_ORCA],
  ['choice false', { choice: false }, JOB_WAITS_TOLD],
]) {
  test(`startWaker hands ${what} on to each round`, T, async (t) => {
    // The waker reads Date.now and repeats its round on setInterval: the test
    // holds both, at the time for which the job is seeded (2027-01-02).
    const w = world(t, { heldAt: NOW });
    await w.arrive();
    const errors = [];
    let rounds = 0; // every round asks for the bots once
    const running = startWaker({
      store: w.store, lease: w.ctx.lease, deliver: w.deliver, getBots: async () => { rounds += 1; return w.bots; }, everyMs: 10, log: () => {},
      onError: (e) => errors.push(e), address: OWN, kick: () => {}, ...extra,
    });
    const stop = () => w.held.finish(running.stop(), 'stop()', 5000);
    w.s.onCleanup(stop);
    // Waited on the held clock, so that no real time decides: when no round
    // mails it, the test fails at once by assertion (2027-01-02).
    await w.held.until(() => w.mails.length === 1, 'the mail of the job', 5000);
    await w.held.until(() => rounds > 1, 'a round after everyMs');
    // To 1 ms before the next interval round, so that it is due right after stop()
    // is called and a stop() that takes effect late lets it start (2027-01-02).
    await w.held.advance(9);
    // Counted before the call: a round that stop() itself starts counts too (2027-01-02).
    const atStop = rounds;
    await stop();
    await w.held.advance(100);
    assert.equal(rounds, atStop, 'no round after stop()');
    assert.equal(w.mails[0].text.split('\n')[1], line);
    assert.deepEqual(errors, []);
  });
}

test('startOrcaToolServer inbox for a waiting job: calls show_choice by default (choice omitted), and asks in words with choice false', T, async (t) => {
  for (const [what, extra, firstLine, againLine] of [
    ['choice left out', {}, JOB_CHOICE_TOLD_ORCA, JOB_CHOICE_ORCA],
    ['choice false', { choice: false }, JOB_WAITS_TOLD, JOB_WAITS],
  ]) {
    await t.test(what, async (st) => {
      const s = scratch(st, 'orca-inbox-choice-');
      const home = path.join(s.dir, 'home');
      const base = Date.now() - MINUTE;
      const ctx = orcaStore(s, home, { base, identity: true });
      const kq = makeBotFolder(home, 'kq', KQ_ID);
      holdHome(ctx.store, 'kq');
      const job = jobFrom({ created: base, expires: base + DAY, body: BODY });
      const out = await receiveBatch({ lease: ctx.lease, pubsub: fakePubSub(), subscription: SUBSCRIPTION, identity: A, batch: [job.pulled], now: base + SECOND, certs });
      assert.equal(out.results[0].result, 'stored', `${what}: stored`);
      ctx.lease.release();
      const kqChats = chatsOf('kq', [{ id: HOME_S, home: true }]);
      const fake = fakeOrca({ ps: psOf([botHome(kq.path, 'kq', [ownChat(HOME_S)])]), chats: { [KQ_ID]: kqChats, kq: kqChats } });
      const { input, output } = mcpStreams();
      const client = mcpClient(input, output, { timeoutMs: 15_000 });
      const server = await startOrcaToolServer({
        home, env: { PATH: '/usr/bin:/bin', ORCA_AGENT_SESSION_ID: HOME_S }, orca: fake.orca, input, output, submitTimeoutMs: 300, ...extra,
      });
      s.onCleanup(async () => {
        client.end();
        await server.closed;
      });
      await client.initialize();
      const first = await client.text('inbox', { id: job.idHex });
      assert.equal(first.split('\n')[1], firstLine, `${what} first read: ${first}`);
      const again = await client.text('inbox', { id: job.idHex });
      assert.equal(again.split('\n')[1], againLine, `${what} read again: ${again}`);
    });
  }
});
