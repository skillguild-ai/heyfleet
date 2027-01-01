// Tests for starting child processes together (identity-child.js and
// open-child.js through scratch(t)): requests with the same `at` value given
// in one synchronous turn form one group. Each child of the group sends
// { type: 'armed', of: <rid> } once it has the request and then waits, on no
// clock; once every child of the group has armed, the helper releases them
// all at once, and only then does each run and reply. The value of `at` is
// only the group's name, not a time. Without `at`, a child runs at once and
// sends no armed. Written from the requirement and the public interface,
// before the code (2027-01-01).
//
// The barrier is checked without a clock: the test holds back the request
// of one child of a group (holdBack), so that child cannot arm, and the other
// must not run meanwhile. A request without `at` to the armed child is
// answered over the same ordered channel, so when its reply is in, the armed
// message of the earlier request is in too, and a child that ran on its own
// would have replied before it. Holding back the request stands in for
// stopping the child with SIGSTOP, which Windows does not have (2027-01-01).
// Reading taken: a child sends armed as soon as it gets the request, before
// it handles a later message, and once released runs its operation with no
// further wait on the event loop.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { scratch } from './procs.js';

// A hang-safety bound for each test, never a verdict.
const T = { timeout: 60_000 };

// Follows a promise without leaving a rejection unhandled (a child killed at
// cleanup rejects its pending requests).
function watch(promise) {
  const w = { settled: false, ok: undefined, value: undefined, error: undefined };
  w.done = Promise.resolve(promise).then(
    (value) => Object.assign(w, { settled: true, ok: true, value }),
    (error) => Object.assign(w, { settled: true, ok: false, error }),
  );
  return w;
}

const armedOf = (child) => child.messages.filter((m) => m?.type === 'armed');

// The first armed message of a child, past or future, waited for on no timer.
function nextArmed(child) {
  const found = armedOf(child)[0];
  if (found) return Promise.resolve(found);
  return new Promise((resolve) => {
    const on = (m) => {
      if (m?.type !== 'armed') return;
      child.proc.off('message', on);
      resolve(m);
    };
    child.proc.on('message', on);
  });
}

// Holds back each request with an `at` that the test gives to `child`, at the
// test's end of the channel: the child does not get it, so it cannot arm for
// it. Every other message (a request without at, a release) goes through.
// send() sends the held requests on in their order, with the child's own
// send; drop() puts that send back and forgets them.
function holdBack(child) {
  const send = child.proc.send;
  const held = [];
  child.proc.send = function holding(message, ...rest) {
    if (message?.at === undefined || message?.at === null) return Reflect.apply(send, this, [message, ...rest]);
    held.push([message, rest]);
    return true;
  };
  const drop = () => {
    child.proc.send = send;
    return held.splice(0);
  };
  return {
    get count() { return held.length; },
    send() {
      for (const [message, rest] of drop()) Reflect.apply(send, child.proc, [message, ...rest]);
    },
    drop,
  };
}

function assertReplied(w, what) {
  assert.equal(w.settled, true, `${what}: replied`);
  assert.equal(w.ok, true, `${what}: the request resolved: ${w.error?.message}`);
  assert.equal(w.value.ok, true, `${what}: ok: ${JSON.stringify(w.value.error)}`);
}

test('identity children: an armed child does not run while its partner has not armed, also with an at in the past; released together they load one identity', T, async (t) => {
  const s = scratch(t, 'together-identity-');
  const dir = path.join(s.dir, 'home', 'codex');
  const file = path.join(dir, 'identity.json');
  const a = await s.identityChild(dir);
  const b = await s.identityChild(dir);
  const heldB = holdBack(b);
  try {
    const at = Date.now() - 60_000; // in the past: still waits for the partner
    const ra = watch(a.request('go', { at }));
    const rb = watch(b.request('go', { at }));
    assert.equal(heldB.count, 1, 'set-up: b\'s request is held back, so b cannot arm');

    const first = await Promise.race([nextArmed(a).then(() => 'armed'), ra.done.then(() => 'reply')]);
    assert.equal(first, 'armed', 'a sends armed before anything else for this request');
    assert.equal(fs.existsSync(file), false, 'the armed child waits for its partner: no identity yet');
    assert.equal(ra.settled, false, 'and has not replied');
    // Over the same channel: a child that ran its request on its own would
    // have replied to it before it answers this one.
    const witness = await a.request('go');
    assert.equal(witness.ok, true, `a request without at runs at once: ${JSON.stringify(witness.error)}`);
    assert.equal(ra.settled, false, 'the armed request has still not replied while b has not armed');
    assert.equal(armedOf(a).length, 1, 'no armed for the request without at');

    heldB.send();
    await Promise.all([ra.done, rb.done]);
    assertReplied(ra, 'a');
    assertReplied(rb, 'b');
    assert.ok(ra.value.identity?.id, 'an identity');
    assert.deepEqual(ra.value.identity, rb.value.identity, 'both got the same identity');
    assert.deepEqual(ra.value.identity, witness.identity, 'the one identity in the folder');
    for (const [child, reply, name] of [[a, ra, 'a'], [b, rb, 'b']]) {
      const armed = armedOf(child);
      assert.equal(armed.length, 1, `${name} armed once`);
      assert.equal(armed[0].of, reply.value.rid, `${name}'s armed names the rid of its request`);
    }
    assert.deepEqual(await a.waitMessage('armed'), armedOf(a)[0], 'visible through waitMessage');
    assert.deepEqual(fs.readdirSync(dir), ['identity.json'], 'one file, no leftovers');
  } finally {
    heldB.drop();
  }
});

test('open children: an armed child waits for its partner, also with an at far in the future, and meanwhile answers a request without at; released together both open the new store', T, async (t) => {
  const s = scratch(t, 'together-open-');
  const file = path.join(s.dir, 'race.db');
  const a = await s.openChild();
  const b = await s.openChild();
  const heldB = holdBack(b);
  try {
    const at = Date.now() + 3_600_000; // an hour ahead: not read as a time
    const ra = watch(a.request('open', { file, at }));
    const rb = watch(b.request('open', { file, at }));
    assert.equal(heldB.count, 1, 'set-up: b\'s request is held back, so b cannot arm');
    // Over the same channel, after the group request: runs at once.
    const witness = await a.request('open', { file: path.join(s.dir, 'witness-1.db') });
    assert.equal(witness.ok, true, `a request without at runs at once: ${JSON.stringify(witness.error)}`);
    assert.equal(witness.mode, 'wal');
    assert.equal(armedOf(a).length, 1, 'a armed for its group request before it answered the next one, and sent no armed for the request without at');
    assert.equal(fs.existsSync(file), false, 'the armed child waits for its partner: no store file yet');
    assert.equal(ra.settled, false, 'and has not replied');

    // A second look, after the helper had every chance to act on a's armed.
    const witness2 = await a.request('open', { file: path.join(s.dir, 'witness-2.db') });
    assert.equal(witness2.ok, true);
    assert.equal(fs.existsSync(file), false, 'still no store file while b has not armed');
    assert.equal(ra.settled, false, 'still no reply while b has not armed');

    heldB.send();
    await Promise.all([ra.done, rb.done]);
    assertReplied(ra, 'a');
    assertReplied(rb, 'b');
    assert.equal(ra.value.mode, 'wal');
    assert.equal(rb.value.mode, 'wal');
    assert.equal(armedOf(a).length, 1, 'no armed for the requests without at');
    assert.equal(armedOf(a)[0].of, ra.value.rid);
    assert.equal(armedOf(b).length, 1);
    assert.equal(armedOf(b)[0].of, rb.value.rid);
    assert.equal(fs.existsSync(file), true);
  } finally {
    heldB.drop();
  }
});

test('without at, a child runs at once and sends no armed', T, async (t) => {
  const s = scratch(t, 'together-none-');
  const dir = path.join(s.dir, 'home', 'codex');
  const idChild = await s.identityChild(dir);
  const opener = await s.openChild();
  const id = await idChild.request('go');
  assert.equal(id.ok, true, JSON.stringify(id.error));
  assert.ok(id.identity?.id);
  const opened = await opener.request('open', { file: path.join(s.dir, 'alone.db') });
  assert.equal(opened.ok, true, JSON.stringify(opened.error));
  assert.equal(opened.mode, 'wal');
  assert.deepEqual(armedOf(idChild), []);
  assert.deepEqual(armedOf(opener), []);
});

test('two groups one after the other with the same at value both complete, each child arming once per group', T, async (t) => {
  const s = scratch(t, 'together-twice-');
  const a = await s.openChild();
  const b = await s.openChild();
  const at = 42;
  const rids = { a: [], b: [] };
  for (const round of [1, 2]) {
    const file = path.join(s.dir, `round-${round}.db`);
    const replies = await Promise.all([a, b].map((c) => c.request('open', { file, at })));
    for (const r of replies) {
      assert.equal(r.ok, true, `round ${round}: ${JSON.stringify(r.error)}`);
      assert.equal(r.mode, 'wal', `round ${round}`);
    }
    rids.a.push(replies[0].rid);
    rids.b.push(replies[1].rid);
  }
  assert.deepEqual(armedOf(a).map((m) => m.of), rids.a, 'a armed once in each group');
  assert.deepEqual(armedOf(b).map((m) => m.of), rids.b, 'b armed once in each group');
});

test('requests with the same at in two turns form two groups: the first does not wait for the second', T, async (t) => {
  const s = scratch(t, 'together-turns-');
  const a = await s.openChild();
  const b = await s.openChild();
  const firstFile = path.join(s.dir, 'first.db');
  const secondFile = path.join(s.dir, 'second.db');
  // Both requests held back, so neither child can arm before both are given.
  const heldA = holdBack(a);
  const heldB = holdBack(b);
  try {
    const ra = watch(a.request('open', { file: firstFile, at: 7 }));
    await new Promise((resolve) => setImmediate(resolve)); // a later turn
    const rb = watch(b.request('open', { file: secondFile, at: 7 }));
    assert.equal(heldA.count, 1, 'set-up: a\'s request is held back');
    assert.equal(heldB.count, 1, 'set-up: b\'s request is held back');
    heldA.send();
    const first = await Promise.race([nextArmed(a).then(() => 'armed'), ra.done.then(() => 'reply')]);
    assert.equal(first, 'armed', 'a sends armed for its request before its reply');
    // Two round trips over a's channel after its armed: by the reply of the
    // second, a group of a alone was released and its reply is in.
    await a.request('open', { file: path.join(s.dir, 'witness-1.db') });
    await a.request('open', { file: path.join(s.dir, 'witness-2.db') });
    assert.equal(ra.settled, true, 'a, alone in its group, was released without waiting for b');
    assertReplied(ra, 'a');
    assert.equal(fs.existsSync(firstFile), true);
    assert.equal(rb.settled, false, 'b, whose request is held back, has not replied');

    heldB.send();
    await rb.done;
    assertReplied(rb, 'b');
    assert.equal(armedOf(b).length, 1);
    assert.equal(armedOf(b)[0].of, rb.value.rid);
  } finally {
    heldA.drop();
    heldB.drop();
  }
});
