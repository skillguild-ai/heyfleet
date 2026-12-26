// Shared helpers for the tests of the choice through the tool servers (step 7
// of the change hand-over-jobs-with-trust-per-friend): one tool server of a
// harness on a set-up home, and jobs from another app of the home that wait
// for the user there. Not a test file (no .test.js suffix).
//
// The homes are real setups with fake gcloud and Pub/Sub
// (test/core/helpers/connect-home.js). The jobs go with the real tools,
// publisher and receiver, and are read by the chat that holds `main` before
// the tool server starts, so they wait for the user.

import assert from 'node:assert/strict';
import { startToolServer } from '../../core/tool-server.js';
import { startOrcaToolServer } from '../../plugins/orca/bin/server.js';
import { startAntigravityToolServer } from '../../plugins/antigravity/scripts/server.js';
import { mcpStreams, mcpClient } from '../core/helpers/mcp-client.js';
import { certs } from '../core/helpers/messages.js';
import { connectHome } from '../core/helpers/connect-home.js';
import { makeCard, storeCard } from '../../core/directory.js';
import { APP_LS, TOKENS } from './antigravity/helpers.js';

export const HARNESSES = ['claude-code', 'codex', 'copilot', 'orca', 'antigravity'];
const FAST = { takeoverMs: 600_000, renewMs: 60_000, acquireEveryMs: 30, pollMs: 20, retryMs: 100, minEmptyGapMs: 10 };

export const textOf = (result) => result.content.map((c) => c.text).join('');

export function within(promise, ms, what) {
  let timer;
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${what} still hangs after ${ms} ms`)), ms);
    }),
  ]);
}

// One tool server of `harness` on `home`, closed when the test ends. `choice`
// is passed only when given (undefined: the switch of CHOICE_SWITCH).
export async function serve(t, harness, home, { pubsub, tokens = TOKENS, choice } = {}) {
  const { input, output } = mcpStreams();
  const client = mcpClient(input, output, { timeoutMs: 20_000 });
  const extra = choice === undefined ? {} : { choice };
  let server;
  if (harness === 'orca') {
    server = await startOrcaToolServer({ home, env: {}, orca: async () => ({ ok: false }), input, output, submitTimeoutMs: 300, ...extra });
  } else if (harness === 'antigravity') {
    server = await startAntigravityToolServer({
      home, env: {}, parentExecutable: APP_LS, input, output, pubsub, tokens, certs,
      submitTimeoutMs: 300, pollMs: 20, takeoverMs: 600_000, renewMs: 50, leaseRetryMs: 25, ...extra,
    });
  } else {
    server = await startToolServer({ harness, home, input, output, pubsub, tokens, certs, mailroom: { ...FAST, onError: () => {} }, submitTimeoutMs: 300, ...extra });
  }
  t.after(async () => {
    client.end();
    await within(server.closed, 10_000, `the ${harness} tool server to close`);
  });
  client.init = await client.initialize(); // the whole reply to initialize
  return client;
}

// A set-up home with `harness` and `other` (and `more`) friends both ways, and
// on each side a newer card of the other that says it takes jobs, as the
// directory would bring it.
export async function jobHome(t, harness, other, ...more) {
  const h = connectHome(t);
  await h.installAll(harness, other, ...more);
  h.befriend(harness, other);
  // Each side keeps a card of the other that says jobs: the sender to send a
  // job, the receiver to send its end as an end (design.md decision 49).
  for (const [keeper, owner] of [[other, harness], [harness, other]]) {
    const own = h.me(owner);
    const made = makeCard({ identity: own.identity, address: own.address, account: own.account, now: h.tick(), takes: 'long,jobs' });
    const kept = h.withStore(keeper, (store) => storeCard(store, made.card));
    assert.equal(kept.outcome, 'stored', `set-up: ${keeper} keeps the card of ${owner} that says jobs`);
  }
  return h;
}

// The chat of `harness` that holds `main` and reads the jobs.
export const readerChat = (harness) => `chat-of-${harness}`;

// `other` sends one job for each body to `harness`'s `main`, and the chat of
// `harness` that holds `main` reads each: each job waits for the user there.
// Answers the job ids, in the order of the bodies.
export async function waitingJobs(h, harness, other, bodies) {
  const here = h.me(harness).address;
  const there = h.me(other).address;
  const ids = [];
  for (const body of bodies) {
    h.tick();
    const sent = await h.tools(other).send({ from: 'alpha', reply_to: `${there}/alpha`, to: `${here}/main`, body, job: true });
    assert.equal(sent.status, 'published', `set-up: ${other} sends a job to ${here}: ${sent.text}`);
    assert.ok(!sent.text.includes('takes no jobs'), `set-up: ${harness} takes jobs as far as ${other} knows: ${sent.text}`);
    const results = await h.deliver(harness);
    assert.ok(results.some((r) => r.kind === 'notice' && r.result === 'stored'), `set-up: ${harness} stores the job: ${JSON.stringify(results)}`);
    ids.push(sent.messageId);
  }
  // No drain on a kick: the read and the notice that the job waits stay
  // queued for the mailroom of the tool server.
  const reader = h.tools(harness, { mailroom: false });
  const chat = readerChat(harness);
  const named = await reader.whoami({ name: 'main' }, { chat });
  assert.ok(['set', 'same'].includes(named.status), `set-up: ${named.text}`);
  for (const id of ids) {
    const out = await reader.inbox({ id }, { chat });
    assert.equal(out.status, 'ok', `set-up: ${out.text}`);
    assert.ok(out.text.startsWith(`[heyfleet notice — job ${id}, `), `set-up: a job: ${out.text.split('\n')[0]}`);
    assert.ok(out.text.split('\n')[1].startsWith('This job waits for your user: do not start it.'), `set-up: it waits: ${out.text}`);
  }
  return { ids, here, there, chat };
}

// A job row of `harness`'s store, as a plain object.
export const jobRow = (h, harness, id) => h.withStore(harness, (store) => {
  const row = store.db.prepare('SELECT * FROM messages WHERE message_id = ?').get(id);
  return row === undefined ? undefined : { ...row };
});

export const reportsOf = (h, harness) => h.withStore(harness, (store) =>
  store.db.prepare(`SELECT * FROM messages WHERE kind = 'report' ORDER BY message_id`).all().map((r) => ({ ...r })));
