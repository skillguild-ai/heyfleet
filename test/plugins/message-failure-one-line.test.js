// Tests of what each app writes when Google delivers a notice again and again
// because it fails for a temporary reason: one line in its log or on standard
// error, not one for each delivery.
//
// Written by another author than the code, from the requirement (spec
// message-delivery "A mailroom that fails says so once", scenario "Google's
// public keys cannot be reached"): the notice stays unacknowledged meanwhile,
// and is stored and acknowledged once the failure ends.
//
// Each app runs its real mailroom over the in-memory fake of Google, which
// delivers again after 40 ms. No program is started (see the spawn guard in
// copilot/server-helpers.js).

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { withServers, STEADY } from './copilot/server-helpers.js';
import { startToolServer } from '../../plugins/claude-code/core/tool-server.js';
import { startCodexToolServer } from '../../plugins/codex/scripts/server.js';
import { startOrcaMailroom } from '../../plugins/orca/bin/mailroom.js';
import { startAntigravityMailroom } from '../../plugins/antigravity/sidecars/mailroom/main.js';
import { APP_CODEX, TOKENS } from './codex/helpers.js';
import { fakeOrca } from './orca/helpers.js';
import { certs as goodCerts } from '../core/helpers/messages.js';
import { scratch, waitFor } from '../core/helpers/procs.js';
import { appHome, assertNothingPrivate, brokenCerts, countBrokenCommits, BROKEN_WRITE, INBOX } from './app-home.js';

const T = { timeout: 60_000 };
const LONG = 20_000; // only an upper limit, for a busy machine
const TRIES = 6;

// run(options, body): starts the app, gives body its mailroom, and stops it.
// `write` takes each line that the app writes.
const toolServer = (start) => ({ write, ...options }, body) =>
  withServers(async (open, openWith) => {
    const one = await start(open, openWith, { ...options, stderr: { write } });
    await body(one.server.mailroom);
  });

const daemon = (start) => async ({ write, ...options }, body) => {
  const running = await start({ ...options, log: write });
  try {
    await body(running.mailroom);
  } finally {
    await running.stop();
  }
};

const never = async () => {
  throw new Error('no chat is woken in these tests');
};

const APPS = {
  'claude-code': toolServer((_open, openWith, options) =>
    openWith((streams) => startToolServer({ harness: 'claude-code', ...streams, tokens: TOKENS, mailroom: STEADY, ...options }), 'claude-code')),
  codex: toolServer((_open, openWith, options) =>
    openWith((streams) => startCodexToolServer({ env: {}, parentExecutable: APP_CODEX, ...streams, tokens: TOKENS, queue: never, wakeEveryMs: 20, mailroom: STEADY, ...options }), 'codex')),
  copilot: toolServer((open, _openWith, { pubsub, ...options }) => open({ google: { client: () => pubsub }, send: never, ...options })),
  orca: daemon((options) =>
    startOrcaMailroom({ orcaBin: '/nonexistent/orca', orca: fakeOrca().orca, openTerminal: never, closeTerminal: never, tokens: TOKENS, wakeEveryMs: 20, mailroom: STEADY, ...options })),
  antigravity: daemon((options) =>
    startAntigravityMailroom({ env: {}, checkChat: never, sendMessage: never, tokens: TOKENS, wakeEveryMs: 20, mailroom: STEADY, ...options })),
};

// Each: the options for the app, how often it failed, the words of the line,
// and the repair.
const FAULTS = {
  async "Google's public keys cannot be reached"(harness, w) {
    const down = await brokenCerts(harness, w.home);
    return { certs: down.certs, tries: () => down.tries, words: "could not fetch Google's certs: no connection", repair: down.repair };
  },
  async 'store.db does not take the notice'(_harness, w) {
    w.breakWrites('messages');
    return { certs: goodCerts, tries: (mailroom) => countBrokenCommits(mailroom.lease), words: BROKEN_WRITE, repair: () => w.repairWrites('messages') };
  },
};

for (const [harness, run] of Object.entries(APPS)) {
  describe(harness, () => {
    for (const [what, makeFault] of Object.entries(FAULTS)) {
      test(`${what}: one line over ${TRIES} deliveries and more; the notice waits at Google and is stored after the repair`, T, async (t) => {
        const w = appHome(scratch(t, 'one-line-'), harness);
        const fault = await makeFault(harness, w);
        const pubsub = w.google.client(harness);
        const acknowledged = () => pubsub.calls.filter((call) => call.op === 'acknowledge' && call.sub === INBOX);
        const lines = [];
        await run({ home: w.home, pubsub, certs: fault.certs, write: (text) => lines.push(String(text)) }, async (mailroom) => {
          const tries = fault.tries(mailroom);
          const id = await w.publish(1);
          await waitFor(() => tries() >= TRIES, { timeoutMs: LONG, what: `${TRIES} failed deliveries` });
          assert.equal(w.stateOf(id), null, 'not stored');
          assert.deepEqual(acknowledged(), [], 'not acknowledged');
          assert.equal(lines.length, 1, `one line, got:\n${lines.join('\n')}`);
          assert.ok(lines[0].includes(fault.words), `says what failed: ${lines[0]}`);
          assert.equal(lines[0].trimEnd().includes('\n'), false, `is one line: ${lines[0]}`);
          assertNothingPrivate(lines[0], w.home);

          fault.repair();
          await waitFor(() => w.stateOf(id) === 'unread' && w.inboxEmpty(), { timeoutMs: LONG, what: 'the notice to be stored and acknowledged' });
          assert.equal(lines.filter((line) => line.includes(fault.words)).length, 1, `no second line:\n${lines.join('\n')}`);
        });
        for (const line of lines) assertNothingPrivate(line, w.home);
      });
    }
  });
}
