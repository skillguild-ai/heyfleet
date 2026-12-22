// Tests for issue 31 (task 22.1, 22.4): Antigravity plugin layout, manifest,
// MCP config, hooks.json, sidecar launcher, run-node.sh, skill frontmatter,
// core/ copy, `agy plugin validate --strict --json`, and README install notes.
//
// Requirement: issue-31.md (22.1, 22.4) & interface.md section 1.
// Spec: specs/harness-plugins/spec.md "One native plugin per harness, no layer
//   on another", "Antigravity plugin in the desktop app only", "A skill that
//   teaches the habit", "A chat with no identity is asked once", "Names, not bots".

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { repoRoot, scratch, sleep, waitFor } from '../../core/helpers/procs.js';
import {
  pluginDir, scriptsDir, sidecarDir, TOOL_NAMES, envWithoutOrca, listTree, within, hookCommands,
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

test('22.1 plugin.json has name agent-msg, semver version, description, and no variables or permissions', () => {
  const manifest = readJson(path.join(pluginDir, 'plugin.json'));
  assert.equal(manifest.name, 'agent-msg');
  assert.equal(typeof manifest.version, 'string');
  assert.match(manifest.version, /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/, `semver version: ${manifest.version}`);
  assert.equal(typeof manifest.description, 'string');
  assert.ok(manifest.description.trim().length > 0, 'non-empty description');
  assert.equal(manifest.variables, undefined, 'no variables field (starts enabled)');
  assert.equal(manifest.permissions, undefined, 'no permissions field (starts enabled)');
});

test('22.1 mcp_config.json defines server msg with ${PLUGIN_ROOT} args and full eager names <= 64 chars', () => {
  const manifest = readJson(path.join(pluginDir, 'plugin.json'));
  const mcp = readJson(path.join(pluginDir, 'mcp_config.json'));
  const servers = mcp.mcpServers ?? {};
  assert.deepEqual(Object.keys(servers), ['msg'], 'single server named msg');
  const entry = servers.msg;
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
    const eager = `mcp_${manifest.name}_msg_${tool}`;
    assert.ok(eager.length <= 64, `${eager} (${eager.length} chars) <= 64`);
  }
});

test('22.1 root hooks.json defines SessionStart, PreInvocation, and PreToolUse (matcher call_mcp_tool|mcp_.*) with existing scripts', () => {
  const hooks = readJson(path.join(pluginDir, 'hooks.json'));

  const sessionEntries = hooks['agent-msg-session']?.SessionStart;
  const sessionCmds = hookCommands(sessionEntries);
  assert.equal(sessionCmds.length, 1, 'one SessionStart command hook');
  assert.equal(sessionCmds[0].timeout, 10);
  assert.ok(sessionCmds[0].command.includes('./scripts/run-node.sh'), sessionCmds[0].command);
  assert.ok(sessionCmds[0].command.includes('./hooks/session-start.js'), sessionCmds[0].command);

  const preInvEntries = hooks['agent-msg-hint']?.PreInvocation;
  const preInvCmds = hookCommands(preInvEntries);
  assert.equal(preInvCmds.length, 1, 'one PreInvocation command hook');
  assert.equal(preInvCmds[0].timeout, 10);
  assert.ok(preInvCmds[0].command.includes('./scripts/run-node.sh'), preInvCmds[0].command);
  assert.ok(preInvCmds[0].command.includes('./hooks/pre-invocation.js'), preInvCmds[0].command);

  const preToolGroups = hooks['agent-msg-ticket']?.PreToolUse;
  assert.ok(Array.isArray(preToolGroups) && preToolGroups.length === 1, 'one PreToolUse matcher group');
  assert.equal(preToolGroups[0].matcher, 'call_mcp_tool|mcp_.*');
  const matcher = new RegExp(`^(?:${preToolGroups[0].matcher})$`);
  for (const match of ['call_mcp_tool', 'mcp_agent-msg_msg_whoami', 'mcp_agent-msg_msg_send', 'mcp_agent-msg_msg_inbox']) {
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

test('22.1 sidecars/mailroom/sidecar.json and start.sh exist with restart_policy always and executable launcher', () => {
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

test('22.1 sidecars/mailroom/start.sh uses recorded node-path and prepends gcloud-dir to PATH', posixOnly, async (t) => {
  assert.ok(fs.existsSync(path.join(sidecarDir, 'start.sh')), 'sidecars/mailroom/start.sh exists');
  const s = scratch(t, 'issue31-start-');
  const home = path.join(s.dir, 'home');
  const agyDir = path.join(home, '.agent-msg', 'antigravity');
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

  const res = spawnSync('/bin/sh', ['./start.sh'], {
    cwd: sidecarDir,
    env: envWithoutOrca({ HOME: home, PATH: '/usr/bin:/bin' }),
    encoding: 'utf8',
    timeout: 10_000,
  });
  assert.equal(res.error, undefined, res.error?.message);
  assert.equal(res.status, 0, `exit 0; stderr: ${res.stderr}`);
  assert.ok(fs.existsSync(captured), 'recorded node-path was executed');
  const out = fs.readFileSync(captured, 'utf8');
  assert.match(out, /ARG1=\.?\/?.*main\.js\n/, `runs main.js: ${out}`);
  const pathLine = out.split('\n').find((l) => l.startsWith('PATH=')) ?? '';
  assert.ok(
    pathLine.slice('PATH='.length).startsWith(`${fakeGcloudDir}:`),
    `gcloud-dir prepended to PATH: ${pathLine}`,
  );
});

test('22.1 sidecars/mailroom/start.sh waits without restart-looping when not set up, logs one line, and stops cleanly on SIGTERM', posixOnly, async (t) => {
  assert.ok(fs.existsSync(path.join(sidecarDir, 'start.sh')), 'sidecars/mailroom/start.sh exists');
  const s = scratch(t, 'issue31-start-wait-');
  const home = path.join(s.dir, 'home');
  fs.mkdirSync(home);

  const child = spawn('/bin/sh', ['./start.sh'], {
    cwd: sidecarDir,
    env: envWithoutOrca({ HOME: home, PATH: '/usr/bin:/bin' }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (d) => { stderr += d; });
  const exited = new Promise((resolve) => {
    child.once('exit', (code, signal) => resolve({ code, signal }));
    child.once('error', (error) => resolve({ code: null, signal: null, error }));
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
  });

  await waitFor(() => stderr.includes('\n'), { timeoutMs: 5000, what: 'one log line on stderr' });
  await sleep(300);
  assert.equal(child.exitCode, null, 'still waiting (not exiting in a restart loop)');
  const lines = stderr.trim().split('\n').filter(Boolean);
  assert.equal(lines.length, 1, `exactly one log line while waiting: ${JSON.stringify(lines)}`);
  assert.deepEqual(listTree(home), [], 'nothing created under home');

  child.kill('SIGTERM');
  const { code, signal } = await within(exited, 5000, 'start.sh to exit on SIGTERM');
  assert.equal(signal, null, `handled SIGTERM cleanly (got signal ${signal})`);
  assert.equal(code, 0, `exit 0 on SIGTERM; stderr: ${stderr}`);
});

test('22.1 sidecars/mailroom/start.sh stays off under ORCA_* without running node-path or creating anything', posixOnly, async (t) => {
  assert.ok(fs.existsSync(path.join(sidecarDir, 'start.sh')), 'sidecars/mailroom/start.sh exists');
  const s = scratch(t, 'issue31-start-orca-');
  const bareHome = path.join(s.dir, 'bare-home');
  const setHome = path.join(s.dir, 'set-home');
  const agyDir = path.join(setHome, '.agent-msg', 'antigravity');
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
    const child = spawn('/bin/sh', ['./start.sh'], {
      cwd: sidecarDir,
      env: envWithoutOrca({ HOME: home, PATH: '/usr/bin:/bin', ...orcaVar }),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const exited = new Promise((resolve) => {
      child.once('exit', (code, signal) => resolve({ code, signal }));
      child.once('error', (error) => resolve({ code: null, signal: null, error }));
    });
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await exited;
    });
    await Promise.race([exited, sleep(300)]);
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    const { code } = await within(exited, 5000, `${label}: exit`);
    assert.equal(code, 0, `${label}: clean exit 0`);
  }

  assert.equal(fs.existsSync(ranMarker), false, 'recorded node-path was never executed under ORCA_*');
  assert.deepEqual(listTree(bareHome), [], 'nothing created under bare home');
});

test('22.1 scripts/run-node.sh is executable, checks recorded node-path first, falls back to PATH, and uses exec', posixOnly, async (t) => {
  const runNode = path.join(scriptsDir, 'run-node.sh');
  assert.ok(fs.statSync(runNode).isFile(), 'run-node.sh exists');
  fs.accessSync(runNode, fs.constants.X_OK);

  const s = scratch(t, 'issue31-runnode-');
  const home = path.join(s.dir, 'home');
  const agyDir = path.join(home, '.agent-msg', 'antigravity');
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

  const first = spawnSync('/bin/sh', [runNode, scriptFile, 'argA'], {
    env: envWithoutOrca({ HOME: home, PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin` }),
    encoding: 'utf8',
    timeout: 10_000,
  });
  assert.equal(first.status, 0, first.stderr);
  assert.equal(first.stdout.trim(), `RECORDED:${scriptFile} argA`, 'used recorded node-path first');

  // 2) Without node-path, falls back to PATH and preserves PID via exec.
  const bareHome = path.join(s.dir, 'bare-home');
  fs.mkdirSync(bareHome);
  const child = spawn('/bin/sh', [runNode, scriptFile], {
    env: envWithoutOrca({ HOME: bareHome, PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin` }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  let err = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { err += d; });
  const done = new Promise((resolve) => child.once('exit', (code) => resolve(code)));
  assert.equal(await within(done, 10_000, 'run-node.sh fallback'), 0, err);
  assert.equal(Number(out.trim()), child.pid, 'exec preserves the spawned process PID');
});

test('22.1 skills/agent-msg/SKILL.md has valid frontmatter (name agent-msg, description) and task 29 content without Bot Father', () => {
  const text = fs.readFileSync(path.join(pluginDir, 'skills', 'agent-msg', 'SKILL.md'), 'utf8');
  const { fields, body } = parseFrontmatter(text);
  assert.equal(fields.name, 'agent-msg');
  assert.equal(typeof fields.description, 'string');
  assert.ok(fields.description.length > 0, 'non-empty description');
  assert.ok(body.trim().length > 0, 'non-empty body');
  assert.ok(!/bot\s*father/i.test(text), 'skill does not mention Bot Father');
  assert.match(body, /reply_to/, 'skill explains temporary chat reply_to');
  assert.match(body, /whoami/, 'skill explains whoami');
});

test('22.1 plugins/antigravity/core/ matches repo core/ byte-for-byte', () => {
  const srcCore = path.join(repoRoot, 'core');
  const dstCore = path.join(pluginDir, 'core');
  assert.ok(fs.statSync(dstCore).isDirectory(), 'plugins/antigravity/core/ exists');
  const srcEntries = listTree(srcCore);
  const dstEntries = listTree(dstCore);
  assert.deepEqual(dstEntries, srcEntries, 'exact same file tree as core/');
  for (const rel of srcEntries) {
    const s = path.join(srcCore, rel);
    const d = path.join(dstCore, rel);
    if (fs.statSync(s).isFile()) {
      assert.deepEqual(fs.readFileSync(d), fs.readFileSync(s), `byte-identical: core/${rel}`);
    }
  }
});

test('22.1 agy plugin validate --strict --json passes with 0 errors and 0 warnings', (t) => {
  const probe = spawnSync('agy', ['--version'], { encoding: 'utf8', timeout: 5000 });
  if (probe.error?.code === 'ENOENT') {
    t.skip('agy CLI not installed on PATH');
    return;
  }
  const res = spawnSync('agy', ['plugin', 'validate', pluginDir, '--strict', '--json'], {
    encoding: 'utf8',
    timeout: 15_000,
  });
  assert.equal(res.error, undefined, res.error?.message);
  assert.equal(res.status, 0, `agy plugin validate failed (exit ${res.status}):\nstdout: ${res.stdout}\nstderr: ${res.stderr}`);
  const report = JSON.parse(res.stdout);
  assert.equal(report.name, 'agent-msg');
  const bad = (report.findings ?? []).filter((f) => f.severity === 'error' || f.severity === 'warning');
  assert.deepEqual(bad, [], `no errors or warnings: ${JSON.stringify(bad)}`);
  assert.equal(report.components?.mcpServers, 1, '1 MCP server');
  assert.equal(report.components?.sidecars, 1, '1 sidecar');
  assert.equal(report.components?.skills, 1, '1 skill');
  assert.ok((report.components?.hooks ?? 0) >= 3, `at least 3 hooks: ${JSON.stringify(report.components)}`);
});

test('22.4 plugins/antigravity/README.md documents auto_approve on the 3 tools, friends grant/undo, and no spike 21/30 cleanup', () => {
  const readme = fs.readFileSync(path.join(pluginDir, 'README.md'), 'utf8');
  assert.ok(readme.trim().length > 0, 'non-empty README');
  assert.match(readme, /auto[_ -]?approv/i, 'mentions auto_approve for the 3 tools');
  for (const tool of ['whoami', 'send', 'inbox', 'friends']) {
    assert.ok(readme.includes(tool), `README mentions ${tool}`);
  }
  assert.ok(readme.includes('mcp(agent-msg_msg/friends)'), 'README shows friends grant to remove');
  assert.ok(readme.includes('~/.gemini/config/config.json'), 'README names ~/.gemini/config/config.json');
  assert.ok(!readme.includes('agent-msg-spike'), 'README does not include spike 21 leftover cleanup');
  assert.ok(!readme.includes('agent-msg-caller-spike'), 'README does not include spike 30 leftover cleanup');
});
