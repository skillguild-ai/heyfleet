// Tests for scratch(t, prefix) cleanup ordering, async awaiting, and error
// surfacing (2026-12-31).

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { repoRoot, scratch } from './procs.js';

function fakeTest() {
  const hooks = [];
  return {
    t: { after(fn) { hooks.push(fn); } },
    hooks,
  };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushTurns() {
  await Promise.resolve();
  await setImmediate();
  await Promise.resolve();
}

function settle(promise) {
  return Promise.resolve(promise).then(
    (value) => ({ ok: true, value }),
    (error) => ({ ok: false, error }),
  );
}

function assertSurfacesError(actual, expected) {
  const matched = actual === expected
    || (actual instanceof AggregateError && actual.errors.includes(expected));
  assert.equal(
    matched,
    true,
    `expected cleanup error to surface ${expected.message}, got: ${actual}`,
  );
}

// Temporarily replaces existing unhandledRejection listeners (including
// node:test's own listener) so a test can observe and assert on whether
// cleanup left a callback promise unhandled, then restores them in finally
// (2026-12-31).
async function withCapturedUnhandledRejections(fn) {
  const previous = process.listeners('unhandledRejection');
  const unhandled = [];
  const onUnhandled = (reason) => { unhandled.push(reason); };
  process.removeAllListeners('unhandledRejection');
  process.on('unhandledRejection', onUnhandled);
  try {
    return await fn(unhandled);
  } finally {
    await flushTurns();
    process.off('unhandledRejection', onUnhandled);
    for (const listener of previous) {
      process.on('unhandledRejection', listener);
    }
  }
}

describe('scratch cleanup contract', () => {
  test('runs multiple onCleanup callbacks in LIFO order before removing dir', async () => {
    const { t, hooks } = fakeTest();
    const s = scratch(t, 'scratch-lifo-');
    const events = [];
    const dirPresentAt = {};

    try {
      s.onCleanup(() => {
        dirPresentAt.store = fs.existsSync(s.dir);
        events.push('store-close');
      });
      s.onCleanup(() => {
        dirPresentAt.lease = fs.existsSync(s.dir);
        events.push('lease-release');
      });
      s.onCleanup(() => {
        dirPresentAt.worker = fs.existsSync(s.dir);
        events.push('worker-stop');
      });

      assert.equal(hooks.length, 1);
      await hooks[0]();

      assert.deepEqual(events, ['worker-stop', 'lease-release', 'store-close']);
      assert.deepEqual(dirPresentAt, { worker: true, lease: true, store: true });
      assert.equal(fs.existsSync(s.dir), false);
    } finally {
      fs.rmSync(s.dir, { recursive: true, force: true });
    }
  });

  test('awaits an async onCleanup callback before earlier callbacks and before removing dir', async () => {
    const { t, hooks } = fakeTest();
    const s = scratch(t, 'scratch-await-one-');
    const stopDone = deferred();
    const events = [];

    try {
      s.onCleanup(() => {
        events.push('store-close');
      });
      s.onCleanup(async () => {
        events.push('worker-stop:start');
        await stopDone.promise;
        events.push('worker-stop:end');
      });

      const done = settle(hooks[0]());
      await flushTurns();

      const pendingState = {
        events: [...events],
        dirExists: fs.existsSync(s.dir),
      };

      stopDone.resolve();
      const outcome = await done;

      assert.deepEqual(pendingState, {
        events: ['worker-stop:start'],
        dirExists: true,
      });
      assert.equal(outcome.ok, true, `expected cleanup to resolve, got: ${outcome.error}`);
      assert.deepEqual(events, ['worker-stop:start', 'worker-stop:end', 'store-close']);
      assert.equal(fs.existsSync(s.dir), false);
    } finally {
      stopDone.resolve();
      fs.rmSync(s.dir, { recursive: true, force: true });
    }
  });

  test('awaits chained async onCleanup callbacks sequentially in LIFO order', async () => {
    const { t, hooks } = fakeTest();
    const s = scratch(t, 'scratch-await-chain-');
    const firstDone = deferred();
    const secondDone = deferred();
    const events = [];

    try {
      s.onCleanup(() => {
        events.push('store-close');
      });
      s.onCleanup(async () => {
        events.push('first:start');
        await firstDone.promise;
        events.push('first:end');
      });
      s.onCleanup(async () => {
        events.push('second:start');
        await secondDone.promise;
        events.push('second:end');
      });

      const done = settle(hooks[0]());
      await flushTurns();

      const whileSecondPending = {
        events: [...events],
        dirExists: fs.existsSync(s.dir),
      };

      secondDone.resolve();
      await flushTurns();

      const whileFirstPending = {
        events: [...events],
        dirExists: fs.existsSync(s.dir),
      };

      firstDone.resolve();
      const outcome = await done;

      assert.deepEqual(whileSecondPending, {
        events: ['second:start'],
        dirExists: true,
      });
      assert.deepEqual(whileFirstPending, {
        events: ['second:start', 'second:end', 'first:start'],
        dirExists: true,
      });
      assert.equal(outcome.ok, true, `expected cleanup to resolve, got: ${outcome.error}`);
      assert.deepEqual(events, ['second:start', 'second:end', 'first:start', 'first:end', 'store-close']);
      assert.equal(fs.existsSync(s.dir), false);
    } finally {
      secondDone.resolve();
      firstDone.resolve();
      fs.rmSync(s.dir, { recursive: true, force: true });
    }
  });

  test('runs remaining callbacks and removes dir after a sync throw, surfacing the error', async () => {
    const { t, hooks } = fakeTest();
    const s = scratch(t, 'scratch-sync-throw-');
    const boom = new Error('sync cleanup failure');
    const events = [];
    let dirExistsDuringStoreClose = null;

    try {
      s.onCleanup(() => {
        dirExistsDuringStoreClose = fs.existsSync(s.dir);
        events.push('store-close');
      });
      s.onCleanup(() => {
        events.push('throwing-stop');
        throw boom;
      });
      s.onCleanup(() => {
        events.push('healthy-first');
      });

      const outcome = await settle(hooks[0]());

      assert.deepEqual(events, ['healthy-first', 'throwing-stop', 'store-close']);
      assert.equal(dirExistsDuringStoreClose, true);
      assert.equal(fs.existsSync(s.dir), false);
      assert.equal(outcome.ok, false, 'cleanup must reject when a sync onCleanup callback throws');
      assertSurfacesError(outcome.error, boom);
    } finally {
      fs.rmSync(s.dir, { recursive: true, force: true });
    }
  });

  test('waits for a rejected async callback, runs remaining callbacks, removes dir, and surfaces the error without unhandledRejection', async () => {
    await withCapturedUnhandledRejections(async (unhandled) => {
      const { t, hooks } = fakeTest();
      const s = scratch(t, 'scratch-async-reject-');
      const boom = new Error('async cleanup failure');
      const stopDone = deferred();
      const events = [];
      let dirExistsDuringStoreClose = null;

      try {
        s.onCleanup(() => {
          dirExistsDuringStoreClose = fs.existsSync(s.dir);
          events.push('store-close');
        });
        s.onCleanup(async () => {
          events.push('stop:start');
          await stopDone.promise;
        });

        const done = settle(hooks[0]());
        await flushTurns();

        const pendingState = {
          events: [...events],
          dirExists: fs.existsSync(s.dir),
        };

        stopDone.reject(boom);
        const outcome = await done;
        await flushTurns();

        assert.equal(outcome.ok, false, 'cleanup must reject when an async onCleanup callback rejects');
        assertSurfacesError(outcome.error, boom);
        assert.deepEqual(unhandled, [], 'cleanup must attach a rejection handler to async onCleanup callbacks');
        assert.deepEqual(pendingState, {
          events: ['stop:start'],
          dirExists: true,
        });
        assert.deepEqual(events, ['stop:start', 'store-close']);
        assert.equal(dirExistsDuringStoreClose, true);
        assert.equal(fs.existsSync(s.dir), false);
      } finally {
        stopDone.resolve();
        fs.rmSync(s.dir, { recursive: true, force: true });
      }
    });
  });

  test('runs remaining callbacks and removes dir when both sync and async callbacks fail, surfacing both errors', async () => {
    await withCapturedUnhandledRejections(async (unhandled) => {
      const { t, hooks } = fakeTest();
      const s = scratch(t, 'scratch-multi-fail-');
      const syncErr = new Error('sync stop failure');
      const asyncErr = new Error('async stop failure');
      const asyncDone = deferred();
      const events = [];
      let dirExistsDuringStoreClose = null;

      try {
        s.onCleanup(() => {
          dirExistsDuringStoreClose = fs.existsSync(s.dir);
          events.push('store-close');
        });
        s.onCleanup(async () => {
          events.push('async-fail:start');
          await asyncDone.promise;
        });
        s.onCleanup(() => {
          events.push('healthy-middle');
        });
        s.onCleanup(() => {
          events.push('sync-fail');
          throw syncErr;
        });

        const done = settle(hooks[0]());
        await flushTurns();

        const pendingState = {
          events: [...events],
          dirExists: fs.existsSync(s.dir),
        };

        asyncDone.reject(asyncErr);
        const outcome = await done;
        await flushTurns();

        assert.equal(outcome.ok, false, 'cleanup must reject when multiple onCleanup callbacks fail');
        assert.ok(
          outcome.error instanceof AggregateError,
          `expected AggregateError for multiple failures, got: ${outcome.error}`,
        );
        assert.equal(outcome.error.errors.length, 2);
        assert.equal(outcome.error.errors.includes(syncErr), true);
        assert.equal(outcome.error.errors.includes(asyncErr), true);
        assert.deepEqual(unhandled, [], 'cleanup must attach a rejection handler to async onCleanup callbacks');
        assert.deepEqual(pendingState, {
          events: ['sync-fail', 'healthy-middle', 'async-fail:start'],
          dirExists: true,
        });
        assert.deepEqual(events, ['sync-fail', 'healthy-middle', 'async-fail:start', 'store-close']);
        assert.equal(dirExistsDuringStoreClose, true);
        assert.equal(fs.existsSync(s.dir), false);
      } finally {
        asyncDone.resolve();
        fs.rmSync(s.dir, { recursive: true, force: true });
      }
    });
  });

  test('creates a directory under <repo>/.tmp with the given prefix and removes it with zero onCleanup callbacks', async () => {
    const { t, hooks } = fakeTest();
    const s = scratch(t, 'scratch-contract-');

    try {
      assert.equal(path.dirname(s.dir), path.join(repoRoot, '.tmp'));
      assert.equal(path.basename(s.dir).startsWith('scratch-contract-'), true);
      assert.equal(fs.statSync(s.dir).isDirectory(), true);
      assert.equal(hooks.length, 1);

      await hooks[0]();
      assert.equal(fs.existsSync(s.dir), false);
    } finally {
      fs.rmSync(s.dir, { recursive: true, force: true });
    }
  });

  test('runs nested sync onCleanup callbacks registered during cleanup in LIFO order before earlier callbacks and removing dir', async () => {
    const { t, hooks } = fakeTest();
    const s = scratch(t, 'scratch-nested-sync-');
    const events = [];
    const dirPresentAt = {};

    try {
      s.onCleanup(() => {
        dirPresentAt.store = fs.existsSync(s.dir);
        events.push('store-close');
      });
      s.onCleanup(() => {
        events.push('outer');
        s.onCleanup(() => {
          dirPresentAt.nestedFirst = fs.existsSync(s.dir);
          events.push('nested-first');
        });
        s.onCleanup(() => {
          dirPresentAt.nestedSecond = fs.existsSync(s.dir);
          events.push('nested-second');
        });
      });

      const outcome = await settle(hooks[0]());

      assert.equal(outcome.ok, true, `expected cleanup to resolve, got: ${outcome.error}`);
      assert.deepEqual(events, ['outer', 'nested-second', 'nested-first', 'store-close']);
      assert.deepEqual(dirPresentAt, { nestedSecond: true, nestedFirst: true, store: true });
      assert.equal(fs.existsSync(s.dir), false);
    } finally {
      fs.rmSync(s.dir, { recursive: true, force: true });
    }
  });

  test('awaits a nested async onCleanup callback registered during cleanup before earlier callbacks and removing dir', async () => {
    const { t, hooks } = fakeTest();
    const s = scratch(t, 'scratch-nested-async-');
    const nestedDone = deferred();
    const events = [];
    const dirPresentAt = {};

    try {
      s.onCleanup(() => {
        dirPresentAt.store = fs.existsSync(s.dir);
        events.push('store-close');
      });
      s.onCleanup(() => {
        events.push('outer');
        s.onCleanup(async () => {
          dirPresentAt.nestedStart = fs.existsSync(s.dir);
          events.push('nested:start');
          await nestedDone.promise;
          dirPresentAt.nestedEnd = fs.existsSync(s.dir);
          events.push('nested:end');
        });
      });

      const done = settle(hooks[0]());
      await flushTurns();

      const pendingState = {
        events: [...events],
        dirExists: fs.existsSync(s.dir),
      };

      nestedDone.resolve();
      const outcome = await done;

      assert.deepEqual(pendingState, {
        events: ['outer', 'nested:start'],
        dirExists: true,
      });
      assert.equal(outcome.ok, true, `expected cleanup to resolve, got: ${outcome.error}`);
      assert.deepEqual(events, ['outer', 'nested:start', 'nested:end', 'store-close']);
      assert.deepEqual(dirPresentAt, { nestedStart: true, nestedEnd: true, store: true });
      assert.equal(fs.existsSync(s.dir), false);
    } finally {
      nestedDone.resolve();
      fs.rmSync(s.dir, { recursive: true, force: true });
    }
  });

  test('works cleanly with a real node:test context', async (t) => {
    let dir;
    let cleaned = false;

    await t.test('subtest using scratch', (sub) => {
      const s = scratch(sub, 'scratch-real-t-');
      dir = s.dir;
      assert.equal(fs.existsSync(dir), true);
      s.onCleanup(async () => {
        await Promise.resolve();
        cleaned = true;
      });
    });

    assert.equal(cleaned, true);
    assert.equal(fs.existsSync(dir), false);
  });
});

// Hooks that a test registers with t.after after scratch(t), such as a stop of
// a server that still writes into the folder: they run after the children
// ended and the onCleanup callbacks ran, and before the folder is removed.
// node:test runs after-hooks in registration order, so without this the
// removal ran before such a later hook. Written from the requirement and the
// public interface, before the code (2027-01-01).

// A fake test context that runs its after-hooks as node:test 26 does: in
// registration order, hooks added while they run at the end, each called
// with the context as `this` and as its argument, and no further hook after
// the first one that throws or rejects. `calls` records every call of the
// original after(), with its arguments. run(look) returns, for the error,
// what look() saw at the moment it surfaced.
function fakeRunner() {
  const calls = [];
  const t = {
    after(fn, options) {
      calls.push({ fn, options, count: arguments.length });
    },
  };
  async function run(look = () => undefined) {
    for (let i = 0; i < calls.length; i++) {
      try {
        await calls[i].fn.call(t, t);
      } catch (error) {
        return { ok: false, error, seen: look() };
      }
    }
    return { ok: true };
  }
  return { t, calls, run };
}

const ended = (child) => child.proc.exitCode !== null || child.proc.signalCode !== null;

describe('scratch and hooks registered after it', () => {
  test('a later t.after hook runs after the children ended and the onCleanup callbacks ran, and before the folder is removed', { timeout: 30_000 }, async () => {
    const { t, run } = fakeRunner();
    const s = scratch(t, 'scratch-later-');
    let child;
    try {
      child = await s.openChild();
      const events = [];
      s.onCleanup(() => {
        events.push(['closer', fs.existsSync(s.dir), ended(child)]);
      });
      t.after(() => {
        events.push(['later', fs.existsSync(s.dir), ended(child)]);
      });

      const out = await run();

      assert.equal(out.ok, true, `cleanup ran without an error: ${out.error}`);
      assert.deepEqual(events, [['closer', true, true], ['later', true, true]]);
      assert.equal(fs.existsSync(s.dir), false, 'the folder is removed at the end');
    } finally {
      await child?.destroy();
      fs.rmSync(s.dir, { recursive: true, force: true });
    }
  });

  test('several later hooks run in registration order and are awaited, and a hook registered inside one of them runs too, all before the removal', async () => {
    const { t, run } = fakeRunner();
    const s = scratch(t, 'scratch-later-order-');
    const events = [];
    try {
      s.onCleanup(() => {
        events.push(['closer', fs.existsSync(s.dir)]);
      });
      t.after(() => {
        events.push(['first', fs.existsSync(s.dir)]);
        t.after(() => {
          events.push(['nested', fs.existsSync(s.dir)]);
        });
      });
      t.after(async () => {
        await flushTurns();
        events.push(['second', fs.existsSync(s.dir)]);
      });

      const out = await run();

      assert.equal(out.ok, true, `cleanup ran without an error: ${out.error}`);
      assert.deepEqual(events, [['closer', true], ['first', true], ['second', true], ['nested', true]]);
      assert.equal(fs.existsSync(s.dir), false);
    } finally {
      fs.rmSync(s.dir, { recursive: true, force: true });
    }
  });

  test('a later hook that throws: the remaining later hooks still run, the folder is removed, and the error is thrown as is at the end', async () => {
    const { t, run } = fakeRunner();
    const s = scratch(t, 'scratch-later-throw-');
    const boom = new Error('later hook failed');
    const events = [];
    try {
      t.after(() => {
        events.push('first');
        throw boom;
      });
      t.after(() => {
        events.push(['second', fs.existsSync(s.dir)]);
      });

      const out = await run(() => ({ events: [...events], dirExists: fs.existsSync(s.dir) }));

      assert.equal(out.ok, false, 'cleanup surfaces the error');
      assert.equal(out.error, boom, 'one error, thrown as is');
      assert.deepEqual(out.seen, { events: ['first', ['second', true]], dirExists: false }, 'at the end: after the remaining later hook ran and the folder was removed');
      assert.deepEqual(events, ['first', ['second', true]]);
      assert.equal(fs.existsSync(s.dir), false, 'the folder is still removed');
    } finally {
      fs.rmSync(s.dir, { recursive: true, force: true });
    }
  });

  test('an onCleanup error surfaces at the end, after the later hooks ran', async () => {
    const { t, run } = fakeRunner();
    const s = scratch(t, 'scratch-later-closer-');
    const closerErr = new Error('closer failed');
    const events = [];
    try {
      s.onCleanup(() => {
        events.push('closer');
        throw closerErr;
      });
      t.after(() => {
        events.push(['later', fs.existsSync(s.dir)]);
      });

      const out = await run(() => ({ events: [...events], dirExists: fs.existsSync(s.dir) }));

      assert.equal(out.ok, false, 'cleanup surfaces the error');
      assert.equal(out.error, closerErr, 'one error, thrown as is');
      assert.deepEqual(out.seen, { events: ['closer', ['later', true]], dirExists: false }, 'at the end: after the later hook ran and the folder was removed');
      assert.deepEqual(events, ['closer', ['later', true]]);
      assert.equal(fs.existsSync(s.dir), false);
    } finally {
      fs.rmSync(s.dir, { recursive: true, force: true });
    }
  });

  test('errors of an onCleanup callback, a rejecting later hook and a throwing later hook surface together at the end as an AggregateError', async () => {
    await withCapturedUnhandledRejections(async (unhandled) => {
      const { t, run } = fakeRunner();
      const s = scratch(t, 'scratch-later-many-');
      const closerErr = new Error('closer failed');
      const rejectErr = new Error('later hook rejected');
      const throwErr = new Error('later hook threw');
      const events = [];
      try {
        s.onCleanup(() => {
          events.push('closer');
          throw closerErr;
        });
        t.after(async () => {
          events.push('rejects');
          await flushTurns();
          throw rejectErr;
        });
        t.after(() => {
          events.push('throws');
          throw throwErr;
        });
        t.after(() => {
          events.push(['healthy', fs.existsSync(s.dir)]);
        });

        const out = await run(() => ({ events: [...events], dirExists: fs.existsSync(s.dir) }));
        await flushTurns();

        assert.equal(out.ok, false, 'cleanup surfaces the errors');
        assert.ok(out.error instanceof AggregateError, `several errors as an AggregateError, got: ${out.error}`);
        assert.equal(out.error.message, 'scratch cleanup failed');
        assert.equal(out.error.errors.length, 3);
        for (const e of [closerErr, rejectErr, throwErr]) assert.equal(out.error.errors.includes(e), true, `${e.message} is among them`);
        assert.deepEqual(out.seen, { events: ['closer', 'rejects', 'throws', ['healthy', true]], dirExists: false }, 'at the end: after every later hook ran and the folder was removed');
        assert.deepEqual(events, ['closer', 'rejects', 'throws', ['healthy', true]]);
        assert.equal(fs.existsSync(s.dir), false);
        assert.deepEqual(unhandled, [], 'no rejection left unhandled');
      } finally {
        fs.rmSync(s.dir, { recursive: true, force: true });
      }
    });
  });

  test('with no hook registered after scratch(t), exactly one hook is registered and it does everything', async () => {
    const { t, calls, run } = fakeRunner();
    const s = scratch(t, 'scratch-later-none-');
    const events = [];
    try {
      s.onCleanup(() => {
        events.push(['closer', fs.existsSync(s.dir)]);
      });
      assert.equal(calls.length, 1);

      const out = await run();

      assert.equal(out.ok, true, `cleanup ran without an error: ${out.error}`);
      assert.equal(calls.length, 1, 'no hook was added while it ran');
      assert.deepEqual(events, [['closer', true]]);
      assert.equal(fs.existsSync(s.dir), false);
    } finally {
      fs.rmSync(s.dir, { recursive: true, force: true });
    }
  });

  test('a hook registered before scratch(t) is left as it is and runs first', async () => {
    const { t, calls, run } = fakeRunner();
    const events = [];
    const options = { timeout: 1234 };
    const before = () => {
      events.push('before');
    };
    t.after(before, options);
    const s = scratch(t, 'scratch-later-before-');
    try {
      s.onCleanup(() => {
        events.push('closer');
      });
      assert.equal(calls[0].fn, before, 'the same function');
      assert.equal(calls[0].options, options, 'with the same options');

      const out = await run();

      assert.equal(out.ok, true, `cleanup ran without an error: ${out.error}`);
      assert.deepEqual(events, ['before', 'closer']);
      assert.equal(fs.existsSync(s.dir), false);
    } finally {
      fs.rmSync(s.dir, { recursive: true, force: true });
    }
  });

  test("t.after's options pass through to the original t.after", async () => {
    const { t, calls, run } = fakeRunner();
    const s = scratch(t, 'scratch-later-options-');
    const options = { timeout: 4321 };
    let ran = false;
    try {
      t.after(() => {
        ran = true;
      }, options);
      assert.ok(calls.some((c) => c.options === options), 'the original after() got the options object');

      const out = await run();

      assert.equal(out.ok, true, `cleanup ran without an error: ${out.error}`);
      assert.equal(ran, true, 'the hook ran');
      assert.equal(fs.existsSync(s.dir), false);
    } finally {
      fs.rmSync(s.dir, { recursive: true, force: true });
    }
  });

  test('in a real node:test subtest, a later t.after sees the folder, the ended child and the onCleanup callbacks done, and may write into it; after the subtest the folder is gone', { timeout: 30_000 }, async (t) => {
    let dir;
    const events = [];

    await t.test('subtest using scratch and a later hook', async (sub) => {
      sub.after(() => {
        events.push(['before-scratch', fs.existsSync(dir)]);
      });
      const s = scratch(sub, 'scratch-real-later-');
      dir = s.dir;
      const child = await s.openChild();
      s.onCleanup(() => {
        events.push(['closer', fs.existsSync(dir), ended(child)]);
      });
      sub.after(() => {
        events.push(['later', fs.existsSync(dir), ended(child)]);
        // As a server stop that still writes into the folder.
        fs.writeFileSync(path.join(dir, 'written-by-a-later-hook.txt'), 'late\n');
        sub.after(() => {
          events.push(['nested', fs.existsSync(dir)]);
        });
      }, { timeout: 20_000 });
    });

    assert.deepEqual(events, [
      ['before-scratch', true],
      ['closer', true, true],
      ['later', true, true],
      ['nested', true],
    ]);
    assert.equal(fs.existsSync(dir), false, 'the folder is gone after the subtest');
  });
});
