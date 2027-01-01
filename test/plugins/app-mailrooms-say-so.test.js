// Tests of what the three mailrooms that run without a tool server write to
// their logs when something fails: Orca's (plugins/orca/bin/mailroom.js),
// Copilot's in the Orca plugin (plugins/orca/bin/copilot.js) and Antigravity's
// (plugins/antigravity/sidecars/mailroom/main.js).
//
// Written by another author than the code, from the requirement (spec
// message-delivery "A mailroom that fails says so once") and the interface: one
// line for each new problem, not for each try, with the program's own
// beginning, words that hold nothing private, and heyfleet doctor for that app.
//
// The failures are real: an HTTP server that refuses, damaged files, a trigger
// in store.db. Google is else the in-memory fake, and `send`, `ready`,
// `checkChat` and `sendMessage` are stand-ins, so no app is reached.
// What each does when a message of a pull fails is in
// message-failure-one-line.test.js.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { idText, isFriend } from '../../core/friends.js';
import { startOrcaMailroom } from '../../plugins/orca/bin/mailroom.js';
import { startCopilotMailroom } from '../../plugins/orca/bin/copilot.js';
import { startAntigravityMailroom } from '../../plugins/antigravity/sidecars/mailroom/main.js';
import { A, C, ACCOUNT_B, DAY, HOUR, addOnly, certs as goodCerts, makeMessage, makeToken, mid, storeCardOf } from '../core/helpers/messages.js';
import { APP_NAME, FORBIDDEN_CLI } from '../core/helpers/not-set-up.js';
import { repoRoot, scratch, sleep, waitFor } from '../core/helpers/procs.js';
import { FAST, KQ_ID, HOME_S, TOKENS, botHome, fakeOrca, fakeOrcaBin, makeBotFolder, ownChat, psOf, terminals } from './orca/helpers.js';
import { ACCOUNT, BROKEN_WRITE, INBOX, NOTICE, QUOTE, TOKEN, appHome, assertNothingPrivate, brokenCerts, countBrokenCommits } from './app-home.js';

const T = { timeout: 60_000 };
const LONG = 20_000; // only an upper limit, for a busy machine
const SOON = 5000; // the same, for a line that a missing feature never writes
const TRIES = 6;
const DIRECTORY = `dir-${idText(A.id)}`;
// Fast loops; a living holder keeps its lease, however slow the machine is.
const STEADY = { ...FAST, takeoverMs: 600_000, renewMs: 1000 };
const POSIX = process.platform === 'win32' ? 'the fake orca is a shell script' : false;

// ---------------------------------------------------------------- the programs

// core: the plugin whose copy of core the program uses. start gives the
// program's own handle; wakes, when given, are the answers of its last step.
const PROGRAMS = {
  Orca: {
    from: 'heyfleet mailroom', harness: 'orca', core: 'orca', chat: 'orca-home:kq',
    start: (options) =>
      startOrcaMailroom({
        orcaBin: '/nonexistent/orca', orca: fakeOrca().orca, openTerminal: async () => { throw new Error('no terminal'); }, closeTerminal: async () => {}, ...options,
      }),
    // Orca wakes a chat with a mail, which the fake orca takes: then the notice is read.
    waking(t, s, w) {
      const kq = makeBotFolder(w.home, 'kq', KQ_ID);
      const { orca } = fakeOrca({ ps: psOf([botHome(kq.path, 'kq', [ownChat(HOME_S)])]) });
      const { bin } = fakeOrcaBin(path.join(s.dir, 'fake-orca'), { stdout: `${JSON.stringify({ ok: true, result: { messageId: 'mail-1' } })}\n` });
      const { opened, openTerminal, closeTerminal } = terminals(t);
      return { options: { orca, orcaBin: bin, openTerminal, closeTerminal }, woken: () => opened.length };
    },
  },
  'Copilot in the Orca plugin': {
    from: 'heyfleet Copilot mailroom', harness: 'copilot', core: 'orca', chat: 'chat-1',
    start: (options) => startCopilotMailroom({ send: async () => true, ready: async () => true, ...options }),
    waking() {
      let woken = 0;
      return { options: { send: async () => { woken += 1; return true; } }, woken: () => woken };
    },
  },
  Antigravity: {
    from: 'heyfleet antigravity mailroom', harness: 'antigravity', core: 'antigravity', chat: 'chat-1',
    start: (options) =>
      startAntigravityMailroom({ env: {}, checkChat: async () => ({ status: 'open', runState: 'IDLE' }), sendMessage: async () => true, ...options }),
    waking() {
      let woken = 0;
      return { options: { sendMessage: async () => { woken += 1; return true; } }, woken: () => woken };
    },
  },
};
const APP = { Orca: 'Orca', Antigravity: 'Antigravity' };

function assertProblemLine(line, program, text, what = 'the mailroom has a problem') {
  assert.equal(typeof line, 'string');
  assert.ok(line.startsWith(`${program.from}: ${what}: ${text}.`), line);
  const app = APP_NAME[program.harness] ?? program.harness;
  assert.ok(line.includes(app), `names ${app}: ${line}`);
  assert.match(line, /\bask\s+(?:your|their)\s+agent\b.*\bcheck\s+Heyfleet'?s?\s+status\b/i, line);
  assert.doesNotMatch(line, FORBIDDEN_CLI, `no CLI command: ${line}`);
}

function assertProblemLines(lines, program, expected) {
  assert.equal(lines.length, expected.length, `expected ${expected.length} line(s), got:\n${lines.join('\n')}`);
  const remaining = [...lines];
  for (const [text, what = 'the mailroom has a problem'] of expected) {
    const idx = remaining.findIndex((l) => l.startsWith(`${program.from}: ${what}: ${text}.`));
    assert.ok(idx >= 0, `expected line for "${what}: ${text}" in:\n${lines.join('\n')}`);
    const [matched] = remaining.splice(idx, 1);
    assertProblemLine(matched, program, text, what);
  }
}

function world(t, program) {
  const s = scratch(t, 'say-so-');
  const w = appHome(s, program.harness);
  return { s, ...w, file: (name) => path.join(w.dir, name) };
}

// Runs the program over the home, gives body what it logs, and stops it.
async function run(program, w, options, body) {
  const lines = [];
  const pubsub = options.pubsub ?? w.google.client('mailroom');
  const running = await program.start({ home: w.home, tokens: TOKENS, certs: goodCerts, wakeEveryMs: 20, mailroom: STEADY, log: (line) => lines.push(line), ...options, pubsub });
  try {
    await body({ running, mailroom: running.mailroom, lines, pubsub });
  } finally {
    await running.stop();
  }
  for (const line of lines) {
    assert.equal(typeof line, 'string');
    assert.ok(!line.includes('\n'), `one line each: ${JSON.stringify(line)}`);
    assertNothingPrivate(line, w.home);
  }
}

const active = (mailroom) => waitFor(() => mailroom.state === 'active', { timeoutMs: LONG, what: 'the mailroom to run' });
const pullsAgain = async (one) => {
  await active(one.mailroom);
  const before = one.pubsub.pulls;
  await waitFor(() => one.pubsub.pulls > before + 2, { timeoutMs: LONG, what: 'the mailroom to pull again' });
};

// How often this process read a file so far: each try of a mailroom reads the
// damaged file again.
function countReads(t, file) {
  const read = fs.readFileSync;
  let count = 0;
  t.mock.method(fs, 'readFileSync', function readFileSync(...args) {
    if (args[0] === file) count += 1;
    return read.apply(this, args);
  });
  return () => count;
}

async function several(reads, what) {
  const before = reads();
  await waitFor(() => reads() >= before + 2 * TRIES, { timeoutMs: LONG, what });
}

// ---------------------------------------------------------------- the mailroom

// Google's own server: it refuses each pull, with an answer that quotes what
// no line may show.
async function refusingGoogle(t, core) {
  const { createPubSub } = await import(pathToFileURL(path.join(repoRoot, 'plugins', core, 'core', 'pubsub.js')).href);
  const pulls = new Map();
  const web = http.createServer((request, response) => {
    request.resume();
    request.on('end', () => {
      const pulled = /\/subscriptions\/([^/:]+):pull$/.exec(request.url);
      if (pulled) pulls.set(pulled[1], (pulls.get(pulled[1]) ?? 0) + 1);
      response.writeHead(pulled ? 403 : 200, { 'content-type': 'application/json' });
      response.end(JSON.stringify(pulled ? { error: { message: `${QUOTE} ${request.headers.authorization}` } } : { messageIds: ['1'] }));
    });
  });
  await new Promise((resolve) => web.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => {
    web.close(resolve);
    web.closeAllConnections();
  }));
  const tokens = { accessToken: async () => TOKEN };
  return {
    pubsub: createPubSub({ project: 'heyfleet-test', account: ACCOUNT, tokens, endpoint: `http://127.0.0.1:${web.address().port}` }),
    tries: (name) => pulls.get(name) ?? 0,
  };
}

// The pauses after a failed pull are the real ones (1, 2 ... s), so these run side by side.
describe('Google refuses the pulls', { concurrency: true }, () => {
  for (const [name, program] of Object.entries(PROGRAMS)) {
    test(`${name}: one line for each subscription over several tries`, T, async (t) => {
      const w = world(t, program);
      const google = await refusingGoogle(t, program.core);
      await run(program, w, { pubsub: google.pubsub }, async ({ lines }) => {
        await waitFor(() => [INBOX, DIRECTORY].every((sub) => google.tries(sub) >= 3), { timeoutMs: LONG, what: 'three refused pulls of each subscription' });
        assertProblemLines(lines, program, [DIRECTORY, INBOX].map((sub) => [`pull ${sub}: HTTP 403 PERMISSION_DENIED`]));
      });
    });

    test(`${name}: pulls that fail with an error that quotes a notice: one line with its kind`, T, async (t) => {
      const w = world(t, program);
      let tries = 0;
      const pubsub = w.google.client('mailroom', {
        pull(sub) {
          if (sub !== INBOX) return null;
          tries += 1;
          return new RangeError(`bad answer: ${QUOTE}`);
        },
      });
      await run(program, w, { pubsub }, async ({ lines }) => {
        await waitFor(() => tries >= 3, { timeoutMs: LONG, what: 'a third failed pull' });
        assertProblemLines(lines, program, [['RangeError']]);
      });
    });
  }
});

for (const [name, program] of Object.entries(PROGRAMS)) {
  describe(`${name}: the mailroom fails`, () => {
    test('identity.json is damaged while it runs: one line without the folder; it runs again after the repair', T, async (t) => {
      const w = world(t, program);
      const whole = fs.readFileSync(w.file('identity.json'));
      const reads = countReads(t, w.file('identity.json'));
      await run(program, w, {}, async (one) => {
        await active(one.mailroom);
        fs.writeFileSync(w.file('identity.json'), `{ "xwingSeed": "${QUOTE}`);
        await several(reads, 'several looks at identity.json');
        assertProblemLines(one.lines, program, [['identity.json is damaged or cannot be read']]);
        fs.writeFileSync(w.file('identity.json'), whole);
        await pullsAgain(one);
        assert.equal(one.lines.length, 1, one.lines.join('\n'));
      });
    });

    test("a waiting hello whose check needs Google's public keys, in each turn: one line; the friendship is made after the repair", T, async (t) => {
      const w = world(t, program);
      const now = Date.now();
      addOnly(w.store, C, { now: now - DAY });
      const down = await brokenCerts(program.core, w.home);
      const hello = makeMessage({
        kind: 'hello', from: C, id: mid(0x55), created: now - 1000, expires: now + HOUR,
        token: (signed) => makeToken({ signed, email: ACCOUNT_B, iatMs: now - 1000, expMs: now + HOUR }),
      });
      await w.google.client('sender').publish('messages', [{ data: hello.pulled.data, attributes: hello.pulled.attributes }]);
      await run(program, w, { certs: down.certs }, async ({ lines }) => {
        const waiting = () => w.store.db.prepare('SELECT kind FROM pending WHERE message_id = ?').get(hello.idHex)?.kind;
        await waitFor(() => waiting() === 'waiting-hello', { timeoutMs: LONG, what: 'the hello to wait for its card' });
        storeCardOf(w.store, C, { now: now - DAY });
        await waitFor(() => down.tries() >= TRIES, { timeoutMs: LONG, what: 'several failed checks' });
        assertProblemLines(lines, program, [["could not fetch Google's certs: no connection"]]);
        down.repair();
        await waitFor(() => isFriend(w.store, C.id), { timeoutMs: LONG, what: 'the friendship after the repair' });
        assert.equal(lines.length, 1, lines.join('\n'));
      });
    });

    test('config.json is damaged for several tries: one line; it stays up and runs again after the repair', T, async (t) => {
      const w = world(t, program);
      const whole = fs.readFileSync(w.file('config.json'));
      const reads = countReads(t, w.file('config.json'));
      await run(program, w, {}, async (one) => {
        await active(one.mailroom);
        fs.writeFileSync(w.file('config.json'), `{ "account": "${ACCOUNT}", ${NOTICE}`);
        await waitFor(() => one.mailroom.state === 'standby', { timeoutMs: LONG, what: 'the mailroom to stand still' });
        await several(reads, 'several looks at config.json');
        assertProblemLines(one.lines, program, [['config.json could not be read or is not valid JSON']]);
        fs.writeFileSync(w.file('config.json'), whole);
        await pullsAgain(one);
        assert.equal(one.lines.length, 1, one.lines.join('\n'));
      });
    });
  });

  // ---------------------------------------------------------------- the waker

  describe(`${name}: waking chats`, { skip: name === 'Orca' && POSIX }, () => {
    test('each round fails: one line over many rounds; the chat is woken after the repair', T, async (t) => {
      const w = world(t, program);
      await w.chatWithNotice(program.chat, 1);
      w.breakWrites('attempts');
      const { options, woken } = program.waking(t, w.s, w);
      await run(program, w, options, async ({ mailroom, lines }) => {
        const failed = countBrokenCommits(mailroom.lease);
        await waitFor(() => failed() >= 10, { timeoutMs: LONG, what: 'ten failed rounds' });
        assert.equal(woken(), 0, 'set-up: no wake went out');
        assertProblemLines(lines, program, [[BROKEN_WRITE, 'waking chats failed']]);
        w.repairWrites('attempts');
        await waitFor(() => woken() === 1, { timeoutMs: LONG, what: 'the wake after the repair' });
        assert.equal(lines.length, 1, lines.join('\n'));
      });
    });

    test('the mailroom fails for the same reason: a line of its own', T, async (t) => {
      const w = world(t, program);
      await w.chatWithNotice(program.chat, 1);
      w.breakWrites('attempts');
      w.breakWrites('messages');
      await w.publish(2);
      const { options } = program.waking(t, w.s, w);
      await run(program, w, options, async ({ lines }) => {
        await waitFor(() => lines.some((line) => line.includes('the mailroom')) && lines.some((line) => line.includes('waking')), { timeoutMs: SOON, what: 'both lines' });
        assertProblemLines(lines, program, [[BROKEN_WRITE], [BROKEN_WRITE, 'waking chats failed']]);
      });
    });
  });
}

for (const [name, app] of Object.entries(APP)) {
  const program = PROGRAMS[name];
  describe(`${name}: changed settings, and a caller's own onError`, () => {
    test('setup changed the address: one line over several tries, with what changed and what to do', T, async (t) => {
      const w = world(t, program);
      const reads = countReads(t, w.file('config.json'));
      await run(program, w, {}, async ({ mailroom, lines }) => {
        await active(mailroom);
        const config = JSON.parse(fs.readFileSync(w.file('config.json'), 'utf8'));
        fs.writeFileSync(w.file('config.json'), JSON.stringify({ ...config, machine: 'mac-new' }));
        await waitFor(() => mailroom.state === 'standby', { timeoutMs: LONG, what: 'the mailroom to stop' });
        await several(reads, 'several looks at config.json');
        assertProblemLines(lines, program, [[`config.json changed address (machine); quit ${app} and open it again to restart it`]]);
        assert.ok(!lines[0].includes('mac-new'), 'no value');
      });
    });

    test('with mailroom.onError, each failed round of waking gives it the raw error, and nothing is logged', T, async (t) => {
      const w = world(t, program);
      await w.chatWithNotice(program.chat, 1);
      w.breakWrites('attempts');
      const errors = [];
      const { options } = program.waking(t, w.s, w);
      await run(program, w, { ...options, mailroom: { ...STEADY, onError: (error) => errors.push(error) } }, async ({ lines }) => {
        await waitFor(() => errors.length >= TRIES, { timeoutMs: SOON, what: `${TRIES} errors` });
        for (const error of errors) {
          assert.equal(error.code, 'ERR_SQLITE_ERROR');
          assert.equal(error.message, QUOTE, 'the error itself, with its own text');
        }
        assert.deepEqual(lines, []);
      });
    });

    test('with mailroom.onError, it gets each raw error of config.json, and nothing is logged', T, async (t) => {
      const w = world(t, program);
      const errors = [];
      await run(program, w, { mailroom: { ...STEADY, onError: (error) => errors.push(error) } }, async ({ mailroom, lines }) => {
        await active(mailroom);
        fs.writeFileSync(w.file('config.json'), '{');
        await waitFor(() => errors.length >= TRIES, { timeoutMs: LONG, what: `${TRIES} errors` });
        for (const error of errors) assert.equal(error.code, 'HEYFLEET_CONFIG_UNREADABLE');
        assert.deepEqual(lines, []);
      });
    });
  });
}

// ---------------------------------------------------------------- one wake that fails

// These lines are about one chat or notice; they are no problem of a round.
describe('a single wake that fails keeps its own line', () => {
  const ID = '01'.repeat(16); // of the notice
  for (const [what, name, options, line] of [
    ['no terminal', 'Orca', {}, `heyfleet: notice ${ID} for kq not delivered as Orca mail (failed); it stays unread for the bot's inbox action`],
    ['refused', 'Copilot in the Orca plugin', { send: async () => false }, 'heyfleet: wake for kq not sent to chat chat-1; its notices stay unread for the next session start or inbox'],
    ['no clear answer', 'Copilot in the Orca plugin', { send: async () => 'unknown' }, 'heyfleet: wake for kq in chat chat-1 may not have been sent; its notices stay unread for inbox'],
    ['refused', 'Antigravity', { sendMessage: async () => false }, 'heyfleet: wake for kq not delivered to chat chat-1; the hint shows at its next turn'],
    ['no clear answer', 'Antigravity', { sendMessage: async () => 'unknown' }, 'heyfleet: wake for kq in chat chat-1 may not have been delivered; its notices stay unread for inbox'],
    ['a closed chat', 'Antigravity', { checkChat: async () => ({ status: 'gone' }) }, 'heyfleet: chat chat-1 is gone or closed; no wake for kq'],
    ['a chat that cannot be checked', 'Antigravity', { checkChat: async () => ({ status: 'error', reason: 'http 500' }) }, 'heyfleet: could not check chat chat-1 (http 500); no wake for kq; the hint shows at its next turn'],
  ]) {
    test(`${name}, ${what}`, T, async (t) => {
      const program = PROGRAMS[name];
      const w = world(t, program);
      await w.chatWithNotice(program.chat, 1);
      let more = {};
      if (name === 'Orca') {
        const kq = makeBotFolder(w.home, 'kq', KQ_ID);
        more = { orca: fakeOrca({ ps: psOf([botHome(kq.path, 'kq', [ownChat(HOME_S)])]) }).orca };
      }
      await run(program, w, { ...more, ...options }, async ({ lines }) => {
        await waitFor(() => lines.length > 0, { timeoutMs: LONG, what: 'the line' });
        await sleep(200); // an absence: about ten more rounds
        assert.deepEqual(lines, [line]);
      });
    });
  }
});

// ---------------------------------------------------------------- Copilot's own end

describe('Copilot in the Orca plugin: other settings, or none, end it without a line', () => {
  const program = PROGRAMS['Copilot in the Orca plugin'];
  const closes = async (running) => {
    let closed = false;
    running.closed.then(() => { closed = true; });
    await waitFor(() => closed, { timeoutMs: LONG, what: 'the mailroom to end' });
  };
  for (const [what, change] of [
    ['a changed address', (w) => fs.writeFileSync(w.file('config.json'), JSON.stringify({ ...JSON.parse(fs.readFileSync(w.file('config.json'), 'utf8')), machine: 'mac-new' }))],
    ['config.json gone', (w) => fs.rmSync(w.file('config.json'))],
    ['identity.json gone', (w) => fs.rmSync(w.file('identity.json'))],
  ]) {
    test(what, T, async (t) => {
      const w = world(t, program);
      await run(program, w, {}, async ({ running, mailroom, lines }) => {
        await active(mailroom);
        change(w);
        await closes(running);
        assert.deepEqual(lines, []);
      });
    });
  }

  // The mailroom's own loops sleep here, so only the waker can notice.
  test('the set-up is gone and a round of waking fails first', T, async (t) => {
    const w = world(t, program);
    await w.chatWithNotice(program.chat, 1);
    w.breakWrites('attempts');
    let appRuns = false;
    const asleep = { ...STEADY, pollMs: 600_000, retryMs: 600_000, minEmptyGapMs: 600_000 };
    await run(program, w, { ready: async () => appRuns, mailroom: asleep }, async ({ running, mailroom, lines, pubsub }) => {
      await active(mailroom);
      await waitFor(() => pubsub.pulls >= 2, { timeoutMs: LONG, what: 'the first pull of each subscription' });
      await sleep(100); // the two empty pulls end after 10 ms
      fs.rmSync(w.file('config.json'));
      appRuns = true;
      await closes(running);
      assert.deepEqual(lines, []);
    });
  });
});

// ---------------------------------------------------------------- Antigravity's later start

describe('Antigravity: set up only after its start, and it cannot start with that', () => {
  const program = PROGRAMS.Antigravity;
  const assertNotYet = (line) => {
    assert.equal(typeof line, 'string');
    assert.ok(line.startsWith('heyfleet antigravity mailroom: '), line);
    assert.match(line, /\bnot set up\b/i, line);
    assert.doesNotMatch(line, FORBIDDEN_CLI, `not-set-up log must not name a CLI command: ${line}`);
  };

  // Each: damages the set-up, and gives its repair.
  const damageFile = (name, text) => (w) => {
    const whole = fs.readFileSync(w.file(name));
    fs.writeFileSync(w.file(name), text);
    return () => fs.writeFileSync(w.file(name), whole);
  };
  const FAULTS = [
    ['identity.json is damaged', damageFile('identity.json', `{ "xwingSeed": "${QUOTE}`), 'identity.json is damaged or cannot be read'],
    ['store.db is no database', (w) => {
      w.store.close();
      for (const end of ['-wal', '-shm']) fs.rmSync(w.file(`store.db${end}`), { force: true });
      return damageFile('store.db', QUOTE.repeat(20))(w);
    }, 'store.db: file is not a database'],
    // Which words name it is open; what it quotes may not come through.
    ['config.json is no JSON', damageFile('config.json', `{ "account": "${ACCOUNT}", ${NOTICE}`), null],
  ];

  // Not set up at the start; `body` runs once the damaged set-up is there and
  // was tried several times.
  async function later(t, damage, options, body) {
    const w = world(t, program);
    const repair = damage(w);
    fs.renameSync(w.file('config.json'), w.file('later.json'));
    const reads = countReads(t, w.file('config.json'));
    await run(program, w, { setupPollMs: 20, ...options }, async ({ running, lines }) => {
      assert.equal(running.ready, false, 'set-up: it waits');
      assert.equal(lines.length, 1, JSON.stringify(lines));
      assertNotYet(lines[0]);
      fs.renameSync(w.file('later.json'), w.file('config.json'));
      await several(reads, 'several tries to start');
      await body({ running, lines });
      repair();
      await waitFor(() => running.ready && running.mailroom.state === 'active', { timeoutMs: LONG, what: 'the start after the repair' });
      await body({ running, lines });
    });
  }

  for (const [what, damage, expectedText] of FAULTS) {
    test(`${what}: one line over several tries; the mailroom starts after the repair`, T, async (t) => {
      await later(t, damage, {}, async ({ lines }) => {
        assert.equal(lines.length, 2, `one more line, got:\n${lines.join('\n')}`);
        if (expectedText !== null) assertProblemLine(lines[1], program, expectedText);
        assert.ok(lines[1].startsWith(`${program.from}: the mailroom has a problem: `), lines[1]);
        assert.ok(lines[1].includes('Antigravity'), lines[1]);
        assert.match(lines[1], /\bask\s+(?:your|their)\s+agent\b.*\bcheck\s+Heyfleet'?s?\s+status\b/i, lines[1]);
        assert.doesNotMatch(lines[1], FORBIDDEN_CLI, lines[1]);
      });
    });
  }

  test('with mailroom.onError, it gets the raw error of each try, and nothing more is logged', T, async (t) => {
    const errors = [];
    await later(t, FAULTS[0][1], { mailroom: { ...STEADY, onError: (error) => errors.push(error) } }, async ({ lines }) => {
      assert.ok(errors.length >= 2, `each try: ${errors.length}`);
      for (const error of errors) assert.equal(error.code, 'HEYFLEET_IDENTITY');
      assert.equal(lines.length, 1, JSON.stringify(lines));
      assertNotYet(lines[0]);
    });
  });

  test('the very first try still rejects', T, async (t) => {
    const w = world(t, program);
    fs.writeFileSync(w.file('identity.json'), '{');
    const lines = [];
    await assert.rejects(program.start({ home: w.home, pubsub: w.google.client('mailroom'), tokens: TOKENS, certs: goodCerts, log: (line) => lines.push(line) }), { code: 'HEYFLEET_IDENTITY' });
    assert.deepEqual(lines, []);
  });
});
