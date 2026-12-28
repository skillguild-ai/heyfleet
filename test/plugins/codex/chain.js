// A stand-in for the chain that launches the Codex mailroom's background
// process in the app, for the real-process tests (not a test file):
//
//   the test → stand-in app-server → relay (a stand-in tool server) → mailroom.js
//
// In the app, the process's parent is a tool server, whose parent is the app's
// `codex app-server` (run-node.sh execs node). The process checks that chain
// before it asks for its token (2026-12-28, the second review of the change).
//
// - The stand-in app-server is this Node run through an absolute symlink at
//   <scratch>/ChatGPT.app/Contents/Resources/codex-cli/codex, with the word
//   app-server among its arguments, so that lookUpProcess sees the app's
//   bundled app-server. It runs a short script file (so that `ps` shows short
//   arguments) that reads one launch plan per line on its standard input and
//   starts a relay for each, as its own child, and gives it the plan on its
//   standard input (never as an argument, which ps shows to anyone).
// - The relay starts `node mailroom.js --app-server <pid>` with the plan's
//   environment and an IPC channel, and plays the tool server's side of the
//   handshake as the plan says. It reports what happens as JSON lines on its
//   standard output, which it shares with the stand-in app-server's, so the
//   test reads them as events: spawned (the script's pid), message (each
//   message of the script), disconnect, error, and exit (code, signal and the
//   script's own stdout and stderr).
//
// Plan modes: 'answer' (answer the first { ask: 'token' } with plan.answer,
// then close the channel once it is sent; any other first message closes it),
// 'answer-open' (the same, but the relay never closes the channel itself),
// 'close-before-ask' (close the channel at once), 'close-after-ask' (close it
// at the first message, with no answer).

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const APP_SERVER = `
const { spawn } = require('node:child_process');
const readline = require('node:readline');
const relay = process.argv[2];
const lines = readline.createInterface({ input: process.stdin });
lines.on('line', (line) => {
  if (line.trim() === '') return;
  // The plan goes on the relay's standard input, not its arguments, which
  // ps shows to anyone (the plan holds the script's environment).
  const child = spawn(process.execPath, [relay], { stdio: ['pipe', 'inherit', 'inherit'] });
  child.on('error', () => {});
  child.stdin.on('error', () => {});
  child.stdin.end(line);
});
setInterval(() => {}, 1e6);
`;

const RELAY = `
const { spawn } = require('node:child_process');
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => { input += d; });
process.stdin.on('end', () => relay(JSON.parse(input)));
function relay(plan) {
const say = (o) => process.stdout.write(JSON.stringify({ id: plan.id, ...o }) + '\\n');
const child = spawn(process.execPath, [plan.script, ...plan.args], {
  cwd: plan.cwd, env: plan.env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
});
let out = '';
let err = '';
child.stdout.setEncoding('utf8');
child.stdout.on('data', (d) => { out += d; });
child.stderr.setEncoding('utf8');
child.stderr.on('data', (d) => { err += d; });
child.on('error', (e) => say({ event: 'error', message: String(e && e.message) }));
say({ event: 'spawned', pid: child.pid, relay: process.pid });
const close = () => { try { if (child.connected) child.disconnect(); } catch {} };
child.on('disconnect', () => say({ event: 'disconnect' }));
let handled = false;
if (plan.mode === 'close-before-ask') close();
child.on('message', (message) => {
  say({ event: 'message', message });
  if (handled) return;
  handled = true;
  const answers = plan.mode === 'answer' || plan.mode === 'answer-open';
  if (!message || message.ask !== 'token' || !answers) return close();
  try {
    if (plan.mode === 'answer') child.send(plan.answer, close);
    else child.send(plan.answer);
  } catch { close(); }
});
// Reported on 'exit', once the script's stdout and stderr have ended: a child
// whose channel its parent closed at once gets no 'close' (seen 2026-12-28).
let left = 3;
let ended = null;
const one = () => {
  left -= 1;
  if (left === 0) say({ event: 'exit', code: ended.code, signal: ended.signal, stdout: out, stderr: err });
};
child.stdout.on('end', one);
child.stderr.on('end', one);
child.on('exit', (code, signal) => {
  ended = { code, signal };
  one();
});
}
`;

// Starts the stand-in app-server (with start(), the children() starter of the
// test file, so it is killed with the test) and gives launch(plan) to run the
// script through a relay. Every script and relay is killed (SIGKILL) at the
// scratch folder's clean-up.
export function appServerChain(s, start, { emptyPath }) {
  const link = path.join(s.dir, 'ChatGPT.app/Contents/Resources/codex-cli/codex');
  fs.mkdirSync(path.dirname(link), { recursive: true });
  if (!fs.existsSync(link)) fs.symlinkSync(process.execPath, link);
  const appFile = path.join(s.dir, 'app-server.cjs');
  const relayFile = path.join(s.dir, 'relay.cjs');
  fs.writeFileSync(appFile, APP_SERVER);
  fs.writeFileSync(relayFile, RELAY);
  const app = start(link, [appFile, relayFile, 'app-server'], { stdio: ['pipe', 'pipe', 'pipe'], env: { PATH: emptyPath } });
  const records = new Map();
  const pids = [];
  s.onCleanup(() => {
    for (const pid of pids) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // already gone
      }
    }
  });
  // The app's stdout is read by children() too; a second reader of its own here.
  const lines = readline.createInterface({ input: app.proc.stdout });
  lines.on('line', (line) => {
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      return;
    }
    records.get(event.id)?.take(event);
  });
  let next = 0;
  // Launches the script through a relay. Gives a record shaped as the
  // children() records of the test files: proc (pid, exitCode, signalCode,
  // kill), exited, stdout, stderr; and asked (the script's first message, or
  // null), messages, events, disconnected.
  const launch = ({ script, args, env, cwd, mode = 'answer', answer }) => {
    const id = `run-${next += 1}`;
    let gotPid;
    const spawned = new Promise((resolve) => { gotPid = resolve; });
    let gotExit;
    const rec = {
      id, ipc: true, events: [], messages: [], asked: null, disconnected: false,
      stdout: '', stderr: '', pid: null, exitCode: null, signalCode: null, spawned,
    };
    rec.exited = new Promise((resolve) => { gotExit = resolve; });
    rec.proc = {
      get pid() { return rec.pid; },
      get exitCode() { return rec.exitCode; },
      get signalCode() { return rec.signalCode; },
      get firstMessage() { return rec.messages.length > 0 ? rec.messages[0] : undefined; },
      kill(signal = 'SIGTERM') {
        spawned.then((pid) => {
          try {
            process.kill(pid, signal);
          } catch {
            // already gone
          }
        });
        return true;
      },
    };
    rec.take = (event) => {
      rec.events.push(event);
      if (event.event === 'spawned') {
        rec.pid = event.pid;
        pids.push(event.pid, event.relay);
        gotPid(event.pid);
      } else if (event.event === 'message') {
        rec.messages.push(event.message);
        if (rec.asked === null) rec.asked = event.message;
      } else if (event.event === 'disconnect') {
        rec.disconnected = true;
      } else if (event.event === 'exit') {
        rec.stdout = event.stdout;
        rec.stderr = event.stderr;
        // As a child's exit: a signal leaves the code null.
        rec.exitCode = event.signal ? null : event.code;
        rec.signalCode = event.signal ?? null;
        gotExit({ code: rec.exitCode, signal: rec.signalCode });
      }
    };
    records.set(id, rec);
    app.proc.stdin.write(`${JSON.stringify({ id, script, args, env, cwd, mode, answer })}\n`);
    return rec;
  };
  return { app, link, launch };
}
