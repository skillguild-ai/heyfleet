// Tests for the issue 14 review round, R1: the lease at the network boundary.
// Interface: work/issue-14-tools/interface-round2.md R1 (core/pinned.js pin
//   and bindPubSub; every mailroom path uses it, so an old holder paused
//   anywhere before a request reaches no fetch).
// Review: work/review-pr-38/review.md, first must-fix: "I paused access-token
//   lookup, let another holder take over and verified the old lease was lost.
//   Resuming still reached fetch for a directory pull, a notice publish and a
//   card publish. A separate takeover during directory acknowledgement also
//   let the ack through."
//
// The Pub/Sub client is the real one (core/pubsub.js createPubSub) against a
// local server on 127.0.0.1 that counts requests (helpers/google-http.js). The
// stores and leases are real, in scratch folders under <repo>/.tmp.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pin, bindPubSub } from '../../core/pinned.js';
import { leaseLostError } from '../../core/lease.js';
import { readDirectory, publishCard, refreshCard, directorySubscription } from '../../core/directory.js';
import { createPublisher } from '../../core/publisher.js';
import {
  A, B, T0, NOW, HOUR, ACCOUNT_A, hex, mid, req,
  setup, takeOver, loseAndRetake, leaseLost,
} from './helpers/messages.js';
import { befriendOn, cardOf } from './helpers/peers.js';
import { localGoogle, received, pausableTokens, realPubSub } from './helpers/google-http.js';

const T = { timeout: 30_000 };
const ADDRESS_A = 'owner/mac-a/claude-code';
const lostError = () => leaseLostError();

// ------------------------------------------------------------ pin

test('R1 pin: a lease that is not held throws AGENT_MSG_LEASE_LOST at once', T, async (t) => {
  const never = setup(t, { prefix: 'issue14-pin-', acquire: false });
  assert.throws(() => pin(never.lease), leaseLost);

  const ctx = setup(t, { prefix: 'issue14-pin-' });
  await takeOver(ctx.s, ctx.file);
  assert.throws(() => pin(ctx.lease), leaseLost, 'taken over before pin');
});

test('R1 pin: stillMine passes while the lease is held under the pinned generation, and throws after a take-over', T, async (t) => {
  const ctx = setup(t, { prefix: 'issue14-pin-' });
  const stillMine = pin(ctx.lease);
  assert.equal(typeof stillMine, 'function');
  stillMine();
  stillMine();
  await takeOver(ctx.s, ctx.file);
  assert.throws(() => stillMine(), leaseLost);
});

test('R1 pin: stillMine throws once the same Lease object took the lease again under a new generation', T, async (t) => {
  const ctx = setup(t, { prefix: 'issue14-pin-' });
  const stillMine = pin(ctx.lease);
  await loseAndRetake(ctx.s, ctx.file, ctx.lease);
  assert.equal(ctx.lease.check(), true, 'the Lease holds the lease again');
  assert.throws(() => stillMine(), leaseLost, 'the pinned generation is gone');
  pin(ctx.lease)(); // a new pin of the new generation passes
});

// ------------------------------------------------------------ bindPubSub

// A client that records each call with its arguments, and calls opts.guard
// when asked to (as the real client does right before a request).
function recordingClient(events = []) {
  const calls = [];
  const make = (op, answer) => async (...args) => {
    events.push(op);
    calls.push({ op, args });
    const opts = args[args.length - 1];
    opts?.guard?.();
    events.push(`${op} request`);
    return answer;
  };
  return {
    calls,
    events,
    publish: make('publish', ['srv-1']),
    pull: make('pull', [{ ackId: 'ack-1' }]),
    acknowledge: make('acknowledge', undefined),
    seek: make('seek', undefined),
  };
}

const OPS = [
  ['publish', (p) => p.publish('messages', [{ data: Buffer.from('x'), attributes: { v: '1' } }]), (args) => {
    assert.equal(args[0], 'messages');
    assert.deepEqual(args[1], [{ data: Buffer.from('x'), attributes: { v: '1' } }]);
  }],
  ['pull', (p) => p.pull('dir-x', { maxMessages: 7 }), (args) => {
    assert.equal(args[0], 'dir-x');
    assert.equal(args[1].maxMessages, 7, 'the caller\'s options are passed on');
  }],
  ['acknowledge', (p) => p.acknowledge('dir-x', ['ack-1', 'ack-2']), (args) => {
    assert.equal(args[0], 'dir-x');
    assert.deepEqual(args[1], ['ack-1', 'ack-2']);
  }],
  ['seek', (p) => p.seek('dir-x', T0), (args) => {
    assert.equal(args[0], 'dir-x');
    assert.equal(args[1], T0);
  }],
];

test('R1 bindPubSub gives publish, pull, acknowledge and seek', () => {
  const bound = bindPubSub(recordingClient(), () => {});
  for (const op of ['publish', 'pull', 'acknowledge', 'seek']) assert.equal(typeof bound[op], 'function', op);
});

for (const [op, call, checkArgs] of OPS) {
  test(`R1 bindPubSub ${op}: stillMine first, then the client's method with a guard that runs stillMine`, async () => {
    const events = [];
    const client = recordingClient(events);
    const stillMine = () => events.push('stillMine');
    const out = await call(bindPubSub(client, stillMine));
    assert.equal(client.calls.length, 1);
    const { args } = client.calls[0];
    checkArgs(args);
    assert.equal(typeof args[args.length - 1]?.guard, 'function', 'a guard is passed');
    assert.deepEqual(events, ['stillMine', op, 'stillMine', `${op} request`], 'stillMine before the call and inside the guard');
    if (op === 'publish') assert.deepEqual(out, ['srv-1'], 'the answer is passed back');
    if (op === 'pull') assert.deepEqual(out, [{ ackId: 'ack-1' }], 'the answer is passed back');
  });

  test(`R1 bindPubSub ${op}: a lost lease throws AGENT_MSG_LEASE_LOST and the client is not called`, async () => {
    const client = recordingClient();
    await assert.rejects(call(bindPubSub(client, () => { throw lostError(); })), leaseLost);
    assert.equal(client.calls.length, 0);
  });

  test(`R1 bindPubSub ${op}: a lease lost after the call began stops it at the guard`, async () => {
    const events = [];
    const client = recordingClient(events);
    let n = 0;
    const stillMine = () => {
      n += 1;
      if (n >= 2) throw lostError();
    };
    await assert.rejects(call(bindPubSub(client, stillMine)), leaseLost);
    assert.deepEqual(events, [op], 'the guard stopped it before the request');
  });
}

test('R1 bindPubSub: with the caller\'s own guard, stillMine runs first, then the caller\'s guard', async () => {
  for (const [op, call] of [
    ['pull', (p, guard) => p.pull('dir-x', { guard })],
    ['acknowledge', (p, guard) => p.acknowledge('dir-x', ['ack-1'], { guard })],
    ['publish', (p, guard) => p.publish('messages', [{ data: Buffer.from('x') }], { guard })],
    ['seek', (p, guard) => p.seek('dir-x', T0, { guard })],
  ]) {
    const events = [];
    const client = recordingClient(events);
    await call(bindPubSub(client, () => events.push('stillMine')), () => events.push('caller guard'));
    assert.deepEqual(events, ['stillMine', op, 'stillMine', 'caller guard', `${op} request`], op);

    const stopped = [];
    const lostClient = recordingClient(stopped);
    let n = 0;
    await assert.rejects(
      call(bindPubSub(lostClient, () => {
        n += 1;
        if (n >= 2) throw lostError();
      }), () => stopped.push('caller guard')),
      leaseLost,
    );
    assert.deepEqual(stopped, [op], `${op}: the caller's guard does not run after a lost lease`);
  }
});

// ------------------------------------------------------------ R1 at the network boundary

// Starts `work()`, waits until the access-token lookup number `at` has begun,
// lets another holder take the lease over, then lets the lookup go on.
async function takeOverDuringToken(ctx, tokens, at, work) {
  const pause = tokens.pauseAt(at);
  const running = work();
  running.catch(() => {}); // awaited by the caller
  await pause.reached;
  await takeOver(ctx.s, ctx.file);
  assert.equal(ctx.lease.check(), false, 'set-up: the old holder lost the lease');
  pause.release();
  return { running }; // wrapped: an async function would adopt the promise
}

test('R1 review reproduction: a take-over during the token lookup of a directory pull: no pull reaches Google, LEASE_LOST', T, async (t) => {
  const ctx = setup(t, { prefix: 'issue14-r1-' });
  const google = await localGoogle(t);
  const tokens = pausableTokens();
  t.after(() => tokens.releaseAll());
  const pubsub = realPubSub(google.endpoint, tokens.tokens);
  const { running } = await takeOverDuringToken(ctx, tokens, 1, () =>
    readDirectory({ lease: ctx.lease, pubsub, subscription: directorySubscription(A.id), clock: () => NOW, sleep: async () => {}, minEmptyGapMs: 0 }),
  );
  await assert.rejects(running, leaseLost);
  assert.equal(tokens.calls, 1, 'set-up: the pull looked up its token');
  assert.equal(google.count('pull'), 0, 'no pull request reached the server');
  assert.equal(google.requests.length, 0);
});

test('R1 review reproduction: a take-over during the token lookup of a directory acknowledgement: no ack reaches Google, LEASE_LOST', T, async (t) => {
  const ctx = setup(t, { prefix: 'issue14-r1-' });
  const { data, attributes } = cardOf(B);
  const google = await localGoogle(t, { pulls: [{ receivedMessages: [received(1, { data, attributes })] }] });
  const tokens = pausableTokens();
  t.after(() => tokens.releaseAll());
  const pubsub = realPubSub(google.endpoint, tokens.tokens);
  // Lookup 1 is the pull; lookup 2 is the acknowledgement of its batch.
  const { running } = await takeOverDuringToken(ctx, tokens, 2, () =>
    readDirectory({ lease: ctx.lease, pubsub, subscription: directorySubscription(A.id), clock: () => NOW, sleep: async () => {}, minEmptyGapMs: 0 }),
  );
  await assert.rejects(running, leaseLost);
  assert.equal(google.count('pull'), 1, 'set-up: one pull went out before the take-over');
  assert.equal(google.count('acknowledge'), 0, 'no acknowledge request reached the server');
});

test('R1 review reproduction: a take-over during the token lookup of a card publish: no publish reaches Google, LEASE_LOST', T, async (t) => {
  const ctx = setup(t, { prefix: 'issue14-r1-' });
  const google = await localGoogle(t);
  const tokens = pausableTokens();
  t.after(() => tokens.releaseAll());
  const pubsub = realPubSub(google.endpoint, tokens.tokens);
  const { running } = await takeOverDuringToken(ctx, tokens, 1, () =>
    publishCard({ lease: ctx.lease, pubsub, identity: A, address: ADDRESS_A, account: ACCOUNT_A, now: T0 }),
  );
  await assert.rejects(running, leaseLost);
  assert.equal(google.count('publish'), 0, 'no publish request reached the server');
});

test('R1: a take-over during the token lookup of a card refresh: no publish reaches Google, LEASE_LOST', T, async (t) => {
  const ctx = setup(t, { prefix: 'issue14-r1-' });
  const google = await localGoogle(t);
  const tokens = pausableTokens();
  t.after(() => tokens.releaseAll());
  const pubsub = realPubSub(google.endpoint, tokens.tokens);
  const { running } = await takeOverDuringToken(ctx, tokens, 1, () =>
    refreshCard({ lease: ctx.lease, pubsub, identity: A, address: ADDRESS_A, account: ACCOUNT_A, now: T0 }),
  );
  await assert.rejects(running, leaseLost);
  assert.equal(google.count('publish'), 0, 'no publish request reached the server');
});

test('R1 review reproduction: a take-over during the token lookup of a notice publish: no publish reaches Google, LEASE_LOST', T, async (t) => {
  const ctx = setup(t, { prefix: 'issue14-r1-' });
  befriendOn(ctx.store, A, B);
  const google = await localGoogle(t);
  const tokens = pausableTokens();
  t.after(() => tokens.releaseAll());
  const pubsub = realPubSub(google.endpoint, tokens.tokens);
  const handler = createPublisher({
    lease: ctx.lease,
    identity: A,
    pubsub,
    account: ACCOUNT_A,
    tokens: tokens.tokens,
    clock: () => NOW,
  });
  const row = {
    requestId: hex(req(7)),
    kind: 'notice',
    created: NOW,
    payload: { messageId: hex(mid(7)), to: hex(B.id), fromBot: 'kb-a', toBot: 'kb', toChat: '', replyTo: 'owner/mac-a/claude-code/kb-a/home', wake: false, body: 'checked', created: T0, expires: T0 + HOUR }, // issue 43: replyTo
  };
  const { running } = await takeOverDuringToken(ctx, tokens, 1, () => handler(row));
  await assert.rejects(running, leaseLost);
  assert.equal(google.count('publish'), 0, 'no publish request reached the server');
});

test('R1: a lease lost and taken again by the same Lease during a token lookup: the old pull reaches no server', T, async (t) => {
  const ctx = setup(t, { prefix: 'issue14-r1-' });
  const google = await localGoogle(t);
  const tokens = pausableTokens();
  t.after(() => tokens.releaseAll());
  const pubsub = realPubSub(google.endpoint, tokens.tokens);
  const pause = tokens.pauseAt(1);
  const running = readDirectory({ lease: ctx.lease, pubsub, subscription: directorySubscription(A.id), clock: () => NOW, sleep: async () => {}, minEmptyGapMs: 0 });
  running.catch(() => {});
  await pause.reached;
  await loseAndRetake(ctx.s, ctx.file, ctx.lease);
  pause.release();
  await assert.rejects(running, leaseLost);
  assert.equal(google.requests.length, 0, 'the old generation sent nothing');
});
