// A tool server that a test started with startServer (helpers.js) and did not
// end itself has closed its store before the test's scratch folder is removed:
// when the test passes, when its body fails by an assertion, and when the
// test holds its clock (helpers holdClock). Windows refuses to delete a file
// that is still open, so a folder removed while store.db is open fails there
// (EPERM); macOS and Linux allow it. So the order is checked here by events,
// on any system: the settling of the server's result.closed, and the removal
// through fs.rmSync of the default node:fs export, which
// test/core/helpers/procs.js calls. No clock decides a result (2027-01-01).
//
// The test whose body fails and the test with the clock held run their
// after-hooks through a stand-in for node:test's context that runs them as
// node:test does: in the order they were registered, hooks added while they
// run at the end, each with the context as `this` and as its argument, and no
// further hook after the first that throws. The stand-in lends the real
// test's mock, so a clock held stays held while the hooks run, as node:test
// keeps it. Written from the requirement and the public interface of
// helpers.js, before the fix.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { makeHome, holdStore, startServer, fakeGoogle, holdClock, follow, turn, turnsUntil, textOf } from './helpers.js';

const T = { timeout: 30_000 };

// A stand-in for node:test's `t` with after() and the real test's mock.
// runHooks() runs the hooks and gives { ok: true } or { ok: false, error }.
function standIn(t) {
  const hooks = [];
  const stand = {
    after(fn) {
      hooks.push(fn);
    },
    get mock() {
      return t.mock;
    },
  };
  async function runHooks() {
    for (let i = 0; i < hooks.length; i += 1) {
      try {
        await hooks[i].call(stand, stand);
      } catch (error) {
        return { ok: false, error };
      }
    }
    return { ok: true };
  }
  return { t: stand, runHooks };
}

// `events` records, in order, 'removed' when fs.rmSync is called on the
// folder dirOf() names (the call goes on to the real fs.rmSync), and, for a
// server given to watch(), 'closed' when its result.closed settles ('closed
// with an error' when it rejects).
function watchOrder(t, dirOf) {
  const events = [];
  const rmSync = fs.rmSync;
  t.mock.method(fs, 'rmSync', function (target, ...rest) {
    if (dirOf() !== null && String(target) === dirOf()) events.push('removed');
    return Reflect.apply(rmSync, this, [target, ...rest]);
  });
  const watch = (srv) => {
    srv.result.closed.then(
      () => { events.push('closed'); },
      () => { events.push('closed with an error'); },
    );
  };
  const closed = () => events.some((e) => e.startsWith('closed'));
  return { events, watch, closed };
}

// A fake Google whose empty pulls wait until release(). While one waits, the
// tool server's mailroom, which then holds the lease, cannot stop, so the
// server's result.closed stays open until the test lets it close.
function heldPulls() {
  const waiting = [];
  let released = false;
  const google = fakeGoogle({
    emptyWait: () => (released ? Promise.resolve() : new Promise((resolve) => waiting.push(resolve))),
  });
  return {
    google,
    get waiting() {
      return waiting.length;
    },
    release() {
      released = true;
      for (const resolve of waiting.splice(0)) resolve();
    },
  };
}

const turns = async (n) => {
  for (let i = 0; i < n; i += 1) await turn();
};

test('a test that passes without calling end(): its tool server has closed before its scratch folder is removed', T, async (t) => {
  let dir = null;
  const { events, watch, closed } = watchOrder(t, () => dir);

  await t.test('a passing test that leaves its tool server open', async (sub) => {
    const ctx = makeHome(sub, { prefix: 'server-close-pass-' });
    dir = ctx.s.dir;
    holdStore(ctx); // the test holds the mailroom lease: the server's mailroom stays on standby
    const srv = await startServer(ctx);
    watch(srv);
    const listed = await srv.client.call('friends', { action: 'list' });
    assert.notEqual(listed.isError, true, `set-up: the tool server answers from its store: ${textOf(listed)}`);
  });

  assert.ok(await turnsUntil(closed), 'the tool server closed at all after the test');
  assert.deepEqual(events, ['closed', 'removed'], "the tool server's result.closed settled before the scratch folder was removed");
  assert.equal(fs.existsSync(dir), false, 'the scratch folder is removed');
});

test('a test whose body fails by an assertion without calling end(): its tool server has closed before its scratch folder is removed', T, async (t) => {
  const { t: stand, runHooks } = standIn(t);
  const ctx = makeHome(stand, { prefix: 'server-close-fail-' });
  const { events, watch, closed } = watchOrder(t, () => ctx.s.dir);
  holdStore(ctx);

  const body = async () => {
    const srv = await startServer(ctx);
    watch(srv);
    const listed = await srv.client.call('friends', { action: 'list' });
    assert.equal(textOf(listed), 'a text that no tool server gives', 'the body of the stand-in test fails here, on purpose');
  };
  const failure = await body().then(() => null, (error) => error);
  assert.ok(failure instanceof assert.AssertionError && /on purpose/.test(failure.message), `set-up: the body failed by its own assertion, got: ${failure}`);

  const out = await runHooks();

  assert.ok(await turnsUntil(closed), 'the tool server closed at all after the failed test');
  assert.deepEqual(events, ['closed', 'removed'], "the tool server's result.closed settled before the scratch folder was removed");
  assert.equal(out.ok, true, `the after-hooks ran with no error of their own: ${out.error}`);
  assert.equal(fs.existsSync(ctx.s.dir), false, 'the scratch folder is removed');
});

test("with the test's clock held and the tool server left open, the clean-up waits for the server to close before the scratch folder is removed, and no move of the held clock ends that wait", T, async (t) => {
  const { t: stand, runHooks } = standIn(t);
  const ctx = makeHome(stand, { prefix: 'server-close-clock-' });
  const { events, watch, closed } = watchOrder(t, () => ctx.s.dir);
  const pulls = heldPulls(); // the test holds no lease: the server's mailroom takes it and pulls
  const srv = await startServer(ctx, { google: pulls.google });
  watch(srv);
  let cleanup = null;
  try {
    assert.ok(await turnsUntil(() => pulls.waiting > 0), "set-up: the server's mailroom waits in an empty pull, so the server cannot close until the test lets it");
    holdClock(t); // stays on while the hooks run, as node:test keeps it

    cleanup = follow(runHooks());
    await turns(100);
    assert.deepEqual({ settled: cleanup.settled, events: [...events] }, { settled: false, events: [] },
      'the clean-up waits for the tool server, which is still closing, and has not removed the scratch folder');

    t.mock.timers.tick(10 * 60_000); // far beyond any wait a clean-up may set
    await turns(100);
    assert.deepEqual({ settled: cleanup.settled, events: [...events] }, { settled: false, events: [] },
      "ten minutes on the test's held clock do not end the wait: it is not on that clock, so the folder stays while the server is closing");

    pulls.release();
    assert.ok(await turnsUntil(() => cleanup.settled), 'once the server can close, the clean-up ends by turns of the event loop alone');
    assert.deepEqual(events, ['closed', 'removed'], "the tool server's result.closed settled before the scratch folder was removed");
    assert.deepEqual(cleanup, { settled: true, value: { ok: true } }, 'the after-hooks ran with no error of their own');
    assert.equal(fs.existsSync(ctx.s.dir), false, 'the scratch folder is removed');
  } finally {
    pulls.release();
    cleanup ??= follow(runHooks());
    await turnsUntil(() => cleanup.settled && closed());
  }
});
