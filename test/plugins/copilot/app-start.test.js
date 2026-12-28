// Tests of the Copilot plugin's tool server while the GitHub Copilot app is
// still starting: plugins/copilot/scripts/server.js startCopilotToolServer and
// main.
//
// Requirement: a wake waits until the app has run for 20 seconds. On
// 2026-12-25 a notice came while the app was closed. The app opened, this
// server started within three seconds and ran `github session send` at once;
// the app cancelled the message, but the command ended with exit 0, so the
// notice counted as announced and was not tried again. While the server waits
// it writes nothing for the wake: an attempt, a claim or a hold would keep the
// later wake from being sent.
//
// The store, the mailroom, the waker and the question for the app's age are the
// real ones, over the in-memory Google. No server here is given `ready`, so
// what counts is what the server asks by itself. No program runs: execFile is
// replaced before the server is loaded and answers for /bin/ps with an app
// whose age is counted from appStartedAt, and every other way to start one is
// refused by the spawn guard of server-helpers.js. Date moves only when a test
// moves it, so no test waits 20 seconds.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { promisify } from 'node:util';
import { waitFor, sleep } from '../../core/helpers/procs.js';
import { certs } from '../../core/helpers/messages.js';
import { TOKENS } from '../codex/helpers.js';
import { publish, wakeLine } from '../orca/copilot-helpers.js';
import { CHAT_1, setIdentity } from './helpers.js';
import { APP, snapshot } from './waker-helpers.js';
import { copilotWorld, holdOf, loadServer, noticeState, withServers } from './server-helpers.js';

const T = { timeout: 60_000 };
const LONG = 20_000; // only an upper limit, for a busy machine
const SECOND = 1000;

// ------------------------------------------------------------ the stand-in for execFile

let appStartedAt = 0;
const runs = []; // [program, its arguments], in order
const psRuns = () => runs.filter(([file]) => file === '/bin/ps').length;
const sendRuns = () => runs.filter(([file, args]) => file === APP && args[1] === 'send');

const two = (n) => String(n).padStart(2, '0');
function psOutput() {
  const age = Math.floor((Date.now() - appStartedAt) / SECOND);
  return `12-03:04:05 /sbin/launchd\n      ${two(Math.floor(age / 60))}:${two(age % 60)} ${APP}\n`;
}

async function answer(file, args) {
  runs.push([file, args]);
  if (file === '/bin/ps') return { stdout: psOutput(), stderr: '' };
  if (file === APP && args[1] === 'send') return { stdout: '', stderr: '' };
  if (file === APP && args[1] === 'queue') return { stdout: '{"items":[]}', stderr: '' };
  throw new Error(`the tests start no program: ${file} ${args}`);
}
const execFileStandIn = (file, args, options, callback) => {
  answer(file, args).then(({ stdout, stderr }) => callback?.(null, stdout, stderr), (error) => callback?.(error, '', ''));
  return { kill() {}, on() {}, once() {} };
};
execFileStandIn[promisify.custom] = answer;
childProcess.execFile = execFileStandIn;
syncBuiltinESMExports();

// ------------------------------------------------------------ set-up

// CHAT_1 is kq, and Google holds a notice for it that came while the app was
// closed. The app started appAge ago. later(ms) moves the time.
async function world(t, { appAge }) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const w = copilotWorld(t, 'app-start-');
  await setIdentity(w.store, CHAT_1, 'kq');
  w.ctx.lease.release();
  const [id] = await publish(w.google, [{ n: 1, toBot: 'kq', wake: true }], w.b.identity);
  appStartedAt = Date.now() - appAge;
  runs.length = 0;
  return { ...w, id, home: w.b.home, later: (ms) => t.mock.timers.tick(ms) };
}

// What a wake writes in the store.
function wakeRows(store) {
  const { attempts, announced } = snapshot(store);
  return { attempts, announced, hold: holdOf(store, CHAT_1) };
}
const NOTHING = { attempts: [], announced: [], hold: null };

// ============================================================ the wake waits

test('an app that is still starting: the notice is stored, but nothing is sent and nothing is written for the wake; once the app has run for 20 seconds the notice wakes its chat, exactly once', T, async (t) => {
  const w = await world(t, { appAge: 3 * SECOND });
  await withServers(async (open) => {
    const { sent } = await open({ home: w.home, google: w.google, ready: undefined });
    // Waits for the n-th question, then for about ten rounds: an absence.
    const stillWaits = async (n, age) => {
      await waitFor(() => psRuns() >= n || sent.length > 0, { timeoutMs: LONG, what: `the server to ask for the app's age, at ${age}` });
      await sleep(200);
      assert.deepEqual(sent, [], `nothing is sent to an app of ${age}`);
      assert.deepEqual(wakeRows(w.store), NOTHING, `nothing is written for the wake at ${age}`);
      assert.equal(noticeState(w.store, w.id), 'unread', 'the mailroom stored the notice');
      assert.equal(psRuns(), n, 'a no is kept: not every round runs ps');
    };
    await stillWaits(1, '3 s');
    w.later(16 * SECOND);
    await stillWaits(2, '19 s');

    w.later(11 * SECOND);
    await waitFor(() => sent.length > 0, { timeoutMs: LONG, what: 'the wake, with an app of 30 s' });
    await sleep(200); // an absence: about ten rounds
    assert.deepEqual(sent, [[CHAT_1, wakeLine('kq', 1)]]);
    const { attempts, announced, hold } = wakeRows(w.store);
    assert.deepEqual(attempts, [{ message_id: w.id, chat_id: CHAT_1, channel: 'send', count: 1 }]);
    assert.deepEqual(announced, [{ message_id: w.id, chat_id: CHAT_1 }]);
    assert.ok(hold, 'the wake\'s record is kept after its wake (since 2026-12-28 the row holds records, not a hold)');
  });
  assert.deepEqual(sendRuns(), [], 'only the server\'s own send was used');
});

test('an app that has run for long: its age is asked once and the chat is woken in that same round', T, async (t) => {
  const w = await world(t, { appAge: 600 * SECOND });
  await withServers(async (open) => {
    const { sent } = await open({ home: w.home, google: w.google, ready: undefined });
    // The time stands still, so a wake that waits for it never comes.
    await waitFor(() => sent.length > 0, { timeoutMs: LONG, what: 'the wake' });
    assert.deepEqual(sent, [[CHAT_1, wakeLine('kq', 1)]]);
    assert.equal(psRuns(), 1, 'the first answer was enough');
  });
});

// ============================================================ the real start

test('main, as the app starts it: it asks ps for the app\'s age before the app\'s own command, sends nothing while the app is starting, and sends once the app has run for 20 seconds', T, async (t) => {
  const w = await world(t, { appAge: 3 * SECOND });
  const { main } = await loadServer();
  await withServers(async (_open, openWith) => {
    const { client } = await openWith(({ input, output }) => {
      const closed = main({
        home: w.home, env: {}, gate: () => true, input, output, makePubSub: () => w.google.client('main'), tokens: TOKENS, certs,
      });
      closed.catch(() => {}); // told by withServers, which waits for it
      return { closed };
    }, 'main');
    await client.initialize();
    await waitFor(() => runs.length > 0, { timeoutMs: LONG, what: 'the first program' });
    assert.deepEqual(runs, [['/bin/ps', ['-xww', '-o', 'etime=,args=']]], 'the first program is ps, and no other');
    assert.deepEqual(wakeRows(w.store), NOTHING, 'nothing is written for the wake');
    assert.equal(noticeState(w.store, w.id), 'unread', 'the mailroom stored the notice');

    w.later(27 * SECOND);
    await waitFor(() => sendRuns().length > 0, { timeoutMs: LONG, what: 'the app\'s own send' });
    assert.deepEqual(sendRuns(), [[APP, ['session', 'send', CHAT_1, wakeLine('kq', 1)]]]);
    assert.equal(psRuns(), 2);
  });
});
