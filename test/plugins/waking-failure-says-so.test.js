// Tests of what the tool servers of Codex and Copilot write to standard error
// when each round of waking chats fails.
//
// Written by another author than the code, from the requirement (spec
// message-delivery "A mailroom that fails says so once", scenario "Waking fails
// in every round") and the interface: one line for each new problem, which says
// that waking chats failed and names doctor; a caller with a mailroom.onError
// of its own gets each raw error, and nothing is written.
//
// The failure is a real one: a trigger in store.db refuses the row that each
// wake writes first. Google is the in-memory fake, and no program is started
// (see the spawn guard in copilot/server-helpers.js).

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { withServers, STEADY } from './copilot/server-helpers.js';
import { startCodexToolServer } from '../../plugins/codex/scripts/server.js';
import { APP_CODEX, TOKENS } from './codex/helpers.js';
import { certs } from '../core/helpers/messages.js';
import { APP_NAME, FORBIDDEN_CLI } from '../core/helpers/not-set-up.js';
import { scratch, waitFor } from '../core/helpers/procs.js';
import { appHome, assertNothingPrivate, countBrokenCommits, BROKEN_WRITE, QUOTE } from './app-home.js';

const T = { timeout: 60_000 };
const LONG = 20_000; // only an upper limit, for a busy machine
const CHAT = 'chat-1';
const ROUNDS = 10;

// Starts the app's server and gives { server, woken }: the chats it woke.
const START = {
  async codex(_open, openWith, w, options) {
    const woken = [];
    const queue = async (chat) => {
      woken.push(chat);
      return true;
    };
    const one = await openWith(
      ({ input, output }) =>
        startCodexToolServer({
          home: w.home, env: {}, parentExecutable: APP_CODEX, input, output, pubsub: w.google.client('codex'), tokens: TOKENS, certs,
          queue, wakeEveryMs: 20, log: () => {}, mailroom: STEADY, ...options,
        }),
      'codex',
    );
    return { server: one.server, woken: () => woken };
  },
  async copilot(open, _openWith, w, options) {
    const one = await open({ home: w.home, google: w.google, ...options });
    return { server: one.server, woken: () => one.sent.map(([chat]) => chat) };
  },
};

async function world(t, harness) {
  const w = appHome(scratch(t, 'waking-fails-'), harness);
  await w.chatWithNotice(CHAT, 1);
  w.breakWrites('attempts');
  return w;
}

const recorder = () => {
  const written = [];
  return { written, stderr: { write: (text) => written.push(String(text)) } };
};

function assertProblemLines(lines, harness, whats) {
  assert.equal(lines.length, whats.length, `expected ${whats.length} line(s), got:\n${lines.join('')}`);
  const app = APP_NAME[harness] ?? harness;
  const remaining = [...lines];
  for (const what of whats) {
    const prefix = `heyfleet tool server: ${what}: ${BROKEN_WRITE}.`;
    const idx = remaining.findIndex((l) => l.startsWith(prefix));
    assert.ok(idx >= 0, `expected "${prefix}" in:\n${lines.join('')}`);
    const [line] = remaining.splice(idx, 1);
    assert.equal(line.indexOf('\n'), line.length - 1, `one line: ${JSON.stringify(line)}`);
    assert.ok(line.includes(app), `names ${app}: ${line}`);
    assert.match(line, /\bask\s+(?:your|their)\s+agent\b.*\bcheck\s+Heyfleet'?s?\s+status\b/i, line);
    assert.doesNotMatch(line, FORBIDDEN_CLI, `no CLI command: ${line}`);
  }
}

for (const harness of ['codex', 'copilot']) {
  describe(`${harness}: each round of waking chats fails`, () => {
    test(`one line over ${ROUNDS} rounds and more; after the repair the chat is woken and nothing more is written`, T, async (t) => {
      const w = await world(t, harness);
      const { written, stderr } = recorder();
      await withServers(async (open, openWith) => {
        const { server, woken } = await START[harness](open, openWith, w, { stderr });
        const failed = countBrokenCommits(server.mailroom.lease);
        await waitFor(() => failed() >= ROUNDS, { timeoutMs: LONG, what: `${ROUNDS} failed rounds` });
        assert.deepEqual(woken(), [], 'set-up: no wake went out');
        assertProblemLines(written, harness, ['waking chats failed']);
        for (const line of written) assertNothingPrivate(line, w.home);

        w.repairWrites('attempts');
        await waitFor(() => woken().length > 0, { timeoutMs: LONG, what: 'the wake after the repair' });
        assert.deepEqual(woken(), [CHAT]);
        assert.equal(written.length, 1, written.join(''));
      });
    });

    test('a caller with its own mailroom.onError gets each raw error, and standard error nothing', T, async (t) => {
      const w = await world(t, harness);
      const { written, stderr } = recorder();
      const ours = t.mock.method(process.stderr, 'write', () => true);
      const errors = [];
      await withServers(async (open, openWith) => {
        await START[harness](open, openWith, w, { stderr, mailroom: { ...STEADY, onError: (error) => errors.push(error) } });
        await waitFor(() => errors.length >= ROUNDS, { timeoutMs: LONG, what: `${ROUNDS} errors` });
      });
      ours.mock.restore();
      for (const error of errors) {
        assert.equal(error.code, 'ERR_SQLITE_ERROR');
        assert.equal(error.message, QUOTE, 'the error itself, with its own text');
      }
      assert.deepEqual(written, []);
      assert.deepEqual(ours.mock.calls.map((call) => String(call.arguments[0])).filter((text) => text.includes('heyfleet')), []);
    });

    test('with no stderr given, the line goes to that of the process', T, async (t) => {
      const w = await world(t, harness);
      const written = [];
      const ours = t.mock.method(process.stderr, 'write', (text) => {
        written.push(String(text));
        return true;
      });
      await withServers(async (open, openWith) => {
        const { server } = await START[harness](open, openWith, w, {});
        const failed = countBrokenCommits(server.mailroom.lease);
        await waitFor(() => failed() >= ROUNDS, { timeoutMs: LONG, what: `${ROUNDS} failed rounds` });
      });
      ours.mock.restore();
      assertProblemLines(written.filter((text) => text.includes('heyfleet')), harness, ['waking chats failed']);
    });

    test('the mailroom fails for the same reason: a line of its own, so that both are known', T, async (t) => {
      const w = await world(t, harness);
      w.breakWrites('messages');
      await w.publish(2);
      const { written, stderr } = recorder();
      await withServers(async (open, openWith) => {
        await START[harness](open, openWith, w, { stderr });
        await waitFor(() => written.length >= 2, { timeoutMs: 5000, what: 'the second line' });
        assertProblemLines(written, harness, ['the mailroom has a problem', 'waking chats failed']);
      });
    });
  });
}

// For the Orca plugin's Copilot mailroom, whose lines have a beginning of their own.
test('copilot: onWakeError gets each raw error of the waker, in place of mailroom.onError and standard error', T, async (t) => {
  const w = await world(t, 'copilot');
  const { written, stderr } = recorder();
  const ofWaker = [];
  const ofMailroom = [];
  await withServers(async (open, openWith) => {
    await START.copilot(open, openWith, w, {
      stderr, onWakeError: (error) => ofWaker.push(error), mailroom: { ...STEADY, onError: (error) => ofMailroom.push(error) },
    });
    await waitFor(() => ofWaker.length >= ROUNDS, { timeoutMs: 5000, what: `${ROUNDS} errors` });
  });
  for (const error of ofWaker) assert.equal(error.message, QUOTE);
  assert.deepEqual(ofMailroom, []);
  assert.deepEqual(written, []);
});
