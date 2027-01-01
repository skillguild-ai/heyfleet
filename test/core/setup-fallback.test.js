// Tests of the fallback at setup, doctor, and CLI.
// Requirement: openspec/specs/harness-plugins/spec.md
//   ("Setup asks once for the fallback", "Setup and doctor", "Names, not bots").
//
// Uses the fake gcloud / fake Pub/Sub world of test/core/helpers/setup-fakes.js.
// Expected values come from the spec, never from core/.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { setup, doctor } from '../../core/setup.js';
import { main } from '../../core/cli.js';
import { openStore } from '../../core/store.js';
import { Lease } from '../../core/lease.js';
import * as receive from '../../core/receive.js';
import * as notices from '../../core/notices.js';
import { idText } from '../../core/friends.js';
import {
  SKIP,
  world,
  snapshot,
  sink,
} from './helpers/setup-fakes.js';
import { assertNoCliOrder } from './helpers/cli-diagnostics.js';
import { A, B, T0, NOW, HOUR, certs, notice, befriend, fakePubSub } from './helpers/messages.js';

const WRITES = ['createSubscription', 'seek', 'publish', 'pull', 'acknowledge'];
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const run = (w, opts = {}) => setup({ harness: 'codex', ...w.deps(), ...opts });

function assertRefusedBeforeWrites(w, r, { mark = 0, harness = 'codex', firstRun = true } = {}) {
  assert.equal(r.ok, false);
  assert.ok(Array.isArray(r.problems) && r.problems.length > 0, 'at least one problem');
  assert.deepEqual(r.changes, []);
  if (firstRun) assert.equal(fs.existsSync(w.dir(harness)), false, 'harness folder not created');
  const writes = w.google.since(mark).filter((c) => WRITES.includes(c.op));
  assert.deepEqual(writes, [], 'no Google writes');
}

async function cli(w, argv, extra = {}) {
  const stdout = sink();
  const stderr = sink();
  const code = await main(argv, { stdout, stderr, ...w.deps(extra) });
  return { code, out: stdout.text, err: stderr.text, outLines: stdout.lines, errLines: stderr.lines };
}

function ttyStreams(answer) {
  const stdin = new PassThrough();
  stdin.isTTY = true;
  const stdout = new PassThrough();
  stdout.isTTY = true;
  const chunks = [];
  stdout.on('data', (c) => chunks.push(String(c)));
  if (answer !== undefined) stdin.end(answer);
  return {
    stdin,
    stdout,
    get text() {
      return chunks.join('');
    },
    get lines() {
      return chunks.join('').split('\n');
    },
  };
}

// ============================================================ setup() fallback

describe('setup(): fallback option, terminal prompt, no-terminal default, and repeat runs', { skip: SKIP }, () => {
  test('the fallback option is recorded without asking', async (t) => {
    const w = world(t);
    let asked = 0;
    const r = await run(w, { fallback: 'triage', ask: () => { asked += 1; return 'should-not-ask'; } });
    assert.equal(r.ok, true, JSON.stringify(r.problems));
    assert.equal(asked, 0, 'does not ask when option is given');
    assert.equal(r.fallback, 'triage');
    assert.equal(r.fallbackDefaulted, false);
    assert.equal(readJson(path.join(w.dir('codex'), 'config.json')).fallback, 'triage');
  });

  test('in a terminal (ask function) with none recorded or given: asks once offering main; empty gives main, name gives name, bad refuses before writes', async (t) => {
    // Empty answer -> main
    {
      const w = world(t);
      const questions = [];
      const r = await run(w, { ask: (q) => { questions.push(q); return ''; } });
      assert.equal(r.ok, true, JSON.stringify(r.problems));
      assert.equal(questions.length, 1);
      assert.equal(questions[0], 'Which name receives notices that match no one? [main] ');
      assert.equal(r.fallback, 'main');
      assert.equal(r.fallbackDefaulted, false);
      const cfg = readJson(path.join(w.dir('codex'), 'config.json'));
      assert.equal(cfg.fallback, 'main');
    }

    // Whitespace-only answer -> main
    {
      const w = world(t);
      const r = await run(w, { ask: async () => '   \n' });
      assert.equal(r.ok, true, JSON.stringify(r.problems));
      assert.equal(r.fallback, 'main');
      assert.equal(r.fallbackDefaulted, false);
    }

    // Named answer (trimmed) -> recorded as fallback
    {
      const w = world(t);
      const questions = [];
      const r = await run(w, { ask: async (q) => { questions.push(q); return '  triage  '; } });
      assert.equal(r.ok, true, JSON.stringify(r.problems));
      assert.equal(questions.length, 1);
      assert.equal(r.fallback, 'triage');
      assert.equal(r.fallbackDefaulted, false);
      assert.equal(readJson(path.join(w.dir('codex'), 'config.json')).fallback, 'triage');
    }

    // Bad answer -> refused before anything is written
    for (const bad of ['Bad Name', 'UPPER', 'a/b', 'a_b', 'a'.repeat(33)]) {
      const w = world(t);
      const r = await run(w, { ask: () => bad });
      assertRefusedBeforeWrites(w, r);
    }
  });

  test('setup does not call ask when an earlier phase-1 check fails (e.g. signed out)', async (t) => {
    const w = world(t);
    w.setGcloud({ account: '' });
    let asked = 0;
    const r = await run(w, { ask: () => { asked += 1; return 'triage'; } });
    assertRefusedBeforeWrites(w, r);
    assert.equal(asked, 0, 'earlier phase-1 failure stops before prompting');
  });

  test('with no terminal and no option: records main and sets fallbackDefaulted true', async (t) => {
    const w = world(t);
    const r = await run(w);
    assert.equal(r.ok, true, JSON.stringify(r.problems));
    assert.equal(r.fallback, 'main');
    assert.equal(r.fallbackDefaulted, true);
    const cfg = readJson(path.join(w.dir('codex'), 'config.json'));
    assert.equal(cfg.fallback, 'main');
  });

  test('Set up again: config.json holds fallback triage, setup does not ask, and a notice for a name nobody set up goes to triage/home', async (t) => {
    const w = world(t);
    const first = await run(w, { fallback: 'triage' });
    assert.equal(first.ok, true, JSON.stringify(first.problems));
    const dir = w.dir('codex');

    let asked = 0;
    const second = await run(w, { ask: () => { asked += 1; return 'nope'; } });
    assert.equal(second.ok, true, JSON.stringify(second.problems));
    assert.equal(asked, 0, 'the recorded fallback prevents asking');
    assert.equal(second.fallback, 'triage');
    assert.equal(second.fallbackDefaulted, false);

    // The core reader gives triage for this folder, and the notice goes to triage/home
    const { readFallback, setChat } = await import('../../core/chats.js');
    assert.equal(readFallback(dir), 'triage');
    const st = openStore(path.join(dir, 'store.db'));
    w.s.onCleanup(() => st.close());
    const lease = new Lease(st, { holder: 'test', renewMs: 60_000 });
    w.s.onCleanup(() => lease.release());
    assert.equal(lease.tryAcquire(), true);
    befriend(st, B);
    setChat(st, { chat: 'chat-triage', bot: 'triage', now: T0 });
    setChat(st, { chat: 'chat-main', bot: 'main', now: T0 });
    const m = notice({ n: 1, toBot: 'kx', body: 'for kx' });
    await receive.receiveBatch({
      lease,
      pubsub: fakePubSub(),
      subscription: `inbox-${idText(A.id)}`,
      identity: A,
      batch: [m.pulled],
      now: NOW,
      certs,
      fallback: () => readFallback(dir),
    });
    assert.deepEqual(notices.listUnread(st, { chat: 'chat-main', fallback: readFallback(dir), now: NOW }), []);
    assert.deepEqual(notices.listUnread(st, { chat: 'chat-triage', fallback: readFallback(dir), now: NOW }).map((n) => n.body), ['for kx']);
  });

  test('a later run keeps the recorded fallback without asking unless the fallback option names another', async (t) => {
    const w = world(t);
    const dir = w.dir('codex');
    assert.equal((await run(w, { fallback: 'triage' })).ok, true);

    let asked = 0;
    const keep = await run(w, { ask: () => { asked += 1; return 'other'; } });
    assert.equal(keep.ok, true, JSON.stringify(keep.problems));
    assert.equal(asked, 0);
    assert.equal(keep.fallback, 'triage');
    assert.equal(keep.fallbackDefaulted, false);
    assert.equal(keep.alreadySetUp, true);
    assert.equal(readJson(path.join(dir, 'config.json')).fallback, 'triage');

    const changed = await run(w, { fallback: 'intake', ask: () => { asked += 1; return 'other'; } });
    assert.equal(changed.ok, true, JSON.stringify(changed.problems));
    assert.equal(asked, 0);
    assert.equal(changed.fallback, 'intake');
    assert.ok(changed.changes.includes('config'));
    assert.equal(readJson(path.join(dir, 'config.json')).fallback, 'intake');
  });

  test('bad name in fallback option is refused before anything is written (first run and repeat run)', async (t) => {
    for (const bad of ['Bad Name', 'UPPER', 'x/y', 'x_y', 'a'.repeat(33), '']) {
      const w = world(t);
      const r = await run(w, { fallback: bad });
      assertRefusedBeforeWrites(w, r);
    }

    const w = world(t);
    assert.equal((await run(w, { fallback: 'triage' })).ok, true);
    const before = snapshot(w.home);
    const mark = w.google.mark();
    const bad = await run(w, { fallback: 'Not Valid' });
    assertRefusedBeforeWrites(w, bad, { mark, firstRun: false });
    assert.deepEqual(snapshot(w.home), before);
    assert.equal(readJson(path.join(w.dir('codex'), 'config.json')).fallback, 'triage');
  });
});

// ============================================================ CLI setup & usage

describe('CLI setup: --fallback, TTY prompt, non-TTY notice, and usage', { skip: SKIP }, () => {
  test('CLI --fallback records fallback without prompting', async (t) => {
    const w = world(t);
    let asked = 0;
    const res = await cli(w, ['setup', '--harness', 'codex', '--fallback', 'triage'], { ask: () => { asked += 1; return 'x'; } });
    assert.equal(res.code, 0, res.err);
    assert.equal(asked, 0);
    assert.ok(res.outLines.includes('fallback: triage'), res.out);
    assert.equal(readJson(path.join(w.dir('codex'), 'config.json')).fallback, 'triage');
  });

  test('CLI --fallback with a bad name exits 1 with problem and writes nothing', async (t) => {
    const w = world(t);
    const res = await cli(w, ['setup', '--harness', 'codex', '--fallback', 'Bad Name']);
    assert.equal(res.code, 1, res.out + res.err);
    assert.ok(res.errLines.some((l) => l.startsWith('problem: ')), res.err);
    assert.equal(fs.existsSync(w.dir('codex')), false);
  });

  test('CLI setup in a TTY (stdin.isTTY && stdout.isTTY) asks once, records answer or main on empty, refuses bad answer', async (t) => {
    // Named answer
    {
      const w = world(t);
      const tty = ttyStreams('triage\n');
      const stderr = sink();
      const code = await main(['setup', '--harness', 'codex'], { stdin: tty.stdin, stdout: tty.stdout, stderr, ...w.deps() });
      assert.equal(code, 0, stderr.text);
      assert.ok(tty.text.includes('Which name receives notices that match no one? [main]'), tty.text);
      assert.ok(tty.lines.includes('fallback: triage'), tty.text);
      assert.equal(readJson(path.join(w.dir('codex'), 'config.json')).fallback, 'triage');
    }

    // Empty answer -> main
    {
      const w = world(t);
      const tty = ttyStreams('\n');
      const stderr = sink();
      const code = await main(['setup', '--harness', 'codex'], { stdin: tty.stdin, stdout: tty.stdout, stderr, ...w.deps() });
      assert.equal(code, 0, stderr.text);
      assert.ok(tty.text.includes('Which name receives notices that match no one? [main]'), tty.text);
      assert.ok(tty.lines.includes('fallback: main'), tty.text);
      assert.equal(readJson(path.join(w.dir('codex'), 'config.json')).fallback, 'main');
    }

    // Bad answer -> exit 1, nothing written
    {
      const w = world(t);
      const tty = ttyStreams('Bad Name\n');
      const stderr = sink();
      const code = await main(['setup', '--harness', 'codex'], { stdin: tty.stdin, stdout: tty.stdout, stderr, ...w.deps() });
      assert.equal(code, 1, tty.text + stderr.text);
      assert.ok(stderr.lines.some((l) => l.startsWith('problem: ')), stderr.text);
      assert.equal(fs.existsSync(w.dir('codex')), false);
    }
  });

  test('CLI setup with no terminal and no option records main and says so, naming --fallback', async (t) => {
    const w = world(t);
    const stdin = new PassThrough();
    stdin.isTTY = false;
    stdin.end();
    const res = await cli(w, ['setup', '--harness', 'codex'], { stdin });
    assert.equal(res.code, 0, res.err);
    assert.ok(res.outLines.includes('fallback: main'), res.out);
    assert.match(res.out, /main/, res.out);
    assert.ok(res.out.includes('--fallback'), `mentions --fallback to change it: ${res.out}`);
    assertNoCliOrder(res.out + res.err, 'cli setup non-TTY default fallback');
    assert.equal(readJson(path.join(w.dir('codex'), 'config.json')).fallback, 'main');
  });

  test('CLI usage text names --fallback', async (t) => {
    const w = world(t);
    const res = await cli(w, ['setup']);
    assert.equal(res.code, 2);
    assert.ok(res.err.includes('--fallback'), res.err);
  });
});

// ============================================================ doctor() and CLI doctor

describe('doctor() and CLI doctor show the fallback', { skip: SKIP }, () => {
  test('doctor reports the fallback: default main, a custom one, and main when config.json holds none or an empty one', async (t) => {
    const cases = [
      { label: 'default main', arrange: async (w) => run(w), expected: 'main' },
      { label: 'custom fallback', arrange: async (w) => run(w, { fallback: 'triage' }), expected: 'triage' },
      ...[['no fallback in config.json', undefined], ['an empty fallback in config.json', '']].map(([label, saved]) => ({
        label,
        arrange: async (w) => {
          await run(w, { fallback: 'triage' });
          const f = path.join(w.dir('codex'), 'config.json');
          const c = readJson(f);
          c.fallback = saved; // undefined: JSON leaves the key out
          fs.writeFileSync(f, JSON.stringify(c, null, 2) + '\n', { mode: 0o600 });
        },
        expected: 'main',
      })),
    ];

    for (const c of cases) {
      await t.test(c.label, async (st) => {
        const w = world(st);
        await c.arrange(w);

        const d = await doctor({ harness: 'codex', ...w.deps() });
        assert.equal(d.ok, true, JSON.stringify(d.problems));
        const [h] = d.harnesses;
        assert.equal(h.fallback, c.expected);
        const cfgCheck = h.checks.find((x) => x.name === 'config');
        assert.equal(cfgCheck.ok, true);
        assert.ok(cfgCheck.text.includes(`fallback ${c.expected}`), `config check text: ${cfgCheck.text}`);

        const res = await cli(w, ['doctor', '--harness', 'codex']);
        assert.equal(res.code, 0, res.out + res.err);
        assert.ok(res.outLines.includes(`  fallback: ${c.expected}`), `CLI doctor stdout:\n${res.out}`);
        assert.ok(
          res.outLines.some((l) => l.startsWith('  config: ') && l.includes(`fallback ${c.expected}`)),
          `CLI doctor config check line:\n${res.out}`,
        );
      });
    }
  });
});

// ============================================================ strict names, and a setup that stops part way

describe('setup strict name check and setup/doctor agreement on saved config', { skip: SKIP }, () => {
  test('core/chats.js exports strict isName(value) rejecting non-strings', async () => {
    const mod = await import('../../core/chats.js');
    assert.equal(typeof mod.isName, 'function', 'isName is exported from core/chats.js');
    assert.equal(mod.isName('ops'), true);
    assert.equal(mod.isName('a-0'), true);
    for (const bad of [42, ['ops'], null, undefined, {}, '', 'Bad Name', 'a'.repeat(33)]) {
      assert.equal(mod.isName(bad), false, JSON.stringify(bad));
    }
  });

  test('explicit non-string fallback options (42, ["ops"], null, {}) are refused in phase 1 without writing or asking', async (t) => {
    for (const bad of [42, ['ops'], null, {}]) {
      await t.test(`fallback=${JSON.stringify(bad)}`, async (st) => {
        const w = world(st);
        let asked = 0;
        const r = await run(w, { fallback: bad, ask: () => { asked += 1; return 'main'; } });
        assertRefusedBeforeWrites(w, r);
        assert.equal(asked, 0, 'does not call ask on invalid explicit option');
      });
    }
  });

  test('non-string ask answers (42, ["ops"], {}) are refused in phase 1 before anything is written', async (t) => {
    for (const bad of [42, ['ops'], {}]) {
      await t.test(`ask returns ${JSON.stringify(bad)}`, async (st) => {
        const w = world(st);
        const r = await run(w, { ask: () => bad });
        assertRefusedBeforeWrites(w, r);
      });
    }
  });

  test('saved config with an invalid fallback: doctor reports healthy main; a repeat setup treats it as none recorded: it asks once, or records main with no terminal', async (t) => {
    for (const badFallback of ['Bad Name', 42, '']) {
      await t.test(`saved fallback=${JSON.stringify(badFallback)}`, async (st) => {
        const w = world(st);
        assert.equal((await run(w, { fallback: 'triage' })).ok, true);
        const cfgFile = path.join(w.dir('codex'), 'config.json');
        const damage = () => {
          const cfg = readJson(cfgFile);
          cfg.fallback = badFallback;
          fs.writeFileSync(cfgFile, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });
        };
        damage();

        const d = await doctor({ harness: 'codex', ...w.deps() });
        assert.equal(d.ok, true, JSON.stringify(d.problems));
        assert.equal(d.harnesses[0].fallback, 'main');

        const questions = [];
        const r = await run(w, { ask: (q) => { questions.push(q); return 'ops'; } });
        assert.equal(r.ok, true, JSON.stringify(r.problems));
        assert.deepEqual(questions, ['Which name receives notices that match no one? [main] ']);
        assert.equal(r.fallback, 'ops');
        assert.equal(r.fallbackDefaulted, false);
        assert.equal(readJson(cfgFile).fallback, 'ops');

        damage();
        const quiet = await run(w);
        assert.equal(quiet.ok, true, JSON.stringify(quiet.problems));
        assert.equal(quiet.fallback, 'main');
        assert.equal(quiet.fallbackDefaulted, true);
        assert.equal(readJson(cfgFile).fallback, 'main');
      });
    }
  });
});

describe('partial/incomplete setup after writing default main preserves fallbackDefaulted and CLI guidance', { skip: SKIP }, () => {
  test('non-interactive setup failing after writing config.json returns incomplete with fallback main and fallbackDefaulted true', async (t) => {
    const w = world(t);
    w.google.fail('createSubscription', { prefix: 'inbox-' });
    const r = await run(w);
    assert.equal(r.ok, false);
    assert.equal(r.incomplete, true);
    assert.ok(r.changes.includes('config'), `changes: ${JSON.stringify(r.changes)}`);
    assert.equal(r.fallback, 'main');
    assert.equal(r.fallbackDefaulted, true);
    assert.equal(readJson(path.join(w.dir('codex'), 'config.json')).fallback, 'main');
  });

  test('CLI non-interactive setup failing after writing config.json exits 1 and prints default main and --fallback guidance on stderr', async (t) => {
    const w = world(t);
    w.google.fail('createSubscription', { prefix: 'inbox-' });
    const stdin = new PassThrough();
    stdin.isTTY = false;
    stdin.end();
    const res = await cli(w, ['setup', '--harness', 'codex'], { stdin });
    assert.equal(res.code, 1, res.out + res.err);
    assert.ok(res.err.includes('main'), `stderr names main: ${res.err}`);
    assert.ok(res.err.includes('--fallback'), `stderr names --fallback: ${res.err}`);
    assertNoCliOrder(res.out + res.err, 'cli incomplete setup default fallback');
  });

  test('contrast: phase-1 refusal before config.json is written sets no fallbackDefaulted and prints no --fallback note on stderr', async (t) => {
    const w = world(t);
    w.setGcloud({ account: '' });
    const r = await run(w);
    assertRefusedBeforeWrites(w, r);
    assert.notEqual(r.fallbackDefaulted, true);

    const w2 = world(t);
    w2.setGcloud({ account: '' });
    const stdin = new PassThrough();
    stdin.isTTY = false;
    stdin.end();
    const res = await cli(w2, ['setup', '--harness', 'codex'], { stdin });
    assert.equal(res.code, 1);
    assert.ok(!res.err.includes('--fallback'), `no default-fallback note when nothing was written: ${res.err}`);
  });
});
