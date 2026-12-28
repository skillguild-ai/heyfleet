// A stand-in for the chain that launches the Codex mailroom's background
// process in the app, for the real-process tests (not a test file):
//
//   the test → stand-in app-server → the real tool server (server.js) → mailroom.js
//   the test → stand-in app-server → relay (a process that is not server.js) → mailroom.js
//
// In the app, the process's parent is this plugin's tool server, whose parent
// is the app's `codex app-server` (run-node.sh execs node). The process checks
// that chain before it asks for its token (2026-12-28, the reviews of the
// change).
//
// - The stand-in app-server is this Node run through an absolute symlink at
//   <scratch>/<rel> (by default ChatGPT.app/Contents/Resources/codex-cli/codex)
//   with words after its script (by default app-server), so that
//   lookUpProcess sees the app's bundled app-server; another rel or other
//   words make a process that is not it. It runs a short script file (so that
//   `ps` shows short arguments) that reads one command per line on its
//   standard input: a plan starts a relay or the real tool server as its own
//   child; a command for a child that still runs signals it (a relay) or ends
//   its input (a tool server).
// - A relay starts `node mailroom.js --app-server <pid>` with the plan's
//   environment and an IPC channel, and plays the other side of the handshake
//   as the plan says. It gets the plan on its standard input (never as an
//   argument, which ps shows to anyone: the plan holds an environment).
// - The real tool server is started as the app starts it, with an MCP input
//   that stays open until the test ends it; what it writes to its standard
//   error (its log lines) is reported.
// - Each parent stops only its own children, and only while they run: when a
//   relay's input ends (its stand-in app-server ended or was killed), it kills
//   its script if that still runs; a tool server ends with its input. No
//   process is signalled by a pid that the test kept, so a reused pid is never
//   reached (2026-12-28, the second review).
//
// Every report is a JSON line on the stand-in app-server's standard output,
// with the id of its launch: spawned (the pid), message (each message of the
// script on its channel), disconnect, error, stderr (a tool server's), and
// exit (code, signal and, for a relay, the script's own stdout and stderr),
// sent once the process exited and its output ended. The record of a launch
// is dropped once its exit is reported.
//
// Plan modes of a relay: 'answer' (answer the first { ask: 'token' } with
// plan.answer, then close the channel once it is sent; any other first
// message closes it), 'answer-open' (the same, but the relay never closes the
// channel itself), 'close-before-ask' (close the channel at once),
// 'close-after-ask' (close it at the first message, with no answer).

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const APP_SERVER = `
const { spawn } = require('node:child_process');
const readline = require('node:readline');
const relayFile = process.argv[2];
const live = new Map(); // id -> child, while it runs
const say = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
function track(id, child, { relay }) {
  live.set(id, child);
  child.on('error', (e) => say({ id, event: 'error', message: String(e && e.message) }));
  child.stdin.on('error', () => {});
  let left = relay ? 1 : 3;
  let ended = null;
  const one = () => {
    left -= 1;
    if (left === 0 && !relay) say({ id, event: 'exit', code: ended.code, signal: ended.signal });
  };
  if (!relay) {
    child.stdout.resume();
    child.stdout.on('end', one);
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (text) => say({ id, event: 'stderr', text }));
    child.stderr.on('end', one);
  }
  child.on('exit', (code, signal) => {
    live.delete(id);
    ended = { code, signal };
    one();
  });
}
const lines = readline.createInterface({ input: process.stdin });
lines.on('line', (line) => {
  if (line.trim() === '') return;
  const cmd = JSON.parse(line);
  if (cmd.to) {
    const child = live.get(cmd.to);
    if (!child) return; // it no longer runs: nothing is signalled
    if (cmd.end) child.stdin.end();
    else child.stdin.write(JSON.stringify(cmd) + '\\n');
    return;
  }
  if (cmd.kind === 'server') {
    // With a command (the plugin's run-node.sh, as mcp.json gives it), that
    // command and its arguments; else this Node with the script.
    const child = cmd.command
      ? spawn(cmd.command, cmd.args, { cwd: cmd.cwd, env: cmd.env, stdio: ['pipe', 'pipe', 'pipe'] })
      : spawn(process.execPath, [cmd.script, ...cmd.args], { cwd: cmd.cwd, env: cmd.env, stdio: ['pipe', 'pipe', 'pipe'] });
    track(cmd.id, child, { relay: false });
    if (child.pid) say({ id: cmd.id, event: 'spawned', pid: child.pid, server: true });
  } else {
    const child = spawn(process.execPath, [relayFile], { stdio: ['pipe', 'inherit', 'inherit'] });
    track(cmd.id, child, { relay: true });
    child.stdin.write(line + '\\n');
  }
});
// The input from the test ended: each child still running ends with its own input.
lines.on('close', () => { for (const child of live.values()) child.stdin.end(); });
setInterval(() => {}, 1e6);
`;

const RELAY = `
const { spawn } = require('node:child_process');
const readline = require('node:readline');
let child = null;
const lines = readline.createInterface({ input: process.stdin });
const running = () => child && child.exitCode === null && child.signalCode === null;
lines.on('line', (line) => {
  const cmd = JSON.parse(line);
  if (!child) relay(cmd);
  else if (cmd.signal && running()) child.kill(cmd.signal);
});
// The stand-in app-server is gone or done: the script, if it still runs, goes too.
lines.on('close', () => { if (running()) child.kill('SIGKILL'); });
function relay(plan) {
  const say = (o) => process.stdout.write(JSON.stringify({ id: plan.id, ...o }) + '\\n');
  child = spawn(process.execPath, [plan.script, ...plan.args], {
    cwd: plan.cwd, env: plan.env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  let out = '';
  let err = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (d) => { err += d; });
  child.on('error', (e) => say({ event: 'error', message: String(e && e.message) }));
  say({ event: 'spawned', pid: child.pid });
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
  // Reported on 'exit', once the script's stdout and stderr have ended: a
  // child whose channel its parent closed at once gets no 'close' (seen
  // 2026-12-28). Then the relay ends too.
  let left = 3;
  let ended = null;
  const one = () => {
    left -= 1;
    if (left > 0) return;
    say({ event: 'exit', code: ended.code, signal: ended.signal, stdout: out, stderr: err });
    process.stdin.destroy();
  };
  child.stdout.on('end', one);
  child.stderr.on('end', one);
  child.on('exit', (code, signal) => {
    ended = { code, signal };
    one();
  });
}
`;

// Starts a stand-in app-server at <scratch>/<rel> with words (with start(),
// the children() starter of the test file, so that it is killed with the
// test; its children then end with their input) and gives:
// - launch(plan): runs the script through a relay;
// - toolServer({ env, cwd, script }): runs the real tool server;
// - stop(): ends the stand-in app-server's input, so that each child still
//   running ends, and waits for their exits.
export function appServerChain(s, start, { emptyPath, rel = 'ChatGPT.app/Contents/Resources/codex-cli/codex', words = ['app-server'], name = 'app' }) {
  const link = path.join(s.dir, rel);
  fs.mkdirSync(path.dirname(link), { recursive: true });
  if (!fs.existsSync(link)) fs.symlinkSync(process.execPath, link);
  const appFile = path.join(s.dir, `${name}-server.cjs`);
  const relayFile = path.join(s.dir, 'relay.cjs');
  fs.writeFileSync(appFile, APP_SERVER);
  fs.writeFileSync(relayFile, RELAY);
  const app = start(link, [appFile, relayFile, ...words], { stdio: ['pipe', 'pipe', 'pipe'], env: { PATH: emptyPath } });
  app.proc.stdin.on('error', () => {});
  const records = new Map(); // id -> record, until its exit is reported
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
  const send = (cmd) => {
    if (app.proc.stdin.writable) app.proc.stdin.write(`${JSON.stringify(cmd)}\n`);
  };
  let next = 0;
  const record = (id) => {
    let gotPid;
    const spawned = new Promise((resolve) => { gotPid = resolve; });
    let gotExit;
    const rec = {
      id, ipc: true, events: [], messages: [], asked: null, disconnected: false, stderrText: '',
      stdout: '', stderr: '', pid: null, exitCode: null, signalCode: null, spawned,
    };
    rec.exited = new Promise((resolve) => { gotExit = resolve; });
    rec.proc = {
      get pid() { return rec.pid; },
      get exitCode() { return rec.exitCode; },
      get signalCode() { return rec.signalCode; },
      get firstMessage() { return rec.messages.length > 0 ? rec.messages[0] : undefined; },
      // Through its parent, which signals it only while it runs.
      kill(signal = 'SIGTERM') {
        send({ to: id, signal });
        return true;
      },
    };
    rec.take = (event) => {
      rec.events.push(event);
      if (event.event === 'spawned') {
        rec.pid = event.pid;
        gotPid(event.pid);
      } else if (event.event === 'message') {
        rec.messages.push(event.message);
        if (rec.asked === null) rec.asked = event.message;
      } else if (event.event === 'disconnect') {
        rec.disconnected = true;
      } else if (event.event === 'stderr') {
        rec.stderrText += event.text;
        rec.stderr = rec.stderrText;
      } else if (event.event === 'exit') {
        if (event.stdout !== undefined) rec.stdout = event.stdout;
        if (event.stderr !== undefined) rec.stderr = event.stderr;
        // As a child's exit: a signal leaves the code null.
        rec.exitCode = event.signal ? null : event.code;
        rec.signalCode = event.signal ?? null;
        records.delete(id); // retired: nothing more is sent for it
        gotExit({ code: rec.exitCode, signal: rec.signalCode });
      }
    };
    records.set(id, rec);
    return rec;
  };
  const launch = ({ script, args, env, cwd, mode = 'answer', answer }) => {
    const id = `run-${next += 1}`;
    const rec = record(id);
    send({ id, script, args, env, cwd, mode, answer });
    return rec;
  };
  // command: run it with args (as the app runs mcp.json's command); else this
  // Node runs script with args. Its exited comes from the exit report of the
  // stand-in app-server, so it stays pending once that stand-in is gone: a
  // test that ends the stand-in sees the tool server's exit by a record that
  // the tool server writes itself (mailroom-process-spawn.test.js, serverExit;
  // the fifth review, 2026-12-28).
  const toolServer = ({ script, env, cwd, args = [], command }) => {
    const id = `server-${next += 1}`;
    const rec = record(id);
    rec.ipc = false;
    rec.end = () => send({ to: id, end: true });
    send({ id, kind: 'server', script, args, env, cwd, command });
    return rec;
  };
  const stop = async () => {
    const waiting = [...records.values()].map((r) => r.exited);
    app.proc.stdin.end();
    await Promise.all(waiting);
  };
  return { app, link, launch, toolServer, stop };
}
