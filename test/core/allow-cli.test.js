// Tests of the command `heyfleet allow` (core/cli.js main): list, give with
// the warning, take back, and who may not give.
// Written from the requirement (spec identity-and-friends "Permission in
// advance is the user's"), not from the code. The homes are temporary, gcloud
// and Pub/Sub are fakes, and a terminal is a pair of streams.

// Not UTC, so a date in UTC shows as a wrong one (2026-12-25: allow lists days in local time).
process.env.TZ = 'Pacific/Kiritimati';

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { once } from 'node:events';
import { PassThrough } from 'node:stream';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { main } from '../../core/cli.js';
import { allow, allowedSince, listAllowed } from '../../core/allow.js';
import { friendCode, friendCodeRaw } from '../../core/friend-code.js';
import { cardKeys } from '../../core/directory.js';
import { idText, removeFriend } from '../../core/friends.js';
import { SKIP, sink } from './helpers/setup-fakes.js';
import { connectHome } from './helpers/connect-home.js';
import { identity, HOUR } from './helpers/messages.js';
import { removeAsOlderVersion } from './helpers/older-remove.js';

const T = { timeout: 60_000, skip: SKIP };
const CC = 'claude-code';
const CX = 'codex';
const OR = 'orca';
const CLI = fileURLToPath(new URL('../../core/cli.js', import.meta.url));
const SENDER = 'sam/macbook/codex';
const WARNING_STARTS = 'From now on, texts from';
const PROMPT = 'Type yes to allow it. Anything else means no:';
const MARKS = ['CLAUDECODE', 'AI_AGENT', 'CODEX_CI', 'CODEX_THREAD_ID', 'ORCA_AGENT_SESSION_ID', 'COPILOT_AGENT_SESSION_ID'];
// What an error of SQLite, or of the store, looks like in a text.
const STORE_ERROR = /not a database|sqlite|constraint|malformed|disk trouble/i;

// A friend on another computer.
function peer(n, address = SENDER) {
  const who = identity(n);
  const keys = cardKeys(who);
  const parts = { id: who.id, ...keys };
  return { idBytes: who.id, id: idText(who.id), code: friendCode(parts), codeRaw: friendCodeRaw(parts), keys, address };
}

// A home with Claude Code set up and `sam/macbook/codex` as its friend.
async function homeWithFriend(t, ...more) {
  const h = connectHome(t);
  await h.installAll(CC, ...more);
  const sam = peer(0x10);
  h.befriendSide(CC, sam);
  return { h, sam };
}

const lines = (text) => text.split('\n').filter((l) => l.trim());
const takeBackLine = (to, from = SENDER) => `heyfleet allow ${from} --to ${to} --remove`;

// The command with no terminal, as in a script.
async function cli(h, argv, extra = {}) {
  const stdin = new PassThrough();
  stdin.end();
  const stdout = sink();
  const stderr = sink();
  const code = await main(argv, { ...h.deps(), stdin, stdout, stderr, ...extra });
  return { code, out: stdout.text, err: stderr.text };
}

// The command in a terminal. onQuestion(stdin) runs once, when the question is
// on the screen; without it the input ends there, so a question that should
// not come cannot hang the test.
async function inTerminal(h, argv, { onQuestion = (stdin) => stdin.end(), before = () => {}, isTTY = {}, ...extra } = {}) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  stdin.isTTY = isTTY.stdin ?? true;
  stdout.isTTY = isTTY.stdout ?? true;
  stdin.on('error', () => {}); // a real terminal's error must not end this test process
  let raw = '';
  let asked = false;
  // What a person sees: without the codes that move the cursor.
  const seen = () => raw.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replaceAll('\r', '');
  stdout.on('data', (chunk) => {
    raw += chunk;
    if (asked || !seen().includes(PROMPT)) return;
    asked = true;
    onQuestion(stdin);
  });
  await before(stdin);
  const stderr = sink();
  let timer;
  const code = await Promise.race([
    main(argv, { ...h.deps(), stdin, stdout, stderr, ...extra }),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new assert.AssertionError({ message: `${argv.join(' ')} still hangs: ${seen()}` })), 15_000);
    }),
  ]).finally(() => clearTimeout(timer));
  await new Promise((resolve) => setImmediate(resolve)); // the last lines reach the screen
  return { code, out: seen(), err: stderr.text, asked };
}
const typing = (text) => ({ onQuestion: (stdin) => stdin.write(`${text}\n`) });

const permissions = (h, app = CC) => h.withStore(app, listAllowed).map(({ from, name }) => ({ from, name }));
const allowRecords = (h, app = CC) => h.dump(app).audit.filter((r) => r.kind === 'allow');

function assertRefused(r, what) {
  assert.equal(r.code, 1, `${what}: ${r.out}${r.err}`);
  assert.ok(lines(r.err).some((l) => l.startsWith('problem: ')), `${what}: a problem line: ${r.err}`);
  assert.ok(!r.out.includes(WARNING_STARTS), `${what}: no warning: ${r.out}`);
  assert.ok(!r.asked, `${what}: no question`);
}

// ============================================================ giving

describe('heyfleet allow gives', () => {
  test('the typed yes allows; the list shows the sender, the receiver, the day in local time and a command that takes it back', T, async (t) => {
    const { h, sam } = await homeWithFriend(t, CX);
    h.befriendSide(CX, sam);
    // 12:00 UTC is already the next day in Pacific/Kiritimati (UTC+14).
    h.tick(((36 - new Date(h.now()).getUTCHours()) % 24) * HOUR);
    const utcDay = new Date(h.now()).toISOString().slice(0, 10);
    const nowDate = new Date(h.now());
    const localDay = `${nowDate.getFullYear()}-${String(nowDate.getMonth() + 1).padStart(2, '0')}-${String(nowDate.getDate()).padStart(2, '0')}`;
    assert.notEqual(localDay, utcDay, 'set-up: local day and UTC day differ');
    const untouched = h.dump(CX);
    const queued = h.outbox(CC);

    const none = await cli(h, ['allow']);
    assert.equal(none.code, 0, none.err);
    const noneLines = lines(none.out);
    assert.equal(noneLines.length, 2, `one line says nothing is allowed and the second shows how to give one: ${none.out}`);
    assert.match(noneLines[0], /no permission is given/i, none.out);
    assert.ok(noneLines[1].includes('heyfleet allow') && noneLines[1].includes('--to'), `second line shows form to give one: ${none.out}`);
    assert.ok(!none.out.includes(SENDER));

    const r = await inTerminal(h, ['allow', SENDER, '--to', 'claude-code/web'], typing('  yes  '));
    assert.equal(r.code, 0, r.err);
    assert.equal(r.err, '');
    assert.ok(r.asked, r.out);
    const since = (name) => h.withStore(CC, (store) => allowedSince(store, { from: sam.id, name }));
    assert.equal(since('web'), h.now());
    assert.equal(since('kb'), null, 'another name is not allowed');
    assert.deepEqual(
      allowRecords(h).map(({ time, from_id: from, outcome, result }) => ({ time, from, outcome, result })),
      [{ time: h.now(), from: sam.id, outcome: 'allowed', result: 'web' }],
    );
    assert.deepEqual(h.dump(CX), untouched, 'only the store of the receiving app knows it');
    assert.deepEqual(h.outbox(CC), queued, 'nothing is sent');

    const list = await cli(h, ['allow']);
    assert.equal(list.code, 0, list.err);
    const [entry, command, ...rest] = lines(list.out);
    for (const part of [SENDER, 'the chats named web in Claude Code on this computer', localDay]) {
      assert.ok(entry.includes(part), `"${part}" is missing in: ${entry}`);
    }
    assert.ok(!entry.includes(utcDay), `UTC day "${utcDay}" must not appear in: ${entry}`);
    assert.ok(command?.includes(takeBackLine('claude-code/web')), list.out);
    assert.deepEqual(rest, []);

    const printed = command.match(/heyfleet (allow .* --remove)/)[1].split(' ');
    assert.equal((await cli(h, printed)).code, 0);
    assert.deepEqual(permissions(h), [], 'the printed command takes it back');
  });

  // The words are a promise to the user, so they are fixed here one by one.
  const text = (receiver, to, ...about) => [
    `From now on, texts from any chat in sam/macbook/codex will start work in ${receiver} without a question to you.`,
    '',
    '- This also holds when sam/macbook/codex was misled by something it read, such as a web page or a mail.',
    '- Heyfleet does not check what a text asks for.',
    '- What the app itself asks you for stays as it is. What it does not ask about, it does.',
    ...about,
    '- To see all permissions: heyfleet allow',
    `- To take this one back: heyfleet allow sam/macbook/codex --to ${to} --remove`,
    '',
    'Type yes to allow it. Anything else means no:',
  ].join('\n');
  for (const [to, app, warning] of [
    ['claude-code', CC, text('every chat in Claude Code on this computer', 'claude-code')],
    [
      'claude-code/web', CC,
      text('the chats named web in Claude Code on this computer', 'claude-code/web', '- The name web goes to the chat there that asked for it last.'),
    ],
    // In Orca a name is a bot and does not move.
    ['orca/web', OR, text('the chats named web in Orca on this computer', 'orca/web')],
  ]) {
    test(`the whole warning stands above the question for ${to}`, T, async (t) => {
      const h = connectHome(t);
      await h.install(app);
      h.befriendSide(app, peer(0x10));
      const r = await inTerminal(h, ['allow', SENDER, '--to', to], typing('no'));
      assert.ok(r.out.includes(warning), `expected:\n${warning}\n\ngot:\n${r.out}`);
      assert.equal(r.out.split(WARNING_STARTS).length, 2, 'the warning comes once');
    });
  }

  test('Enter and every word but yes mean no: exit 0, one line says so, and nothing changes', T, async (t) => {
    const { h } = await homeWithFriend(t);
    const before = h.dump(CC);
    for (const answer of ['', 'YES', 'Yes', 'y', 'yes please', 'no']) {
      const r = await inTerminal(h, ['allow', SENDER, '--to', CC], typing(answer));
      assert.ok(r.asked, `"${answer}": ${r.out}${r.err}`);
      assert.equal(r.code, 0, `"${answer}": ${r.err}`);
      assert.match(r.out.split(PROMPT).at(-1) + r.err, /nothing\b.*\ballowed/i, `"${answer}"`);
      assert.deepEqual(h.dump(CC), before, `"${answer}"`);
    }
  });

  test('an input that ends or breaks is no yes: no hang, one line says that nothing was allowed, and nothing changes', T, async (t) => {
    const { h } = await homeWithFriend(t);
    const before = h.dump(CC);
    for (const [what, how] of [
      ['ends at the question', { onQuestion: (stdin) => stdin.end() }],
      ['is destroyed at the question', { onQuestion: (stdin) => stdin.destroy() }],
      ['breaks at the question', { onQuestion: (stdin) => stdin.destroy(new Error('the terminal is gone')) }],
      ['had ended before', {
        onQuestion: () => {},
        before: async (stdin) => {
          stdin.end();
          stdin.resume();
          await once(stdin, 'end');
        },
      }],
      ['was destroyed before', {
        onQuestion: () => {},
        before: async (stdin) => {
          stdin.destroy();
          await once(stdin, 'close');
        },
      }],
    ]) {
      const r = await inTerminal(h, ['allow', SENDER, '--to', CC], how);
      assert.match(`${r.out}${r.err}`, /nothing\b.*\ballowed/i, what);
      assert.deepEqual(h.dump(CC), before, what);
    }
  });

  test('what is allowed already is not asked again: exit 0, one line, and the first date stays', T, async (t) => {
    const { h, sam } = await homeWithFriend(t);
    const { since } = h.withStore(CC, (store) => allow(store, { from: sam.id, name: 'web' }));
    const before = h.dump(CC);
    h.tick(HOUR);
    const r = await inTerminal(h, ['allow', SENDER, '--to', 'claude-code/web'], typing('yes'));
    assert.equal(r.code, 0, r.err);
    assert.equal(r.asked, false);
    assert.equal(lines(r.out).length, 1, r.out);
    assert.match(r.out, /allowed/i);
    assert.deepEqual(h.dump(CC), before);
    assert.equal(h.withStore(CC, (store) => allowedSince(store, { from: sam.id, name: 'web' })), since);
  });

  test('a friend that is removed while the question stands is not allowed, nor is another one that took its address meanwhile', T, async (t) => {
    for (const next of [null, peer(0x14)]) {
      const { h, sam } = await homeWithFriend(t);
      const r = await inTerminal(h, ['allow', SENDER, '--to', CC], {
        onQuestion: (stdin) => {
          h.withStore(CC, (store) => removeFriend(store, { peerId: sam.idBytes, now: h.tick() }));
          if (next) h.befriendSide(CC, next);
          stdin.write('yes\n');
        },
      });
      assert.ok(r.asked, `${r.out}${r.err}`);
      assert.equal(r.code, 1, r.out);
      assert.ok(lines(r.err).some((l) => l.startsWith('problem: ')), r.err);
      assert.deepEqual(permissions(h), []);
      assert.deepEqual(allowRecords(h), []);
    }
  });

  test('a permission that cannot be recorded is not given, and the error of the store is not printed', T, async (t) => {
    const { h } = await homeWithFriend(t);
    h.withStore(CC, (store) =>
      store.db.exec(`CREATE TRIGGER broken BEFORE INSERT ON audit BEGIN SELECT RAISE(ABORT, 'disk trouble'); END`),
    );
    const r = await inTerminal(h, ['allow', SENDER, '--to', CC], typing('yes'));
    assert.ok(r.asked, `${r.out}${r.err}`);
    assert.equal(r.code, 1, r.out);
    assert.ok(lines(r.err).some((l) => l.startsWith('problem: ')), r.err);
    assert.doesNotMatch(r.out + r.err, STORE_ERROR);
    assert.deepEqual(permissions(h), []);
  });
});

// ============================================================ refusals

describe('heyfleet allow refuses to give', () => {
  test('one name of the sender: it says that a sender is a whole app, and why', T, async (t) => {
    const { h } = await homeWithFriend(t);
    const before = h.dump(CC);
    for (const sender of [`${SENDER}/kb`, `${SENDER}/kb/home`]) {
      const r = await inTerminal(h, ['allow', sender, '--to', CC], typing('yes'));
      assertRefused(r, sender);
      assert.match(r.err, /whole app/i);
      assert.match(r.err, /\bcheck|any chat|every chat|any name/i, 'the reason: the sending app does not check the name');
    }
    assert.deepEqual(h.dump(CC), before);
  });

  test('a receiver that is no app, no name or not set up here', T, async (t) => {
    const { h } = await homeWithFriend(t);
    const before = h.dump(CC);
    for (const to of [
      'claude', 'Claude Code', 'constructor', // no app
      'claude-code/', 'claude-code/Web', 'claude-code/web/home', `claude-code/${'x'.repeat(33)}`, // no name
      OR, 'orca/web', // not set up here
    ]) {
      assertRefused(await inTerminal(h, ['allow', SENDER, '--to', to], typing('yes')), `--to "${to}"`);
    }
    assert.deepEqual(h.dump(CC), before);
    assert.equal(fs.existsSync(h.dir(OR)), false, 'an app that is not set up gets no folder');
  });

  test('no friend at the address, a friend that was removed, or two friends that hold it', T, async (t) => {
    const { h, sam } = await homeWithFriend(t);
    const refusedAt = async (address, what) => {
      const before = h.dump(CC);
      const r = await inTerminal(h, ['allow', address, '--to', CC], typing('yes'));
      assertRefused(r, what);
      assert.deepEqual(h.dump(CC), before, what);
    };
    await refusedAt('sam/studio/codex', 'no friend');
    h.befriendSide(CC, peer(0x14));
    await refusedAt(SENDER, 'two friends');
    for (const code of [sam.code, peer(0x14).code]) await h.removeFriendAt(CC, code);
    await refusedAt(SENDER, 'both removed');
  });

  test('without a terminal on both sides it says to open one of your own, and nothing about friends', T, async (t) => {
    const { h } = await homeWithFriend(t);
    const before = h.dump(CC);
    const stranger = 'sam/studio/codex';
    for (const isTTY of [{ stdin: false }, { stdout: false }, { stdin: false, stdout: false }]) {
      const what = JSON.stringify(isTTY);
      // The yes waits in the input already, as from a pipe.
      const run = (address) =>
        inTerminal(h, ['allow', address, '--to', CC], { isTTY, onQuestion: () => {}, before: (stdin) => stdin.end('yes\n') });
      const r = await run(SENDER);
      assertRefused(r, what);
      assert.match(r.err, /\bown\b/, what);
      assert.match(r.err, /\bterminal\b/, what);
      const other = await run(stranger);
      assertRefused(other, what);
      assert.equal(other.err.replaceAll(stranger, SENDER), r.err, 'the answer does not tell who is a friend');
    }
    assert.deepEqual(h.dump(CC), before);
  });

  for (const mark of MARKS) {
    test(`in an agent's session, known by ${mark} alone, also in a terminal`, T, async (t) => {
      const { h } = await homeWithFriend(t);
      const before = h.dump(CC);
      for (const value of ['1', '']) {
        const env = { ...h.deps().env, [mark]: value };
        const r = await inTerminal(h, ['allow', SENDER, '--to', CC], { ...typing('yes'), env });
        assertRefused(r, `${mark}="${value}"`);
        assert.match(r.err, /\bown\b/);
        assert.match(r.err, /\bterminal\b/);
      }
      assert.deepEqual(h.dump(CC), before);
    });
  }

  test('the marks are looked for in the environment of the process when none is passed in', T, async (t) => {
    const { h } = await homeWithFriend(t);
    const had = process.env.CLAUDECODE;
    t.after(() => {
      if (had === undefined) delete process.env.CLAUDECODE;
      else process.env.CLAUDECODE = had;
    });
    process.env.CLAUDECODE = '1';
    assertRefused(await inTerminal(h, ['allow', SENDER, '--to', CC], { ...typing('yes'), env: undefined }), 'process.env');
    assert.deepEqual(permissions(h), []);
  });
});

// ============================================================ taking back and listing

describe('heyfleet allow takes back and lists', () => {
  test('--remove takes back exactly that entry, without a question and also for an agent, and names what still covers the sender', T, async (t) => {
    const { h, sam } = await homeWithFriend(t);
    const give = (name) => h.withStore(CC, (store) => allow(store, { from: sam.id, name }));
    const left = () => permissions(h).map((p) => p.name);
    const remove = (to) => cli(h, ['allow', SENDER, '--to', to, '--remove'], { env: { ...h.deps().env, CLAUDECODE: '1' } });
    const APP = takeBackLine('claude-code');
    const WEB = takeBackLine('claude-code/web');
    give('');
    give('web');

    const narrow = await remove('claude-code/web');
    assert.equal(narrow.code, 0, narrow.err);
    assert.deepEqual(left(), ['']);
    assert.ok(narrow.out.includes(APP), `the wider one still covers it: ${narrow.out}`);

    const missing = await remove('claude-code/web');
    assert.equal(missing.code, 1);
    assert.ok(lines(missing.err).some((l) => l.startsWith('problem: ')), missing.err);
    assert.ok((missing.out + missing.err).includes(APP), `the wider one is named: ${missing.out}${missing.err}`);
    assert.deepEqual(left(), ['']);

    give('web');
    const wide = await remove('claude-code');
    assert.equal(wide.code, 0, wide.err);
    assert.deepEqual(left(), ['web']);
    assert.ok(wide.out.includes(WEB), `the one for a name is left: ${wide.out}`);

    const last = await remove('claude-code/web');
    assert.equal(last.code, 0, last.err);
    assert.deepEqual(left(), []);
    assert.ok(!last.out.includes(APP) && !last.out.includes(WEB), `nothing covers it any more: ${last.out}`);
    assert.equal(h.friendRow(CC, sam.id).state, 'friend', 'the friendship stays');
    assert.equal((await remove('claude-code/web')).code, 1, 'it is gone');
  });

  test('the listed command takes a permission back also when a second friend holds the address by now', T, async (t) => {
    const { h, sam } = await homeWithFriend(t);
    h.withStore(CC, (store) => allow(store, { from: sam.id }));
    h.befriendSide(CC, peer(0x14));
    const list = await cli(h, ['allow']);
    assert.ok(list.out.includes(takeBackLine(CC)), list.out);
    const r = await cli(h, ['allow', SENDER, '--to', CC, '--remove']);
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(permissions(h), []);
  });

  test('each printed command that takes back works as it stands, also for an address that begins with a hyphen', T, async (t) => {
    const address = '-sam/macbook/codex';
    const places = {
      'the warning': async (h) => (await inTerminal(h, ['allow', '--to', CC, '--', address], typing('yes'))).out,
      'the list': async (h, give) => {
        give('web');
        return (await cli(h, ['allow'])).out;
      },
      'the answer to --remove': async (h, give) => {
        give('');
        give('web');
        return (await cli(h, ['allow', '--to', 'claude-code/web', '--remove', '--', address])).out;
      },
    };
    const found = {};
    for (const [place, print] of Object.entries(places)) {
      const h = connectHome(t);
      await h.install(CC);
      const friend = peer(0x10, address);
      h.befriendSide(CC, friend);
      const out = await print(h, (name) => h.withStore(CC, (store) => allow(store, { from: friend.id, name })));
      assert.equal(permissions(h).length, 1, `${place}: one permission is there to take back: ${out}`);
      // All that stands behind the program's name goes in, up to the end of the line.
      const [command, ...more] = out.split('\n').map((l) => l.match(/heyfleet allow .*--remove.*$/)?.[0]).filter(Boolean);
      assert.ok(command && more.length === 0, `${place} prints one such command: ${out}`);
      const { code, err } = await cli(h, command.trim().split(/\s+/).slice(1));
      found[place] = { command, code, says: lines(err)[0] ?? '', left: permissions(h).length };
    }
    const works = (to) => ({ command: `heyfleet allow --to ${to} --remove -- ${address}`, code: 0, says: '', left: 0 });
    assert.deepEqual(found, {
      'the warning': works('claude-code'),
      'the list': works('claude-code/web'),
      'the answer to --remove': works('claude-code'),
    });
  });

  test('the list has every app of this home, and not what ended when an older version removed the friend', T, async (t) => {
    const { h, sam } = await homeWithFriend(t, CX, OR);
    const mac = peer(0x18, 'sam/studio/claude-code');
    for (const app of [CX, OR]) h.befriendSide(app, mac);
    h.withStore(CC, (store) => allow(store, { from: sam.id }));
    h.withStore(CX, (store) => allow(store, { from: mac.id, name: 'web' }));
    h.withStore(OR, (store) => allow(store, { from: mac.id, name: 'kb' }));
    const all = lines((await cli(h, ['allow'])).out);
    assert.equal(all.length, 6, all.join('\n'));
    for (const [from, receiver, to] of [
      [SENDER, 'every chat in Claude Code on this computer', 'claude-code'],
      [mac.address, 'the chats named web in Codex on this computer', 'codex/web'],
      [mac.address, 'the chats named kb in Orca on this computer', 'orca/kb'],
    ]) {
      const at = all.findIndex((l) => l.includes(from) && l.includes(receiver));
      assert.ok(at >= 0, `${from} to ${receiver}:\n${all.join('\n')}`);
      assert.ok(all[at + 1]?.includes(takeBackLine(to, from)), all.join('\n'));
    }

    h.withStore(CC, (store) => removeAsOlderVersion(store, sam.id, h.tick()));
    h.befriendSide(CC, sam);
    const after = await cli(h, ['allow']);
    assert.equal(after.code, 0, after.err);
    assert.equal(lines(after.out).length, 4, after.out);
    assert.ok(!after.out.includes(SENDER), after.out);
  });

  test('a store that cannot be read: exit 1 and a problem line that names the app, without the error itself; the others are listed', T, async (t) => {
    const { h, sam } = await homeWithFriend(t, CX);
    h.withStore(CC, (store) => allow(store, { from: sam.id }));
    for (const end of ['', '-wal', '-shm']) fs.rmSync(`${h.file(CX)}${end}`, { force: true });
    fs.writeFileSync(h.file(CX), 'not a database '.repeat(100));

    const list = await cli(h, ['allow']);
    assert.equal(list.code, 1);
    assert.ok(lines(list.err).some((l) => l.startsWith('problem: ') && /codex/i.test(l)), list.err);
    assert.ok(list.out.includes(takeBackLine(CC)), list.out);
    assert.doesNotMatch(list.out + list.err, STORE_ERROR);

    const give = await inTerminal(h, ['allow', SENDER, '--to', CX], typing('yes'));
    assertRefused(give, 'giving');
    assert.doesNotMatch(give.out + give.err, STORE_ERROR);
  });
});

// ============================================================ wrong calls

test('wrong calls: exit 2 with the usage, nothing is asked and nothing changes; no option skips the question', T, async (t) => {
  const { h } = await homeWithFriend(t);
  // The same words without the mistake are a right call.
  assert.equal((await cli(h, ['allow'])).code, 0);
  assert.equal((await inTerminal(h, ['allow', SENDER, '--to', CC], typing('no'))).asked, true);

  const before = h.dump(CC);
  for (const argv of [
    ['allow', '--to', CC],
    ['allow', SENDER],
    ['allow', '--remove'],
    ['allow', SENDER, '--remove'],
    ['allow', '--to', CC, '--remove'],
    ['allow', SENDER, '--to'],
    ['allow', SENDER, '--to', CC, '--to', 'claude-code/web'],
    ['allow', SENDER, '--to', CC, '--remove', '--remove'],
    ['allow', SENDER, 'sam/studio/codex', '--to', CC],
    ...['--yes', '-y', '--force'].map((skip) => ['allow', SENDER, '--to', CC, skip]),
    ['allow', '--harness', CC],
    ['allow', SENDER, '--to', CC, '--harness', CC],
    ['connect', '--to', CC],
    ['connect', '--remove'],
    ['doctor', '--remove'],
    ['rotate', '--harness', CC, '--to', CC],
    ['setup', '--harness', CC, '--remove'],
  ]) {
    const r = await inTerminal(h, argv, typing('yes'));
    const what = argv.join(' ');
    assert.equal(r.code, 2, `${what}: ${r.out}${r.err}`);
    assert.match(r.err, /^usage:/, what);
    assert.ok(r.err.includes('heyfleet allow'), 'the usage names the command');
    assert.equal(r.out, '', what);
    assert.deepEqual(h.dump(CC), before, what);
  }
});

test('the real program in its own process, with pipes: it lists, takes back, and refuses to give', T, async (t) => {
  const { h, sam } = await homeWithFriend(t);
  h.withStore(CC, (store) => allow(store, { from: sam.id }));
  const run = (...argv) =>
    spawnSync(process.execPath, [CLI, ...argv], {
      encoding: 'utf8',
      timeout: 30_000,
      input: 'yes\n',
      env: { HOME: h.home, USERPROFILE: h.home, PATH: h.w.empty },
    });
  const list = run('allow');
  assert.equal(list.status, 0, list.stderr);
  assert.ok(list.stdout.includes(takeBackLine(CC)), list.stdout);
  assert.equal(run('allow', SENDER, '--to', CC, '--remove').status, 0);
  const give = run('allow', SENDER, '--to', CC);
  assert.equal(give.status, 1, give.stdout);
  assert.match(give.stderr, /^problem: /m);
  assert.match(give.stderr, /\bterminal\b/);
  assert.deepEqual(permissions(h), []);
});
