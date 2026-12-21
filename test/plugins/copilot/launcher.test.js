// Tests for issue 86 (task 36.2): GitHub Copilot plugin launcher script
// plugins/copilot/scripts/run-node.sh <script> [args...].
//
// Requirement: work/issue-86-copilot-layout/issue-86.md & interface.md section 5.
// Spec: openspec/changes/add-agent-messaging/design.md ("Copilot plugin":
//   checks ~/.agent-msg/copilot/node-path first, then PATH, /opt/homebrew/bin/node
//   and /usr/local/bin/node for Node >= 26; prepends ~/.agent-msg/copilot/gcloud-dir
//   to PATH when present; uses exec to preserve PID).
//
// Fake `node` binaries are self-contained shell scripts in a scratch folder
// (under <repo>/.tmp, cleaned up automatically). A fake below Node 26 refuses
// to run scripts (exit 97), so a launcher that picks it fails loudly.
// Machine-dependent fallbacks (/opt/homebrew/bin/node, /usr/local/bin/node,
// and exit 127 when no Node 26 exists anywhere on the host) are not tested here.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { repoRoot, scratch } from '../../core/helpers/procs.js';

const LAUNCHER = path.join(repoRoot, 'plugins', 'copilot', 'scripts', 'run-node.sh');
const REAL_NODE = process.execPath;
const REAL_MAJOR = Number(process.versions.node.split('.')[0]);
const posixOnly = { skip: process.platform === 'win32', timeout: 30_000 };

// Creates a fake `node` executable at <dir>/node (or <dir>/<filename>).
// Uses only POSIX builtins + absolute REAL_NODE so it works even with PATH="".
function fakeNode(s, folderName, version, { mark = null, filename = 'node', rawVersionOutput = null } = {}) {
  const dir = path.join(s.dir, folderName);
  fs.mkdirSync(dir, { recursive: true });
  const versionOut = rawVersionOutput ?? `v${version}`;
  const runBody = mark === null
    ? `echo "fake node ${versionOut} was asked to run a script" >&2\nexit 97`
    : `FAKE_MARK=${mark} exec "${REAL_NODE}" "$@"`;
  const script = `#!/bin/sh
case "$1" in
  -v|--version) echo "${versionOut}"; exit 0 ;;
esac
${runBody}
`;
  const file = path.join(dir, filename);
  fs.writeFileSync(file, script);
  fs.chmodSync(file, 0o755);
  return { dir, file };
}

// Writes a Node script that reports args, stdin, stderr, env PATH, PID, Node major, FAKE_MARK, and cwd.
function echoScript(s, folder = 'scripts-elsewhere') {
  const file = path.join(s.dir, folder, 'echo.mjs');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    `let input = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) input += chunk;
if (process.env.STDERR_MSG) process.stderr.write(process.env.STDERR_MSG);
process.stdout.write(JSON.stringify({
  args: process.argv.slice(2),
  input,
  major: Number(process.versions.node.split('.')[0]),
  mark: process.env.FAKE_MARK ?? null,
  path: process.env.PATH ?? null,
  pid: process.pid,
  cwd: process.cwd(),
}));
process.exitCode = Number(process.env.EXIT_WITH ?? 0);
`,
  );
  return file;
}

function copilotConfigDir(home) {
  const dir = path.join(home, '.agent-msg', 'copilot');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function runLauncher(s, {
  viaSh = false,
  home,
  pathEnv,
  args,
  cwd,
  input = '',
  extraEnv = {},
}) {
  const runCwd = cwd ?? path.join(s.dir, 'unrelated-folder');
  fs.mkdirSync(runCwd, { recursive: true });
  const env = { HOME: home, PATH: pathEnv, ...extraEnv };
  const cmd = viaSh ? '/bin/sh' : LAUNCHER;
  const cmdArgs = viaSh ? [LAUNCHER, ...args] : args;
  const result = spawnSync(cmd, cmdArgs, {
    cwd: runCwd,
    env,
    input,
    encoding: 'utf8',
    timeout: 20_000,
  });
  assert.equal(result.error, undefined, `spawn ${cmd}: ${result.error?.message}`);
  return { ...result, cwd: fs.realpathSync(runCwd) };
}

function spawnPidCheck(cmd, args, { cwd, env }) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`timed out waiting for ${cmd} to exit; stderr: ${stderr}`));
    }, 15_000);
    child.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      resolve({ pid: child.pid, code, signal, stdout, stderr });
    });
  });
}

test('36.2 scripts/run-node.sh exists as an executable file', () => {
  assert.ok(fs.statSync(LAUNCHER).isFile(), 'plugins/copilot/scripts/run-node.sh exists');
  if (process.platform !== 'win32') fs.accessSync(LAUNCHER, fs.constants.X_OK);
});

test('36.2 run-node.sh prefers ~/.agent-msg/copilot/node-path over PATH and strips CRLF', posixOnly, (t) => {
  const s = scratch(t, 'issue86-launch-');
  const home = path.join(s.dir, 'home');
  const recorded = fakeNode(s, 'recorded', '26.4.0', { mark: 'recorded', filename: 'custom-node' });
  const onPath = fakeNode(s, 'on-path', '27.0.0', { mark: 'on-path' });
  const script = echoScript(s);

  // Include CRLF and an ignored second line to verify first-line + \r\n stripping.
  fs.writeFileSync(
    path.join(copilotConfigDir(home), 'node-path'),
    `${recorded.file}\r\n${onPath.file}\r\n`,
  );

  for (const viaSh of [false, true]) {
    const r = runLauncher(s, {
      viaSh,
      home,
      pathEnv: `${onPath.dir}:${path.dirname(REAL_NODE)}:/usr/bin:/bin`,
      args: [script, 'ok'],
    });
    assert.equal(r.status, 0, `viaSh=${viaSh}: exit 0; stderr: ${r.stderr}`);
    const out = JSON.parse(r.stdout);
    assert.equal(out.mark, 'recorded', `viaSh=${viaSh}: node-path wins over PATH`);
    assert.deepEqual(out.args, ['ok']);
  }
});

test('36.2 run-node.sh skips invalid, missing, directory, non-executable, non-numeric, or <26 node-path entries and falls through to PATH', posixOnly, (t) => {
  const s = scratch(t, 'issue86-launch-');
  const fallback = fakeNode(s, 'path-fallback', '26.2.0', { mark: 'path-fallback' });
  const script = echoScript(s);

  const existingDir = path.join(s.dir, 'a-directory');
  fs.mkdirSync(existingDir, { recursive: true });

  const nonExec = path.join(s.dir, 'non-exec-node');
  fs.writeFileSync(nonExec, `#!/bin/sh\necho "v26.9.0"\nexit 97\n`);
  fs.chmodSync(nonExec, 0o644);

  const nonNumeric = fakeNode(s, 'non-numeric', '0', { rawVersionOutput: 'not-a-version' });
  const old25 = fakeNode(s, 'old-25', '25.9.9');

  const cases = [
    ['empty file', ''],
    ['CRLF-only file', '\r\n'],
    ['missing path', `${path.join(s.dir, 'does-not-exist', 'node')}\n`],
    ['directory path', `${existingDir}\n`],
    ['non-executable file', `${nonExec}\n`],
    ['non-numeric version', `${nonNumeric.file}\n`],
    ['version below 26', `${old25.file}\n`],
  ];

  for (const [label, content] of cases) {
    const home = path.join(s.dir, `home-${label.replace(/\W+/g, '-')}`);
    fs.writeFileSync(path.join(copilotConfigDir(home), 'node-path'), content);
    const r = runLauncher(s, {
      home,
      pathEnv: `${fallback.dir}:${path.dirname(REAL_NODE)}:/usr/bin:/bin`,
      args: [script],
    });
    assert.equal(r.status, 0, `${label}: exit 0; stderr: ${r.stderr}`);
    assert.equal(JSON.parse(r.stdout).mark, 'path-fallback', `${label}: fell through to PATH`);
  }

  // Empty HOME should also skip node-path cleanly and fall through to PATH.
  const emptyHome = runLauncher(s, {
    home: '',
    pathEnv: `${fallback.dir}:${path.dirname(REAL_NODE)}:/usr/bin:/bin`,
    args: [script],
  });
  assert.equal(emptyHome.status, 0, `empty HOME: exit 0; stderr: ${emptyHome.stderr}`);
  assert.equal(JSON.parse(emptyHome.stdout).mark, 'path-fallback', 'empty HOME fell through to PATH');
});

test('36.2 run-node.sh follows PATH order, skipping non-executable, directory, Node 24 and Node 25, and chooses the first Node >=26 over a later >=27', posixOnly, (t) => {
  assert.ok(REAL_MAJOR >= 26, `set-up: test runs on Node 26+ (got ${process.version})`);
  const s = scratch(t, 'issue86-launch-');
  const home = path.join(s.dir, 'home');
  fs.mkdirSync(home);

  const dirWithSubdirNode = path.join(s.dir, 'dir-node');
  fs.mkdirSync(path.join(dirWithSubdirNode, 'node'), { recursive: true });

  const dirWithNonExec = path.join(s.dir, 'nonexec-node');
  fs.mkdirSync(dirWithNonExec, { recursive: true });
  fs.writeFileSync(path.join(dirWithNonExec, 'node'), '#!/bin/sh\necho v26.0.0\nexit 97\n');
  fs.chmodSync(path.join(dirWithNonExec, 'node'), 0o644);

  const v24 = fakeNode(s, 'node-24', '24.3.0');
  const v25 = fakeNode(s, 'node-25', '25.9.9');
  const first26 = fakeNode(s, 'node-26', '26.0.0', { mark: 'first-26' });
  const second27 = fakeNode(s, 'node-27', '27.1.0', { mark: 'second-27' });
  const script = echoScript(s);

  const r1 = runLauncher(s, {
    home,
    pathEnv: [
      dirWithSubdirNode,
      dirWithNonExec,
      v24.dir,
      v25.dir,
      first26.dir,
      second27.dir,
      path.dirname(REAL_NODE),
      '/usr/bin',
      '/bin',
    ].join(':'),
    args: [script, 'a'],
  });
  assert.equal(r1.status, 0, `first 26: exit 0; stderr: ${r1.stderr}`);
  assert.equal(JSON.parse(r1.stdout).mark, 'first-26', 'picks first Node >= 26 over later 27');

  // Contrast: without first-26, picks second-27.
  const r2 = runLauncher(s, {
    home,
    pathEnv: [dirWithSubdirNode, dirWithNonExec, v24.dir, v25.dir, second27.dir, path.dirname(REAL_NODE), '/usr/bin', '/bin'].join(':'),
    args: [script],
  });
  assert.equal(r2.status, 0, `second 27: exit 0; stderr: ${r2.stderr}`);
  assert.equal(JSON.parse(r2.stdout).mark, 'second-27', 'picks next eligible Node on PATH');

  // Contrast: without fake 26/27, falls through to REAL_NODE.
  const r3 = runLauncher(s, {
    home,
    pathEnv: [v24.dir, v25.dir, path.dirname(REAL_NODE), '/usr/bin', '/bin'].join(':'),
    args: [script],
  });
  assert.equal(r3.status, 0, `real node: exit 0; stderr: ${r3.stderr}`);
  const out3 = JSON.parse(r3.stdout);
  assert.equal(out3.mark, null, 'ran real Node');
  assert.equal(out3.major, REAL_MAJOR);
});

test('36.2 run-node.sh prepends existing ~/.agent-msg/copilot/gcloud-dir to PATH (stripping CRLF) for both non-empty and empty PATH', posixOnly, (t) => {
  const s = scratch(t, 'issue86-launch-');
  const home = path.join(s.dir, 'home');
  const gcloudDir = path.join(s.dir, 'gcloud-sdk-bin');
  fs.mkdirSync(gcloudDir, { recursive: true });
  const script = echoScript(s);

  const cfgDir = copilotConfigDir(home);
  fs.writeFileSync(path.join(cfgDir, 'node-path'), `${REAL_NODE}\n`);
  // Include CRLF and an ignored second line.
  fs.writeFileSync(path.join(cfgDir, 'gcloud-dir'), `${gcloudDir}\r\n/ignored/second-line\r\n`);

  // Non-empty PATH: prepends <gcloud-dir>:<PATH>.
  const basePath = `${path.dirname(REAL_NODE)}:/usr/bin:/bin`;
  const rNonEmpty = runLauncher(s, {
    home,
    pathEnv: basePath,
    args: [script],
  });
  assert.equal(rNonEmpty.status, 0, `non-empty PATH: exit 0; stderr: ${rNonEmpty.stderr}`);
  assert.equal(
    JSON.parse(rNonEmpty.stdout).path,
    `${gcloudDir}:${basePath}`,
    'gcloud-dir prepended ahead of existing PATH',
  );

  // Empty PATH: sets PATH to <gcloud-dir> with no trailing colon.
  const rEmpty = runLauncher(s, {
    viaSh: true,
    home,
    pathEnv: '',
    args: [script],
  });
  assert.equal(rEmpty.status, 0, `empty PATH: exit 0; stderr: ${rEmpty.stderr}`);
  assert.equal(
    JSON.parse(rEmpty.stdout).path,
    gcloudDir,
    'gcloud-dir becomes PATH without trailing colon when PATH was empty',
  );
});

test('36.2 run-node.sh leaves PATH unchanged when gcloud-dir is absent, empty, missing, or a regular file', posixOnly, (t) => {
  const s = scratch(t, 'issue86-launch-');
  const script = echoScript(s);
  const basePath = `${path.dirname(REAL_NODE)}:/usr/bin:/bin`;

  const regularFile = path.join(s.dir, 'not-a-dir');
  fs.writeFileSync(regularFile, 'plain file\n');

  const cases = [
    ['absent', null],
    ['empty', ''],
    ['CRLF only', '\r\n'],
    ['missing directory', `${path.join(s.dir, 'missing-gcloud-dir')}\n`],
    ['regular file', `${regularFile}\n`],
  ];

  for (const [label, content] of cases) {
    const home = path.join(s.dir, `home-${label.replace(/\W+/g, '-')}`);
    const cfgDir = copilotConfigDir(home);
    if (content !== null) fs.writeFileSync(path.join(cfgDir, 'gcloud-dir'), content);

    const r = runLauncher(s, {
      home,
      pathEnv: basePath,
      args: [script],
    });
    assert.equal(r.status, 0, `${label}: exit 0; stderr: ${r.stderr}`);
    assert.equal(JSON.parse(r.stdout).path, basePath, `${label}: PATH left unchanged`);
  }
});

test('36.2 a node binary inside gcloud-dir does not hijack Node selection', posixOnly, (t) => {
  const s = scratch(t, 'issue86-launch-');
  const script = echoScript(s);

  // Put a decoy Node 28 inside gcloud-dir that fails loudly (exit 97) if selected.
  const decoy = fakeNode(s, 'gcloud-with-node', '28.0.0');
  const recorded = fakeNode(s, 'recorded-node', '26.1.0', { mark: 'recorded' });
  const pathNode = fakeNode(s, 'path-node', '26.0.0', { mark: 'from-path' });

  // Case 1: node-path configured; decoy in gcloud-dir must not override it.
  const home1 = path.join(s.dir, 'home-1');
  const cfg1 = copilotConfigDir(home1);
  fs.writeFileSync(path.join(cfg1, 'node-path'), `${recorded.file}\n`);
  fs.writeFileSync(path.join(cfg1, 'gcloud-dir'), `${decoy.dir}\n`);

  const basePath = `${pathNode.dir}:${path.dirname(REAL_NODE)}:/usr/bin:/bin`;
  const r1 = runLauncher(s, { home: home1, pathEnv: basePath, args: [script] });
  assert.equal(r1.status, 0, `with node-path: exit 0; stderr: ${r1.stderr}`);
  const out1 = JSON.parse(r1.stdout);
  assert.equal(out1.mark, 'recorded', 'node-path was used, not gcloud-dir/node');
  assert.equal(out1.path, `${decoy.dir}:${basePath}`, 'gcloud-dir still prepended to launched Node PATH');

  // Case 2: no node-path; PATH order must win over decoy in gcloud-dir.
  const home2 = path.join(s.dir, 'home-2');
  const cfg2 = copilotConfigDir(home2);
  fs.writeFileSync(path.join(cfg2, 'gcloud-dir'), `${decoy.dir}\n`);

  const r2 = runLauncher(s, { home: home2, pathEnv: basePath, args: [script] });
  assert.equal(r2.status, 0, `without node-path: exit 0; stderr: ${r2.stderr}`);
  const out2 = JSON.parse(r2.stdout);
  assert.equal(out2.mark, 'from-path', 'PATH node was used, not gcloud-dir/node');
  assert.equal(out2.path, `${decoy.dir}:${basePath}`, 'gcloud-dir still prepended to launched Node PATH');
});

test('36.2 run-node.sh uses exec so the launched Node process preserves the launcher PID', posixOnly, async (t) => {
  const s = scratch(t, 'issue86-launch-');
  const home = path.join(s.dir, 'home');
  fs.mkdirSync(home);
  const script = path.join(s.dir, 'print-pid.mjs');
  fs.writeFileSync(script, 'process.stdout.write(String(process.pid));\n');

  const env = { HOME: home, PATH: `${path.dirname(REAL_NODE)}:/usr/bin:/bin` };

  const direct = await spawnPidCheck(LAUNCHER, [script], { cwd: s.dir, env });
  assert.equal(direct.signal, null);
  assert.equal(direct.code, 0, `direct exit 0; stderr: ${direct.stderr}`);
  assert.equal(Number(direct.stdout.trim()), direct.pid, 'direct invocation preserves PID via exec');

  const viaSh = await spawnPidCheck('/bin/sh', [LAUNCHER, script], { cwd: s.dir, env });
  assert.equal(viaSh.signal, null);
  assert.equal(viaSh.code, 0, `/bin/sh exit 0; stderr: ${viaSh.stderr}`);
  assert.equal(Number(viaSh.stdout.trim()), viaSh.pid, '/bin/sh invocation preserves PID via exec');
});

test('36.2 run-node.sh preserves arguments (spaces, empty strings, flags), stdin, stdout, stderr, cwd with relative ./ script path, and exit codes', posixOnly, (t) => {
  const s = scratch(t, 'issue86-launch-');
  const home = path.join(s.dir, 'home');
  fs.mkdirSync(home);
  const script = echoScript(s);
  const basePath = `${path.dirname(REAL_NODE)}:/usr/bin:/bin`;

  // Args with spaces, empty strings, flags, stdin, stdout, stderr, unrelated cwd.
  const r = runLauncher(s, {
    home,
    pathEnv: basePath,
    args: [script, 'hello world', '', '--flag', '-v', 'a$b;c'],
    input: 'line 1\nline 2\n',
    extraEnv: { STDERR_MSG: 'diagnostic line\n' },
  });
  assert.equal(r.status, 0, `exit 0; stderr: ${r.stderr}`);
  assert.equal(r.stderr, 'diagnostic line\n', 'stderr passed through');
  const out = JSON.parse(r.stdout);
  assert.deepEqual(out.args, ['hello world', '', '--flag', '-v', 'a$b;c'], 'all args preserved verbatim');
  assert.equal(out.input, 'line 1\nline 2\n', 'stdin passed through');
  assert.equal(fs.realpathSync(out.cwd), r.cwd, 'unrelated cwd preserved');

  // Relative ./ script path runs from its working directory.
  const scriptDir = path.dirname(script);
  const rel = runLauncher(s, {
    home,
    cwd: scriptDir,
    pathEnv: basePath,
    args: ['./echo.mjs', 'rel arg', ''],
  });
  assert.equal(rel.status, 0, `relative ./ script: exit 0; stderr: ${rel.stderr}`);
  const relOut = JSON.parse(rel.stdout);
  assert.deepEqual(relOut.args, ['rel arg', '']);
  assert.equal(fs.realpathSync(relOut.cwd), fs.realpathSync(scriptDir));

  // Exit codes pass through.
  for (const code of [0, 3, 42]) {
    const res = runLauncher(s, {
      home,
      pathEnv: basePath,
      args: [script],
      extraEnv: { EXIT_WITH: String(code) },
    });
    assert.equal(res.status, code, `exit code ${code} preserved; stderr: ${res.stderr}`);
  }
});

test('36.2 run-node.sh ignores relative ~/.agent-msg/copilot/node-path from both matching and unrelated working folders, while the same absolute path works in both', posixOnly, (t) => {
  const s = scratch(t, 'issue86-launch-');
  const cwdWithTarget = path.join(s.dir, 'cwd-with-node');
  const cwdWithoutTarget = path.join(s.dir, 'cwd-without-node');
  fs.mkdirSync(cwdWithTarget, { recursive: true });
  fs.mkdirSync(cwdWithoutTarget, { recursive: true });

  const relSub = fakeNode(s, path.join('cwd-with-node', 'bin'), '26.5.0', { mark: 'rel-bin-node', filename: 'node' });
  const relSpace = fakeNode(s, path.join('cwd-with-node', 'SDK bin'), '26.5.0', { mark: 'rel-space-node', filename: 'node' });
  const relBare = fakeNode(s, 'cwd-with-node', '26.5.0', { mark: 'rel-bare-node', filename: 'rel-node' });
  const pathFallback = fakeNode(s, 'path-fallback', '26.2.0', { mark: 'path-fallback' });
  const script = echoScript(s);
  const basePath = `${pathFallback.dir}:${path.dirname(REAL_NODE)}:/usr/bin:/bin`;

  const cases = [
    ['./bin/node', relSub.file, 'rel-bin-node'],
    ['bin/node', relSub.file, 'rel-bin-node'],
    ['SDK bin/node', relSpace.file, 'rel-space-node'],
    ['rel-node', relBare.file, 'rel-bare-node'],
  ];

  for (const [relValue, absFile, absMark] of cases) {
    const homeRel = path.join(s.dir, `home-rel-${relValue.replace(/\W+/g, '-')}`);
    fs.writeFileSync(path.join(copilotConfigDir(homeRel), 'node-path'), `${relValue}\n`);

    for (const [cwdLabel, cwd] of [['cwd where relative path exists', cwdWithTarget], ['unrelated cwd', cwdWithoutTarget]]) {
      const r = runLauncher(s, {
        home: homeRel,
        cwd,
        pathEnv: basePath,
        args: [script],
      });
      assert.equal(r.status, 0, `${relValue} (${cwdLabel}): exit 0; stderr: ${r.stderr}`);
      assert.equal(
        JSON.parse(r.stdout).mark,
        'path-fallback',
        `${relValue} (${cwdLabel}): non-absolute node-path must be ignored in favor of PATH`,
      );
    }

    // Contrast: the same executable written as an absolute path works identically from both working folders.
    const homeAbs = path.join(s.dir, `home-abs-${relValue.replace(/\W+/g, '-')}`);
    fs.writeFileSync(path.join(copilotConfigDir(homeAbs), 'node-path'), `${absFile}\n`);

    for (const [cwdLabel, cwd] of [['cwd where relative path exists', cwdWithTarget], ['unrelated cwd', cwdWithoutTarget]]) {
      const r = runLauncher(s, {
        home: homeAbs,
        cwd,
        pathEnv: basePath,
        args: [script],
      });
      assert.equal(r.status, 0, `absolute ${relValue} (${cwdLabel}): exit 0; stderr: ${r.stderr}`);
      assert.equal(
        JSON.parse(r.stdout).mark,
        absMark,
        `absolute ${relValue} (${cwdLabel}): absolute node-path works identically from both folders`,
      );
    }
  }
});

test('36.2 run-node.sh ignores relative ~/.agent-msg/copilot/gcloud-dir from both matching and unrelated working folders, while the same absolute path works in both', posixOnly, (t) => {
  const s = scratch(t, 'issue86-launch-');
  const cwdWithTarget = path.join(s.dir, 'cwd-with-sdk');
  const cwdWithoutTarget = path.join(s.dir, 'cwd-without-sdk');
  fs.mkdirSync(cwdWithTarget, { recursive: true });
  fs.mkdirSync(cwdWithoutTarget, { recursive: true });

  const sdkSpace = path.join(cwdWithTarget, 'SDK bin');
  const sdkDot = path.join(cwdWithTarget, 'sdk-bin');
  const sdkNested = path.join(cwdWithTarget, 'nested', 'sdk-bin');
  fs.mkdirSync(sdkSpace, { recursive: true });
  fs.mkdirSync(sdkDot, { recursive: true });
  fs.mkdirSync(sdkNested, { recursive: true });

  const script = echoScript(s);
  const basePath = `${path.dirname(REAL_NODE)}:/usr/bin:/bin`;

  const cases = [
    ['SDK bin', sdkSpace],
    ['./sdk-bin', sdkDot],
    ['nested/sdk-bin', sdkNested],
  ];

  for (const [relValue, absDir] of cases) {
    const homeRel = path.join(s.dir, `home-rel-${relValue.replace(/\W+/g, '-')}`);
    const cfgRel = copilotConfigDir(homeRel);
    fs.writeFileSync(path.join(cfgRel, 'node-path'), `${REAL_NODE}\n`);
    fs.writeFileSync(path.join(cfgRel, 'gcloud-dir'), `${relValue}\n`);

    for (const [cwdLabel, cwd] of [['cwd where relative dir exists', cwdWithTarget], ['unrelated cwd', cwdWithoutTarget]]) {
      const r = runLauncher(s, {
        home: homeRel,
        cwd,
        pathEnv: basePath,
        args: [script],
      });
      assert.equal(r.status, 0, `${relValue} (${cwdLabel}): exit 0; stderr: ${r.stderr}`);
      assert.equal(
        JSON.parse(r.stdout).path,
        basePath,
        `${relValue} (${cwdLabel}): non-absolute gcloud-dir must leave PATH unchanged`,
      );
    }

    // Contrast: the same directory written as an absolute path is prepended identically from both working folders.
    const homeAbs = path.join(s.dir, `home-abs-${relValue.replace(/\W+/g, '-')}`);
    const cfgAbs = copilotConfigDir(homeAbs);
    fs.writeFileSync(path.join(cfgAbs, 'node-path'), `${REAL_NODE}\n`);
    fs.writeFileSync(path.join(cfgAbs, 'gcloud-dir'), `${absDir}\n`);

    for (const [cwdLabel, cwd] of [['cwd where relative dir exists', cwdWithTarget], ['unrelated cwd', cwdWithoutTarget]]) {
      const r = runLauncher(s, {
        home: homeAbs,
        cwd,
        pathEnv: basePath,
        args: [script],
      });
      assert.equal(r.status, 0, `absolute ${relValue} (${cwdLabel}): exit 0; stderr: ${r.stderr}`);
      assert.equal(
        JSON.parse(r.stdout).path,
        `${absDir}:${basePath}`,
        `absolute ${relValue} (${cwdLabel}): absolute gcloud-dir works identically from both folders`,
      );
    }
  }
});
