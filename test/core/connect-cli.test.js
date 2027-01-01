// Tests of the command `heyfleet connect`, and the question that
// `heyfleet setup` asks at its end (core/cli.js main).
// Written from the requirement (spec identity-and-friends "Connect every
// identity on one machine"). The homes are temporary, gcloud and Pub/Sub are fakes.

process.env.TZ = 'UTC';

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { once } from 'node:events';
import { PassThrough } from 'node:stream';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { main } from '../../core/cli.js';
import { connectFriend } from '../../core/friends.js';
import { SKIP, sink } from './helpers/setup-fakes.js';
import { connectHome, editConfig } from './helpers/connect-home.js';
import { FORBIDDEN_CLI } from './helpers/not-set-up.js';
import { afterFriendWrites, rotateInChild, harnessOf } from './helpers/stop-points.js';

const T = { timeout: 60_000, skip: SKIP };
const CC = 'claude-code';
const CX = 'codex';
const OR = 'orca';
const AG = 'antigravity';
const CP = 'copilot';
const CLI = fileURLToPath(new URL('../../core/cli.js', import.meta.url));
const QUESTION = 'Connect your agent apps on this computer, so they can message each other? [Y/n] ';
// Since 2026-12-25 no text tells the user to type the command: the agent connects
// the apps with friends connect when its user asks (spec "Connect every identity on one machine").
const NOTE = 'your agent apps on this computer are not all connected: your agent can connect them when you ask it to';
const DECLINED = 'not connected: your agent can connect them when you ask it to';
const AGENT = 'your agent can connect them when you ask it to';
const AGAIN = 'connect the apps again';
const COMMAND = 'heyfleet connect';

const noTerminal = () => {
  const s = new PassThrough();
  s.end();
  return s;
};

async function cli(h, argv, extra = {}) {
  const stdout = sink();
  const stderr = sink();
  const code = await main(argv, { ...h.deps(), stdin: noTerminal(), stdout, stderr, ...extra });
  return { code, out: stdout.text, err: stderr.text, lines: stdout.lines.filter(Boolean), errLines: stderr.lines.filter(Boolean) };
}
const setupArgs = (harness, ...more) => ['setup', '--harness', harness, '--fallback', 'main', ...more];

const isFriend = (h, a, b) => h.rowOf(a, b)?.state === 'friend';
function assertNotConnected(h, a, b) {
  assert.notEqual(h.rowOf(a, b)?.state, 'friend', `${a} must not hold ${b} as a friend`);
  assert.notEqual(h.rowOf(b, a)?.state, 'friend', `${b} must not hold ${a} as a friend`);
}

// The lines that name exactly these harnesses of the five.
const NAMES = [CC, CX, OR, AG, CP];
const linesOf = (lines, ...names) => lines.filter((l) => NAMES.every((n) => new RegExp(`\\b${n}\\b`).test(l) === names.includes(n)));

function within(promise, ms, what) {
  let timer;
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new assert.AssertionError({ message: `${what} still hangs after ${ms} ms` })), ms);
    }),
  ]);
}

// ============================================================ the command

describe('heyfleet connect', () => {
  test('any option and any second word is a wrong call: exit 2, the usage names connect, nothing is written; the plain call exits 0', T, async (t) => {
    const h = connectHome(t);
    await h.installAll(CC, CX);
    const before = h.dumpAll(CC, CX);
    for (const argv of [
      ['connect', '--harness', CX],
      ['connect', '--fallback', 'main'],
      ['connect', '--project', 'example-project'],
      ['connect', '--all'],
      ['connect', '-y'],
      ['connect', CX],
      ['connect', 'connect'],
    ]) {
      const r = await cli(h, argv);
      assert.equal(r.code, 2, argv.join(' '));
      assert.ok(r.err.includes(COMMAND), `the usage names the command: ${r.err}`);
      assert.equal(r.out, '');
      assert.deepEqual(h.dumpAll(CC, CX), before, argv.join(' '));
    }
    const good = await cli(h, ['connect']);
    assert.equal(good.code, 0, good.err);
    h.assertFriends(CC, CX);
  });

  test('counts first; one line for each pair connected or updated and each identity or pair skipped; none for a pair that is already friends; exit 0 with skips', T, async (t) => {
    const h = connectHome(t);
    await h.installAll(...NAMES);
    fs.rmSync(h.configFile(CP));
    // Four that can take part: six pairs.
    h.befriend(CC, CX); // already friends
    h.befriendSide(CC, h.me(OR), { address: 'owner/mac-old/orca' }); // friends, one with an older address
    h.befriendSide(OR, h.me(CC));
    h.befriend(CX, OR);
    await h.removeFriendAt(CX, h.me(OR).code); // removed; the three pairs with antigravity are new

    const r = await cli(h, ['connect']);
    assert.equal(r.code, 0, r.err);
    assert.equal(r.err, '');
    assert.equal(r.lines.length, 7, `counts, 3 connected, 1 updated, 1 pair skipped, 1 left out:\n${r.out}`);
    const [counts, ...rest] = r.lines;
    assert.match(counts, /\b3\b/, 'the first line counts the three connected pairs');
    assert.ok(!NAMES.some((n) => new RegExp(`\\b${n}\\b`).test(counts)), `the counts line is about no single app: ${counts}`);
    for (const pair of [[CC, AG], [CX, AG], [OR, AG], [CC, OR], [CX, OR]]) {
      assert.equal(linesOf(rest, ...pair).length, 1, `one line for ${pair.join(' and ')}:\n${r.out}`);
    }
    assert.equal(linesOf(rest, CP).length, 1, 'one line for the one left out');
    const cpLine = linesOf(rest, CP)[0];
    assert.match(cpLine, /copilot: left out:.*setup has not finished/i, cpLine);
    assert.match(cpLine, /\bask\s+(?:your|their)\s+agent\b.*\bfinish\b/i, cpLine);
    assert.ok(cpLine.includes(AGAIN), cpLine);
    assert.doesNotMatch(cpLine, FORBIDDEN_CLI, cpLine);
    assert.equal(linesOf(rest, CC, CX).length, 0, 'no line for the pair that is already friends');
    h.assertFriends(CC, OR);
    h.assertFriends(OR, AG);

    const again = await cli(h, ['connect']);
    assert.equal(again.code, 0);
    assert.equal(again.lines.length, 3, `counts, the removed pair, the one left out:\n${again.out}`);
  });

  test('a pair that fails: exit 1, a problem line on stderr names it, the others are connected', T, async (t) => {
    const h = connectHome(t);
    await h.installAll(CC, CX, OR);
    const mend = h.breakFriendWrites(CX);
    const r = await cli(h, ['connect']);
    assert.equal(r.code, 1);
    for (const pair of [[CC, CX], [CX, OR]]) {
      const [line, ...more] = linesOf(r.errLines, ...pair);
      assert.ok(line?.startsWith('problem: '), `a problem line for ${pair.join(' and ')}: ${r.err}`);
      assert.deepEqual(more, []);
      assert.deepEqual(linesOf(r.lines, ...pair), [], 'and no line on stdout');
    }
    assert.equal(linesOf(r.lines, CC, OR).length, 1);
    h.assertFriends(CC, OR);
    mend();
    assert.equal((await cli(h, ['connect'])).code, 0);
    h.assertFriends(CC, CX);
    h.assertFriends(CX, OR);
  });

  test('a store.db that cannot be read: exit 1 and a problem line on stderr', T, async (t) => {
    const h = connectHome(t);
    await h.installAll(CC, CX, OR);
    for (const name of fs.readdirSync(h.dir(CX))) if (name.startsWith('store.db')) fs.rmSync(path.join(h.dir(CX), name));
    fs.writeFileSync(h.file(CX), 'not a database '.repeat(100));
    const r = await cli(h, ['connect']);
    assert.equal(r.code, 1);
    const unreadable = linesOf(r.errLines, CX).filter((l) => l.startsWith('problem: '));
    assert.equal(unreadable.length, 1, r.err);
    assert.match(unreadable[0], /\bstore could not be read\b/i, unreadable[0]);
    assert.match(unreadable[0], /\bask\s+(?:your|their)\s+agent\b.*\bcheck\s+Heyfleet'?s?\s+status\b/i, unreadable[0]);
    assert.doesNotMatch(unreadable[0], FORBIDDEN_CLI, unreadable[0]);
    h.assertFriends(CC, OR);
  });

  test('keys that change at every look: exit 1, and the problem line says to connect the apps again, naming no command', T, async (t) => {
    const h = connectHome(t);
    await h.installAll(CC, CX);
    let writes = 0;
    const point = afterFriendWrites(t, ({ file }) => {
      if (harnessOf(file) !== CC) return;
      writes += 1;
      if (writes > 20) throw new Error('connect goes on without end');
      rotateInChild(h, CX);
    });
    const r = await cli(h, ['connect']);
    point.stop();
    assert.equal(r.code, 1);
    const [line] = linesOf(r.errLines, CC, CX);
    assert.ok(line?.startsWith('problem: ') && line.includes(AGAIN), r.err);
    assert.ok(!line.includes(COMMAND), `no command for the user: ${line}`);
  });

  test('the output holds no account name, no seed and no key, also for one left out for a changed account and for a skipped pair', T, async (t) => {
    const h = connectHome(t);
    const accounts = {
      [CC]: ['anna-cc@example.com', 'anna-bot@example-project.iam.gserviceaccount.com'],
      [CX]: ['bert-cx@example.com', 'bert-bot@example-project.iam.gserviceaccount.com'],
      [OR]: ['cleo-or@example.com', null],
      [AG]: ['dora-ag@example.com', 'dora-bot@example-project.iam.gserviceaccount.com'],
      [CP]: ['emil-cp@example.com', 'emil-bot@example-project.iam.gserviceaccount.com'],
    };
    for (const [x, [account, robot]] of Object.entries(accounts)) await h.install(x, { account, ...(robot ? { robot } : {}) });
    editConfig(h, AG, { robot: 'fred-bot@example-project.iam.gserviceaccount.com' });
    editConfig(h, OR, { account: 'gina-or@example.com' });
    h.befriend(CC, CP);
    await h.removeFriendAt(CC, h.me(CP).code);
    const people = NAMES.map((x) => h.me(x));
    const mend = h.breakFriendWrites(CP); // a failure is printed too

    const outs = [await cli(h, ['connect'])];
    mend();
    outs.push(await cli(h, ['connect']));
    const [first, second] = outs;
    assert.equal(linesOf(first.lines, CC, CX).length, 1, `connected: ${first.out}`);
    assert.equal(linesOf(first.lines, CC, CP).length, 1, `skipped: ${first.out}`);
    assert.equal(linesOf(first.lines, AG).length, 1, `left out: ${first.out}`);
    assert.equal(linesOf(first.lines, OR).length, 1, `left out: ${first.out}`);
    assert.equal(linesOf(first.errLines, CX, CP).length, 1, `failed: ${first.err}`);
    assert.equal(linesOf(second.lines, CX, CP).length, 1, `connected: ${second.out}`);
    const text = outs.map((o) => o.out + o.err).join('\n');
    assert.ok(!text.includes('@'), `no account: ${text}`);
    for (const name of ['anna', 'bert', 'cleo', 'dora', 'emil', 'fred', 'gina', 'gserviceaccount', 'example.com']) {
      assert.ok(!text.includes(name), `no part of an account name (${name}): ${text}`);
    }
    for (const p of people) {
      for (const seed of p.seedForms) assert.ok(!text.includes(seed), 'no seed');
      for (const key of Object.values(p.keys)) {
        for (const form of ['hex', 'base64', 'base64url']) assert.ok(!text.includes(Buffer.from(key).toString(form).slice(0, 24)), 'no key');
      }
    }
  });

  test('the real program: heyfleet connect in its own process, with no gcloud on PATH', T, async (t) => {
    const h = connectHome(t);
    await h.installAll(CC, CX);
    const child = spawnSync(process.execPath, [CLI, 'connect'], {
      encoding: 'utf8',
      timeout: 30_000,
      env: { HOME: h.home, USERPROFILE: h.home, PATH: h.w.empty },
    });
    assert.equal(child.status, 0, child.stderr);
    assert.equal(linesOf(child.stdout.split('\n'), CC, CX).length, 1, child.stdout);
    h.assertFriends(CC, CX);
  });
});

// ============================================================ setup's question

describe('setup offers heyfleet connect, with an ask function', () => {
  const ALWAYS = Symbol('throws');
  const asking = (answer, questions) => async (question) => {
    questions.push(question);
    if (answer === ALWAYS) throw new Error('the input failed');
    return answer;
  };

  for (const answer of ['', 'y', 'yes', 'Y', ' YES ', '  ']) {
    test(`the answer ${JSON.stringify(answer)} connects`, T, async (t) => {
      const h = connectHome(t);
      await h.install(CC);
      const questions = [];
      const r = await cli(h, setupArgs(CX), { ask: asking(answer, questions) });
      assert.deepEqual(questions, [QUESTION], 'exactly the expected question, once');
      assert.equal(r.code, 0, r.err);
      h.assertFriends(CC, CX);
      assert.equal(linesOf(r.lines, CC, CX).length, 1, `it says what it connected: ${r.out}`);
      assert.ok(!r.out.includes(NOTE));
    });
  }

  for (const [what, answer] of [
    ['"n"', 'n'],
    ['"no"', 'no'],
    ['"NO"', 'NO'],
    ['other text', 'maybe'],
    ['text that begins with y', 'yep'],
    ['null (the input ended)', null],
    ['undefined (the input ended)', undefined],
    ['a throw (the input failed)', ALWAYS],
  ]) {
    test(`the answer ${what} does not connect, and one line says that the agent can connect them, naming no command; setup still succeeds`, T, async (t) => {
      const h = connectHome(t);
      await h.install(CC);
      const questions = [];
      const r = await cli(h, setupArgs(CX), { ask: asking(answer, questions) });
      assert.deepEqual(questions, [QUESTION]);
      assert.equal(r.code, 0, r.err);
      assertNotConnected(h, CC, CX);
      assert.equal(r.lines.filter((l) => l === DECLINED).length, 1, `the one line: ${r.out}${r.err}`);
      assert.ok(!(r.out + r.err).includes(COMMAND), `names no command: ${r.out}${r.err}`);
    });
  }

  test('nothing to connect: no question and no line for one identity, for friends, and for pairs that are only skipped', T, async (t) => {
    const h = connectHome(t);
    const questions = [];
    const both = async (harness) => {
      const n = questions.length;
      const asked = await cli(h, setupArgs(harness), { ask: asking('n', questions) });
      const silent = await cli(h, setupArgs(harness));
      assert.equal(asked.code, 0, asked.err);
      assert.equal(silent.code, 0, silent.err);
      const text = asked.out + asked.err + silent.out + silent.err;
      assert.ok(!text.includes(COMMAND), `setup names no command for the user: ${text}`);
      return { asked: questions.length - n, named: text.includes(AGENT) };
    };
    const QUIET = { asked: 0, named: false };
    const OFFERED = { asked: 1, named: true };
    assert.deepEqual(await both(CC), QUIET, 'one identity');
    assert.deepEqual(await both(CX), OFFERED, 'a pair that could be connected');
    h.befriend(CC, CX);
    assert.deepEqual(await both(CX), QUIET, 'all are friends');
    await h.removeFriendAt(CC, h.me(CX).code);
    assert.deepEqual(await both(CX), QUIET, 'only a removed pair');
    fs.rmSync(h.configFile(CC));
    assert.deepEqual(await both(CX), QUIET, 'the other identity is left out');
    assert.deepEqual(await both(OR), OFFERED, 'one more identity');
  });

  test('pairs of another project are not offered, the same project is', T, async (t) => {
    const h = connectHome(t);
    await h.install(CC, { project: 'other-project' });
    const questions = [];
    await cli(h, setupArgs(CX), { ask: asking('', questions) });
    assert.deepEqual(questions, []);
    await cli(h, setupArgs(OR), { ask: asking('', questions) });
    assert.deepEqual(questions, [QUESTION]);
    h.assertFriends(CX, OR);
    assertNotConnected(h, CC, OR);
  });

  test('a setup that fails asks nothing; the same setup, once it succeeds, asks', T, async (t) => {
    const h = connectHome(t);
    await h.installAll(CC, OR);
    const questions = [];
    h.w.setGcloud({ helper: 'fail' });
    const bad = await cli(h, setupArgs(CX), { ask: asking('', questions) });
    assert.equal(bad.code, 1);
    assert.deepEqual(questions, []);
    assert.ok(!(bad.out + bad.err).includes(COMMAND), bad.err);
    assert.ok(!(bad.out + bad.err).includes(AGENT), bad.err);
    assertNotConnected(h, CC, OR);
    h.w.setGcloud();
    const good = await cli(h, setupArgs(CX), { ask: asking('', questions) });
    assert.equal(good.code, 0, good.err);
    assert.deepEqual(questions, [QUESTION]);
    h.assertFriends(CC, OR);
  });

  test('a failure of connect after Yes is printed, and setup still exits 0', T, async (t) => {
    const h = connectHome(t);
    await h.installAll(CC, OR);
    const mend = h.breakFriendWrites(CC);
    const questions = [];
    const r = await cli(h, setupArgs(CX), { ask: asking('y', questions) });
    assert.deepEqual(questions, [QUESTION]);
    assert.equal(r.code, 0, 'the exit code of setup does not change');
    for (const pair of [[CC, CX], [CC, OR]]) {
      assert.equal(linesOf([...r.lines, ...r.errLines], ...pair).length, 1, `the failure is printed: ${r.out}${r.err}`);
    }
    h.assertFriends(CX, OR);
    mend();

    // A store that cannot be read is a failure too.
    fs.rmSync(h.file(CC));
    for (const name of [`${h.file(CC)}-wal`, `${h.file(CC)}-shm`]) fs.rmSync(name, { force: true });
    fs.writeFileSync(h.file(CC), 'not a database '.repeat(100));
    const next = await cli(h, setupArgs(CP), { ask: asking('y', questions) });
    assert.equal(next.code, 0, next.err);
    assert.equal(questions.length, 2);
    assert.ok(linesOf([...next.lines, ...next.errLines], CC).length >= 1, `the failure is printed: ${next.out}${next.err}`);
    h.assertFriends(CX, CP);
  });

  test('a friend that is removed while the question is open stays removed; the other pairs are connected', T, async (t) => {
    const h = connectHome(t);
    await h.installAll(CC, CX, OR);
    h.befriend(CC, CX);
    let asked = 0;
    const ask = async (question) => {
      asked += 1;
      assert.equal(question, QUESTION);
      await h.removeFriendAt(CC, h.me(CX).code);
      return 'y';
    };
    // codex moves, so the pair would be updated.
    const r = await cli(h, setupArgs(CX, '--machine', 'mac-studio'), { ask });
    assert.equal(asked, 1);
    assert.equal(r.code, 0, r.err);
    assert.equal(h.rowOf(CC, CX).state, 'removed');
    h.assertFriends(CC, OR);
    h.assertFriends(CX, OR);
  });

  test('the question comes after the older one about the fallback name, by the same road', T, async (t) => {
    const h = connectHome(t);
    await h.install(CC);
    const questions = [];
    const r = await cli(h, ['setup', '--harness', CX], {
      ask: async (q) => {
        questions.push(q);
        return questions.length === 1 ? 'triage' : '';
      },
    });
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(questions, ['Which name receives notices that match no one? [main] ', QUESTION]);
    assert.equal(h.config(CX).fallback, 'triage');
    h.assertFriends(CC, CX);
  });
});

describe('setup offers heyfleet connect, in a terminal and without one', () => {
  // Streams of a terminal. atQuestion(stdin) runs once, when the question
  // has been written to stdout: no timer.
  function terminal(atQuestion = () => {}) {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    stdin.isTTY = true;
    stdout.isTTY = true;
    stdin.on('error', () => {}); // a real terminal's error must not end this test process
    let text = '';
    let seen = false;
    stdout.on('data', (chunk) => {
      text += chunk;
      if (seen || !text.includes(QUESTION)) return;
      seen = true;
      atQuestion(stdin);
    });
    return { stdin, stdout, get text() { return text; }, get seen() { return seen; } };
  }
  async function inTerminal(h, tty, argv = setupArgs(CX)) {
    const stderr = sink();
    const code = await within(main(argv, { ...h.deps(), stdin: tty.stdin, stdout: tty.stdout, stderr }), 15_000, 'setup');
    return { code, err: stderr.text };
  }

  for (const [what, atQuestion] of [
    ['Enter', (stdin) => stdin.write('\n')],
    ['yes and Enter', (stdin) => stdin.write('yes\n')],
  ]) {
    test(`${what} connects`, T, async (t) => {
      const h = connectHome(t);
      await h.install(CC);
      const tty = terminal(atQuestion);
      const r = await inTerminal(h, tty);
      assert.ok(tty.seen, `the question is asked: ${tty.text}`);
      assert.equal(r.code, 0, r.err);
      h.assertFriends(CC, CX);
    });
  }

  for (const [what, atQuestion] of [
    ['n and Enter', (stdin) => stdin.write('n\n')],
    ['an input that ends while the question is open', (stdin) => stdin.end()],
    ['an input that is destroyed with an error while the question is open', (stdin) => stdin.destroy(new Error('the terminal is gone'))],
    ['an input that is destroyed without an error (only close is emitted) while the question is open', (stdin) => stdin.destroy()],
  ]) {
    test(`${what} does not connect, does not hang, and says that the agent can connect them`, T, async (t) => {
      const h = connectHome(t);
      await h.install(CC);
      const tty = terminal(atQuestion);
      const r = await inTerminal(h, tty);
      assert.ok(tty.seen, `the question is asked: ${tty.text}`);
      assert.equal(r.code, 0, r.err);
      assertNotConnected(h, CC, CX);
      assert.ok(tty.text.split('\n').some((l) => l.endsWith(DECLINED)), `the one line: ${tty.text}${r.err}`);
      assert.ok(!(tty.text + r.err).includes(COMMAND), `names no command: ${tty.text}${r.err}`);
    });
  }

  for (const [what, spoil] of [
    ['had already ended', async (stdin) => {
      stdin.end();
      stdin.resume();
      await once(stdin, 'end');
    }],
    ['had already been destroyed with an error', async (stdin) => {
      const closed = new Promise((resolve) => stdin.once('close', resolve));
      stdin.destroy(new Error('the terminal is gone'));
      await closed;
    }],
  ]) {
    test(`an input that ${what} before the question does not connect, does not hang, and says that the agent can connect them`, T, async (t) => {
      const h = connectHome(t);
      await h.install(CC);
      const tty = terminal();
      await spoil(tty.stdin);
      const r = await inTerminal(h, tty);
      assert.equal(r.code, 0, r.err);
      assertNotConnected(h, CC, CX);
      assert.ok(tty.text.split('\n').some((l) => l.endsWith(DECLINED)), `the one line: ${tty.text}${r.err}`);
      assert.ok(!(tty.text + r.err).includes(COMMAND), `names no command: ${tty.text}${r.err}`);
    });
  }

  test('after an answer the question leaves no close or error listener on stdin', T, async (t) => {
    for (const [answer, friends] of [['y', true], ['n', false]]) {
      const h = connectHome(t);
      await h.install(CC);
      const tty = terminal((stdin) => stdin.write(`${answer}\n`));
      const count = () => ({ close: tty.stdin.listenerCount('close'), error: tty.stdin.listenerCount('error') });
      const before = count();
      const r = await inTerminal(h, tty);
      assert.equal(r.code, 0, r.err);
      assert.ok(tty.seen, tty.text);
      assert.equal(isFriend(h, CC, CX), friends, `the answer ${answer} was taken`);
      assert.deepEqual(count(), before);
    }
  });

  test('both questions in one terminal: the fallback name first, then this one', T, async (t) => {
    const h = connectHome(t);
    await h.install(CC);
    const tty = terminal((stdin) => stdin.write('\n'));
    let named = false;
    tty.stdout.on('data', () => {
      if (named || !tty.text.includes('Which name receives notices that match no one? [main] ')) return;
      named = true;
      tty.stdin.write('triage\n');
    });
    const r = await inTerminal(h, tty, ['setup', '--harness', CX]);
    assert.equal(r.code, 0, r.err);
    assert.equal(h.config(CX).fallback, 'triage');
    assert.ok(tty.seen, tty.text);
    h.assertFriends(CC, CX);
  });

  test('no terminal: it does not connect, asks nothing, and prints exactly the one fixed line', T, async (t) => {
    const h = connectHome(t);
    await h.install(CC);
    const plain = await cli(h, setupArgs(CX));
    assert.equal(plain.code, 0, plain.err);
    assert.equal(plain.lines.filter((l) => l === NOTE).length, 1, plain.out);
    assert.ok(!plain.out.includes(QUESTION));
    assertNotConnected(h, CC, CX);

    // Only one of the two is a terminal: that is no terminal either.
    for (const which of ['stdin', 'stdout']) {
      const tty = terminal((stdin) => stdin.write('\n'));
      tty[which === 'stdin' ? 'stdout' : 'stdin'].isTTY = false;
      const r = await inTerminal(h, tty);
      assert.equal(r.code, 0, r.err);
      assert.equal(tty.text.split('\n').filter((l) => l === NOTE).length, 1, `only ${which} is a terminal: ${tty.text}`);
      assert.equal(tty.seen, false);
      assertNotConnected(h, CC, CX);
    }
  });

  test('one side is a friend only (a connect that stopped): setup offers to finish it', T, async (t) => {
    const h = connectHome(t);
    await h.installAll(CC, CX);
    const p = h.me(CX);
    h.withStore(CC, (store) => connectFriend(store, { peer: () => ({ id: p.idBytes, keys: p.keys, address: p.address }), now: h.tick() }));
    const plain = await cli(h, setupArgs(CX));
    assert.ok(plain.lines.includes(NOTE), plain.out);
    assert.equal(isFriend(h, CX, CC), false);
  });
});
