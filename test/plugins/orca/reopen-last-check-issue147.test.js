// Tests for issue 147, the test to add: a pass of the reopener ends when a last
// check fails, with two stopped home chats that wait: runPass in
// plugins/orca/lib/reopen.js. The code was right already, so these tests
// passed from the start; they hold it there.
//
// Requirement: issue 147 ("The reopener ends its pass when a last check fails,
//   with two chats that wait").
// Spec: specs/harness-plugins/spec.md "A stopped Claude Code home chat is
//   reopened when the Mac is idle" (at most one chat a pass; the checks again
//   right before the reopen).
//
// The seam is the fake world of reopen-world.js: a fake clock and a fake for
// every Mac function, with a hook into each call. A last check is a call made
// once the first chat's new attempt is written.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { world, assertNothing, assertOpened, reopenKey, GAP, MIN, HOUR, T0 } from './reopen-world.js';

const T = { timeout: 30_000 };
const FIRST_BEFORE = JSON.stringify({ at: T0 - 3 * HOUR });
const SECOND_BEFORE = JSON.stringify({ at: T0 - 2 * HOUR });

// Two stopped home chats that pass every check. The one tried longest ago
// goes first. change(w, first) runs once, inside the first call `name` made
// after the first chat's new attempt was written.
function twoChats(t, name, change) {
  const w = world(t, { prefix: 'issue147-reopen-' });
  const second = w.stopped('sess-a', 'aa');
  const first = w.stopped('sess-b', 'bb');
  w.setState(reopenKey(first.local), FIRST_BEFORE);
  w.setState(reopenKey(second.local), SECOND_BEFORE);
  let hit = false;
  w.onCall = (called) => {
    if (hit || called !== name || w.state(reopenKey(first.local)) === FIRST_BEFORE) return;
    hit = true;
    change(w, first);
  };
  return { w, first, second, hit: () => hit };
}

function assertPassEnded({ w, first, second, hit }, result) {
  assert.equal(hit(), true, 'set-up: a last check of the first chat was reached');
  assertNothing(w, result, 'the pass ended');
  assert.equal(w.state(reopenKey(first.local)), FIRST_BEFORE, 'the attempt of the first chat is put back');
  assert.equal(w.state(reopenKey(second.local)), SECOND_BEFORE, 'the second chat was not tried');
  assert.deepEqual(w.named('sleep'), [['sleep', GAP]], 'only the wait between the two looks');
}

test('two stopped home chats wait, and at the last idle check of the first the Mac is in use: the pass ends, neither is opened, the first attempt is put back', T, async (t) => {
  // In use at that one check only: a pass that went on would open the second.
  const c = twoChats(t, 'idleMs', (w) => {
    w.idle = () => {
      w.idle = null;
      return 0;
    };
  });
  const result = await c.w.run();
  assertPassEnded(c, result);
  assert.equal(c.w.calls.at(-1)[0], 'idleMs', 'nothing was asked or done after that check');
});

test('two stopped home chats wait, and the first is archived between the second look and its last check: the pass ends, neither is opened; the next pass opens the second', T, async (t) => {
  const c = twoChats(t, 'screen', (w, first) => { w.record({ local: first.local, cli: first.session, isArchived: true }); });
  assertPassEnded(c, await c.w.run());
  c.w.clock += 5 * MIN;
  assertOpened(c.w, await c.w.run(), c.second); // so the second could have been opened
});
