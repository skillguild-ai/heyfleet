// Tests of the tool `friends` with the action `connect`, and of the jobs
// setting across two real identities on one computer (core/tools.js, with
// core/connect.js under it), and of the texts of setup, connect and rotate
// that once told the user to type `heyfleet connect` (core/cli.js,
// core/connect.js).
// Written from the requirement, not from the code: spec identity-and-friends
// "The agent connects the apps on one computer" (every scenario), "Each
// friend's jobs ask first or start at once" (scenarios "The user's own app",
// "One direction", "Removed and added again"; "It SHALL stay when the friend's
// new keys are confirmed"), "Connect every identity on one machine" (setup's
// line without a terminal or without an answer), "New keys keep the same
// inbox" (the recovery names the agent's friends connect); harness-plugins
// "The same tools everywhere" (`connect`, with no other parameter);
// design.md of the change hand-over-jobs-with-trust-per-friend, decision 25.
//
// Everything is real but Google, as in connect.test.js: setup, stores, tools,
// publisher, receiver and rotate in a temporary home (helpers/connect-home.js).

process.env.TZ = 'UTC';

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { main } from '../../core/cli.js';
import { connect } from '../../core/connect.js';
import * as friendsModule from '../../core/friends.js';
import { SKIP, sink } from './helpers/setup-fakes.js';
import { connectHome, pairOf, outcomes } from './helpers/connect-home.js';
import { FORBIDDEN_CLI } from './helpers/not-set-up.js';

const T = { timeout: 90_000, skip: SKIP };
const CC = 'claude-code';
const CX = 'codex';
const OR = 'orca';
const AG = 'antigravity';
const CP = 'copilot';
const NAMES = [CC, CX, OR, AG, CP];

const AT_ONCE_LINE =
  'Start at once means that every job from any chat of that app starts at once, without a question. This can be changed back in the panel at any time.';
const COUNTS = /^apps on this computer: (\d+) connected, (\d+) updated, (\d+) already friends, (\d+) skipped, (\d+) failed, (\d+) left out$/;
const CLI_COUNTS = /^heyfleet connect: (\d+ connected, \d+ updated, \d+ already friends, \d+ skipped, \d+ failed, \d+ left out)$/;

// What h's own store says of peer's jobs.
function jobsOf(h, side, peer) {
  assert.equal(typeof friendsModule.friendJobs, 'function', 'core/friends.js must export friendJobs');
  return h.withStore(side, (store) => friendsModule.friendJobs(store, Buffer.from(h.me(peer).idBytes).toString('hex')));
}
const listed = async (h, side, peer) => (await h.tools(side).friends({ action: 'list' })).friends.find((f) => f.code === h.me(peer).code);

const counts = (text) => {
  const first = String(text).split('\n')[0];
  const m = COUNTS.exec(first);
  assert.ok(m, `the first line counts the pairs: ${text}`);
  return m.slice(1).map(Number);
};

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

async function connectedPair(t, ...harnesses) {
  const h = connectHome(t);
  await h.installAll(...harnesses);
  const out = await h.tools(harnesses[0]).friends({ action: 'connect' });
  assert.equal(out.status, 'ok', `set-up: connect: ${out.text}`);
  return h;
}

// ============================================================ connect

describe('friends connect does what heyfleet connect does', () => {
  test('The user asks for it: both are friends on both sides, as after heyfleet connect, and each is ask on both sides', T, async (t) => {
    const h = connectHome(t);
    await h.installAll(CC, CX);
    const outboxes = [h.outbox(CC), h.outbox(CX)];

    const out = await h.tools(CX).friends({ action: 'connect' });

    assert.equal(out.status, 'ok', out.text);
    assert.deepEqual(outcomes(out), { 'claude-code+codex': 'connected' });
    assert.deepEqual(out.left, []);
    const lines = out.text.split('\n');
    assert.equal(lines[0], 'apps on this computer: 1 connected, 0 updated, 0 already friends, 0 skipped, 0 failed, 0 left out');
    assert.deepEqual(lines.slice(1), [pairOf(out, CC, CX).text]);
    h.assertFriends(CC, CX);
    assert.deepEqual([h.outbox(CC), h.outbox(CX)], outboxes, 'no letter is queued');
    for (const [side, peer] of [[CC, CX], [CX, CC]]) {
      assert.deepEqual(jobsOf(h, side, peer), { jobs: 'ask', since: null }, `${side} holds ${peer} as ask`);
      assert.equal((await listed(h, side, peer)).jobs, 'ask');
    }
    await h.mailBothWays(CC, CX);
  });

  test('the same pairs and outcomes as connect() for five apps; then nothing is left to do', T, async (t) => {
    const h = connectHome(t);
    await h.installAll(...NAMES);
    const out = await h.tools(OR).friends({ action: 'connect' });
    assert.equal(out.status, 'ok', out.text);
    assert.equal(out.pairs.length, 10);
    for (const p of out.pairs) assert.equal(p.outcome, 'connected', p.harnesses.join('+'));
    assert.deepEqual(counts(out.text), [10, 0, 0, 0, 0, 0]);
    assert.equal(out.text.split('\n').length, 11, 'the counts and one line for each pair');
    for (const [i, a] of NAMES.entries()) for (const b of NAMES.slice(i + 1)) h.assertFriends(a, b);
    // As heyfleet connect: a second run finds every pair done, and writes no line for them.
    const again = await h.tools(CC).friends({ action: 'connect' });
    assert.deepEqual(counts(again.text), [0, 0, 10, 0, 0, 0]);
    assert.equal(again.text, 'apps on this computer: 0 connected, 0 updated, 10 already friends, 0 skipped, 0 failed, 0 left out');
    assert.deepEqual(outcomes(again), outcomes(connect({ home: h.home, now: h.now })));
  });

  test('any other parameter is ignored: address, start and code change nothing', T, async (t) => {
    const h = connectHome(t);
    await h.installAll(CC, CX);
    const out = await h.tools(CC).friends({ action: 'connect', address: h.me(CX).address, start: 'at-once', code: h.me(CX).code, chat: 'x' });
    assert.equal(out.status, 'ok', out.text);
    h.assertFriends(CC, CX);
    assert.equal(jobsOf(h, CC, CX).jobs, 'ask', 'start is not taken from connect');
    assert.equal(jobsOf(h, CX, CC).jobs, 'ask');
  });

  test('one app alone: ok, nothing to connect, the counts are all 0', T, async (t) => {
    const h = connectHome(t);
    await h.install(CX);
    const out = await h.tools(CX).friends({ action: 'connect' });
    assert.deepEqual(out, {
      status: 'ok',
      pairs: [],
      left: [],
      text: 'apps on this computer: 0 connected, 0 updated, 0 already friends, 0 skipped, 0 failed, 0 left out',
    });
  });

  test('A removed friend stays removed: the pair is skipped and named, as by heyfleet connect, and nothing is written', T, async (t) => {
    const h = await connectedPair(t, CC, CX);
    await h.removeFriendAt(CC, h.me(CX).code);
    const before = h.dumpAll(CC, CX);
    const out = await h.tools(CX).friends({ action: 'connect' });
    assert.equal(out.status, 'ok', 'a skip is not a failure');
    const p = pairOf(out, CC, CX);
    assert.equal(p.outcome, 'skipped');
    assert.equal(p.reason, 'removed');
    assert.deepEqual(counts(out.text), [0, 0, 0, 1, 0, 0]);
    assert.ok(out.text.split('\n').slice(1).includes(p.text), out.text);
    assert.ok(p.text.includes(CC) && p.text.includes(CX), p.text);
    assert.deepEqual(h.dumpAll(CC, CX), before);
    assert.equal(h.rowOf(CC, CX).state, 'removed');
  });

  test('A friend that starts at once already stays at once, also when connect updates its address; the other side stays ask', T, async (t) => {
    const h = await connectedPair(t, CC, CX, OR);
    const set = await h.tools(CX).friends({ action: 'jobs', address: h.me(OR).address, start: 'at-once' });
    assert.equal(set.status, 'ok', set.text);
    const before = jobsOf(h, CX, OR);
    assert.equal(before.jobs, 'at-once');

    h.tick();
    await h.install(OR, { machine: 'mac-studio' }); // orca moves: the pairs with it are updated
    const out = await h.tools(CC).friends({ action: 'connect' });
    assert.equal(out.status, 'ok', out.text);
    assert.equal(pairOf(out, CX, OR).outcome, 'updated');
    h.assertFriends(CX, OR);
    assert.deepEqual(jobsOf(h, CX, OR), before, 'Orca stays at-once on Codex, with its time');
    assert.equal((await listed(h, CX, OR)).jobs, 'at-once');
    assert.equal(jobsOf(h, OR, CX).jobs, 'ask', 'Codex stays ask on Orca');
    assert.equal(jobsOf(h, CC, OR).jobs, 'ask');
  });

  test('Removed and added again, by remove, add of the code and connect: the friend is ask again', T, async (t) => {
    const h = await connectedPair(t, CC, CX);
    assert.equal((await h.tools(CC).friends({ action: 'jobs', address: h.me(CX).address, start: 'at-once' })).status, 'ok');
    await h.removeFriendAt(CC, h.me(CX).code);
    assert.equal(jobsOf(h, CC, CX).jobs, 'ask', 'removed');
    h.cardArrives(CC, CX);
    const added = await h.tools(CC).friends({ action: 'add', code: h.me(CX).code });
    assert.equal(added.status, 'added', added.text);
    h.tick();
    const out = await h.tools(CC).friends({ action: 'connect' });
    assert.equal(pairOf(out, CC, CX).outcome, 'connected', out.text);
    h.assertFriends(CC, CX);
    assert.deepEqual(jobsOf(h, CC, CX), { jobs: 'ask', since: null });
    assert.equal((await listed(h, CC, CX)).jobs, 'ask');
  });

  test('a pair that fails: status failed, ok false, and the failure is in the text', T, async (t) => {
    const h = connectHome(t);
    await h.installAll(CC, CX, OR);
    const mend = h.breakFriendWrites(CX);
    const out = await h.tools(CC).friends({ action: 'connect' });
    mend();
    assert.equal(out.status, 'failed', out.text);
    assert.deepEqual(counts(out.text), [1, 0, 0, 0, 2, 0]);
    for (const pair of [[CC, CX], [CX, OR]]) {
      const p = pairOf(out, ...pair);
      assert.equal(p.outcome, 'failed');
      assert.ok(out.text.includes(p.text), `the failure is in the text: ${out.text}`);
      assert.ok(p.text.endsWith('a store could not be read or written; connect the apps again'), p.text);
    }
    h.assertFriends(CC, OR);
  });

  test("the tool's counts and lines are those of heyfleet connect on the same home: connected, updated, already friends, skipped, left out", T, async (t) => {
    const h = connectHome(t);
    await h.installAll(...NAMES);
    fs.rmSync(h.configFile(CP)); // left out
    h.befriend(CC, CX); // already friends
    h.befriendSide(CC, h.me(OR), { address: 'owner/mac-old/orca' }); // updated on one side
    h.befriendSide(OR, h.me(CC));
    h.befriend(CX, OR);
    await h.removeFriendAt(CX, h.me(OR).code); // skipped; the pairs with antigravity are new

    // The same home twice: heyfleet connect runs on the copy.
    const copy = path.join(path.dirname(h.home), 'home-copy');
    fs.cpSync(h.home, copy, { recursive: true });
    const byCli = await cli(h, ['connect'], { home: copy });
    assert.equal(byCli.code, 0, byCli.err);
    assert.equal(byCli.err, '');
    const out = await h.tools(AG).friends({ action: 'connect' });
    assert.equal(out.status, 'ok', out.text);

    const lines = out.text.split('\n');
    assert.deepEqual(counts(out.text), [3, 1, 1, 1, 0, 1]);
    assert.equal(lines[0].replace('apps on this computer: ', ''), CLI_COUNTS.exec(byCli.lines[0])?.[1], `the same counts:\n${out.text}\n${byCli.out}`);
    assert.deepEqual(lines.slice(1), byCli.lines.slice(1), 'the same lines, in the same order');
    assert.ok(lines.some((l) => l.includes(CP) && l.includes('left out')), out.text);
    fs.rmSync(copy, { recursive: true, force: true });
  });
});

// ============================================================ one direction, and new keys

describe('the setting holds in one direction, and stays with new keys', () => {
  test('One direction: A sets B at once; B still has A on ask, and each list says so', T, async (t) => {
    const h = await connectedPair(t, CC, CX);
    const out = await h.tools(CC).friends({ action: 'jobs', address: h.me(CX).address, start: 'at-once' });
    assert.deepEqual(out, {
      status: 'ok',
      address: h.me(CX).address,
      jobs: 'at-once',
      text: `Jobs from ${h.me(CX).address} now start at once.\n${AT_ONCE_LINE}`,
    });
    assert.equal(jobsOf(h, CC, CX).jobs, 'at-once');
    assert.equal(jobsOf(h, CX, CC).jobs, 'ask');
    assert.equal((await listed(h, CC, CX)).jobs, 'at-once');
    assert.equal((await listed(h, CX, CC)).jobs, 'ask');
    assert.ok((await h.tools(CC).friends({ action: 'list' })).text.includes(`${h.me(CX).address} — friend — ${h.me(CX).code}`));
    assert.ok(
      (await h.tools(CC).friends({ action: 'list' })).text.split('\n').some((l) => l.startsWith(`${h.me(CX).address} — friend — `) && l.includes(' — jobs: at-once')),
    );
    assert.ok(
      (await h.tools(CX).friends({ action: 'list' })).text.split('\n').some((l) => l.startsWith(`${h.me(CC).address} — friend — `) && l.includes(' — jobs: ask')),
    );
  });

  test("the setting stays when the friend's new keys are confirmed", T, async (t) => {
    const h = await connectedPair(t, CC, CX);
    assert.equal((await h.tools(CX).friends({ action: 'jobs', address: h.me(CC).address, start: 'at-once' })).status, 'ok');
    const before = jobsOf(h, CX, CC);
    const r = await h.rotated(CC);
    assert.equal(r.friendsPublished, 1);
    const results = await h.deliver(CX);
    assert.ok(results.some((x) => x.kind === 'rotate' && x.result === 'applied'), JSON.stringify(results));
    h.tick();
    const confirmed = await h.tools(CX).friends({ action: 'confirm', code: h.me(CC).code });
    assert.equal(confirmed.status, 'confirmed', confirmed.text);
    h.assertHolds(CX, CC, 'the new keys');
    assert.deepEqual(jobsOf(h, CX, CC), before);
    assert.equal((await listed(h, CX, CC)).jobs, 'at-once');
  });

  test('the setting stays when friends connect takes the new keys from the files of this computer', T, async (t) => {
    const h = await connectedPair(t, CC, CX);
    assert.equal((await h.tools(CX).friends({ action: 'jobs', address: h.me(CC).address, start: 'at-once' })).status, 'ok');
    const before = jobsOf(h, CX, CC);
    await h.rotated(CC);
    const out = await h.tools(CC).friends({ action: 'connect' });
    assert.equal(pairOf(out, CC, CX).outcome, 'updated', out.text);
    h.assertFriends(CC, CX);
    assert.deepEqual(jobsOf(h, CX, CC), before);
  });
});

// ============================================================ texts for the user

describe('no text tells the user to type heyfleet connect', () => {
  test('setup without a terminal: the one line says that the agent can connect them', T, async (t) => {
    const h = connectHome(t);
    await h.install(CC);
    const r = await cli(h, ['setup', '--harness', CX, '--fallback', 'main']);
    assert.equal(r.code, 0, r.err);
    assert.equal(
      r.lines.filter((l) => l === 'your agent apps on this computer are not all connected: your agent can connect them when you ask it to').length,
      1,
      r.out,
    );
    assert.ok(!(r.out + r.err).includes('heyfleet connect'), r.out + r.err);
  });

  test("setup's question answered no, or its input ends: not connected, the line names the agent, and setup exits 0", T, async (t) => {
    for (const answer of ['n', null]) {
      const h = connectHome(t);
      await h.install(CC);
      const r = await cli(h, ['setup', '--harness', CX, '--fallback', 'main'], { ask: async () => answer });
      assert.equal(r.code, 0, r.err);
      assert.ok(r.lines.includes('not connected: your agent can connect them when you ask it to'), r.out);
      assert.ok(!(r.out + r.err).includes('heyfleet connect'), r.out + r.err);
      assert.notEqual(h.rowOf(CC, CX)?.state, 'friend');
    }
  });

  test('setup, connecting failed as a whole: the line on stderr says that the agent can try again, and setup exits 0', T, async (t) => {
    const h = connectHome(t);
    await h.install(CC);
    // The terminal goes away while connect reports: the report fails as a whole.
    const out = sink();
    const stdout = {
      write(chunk) {
        if (String(chunk).startsWith('heyfleet connect:')) throw new Error('the terminal is gone');
        return out.write(chunk);
      },
    };
    const stderr = sink();
    const code = await main(['setup', '--harness', CX, '--fallback', 'main'], { ...h.deps(), stdin: noTerminal(), stdout, stderr, ask: async () => 'y' });
    assert.equal(code, 0, stderr.text);
    assert.deepEqual(stderr.lines.filter(Boolean), ['connecting the apps failed: your agent can try again when you ask it to']);
    assert.ok(!(out.text + stderr.text).includes('heyfleet connect'), out.text + stderr.text);
  });

  test("heyfleet connect keeps its own counts line and its exit code; its advice names no command for connecting", T, async (t) => {
    const h = connectHome(t);
    await h.installAll(CC, CX);
    fs.mkdirSync(h.dir(OR)); // left out: setup not finished
    const r = await cli(h, ['connect']);
    assert.equal(r.code, 0, r.err);
    assert.match(r.lines[0], CLI_COUNTS);
    const left = r.lines.find((l) => l.startsWith('orca: left out: '));
    assert.ok(left, r.out);
    assert.match(left, /\bsetup has not finished\b/i, left);
    assert.match(left, /\bask\s+(?:your|their)\s+agent\b.*\bfinish\b/i, left);
    assert.ok(left.includes('connect the apps again'), left);
    assert.doesNotMatch(left, FORBIDDEN_CLI, left);
    assert.ok(!r.lines.slice(1).some((l) => l.includes('heyfleet connect')), r.out);
  });

  test('a friend at the address of a peer: the skipped line says to remove that code, then connect the apps again', T, async (t) => {
    const h = await connectedPair(t, CC, CX);
    const old = h.me(CX);
    fs.rmSync(h.dir(CX), { recursive: true });
    await h.install(CX); // a new identity at the same address
    const out = await h.tools(CC).friends({ action: 'connect' });
    const p = pairOf(out, CC, CX);
    assert.equal(p.reason, 'address-taken');
    assert.ok(p.text.endsWith(`remove friend code ${old.code} in ${CC}, then connect the apps again`), p.text);
    assert.equal(jobsOf(h, CC, CX).jobs, 'ask', 'the new identity is no friend yet');
  });

  test('heyfleet rotate: after the line on confirming, one line says that the agent can connect the apps here again', T, async (t) => {
    const h = connectHome(t);
    await h.installAll(CC, CX);
    assert.equal(connect({ home: h.home, now: h.now }).ok, true, 'set-up: connected');
    h.tick();
    const r = await cli(h, ['rotate', '--harness', CX], { makePubSub: () => h.mail.client(CX) });
    assert.equal(r.code, 0, r.err);
    const at = r.lines.indexOf("confirm the new friend code on each friend's side");
    assert.ok(at >= 0, r.out);
    assert.equal(r.lines[at + 1], 'for the apps on this computer, your agent can connect them again when you ask it to; then no confirm is needed for them');
    assert.ok(!(r.out + r.err).includes('heyfleet connect'), r.out);
  });
});

// ============================================================ the source

test('no text in core tells the user to run or type heyfleet connect; the command and its counts line stay', () => {
  const dir = new URL('../../core/', import.meta.url);
  const found = [];
  for (const name of fs.readdirSync(dir).filter((n) => n.endsWith('.js'))) {
    const text = fs.readFileSync(new URL(name, dir), 'utf8');
    for (const [i, line] of text.split('\n').entries()) {
      if (/^\s*(?:\/\/|\*)/.test(line)) continue; // a comment
      if (/\b(?:run|then|type)\s+(?:`)?heyfleet connect\b/.test(line) || /=\s*['"`]heyfleet connect['"`]/.test(line)) found.push(`core/${name}:${i + 1}: ${line.trim()}`);
    }
  }
  assert.deepEqual(found, []);
  const cliText = fs.readFileSync(new URL('cli.js', dir), 'utf8');
  assert.match(cliText, /^ {2}heyfleet connect$/m, 'the usage still names the command');
});
