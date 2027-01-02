// Tests of the Antigravity plugin layout, manifest,
// MCP config, hooks.json, sidecar launcher, run-node.sh, skill frontmatter,
// core/ copy, `agy plugin validate --strict --json`, and README install notes.
//
// Spec: openspec/specs/harness-plugins/spec.md "One native plugin per harness, no layer
//   on another", "Antigravity plugin in the desktop app only", "A skill that
//   teaches the habit", "Names, not bots".
//
// Time (2027-01-01): no real time decides a result here. A script is waited for
// with no deadline. Where start.sh must not wait, it runs as shipped, and the
// test takes its end or the first line that it writes, whichever comes first.
// Where it waits, it runs as a copy in which each `sleep` is a stand-in that
// ends only when the test lets it, and which says when it begins a round and
// when it waits. The only real time left is the safety limit of a test. A shell
// trace (`sh -x`) is not read: a shell writes a line of it in parts, which mix
// with what its other processes write to the same pipe.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { repoRoot, scratch } from '../../core/helpers/procs.js';
import {
  pluginDir, scriptsDir, sidecarDir, TOOL_NAMES, envWithoutOrca, listTree, hookCommands,
} from './helpers.js';

const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const inside = (dir, file) => {
  const rel = path.relative(dir, file);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
};
const posixOnly = { skip: process.platform === 'win32', timeout: 30_000 };

// Minimal built-in frontmatter parser (Node built-ins only, no third-party yaml).
// Supports single-line scalars and YAML block scalars (>, >-, >+, |, |-, |+).
function parseFrontmatter(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(text);
  assert.ok(match, 'YAML frontmatter between --- lines at the top');
  const fields = {};
  const lines = match[1].split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i];
    const trimmed = rawLine.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;
    const kv = /^([A-Za-z_-]+):\s*(.*)$/.exec(rawLine);
    assert.ok(kv, `valid frontmatter key/value line: ${rawLine}`);
    const [, key, rawVal] = kv;
    assert.ok(!Object.hasOwn(fields, key), `duplicate frontmatter key: ${key}`);
    const block = /^([>|])([-+])?$/.exec(rawVal.trim());
    if (block) {
      const style = block[1];
      const chomp = block[2] ?? '';
      const collected = [];
      let indent = null;
      while (i + 1 < lines.length) {
        const next = lines[i + 1];
        if (next.trim() === '') {
          collected.push('');
          i += 1;
          continue;
        }
        const lead = /^(\s+)/.exec(next);
        if (!lead) break;
        if (indent === null) indent = lead[1].length;
        if (lead[1].length < indent) break;
        collected.push(next.slice(indent));
        i += 1;
      }
      while (chomp !== '+' && collected.length > 0 && collected[collected.length - 1] === '') {
        collected.pop();
      }
      fields[key] = style === '>' ? collected.join(' ').replace(/  +/g, ' ').trim() : collected.join('\n');
    } else if ((rawVal.startsWith('"') && rawVal.endsWith('"')) || (rawVal.startsWith("'") && rawVal.endsWith("'"))) {
      fields[key] = rawVal.startsWith('"') ? JSON.parse(rawVal) : rawVal.slice(1, -1).replaceAll("''", "'");
    } else {
      fields[key] = rawVal;
    }
  }
  return { fields, body: text.slice(match[0].length) };
}

// Starts a program with no deadline, and gives the promise of how it ended,
// once its output is read. One that hangs is stopped by the limit of the test,
// and killed and waited for when the test ends.
function start(t, file, args, options) {
  const child = spawn(file, args, options);
  let stdout = '';
  let stderr = '';
  let error;
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (d) => { stdout += d; });
  child.stderr.on('data', (d) => { stderr += d; });
  child.once('error', (e) => { error = e; });
  const done = new Promise((resolve) => {
    child.once('close', (status, signal) => resolve({ error, status, signal, stdout, stderr }));
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await done;
  });
  child.stdin.end();
  return { child, done };
}

// The shipped start.sh, for a case in which it must not wait. Gives how it
// ended, or the first line that it wrote on stderr, whichever comes first: a
// script that wrongly goes into its wait loop writes its line there, and is
// reported as that, without waiting for its sleep.
function shippedStartSh(t, env) {
  const child = spawn('/bin/sh', ['./start.sh'], {
    cwd: sidecarDir,
    env: envWithoutOrca({ PATH: '/usr/bin:/bin', ...env }),
    stdio: ['ignore', 'ignore', 'pipe'],
    detached: true, // its own process group, so that its sleeper can be ended with it
  });
  // Ends what still runs of it: the script, and a sleeper that it started.
  const endGroup = () => {
    if (child.pid === undefined) return;
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch (error) {
      // None is left (macOS says EPERM while the last one is not yet reaped).
      if (error.code !== 'ESRCH' && error.code !== 'EPERM') throw error;
    }
  };
  let over = false;
  const closed = new Promise((resolve) => child.once('close', () => {
    over = true;
    resolve();
  }));
  t.after(async () => {
    if (!over) endGroup();
    await closed;
  });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  return new Promise((resolve) => {
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
      if (stderr.includes('\n')) resolve({ line: stderr.slice(0, stderr.indexOf('\n')) });
    });
    child.once('error', (error) => resolve({ error }));
    child.once('exit', endGroup); // nothing that it left holds the pipe open
    child.once('close', (code, signal) => resolve({ code, signal, stderr }));
  });
}

// Stands in for `sleep` in the copy of start.sh. It reports on fd 3, which only
// the stand-ins write to, and waits on fd 4 for the test: a line lets it end, as
// its time running out would, and the end of that pipe ends all that are left.
// It says `signalled` when it was stopped before that. It keeps off the
// script's own output.
const SLEEPER = `#!/bin/sh
exec 2>/dev/null 5>&-
trap 'echo "signalled $$" >&3; exit 0' TERM
echo "ready $$" >&3
read -r line <&4
echo "released $$" >&3
`;

// start.sh with its sleeps swapped for the stand-in, and two kinds of line
// added: one when a round of its loop begins, and one from each `wait`, which
// names what it waits for. Both go to fd 5, a copy of the script's own stderr,
// so they are in one order with the lines that the script writes itself. Each
// change is made where it is asserted to be.
function markedStartSh() {
  const source = fs.readFileSync(path.join(sidecarDir, 'start.sh'), 'utf8');
  assert.ok(source.startsWith('#!/bin/sh\n'), 'set-up: start.sh begins with its shebang line');
  let sleeps = 0;
  let loops = 0;
  const text = source
    .replace('#!/bin/sh\n', () => '#!/bin/sh\nexec 5>&2\nwait() { echo "heyfleet-test: waiting $1" >&5; command wait "$@"; }\n')
    .replace(/^([ \t]*)(?:\/bin\/|\/usr\/bin\/)?sleep (\d+) &$/gm, (line, indent, seconds) => {
      sleeps += 1;
      return `${indent}"$HF_SLEEPER" ${seconds} &`;
    })
    .replace(/^while :; do$/gm, (line) => {
      loops += 1;
      return `${line}\n  echo "heyfleet-test: round" >&5`;
    });
  assert.equal(sleeps, 3, 'set-up: the three sleep commands of start.sh are swapped');
  assert.equal(loops, 1, 'set-up: the one loop of start.sh is marked');
  return text;
}

// Runs that copy in the sidecar's folder, so that ./main.js is the same file.
// next() reads what it does up to the next thing: it waits for a new sleeper,
// or it ends. A script that goes round without waiting, or that waits again for
// a sleeper that has had its turn, is reported as that, so a test asserts on it
// instead of hanging.
function startSh(t, s, env) {
  const dir = fs.mkdtempSync(path.join(s.dir, 'sh-'));
  const sleeper = path.join(dir, 'sleeper');
  fs.writeFileSync(sleeper, SLEEPER);
  fs.chmodSync(sleeper, 0o755);
  const copy = path.join(dir, 'start.sh');
  fs.writeFileSync(copy, markedStartSh());
  const child = spawn('/bin/sh', [copy], {
    cwd: sidecarDir,
    env: envWithoutOrca({ PATH: '/usr/bin:/bin', HF_SLEEPER: sleeper, ...env }),
    stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'],
  });

  const queue = []; // what came from the script and its sleepers, not read yet
  let wake = null;
  const push = (from, line) => {
    queue.push({ from, line });
    wake?.();
  };
  readline.createInterface({ input: child.stderr }).on('line', (line) => push('script', line));
  readline.createInterface({ input: child.stdio[3] }).on('line', (line) => push('sleeper', line));
  child.stdio[4].on('error', () => {}); // nothing reads it once all have ended
  let how = null;
  child.once('error', (error) => {
    how = { code: null, signal: null, error };
    push('end');
  });
  child.once('exit', (code, sig) => {
    how = { code, signal: sig };
    push('end');
  });
  // Also every sleeper has ended then: each holds the report pipe while it runs.
  const closed = new Promise((resolve) => child.once('close', resolve));

  const said = []; // the lines that the script itself wrote
  const ready = new Set(); // sleepers that can be stopped
  const fates = new Map(); // sleeper -> 'released' or 'signalled'
  const handed = new Set(); // sleepers that the test was told of
  let rounds = 0;
  let waits = 0;
  let waitsFor = null; // what the last wait names, until it is handled

  function note({ from, line }) {
    if (from === 'sleeper') {
      const [what, pid] = line.split(' ');
      if (what === 'ready') ready.add(Number(pid));
      else fates.set(Number(pid), what);
      return;
    }
    const wait = /^heyfleet-test: waiting (\d+)$/.exec(line);
    if (wait) {
      waits += 1;
      waitsFor = Number(wait[1]);
    } else if (line === 'heyfleet-test: round') {
      rounds += 1;
    } else {
      said.push(line);
    }
  }

  async function next() {
    for (;;) {
      while (queue.length === 0) await new Promise((resolve) => { wake = resolve; });
      const event = queue.shift();
      if (event.from === 'end') {
        child.stdio[4].end(); // a sleeper that is left ends now, and says so
        await closed;
        queue.splice(0).forEach(note);
        return { type: 'exit', ...how };
      }
      note(event);
      // Each round waits once.
      if (rounds > waits + 1) return { type: 'goes on without waiting' };
      if (handed.has(waitsFor)) return { type: 'waits again for a sleeper that has had its turn' };
      // A round is there once the script waits and its sleeper can be stopped.
      if (ready.has(waitsFor)) {
        const pid = waitsFor;
        handed.add(pid);
        waitsFor = null;
        return { type: 'wait', pid };
      }
    }
  }

  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    child.stdio[4].end();
    await closed;
  });

  return {
    child,
    said,
    next,
    // How a sleeper ended; undefined when it was killed before it could say.
    fate: (pid) => fates.get(pid),
    // Lets the sleeper that the script waits for end.
    endSleep: () => child.stdio[4].write('go\n'),
    // Asks the script to stop while it waits.
    stop: () => child.kill('SIGTERM'),
  };
}

test('plugin.json has name heyfleet, semver version, description, and no variables or permissions', () => {
  const manifest = readJson(path.join(pluginDir, 'plugin.json'));
  assert.equal(manifest.name, 'heyfleet');
  assert.equal(typeof manifest.version, 'string');
  assert.match(manifest.version, /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/, `semver version: ${manifest.version}`);
  assert.equal(typeof manifest.description, 'string');
  assert.ok(manifest.description.trim().length > 0, 'non-empty description');
  assert.equal(manifest.variables, undefined, 'no variables field (starts enabled)');
  assert.equal(manifest.permissions, undefined, 'no permissions field (starts enabled)');
});

test('mcp_config.json defines server heyfleet with ${PLUGIN_ROOT} args and full eager names <= 64 chars', () => {
  const manifest = readJson(path.join(pluginDir, 'plugin.json'));
  const mcp = readJson(path.join(pluginDir, 'mcp_config.json'));
  const servers = mcp.mcpServers ?? {};
  assert.deepEqual(Object.keys(servers), ['heyfleet'], 'single server named heyfleet');
  const entry = servers.heyfleet;
  assert.equal(entry.command, '/bin/sh');
  assert.ok(Array.isArray(entry.args) && entry.args.length >= 2, 'args list');
  assert.deepEqual(entry.args, ['${PLUGIN_ROOT}/scripts/run-node.sh', '${PLUGIN_ROOT}/scripts/server.js']);
  for (const arg of entry.args) {
    assert.ok(arg.startsWith('${PLUGIN_ROOT}/'), `uses \${PLUGIN_ROOT}: ${arg}`);
    const resolved = path.resolve(pluginDir, arg.slice('${PLUGIN_ROOT}/'.length));
    assert.ok(inside(pluginDir, resolved), `${arg} inside plugin`);
    assert.ok(fs.statSync(resolved).isFile(), `${arg} exists`);
  }
  for (const tool of TOOL_NAMES) {
    const eager = `mcp_${manifest.name}_heyfleet_${tool}`;
    assert.ok(eager.length <= 64, `${eager} (${eager.length} chars) <= 64`);
  }
});

test('root hooks.json defines SessionStart, PreInvocation, and PreToolUse (matcher call_mcp_tool|mcp_.*) with existing scripts', () => {
  const hooks = readJson(path.join(pluginDir, 'hooks.json'));

  const sessionEntries = hooks['heyfleet-session']?.SessionStart;
  const sessionCmds = hookCommands(sessionEntries);
  assert.equal(sessionCmds.length, 1, 'one SessionStart command hook');
  assert.equal(sessionCmds[0].timeout, 10);
  assert.ok(sessionCmds[0].command.includes('./scripts/run-node.sh'), sessionCmds[0].command);
  assert.ok(sessionCmds[0].command.includes('./hooks/session-start.js'), sessionCmds[0].command);

  const preInvEntries = hooks['heyfleet-hint']?.PreInvocation;
  const preInvCmds = hookCommands(preInvEntries);
  assert.equal(preInvCmds.length, 1, 'one PreInvocation command hook');
  assert.equal(preInvCmds[0].timeout, 10);
  assert.ok(preInvCmds[0].command.includes('./scripts/run-node.sh'), preInvCmds[0].command);
  assert.ok(preInvCmds[0].command.includes('./hooks/pre-invocation.js'), preInvCmds[0].command);

  const preToolGroups = hooks['heyfleet-ticket']?.PreToolUse;
  assert.ok(Array.isArray(preToolGroups) && preToolGroups.length === 1, 'one PreToolUse matcher group');
  assert.equal(preToolGroups[0].matcher, 'call_mcp_tool|mcp_.*');
  const matcher = new RegExp(`^(?:${preToolGroups[0].matcher})$`);
  for (const match of ['call_mcp_tool', 'mcp_heyfleet_heyfleet_whoami', 'mcp_heyfleet_heyfleet_send', 'mcp_heyfleet_heyfleet_inbox']) {
    assert.ok(matcher.test(match), `matcher matches ${match}`);
  }
  assert.ok(!matcher.test('run_command'), 'matcher does not match non-MCP tool');
  const preToolCmds = hookCommands(preToolGroups);
  assert.equal(preToolCmds.length, 1, 'one PreToolUse command hook');
  assert.equal(preToolCmds[0].timeout, 10);
  assert.ok(preToolCmds[0].command.includes('./scripts/run-node.sh'), preToolCmds[0].command);
  assert.ok(preToolCmds[0].command.includes('./hooks/pre-tool-use.js'), preToolCmds[0].command);

  for (const rel of ['scripts/run-node.sh', 'hooks/session-start.js', 'hooks/pre-invocation.js', 'hooks/pre-tool-use.js']) {
    const abs = path.resolve(pluginDir, rel);
    assert.ok(inside(pluginDir, abs), `${rel} inside plugin`);
    assert.ok(fs.statSync(abs).isFile(), `${rel} exists`);
  }
});

test('sidecars/mailroom/sidecar.json and start.sh exist with restart_policy always and executable launcher', () => {
  const sidecar = readJson(path.join(sidecarDir, 'sidecar.json'));
  assert.equal(sidecar.command, '/bin/sh');
  assert.deepEqual(sidecar.args, ['./start.sh']);
  assert.equal(sidecar.restart_policy, 'always');
  assert.equal(sidecar.arguments, undefined, 'no arguments field');
  assert.equal(sidecar.permissions, undefined, 'no permissions field');

  const startSh = path.join(sidecarDir, 'start.sh');
  assert.ok(fs.statSync(startSh).isFile(), 'start.sh exists');
  assert.ok(fs.statSync(path.join(sidecarDir, 'main.js')).isFile(), 'main.js exists');
  if (process.platform !== 'win32') fs.accessSync(startSh, fs.constants.X_OK);
});

test('sidecars/mailroom/start.sh uses recorded node-path and prepends gcloud-dir to PATH', posixOnly, async (t) => {
  assert.ok(fs.existsSync(path.join(sidecarDir, 'start.sh')), 'sidecars/mailroom/start.sh exists');
  const s = scratch(t, 'issue31-start-');
  const home = path.join(s.dir, 'home');
  const agyDir = path.join(home, '.heyfleet', 'antigravity');
  const fakeGcloudDir = path.join(s.dir, 'gcloud-bin');
  const fakeNodeDir = path.join(s.dir, 'node-bin');
  fs.mkdirSync(agyDir, { recursive: true });
  fs.mkdirSync(fakeGcloudDir, { recursive: true });
  fs.mkdirSync(fakeNodeDir, { recursive: true });

  const captured = path.join(s.dir, 'captured.txt');
  const fakeNode = path.join(fakeNodeDir, 'node');
  fs.writeFileSync(
    fakeNode,
    `#!/bin/sh\nprintf 'ARG1=%s\\nPATH=%s\\n' "$1" "$PATH" > "${captured}"\nexit 0\n`,
  );
  fs.chmodSync(fakeNode, 0o755);
  fs.writeFileSync(path.join(agyDir, 'node-path'), `${fakeNode}\n`);
  fs.writeFileSync(path.join(agyDir, 'gcloud-dir'), `${fakeGcloudDir}\n`);

  const end = await shippedStartSh(t, { HOME: home });
  assert.equal(end.line, undefined, `runs the recorded node at once, with no line of its own: ${end.line}`);
  assert.equal(end.error, undefined, end.error?.message);
  assert.equal(end.code, 0, `exit 0; stderr: ${end.stderr}`);
  assert.equal(end.stderr, '', 'nothing on stderr');
  assert.ok(fs.existsSync(captured), 'recorded node-path was executed');
  const out = fs.readFileSync(captured, 'utf8');
  assert.match(out, /ARG1=\.?\/?.*main\.js\n/, `runs main.js: ${out}`);
  const pathLine = out.split('\n').find((l) => l.startsWith('PATH=')) ?? '';
  assert.ok(
    pathLine.slice('PATH='.length).startsWith(`${fakeGcloudDir}:`),
    `gcloud-dir prepended to PATH: ${pathLine}`,
  );
});

test('sidecars/mailroom/start.sh waits without restart-looping when not set up, logs one line, and stops cleanly on SIGTERM', posixOnly, async (t) => {
  assert.ok(fs.existsSync(path.join(sidecarDir, 'start.sh')), 'sidecars/mailroom/start.sh exists');
  const s = scratch(t, 'issue31-start-wait-');
  const home = path.join(s.dir, 'home');
  fs.mkdirSync(home);

  const run = startSh(t, s, { HOME: home });
  // Three waits: each time the test ends the sleeper, and the script goes round
  // again and waits again, with the one line that it logged at the start.
  let sleeper = null;
  for (let round = 1; round <= 3; round += 1) {
    if (round > 1) run.endSleep();
    const event = await run.next();
    assert.equal(event.type, 'wait', `round ${round}: still waiting (not exiting in a restart loop)`);
    assert.equal(run.child.exitCode, null, 'still waiting (not exiting in a restart loop)');
    assert.equal(run.said.length, 1, `exactly one log line while waiting: ${JSON.stringify(run.said)}`);
    sleeper = event.pid;
  }
  assert.deepEqual(listTree(home), [], 'nothing created under home');

  run.stop();
  const end = await run.next();
  assert.equal(end.type, 'exit', 'SIGTERM ends the script: it waits no more');
  assert.equal(end.signal, null, `handled SIGTERM cleanly (got signal ${end.signal})`);
  assert.equal(end.code, 0, `exit 0 on SIGTERM; stderr: ${run.said.join('\n')}`);
  assert.equal(run.said.length, 1, `exactly one log line in all: ${JSON.stringify(run.said)}`);
  assert.notEqual(run.fate(sleeper), 'released', 'the stop ends the sleeper that it waits for, and does not leave it running');
});

test('sidecars/mailroom/start.sh stays off under ORCA_* without running node-path or creating anything', posixOnly, async (t) => {
  assert.ok(fs.existsSync(path.join(sidecarDir, 'start.sh')), 'sidecars/mailroom/start.sh exists');
  const s = scratch(t, 'issue31-start-orca-');
  const bareHome = path.join(s.dir, 'bare-home');
  const setHome = path.join(s.dir, 'set-home');
  const agyDir = path.join(setHome, '.heyfleet', 'antigravity');
  fs.mkdirSync(bareHome);
  fs.mkdirSync(agyDir, { recursive: true });

  const ranMarker = path.join(s.dir, 'node-ran');
  const fakeNode = path.join(s.dir, 'fake-node');
  fs.writeFileSync(fakeNode, `#!/bin/sh\ntouch "${ranMarker}"\nexit 0\n`);
  fs.chmodSync(fakeNode, 0o755);
  fs.writeFileSync(path.join(agyDir, 'node-path'), `${fakeNode}\n`);

  for (const [label, home, orcaVar] of [
    ['bare home + ORCA_PANE_KEY', bareHome, { ORCA_PANE_KEY: 'pane-1' }],
    ['configured home + ORCA_AGENT_SESSION_ID', setHome, { ORCA_AGENT_SESSION_ID: 'sess-1' }],
  ]) {
    const end = await shippedStartSh(t, { HOME: home, ...orcaVar });
    assert.equal(end.line, undefined, `${label}: stays off and ends by itself, with no wait: ${end.line}`);
    assert.equal(end.error, undefined, end.error?.message);
    assert.equal(end.code, 0, `${label}: clean exit 0`);
    assert.equal(end.stderr, '', `${label}: nothing on stderr`);
  }

  assert.equal(fs.existsSync(ranMarker), false, 'recorded node-path was never executed under ORCA_*');
  assert.deepEqual(listTree(bareHome), [], 'nothing created under bare home');
});

test('scripts/run-node.sh is executable, checks recorded node-path first, falls back to PATH, and uses exec', posixOnly, async (t) => {
  const runNode = path.join(scriptsDir, 'run-node.sh');
  assert.ok(fs.statSync(runNode).isFile(), 'run-node.sh exists');
  fs.accessSync(runNode, fs.constants.X_OK);

  const s = scratch(t, 'issue31-runnode-');
  const home = path.join(s.dir, 'home');
  const agyDir = path.join(home, '.heyfleet', 'antigravity');
  fs.mkdirSync(agyDir, { recursive: true });

  // 1) Recorded node-path wins over node on PATH.
  const recorded = path.join(s.dir, 'recorded-node');
  fs.writeFileSync(
    recorded,
    [
      '#!/bin/sh',
      'if [ "$1" = "-v" ] || [ "$1" = "--version" ]; then echo "v26.99.0"; exit 0; fi',
      `if [ "$1" = "-p" ] || [ "$1" = "-e" ]; then exec "${process.execPath}" "$@"; fi`,
      'printf "RECORDED:%s\\n" "$*"',
      'exit 0',
    ].join('\n') + '\n',
  );
  fs.chmodSync(recorded, 0o755);
  fs.writeFileSync(path.join(agyDir, 'node-path'), `${recorded}\n`);

  const scriptFile = path.join(s.dir, 'echo-pid.js');
  fs.writeFileSync(scriptFile, 'process.stdout.write(String(process.pid));\n');

  const first = await start(t, '/bin/sh', [runNode, scriptFile, 'argA'], {
    env: envWithoutOrca({ HOME: home, PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin` }),
  }).done;
  assert.equal(first.status, 0, first.stderr);
  assert.equal(first.stdout.trim(), `RECORDED:${scriptFile} argA`, 'used recorded node-path first');

  // 2) Without node-path, falls back to PATH and preserves PID via exec.
  const bareHome = path.join(s.dir, 'bare-home');
  fs.mkdirSync(bareHome);
  const fallback = start(t, '/bin/sh', [runNode, scriptFile], {
    env: envWithoutOrca({ HOME: bareHome, PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin` }),
  });
  const second = await fallback.done;
  assert.equal(second.status, 0, second.stderr);
  assert.equal(Number(second.stdout.trim()), fallback.child.pid, 'exec preserves the spawned process PID');
});

test('skills/heyfleet/SKILL.md has valid frontmatter (name heyfleet, description) and explains whoami and reply_to', () => {
  const text = fs.readFileSync(path.join(pluginDir, 'skills', 'heyfleet', 'SKILL.md'), 'utf8');
  const { fields, body } = parseFrontmatter(text);
  assert.equal(fields.name, 'heyfleet');
  assert.equal(typeof fields.description, 'string');
  assert.ok(fields.description.length > 0, 'non-empty description');
  assert.ok(body.trim().length > 0, 'non-empty body');
  assert.match(body, /reply_to/, 'skill explains temporary chat reply_to');
  assert.match(body, /whoami/, 'skill explains whoami');
});

test('agy plugin validate --strict --json passes with 0 errors and 0 warnings', { timeout: 60_000 }, async (t) => {
  const probe = await start(t, 'agy', ['--version']).done;
  if (probe.error?.code === 'ENOENT') {
    t.skip('agy CLI not installed on PATH');
    return;
  }
  const res = await start(t, 'agy', ['plugin', 'validate', pluginDir, '--strict', '--json']).done;
  assert.equal(res.error, undefined, res.error?.message);
  assert.equal(res.status, 0, `agy plugin validate failed (exit ${res.status}):\nstdout: ${res.stdout}\nstderr: ${res.stderr}`);
  const report = JSON.parse(res.stdout);
  assert.equal(report.name, 'heyfleet');
  const bad = (report.findings ?? []).filter((f) => f.severity === 'error' || f.severity === 'warning');
  assert.deepEqual(bad, [], `no errors or warnings: ${JSON.stringify(bad)}`);
  assert.equal(report.components?.mcpServers, 1, '1 MCP server');
  assert.equal(report.components?.sidecars, 1, '1 sidecar');
  assert.equal(report.components?.skills, 1, '1 skill');
  assert.ok((report.components?.hooks ?? 0) >= 3, `at least 3 hooks: ${JSON.stringify(report.components)}`);
});

test('plugins/antigravity/README.md documents auto_approve on the 3 tools, friends grant/undo, and no cleanup of test plugins', () => {
  const readme = fs.readFileSync(path.join(pluginDir, 'README.md'), 'utf8');
  assert.ok(readme.trim().length > 0, 'non-empty README');
  assert.match(readme, /auto[_ -]?approv/i, 'mentions auto_approve for the 3 tools');
  for (const tool of ['whoami', 'send', 'inbox', 'friends']) {
    assert.ok(readme.includes(tool), `README mentions ${tool}`);
  }
  assert.ok(readme.includes('mcp(heyfleet_heyfleet/friends)'), 'README shows friends grant to remove');
  assert.ok(readme.includes('~/.gemini/config/config.json'), 'README names ~/.gemini/config/config.json');
  assert.ok(!readme.includes('heyfleet-spike'), 'README does not include cleanup of a leftover test plugin');
  assert.ok(!readme.includes('heyfleet-caller-spike'), 'README does not include cleanup of a leftover test plugin for the calling chat');
});
