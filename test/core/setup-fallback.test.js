// Tests for issue 57 (task 29.2): the fallback at setup, doctor, and CLI.
// Requirement: issue-57.md 29.2, interface.md section 4,
//   openspec/changes/add-agent-messaging/specs/harness-plugins/spec.md
//   ("The fallback is chosen at setup", "Setup and doctor", "Names, not bots").
//
// Uses the fake gcloud / fake Pub/Sub world of test/core/helpers/setup-fakes.js.
// Expected values come from the spec and interface, never from core/.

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

describe('29.2 setup(): fallback option, terminal prompt, no-terminal default, legacy botFather, and repeat runs', { skip: SKIP }, () => {
  test('29.2 --fallback and --bot-father options each record fallback (not botFather) without asking', async (t) => {
    for (const [label, opt, expected] of [
      ['fallback', { fallback: 'triage' }, 'triage'],
      ['botFather alias', { botFather: 'ops' }, 'ops'],
      ['matching fallback and botFather', { fallback: 'same', botFather: 'same' }, 'same'],
    ]) {
      await t.test(label, async (st) => {
        const w = world(st);
        let asked = 0;
        const r = await run(w, { ...opt, ask: () => { asked += 1; return 'should-not-ask'; } });
        assert.equal(r.ok, true, JSON.stringify(r.problems));
        assert.equal(asked, 0, 'does not ask when option is given');
        assert.equal(r.fallback, expected);
        assert.equal(r.fallbackDefaulted, false);
        const cfg = readJson(path.join(w.dir('codex'), 'config.json'));
        assert.equal(cfg.fallback, expected);
        assert.equal('botFather' in cfg, false, 'does not write botFather key');
      });
    }
  });

  test('29.2 disagreeing fallback and botFather options are refused before writing anything', async (t) => {
    const w = world(t);
    let asked = 0;
    const r = await run(w, { fallback: 'a', botFather: 'b', ask: () => { asked += 1; return 'c'; } });
    assertRefusedBeforeWrites(w, r);
    assert.equal(asked, 0);
  });

  test('29.2 in a terminal (ask function) with none recorded or given: asks once offering main; empty gives main, name gives name, bad refuses before writes', async (t) => {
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
      assert.equal('botFather' in cfg, false);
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

  test('29.2 setup does not call ask when an earlier phase-1 check fails (e.g. signed out)', async (t) => {
    const w = world(t);
    w.setGcloud({ account: '' });
    let asked = 0;
    const r = await run(w, { ask: () => { asked += 1; return 'triage'; } });
    assertRefusedBeforeWrites(w, r);
    assert.equal(asked, 0, 'earlier phase-1 failure stops before prompting');
  });

  test('29.2 with no terminal and no option: records main and sets fallbackDefaulted true', async (t) => {
    const w = world(t);
    const r = await run(w);
    assert.equal(r.ok, true, JSON.stringify(r.problems));
    assert.equal(r.fallback, 'main');
    assert.equal(r.fallbackDefaulted, true);
    const cfg = readJson(path.join(w.dir('codex'), 'config.json'));
    assert.equal(cfg.fallback, 'main');
    assert.equal('botFather' in cfg, false);
  });

  test('29.2 existing config.json with only botFather "bot-father" is read as fallback, setup does not ask, and unknown notices route to bot-father/home', async (t) => {
    const w = world(t);
    const first = await run(w, { fallback: 'triage' });
    assert.equal(first.ok, true, JSON.stringify(first.problems));

    // Rewrite config.json into pre-task-29 shape (only botFather: 'bot-father', no fallback key)
    const dir = w.dir('codex');
    const cfgFile = path.join(dir, 'config.json');
    const oldCfg = readJson(cfgFile);
    delete oldCfg.fallback;
    oldCfg.botFather = 'bot-father';
    fs.writeFileSync(cfgFile, JSON.stringify(oldCfg, null, 2) + '\n', { mode: 0o600 });

    let asked = 0;
    const second = await run(w, { ask: () => { asked += 1; return 'nope'; } });
    assert.equal(second.ok, true, JSON.stringify(second.problems));
    assert.equal(asked, 0, 'existing botFather prevents asking');
    assert.equal(second.fallback, 'bot-father');
    assert.equal(second.fallbackDefaulted, false);

    // Core reader reads 'bot-father' from dir and routes unknown notice to bot-father/home
    const { readFallback, setChat } = await import('../../core/chats.js');
    assert.equal(readFallback(dir), 'bot-father');
    const st = openStore(path.join(dir, 'store.db'));
    w.s.onCleanup(() => st.close());
    const lease = new Lease(st, { holder: 'test', renewMs: 60_000 });
    w.s.onCleanup(() => lease.release());
    assert.equal(lease.tryAcquire(), true);
    befriend(st, B);
    setChat(st, { chat: 'chat-bf', bot: 'bot-father', now: T0 });
    setChat(st, { chat: 'chat-main', bot: 'main', now: T0 });
    const m = notice({ n: 1, toBot: 'kx', body: 'legacy route' });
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
    assert.deepEqual(notices.listUnread(st, { chat: 'chat-bf', fallback: readFallback(dir), now: NOW }).map((n) => n.body), ['legacy route']);
  });

  test('29.2 a later run keeps the recorded fallback without asking unless fallback or botFather names another', async (t) => {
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

  test('29.2 bad name in fallback option is refused before anything is written (first run and repeat run)', async (t) => {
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

describe('29.2 CLI setup: --fallback, --bot-father, TTY prompt, non-TTY notice, and usage', { skip: SKIP }, () => {
  test('29.2 CLI --fallback and --bot-father record fallback (not botFather) without prompting', async (t) => {
    for (const [flag, val] of [['--fallback', 'triage'], ['--bot-father', 'ops']]) {
      const w = world(t);
      let asked = 0;
      const res = await cli(w, ['setup', '--harness', 'codex', flag, val], { ask: () => { asked += 1; return 'x'; } });
      assert.equal(res.code, 0, res.err);
      assert.equal(asked, 0);
      assert.ok(res.outLines.includes(`fallback: ${val}`), res.out);
      const cfg = readJson(path.join(w.dir('codex'), 'config.json'));
      assert.equal(cfg.fallback, val);
      assert.equal('botFather' in cfg, false);
    }
  });

  test('29.2 CLI --fallback a --bot-father b (disagreeing) exits 1 with problem and writes nothing', async (t) => {
    const w = world(t);
    const res = await cli(w, ['setup', '--harness', 'codex', '--fallback', 'a', '--bot-father', 'b']);
    assert.equal(res.code, 1, res.out + res.err);
    assert.ok(res.errLines.some((l) => l.startsWith('problem: ')), res.err);
    assert.equal(fs.existsSync(w.dir('codex')), false);
  });

  test('29.2 CLI --fallback with a bad name exits 1 with problem and writes nothing', async (t) => {
    const w = world(t);
    const res = await cli(w, ['setup', '--harness', 'codex', '--fallback', 'Bad Name']);
    assert.equal(res.code, 1, res.out + res.err);
    assert.ok(res.errLines.some((l) => l.startsWith('problem: ')), res.err);
    assert.equal(fs.existsSync(w.dir('codex')), false);
  });

  test('29.2 CLI setup in a TTY (stdin.isTTY && stdout.isTTY) asks once, records answer or main on empty, refuses bad answer', async (t) => {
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

  test('29.2 CLI setup with no terminal and no option records main and says so, naming --fallback', async (t) => {
    const w = world(t);
    const stdin = new PassThrough();
    stdin.isTTY = false;
    stdin.end();
    const res = await cli(w, ['setup', '--harness', 'codex'], { stdin });
    assert.equal(res.code, 0, res.err);
    assert.ok(res.outLines.includes('fallback: main'), res.out);
    assert.match(res.out, /main/, res.out);
    assert.ok(res.out.includes('--fallback'), `mentions --fallback to change it: ${res.out}`);
    assert.equal(readJson(path.join(w.dir('codex'), 'config.json')).fallback, 'main');
  });

  test('29.2 CLI usage text names --fallback and not --bot-father', async (t) => {
    const w = world(t);
    const res = await cli(w, ['setup']);
    assert.equal(res.code, 2);
    assert.ok(res.err.includes('--fallback'), res.err);
    assert.ok(!res.err.includes('--bot-father'), `usage should not name --bot-father: ${res.err}`);
  });
});

// ============================================================ doctor() and CLI doctor

describe('29.2 doctor() and CLI doctor show the fallback', { skip: SKIP }, () => {
  test('29.2 doctor reports fallback for default main, custom fallback, old botFather config, and fallback winning over botFather', async (t) => {
    const cases = [
      { label: 'default main', arrange: async (w) => run(w), expected: 'main' },
      { label: 'custom fallback', arrange: async (w) => run(w, { fallback: 'triage' }), expected: 'triage' },
      {
        label: 'old config with only botFather',
        arrange: async (w) => {
          await run(w, { fallback: 'triage' });
          const f = path.join(w.dir('codex'), 'config.json');
          const c = readJson(f);
          delete c.fallback;
          c.botFather = 'bot-father';
          fs.writeFileSync(f, JSON.stringify(c, null, 2) + '\n', { mode: 0o600 });
        },
        expected: 'bot-father',
      },
      {
        label: 'config with both fallback and botFather (fallback wins)',
        arrange: async (w) => {
          await run(w, { fallback: 'triage' });
          const f = path.join(w.dir('codex'), 'config.json');
          const c = readJson(f);
          c.botFather = 'ops';
          fs.writeFileSync(f, JSON.stringify(c, null, 2) + '\n', { mode: 0o600 });
        },
        expected: 'triage',
      },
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

// ============================================================ PR 58 review fixes 3 & 5

describe('PR58-R3 setup strict name check and setup/doctor agreement on saved config', { skip: SKIP }, () => {
  test('PR58-R3 core/chats.js exports strict isName(value) rejecting non-strings', async () => {
    const mod = await import('../../core/chats.js');
    assert.equal(typeof mod.isName, 'function', 'isName is exported from core/chats.js');
    assert.equal(mod.isName('ops'), true);
    assert.equal(mod.isName('a-0'), true);
    for (const bad of [42, ['ops'], null, undefined, {}, '', 'Bad Name', 'a'.repeat(33)]) {
      assert.equal(mod.isName(bad), false, JSON.stringify(bad));
    }
  });

  test('PR58-R3 explicit non-string fallback and botFather options (42, ["ops"], null, {}) are refused in phase 1 without writing or asking', async (t) => {
    for (const key of ['fallback', 'botFather']) {
      for (const bad of [42, ['ops'], null, {}]) {
        await t.test(`${key}=${JSON.stringify(bad)}`, async (st) => {
          const w = world(st);
          let asked = 0;
          const r = await run(w, { [key]: bad, ask: () => { asked += 1; return 'main'; } });
          assertRefusedBeforeWrites(w, r);
          assert.equal(asked, 0, 'does not call ask on invalid explicit option');
        });
      }
    }
  });

  test('PR58-R3 non-string ask answers (42, ["ops"], {}) are refused in phase 1 before anything is written', async (t) => {
    for (const bad of [42, ['ops'], {}]) {
      await t.test(`ask returns ${JSON.stringify(bad)}`, async (st) => {
        const w = world(st);
        const r = await run(w, { ask: () => bad });
        assertRefusedBeforeWrites(w, r);
      });
    }
  });

  test('PR58-R3 saved config with invalid fallback and valid botFather: doctor reports healthy ops, repeat setup does not ask and writes clean fallback ops', async (t) => {
    for (const badFallback of ['Bad Name', 42]) {
      await t.test(`saved fallback=${JSON.stringify(badFallback)}, botFather="ops"`, async (st) => {
        const w = world(st);
        assert.equal((await run(w, { fallback: 'triage' })).ok, true);
        const cfgFile = path.join(w.dir('codex'), 'config.json');
        const cfg = readJson(cfgFile);
        cfg.fallback = badFallback;
        cfg.botFather = 'ops';
        fs.writeFileSync(cfgFile, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });

        const d = await doctor({ harness: 'codex', ...w.deps() });
        assert.equal(d.ok, true, JSON.stringify(d.problems));
        assert.equal(d.harnesses[0].fallback, 'ops');

        let asked = 0;
        const r = await run(w, { ask: () => { asked += 1; return 'nope'; } });
        assert.equal(r.ok, true, JSON.stringify(r.problems));
        assert.equal(asked, 0, 'does not ask when saved botFather is valid');
        assert.equal(r.fallback, 'ops');
        assert.equal(r.fallbackDefaulted, false);

        const after = readJson(cfgFile);
        assert.equal(after.fallback, 'ops');
        assert.equal('botFather' in after, false, 'rewritten cleanly without botFather');
      });
    }
  });
});

describe('PR58-R5 partial/incomplete setup after writing default main preserves fallbackDefaulted and CLI guidance', { skip: SKIP }, () => {
  test('PR58-R5 non-interactive setup failing after writing config.json returns incomplete with fallback main and fallbackDefaulted true', async (t) => {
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

  test('PR58-R5 CLI non-interactive setup failing after writing config.json exits 1 and prints default main and --fallback guidance on stderr', async (t) => {
    const w = world(t);
    w.google.fail('createSubscription', { prefix: 'inbox-' });
    const stdin = new PassThrough();
    stdin.isTTY = false;
    stdin.end();
    const res = await cli(w, ['setup', '--harness', 'codex'], { stdin });
    assert.equal(res.code, 1, res.out + res.err);
    assert.ok(res.err.includes('main'), `stderr names main: ${res.err}`);
    assert.ok(res.err.includes('--fallback'), `stderr names --fallback: ${res.err}`);
  });

  test('PR58-R5 contrast: phase-1 refusal before config.json is written sets no fallbackDefaulted and prints no --fallback note on stderr', async (t) => {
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
