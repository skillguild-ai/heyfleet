// The Orca plugin's worker (docs/design.md, the Orca row of the wake
// table and "Each plugin").
//
// Orca runs this file on its own Node (24.23 in Orca 1.4.308), which the core
// does not support, so it imports no core file. It starts the mailroom,
// bin/mailroom.js, as a child process on system Node 26, by the full path
// setup recorded in ~/.heyfleet/orca/node-path. Until setup has run, it logs
// one line, shows it on the status bar item and looks again every checkEveryMs.
// A child that exits is started again after restartMs. When it has ended twice in
// a row, soon after its start, the item says that Heyfleet has a problem.
//
// The child cannot open terminals; this worker can (capability
// terminal:send). The child asks on its standard output, one JSON object per
// line, and gets each answer on its standard input with the same id:
//   {"id":1,"op":"open","path":"<bot folder>","title":"…","command":"…"}
//     -> {"id":1,"ok":true,"terminalId":"…"} or {"id":1,"ok":false,"error":"…"}
//     (the terminal opens in the folder workspace whose path is that folder)
//   {"id":2,"op":"close","terminalId":"…"} -> {"id":2,"ok":true} or ok false
//   {"id":3,"op":"status","state":"notice","app":"Codex","today":4} -> {"id":3,"ok":true} or ok false
//     (what the status bar item shows; the states are in lib/status.js, and
//     "setup" when the setup is not finished)
// The child's standard error goes to the plugin's log; a line equal to its line
// before is dropped, so a file that is damaged at each start gets one line. After
// sameLineMs without it, the same problem is a new one.
//
// The reopener: every reopenEveryMs this worker also
// runs bin/reopen.js on the same Node 26, one pass at a time (a pass still
// running when the next is due delays it until it ends). A pass reopens at
// most one stopped Claude Code home chat, only while nobody uses the Mac. Its
// standard error goes to the log; a line starting "heyfleet reopen: skip" is
// logged only the first time this worker sees that exact line.
//
// Copilot: a third child, bin/copilot.js, runs Copilot's mailroom
// and wakes its chats while no Copilot chat is loaded. It runs on the Node of
// ~/.heyfleet/copilot/node-path, only while Copilot is set up and its heyfleet
// plugin is on; the worker looks every copilotEveryMs, stops the child when
// that has ended, and says so once. When the set-up is another one than the
// child was started on, the child is stopped and started again. It asks nothing
// of the worker, and shares no timer or state with the other two. Its standard
// error goes to the log by the same rule.
//
// The panel: Heyfleet's panel in Orca's right sidebar (src/panel.tsx) asks
// this worker with `state` and `change`; each request runs bin/panel.js on the
// Node of node-path (panelHandlers below).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { performance } from 'node:perf_hooks';
import { createHash } from 'node:crypto';
import { spawn as spawnChild } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const STATUS_ITEM = JSON.parse(fs.readFileSync(path.join(HERE, 'orca-plugin.json'), 'utf8')).contributes.statusBarItems[0];
const harnessDir = (home, harness) => path.join(home, '.heyfleet', harness);

function readNodePath(home, harness = 'orca') {
  try {
    const value = fs.readFileSync(path.join(harnessDir(home, harness), 'node-path'), 'utf8').trim();
    return path.isAbsolute(value) && fs.existsSync(value) ? value : null;
  } catch {
    return null;
  }
}

// Gives onLine each line of a child's output. readline gives a read error of its
// input on again as its own: without a listener that would end the worker, and
// every mailroom with it (2026-12-22). The child's end is seen on the child.
function readLines(input, onLine, onError = () => {}) {
  readline.createInterface({ input }).on('line', onLine).on('error', onError);
}

const orNull = (fn) => {
  try {
    return fn();
  } catch {
    return null;
  }
};

// What to run Copilot's mailroom on, { node, key }, or null when Copilot is not
// set up or its heyfleet plugin is not on: `copilot plugin uninstall` leaves the
// set-up, but its chats then have no inbox tool to be woken for. key names this
// set-up: the runtime paths, the identity (only a hash of it, as the file holds
// the private keys) and which file store.db is. Setup and `heyfleet rotate`
// change them, normal use does not. config.json is not in it: the child ends by
// itself when that names another account, project or address.
function copilotSetUp(home) {
  const file = (name) => path.join(harnessDir(home, 'copilot'), name);
  const node = readNodePath(home, 'copilot');
  if (!node || !fs.existsSync(file('config.json'))) return null;
  try {
    const { enabledPlugins } = JSON.parse(fs.readFileSync(path.join(home, '.copilot', 'settings.json'), 'utf8'));
    if (!Object.entries(enabledPlugins).some(([name, on]) => name.startsWith('heyfleet@') && on === true)) return null;
    const key = createHash('sha256').update(JSON.stringify([
      node,
      orNull(() => fs.readFileSync(file('gcloud-dir'), 'utf8')),
      fs.readFileSync(file('identity.json'), 'utf8'),
      orNull(() => fs.statSync(file('store.db')).ino),
    ])).digest('hex');
    return { node, key };
  } catch {
    return null;
  }
}

// The five forms of the status bar item (spec harness-plugins "The Orca status
// bar item says what is going on"). Orca takes 64 characters of text and 256 of
// tooltip. app is a name from the fixed list in lib/status.js.
function statusItem({ state, app, problem, today }) {
  const count = `${today || 'no'} notice${today === 1 ? '' : 's'} came in today`;
  switch (state) {
    case 'setup':
      return {
        icon: 'wrench',
        text: 'Set up Heyfleet',
        tone: 'accent',
        tooltip: 'Heyfleet is not set up yet: in a terminal, run npm install -g @skillguild/heyfleet and then heyfleet setup --harness orca',
      };
    case 'problem':
      return {
        icon: 'warning',
        text: 'Heyfleet problem',
        tone: 'warning',
        tooltip: 'Heyfleet: no notices come in now; to see why, run heyfleet doctor --harness orca in a terminal, and if it finds nothing, quit Orca and open it again',
      };
    case 'login':
      return { icon: 'warning', text: 'Google login', tone: 'warning', tooltip: `Heyfleet: ${problem}` };
    case 'notice': {
      // With none today, this one is from the last minute of yesterday.
      const when = today ? 'has just come in' : 'came in just before midnight';
      return { icon: 'flag', text: `From ${app}`, tone: 'accent', tooltip: `Heyfleet: a notice from ${app} ${when}, and ${count}` };
    }
    case 'well':
      return { icon: STATUS_ITEM.icon, text: STATUS_ITEM.text, tone: 'neutral', tooltip: `Heyfleet is on, and ${count}` };
    default:
      throw new Error('unknown state');
  }
}

async function showStatus(host, status) {
  await host.call('statusBar.update', { id: STATUS_ITEM.id, ...statusItem(status) });
}

// Logs each line, but not one that is the same as the line before it, unless that
// one last came sameLineMs ago (the 10 minutes of core/problems.js).
function withoutRepeats(log, sameLineMs, now = () => performance.now()) {
  let last = null;
  let at = 0;
  return (line) => {
    const current = now();
    const again = line === last && current - at < sameLineMs;
    last = line;
    at = current;
    if (!again) log(line);
  };
}

async function answer(host, message) {
  if (message?.op === 'open') {
    const { workspaces } = await host.call('workspace.list', {});
    const workspace = (workspaces ?? []).find((w) => w?.kind === 'folder' && w.path === message.path);
    if (!workspace) return { ok: false, error: `no folder workspace for ${message.path}` };
    const { terminalId } = await host.call('terminal.create', {
      workspaceId: workspace.id,
      title: typeof message.title === 'string' ? message.title : 'Heyfleet',
      command: message.command,
    });
    return { ok: true, terminalId };
  }
  if (message?.op === 'close') {
    await host.call('terminal.close', { terminalId: message.terminalId });
    return { ok: true };
  }
  if (message?.op === 'status') {
    await showStatus(host, message);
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
  copilotScript = path.join(HERE, 'bin', 'copilot.js'),
  copilotEveryMs = 5000,
  steadyMs = 60_000,
  sameLineMs = 600_000,
  now = () => performance.now(),
  log = () => {},
} = {}) {
  let stopped = false;
  let child = null;
  let timer = null;
  let toldMissing = false;
  let exited = null;
  let status = null; // the last one that the item was to show
  let ends = 0; // of the mailroom, in a row
  const mailroomLog = withoutRepeats(log, sameLineMs, now);

  // For the worker's own looks: an update that fails stops nothing.
  const show = (next) => {
    status = next;
    showStatus(host, next).catch(() => {});
  };

  const later = (fn, ms) => {
    clearTimeout(timer);
    timer = setTimeout(fn, ms);
  };

  function start() {
    if (stopped) return;
    const node = readNodePath(home);
    if (!node) {
      if (!toldMissing) log('heyfleet: not set up for Orca (no node-path): run heyfleet setup --harness orca');
      toldMissing = true;
      ends = 0;
      show({ state: 'setup' });
      later(start, checkEveryMs);
      return;
    }
    toldMissing = false;
    const proc = spawn(node, [mailroomScript], { stdio: ['pipe', 'pipe', 'pipe'], cwd: path.dirname(mailroomScript) });
    child = proc;
    exited = new Promise((resolve) => proc.once('close', resolve));
    const startedAt = now();
    let saidSetup = false; // then its end is no problem
    proc.on('error', (error) => mailroomLog(`heyfleet: mailroom did not start: ${error?.message ?? error}`));
    proc.stdin.on('error', () => {});
    readLines(proc.stderr, mailroomLog);
    readLines(proc.stdout, async (line) => {
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        return;
      }
      if (message?.op === 'status') {
        status = message;
        saidSetup = message.state === 'setup';
      }
      let reply;
      try {
        reply = await answer(host, message);
      } catch (error) {
        reply = { ok: false, error: error?.message ?? String(error) };
      }
      if (proc.stdin.writable) proc.stdin.write(`${JSON.stringify({ id: message?.id, ...reply })}\n`);
    }, (error) => {
      // The mailroom's requests come on this pipe. Living on without it, it
      // would claim the next notice and never wake the bot. The end of its
      // standard input tells it that nobody listens: it gives its lease back
      // and ends by itself (2026-12-22).
      log(`heyfleet: the mailroom's requests cannot be read, it is started again: ${error?.message ?? error}`);
      proc.stdin.end();
    });
    proc.once('close', () => {
      if (child === proc) child = null;
      if (stopped) return;
      if (saidSetup) ends = 0;
      else ends = now() - startedAt < steadyMs ? ends + 1 : 1;
      if (ends > 1) {
        if (status?.state !== 'problem') show({ state: 'problem' });
      } else if (status?.state === 'notice') {
        show({ state: 'well', today: status.today }); // nobody else ends its minute now
      }
      later(start, restartMs);
    });
  }

  // The reopener's passes.
  let passTimer = null;
  let pass = null;
  let passEnded = null;
  let passDue = false;
  const skipsSeen = new Set();

  function passLine(line) {
    if (line.startsWith('heyfleet reopen: skip')) {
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
      log(`heyfleet reopen: did not start: ${error?.message ?? error}`);
      return;
    }
    pass = proc;
    passEnded = new Promise((resolve) => proc.once('close', resolve));
    proc.on('error', (error) => log(`heyfleet reopen: did not start: ${error?.message ?? error}`));
    if (proc.stderr) readLines(proc.stderr, passLine);
    proc.once('close', () => {
      if (pass === proc) pass = null;
      if (!stopped && passDue) startPass();
    });
  }

  // Copilot's mailroom.
  let copilot = null;
  let copilotEnded = null;
  let copilotKey = null;
  let copilotStopping = false;
  let copilotTimer = null;
  let copilotRan = false;
  let toldNoCopilot = false;
  const copilotLog = withoutRepeats(log, sameLineMs, now);

  function checkCopilot() {
    if (stopped) return;
    clearTimeout(copilotTimer);
    copilotTimer = setTimeout(checkCopilot, copilotEveryMs);
    const setUp = copilotSetUp(home);
    if (setUp && !copilot) startCopilot(setUp);
    if (setUp && setUp.key === copilotKey) return;
    if (!setUp && !toldNoCopilot && (copilotRan || fs.existsSync(harnessDir(home, 'copilot')))) {
      log('heyfleet: Copilot is not set up, or its heyfleet plugin is off: no wake for Copilot chats from here');
      toldNoCopilot = true;
    }
    if (copilot && !copilotStopping) {
      copilotStopping = true;
      stopChild(copilot, copilotEnded);
    }
  }

  function startCopilot({ node, key }) {
    copilotRan = true;
    copilotKey = key;
    let proc;
    try {
      proc = spawn(node, [copilotScript], { stdio: ['pipe', 'ignore', 'pipe'], cwd: path.dirname(copilotScript) });
    } catch (error) {
      copilotLog(`heyfleet: Copilot's mailroom did not start: ${error?.message ?? error}`);
      return; // the next look tries again
    }
    copilot = proc;
    copilotStopping = false;
    // Its end is its exit, or an error with no pid: it never started. Not
    // `close`, which waits for everyone who holds its standard error open.
    copilotEnded = new Promise((resolve) => {
      proc.once('exit', resolve);
      proc.on('error', (error) => {
        copilotLog(`heyfleet: Copilot's mailroom: ${error?.message ?? error}`);
        if (proc.pid === undefined) resolve();
      });
    });
    proc.stdin?.on('error', () => {});
    if (proc.stderr) readLines(proc.stderr, copilotLog);
    copilotEnded.then(() => {
      copilot = null;
      if (stopped) return;
      clearTimeout(copilotTimer);
      copilotTimer = setTimeout(checkCopilot, restartMs);
    });
  }

  async function stopChild(proc, done) {
    if (!proc) return;
    proc.kill('SIGTERM');
    const killer = setTimeout(() => proc.kill('SIGKILL'), 6000);
    try {
      await done;
    } finally {
      clearTimeout(killer);
    }
  }

  start();
  schedulePass();
  checkCopilot();

  return {
    async stop() {
      stopped = true;
      clearTimeout(timer);
      clearTimeout(passTimer);
      clearTimeout(copilotTimer);
      // All stop at the same time; the mailroom's standard input stays open
      // until it ends, so a delivery that is under way still gets the answers
      // to its open and close requests.
      await Promise.all([stopChild(pass, passEnded), stopChild(child, exited), stopChild(copilot, copilotEnded)]);
    },
  };
}

// The panel in Orca's right sidebar (src/panel.tsx) asks this worker for what
// it shows (`state`) and for each change (`change`). This worker imports no core
// file, so each request runs bin/panel.js on the Node 26 of node-path, one child
// per request: the request goes on its standard input, the answer comes back as
// one JSON line on its standard output. Without node-path, Heyfleet is not set
// up for Orca. A child that takes longer than timeoutMs is killed.
export function panelHandlers({
  home = os.homedir(),
  panelScript = path.join(HERE, 'bin', 'panel.js'),
  spawn = spawnChild,
  timeoutMs = 60_000,
} = {}) {
  const ask = (request) =>
    new Promise((resolve) => {
      const node = readNodePath(home);
      if (!node) {
        resolve({ setup: false });
        return;
      }
      let proc;
      try {
        proc = spawn(node, [panelScript], { stdio: ['pipe', 'pipe', 'ignore'], cwd: path.dirname(panelScript), env: { ...process.env, HOME: home } });
      } catch (error) {
        resolve({ error: `Heyfleet's panel did not start: ${error?.message ?? error}` });
        return;
      }
      let out = '';
      let done = false;
      const finish = (answer) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(answer);
      };
      const timer = setTimeout(() => {
        proc.kill('SIGKILL');
        finish({ error: "Heyfleet's panel took too long to answer" });
      }, timeoutMs);
      proc.on('error', (error) => finish({ error: `Heyfleet's panel did not start: ${error?.message ?? error}` }));
      proc.stdout.setEncoding('utf8');
      proc.stdout.on('data', (chunk) => {
        out += chunk;
      });
      proc.once('close', () => {
        try {
          finish(JSON.parse(out.trim().split('\n').at(-1)));
        } catch {
          finish({ error: "Heyfleet's panel gave no answer" });
        }
      });
      proc.stdin.on('error', () => {});
      proc.stdin.end(JSON.stringify(request));
    });
  return {
    state: () => ask({ op: 'state' }),
    change: (input) => ask({ op: 'change', input: input ?? null }),
  };
}

let running = null;

export default function activate(orca) {
  running = startWorker({ host: orca.host, log: (line) => orca.log?.(line) });
  const panel = panelHandlers();
  orca.panels?.handle('state', () => panel.state());
  orca.panels?.handle('change', (input) => panel.change(input));
}

export function deactivate() {
  return running?.stop();
}
