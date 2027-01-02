// More tests of the Copilot child of the Orca plugin's
// worker (plugins/orca/worker.mjs startWorker).
//
//   A its own look at Copilot's set-up, copilotEveryMs (5 s);
//   B another set-up under the running child: one new child on the new one;
//   C a failing log pipe of the child never reaches the worker;
//   D the child's end is its exit (or its failed start), not `close`.
//
// Host, spawn, children and home are stand-ins:
// copilot-worker-world.js. C runs in a Node process of its own, because an
// uncaught error there ends the process. The real program on a replaced set-up
// is in copilot-program-issue177.test.js.
//
// Time (2027-01-01): each test holds the clock after world() and before
// w.start() (fixtures/held-clock.js), and section C holds the clock inside its
// child process too, so no timer or absence window relies on real time.
// Per-test timeouts are only safety limits.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { NOW } from '../../core/helpers/messages.js';
import { heldClock } from '../../core/fixtures/held-clock.js';
import { watch } from '../../core/fixtures/held-watch.js';
import { pluginDir } from './helpers.js';
import { CHECK, MANY, executable, world } from './copilot-worker-world.js';

const T = { timeout: 60_000 };
const HELD_CLOCK_URL = new URL('../../core/fixtures/held-clock.js', import.meta.url).href;
const HELD_WATCH_URL = new URL('../../core/fixtures/held-watch.js', import.meta.url).href;

function heldWorld(t, opts) {
  const w = world(t, opts);
  const clock = heldClock(t, NOW);
  return {
    ...w,
    clock,
    childs: (n, what = `${n} Copilot child(ren)`) => clock.until(() => w.of('copilot').length >= n, what),
  };
}

// The rest of a set-up beside setUp()'s files.
function fullSetUp(w) {
  w.write('gcloud-dir', '/opt/gcloud/bin\n');
  w.write('store.db', 'the store');
}

// Another file in the place of this one, as a rename puts it there.
function replace(w, name, text) {
  w.write(`${name}.new`, text);
  fs.renameSync(path.join(w.dir, `${name}.new`), path.join(w.dir, name));
}
const moveAside = (w, name) => fs.renameSync(path.join(w.dir, name), path.join(w.dir, `${name}.aside`));

// ============================================================ A. its own look

test('A by default the worker looks at Copilot every 5 s: switched on just after a look, the child starts within 5 s; switched off, it is stopped within 5 s (mock clock)', T, async (t) => {
  const w = heldWorld(t);
  w.off();
  w.start({ copilotEveryMs: undefined, checkEveryMs: undefined, restartMs: undefined, reopenEveryMs: undefined });
  await w.clock.runDue();
  for (const looks of [1, 2]) {
    await watch(w.clock, 5000, () => {
      assert.equal(w.of('copilot').length, 0, `off at look ${looks}`);
    });
  }
  await w.clock.advance(100);
  w.on();
  await watch(w.clock, 4899, () => {
    assert.equal(w.of('copilot').length, 0, 'not before the next look');
  });
  await w.clock.advance(1);
  assert.equal(w.of('copilot').length, 1, 'within 5 s');
  w.off();
  await watch(w.clock, 4999, () => {
    assert.deepEqual(w.of('copilot')[0].child.kills, [], 'not stopped before the next look');
  });
  await w.clock.advance(1);
  assert.deepEqual(w.of('copilot')[0].child.kills, ['SIGTERM']);
  assert.equal(w.copilotLines().length, 1);
});

test('A copilotEveryMs is for Copilot, checkEveryMs for Orca\'s own missing node-path: neither moves the other (mock clock)', T, async (t) => {
  for (const [what, options, copilotAt, orcaAt] of [
    ['Copilot often, Orca seldom', { copilotEveryMs: 100, checkEveryMs: 3000 }, 100, 3000],
    ['Copilot seldom, Orca often', { copilotEveryMs: 3000, checkEveryMs: 100 }, 3000, 100],
  ]) {
    await t.test(what, async (st) => {
      const w = heldWorld(st);
      w.off();
      w.start(options);
      await w.clock.runDue();
      w.on();
      const orcaFile = path.join(w.home, '.heyfleet', 'orca', 'node-path');
      fs.mkdirSync(path.dirname(orcaFile), { recursive: true });
      fs.writeFileSync(orcaFile, `${w.orcaNode}\n`);
      const seen = {};
      await watch(w.clock, 3000, (ms) => {
        for (const kind of ['copilot', 'mailroom']) if (w.of(kind).length > 0) seen[kind] ??= ms;
      });
      assert.deepEqual(seen, { copilot: copilotAt, mailroom: orcaAt });
    });
  }
});

// ============================================================ B. another set-up

const otherNode = (w) => executable(path.join(w.s.dir, 'node-other', 'node'));
const CHANGES = [
  ['node-path names another Node', (w) => w.write('node-path', `${otherNode(w)}\n`), (w) => otherNode(w)],
  ['gcloud-dir names another folder', (w) => w.write('gcloud-dir', '/usr/local/gcloud/bin\n')],
  ['gcloud-dir is gone', (w) => w.remove('gcloud-dir')],
  ['gcloud-dir is new', (w) => w.write('gcloud-dir', '/opt/gcloud/bin\n'), null, (w) => w.remove('gcloud-dir')],
  ['identity.json holds another identity', (w) => w.write('identity.json', '{"id":"another"}\n')],
  ['store.db is another file', (w) => replace(w, 'store.db', 'the store')],
  ['store.db is moved aside', (w) => moveAside(w, 'store.db')],
  ['the whole folder is another one, only the store is new', (w) => {
    fs.renameSync(w.dir, `${w.dir}.aside`);
    fs.cpSync(`${w.dir}.aside`, w.dir, { recursive: true });
  }],
];

test('B each part of the set-up that changes under a running child ends it (SIGTERM) and, restartMs after its end, starts one new child on the new set-up; nothing is logged and it is calm after that', T, async (t) => {
  for (const [what, change, node, before] of CHANGES) {
    await t.test(what, async (st) => {
      const w = heldWorld(st, { orca: true });
      fullSetUp(w);
      before?.(w);
      w.start({ restartMs: 150 });
      await w.childs(1);
      const [{ child }] = w.of('copilot');
      await watch(w.clock, 5 * CHECK, () => {
        assert.deepEqual(child.kills, [], 'set-up: left alone while nothing changes');
      });
      child.obeys = [];
      change(w);
      await w.clock.until(() => child.kills.length > 0, 'SIGTERM');
      await watch(w.clock, 10 * CHECK, () => {
        assert.deepEqual(child.kills, ['SIGTERM'], 'told once');
        assert.equal(w.of('copilot').length, 1, 'no second child while the first runs');
      });
      const endedAt = Date.now();
      child.close(0);
      await w.clock.runDue();
      await watch(w.clock, 149, () => {
        assert.equal(w.of('copilot').length, 1, 'not before restartMs');
      });
      await w.clock.advance(1);
      assert.equal(w.of('copilot').length, 2, 'the new child');
      const next = w.of('copilot')[1];
      assert.equal(next.at - endedAt, 150, `restartMs after the end (${next.at - endedAt} ms)`);
      assert.equal(next.command, node ? node(w) : w.copilotNode);
      await watch(w.clock, MANY, () => {
        assert.equal(w.of('copilot').length, 2, 'one new child');
        assert.deepEqual(next.child.kills, [], 'the new set-up is what it was started on');
      });
      assert.equal(w.of('mailroom').length, 1);
      assert.deepEqual(w.of('mailroom')[0].child.kills, [], 'Orca\'s mailroom goes on');
      assert.deepEqual(w.logs, []);
    });
  }
});

test('B what does not make another set-up leaves the child alone', T, async (t) => {
  const w = heldWorld(t, { orca: true });
  fullSetUp(w);
  w.start();
  await w.childs(1);
  const store = path.join(w.dir, 'store.db');
  const same = (name) => fs.readFileSync(path.join(w.dir, name), 'utf8');
  const changes = [
    ['the store is written to', () => fs.appendFileSync(store, ' and more')],
    ['the store is written anew in place', () => fs.writeFileSync(store, 'x')],
    ['the store\'s times change', () => fs.utimesSync(store, new Date(1), new Date(1))],
    ['the store\'s -wal and -shm come and go', () => { w.write('store.db-wal', 'x'); w.write('store.db-shm', 'x'); w.remove('store.db-wal'); }],
    ['config.json changes', () => w.write('config.json', '{"account":"other@example.com"}\n')],
    ...['identity.json', 'gcloud-dir', 'node-path'].flatMap((name) => [
      [`${name} is written again with the same text`, () => w.write(name, same(name))],
      [`${name} is another file with the same text`, () => replace(w, name, same(name))],
    ]),
    ['another file in the folder', () => w.write('chats.log', 'a line\n')],
    ['another setting of Copilot', () => w.settings({ theme: 'light', enabledPlugins: { 'heyfleet@heyfleet': true, 'new@somewhere': true } })],
    ['the plugin from another marketplace', () => w.settings({ enabledPlugins: { 'heyfleet@elsewhere': true } })],
  ];
  for (const [what, change] of changes) {
    change();
    await watch(w.clock, 10 * CHECK, () => {
      assert.deepEqual(w.of('copilot').map((x) => x.child.kills), [[]], what);
    });
  }
  assert.deepEqual(w.logs, []);
});

test('B a set-up with no store.db yet, which the child then makes: no endless restarts', T, async (t) => {
  const w = heldWorld(t);
  w.onSpawn.copilot = () => {
    if (!fs.existsSync(path.join(w.dir, 'store.db'))) setTimeout(() => w.write('store.db', 'made by the child'), 3 * CHECK);
  };
  w.start();
  await w.childs(1);
  await w.clock.until(() => fs.existsSync(path.join(w.dir, 'store.db')), 'the store');
  await watch(w.clock, 2 * MANY, () => {
    assert.ok(w.of('copilot').length <= 2, `at most one restart: ${w.of('copilot').length} children`);
  });
  assert.deepEqual(w.of('copilot').at(-1).child.kills, [], 'the last one stays');
});

test('B the set-up is compared with the one the child was started on, not with the first look after it; a child that ignores SIGTERM gets SIGKILL 6 s later, though the set-up changes again meanwhile (mock clock)', T, async (t) => {
  const w = heldWorld(t);
  fullSetUp(w);
  w.start({ copilotEveryMs: 1000, restartMs: 500 });
  w.write('identity.json', '{"id":"another"}\n'); // before any look
  await w.clock.runDue();
  assert.equal(w.of('copilot').length, 1, 'set-up: started at once');
  const [{ child }] = w.of('copilot');
  child.obeys = ['SIGKILL'];
  await watch(w.clock, 999, () => {
    assert.deepEqual(child.kills, [], 'not before first look');
  });
  await w.clock.advance(1);
  assert.deepEqual(child.kills, ['SIGTERM'], 'at the first look');
  await w.clock.advance(2000);
  replace(w, 'store.db', 'a third store');
  await watch(w.clock, 3999, () => {
    assert.deepEqual(child.kills, ['SIGTERM'], 'not before 6 s, and told once');
  });
  await w.clock.advance(1);
  assert.deepEqual(child.kills, ['SIGTERM', 'SIGKILL']);
  await watch(w.clock, 499, () => {
    assert.equal(w.of('copilot').length, 1, 'not before restartMs');
  });
  await w.clock.advance(1);
  assert.equal(w.of('copilot').length, 2);
  await watch(w.clock, 20_000, () => {
    assert.equal(w.of('copilot').length, 2, 'started on the newest set-up, so it stays');
    assert.deepEqual(w.of('copilot')[1].child.kills, []);
  });
});

test('B more changes while the child is being stopped, or between its end and the next start: one new child, on the newest set-up', T, async (t) => {
  const last = (w) => {
    const node = executable(path.join(w.s.dir, 'node-last', 'node'));
    w.write('node-path', `${node}\n`);
    return node;
  };
  const cases = [
    ['while it is being stopped', async (w, child) => {
      const node = last(w);
      await watch(w.clock, 10 * CHECK, () => {
        assert.equal(w.of('copilot').length, 1);
      });
      child.close(0);
      return node;
    }],
    ['between its end and the next start', async (w, child) => {
      child.close(0);
      await w.clock.advance(3 * CHECK);
      return last(w);
    }],
    ['back to what it was, while it is being stopped', async (w, child) => {
      w.write('identity.json', '{}\n');
      await watch(w.clock, 10 * CHECK, () => {
        assert.equal(w.of('copilot').length, 1);
      });
      child.close(0);
      return w.copilotNode;
    }],
  ];
  for (const [what, act] of cases) {
    await t.test(what, async (st) => {
      const w = heldWorld(st);
      fullSetUp(w);
      w.start({ restartMs: 200 });
      await w.childs(1);
      const [{ child }] = w.of('copilot');
      child.obeys = [];
      w.write('identity.json', '{"id":"another"}\n');
      await w.clock.until(() => child.kills.length > 0, 'SIGTERM');
      const node = await act(w, child);
      await w.childs(2, 'the new child');
      await watch(w.clock, MANY, () => {
        assert.equal(w.of('copilot').length, 2, 'one new child');
        assert.deepEqual(w.of('copilot')[1].child.kills, []);
      });
      assert.equal(w.of('copilot')[1].command, node);
      assert.deepEqual(child.kills, ['SIGTERM']);
    });
  }
});

test('B Copilot switched off while its child is being stopped for another set-up: no new child, one line; switched on again: one', T, async (t) => {
  const w = heldWorld(t);
  fullSetUp(w);
  w.start();
  await w.childs(1);
  const [{ child }] = w.of('copilot');
  child.obeys = [];
  replace(w, 'store.db', 'another store');
  await w.clock.until(() => child.kills.length > 0, 'SIGTERM');
  w.off();
  await watch(w.clock, 5 * CHECK, () => {
    assert.equal(w.of('copilot').length, 1);
  });
  child.close(0);
  await watch(w.clock, MANY, () => {
    assert.equal(w.of('copilot').length, 1);
    assert.deepEqual(child.kills, ['SIGTERM']);
  });
  assert.equal(w.copilotLines().length, 1);
  w.on();
  await w.childs(2);
});

// ============================================================ C. the log pipe

// The worker in a Node process of its own, with fake children and a held clock
// (static script; dynamic paths/URLs arrive via process.argv and process.env,
// 2027-01-01). It prints one JSON line about what it saw; an uncaught error
// ends it with exit code 1.
const LOG_PIPE_SCRIPT = `
import { mock } from 'node:test';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
const [workerUrl, heldClockUrl, heldWatchUrl, home, mailroomScript, copilotScript] = process.argv.slice(1);
const { startWorker } = await import(workerUrl);
const { heldClock } = await import(heldClockUrl);
const { watch } = await import(heldWatchUrl);
const afterHooks = [];
const clock = heldClock({ mock, after: (fn) => afterHooks.push(fn) }, Number(process.env.TEST_NOW));
const children = { mailroom: [], copilot: [], other: [] };
const logs = [];
const spawn = (command, args, { stdio }) => {
  const child = new EventEmitter();
  child.pid = 70000 + Math.floor(Math.random() * 1000);
  child.exitCode = null;
  child.signalCode = null;
  [child.stdin, child.stdout, child.stderr] = stdio.map((kind) => (kind === 'pipe' ? new PassThrough() : null));
  child.input = '';
  child.stdin?.on('data', (d) => { child.input += d; });
  child.kills = [];
  child.end = (code, signal) => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.exitCode = code;
    child.signalCode = signal;
    child.emit('exit', code, signal);
    setImmediate(() => child.emit('close', code, signal));
  };
  child.kill = (signal) => { child.kills.push(signal); setImmediate(() => child.end(null, signal)); return true; };
  children[args.includes(mailroomScript) ? 'mailroom' : args.includes(copilotScript) ? 'copilot' : 'other'].push(child);
  return child;
};
const worker = startWorker({
  host: { call: async () => ({}) }, home, mailroomScript, copilotScript, spawn,
  restartMs: 50, copilotEveryMs: 10, checkEveryMs: 600000, reopenEveryMs: 600000, log: (line) => logs.push(line),
});
await clock.until(() => children.mailroom.length && children.copilot.length, 'children');
const [mailroom] = children.mailroom;
const [copilot] = children.copilot;
const ask = async (id) => {
  mailroom.stdout.write(JSON.stringify({ id, op: 'close', terminalId: 'term-1' }) + '\\n');
  await clock.until(() => mailroom.input.includes('"id":' + id), 'answer ' + id);
};
await ask(1);
copilot.stderr.write('before\\n');
await clock.until(() => logs.includes('before'), 'line');
copilot.stderr.destroy(new Error('read EIO'));
await clock.advance(50);
await ask(2);
await watch(clock, 250, () => {
  if (copilot.kills.length !== 0 || children.copilot.length !== 1 || children.mailroom.length !== 1) {
    throw new Error('unexpected worker activity during calm span');
  }
});
const calm = { kills: copilot.kills, copilots: children.copilot.length, mailrooms: children.mailroom.length };
copilot.end(1, null); // its real end still counts
await clock.until(() => children.copilot.length === 2, 'new child after the real end');
children.copilot[1].stderr.write('after\\n');
await clock.until(() => logs.includes('after'), 'line of the new child');
await clock.finish(worker.stop(), 'worker.stop()', 100);
for (const hook of afterHooks.reverse()) hook();
console.log(JSON.stringify({ answers: mailroom.input.trim().split('\\n').map((l) => JSON.parse(l)), calm }));
process.exit(0);
`;

test('C the child\'s log pipe fails: the worker\'s process lives, the mailroom still gets its answers, the child is neither stopped nor started a second time, and its real end is still seen', T, async (t) => {
  const w = world(t, { orca: true });
  const program = spawn(
    process.execPath,
    [
      '--input-type=module', '-e', LOG_PIPE_SCRIPT, '--',
      pathToFileURL(path.join(pluginDir, 'worker.mjs')).href,
      HELD_CLOCK_URL,
      HELD_WATCH_URL,
      w.home,
      w.scripts.mailroom,
      w.scripts.copilot,
    ],
    { stdio: ['ignore', 'pipe', 'pipe'], env: { HOME: w.home, PATH: '', TEST_NOW: String(NOW) } },
  );
  let stdout = '';
  let stderr = '';
  program.stdout.on('data', (d) => { stdout += d; });
  program.stderr.on('data', (d) => { stderr += d; });
  const ended = new Promise((resolve) => program.once('close', (code, signal) => resolve({ code, signal })));
  w.s.onCleanup(async () => {
    if (program.exitCode === null && program.signalCode === null) program.kill('SIGKILL');
    await ended;
  });
  assert.deepEqual(await ended, { code: 0, signal: null }, `stderr: ${stderr}`);
  assert.deepEqual(JSON.parse(stdout), {
    answers: [{ id: 1, ok: true }, { id: 2, ok: true }],
    calm: { kills: [], copilots: 1, mailrooms: 1 },
  });
});

// ============================================================ D. the end of the child

test('D stop() resolves when the child has exited, though a helper keeps its standard error open and `close` never comes; no signal follows (mock clock)', T, async (t) => {
  const w = heldWorld(t);
  const worker = w.start();
  await w.clock.runDue();
  const [{ child }] = w.of('copilot');
  child.obeys = [];
  const total = w.spawned.length;
  let settled = false;
  const stopped = worker.stop().then(() => { settled = true; });
  await w.clock.runDue();
  assert.deepEqual(child.kills, ['SIGTERM']);
  assert.equal(settled, false, 'it still runs');
  child.exit(0);
  await w.clock.finish(stopped, 'stop()', 0);
  assert.equal(settled, true, 'resolved at its exit');
  await w.clock.runDue();
  assert.equal(w.spawned.length, total);
  await watch(w.clock, 7000, () => {
    assert.deepEqual(child.kills, ['SIGTERM'], 'no SIGKILL to a pid that may be another\'s by now');
    assert.equal(w.spawned.length, total);
  });
});

test('D the same for a child stopped because Copilot was removed or replaced: no signal after its exit, and the next child starts without `close` (mock clock)', T, async (t) => {
  const w = heldWorld(t);
  fullSetUp(w);
  w.start({ copilotEveryMs: 1000, restartMs: 500 });
  await w.clock.runDue();
  const [{ child }] = w.of('copilot');
  child.obeys = [];
  replace(w, 'store.db', 'another store');
  await watch(w.clock, 999, () => {
    assert.deepEqual(child.kills, [], 'not before copilotEveryMs');
  });
  await w.clock.advance(1);
  assert.deepEqual(child.kills, ['SIGTERM']);
  child.exit(0);
  await w.clock.runDue();
  await watch(w.clock, 499, () => {
    assert.equal(w.of('copilot').length, 1, 'not before restartMs');
  });
  await w.clock.advance(1);
  assert.equal(w.of('copilot').length, 2);
  await watch(w.clock, 7000, () => {
    assert.deepEqual(child.kills, ['SIGTERM']);
    assert.deepEqual(w.of('copilot')[1].child.kills, []);
  });
});

test('D a child that exits but never closes is started again, restartMs after its exit; its late lines are still logged, and its late `close` touches nothing', T, async (t) => {
  const w = heldWorld(t, { orca: true });
  const worker = w.start({ restartMs: 200 });
  await w.childs(1);
  const [{ child }] = w.of('copilot');
  const exitedAt = Date.now();
  child.exit(1);
  child.say('the last words');
  await w.clock.until(() => w.logs.includes('the last words'), 'the line after the exit');
  const elapsed = Date.now() - exitedAt;
  await watch(w.clock, 199 - elapsed, () => {
    assert.equal(w.of('copilot').length, 1, 'not before restartMs');
  });
  await w.clock.advance(1);
  assert.equal(w.of('copilot').length, 2, 'the new child');
  const next = w.of('copilot')[1];
  assert.equal(next.at - exitedAt, 200, `restartMs after the exit (${next.at - exitedAt} ms)`);
  child.close();
  await watch(w.clock, 300, () => {
    assert.equal(w.of('copilot').length, 2, 'no third child');
    assert.deepEqual(next.child.kills, []);
  });
  const beforeStop = w.of('copilot').length;
  await w.clock.finish(worker.stop(), 'stop()', 0);
  await w.clock.runDue();
  assert.equal(w.of('copilot').length, beforeStop);
  assert.deepEqual(next.child.kills, ['SIGTERM'], 'the worker still knew the second child');
  assert.deepEqual(w.logs, ['the last words']);
});

test('D a child that never started ended with its error event: it is tried again and stop() resolves, though `close` never comes', T, async (t) => {
  const failToStart = ({ child }) => child.failToStart(Object.assign(new Error('spawn node ENOENT'), { code: 'ENOENT' }), { close: false });
  await t.test('tried again and stop() resolves', async (st) => {
    const w = heldWorld(st);
    w.onSpawn.copilot = failToStart;
    const worker = w.start();
    await w.childs(3, 'three tries');
    await w.clock.finish(worker.stop(), 'stop()', 0);
  });

  // stop() before Node has told of the failure.
  await t.test('stop() before the error event', async (st) => {
    const early = heldWorld(st);
    early.onSpawn.copilot = failToStart;
    const second = early.start();
    assert.equal(early.of('copilot').length, 1, 'set-up: spawned at once');
    const beforeStop = early.of('copilot').length;
    await early.clock.finish(second.stop(), 'stop() before the error event', 0);
    await early.clock.runDue();
    assert.equal(early.of('copilot').length, beforeStop);
    await watch(early.clock, MANY, () => {
      assert.equal(early.of('copilot').length, beforeStop);
    });
  });
});

test('D an error event of a child that runs (a signal that could not be sent) is not its end: no second child, stop() waits for its exit', T, async (t) => {
  const w = heldWorld(t);
  const worker = w.start();
  await w.childs(1);
  const [{ child }] = w.of('copilot');
  child.obeys = [];
  const fail = () => child.emit('error', Object.assign(new Error('kill EPERM'), { code: 'EPERM', syscall: 'kill' }));
  fail();
  await watch(w.clock, MANY, () => {
    assert.equal(w.of('copilot').length, 1);
  });
  let settled = false;
  const stopped = worker.stop().then(() => { settled = true; });
  fail();
  await watch(w.clock, 100, () => {
    assert.equal(settled, false, 'the child still runs');
  });
  child.exit(0);
  await w.clock.finish(stopped, 'stop() after the exit', 0);
  assert.equal(settled, true);
});
