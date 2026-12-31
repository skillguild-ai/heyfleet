// A read error on the output of a child must not end the Orca plugin's worker
// (plugins/orca/worker.mjs startWorker).
//
// readline gives a read error of its input on as an `error` event of its own
// (seen on Node 26, 2026-12-22). Without a listener that ends the worker's
// process, and with it every mailroom and wake until Orca starts it again.
// One test for each output that the worker reads and that had no listener, so a
// missing repair shows which one it is:
//   the mailroom's standard error, the mailroom's standard output, and the
//   standard error of the pass that reopens chats.
// Copilot's child has its test in section C of the review tests of its worker.
//
// The mailroom's standard output is more than a log: on it the mailroom asks the
// worker to open a chat. A mailroom that lives on without it claims the next
// notice, gets no answer, and the bot is never woken for that notice
// (2026-12-22). So the worker then logs one line and ends the mailroom's
// standard input. The mailroom sees that its worker is gone, gives its lease
// back and ends by itself, and a new one starts.
//
// The worker runs in a Node process of its own, because an uncaught error ends
// the process. Its host, spawn and children are stand-ins; no program runs. Only
// the last test runs the real mailroom, on a scratch home, with a fake orca and
// a gcloud that fails: without a token no request goes to Google.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { startWorker } from '../../../plugins/orca/worker.mjs';
import { openStore } from '../../../core/store.js';
import { scratch, waitFor } from '../../core/helpers/procs.js';
import { leaseHolder, orcaDir, orcaStore, pluginDir, psOf, within } from './helpers.js';
import { world } from './copilot-worker-world.js';

const T = { timeout: 30_000 };

// What each program starts with. The part of the test follows it, puts what it
// saw into `saw`, and END stops the worker and prints it.
const START = `
import { errorMonitor } from 'node:events';
import { PassThrough } from 'node:stream';
const [workerUrl, worldUrl, home, mailroomScript, reopenScript, copilotScript, reopenEveryMs] = process.argv.slice(1);
const { startWorker } = await import(workerUrl);
const { fakeChild } = await import(worldUrl);
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (fn, what) => {
  for (let i = 0; i < 300; i += 1) { if (fn()) return; await wait(10); }
  throw new Error('no ' + what);
};
const mailrooms = [];
const passes = [];
const logs = [];
const saw = {};
let mostPasses = 0; // running at the same time
// A standard input that counts its ends and keeps what is written after one. As
// a real pipe it is not destroyed at once when it is ended (autoDestroy), so a
// look at .destroyed alone does not hold such a write back. errorMonitor sees an
// error without being its listener.
const watchInput = (child) => {
  child.stdin = new PassThrough({ autoDestroy: false });
  child.stdin.on('data', (d) => { child.input += d; });
  Object.assign(child, { ends: 0, lateWrites: [], inputErrors: [] });
  child.stdin.on(errorMonitor, (error) => child.inputErrors.push(error.message));
  const { write, end } = child.stdin;
  child.stdin.write = function (...args) {
    if (this.writableEnded) child.lateWrites.push(String(args[0]));
    return write.apply(this, args);
  };
  child.stdin.end = function (...args) {
    child.ends += 1;
    return end.apply(this, args);
  };
};
const spawn = (command, args, { stdio }) => {
  const list = args.includes(mailroomScript) ? mailrooms : args.includes(reopenScript) ? passes : null;
  if (!list) throw new Error('an unexpected child: ' + args);
  const child = fakeChild(stdio);
  if (child.stdin) watchInput(child);
  list.push(child);
  mostPasses = Math.max(mostPasses, passes.filter((p) => !p.ended).length);
  return child;
};
const held = []; // calls to Orca about the terminal 'held': the test settles them
const call = async (name, args) => (args?.terminalId === 'held' ? new Promise((resolve, reject) => held.push({ resolve, reject })) : {});
const worker = startWorker({
  host: { call }, home, mailroomScript, reopenScript, copilotScript, spawn,
  restartMs: 50, reopenEveryMs: Number(reopenEveryMs), checkEveryMs: 600000, copilotEveryMs: 600000,
  log: (line) => logs.push(line),
});
// A request on the mailroom's standard output, and its answer on its standard input.
const ask = async (child, id) => {
  child.stdout.write(JSON.stringify({ id, op: 'close', terminalId: 'term-1' }) + '\\n');
  await until(() => child.input.includes('"id":' + id + ','), 'answer to request ' + id);
};
const answers = (child) => child.input.trim().split('\\n').map((line) => JSON.parse(line));
const logged = async (child, line) => {
  child.say(line);
  await until(() => logs.includes(line), 'log line: ' + line);
};
const fail = async (stream) => {
  stream.destroy(new Error('read EIO'));
  await until(() => stream.closed, 'end of the failed stream');
};
const failed = (child) => ['stdout', 'stderr'].filter((name) => child[name]?.errored);
await until(() => mailrooms.length === 1, 'mailroom');
`;

const END = `
await worker.stop();
console.log(JSON.stringify(saw));
process.exit(0);
`;

// Runs START, the part and END, and gives back what the program saw.
async function run(t, part, { reopenEveryMs = 600_000 } = {}) {
  const w = world(t, { orca: true, copilot: false });
  const url = (file) => pathToFileURL(file).href;
  const program = spawn(
    process.execPath,
    [
      '--input-type=module', '-e', START + part + END, '--',
      url(path.join(pluginDir, 'worker.mjs')), url(path.join(import.meta.dirname, 'copilot-worker-world.js')),
      w.home, w.scripts.mailroom, w.scripts.pass, w.scripts.copilot, String(reopenEveryMs),
    ],
    { stdio: ['ignore', 'pipe', 'pipe'], env: { HOME: w.home, PATH: '' } },
  );
  let stdout = '';
  let stderr = '';
  program.stdout.on('data', (d) => { stdout += d; });
  program.stderr.on('data', (d) => { stderr += d; });
  const ended = new Promise((resolve) => program.once('close', (code, signal) => resolve({ code, signal })));
  w.s.onCleanup(async () => {
    if (program.exitCode === null && program.signalCode === null) program.kill('SIGKILL');
    await ended;
  });
  const end = await within(ended, 15_000, 'the end of the worker\'s process').catch((error) => {
    throw new Error(`${error.message}; stderr: ${stderr}`);
  });
  assert.deepEqual(end, { code: 0, signal: null }, `the worker's process ended early; stderr: ${stderr}`);
  return JSON.parse(stdout);
}

// The end of the mailroom child after the error, the same for both its outputs:
// one new child, and both outputs of that one are read.
const MAILROOM_ENDS = `
await wait(250); // an absence: five times restartMs
saw.calm = { failed: failed(mailroom), kills: [...mailroom.kills], mailrooms: mailrooms.length };
mailroom.close(1);
await until(() => mailrooms.length === 2, 'new mailroom after the real end');
await logged(mailrooms[1], 'a line of the new mailroom');
await ask(mailrooms[1], 3);
await wait(250); // an absence: no third one
saw.after = { answers: answers(mailrooms[1]), kills: [...mailrooms[1].kills], mailrooms: mailrooms.length };
`;
const ONE_NEW_MAILROOM = { answers: [{ id: 3, ok: true }], kills: [], mailrooms: 2 };

test('a read error on the mailroom\'s standard error: the worker lives and still answers the mailroom, which is neither stopped nor doubled; its real end leads to one new mailroom', T, async (t) => {
  const saw = await run(t, `
const [mailroom] = mailrooms;
await logged(mailroom, 'before the error');
await fail(mailroom.stderr);
await ask(mailroom, 1);
await ask(mailroom, 2);
saw.answers = answers(mailroom);
${MAILROOM_ENDS}`);
  assert.deepEqual(saw, {
    answers: [{ id: 1, ok: true }, { id: 2, ok: true }],
    calm: { failed: ['stderr'], kills: [], mailrooms: 1 },
    after: ONE_NEW_MAILROOM,
  });
});

test('a read error on the mailroom\'s standard output: the worker lives, logs one line and ends the mailroom\'s standard input once, with no kill; its real end leads to one new mailroom, which works', T, async (t) => {
  const { newLines, ...saw } = await run(t, `
const [mailroom] = mailrooms;
await ask(mailroom, 1);
saw.answers = answers(mailroom);
const before = logs.length;
await fail(mailroom.stdout);
await logged(mailroom, 'the last words of the mailroom');
${MAILROOM_ENDS}
saw.ends = mailrooms.map((m) => m.ends);
saw.lateWrites = mailroom.lateWrites;
saw.newLines = logs.slice(before);
`);
  assert.deepEqual(saw, {
    answers: [{ id: 1, ok: true }],
    calm: { failed: ['stdout'], kills: [], mailrooms: 1 },
    after: ONE_NEW_MAILROOM,
    ends: [1, 0], // the new mailroom keeps its own
    lateWrites: [],
  });
  const own = newLines.filter((line) => !['the last words of the mailroom', 'a line of the new mailroom'].includes(line));
  assert.equal(own.length, 1, `one line because of the error: ${JSON.stringify(newLines)}`);
  assert.match(own[0], /heyfleet/);
  assert.match(own[0], /mailroom/i);
});

test('a request of the mailroom that Orca still works on when the mailroom\'s standard output fails: its answer, good or bad, is not written to the ended standard input, and no error comes of it', T, async (t) => {
  const saw = await run(t, `
const [mailroom] = mailrooms;
await ask(mailroom, 1);
for (const id of [2, 3]) mailroom.stdout.write(JSON.stringify({ id, op: 'close', terminalId: 'held' }) + '\\n');
await until(() => held.length === 2, 'two calls to Orca');
await fail(mailroom.stdout);
await until(() => mailroom.stdin.writableEnded, 'end of the standard input of the mailroom');
held[0].resolve({});
held[1].reject(new Error('Orca said no'));
await wait(100); // an absence: both answers are ready within a few turns
saw.mailroom = {
  answers: answers(mailroom), lateWrites: mailroom.lateWrites, inputErrors: mailroom.inputErrors,
  ends: mailroom.ends, kills: [...mailroom.kills],
};
`);
  assert.deepEqual(saw, {
    mailroom: { answers: [{ id: 1, ok: true }], lateWrites: [], inputErrors: [], ends: 1, kills: [] },
  });
});

test('a read error on the standard error of the pass that reopens chats: the worker lives and still serves the mailroom, the pass is neither stopped nor doubled, and the next one starts only after its real end', T, async (t) => {
  const saw = await run(t, `
const [mailroom] = mailrooms;
await until(() => passes.length === 1, 'first pass');
const [pass] = passes;
await logged(pass, 'before the error');
await fail(pass.stderr);
await ask(mailroom, 1);
await logged(mailroom, 'a line of the mailroom');
await wait(250); // an absence: the next pass is due five times
saw.calm = { failed: failed(pass), kills: [...pass.kills], passes: passes.length };
pass.close(1);
await until(() => passes.length === 2, 'next pass after the real end');
await logged(passes[1], 'a line of the next pass');
await ask(mailroom, 2);
await wait(250); // an absence: the next pass still runs
saw.after = { kills: [...passes[1].kills], passes: passes.length, mostPasses };
saw.mailroom = { answers: answers(mailroom), kills: [...mailroom.kills], mailrooms: mailrooms.length };
`, { reopenEveryMs: 50 });
  assert.deepEqual(saw, {
    calm: { failed: ['stderr'], kills: [], passes: 1 },
    after: { kills: [], passes: 2, mostPasses: 1 },
    mailroom: { answers: [{ id: 1, ok: true }, { id: 2, ok: true }], kills: [], mailrooms: 1 },
  });
});

test('the real mailroom under the real worker: after a read error on its standard output it ends by itself, and its lease is free', {
  ...T, skip: process.platform === 'win32' ? 'the fake orca and gcloud are shell scripts' : false,
}, async (t) => {
  const s = scratch(t, 'worker-read-error-');
  const home = path.join(s.dir, 'home');
  const { file, lease } = orcaStore(s, home, { base: Date.now(), identity: true });
  lease.release();
  fs.writeFileSync(path.join(orcaDir(home), 'node-path'), `${process.execPath}\n`);
  // First on PATH, so that the mailroom never finds the real ones.
  const bin = path.join(s.dir, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'orca'), `#!/bin/sh\necho '${JSON.stringify(psOf([]))}'\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'gcloud'), '#!/bin/sh\necho "gcloud: not in this test" >&2\nexit 1\n', { mode: 0o755 });
  const look = openStore(file);
  s.onCleanup(() => look.close());

  const children = [];
  const kills = [];
  const logs = [];
  const worker = startWorker({
    host: { call: async (name) => { throw new Error(`nothing asks Orca in this test: ${name}`); } },
    home,
    // Nothing starts again in this test: the lease stays as the mailroom left it.
    restartMs: 600_000, reopenEveryMs: 600_000, checkEveryMs: 600_000, copilotEveryMs: 600_000,
    log: (line) => logs.push(line),
    spawn: (command, args, options) => {
      const child = spawn(command, args, { ...options, env: { HOME: home, PATH: `${bin}:/usr/bin:/bin` } });
      child.exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
      child.realKill = child.kill;
      child.kill = (signal) => {
        kills.push(signal);
        return child.realKill(signal);
      };
      children.push(child);
      return child;
    },
  });
  s.onCleanup(async () => {
    const stopped = worker.stop();
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) child.realKill('SIGKILL');
      await child.exited;
    }
    await stopped;
  });

  assert.equal(children.length, 1, 'set-up: only the mailroom');
  const [mailroom] = children;
  const holder = await waitFor(() => leaseHolder(look), { timeoutMs: 15_000, what: 'the mailroom to take the lease' }).catch((error) => {
    throw new Error(`${error.message}; log: ${logs.join('\n')}`);
  });
  assert.ok(holder.includes(`:${mailroom.pid}:`), `the mailroom holds it: ${holder}`);
  mailroom.stdout.destroy(new Error('read EIO'));
  // Under 15 s: from then on the mailroom asks for the login on this pipe, and
  // would find it broken without any help of the worker.
  const how = await within(mailroom.exited, 8000, 'the end of the mailroom').catch((error) => {
    throw new Error(`${error.message}; log: ${logs.join('\n')}`);
  });
  assert.deepEqual(how, { code: 0, signal: null }, `log: ${logs.join('\n')}`);
  assert.deepEqual(kills, [], 'the worker did not kill it');
  assert.equal(leaseHolder(look), null, 'its lease is free');
  assert.equal(children.length, 1);
});
