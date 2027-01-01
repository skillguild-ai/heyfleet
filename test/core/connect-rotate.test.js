// Tests of `connect` against `heyfleet rotate`, in both
// orders, each party on its own connections.
// Written from the requirement (spec identity-and-friends "Connect every
// identity on one machine").
//
// No timer decides an order. helpers/stop-points.js wraps
// DatabaseSync.prototype in the test, recognises a statement by what it does
// to `friends`, and runs the other party there, start to end, before the first
// one goes on:
// - rotate runs here and stops right after it has read its friends; connect
//   runs there. A connect that has to wait for rotate's transaction cannot get
//   it (rotate stands still), so it gives up after SQLite's 5 s busy timeout:
//   the spec allows that ("the pair is named as not done").
// - connect runs here and stops right after the commit of a write to
//   `friends`; a whole rotate runs there in a child process.

process.env.TZ = 'UTC';

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { connect } from '../../core/connect.js';
import { SKIP } from './helpers/setup-fakes.js';
import { connectHome, pairOf, outcomes, assertNames } from './helpers/connect-home.js';
import { FORBIDDEN_CLI } from './helpers/not-set-up.js';
import { afterFriendsAreRead, afterFriendWrites, rotateInChild, harnessOf } from './helpers/stop-points.js';

const T = { timeout: 120_000, skip: SKIP };
const CC = 'claude-code';
const CX = 'codex';
const DONE = ['connected', 'updated', 'already-friends'];
const other = (h) => (h === CC ? CX : CC);

const run = (h) => connect({ home: h.home, now: h.now });

async function two(t) {
  const h = connectHome(t);
  await h.installAll(CC, CX);
  return h;
}
const hasMarker = (h, x) => h.dump(x).state.some((s) => s.key === 'pending-rotation');

// In the end both sides are current, or the pair is named as not done and the
// next run repairs it.
function endsCurrent(h, r) {
  const p = pairOf(r, CC, CX);
  if (DONE.includes(p.outcome)) {
    assert.equal(r.ok, true);
    h.assertFriends(CC, CX, `reported ${p.outcome}`);
  } else {
    assertNames(p.text, CC, CX);
    if (p.outcome === 'failed') assert.equal(r.ok, false);
    const next = pairOf(run(h), CC, CX);
    assert.ok(DONE.includes(next.outcome), `the next run repairs it: ${JSON.stringify(next)}`);
    h.assertFriends(CC, CX, 'after the next run');
  }
}

describe('connect while rotate has read its friends and not yet set its marker', () => {
  for (const rotator of [CC, CX]) {
    for (const before of ['not connected yet', 'friends, with an older address']) {
      test(`${rotator} rotates, ${before}: the pair is never reported connected with old keys and no rotate letter`, T, async (t) => {
        const h = await two(t);
        const peer = other(rotator);
        if (before !== 'not connected yet') {
          h.befriendSide(peer, h.me(rotator), { address: 'owner/mac-old/x' });
        }
        const oldCode = h.me(rotator).code;
        let during = null;
        let markerThen = null;
        const point = afterFriendsAreRead(t, h.file(rotator), () => {
          markerThen = hasMarker(h, rotator);
          during = run(h);
        });
        const rotation = await h.rotateNow(rotator);
        point.stop();
        assert.equal(point.fired, 1, 'set-up: rotate was stopped after it read its friends');
        assert.equal(markerThen, false, 'set-up: the marker was not set yet');
        assert.equal(rotation.ok, true, `rotate itself finishes: ${JSON.stringify(rotation.problems)}`);
        assert.notEqual(h.me(rotator).code, oldCode);

        const p = pairOf(during, CC, CX);
        const letters = h.rotateLetters(rotator, h.me(peer).id).length;
        const row = h.rowOf(peer, rotator);
        if (DONE.includes(p.outcome)) {
          assert.ok(
            row?.code === h.me(rotator).code || letters > 0,
            `reported ${p.outcome}, but ${peer} holds the old keys of ${rotator} and gets no rotate letter`,
          );
        } else {
          assertNames(p.text, CC, CX);
          if (p.outcome === 'failed') assert.equal(during.ok, false);
        }
        const next = run(h);
        assert.ok(DONE.includes(pairOf(next, CC, CX).outcome), JSON.stringify(next));
        h.assertFriends(CC, CX);
        await h.mailBothWays(CC, CX);
      });
    }
  }
});

describe('a rotate between the two writes of connect', () => {
  // which: the side whose store connect wrote first, or the one it writes second.
  for (const which of ['first', 'second']) {
    test(`a whole rotate of the side written ${which}, new friends: both sides end with the current keys`, T, async (t) => {
      const h = await two(t);
      let rotator = null;
      let rotation = null;
      const point = afterFriendWrites(t, ({ file, n }) => {
        if (n !== 1) return;
        const wrote = harnessOf(file);
        rotator = which === 'first' ? wrote : other(wrote);
        rotation = rotateInChild(h, rotator);
      });
      const r = run(h);
      point.stop();
      assert.ok(rotation, `connect must write its first side: ${JSON.stringify(r)}`);
      assert.equal(rotation.ok, true, JSON.stringify(rotation.problems));
      endsCurrent(h, r);
      await h.mailBothWays(CC, CX);
    });

    test(`a whole rotate of the side written ${which}, friends with older addresses on both sides`, T, async (t) => {
      const h = await two(t);
      h.befriend(CC, CX);
      for (const x of [CC, CX]) await h.install(x, { machine: 'mac-studio' });
      let rotation = null;
      const point = afterFriendWrites(t, ({ file, n }) => {
        if (n !== 1) return;
        const wrote = harnessOf(file);
        rotation = rotateInChild(h, which === 'first' ? wrote : other(wrote));
      });
      const r = run(h);
      point.stop();
      assert.ok(rotation, `connect must write its first side: ${JSON.stringify(r)}`);
      assert.equal(rotation.ok, true);
      endsCurrent(h, r);
      await h.mailBothWays(CC, CX);
    });
  }

  test('a rotate that stops half way on the side written second: rotation-pending, nothing written there; after rotate is finished the next run connects', T, async (t) => {
    const h = await two(t);
    let rotator = null;
    let rotation = null;
    const point = afterFriendWrites(t, ({ file, n }) => {
      if (n !== 1) return;
      rotator = other(harnessOf(file));
      rotation = rotateInChild(h, rotator, { crash: true });
    });
    const r = run(h);
    point.stop();
    assert.ok(rotation, `connect must write its first side: ${JSON.stringify(r)}`);
    assert.equal(rotation.ok, false);
    assert.equal(hasMarker(h, rotator), true, 'set-up: the marker is there');
    const p = pairOf(r, CC, CX);
    assert.equal(p.outcome, 'skipped');
    assert.equal(p.reason, 'rotation-pending');
    assertNames(p.text, CC, CX, rotator, 'connect the apps again');
    assert.match(p.text, /\b(?:key\s+rotation|rotate)\s+has not finished\b/i, p.text);
    assert.match(p.text, /\bask\s+(?:your|their)\s+agent\b.*\bfinish\b.*\brotat/i, p.text);
    assert.doesNotMatch(p.text, FORBIDDEN_CLI, p.text);
    assert.equal(h.rowOf(rotator, other(rotator)), null, 'a store with the marker gets no friend');

    await h.rotated(rotator);
    assert.equal(pairOf(run(h), CC, CX).outcome, 'connected');
    h.assertFriends(CC, CX);
  });

  test('the owner removes the friend between the two writes: the second side stays removed', T, async (t) => {
    const h = await two(t);
    h.befriend(CC, CX);
    for (const x of [CC, CX]) await h.install(x, { machine: 'mac-studio' });
    let second = null;
    let removing = null;
    const point = afterFriendWrites(t, ({ file, n }) => {
      if (n !== 1) return;
      second = other(harnessOf(file));
      removing = h.removeFriendAt(second, h.me(other(second)).code); // the tool removes before its first await
      assert.equal(h.rowOf(second, other(second)).state, 'removed', 'set-up: removed at the stop point');
    });
    const r = run(h);
    point.stop();
    assert.ok(removing, `connect must write its first side: ${JSON.stringify(r)}`);
    await removing;
    const p = pairOf(r, CC, CX);
    assert.equal(p.outcome, 'skipped');
    assert.equal(p.reason, 'removed');
    assert.equal(h.rowOf(second, other(second)).state, 'removed');
    assert.equal(pairOf(run(h), CC, CX).reason, 'removed');
  });
});

describe('the last look after both writes, three times at most', () => {
  // codex really rotates right after each write of claude-code's store, for
  // the first `times` of them, so claude-code pinned keys that are old.
  function rotatingCodex(t, h, times) {
    let writes = 0;
    const point = afterFriendWrites(t, ({ file }) => {
      if (harnessOf(file) !== CC) return;
      writes += 1;
      if (writes > 20) throw new Error('connect goes on without end');
      if (writes <= times) assert.equal(rotateInChild(h, CX).ok, true);
    });
    return { point, get writes() { return writes; } };
  }

  test('keys that change twice: the third try holds, and the pair is connected with the current keys', T, async (t) => {
    const h = await two(t);
    const codex = rotatingCodex(t, h, 2);
    const r = run(h);
    codex.point.stop();
    assert.equal(pairOf(r, CC, CX).outcome, 'connected');
    assert.equal(r.ok, true);
    assert.equal(codex.writes, 3);
    h.assertFriends(CC, CX);
  });

  test('keys that change at every look: the pair failed after three tries and the text says to connect the apps again; a quiet next run connects', T, async (t) => {
    const h = await two(t);
    const codex = rotatingCodex(t, h, Infinity);
    const r = run(h);
    codex.point.stop();
    const p = pairOf(r, CC, CX);
    assert.equal(p.outcome, 'failed', JSON.stringify(outcomes(r)));
    assert.equal(r.ok, false);
    assert.equal(codex.writes, 3, 'three tries, no more');
    assertNames(p.text, CC, CX, 'they kept changing; connect the apps again');
    assert.ok(!p.text.includes('heyfleet connect'), p.text);
    assert.ok(DONE.includes(pairOf(run(h), CC, CX).outcome));
    h.assertFriends(CC, CX);
  });
});
