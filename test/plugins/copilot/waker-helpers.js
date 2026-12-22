// Helpers for the tests of Copilot's waker (issue 88, box 36.4;
// test/core/copilot-waker.test.js since issue 177). Not a test file (no
// .test.js suffix). Named waker-helpers.js so that it does not clash with a
// test/plugins/copilot/helpers.js another issue may add.
//
// - APP: the one executable the waker may run, written out here and not
//   imported, so a wrong APP_EXECUTABLE in the module is caught.
// - sendRecorder / pausedSend: stand-ins for send(chat, message).
// - runRecorder: a stand-in for copilotSend's run(file, args, options).
// - intruderOn: a second connection and Lease that takes the lease over.
// - watchLease: the real lease, with a hook after each commit and an optional
//   check() override.
// - snapshot: the rows the waker may write (announced, attempts, state, and
//   the rest) plus total_changes() of the store's own connection, so "no
//   write" can be compared before and after.

import assert from 'node:assert/strict';
import { openStore } from '../../../core/store.js';
import { Lease } from '../../../core/lease.js';

export const APP = '/Applications/GitHub Copilot.app/Contents/MacOS/github';

// send(chat, message): records each call and answers `result` (a value, or a
// function of (chat, message)).
export function sendRecorder(result = true) {
  const calls = [];
  const send = async (chat, message) => {
    calls.push([chat, message]);
    return typeof result === 'function' ? result(chat, message) : result;
  };
  return { calls, send };
}

// A send whose first call waits until release(answer); later calls answer
// `later` at once. `started` resolves when the first call has begun.
export function pausedSend({ later = true } = {}) {
  const calls = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let entered;
  const started = new Promise((resolve) => { entered = resolve; });
  const send = async (chat, message) => {
    calls.push([chat, message]);
    if (calls.length === 1) {
      entered();
      return gate;
    }
    return later;
  };
  return { calls, send, started, release: (answer = true) => release(answer) };
}

// run(file, args, options) for copilotSend: records each call; `answer` is
// called with (file, args, options) and its result (or rejection) is run's.
export function runRecorder(answer = async () => ({ stdout: '', stderr: '' })) {
  const runs = [];
  const run = (file, args, options) => {
    runs.push([file, args, options]);
    return answer(file, args, options);
  };
  return { runs, run };
}

// The rejections promisified execFile gives.
export const exitError = (code, stderr = '') =>
  Object.assign(new Error(`Command failed: github session send\n${stderr}`), { code, killed: false, signal: null, stdout: '', stderr });
export const spawnError = () =>
  Object.assign(new Error(`spawn ${APP} ENOENT`), { code: 'ENOENT', errno: -2, syscall: `spawn ${APP}`, path: APP });
export const timeoutError = () =>
  Object.assign(new Error('Command failed: github session send'), { killed: true, signal: 'SIGTERM', code: null, stdout: '', stderr: '' });

// Another connection to the store file, and a Lease on it that takes the lease
// from a live holder (takeoverMs 0) and keeps it fresh (renewMs 20).
export function intruderOn(s, file) {
  const other = openStore(file);
  s.onCleanup(() => other.close());
  const intruder = new Lease(other, { holder: 'intruder', takeoverMs: 0, renewMs: 20 });
  s.onCleanup(() => intruder.release());
  return { other, intruder };
}

// The real lease, except that afterCommit(result) runs right after each of its
// commits returns, and check() is check(realCheck) when given.
export function watchLease(real, { afterCommit, check } = {}) {
  return new Proxy(real, {
    get(target, prop) {
      if (prop === 'commit') {
        return (fn) => {
          const result = target.commit(fn);
          afterCommit?.(result);
          return result;
        };
      }
      if (prop === 'check' && check) return () => check(() => target.check());
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

// What the store holds that the waker could write, and how many rows its own
// connection has changed so far.
export function snapshot(store) {
  const all = (sql) => store.db.prepare(sql).all().map((row) => ({ ...row }));
  return {
    announced: all('SELECT message_id, chat_id FROM announced ORDER BY chat_id, message_id'),
    attempts: all('SELECT message_id, chat_id, channel, count FROM attempts ORDER BY chat_id, message_id, channel'),
    state: all('SELECT key, value FROM state ORDER BY key'),
    messages: all('SELECT message_id, state FROM messages ORDER BY message_id'),
    chats: all('SELECT chat_id, bot, name FROM chats ORDER BY chat_id'),
    totalChanges: Number(store.db.prepare('SELECT total_changes() AS n').get().n),
  };
}

// The message ids claimed in `announced` for one chat, sorted.
export function claimedIds(store, chat) {
  return store.db
    .prepare('SELECT message_id FROM announced WHERE chat_id = ? ORDER BY message_id')
    .all(chat)
    .map((row) => row.message_id);
}

// The log stand-in: each call becomes one entry (its arguments joined).
export function logRecorder() {
  const lines = [];
  return { lines, log: (...args) => lines.push(args.join(' ')) };
}

export function assertOneLine(lines, secrets = []) {
  assert.equal(lines.length, 1, `exactly one log line: ${JSON.stringify(lines)}`);
  const line = lines[0];
  assert.ok(!line.trim().includes('\n'), `one line: ${JSON.stringify(line)}`);
  for (const secret of secrets) assert.ok(!line.includes(secret), `no notice text in the log: ${line}`);
}

// Strict lost-lease matcher: requires whole word "lease" AND a loss word so
// unrelated phrases such as "claims not released" do not pass.
export function assertOneLeaseLine(lines, secrets = []) {
  assertOneLine(lines, secrets);
  const line = lines[0];
  assert.match(line, /\blease\b/i, `the one log line names the lease (whole word): ${JSON.stringify(line)}`);
  assert.match(line, /\b(lost|loss|replaced|taken over)\b/i, `the one log line says the lease was lost: ${JSON.stringify(line)}`);
}
