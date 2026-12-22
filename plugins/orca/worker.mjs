// The Orca plugin's worker (issue 17.1; design.md, the Orca row of the wake
// table, "Each plugin" and "Spike: Orca wake").
//
// Orca runs this file on its own Node (24.23 in Orca 1.4.308), which the core
// does not support, so it imports no core file. It starts the mailroom,
// bin/mailroom.js, as a child process on system Node 26, by the full path
// setup recorded in ~/.agent-msg/orca/node-path. Until setup has run, it logs
// one line and looks again every checkEveryMs. A child that exits is started
// again after restartMs.
//
// The child cannot open terminals; this worker can (capability
// terminal:send). The child asks on its standard output, one JSON object per
// line, and gets each answer on its standard input with the same id:
//   {"id":1,"op":"open","path":"<bot folder>","title":"…","command":"…"}
//     -> {"id":1,"ok":true,"terminalId":"…"} or {"id":1,"ok":false,"error":"…"}
//     (the terminal opens in the folder workspace whose path is that folder)
//   {"id":2,"op":"close","terminalId":"…"} -> {"id":2,"ok":true} or ok false
// The child's standard error goes to the plugin's log.
//
// The reopener (task 31.2, issue 65): every reopenEveryMs this worker also
// runs bin/reopen.js on the same Node 26, one pass at a time (a pass still
// running when the next is due delays it until it ends). A pass reopens at
// most one stopped Claude Code home chat, only while nobody uses the Mac. Its
// standard error goes to the log; a line starting "agent-msg reopen: skip" is
// logged only the first time this worker sees that exact line.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { spawn as spawnChild } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const NODE_PATH = (home) => path.join(home, '.agent-msg', 'orca', 'node-path');

function readNodePath(home) {
  try {
    const value = fs.readFileSync(NODE_PATH(home), 'utf8').trim();
    return path.isAbsolute(value) && fs.existsSync(value) ? value : null;
  } catch {
    return null;
  }
}

async function answer(host, message) {
  if (message?.op === 'open') {
    const { workspaces } = await host.call('workspace.list', {});
    const workspace = (workspaces ?? []).find((w) => w?.kind === 'folder' && w.path === message.path);
    if (!workspace) return { ok: false, error: `no folder workspace for ${message.path}` };
    const { terminalId } = await host.call('terminal.create', {
      workspaceId: workspace.id,
      title: typeof message.title === 'string' ? message.title : 'agent-msg',
      command: message.command,
    });
    return { ok: true, terminalId };
  }
  if (message?.op === 'close') {
    await host.call('terminal.close', { terminalId: message.terminalId });
    return { ok: true };
  }
  return { ok: false, error: 'unknown op' };
}

export function startWorker({
  host,
  home = os.homedir(),
  mailroomScript = path.join(HERE, 'bin', 'mailroom.js'),
  spawn = spawnChild,
  restartMs = 5000,
  checkEveryMs = 60000,
  reopenScript = path.join(HERE, 'bin', 'reopen.js'),
  reopenEveryMs = 300_000,
  log = () => {},
} = {}) {
  let stopped = false;
  let child = null;
  let timer = null;
  let toldMissing = false;
  let exited = null;

  const later = (fn, ms) => {
    clearTimeout(timer);
    timer = setTimeout(fn, ms);
  };

  function start() {
    if (stopped) return;
    const node = readNodePath(home);
    if (!node) {
      if (!toldMissing) log('agent-msg: not set up for Orca (no node-path): run agent-msg setup --harness orca');
      toldMissing = true;
      later(start, checkEveryMs);
      return;
    }
    toldMissing = false;
    const proc = spawn(node, [mailroomScript], { stdio: ['pipe', 'pipe', 'pipe'], cwd: path.dirname(mailroomScript) });
    child = proc;
    exited = new Promise((resolve) => proc.once('close', resolve));
    proc.on('error', (error) => log(`agent-msg: mailroom did not start: ${error?.message ?? error}`));
    proc.stdin.on('error', () => {});
    readline.createInterface({ input: proc.stderr }).on('line', (line) => log(line));
    readline.createInterface({ input: proc.stdout }).on('line', async (line) => {
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        return;
      }
      let reply;
      try {
        reply = await answer(host, message);
      } catch (error) {
        reply = { ok: false, error: error?.message ?? String(error) };
      }
      if (!proc.stdin.destroyed) proc.stdin.write(`${JSON.stringify({ id: message?.id, ...reply })}\n`);
    });
    proc.once('close', () => {
      if (child === proc) child = null;
      if (!stopped) later(start, restartMs);
    });
  }

  // The reopener's passes.
  let passTimer = null;
  let pass = null;
  let passEnded = null;
  let passDue = false;
  const skipsSeen = new Set();

  function passLine(line) {
    if (line.startsWith('agent-msg reopen: skip')) {
      if (skipsSeen.has(line)) return;
      skipsSeen.add(line);
    }
    log(line);
  }

  function schedulePass() {
    clearTimeout(passTimer);
    passTimer = setTimeout(passIsDue, reopenEveryMs);
  }

  function passIsDue() {
    if (stopped) return;
    schedulePass();
    if (pass) {
      passDue = true; // starts when the running pass ends
      return;
    }
    startPass();
  }

  function startPass() {
    passDue = false;
    const node = readNodePath(home);
    if (!node) return;
    let proc;
    try {
      proc = spawn(node, [reopenScript], { stdio: ['ignore', 'ignore', 'pipe'], cwd: path.dirname(reopenScript) });
    } catch (error) {
      log(`agent-msg reopen: did not start: ${error?.message ?? error}`);
      return;
    }
    pass = proc;
    passEnded = new Promise((resolve) => proc.once('close', resolve));
    proc.on('error', (error) => log(`agent-msg reopen: did not start: ${error?.message ?? error}`));
    if (proc.stderr) readline.createInterface({ input: proc.stderr }).on('line', passLine);
    proc.once('close', () => {
      if (pass === proc) pass = null;
      if (!stopped && passDue) startPass();
    });
  }

  start();
  schedulePass();

  return {
    async stop() {
      stopped = true;
      clearTimeout(timer);
      clearTimeout(passTimer);
      const running = pass;
      if (running) {
        running.kill('SIGTERM');
        const killer = setTimeout(() => running.kill('SIGKILL'), 6000);
        await passEnded;
        clearTimeout(killer);
      }
      const proc = child;
      if (!proc) return;
      // Its standard input stays open: a delivery that is under way still needs
      // the answers to its open and close requests.
      proc.kill('SIGTERM');
      const killer = setTimeout(() => proc.kill('SIGKILL'), 6000);
      await exited;
      clearTimeout(killer);
    },
  };
}

let running = null;

export default function activate(orca) {
  running = startWorker({ host: orca.host, log: (line) => orca.log?.(line) });
}

export function deactivate() {
  return running?.stop();
}
