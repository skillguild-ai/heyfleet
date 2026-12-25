// `heyfleet connect` offers permission in advance (2026-12-25), `heyfleet` usage
// names `heyfleet allow`, and `friends({ action: 'add' })` names `heyfleet allow`.
// Spec: identity-and-friends "Connect offers the permission".

process.env.TZ = 'UTC';

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { PassThrough } from 'node:stream';
import { main } from '../../core/cli.js';
import { allow, allowedSince, decidedKey, listAllowed, takeBack } from '../../core/allow.js';
import { removeFriend } from '../../core/friends.js';
import { createTools } from '../../core/tools.js';
import { SKIP, sink } from './helpers/setup-fakes.js';
import { connectHome } from './helpers/connect-home.js';
import { A, B, C, NOW, MINUTE, HOUR, ACCOUNT_A, ADDRESS, setup } from './helpers/messages.js';
import { befriendOn, codeOf, keptHelloOn, peer, putCard } from './helpers/peers.js';

const E = peer(0x20, 'owner/mac-e/copilot', 'e-msg@example.com');

const T = { timeout: 60_000, skip: SKIP };
const CC = 'claude-code';
const CX = 'codex';
const OR = 'orca';
const AG = 'antigravity';
const CP = 'copilot';
const ALL = [CC, CX, OR, AG, CP];
const PROMPT = 'Type yes to allow it. Anything else means no:';
const CONNECT_Q = 'Connect your agent apps on this computer, so they can message each other? [Y/n] ';
const MARKS = ['CLAUDECODE', 'AI_AGENT', 'CODEX_CI', 'CODEX_THREAD_ID', 'ORCA_AGENT_SESSION_ID', 'COPILOT_AGENT_SESSION_ID'];

async function cli(h, argv, extra = {}) {
  const stdin = new PassThrough();
  stdin.end();
  const stdout = sink();
  const stderr = sink();
  const code = await main(argv, { ...h.deps(), stdin, stdout, stderr, ...extra });
  return { code, out: stdout.text, err: stderr.text };
}

async function inTerminal(h, argv, { onPrompt = (stdin) => stdin.end(), onConnect, isTTY = {}, ...extra } = {}) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  stdin.isTTY = isTTY.stdin ?? true;
  stdout.isTTY = isTTY.stdout ?? true;
  stdin.on('error', () => {});
  let raw = '';
  let askedAllow = false;
  let askedConnect = false;
  const seen = () => raw.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replaceAll('\r', '');
  stdout.on('data', (chunk) => {
    raw += chunk;
    const text = seen();
    if (!askedConnect && onConnect && text.includes(CONNECT_Q)) {
      askedConnect = true;
      onConnect(stdin);
    }
    if (!askedAllow && text.includes(PROMPT)) {
      askedAllow = true;
      onPrompt(stdin);
    }
  });
  const stderr = sink();
  let timer;
  const code = await Promise.race([
    main(argv, { ...h.deps(), stdin, stdout, stderr, ...extra }),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new assert.AssertionError({ message: `${argv.join(' ')} hung: ${seen()}` })), 15_000);
    }),
  ]).finally(() => clearTimeout(timer));
  await new Promise((resolve) => setImmediate(resolve));
  return { code, out: seen(), err: stderr.text, askedAllow, askedConnect };
}

const typing = (word) => ({ onPrompt: (stdin) => stdin.write(`${word}\n`) });
const perms = (h, app) => h.withStore(app, listAllowed);
const decided = (h, app, peerApp) => h.withStore(app, (s) => s.getState(decidedKey(h.me(peerApp).id)));

// ============================================================ connect in terminal

describe('heyfleet connect offers permission in advance', () => {
  test('Yes for five apps: names all five apps, shows warning, allows both directions for every pair and every name, and second run asks nothing', T, async (t) => {
    const h = connectHome(t);
    await h.installAll(...ALL);
    const r = await inTerminal(h, ['connect'], typing('yes'));
    assert.equal(r.code, 0, r.err);
    assert.equal(r.askedAllow, true, r.out);
    for (const label of ['Claude Code', 'Codex', 'Orca', 'Antigravity', 'GitHub Copilot']) {
      assert.ok(r.out.includes(label), `names ${label}: ${r.out}`);
    }
    for (const part of [/misled/i, /does not check/i, /stays as it is/i, /heyfleet allow/]) {
      assert.match(r.out, part, r.out);
    }
    for (const a of ALL) {
      for (const b of ALL) {
        if (a === b) continue;
        assert.notEqual(h.withStore(a, (s) => allowedSince(s, { from: h.me(b).id, name: 'any-name' })), null, `${b} -> ${a}`);
        assert.notEqual(h.withStore(a, (s) => allowedSince(s, { from: h.me(b).id, name: '' })), null, `${b} -> ${a} (all names)`);
      }
    }
    // Second run: no undecided pairs left -> asks nothing, prints no heyfleet allow line.
    const again = await inTerminal(h, ['connect'], typing('yes'));
    assert.equal(again.code, 0, again.err);
    assert.equal(again.askedAllow, false, again.out);
    assert.ok(!again.out.includes('heyfleet allow'), again.out);
  });

  test('No (Enter, n, no, YES, y): allows nothing, leaves friends connected, marks decided on both sides, names heyfleet allow, and second run asks nothing', T, async (t) => {
    for (const answer of ['', 'n', 'no', 'YES', 'y', 'yes please']) {
      const h = connectHome(t);
      await h.installAll(CC, CX);
      const r = await inTerminal(h, ['connect'], typing(answer));
      assert.equal(r.code, 0, `${answer}: ${r.err}`);
      assert.equal(r.askedAllow, true, answer);
      h.assertFriends(CC, CX);
      assert.deepEqual([perms(h, CC), perms(h, CX)], [[], []], answer);
      assert.ok(decided(h, CC, CX) !== null && decided(h, CX, CC) !== null, `${answer}: marked decided on both sides`);
      assert.ok(r.out.split(PROMPT).at(-1).includes('heyfleet allow'), `${answer}: names heyfleet allow: ${r.out}`);

      const second = await inTerminal(h, ['connect'], typing('yes'));
      assert.equal(second.askedAllow, false, `${answer}: second run asks nothing`);
      assert.ok(!second.out.includes('heyfleet allow'), `${answer}: second run prints no allow line`);
      assert.deepEqual([perms(h, CC), perms(h, CX)], [[], []], `${answer}: still not allowed`);
    }
  });

  test('EOF or destroyed stdin does NOT count as an answer: allows nothing, names heyfleet allow, does NOT mark decided, and next terminal run asks again', T, async (t) => {
    for (const [label, onPrompt] of [['EOF', (s) => s.end()], ['destroyed', (s) => s.destroy()]]) {
      const h = connectHome(t);
      await h.installAll(CC, CX);
      const r = await inTerminal(h, ['connect'], { onPrompt });
      assert.equal(r.code, 0, `${label}: ${r.err}`);
      assert.equal(r.askedAllow, true, label);
      h.assertFriends(CC, CX);
      assert.deepEqual([perms(h, CC), perms(h, CX)], [[], []], label);
      assert.deepEqual([decided(h, CC, CX), decided(h, CX, CC)], [null, null], `${label}: not marked decided`);
      assert.ok(r.out.split(PROMPT).at(-1).includes('heyfleet allow'), `${label}: names heyfleet allow`);

      // Next run asks again and yes works.
      const next = await inTerminal(h, ['connect'], typing('yes'));
      assert.equal(next.askedAllow, true, `${label}: asks again`);
      assert.equal(perms(h, CC).length, 1, label);
      assert.equal(perms(h, CX).length, 1, label);
    }
  });

  test('Pairs from before the update (already-friends, no permission, never decided) ARE asked', T, async (t) => {
    const h = connectHome(t);
    await h.installAll(CC, CX);
    h.befriend(CC, CX);
    const r = await inTerminal(h, ['connect'], typing('yes'));
    assert.equal(r.code, 0, r.err);
    assert.equal(r.askedAllow, true, r.out);
    assert.equal(perms(h, CC).length, 1);
    assert.equal(perms(h, CX).length, 1);
  });

  test('Taken back, then connect with a third app: taken-back pair is NOT covered, prompt names covered pairs only, and yes does not restore taken-back pair', T, async (t) => {
    const h = connectHome(t);
    await h.installAll(CC, CX);
    h.befriend(CC, CX);
    h.withStore(CC, (s) => {
      allow(s, { from: h.me(CX).id });
      takeBack(s, { from: h.me(CX).id });
    });

    // Only CC-CX exists and is decided -> asks nothing.
    const quiet = await inTerminal(h, ['connect'], typing('yes'));
    assert.equal(quiet.askedAllow, false, quiet.out);
    assert.ok(!quiet.out.includes('heyfleet allow'), quiet.out);

    // Add OR -> only CC-OR and CX-OR are undecided; CC-CX is NOT covered -> prompt names the pairs.
    await h.install(OR);
    const r = await inTerminal(h, ['connect'], typing('yes'));
    assert.equal(r.code, 0, r.err);
    assert.equal(r.askedAllow, true, r.out);
    const beforePrompt = r.out.slice(0, r.out.indexOf(PROMPT));
    assert.match(beforePrompt, /Claude Code and Orca|Orca and Claude Code/, beforePrompt);
    assert.match(beforePrompt, /Codex and Orca|Orca and Codex/, beforePrompt);
    assert.doesNotMatch(beforePrompt, /Claude Code and Codex|Codex and Claude Code/, `taken-back pair not named: ${beforePrompt}`);

    assert.equal(h.withStore(CC, (s) => allowedSince(s, { from: h.me(CX).id, name: 'kb' })), null, 'CC<-CX stays taken back');
    assert.equal(h.withStore(CX, (s) => allowedSince(s, { from: h.me(CC).id, name: 'kb' })), null, 'CX<-CC stays not allowed');
    assert.notEqual(h.withStore(CC, (s) => allowedSince(s, { from: h.me(OR).id, name: 'kb' })), null, 'CC<-OR allowed');
    assert.notEqual(h.withStore(OR, (s) => allowedSince(s, { from: h.me(CC).id, name: 'kb' })), null, 'OR<-CC allowed');
    assert.notEqual(h.withStore(CX, (s) => allowedSince(s, { from: h.me(OR).id, name: 'kb' })), null, 'CX<-OR allowed');
    assert.notEqual(h.withStore(OR, (s) => allowedSince(s, { from: h.me(CX).id, name: 'kb' })), null, 'OR<-CX allowed');
  });

  test('Allowed for one name only: pair is NOT covered, stays narrow, and is not widened by connect', T, async (t) => {
    const h = connectHome(t);
    await h.installAll(CC, CX);
    h.befriend(CC, CX);
    h.withStore(CC, (s) => allow(s, { from: h.me(CX).id, name: 'web' }));
    const r = await inTerminal(h, ['connect'], typing('yes'));
    assert.equal(r.askedAllow, false, r.out);
    assert.deepEqual(perms(h, CC).map((p) => p.name), ['web']);
    assert.deepEqual(perms(h, CX), []);
  });

  test('no undecided friend pairs (one app, or only removed/skipped pair): asks nothing and prints no allow line', T, async (t) => {
    const h = connectHome(t);
    await h.install(CC);
    const one = await inTerminal(h, ['connect'], typing('yes'));
    assert.equal(one.askedAllow, false);
    assert.ok(!one.out.includes('heyfleet allow'), one.out);

    await h.install(CX);
    h.befriend(CC, CX);
    await h.removeFriendAt(CC, h.me(CX).code);
    const skipped = await inTerminal(h, ['connect'], typing('yes'));
    assert.equal(skipped.askedAllow, false);
    assert.ok(!skipped.out.includes('heyfleet allow'), skipped.out);
  });

  test('without a terminal or in an agent session: asks nothing, allows nothing, does not mark decided, and prints one line naming heyfleet allow', T, async (t) => {
    // No terminal
    {
      const h = connectHome(t);
      await h.installAll(CC, CX);
      const r = await cli(h, ['connect']);
      assert.equal(r.code, 0, r.err);
      assert.ok(!r.out.includes(PROMPT), r.out);
      const allowLines = r.out.split('\n').filter((l) => l.includes('heyfleet allow'));
      assert.equal(allowLines.length, 1, `exactly one allow line:\n${r.out}`);
      assert.deepEqual([perms(h, CC), perms(h, CX)], [[], []]);
      assert.deepEqual([decided(h, CC, CX), decided(h, CX, CC)], [null, null]);
    }
    // Agent session marks, even with TTY
    for (const mark of MARKS) {
      const h = connectHome(t);
      await h.installAll(CC, CX);
      const r = await inTerminal(h, ['connect'], { ...typing('yes'), env: { ...h.deps().env, [mark]: '1' } });
      assert.equal(r.code, 0, `${mark}: ${r.err}`);
      assert.equal(r.askedAllow, false, `${mark}: must not ask`);
      assert.equal(r.out.split('\n').filter((l) => l.includes('heyfleet allow')).length, 1, `${mark}: ${r.out}`);
      assert.deepEqual([perms(h, CC), perms(h, CX)], [[], []], mark);
      assert.deepEqual([decided(h, CC, CX), decided(h, CX, CC)], [null, null], mark);
    }
  });

  test('heyfleet setup in a terminal offers permission after connect; in an agent session it does not ask and prints heyfleet allow', T, async (t) => {
    // Terminal: yes to connect, yes to allow -> both directions allowed.
    {
      const h = connectHome(t);
      await h.install(CC);
      const r = await inTerminal(h, ['setup', '--harness', CX, '--fallback', 'main'], {
        onConnect: (s) => s.write('y\n'),
        onPrompt: (s) => s.write('yes\n'),
      });
      assert.equal(r.code, 0, r.err);
      assert.equal(r.askedConnect, true);
      assert.equal(r.askedAllow, true);
      h.assertFriends(CC, CX);
      assert.equal(perms(h, CC).length, 1);
      assert.equal(perms(h, CX).length, 1);
    }
    // Terminal: n to connect -> does not ask permission.
    {
      const h = connectHome(t);
      await h.install(CC);
      const r = await inTerminal(h, ['setup', '--harness', CX, '--fallback', 'main'], {
        onConnect: (s) => s.write('n\n'),
        onPrompt: (s) => s.write('yes\n'),
      });
      assert.equal(r.code, 0, r.err);
      assert.equal(r.askedConnect, true);
      assert.equal(r.askedAllow, false);
    }
    // Agent session with TTY: connects via ask, does NOT ask permission, prints heyfleet allow.
    {
      const h = connectHome(t);
      await h.install(CC);
      const r = await inTerminal(h, ['setup', '--harness', CX, '--fallback', 'main'], {
        env: { ...h.deps().env, CLAUDECODE: '1' },
        onConnect: (s) => s.write('y\n'),
        onPrompt: (s) => s.write('yes\n'),
      });
      assert.equal(r.code, 0, r.err);
      assert.equal(r.askedAllow, false, r.out);
      assert.ok(r.out.includes('heyfleet allow'), r.out);
      assert.deepEqual([perms(h, CC), perms(h, CX)], [[], []]);
    }
  });

  test('partial failure on yes (one broken store out of 3 apps): healthy stores still save all peers, exit 1 with problem on stderr, stdout claims only stored directions and gives heyfleet allow commands for unstored directions', T, async (t) => {
    const h = connectHome(t);
    await h.installAll(CC, CX, OR);
    const corrupt = (app) => {
      for (const end of ['', '-wal', '-shm']) fs.rmSync(`${h.file(app)}${end}`, { force: true });
      fs.writeFileSync(h.file(app), 'not a database '.repeat(100));
    };
    const r = await inTerminal(h, ['connect'], {
      onPrompt: (stdin) => {
        corrupt(CX);
        stdin.write('yes\n');
      },
    });
    assert.equal(r.askedAllow, true);
    assert.equal(r.code, 1, `exit 1 when one store fails:\nstdout:\n${r.out}\nstderr:\n${r.err}`);
    assert.match(r.err, /^problem: /m, `stderr reports problem: ${r.err}`);

    // Healthy stores (CC and OR) still saved permissions for all their peers (both each other and CX).
    for (const [recv, from] of [[CC, OR], [CC, CX], [OR, CC], [OR, CX]]) {
      assert.notEqual(
        h.withStore(recv, (s) => allowedSince(s, { from: h.me(from).id, name: 'kb' })),
        null,
        `${from} -> ${recv} must be stored`,
      );
    }

    const afterPrompt = r.out.slice(r.out.indexOf(PROMPT) + PROMPT.length);
    // Must NOT falsely claim all three apps may start work for each other.
    assert.doesNotMatch(afterPrompt, /Claude Code,\s*Codex,\s*Orca[^.\n]*for each other/i, afterPrompt);
    // Must name each unstored direction with its exact heyfleet allow command.
    assert.ok(afterPrompt.includes(`heyfleet allow ${h.me(CC).address} --to codex`), `missing CC -> codex command:\n${afterPrompt}`);
    assert.ok(afterPrompt.includes(`heyfleet allow ${h.me(OR).address} --to codex`), `missing OR -> codex command:\n${afterPrompt}`);
  });

  test('friend removed while the question stands: stdout claims only stored directions (or nothing allowed) and names unstored directions with heyfleet allow', T, async (t) => {
    // Case A: removed on BOTH sides -> nothing stored, must NOT print "allowed:"
    {
      const h = connectHome(t);
      await h.installAll(CC, CX);
      const r = await inTerminal(h, ['connect'], {
        onPrompt: (stdin) => {
          h.withStore(CC, (s) => removeFriend(s, { peerId: h.me(CX).idBytes, now: h.tick() }));
          h.withStore(CX, (s) => removeFriend(s, { peerId: h.me(CC).idBytes, now: h.tick() }));
          stdin.write('yes\n');
        },
      });
      assert.equal(r.askedAllow, true);
      assert.deepEqual([perms(h, CC), perms(h, CX)], [[], []]);
      const afterPrompt = r.out.slice(r.out.indexOf(PROMPT) + PROMPT.length);
      assert.doesNotMatch(afterPrompt, /\ballowed:/i, `nothing stored must not print allowed:\n${afterPrompt}`);
      assert.match(afterPrompt, /nothing[^.\n]*allowed/i, afterPrompt);
      assert.ok(afterPrompt.includes(`heyfleet allow ${h.me(CC).address} --to codex`), afterPrompt);
      assert.ok(afterPrompt.includes(`heyfleet allow ${h.me(CX).address} --to claude-code`), afterPrompt);
    }

    // Case B: removed on ONE side only (codex removes claude-code) -> only CC stored CX, must NOT say "for each other"
    {
      const h = connectHome(t);
      await h.installAll(CC, CX);
      const r = await inTerminal(h, ['connect'], {
        onPrompt: (stdin) => {
          h.withStore(CX, (s) => removeFriend(s, { peerId: h.me(CC).idBytes, now: h.tick() }));
          stdin.write('yes\n');
        },
      });
      assert.equal(r.askedAllow, true);
      assert.equal(perms(h, CC).length, 1);
      assert.deepEqual(perms(h, CX), []);
      const afterPrompt = r.out.slice(r.out.indexOf(PROMPT) + PROMPT.length);
      assert.doesNotMatch(afterPrompt, /for each other/i, `half-stored must not say for each other:\n${afterPrompt}`);
      assert.ok(afterPrompt.includes(`heyfleet allow ${h.me(CC).address} --to codex`), afterPrompt);
      assert.ok(!afterPrompt.includes(`heyfleet allow ${h.me(CX).address} --to claude-code`), `stored direction not listed as unstored:\n${afterPrompt}`);
    }
  });

  test('partial failure on no (one broken store out of 3 apps): healthy stores still mark peers decided, stderr reports problem, exit 1', T, async (t) => {
    const h = connectHome(t);
    await h.installAll(CC, CX, OR);
    const r = await inTerminal(h, ['connect'], {
      onPrompt: (stdin) => {
        for (const end of ['', '-wal', '-shm']) fs.rmSync(`${h.file(CX)}${end}`, { force: true });
        fs.writeFileSync(h.file(CX), 'not a database '.repeat(100));
        stdin.write('n\n');
      },
    });
    assert.equal(r.askedAllow, true);
    assert.equal(r.code, 1, `exit 1 on broken store:\nstdout:\n${r.out}\nstderr:\n${r.err}`);
    assert.match(r.err, /^problem: /m, r.err);
    assert.ok(decided(h, CC, OR) !== null && decided(h, CC, CX) !== null, 'CC marked peers decided');
    assert.ok(decided(h, OR, CC) !== null && decided(h, OR, CX) !== null, 'OR marked peers decided');
    assert.deepEqual([perms(h, CC), perms(h, OR)], [[], []]);
  });
});

// ============================================================ usage & friends add

test('heyfleet usage names heyfleet allow', T, async (t) => {
  const h = connectHome(t);
  const r = await cli(h, []);
  assert.equal(r.code, 2);
  assert.ok(r.err.includes('heyfleet allow'), r.err);
});

test('friends add names heyfleet allow for added, friend, queued, and waiting-for-card, and allows nothing itself', T, async (t) => {
  const makeTools = (store, opts = {}) =>
    createTools({ store, identity: A, address: ADDRESS.get(A), account: ACCOUNT_A, submitTimeoutMs: 150, pollMs: 10, clock: () => NOW, ...opts });

  // waiting-for-card (no card) and waiting-for-card (expired card)
  for (const expired of [false, true]) {
    const { store } = setup(t, { prefix: 'friends-allow-' });
    if (expired) putCard(store, E, { now: NOW - 2 * HOUR, lifetimeMs: HOUR });
    const out = await makeTools(store).friends({ action: 'add', code: codeOf(E) });
    assert.equal(out.status, 'waiting-for-card');
    assert.ok(out.text.includes('heyfleet allow'), `expired=${expired}: ${out.text}`);
    assert.deepEqual(listAllowed(store), []);
  }

  // queued (no mailroom)
  {
    const { store } = setup(t, { prefix: 'friends-allow-' });
    putCard(store, C);
    const out = await makeTools(store).friends({ action: 'add', code: codeOf(C) });
    assert.equal(out.status, 'queued');
    assert.ok(out.text.includes('heyfleet allow'), out.text);
    assert.deepEqual(listAllowed(store), []);
  }

  // added and friend (through mailroom drain)
  for (const hasHello of [false, true]) {
    const { store } = setup(t, { prefix: 'friends-allow-' });
    putCard(store, C);
    if (hasHello) keptHelloOn(store, A, C, { now: NOW - MINUTE });
    const tools = makeTools(store, {
      submitTimeoutMs: 2000,
      kick(reqId) {
        const result = hasHello
          ? { status: 'friend', address: ADDRESS.get(C), account: 'c-msg@example.com' }
          : { status: 'added', address: ADDRESS.get(C), account: 'c-msg@example.com' };
        store.db.prepare(`UPDATE outbox SET status = 'done', result = ? WHERE request_id = ?`).run(JSON.stringify(result), reqId);
      },
    });
    const out = await tools.friends({ action: 'add', code: codeOf(C) });
    assert.equal(out.status, hasHello ? 'friend' : 'added');
    assert.ok(out.text.includes('heyfleet allow'), out.text);
    assert.deepEqual(listAllowed(store), []);
  }

  // contrast: already-friends does not add the allow line, or if refused it does not
  {
    const { store } = setup(t, { prefix: 'friends-allow-' });
    befriendOn(store, A, B);
    const bad = await makeTools(store).friends({ action: 'add', code: 'short' });
    assert.equal(bad.status, 'refused');
    assert.ok(!bad.text.includes('heyfleet allow'), bad.text);
  }
});
