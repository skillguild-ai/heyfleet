// Tests of the third child of the Orca plugin's worker
// (plugins/orca/worker.mjs startWorker, copilotScript): Copilot's mailroom and
// waker.
//
// Requirement: it runs while Copilot is set up on this Mac. Copilot not set
// up, or removed later: the worker does nothing for
// it, and says so at most once in its log. A failure on the Copilot side never
// stops or slows Orca's own mailroom.
//
// Host, spawn, children and home are stand-ins: copilot-worker-world.js. More
// tests are in copilot-worker-review-issue177.test.js.
//
// Time (2027-01-01): each test holds the clock after world() and before
// w.start() (fixtures/held-clock.js), so every timer, restartMs, sameLineMs,
// copilotEveryMs, reopenEveryMs and the 6 s SIGKILL window move only when the
// test moves them. Per-test timeouts are only safety limits.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { NOW } from '../../core/helpers/messages.js';
import { heldClock } from '../../core/fixtures/held-clock.js';
import { watch } from '../../core/fixtures/held-watch.js';
import { COPILOT_BIN, KEY, CHECK, MANY, executable, world } from './copilot-worker-world.js';

const T = { timeout: 120_000 };

function heldWorld(t, opts) {
  const w = world(t, opts);
  const clock = heldClock(t, NOW);
  return {
    ...w,
    clock,
    childs: (n, what = `${n} Copilot child(ren)`) => clock.until(() => w.of('copilot').length >= n, what),
  };
}

// ============================================================ started

test('Copilot set up and its plugin on: the worker runs the script on Copilot\'s own node, once, though Orca is not set up; its standard input stays open and empty', T, async (t) => {
  const w = heldWorld(t);
  w.start();
  await w.childs(1);
  const [{ command, args, options, child }] = w.of('copilot');
  assert.equal(command, w.copilotNode);
  assert.deepEqual(args, [w.scripts.copilot]);
  assert.deepEqual(options.stdio, ['pipe', 'ignore', 'pipe']);
  assert.equal(options.cwd, path.dirname(w.scripts.copilot));
  await watch(w.clock, MANY, () => {
    assert.equal(w.spawned.length, 1, 'one child, and nothing for Orca');
    assert.deepEqual(child.kills, []);
    assert.equal(child.input, '');
    assert.equal(child.stdin.writableEnded, false, 'the child would stop when its standard input ends');
    assert.deepEqual(w.copilotLines(), [], 'nothing to say about Copilot');
  });
});

test('beside Orca\'s own set-up: the mailroom on Orca\'s node, Copilot on Copilot\'s, one of each', T, async (t) => {
  const w = heldWorld(t, { orca: true });
  w.start();
  await w.childs(1);
  await w.clock.until(() => w.of('mailroom').length > 0, 'the mailroom');
  await watch(w.clock, MANY, () => {
    assert.equal(w.of('mailroom').length, 1);
    assert.equal(w.of('copilot').length, 1);
    assert.deepEqual(w.logs, []);
  });
  assert.deepEqual(w.of('mailroom').map((x) => x.command), [w.orcaNode]);
  assert.deepEqual(w.of('copilot').map((x) => x.command), [w.copilotNode]);
  assert.deepEqual(w.logs, []);
});

test('the default script is the plugin\'s own bin/copilot.js', T, async (t) => {
  const w = heldWorld(t);
  w.start({ copilotScript: undefined });
  await w.childs(1);
  assert.deepEqual(w.of('copilot')[0].args, [COPILOT_BIN]);
  assert.equal(w.of('copilot')[0].options.cwd, path.dirname(COPILOT_BIN));
  assert.ok(fs.existsSync(COPILOT_BIN), 'and it is there');
});

test('any key that starts with heyfleet@ and is true turns it on, also beside another one that is false', T, async (t) => {
  for (const enabledPlugins of [{ 'heyfleet@some-marketplace': true }, { 'heyfleet@old': false, 'heyfleet@new': true }]) {
    await t.test(JSON.stringify(enabledPlugins), async (st) => {
      const w = heldWorld(st);
      w.settings({ enabledPlugins });
      w.start();
      await w.childs(1, `a child for ${JSON.stringify(enabledPlugins)}`);
    });
  }
});

// ============================================================ not served

test('each thing that is missing keeps Copilot unserved: no child, one line that names Copilot, however often the worker asks; once it is there, the child starts', T, async (t) => {
  const cases = [
    ['no identity.json', (w) => w.remove('identity.json')],
    ['no config.json', (w) => w.remove('config.json')],
    ['no node-path', (w) => w.remove('node-path')],
    ['an empty node-path', (w) => w.write('node-path', '\n')],
    ['a node-path that is not absolute', (w) => w.write('node-path', 'node\n')],
    ['a node-path to nothing', (w) => w.write('node-path', `${path.join(w.s.dir, 'gone', 'node')}\n`)],
    ['no settings.json', (w) => fs.rmSync(w.settingsFile)],
    ['settings.json that is no JSON', (w) => w.settings('{ "enabledPlugins": {')],
    ['settings.json that holds null', (w) => w.settings('null')],
    ['settings.json that is a folder', (w) => { fs.rmSync(w.settingsFile); fs.mkdirSync(w.settingsFile); }, (w) => fs.rmdirSync(w.settingsFile)],
    ['no enabledPlugins', (w) => w.settings({ theme: 'dark' })],
    ['enabledPlugins null', (w) => w.settings({ enabledPlugins: null })],
    ['the plugin uninstalled (false)', (w) => w.off()],
    ['the entry deleted', (w) => w.settings({ enabledPlugins: { 'other@somewhere': true } })],
    ['the text "true"', (w) => w.settings({ enabledPlugins: { [KEY]: 'true' } })],
    ['the number 1', (w) => w.settings({ enabledPlugins: { [KEY]: 1 } })],
    ['another plugin with a like name', (w) => w.settings({ enabledPlugins: { heyfleet: true, 'heyfleet-x@heyfleet': true, 'my-heyfleet@heyfleet': true, 'x@heyfleet@heyfleet': true } })],
  ];
  for (const [what, breakIt, undo] of cases) {
    await t.test(what, async (st) => {
      const w = heldWorld(st);
      breakIt(w);
      w.start();
      await w.clock.until(() => w.copilotLines().length > 0, 'the line in the log');
      await watch(w.clock, MANY, () => {
        assert.equal(w.of('copilot').length, 0, 'no child');
        assert.equal(w.copilotLines().length, 1, `one line: ${JSON.stringify(w.logs)}`);
      });
      assert.ok(!w.copilotLines()[0].trim().includes('\n'), 'one line');
      undo?.(w);
      w.setUp();
      await w.childs(1, 'the child, once all is there');
      assert.equal(w.copilotLines().length, 1);
    });
  }
});

test('a Mac with no heyfleet for Copilot: no child and no line at all, also when the Copilot app is there; set up later, the child starts', T, async (t) => {
  for (const [what, before] of [['no Copilot at all', () => {}], ['only Copilot\'s own settings', (w) => w.on()], ['only Orca set up', () => {}]]) {
    await t.test(what, async (st) => {
      const w = heldWorld(st, { copilot: false, orca: what === 'only Orca set up' });
      before(w);
      w.start();
      await watch(w.clock, MANY, () => {
        assert.equal(w.of('copilot').length, 0);
        assert.deepEqual(w.copilotLines(), []);
        assert.equal(fs.existsSync(w.dir), false, 'the worker makes no folder');
      });
      w.setUp();
      await w.childs(1);
    });
  }
});

test('removed later, by each of its ways: the child gets SIGTERM and no other starts; set up again: one new child; one line in the worker\'s life', T, async (t) => {
  const ways = [
    ['uninstalled (false)', (w) => w.off()],
    ['the entry deleted', (w) => w.settings({ enabledPlugins: {} })],
    ['settings.json gone', (w) => fs.rmSync(w.settingsFile)],
    ['identity.json gone', (w) => w.remove('identity.json')],
    ['config.json gone', (w) => w.remove('config.json')],
    ['the node of node-path gone', (w) => fs.rmSync(w.copilotNode)],
    ['the whole folder gone', (w) => fs.rmSync(w.dir, { recursive: true })],
  ];
  for (const [what, remove] of ways) {
    await t.test(what, async (st) => {
      const w = heldWorld(st);
      w.start();
      await w.childs(1);
      for (let round = 1; round <= 3; round += 1) {
        remove(w);
        const { child } = w.of('copilot')[round - 1];
        await w.clock.until(() => child.ended, `the end of child ${round}`);
        assert.equal(child.kills[0], 'SIGTERM');
        assert.ok(!child.kills.includes('SIGKILL'), 'it ended in time');
        await watch(w.clock, MANY / 2, () => {
          assert.equal(w.of('copilot').length, round, 'no other child');
        });
        executable(w.copilotNode);
        w.setUp();
        await w.childs(round + 1, `child ${round + 1}`);
      }
      assert.equal(w.copilotLines().length, 1, `one line: ${JSON.stringify(w.logs)}`);
    });
  }
});

test('off and on again before the old child has ended: no second child until the first has ended', T, async (t) => {
  const w = heldWorld(t);
  w.start();
  await w.childs(1);
  const [{ child }] = w.of('copilot');
  child.obeys = [];
  w.off();
  await w.clock.until(() => child.kills.length > 0, 'SIGTERM');
  w.on();
  await watch(w.clock, MANY, () => {
    assert.equal(w.of('copilot').length, 1);
  });
  child.close(0);
  await w.childs(2, 'the new child after the old one ended');
  await watch(w.clock, MANY, () => {
    assert.equal(w.of('copilot').length, 2);
    assert.deepEqual(w.of('copilot')[1].child.kills, [], 'the new child is not hit by what was meant for the old one');
  });
});

test('a child that ignores SIGTERM after Copilot was removed gets SIGKILL 6 s after it, though the worker goes on asking meanwhile (mock clock)', T, async (t) => {
  const w = heldWorld(t);
  w.start({ copilotEveryMs: 1000 });
  await w.clock.runDue();
  assert.equal(w.of('copilot').length, 1, 'set-up: the child started');
  const [{ child }] = w.of('copilot');
  child.obeys = ['SIGKILL'];
  w.off();
  await w.clock.until(() => child.kills.length > 0, 'SIGTERM', 3000);
  assert.deepEqual(child.kills, ['SIGTERM']);
  await watch(w.clock, 5999, () => {
    assert.ok(!child.kills.includes('SIGKILL'), 'not before 6 s');
  });
  await w.clock.advance(1);
  assert.ok(child.kills.includes('SIGKILL'), `SIGKILL at 6 s: ${JSON.stringify(child.kills)}`);
  assert.equal(child.ended, true);
});

// ============================================================ the child's end and its log

test('a child that exits is started again after restartMs, not before, whatever its exit was', T, async (t) => {
  const w = heldWorld(t);
  w.start({ restartMs: 300 });
  for (const [n, code, signal] of [[1, 0, null], [2, 1, null], [3, null, 'SIGKILL']]) {
    await w.childs(n);
    const exitedAt = Date.now();
    w.of('copilot')[n - 1].child.close(code, signal);
    await w.clock.runDue();
    await watch(w.clock, 299, () => {
      assert.equal(w.of('copilot').length, n, `not before restartMs, though it asks every ${CHECK} ms`);
    });
    await w.clock.advance(1);
    assert.equal(w.of('copilot').length, n + 1, 'started at restartMs');
    const gap = w.of('copilot')[n].at - exitedAt;
    assert.equal(gap, 300, `after restartMs, though it asks every ${CHECK} ms (${gap} ms)`);
  }
  assert.deepEqual(w.of('copilot').map((x) => x.command), Array(4).fill(w.copilotNode));
});

test('the child\'s standard error goes to the log line by line, but not a line that is the same as the one before it', T, async (t) => {
  const w = heldWorld(t, { orca: true });
  w.start();
  await w.childs(1);
  const [{ child }] = w.of('copilot');
  child.say('line one', 'line one', 'line two', 'line one');
  child.stderr.write('line ');
  child.stderr.write('one\nline three\n');
  child.say('line three', 'line three', 'the end');
  await w.clock.until(() => w.logs.includes('the end'), 'the last line');
  assert.deepEqual(w.logs, ['line one', 'line two', 'line one', 'line three', 'the end']);
});

// ============================================================ apart from Orca's own children

// From 2026-12-23: a child that ends at once and starts again every few seconds
// with the same line filled the log. The same line again is not logged, from the
// next child neither, unless it did not come for sameLineMs.
test('a Copilot child that ends again and again with the same line gives one line in the log; the line is logged again when it did not come for sameLineMs', T, async (t) => {
  const w = heldWorld(t);
  w.start({ sameLineMs: 1500 });
  const line = 'config.json is damaged';
  const logged = () => w.logs.filter((l) => l.includes(line)).length;
  let lastWriteAt = 0;
  for (let n = 1; n <= 3; n += 1) {
    await w.childs(n);
    const { child } = w.of('copilot')[n - 1];
    child.stderr.write(`${line}\n`);
    await w.clock.runDue();
    lastWriteAt = Date.now();
    await w.clock.advance(50);
    child.exit(1);
  }
  await w.childs(4);
  assert.equal(logged(), 1, w.logs.join('\n'));
  const remaining = 1500 - (Date.now() - lastWriteAt);
  await w.clock.advance(remaining);
  w.of('copilot')[3].child.stderr.write(`${line}\n`);
  await w.clock.until(() => logged() === 2, 'the line again at sameLineMs');
  await w.clock.advance(1600);
  w.of('copilot')[3].child.stderr.write(`${line}\n`);
  await w.clock.until(() => logged() === 3, 'the line again after more than sameLineMs');
});

test('a Copilot child that crashes again and again, does not start, or makes spawn throw: it is tried again, and the mailroom and the reopener go on untouched', T, async (t) => {
  const failures = [
    ['crashes', ({ child }) => setImmediate(() => child.close(1, null))],
    ['does not start', ({ child }) => child.failToStart(Object.assign(new Error('spawn node EACCES'), { code: 'EACCES' }))],
    ['spawn throws', () => { throw new Error('spawn EBADF'); }],
  ];
  for (const [what, fail] of failures) {
    await t.test(what, async (st) => {
      const w = heldWorld(st, { orca: true });
      w.onSpawn.copilot = (entry) => {
        if (what === 'spawn throws') entry.child.ended = true; // the worker never got it
        fail(entry);
      };
      w.onSpawn.pass = ({ child }) => setImmediate(() => child.close(0));
      w.start({ reopenEveryMs: 40 });
      await w.childs(5, 'five tries');
      await w.clock.until(() => w.of('pass').length >= 3, 'three passes of the reopener');
      assert.equal(w.of('mailroom').length, 1, 'one mailroom child');
      const { child } = w.of('mailroom')[0];
      assert.deepEqual(child.kills, []);
      // It still gets its answers.
      child.stdout.write(`${JSON.stringify({ id: 7, op: 'close', terminalId: 'term-1' })}\n`);
      await w.clock.until(() => child.input.includes('\n'), 'the answer to the mailroom');
      assert.deepEqual(JSON.parse(child.input), { id: 7, ok: true });
      w.onSpawn.copilot = null;
      const tries = w.of('copilot').length;
      await w.clock.until(() => w.of('copilot').some((x) => !x.child.ended), 'a child that stays, once the fault is gone');
      assert.ok(w.of('copilot').length <= tries + 1);
    });
  }
});

test('a mailroom child that crashes, does not start or is restarted leaves the Copilot child alone', T, async (t) => {
  const w = heldWorld(t, { orca: true });
  let n = 0;
  w.onSpawn.mailroom = ({ child }) => {
    n += 1;
    if (n % 2 === 0) setImmediate(() => child.close(1, null));
    else child.failToStart(new Error('spawn node ENOENT'));
  };
  w.start();
  await w.clock.until(() => w.of('mailroom').length >= 5, 'five mailroom children');
  assert.equal(w.of('copilot').length, 1);
  assert.deepEqual(w.of('copilot')[0].child.kills, []);
});

// ============================================================ stop

test('stop() signals all three children at the same time, waits for each, and gives a hanging Copilot child SIGKILL at 6 s; nothing starts afterwards (mock clock)', T, async (t) => {
  const w = heldWorld(t, { orca: true });
  const worker = w.start({ reopenEveryMs: 100, copilotEveryMs: 1000 });
  await w.clock.runDue();
  await w.clock.advance(100);
  const [mailroom, pass, copilot] = ['mailroom', 'pass', 'copilot'].map((kind) => {
    assert.equal(w.of(kind).length, 1, `set-up: ${kind} runs`);
    return w.of(kind)[0].child;
  });
  for (const child of [mailroom, pass]) child.obeys = [];
  copilot.obeys = ['SIGKILL'];
  const total = w.spawned.length;
  let settled = false;
  const stopped = worker.stop().then(() => { settled = true; });
  await w.clock.runDue();
  for (const [name, child] of Object.entries({ mailroom, pass, copilot })) assert.deepEqual(child.kills, ['SIGTERM'], `${name}: SIGTERM at once`);
  mailroom.close(0);
  pass.close(0);
  await w.clock.runDue();
  assert.equal(settled, false, 'it waits for the Copilot child');
  await watch(w.clock, 5999, () => {
    assert.deepEqual(copilot.kills, ['SIGTERM'], 'no SIGKILL before 6 s');
    assert.equal(settled, false, 'still waiting before 6 s');
  });
  await w.clock.advance(1);
  assert.deepEqual(copilot.kills, ['SIGTERM', 'SIGKILL']);
  await w.clock.finish(stopped, 'stop()', 0);
  assert.equal(settled, true);
  await w.clock.runDue();
  assert.equal(w.spawned.length, total, 'nothing starts afterwards');
  await watch(w.clock, 20_000, () => {
    assert.equal(w.spawned.length, total, 'nothing starts afterwards');
  });
});

test('stop() while the Copilot child waits to be started again, or while Copilot is not served: no child starts afterwards', T, async (t) => {
  await t.test('while waiting to be started again', async (st) => {
    const waiting = heldWorld(st);
    const one = waiting.start({ restartMs: 200 });
    await waiting.childs(1);
    waiting.of('copilot')[0].child.close(1);
    await waiting.clock.runDue();
    assert.equal(waiting.of('copilot').length, 1);
    await waiting.clock.finish(one.stop(), 'stop()', 0);
    await waiting.clock.runDue();
    assert.equal(waiting.of('copilot').length, 1);
    await watch(waiting.clock, 400, () => {
      assert.equal(waiting.of('copilot').length, 1);
    });
  });

  await t.test('while Copilot is not served', async (st) => {
    const unserved = heldWorld(st);
    unserved.off();
    const two = unserved.start();
    await watch(unserved.clock, MANY / 5, () => {
      assert.equal(unserved.of('copilot').length, 0);
    });
    assert.equal(unserved.of('copilot').length, 0);
    await unserved.clock.finish(two.stop(), 'stop()', 0);
    await unserved.clock.runDue();
    assert.equal(unserved.of('copilot').length, 0);
    unserved.on();
    await unserved.clock.runDue();
    assert.equal(unserved.of('copilot').length, 0);
    await watch(unserved.clock, 400, () => {
      assert.equal(unserved.of('copilot').length, 0);
    });
  });
});
