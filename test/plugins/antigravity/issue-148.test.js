// Independent tests for issue 148 (Antigravity plugin — points 1a, 1b, 2, 3, 4):
//   - 1a: plugins/antigravity/scripts/run-node.sh (gcloud-dir, node-path under
//         empty PATH without head/tr, absolute-only paths, spaces, CRLF,
//         gcloud-dir node does not hijack selection, set -f / [ -f ]).
//   - 1b: plugins/antigravity/sidecars/mailroom/start.sh (empty PATH, spaces,
//         CRLF, no trailing colon, absolute-only node-path and gcloud-dir,
//         ORCA_* off under empty PATH, not-set-up clean wait + SIGTERM exit 0).
//   - 2:  plugins/antigravity/scripts/server.js (startAntigravityToolServer
//         releases transient lease at once on stdin EOF, keeps store open until
//         closed, late publish writes nothing, leaseRetryMs cancelled on EOF).
//   - 3:  plugins/antigravity/sidecars/mailroom/waker.js & main.js (AbortSignal
//         support in agentapiSender, conversationChecker, wakeDue; async
//         startAntigravityWaker.stop(); startAntigravityMailroom.stop() tells
//         the waker to stop, releases the lease at once, and waits up to 5 s
//         for the in-flight round to settle before closing the store).
//   - 4:  plugins/antigravity/scripts/gate.js (parentExecutable calls /bin/ps
//         so it resolves process.ppid even when PATH="").
//
// Requirement: work/issue-148/issue.md, work/issue-148/interface.md, and
// openspec/changes/stop-antigravity-wake-with-the-sidecar/specs/harness-plugins/spec.md.
// Node 26 built-ins only; all scratch files stay under <repo>/.tmp via scratch(t).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { openStore } from '../../../core/store.js';
import { Lease } from '../../../core/lease.js';
import { attemptCount, listUnread } from '../../../core/notices.js';
import { scratch, waitFor, sleep } from '../../core/helpers/procs.js';
import { mcpStreams, mcpClient } from '../../core/helpers/mcp-client.js';
import { fakeGoogle } from '../../core/helpers/google.js';
import { certs, T0, MINUTE } from '../../core/helpers/messages.js';
import { befriendOn } from '../../core/helpers/peers.js';
import {
  scriptsDir, sidecarDir, APP_LS, FAST, TOKENS,
  loadServer, loadWaker, loadMailroom, loadPreToolUse, loadPreInvocation,
  antigravityStore, antigravityStoreFor, makeHome, setIdentity,
  lazyToolInput, preInvocationInput, unreadLine,
  envWithoutOrca, within, listTree,
} from './helpers.js';

const RUN_NODE = path.join(scriptsDir, 'run-node.sh');
const START_SH = path.join(sidecarDir, 'start.sh');
const GATE_URL = pathToFileURL(path.join(scriptsDir, 'gate.js')).href;
const REAL_NODE = process.execPath;
const REAL_MAJOR = Number(process.versions.node.split('.')[0]);
const NOW = T0 + 5 * MINUTE;
const posixOnly = { skip: process.platform === 'win32', timeout: 30_000 };
const shQuote = (str) => `'${str.replace(/'/g, `'\\''`)}'`;

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (err?.code === 'ESRCH') return false;
    throw err;
  }
}

function readPid(file) {
  const pid = Number(fs.readFileSync(file, 'utf8').trim());
  assert.ok(Number.isInteger(pid) && pid > 1, `valid pid in ${file}, got ${pid}`);
  return pid;
}

function readLaunches(file) {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map((l) => JSON.parse(l));
}

function agyConfigDir(home) {
  const dir = path.join(home, '.agent-msg', 'antigravity');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// Fake `node` executable using only POSIX builtins + absolute REAL_NODE so it
// works even when PATH="" and inside folders whose names contain spaces.
function fakeNode(s, folderRel, version, { mark = null, filename = 'node', rawVersionOutput = null } = {}) {
  const dir = path.join(s.dir, folderRel);
  fs.mkdirSync(dir, { recursive: true });
  const versionOut = rawVersionOutput ?? `v${version}`;
  const runBody = mark === null
    ? `echo "fake node ${versionOut} should not have been run" >&2\nexit 97`
    : `FAKE_MARK=${shQuote(mark)} exec ${shQuote(REAL_NODE)} "$@"`;
  const script = `#!/bin/sh
case "$1" in
  -v|--version) echo ${shQuote(versionOut)}; exit 0 ;;
esac
${runBody}
`;
  const file = path.join(dir, filename);
  fs.writeFileSync(file, script);
  fs.chmodSync(file, 0o755);
  return { dir, file };
}

// Fake `node` for start.sh tests: works under PATH="" with spaces in paths,
// records argv and process.env.PATH to a JSON file, and exits 0.
function captureNode(s, folderRel, captureFile, { filename = 'node', exitCode = 0 } = {}) {
  const dir = path.join(s.dir, folderRel);
  fs.mkdirSync(dir, { recursive: true });
  const helperJs = path.join(dir, 'capture-helper.mjs');
  fs.writeFileSync(
    helperJs,
    `import fs from 'node:fs';
fs.writeFileSync(${JSON.stringify(captureFile)}, JSON.stringify({
  argv: process.argv.slice(2),
  path: process.env.PATH ?? null,
  pid: process.pid,
}));
process.exit(${exitCode});
`,
  );
  const file = path.join(dir, filename);
  fs.writeFileSync(
    file,
    `#!/bin/sh\nexec ${shQuote(REAL_NODE)} ${shQuote(helperJs)} "$@"\n`,
  );
  fs.chmodSync(file, 0o755);
  return { dir, file };
}

function echoScript(s, folder = 'scripts-elsewhere') {
  const file = path.join(s.dir, folder, 'echo.mjs');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    `process.stdout.write(JSON.stringify({
  args: process.argv.slice(2),
  major: Number(process.versions.node.split('.')[0]),
  mark: process.env.FAKE_MARK ?? null,
  path: process.env.PATH ?? null,
  pid: process.pid,
}));
`,
  );
  return file;
}

function runAgyLauncher(s, { home, pathEnv, args, cwd, extraEnv = {} }) {
  const runCwd = cwd ?? path.join(s.dir, 'unrelated-cwd');
  fs.mkdirSync(runCwd, { recursive: true });
  const r = spawnSync('/bin/sh', [RUN_NODE, ...args], {
    cwd: runCwd,
    env: envWithoutOrca({ HOME: home, PATH: pathEnv, ...extraEnv }),
    encoding: 'utf8',
    timeout: 20_000,
  });
  assert.equal(r.error, undefined, `spawn /bin/sh run-node.sh: ${r.error?.message}`);
  return r;
}

// Writes a harmless Node surrogate that traps SIGTERM, atomically writes its
// PID to pidFile, records every launch to launchesFile, and sleeps 20 s before
// writing markerFile. Wrapped in a #!/bin/sh exec script so its PID is the
// direct child PID spawned by agentapiSender.
function makeHangingAgentapiSurrogate(t, s, name) {
  const dir = path.join(s.dir, name);
  fs.mkdirSync(dir, { recursive: true });
  const scriptPath = path.join(dir, 'hanging-agentapi.mjs');
  const pidFile = path.join(dir, 'child.pid');
  const pidsFile = path.join(dir, 'all.pids');
  const launchesFile = path.join(dir, 'launches.jsonl');
  const markerFile = path.join(dir, 'finished.marker');

  fs.writeFileSync(
    scriptPath,
    [
      "import fs from 'node:fs';",
      `const pidFile = ${JSON.stringify(pidFile)};`,
      `const pidsFile = ${JSON.stringify(pidsFile)};`,
      `const launchesFile = ${JSON.stringify(launchesFile)};`,
      `const markerFile = ${JSON.stringify(markerFile)};`,
      "process.on('SIGTERM', () => {});",
      'fs.appendFileSync(pidsFile, `${process.pid}\\n`);',
      'fs.appendFileSync(launchesFile, `${JSON.stringify({ pid: process.pid, argv: process.argv.slice(2) })}\\n`);',
      'const tmp = `${pidFile}.${process.pid}.tmp`;',
      'fs.writeFileSync(tmp, `${process.pid}\\n`);',
      'fs.renameSync(tmp, pidFile);',
      'setTimeout(() => {',
      "  fs.writeFileSync(markerFile, 'completed\\n');",
      '  process.exit(0);',
      '}, 20_000);',
      '',
    ].join('\n'),
  );

  const exePath = path.join(dir, 'fake-antigravity');
  fs.writeFileSync(
    exePath,
    `#!/bin/sh\nexec ${shQuote(REAL_NODE)} ${shQuote(scriptPath)} "$@"\n`,
  );
  fs.chmodSync(exePath, 0o755);

  const tracked = new Set();
  const trackPid = (pid) => {
    if (Number.isInteger(pid) && pid > 1) tracked.add(pid);
  };
  const collectPids = () => {
    for (const f of [pidFile, pidsFile]) {
      if (!fs.existsSync(f)) continue;
      for (const line of fs.readFileSync(f, 'utf8').split('\n')) {
        const pid = Number(line.trim());
        if (Number.isInteger(pid) && pid > 1) tracked.add(pid);
      }
    }
    return [...tracked];
  };
  const killAll = () => {
    for (const pid of collectPids()) {
      try { process.kill(pid, 'SIGKILL'); } catch {}
    }
  };
  s.onCleanup(killAll);
  t.after(async () => {
    killAll();
    for (const pid of collectPids()) {
      await waitFor(() => !isAlive(pid), {
        timeoutMs: 2000,
        intervalMs: 10,
        what: `surrogate child ${pid} to exit`,
      }).catch(() => {});
    }
  });

  return { exePath, scriptPath, pidFile, launchesFile, markerFile, trackPid, killAll };
}

// Writes a harmless Node surrogate that traps SIGTERM AND spawns a detached
// descendant process inheriting stdout and stderr (fds 1 & 2) that sleeps past
// the 5 s sidecar stop cap. Both direct child and descendant PIDs are recorded
// under scratch(t) and killed with SIGKILL + confirmed gone in t.after.
function makeDescendantAgentapiSurrogate(t, s, name, { descendantSleepMs = 15_000 } = {}) {
  const dir = path.join(s.dir, name);
  fs.mkdirSync(dir, { recursive: true });
  const scriptPath = path.join(dir, 'spawning-agentapi.mjs');
  const grandScriptPath = path.join(dir, 'descendant-sleeper.mjs');
  const pidFile = path.join(dir, 'child.pid');
  const grandPidFile = path.join(dir, 'descendant.pid');
  const grandReadyFile = path.join(dir, 'descendant.ready');
  const pidsFile = path.join(dir, 'all.pids');
  const launchesFile = path.join(dir, 'launches.jsonl');
  const markerFile = path.join(dir, 'finished.marker');

  fs.writeFileSync(
    grandScriptPath,
    [
      "import fs from 'node:fs';",
      `const readyFile = ${JSON.stringify(grandReadyFile)};`,
      'const tmp = `${readyFile}.${process.pid}.tmp`;',
      'fs.writeFileSync(tmp, `${process.pid}\\n`);',
      'fs.renameSync(tmp, readyFile);',
      `setTimeout(() => { process.exit(0); }, ${descendantSleepMs});`,
      '',
    ].join('\n'),
  );

  fs.writeFileSync(
    scriptPath,
    [
      "import fs from 'node:fs';",
      "import { spawn } from 'node:child_process';",
      `const pidFile = ${JSON.stringify(pidFile)};`,
      `const grandPidFile = ${JSON.stringify(grandPidFile)};`,
      `const pidsFile = ${JSON.stringify(pidsFile)};`,
      `const launchesFile = ${JSON.stringify(launchesFile)};`,
      `const markerFile = ${JSON.stringify(markerFile)};`,
      "process.on('SIGTERM', () => {});",
      'fs.appendFileSync(pidsFile, `${process.pid}\\n`);',
      'fs.appendFileSync(launchesFile, `${JSON.stringify({ pid: process.pid, argv: process.argv.slice(2) })}\\n`);',
      `const grand = spawn(${JSON.stringify(REAL_NODE)}, [${JSON.stringify(grandScriptPath)}], {`,
      "  stdio: ['ignore', 1, 2],",
      '  detached: true,',
      '});',
      'grand.unref();',
      'fs.appendFileSync(pidsFile, `${grand.pid}\\n`);',
      'const gtmp = `${grandPidFile}.${grand.pid}.tmp`;',
      'fs.writeFileSync(gtmp, `${grand.pid}\\n`);',
      'fs.renameSync(gtmp, grandPidFile);',
      'const tmp = `${pidFile}.${process.pid}.tmp`;',
      'fs.writeFileSync(tmp, `${process.pid}\\n`);',
      'fs.renameSync(tmp, pidFile);',
      'setTimeout(() => {',
      "  fs.writeFileSync(markerFile, 'completed\\n');",
      '  process.exit(0);',
      '}, 20_000);',
      '',
    ].join('\n'),
  );

  const exePath = path.join(dir, 'fake-antigravity-descendant');
  fs.writeFileSync(
    exePath,
    `#!/bin/sh\nexec ${shQuote(REAL_NODE)} ${shQuote(scriptPath)} "$@"\n`,
  );
  fs.chmodSync(exePath, 0o755);

  const tracked = new Set();
  const trackPid = (pid) => {
    if (Number.isInteger(pid) && pid > 1) tracked.add(pid);
  };
  const collectPids = () => {
    for (const f of [pidFile, grandPidFile, grandReadyFile, pidsFile]) {
      if (!fs.existsSync(f)) continue;
      for (const line of fs.readFileSync(f, 'utf8').split('\n')) {
        const pid = Number(line.trim());
        if (Number.isInteger(pid) && pid > 1) tracked.add(pid);
      }
    }
    return [...tracked];
  };
  const killAll = () => {
    for (const pid of collectPids()) {
      try { process.kill(pid, 'SIGKILL'); } catch {}
    }
  };
  s.onCleanup(killAll);
  t.after(async () => {
    killAll();
    for (const pid of collectPids()) {
      await waitFor(() => !isAlive(pid), {
        timeoutMs: 2000,
        intervalMs: 10,
        what: `descendant surrogate process ${pid} to exit`,
      });
      assert.equal(isAlive(pid), false, `process ${pid} must not remain running after test`);
    }
  });

  return { exePath, pidFile, grandPidFile, grandReadyFile, launchesFile, markerFile, trackPid, killAll };
}

function makeFastAgentapiSurrogate(s, name) {
  const dir = path.join(s.dir, name);
  fs.mkdirSync(dir, { recursive: true });
  const scriptPath = path.join(dir, 'fast-agentapi.mjs');
  const launchesFile = path.join(dir, 'launches.jsonl');
  const doneFile = path.join(dir, 'done.pid');

  fs.writeFileSync(
    scriptPath,
    [
      "import fs from 'node:fs';",
      `const launchesFile = ${JSON.stringify(launchesFile)};`,
      `const doneFile = ${JSON.stringify(doneFile)};`,
      'fs.appendFileSync(launchesFile, `${JSON.stringify({ pid: process.pid, argv: process.argv.slice(2) })}\\n`);',
      'const tmp = `${doneFile}.${process.pid}.tmp`;',
      'fs.writeFileSync(tmp, `${process.pid}\\n`);',
      'fs.renameSync(tmp, doneFile);',
      'process.exit(0);',
      '',
    ].join('\n'),
  );

  const exePath = path.join(dir, 'fake-antigravity-fast');
  fs.writeFileSync(
    exePath,
    `#!/bin/sh\nexec ${shQuote(REAL_NODE)} ${shQuote(scriptPath)} "$@"\n`,
  );
  fs.chmodSync(exePath, 0o755);
  return { exePath, launchesFile, doneFile };
}

const leaseRow = (store) => store.db.prepare('SELECT holder, generation, heartbeat FROM lease WHERE one = 1').get();
const leaseHolder = (store) => leaseRow(store)?.holder ?? null;
const noticeState = (store, id) => store.db.prepare('SELECT state FROM messages WHERE message_id = ?').get(id)?.state;
const claimedIds = (store, chat) =>
  store.db
    .prepare('SELECT message_id FROM announced WHERE chat_id = ? ORDER BY message_id')
    .all(chat)
    .map((r) => r.message_id);
const pendingNoticeOutbox = (store) =>
  store.db
    .prepare(`SELECT request_id, payload, status, result FROM outbox WHERE kind = 'notice' AND status = 'pending' ORDER BY seq`)
    .all();

function pausedNoticePublish(basePubsub) {
  const started = deferred();
  const gate = deferred();
  let entered = false;
  return {
    started: started.promise,
    release: () => gate.resolve(),
    pubsub: {
      ...basePubsub,
      async publish(topic, messages, opts) {
        if (topic === 'messages' && messages.some((m) => m?.attributes?.k === 'notice')) {
          if (!entered) {
            entered = true;
            started.resolve();
          }
          await gate.promise;
        }
        return basePubsub.publish(topic, messages, opts);
      },
    },
  };
}

function assertOneUncertainLogLine(lines, { bot, chat, secrets }) {
  assert.equal(lines.length, 1, `exactly one log line: ${JSON.stringify(lines)}`);
  const line = lines[0];
  assert.ok(!line.trim().includes('\n'), `single log line: ${JSON.stringify(line)}`);
  assert.ok(line.includes(bot), `log line names bot ${bot}: ${JSON.stringify(line)}`);
  assert.ok(line.includes(chat), `log line names chat ${chat}: ${JSON.stringify(line)}`);
  for (const secret of secrets) {
    assert.ok(!line.includes(secret), `log line must not leak notice body: ${JSON.stringify(line)}`);
  }
  assert.doesNotMatch(
    line,
    /\b(not sent|failed to send|definite failure)\b/i,
    `log line must not report a definite send failure: ${JSON.stringify(line)}`,
  );
}

// ============================================================ Point 1a: Antigravity run-node.sh

test('issue-148.1a run-node.sh reads node-path and prepends gcloud-dir under empty and non-empty PATH, with spaces, CRLF, ignored 2nd line, and no trailing colon', posixOnly, (t) => {
  assert.ok(REAL_MAJOR >= 26, `set-up: Node >= 26 (got ${process.version})`);
  const s = scratch(t, 'issue148-runnode-gcloud-');
  const home = path.join(s.dir, 'home');
  const recorded = fakeNode(s, 'My Node SDK/bin', '26.4.0', { mark: 'recorded-space', filename: 'custom-node' });
  const gcloudDir = path.join(s.dir, 'Google Cloud SDK', 'bin dir');
  fs.mkdirSync(gcloudDir, { recursive: true });
  const script = echoScript(s, 'Folder With Spaces');

  const cfg = agyConfigDir(home);
  // CRLF + ignored second line; proves reading works without head/tr under PATH="".
  fs.writeFileSync(path.join(cfg, 'node-path'), `${recorded.file}\r\n/ignored/node\r\n`);
  fs.writeFileSync(path.join(cfg, 'gcloud-dir'), `${gcloudDir}\r\n/ignored/gcloud\r\n`);

  // 1) Empty PATH="" -> works with no head/tr, sets PATH=<gcloud-dir> with NO trailing colon.
  const rEmpty = runAgyLauncher(s, { home, pathEnv: '', args: [script, 'arg 1'] });
  assert.equal(rEmpty.status, 0, `empty PATH exit 0; stderr: ${rEmpty.stderr}`);
  const outEmpty = JSON.parse(rEmpty.stdout);
  assert.equal(outEmpty.mark, 'recorded-space', 'selected recorded node-path under PATH=""');
  assert.equal(outEmpty.path, gcloudDir, 'PATH equals gcloud-dir with no trailing colon when PATH=""');
  assert.deepEqual(outEmpty.args, ['arg 1']);

  // 2) Non-empty PATH -> prepends <gcloud-dir>:<PATH>.
  const basePath = `${path.dirname(REAL_NODE)}:/usr/bin:/bin`;
  const rNonEmpty = runAgyLauncher(s, { home, pathEnv: basePath, args: [script] });
  assert.equal(rNonEmpty.status, 0, `non-empty PATH exit 0; stderr: ${rNonEmpty.stderr}`);
  const outNonEmpty = JSON.parse(rNonEmpty.stdout);
  assert.equal(outNonEmpty.mark, 'recorded-space');
  assert.equal(outNonEmpty.path, `${gcloudDir}:${basePath}`, 'gcloud-dir prepended to non-empty PATH');

  // 3) Without trailing newline on node-path and gcloud-dir under PATH="".
  fs.writeFileSync(path.join(cfg, 'node-path'), recorded.file);
  fs.writeFileSync(path.join(cfg, 'gcloud-dir'), gcloudDir);
  const rNoNl = runAgyLauncher(s, { home, pathEnv: '', args: [script] });
  assert.equal(rNoNl.status, 0, `no trailing newline exit 0; stderr: ${rNoNl.stderr}`);
  const outNoNl = JSON.parse(rNoNl.stdout);
  assert.equal(outNoNl.mark, 'recorded-space');
  assert.equal(outNoNl.path, gcloudDir);
});

test('issue-148.1a run-node.sh leaves PATH unchanged when gcloud-dir is missing, empty, CRLF-only, relative (even matching cwd), nonexistent, or a regular file', posixOnly, (t) => {
  const s = scratch(t, 'issue148-runnode-badgcloud-');
  const cwdWithSdk = path.join(s.dir, 'cwd-with-sdk');
  const cwdWithoutSdk = path.join(s.dir, 'cwd-without-sdk');
  fs.mkdirSync(path.join(cwdWithSdk, 'SDK bin'), { recursive: true });
  fs.mkdirSync(path.join(cwdWithSdk, 'sdk-dot'), { recursive: true });
  fs.mkdirSync(cwdWithoutSdk, { recursive: true });

  const regularFile = path.join(s.dir, 'plain-file');
  fs.writeFileSync(regularFile, 'not a dir\n');
  const script = echoScript(s);
  const basePath = `${path.dirname(REAL_NODE)}:/usr/bin:/bin`;

  const badCases = [
    ['missing file', null],
    ['empty file', ''],
    ['CRLF only', '\r\n'],
    ['relative with space', 'SDK bin\n'],
    ['relative ./sdk-dot', './sdk-dot\n'],
    ['nonexistent absolute dir', `${path.join(s.dir, 'does-not-exist')}\n`],
    ['regular file', `${regularFile}\n`],
  ];

  for (const [label, content] of badCases) {
    const home = path.join(s.dir, `home-${label.replace(/\W+/g, '-')}`);
    const cfg = agyConfigDir(home);
    fs.writeFileSync(path.join(cfg, 'node-path'), `${REAL_NODE}\n`);
    if (content !== null) fs.writeFileSync(path.join(cfg, 'gcloud-dir'), content);

    for (const [cwdLabel, cwd] of [['matching cwd', cwdWithSdk], ['unrelated cwd', cwdWithoutSdk]]) {
      const r = runAgyLauncher(s, { home, cwd, pathEnv: basePath, args: [script] });
      assert.equal(r.status, 0, `${label} (${cwdLabel}): stderr=${r.stderr}`);
      assert.equal(JSON.parse(r.stdout).path, basePath, `${label} (${cwdLabel}): PATH unchanged`);

      const rEmpty = runAgyLauncher(s, { home, cwd, pathEnv: '', args: [script] });
      assert.equal(rEmpty.status, 0, `${label} empty PATH (${cwdLabel}): stderr=${rEmpty.stderr}`);
      assert.equal(JSON.parse(rEmpty.stdout).path, '', `${label} empty PATH (${cwdLabel}): PATH stays ""`);
    }
  }

  // Positive contrast: absolute path to the exact same `SDK bin` folder IS prepended in both cwds.
  const homeAbs = path.join(s.dir, 'home-abs-sdk');
  const cfgAbs = agyConfigDir(homeAbs);
  const absSdk = path.join(cwdWithSdk, 'SDK bin');
  fs.writeFileSync(path.join(cfgAbs, 'node-path'), `${REAL_NODE}\n`);
  fs.writeFileSync(path.join(cfgAbs, 'gcloud-dir'), `${absSdk}\n`);
  for (const cwd of [cwdWithSdk, cwdWithoutSdk]) {
    const r = runAgyLauncher(s, { home: homeAbs, cwd, pathEnv: basePath, args: [script] });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).path, `${absSdk}:${basePath}`, 'absolute SDK bin prepended');
  }
});

test('issue-148.1a run-node.sh ignores relative, missing, empty, CRLF-only, directory, non-executable, non-numeric, or <26 node-path entries and falls through to PATH', posixOnly, (t) => {
  const s = scratch(t, 'issue148-runnode-badnode-');
  const cwdWithNode = path.join(s.dir, 'cwd-with-node');
  fs.mkdirSync(cwdWithNode, { recursive: true });

  const relBin = fakeNode(s, path.join('cwd-with-node', 'bin'), '26.5.0', { mark: 'rel-bin' });
  const relSpace = fakeNode(s, path.join('cwd-with-node', 'SDK bin'), '26.5.0', { mark: 'rel-space' });
  const fallback = fakeNode(s, 'path-fallback', '26.2.0', { mark: 'path-fallback' });
  const old25 = fakeNode(s, 'old-25', '25.9.9');
  const nonNum = fakeNode(s, 'non-num', '0', { rawVersionOutput: 'garbage' });

  const existingDir = path.join(s.dir, 'some-dir');
  fs.mkdirSync(existingDir, { recursive: true });
  const nonExec = path.join(s.dir, 'non-exec-node');
  fs.writeFileSync(nonExec, '#!/bin/sh\necho v26.9.0\nexit 97\n');
  fs.chmodSync(nonExec, 0o644);

  const script = echoScript(s);
  const basePath = `${fallback.dir}:${path.dirname(REAL_NODE)}:/usr/bin:/bin`;

  const badCases = [
    ['empty', ''],
    ['CRLF only', '\r\n'],
    ['missing absolute', `${path.join(s.dir, 'nope', 'node')}\n`],
    ['relative ./bin/node', './bin/node\n'],
    ['relative bin/node', 'bin/node\n'],
    ['relative with space', 'SDK bin/node\n'],
    ['directory', `${existingDir}\n`],
    ['non-executable', `${nonExec}\n`],
    ['non-numeric version', `${nonNum.file}\n`],
    ['version 25', `${old25.file}\n`],
  ];

  for (const [label, content] of badCases) {
    const home = path.join(s.dir, `home-${label.replace(/\W+/g, '-')}`);
    fs.writeFileSync(path.join(agyConfigDir(home), 'node-path'), content);
    const r = runAgyLauncher(s, { home, cwd: cwdWithNode, pathEnv: basePath, args: [script] });
    assert.equal(r.status, 0, `${label}: stderr=${r.stderr}`);
    assert.equal(JSON.parse(r.stdout).mark, 'path-fallback', `${label}: fell through to PATH`);
  }

  // Positive contrast: absolute paths to those same binaries win over PATH.
  for (const [absFile, expectedMark] of [[relBin.file, 'rel-bin'], [relSpace.file, 'rel-space']]) {
    const home = path.join(s.dir, `home-abs-${expectedMark}`);
    fs.writeFileSync(path.join(agyConfigDir(home), 'node-path'), `${absFile}\n`);
    const r = runAgyLauncher(s, { home, cwd: cwdWithNode, pathEnv: basePath, args: [script] });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).mark, expectedMark, `absolute ${expectedMark} wins over PATH`);
  }
});

test('issue-148.1a a node binary inside gcloud-dir does not hijack Node selection in run-node.sh', posixOnly, (t) => {
  const s = scratch(t, 'issue148-runnode-hijack-');
  const decoy = fakeNode(s, 'gcloud-with-node', '28.0.0', { mark: null });
  const recorded = fakeNode(s, 'recorded-26', '26.1.0', { mark: 'recorded' });
  const pathNode = fakeNode(s, 'path-26', '26.0.0', { mark: 'from-path' });
  const script = echoScript(s);
  const basePath = `${pathNode.dir}:${path.dirname(REAL_NODE)}:/usr/bin:/bin`;

  // With node-path set: decoy inside gcloud-dir must not override node-path.
  const home1 = path.join(s.dir, 'home-1');
  const cfg1 = agyConfigDir(home1);
  fs.writeFileSync(path.join(cfg1, 'node-path'), `${recorded.file}\n`);
  fs.writeFileSync(path.join(cfg1, 'gcloud-dir'), `${decoy.dir}\n`);
  const r1 = runAgyLauncher(s, { home: home1, pathEnv: basePath, args: [script] });
  assert.equal(r1.status, 0, `with node-path: stderr=${r1.stderr}`);
  const out1 = JSON.parse(r1.stdout);
  assert.equal(out1.mark, 'recorded', 'node-path wins over decoy in gcloud-dir');
  assert.equal(out1.path, `${decoy.dir}:${basePath}`, 'gcloud-dir still prepended to launched PATH');

  // Without node-path: PATH node wins over decoy inside gcloud-dir.
  const home2 = path.join(s.dir, 'home-2');
  const cfg2 = agyConfigDir(home2);
  fs.writeFileSync(path.join(cfg2, 'gcloud-dir'), `${decoy.dir}\n`);
  const r2 = runAgyLauncher(s, { home: home2, pathEnv: basePath, args: [script] });
  assert.equal(r2.status, 0, `without node-path: stderr=${r2.stderr}`);
  const out2 = JSON.parse(r2.stdout);
  assert.equal(out2.mark, 'from-path', 'PATH wins over decoy in gcloud-dir');
  assert.equal(out2.path, `${decoy.dir}:${basePath}`, 'gcloud-dir still prepended to launched PATH');
});

test('issue-148.1a run-node.sh does not expand PATH globs (*) and skips a directory named node', posixOnly, (t) => {
  const s = scratch(t, 'issue148-runnode-glob-');
  const home = path.join(s.dir, 'home');
  fs.mkdirSync(home, { recursive: true });

  // Decoy Node 28 matched by `<glob-root>/*` and `<glob-root>/d?c`.
  fakeNode(s, path.join('glob-root', 'dec'), '28.0.0', { mark: null });
  const dirNode = path.join(s.dir, 'dir-named-node');
  fs.mkdirSync(path.join(dirNode, 'node'), { recursive: true });
  fs.chmodSync(path.join(dirNode, 'node'), 0o755);

  const good = fakeNode(s, 'good-26', '26.2.0', { mark: 'safe-node' });
  const script = echoScript(s);
  const globRoot = path.join(s.dir, 'glob-root');
  const pathEnv = `${globRoot}/*:${globRoot}/d?c:${dirNode}:${good.dir}:${path.dirname(REAL_NODE)}:/usr/bin:/bin`;

  const r = runAgyLauncher(s, { home, pathEnv, args: [script] });
  assert.equal(r.status, 0, `must not run glob decoy or fail on dir named node; stderr=${r.stderr}`);
  assert.equal(JSON.parse(r.stdout).mark, 'safe-node');
});

// ============================================================ Point 1b: Antigravity sidecar start.sh

test('issue-148.1b start.sh under empty PATH="" reads node-path and gcloud-dir (spaces, CRLF, no head/tr) and sets PATH=<gcloud-dir> with no trailing colon', posixOnly, (t) => {
  const s = scratch(t, 'issue148-startsh-empty-');
  const home = path.join(s.dir, 'home');
  const cfg = agyConfigDir(home);
  const captureFile = path.join(s.dir, 'captured.json');

  const fake = captureNode(s, 'My Node Bin', captureFile, { filename: 'my-node' });
  const gcloudDir = path.join(s.dir, 'Google Cloud SDK', 'bin folder');
  fs.mkdirSync(gcloudDir, { recursive: true });

  fs.writeFileSync(path.join(cfg, 'node-path'), `${fake.file}\r\n/ignored/node\r\n`);
  fs.writeFileSync(path.join(cfg, 'gcloud-dir'), `${gcloudDir}\r\n/ignored/gcloud\r\n`);

  // 1) Empty PATH=""
  const rEmpty = spawnSync('/bin/sh', ['./start.sh'], {
    cwd: sidecarDir,
    env: envWithoutOrca({ HOME: home, PATH: '' }),
    encoding: 'utf8',
    timeout: 3000,
  });
  assert.equal(rEmpty.error, undefined, rEmpty.error?.message);
  assert.equal(rEmpty.status, 0, `empty PATH exit 0; stderr: ${rEmpty.stderr}`);
  assert.ok(fs.existsSync(captureFile), 'recorded node-path executed under empty PATH=""');
  const capEmpty = JSON.parse(fs.readFileSync(captureFile, 'utf8'));
  assert.match(capEmpty.argv[0] ?? '', /main\.js$/, `passes main.js: ${JSON.stringify(capEmpty.argv)}`);
  assert.equal(capEmpty.path, gcloudDir, 'PATH equals gcloud-dir with NO trailing colon');

  // 2) Non-empty PATH
  fs.rmSync(captureFile);
  const rNonEmpty = spawnSync('/bin/sh', ['./start.sh'], {
    cwd: sidecarDir,
    env: envWithoutOrca({ HOME: home, PATH: '/usr/bin:/bin' }),
    encoding: 'utf8',
    timeout: 3000,
  });
  assert.equal(rNonEmpty.status, 0, `non-empty PATH exit 0; stderr: ${rNonEmpty.stderr}`);
  const capNonEmpty = JSON.parse(fs.readFileSync(captureFile, 'utf8'));
  assert.equal(capNonEmpty.path, `${gcloudDir}:/usr/bin:/bin`, 'gcloud-dir prepended to non-empty PATH');

  // 3) No trailing newline in either file under PATH=""
  fs.rmSync(captureFile);
  fs.writeFileSync(path.join(cfg, 'node-path'), fake.file);
  fs.writeFileSync(path.join(cfg, 'gcloud-dir'), gcloudDir);
  const rNoNl = spawnSync('/bin/sh', ['./start.sh'], {
    cwd: sidecarDir,
    env: envWithoutOrca({ HOME: home, PATH: '' }),
    encoding: 'utf8',
    timeout: 3000,
  });
  assert.equal(rNoNl.status, 0, `no trailing newline exit 0; stderr: ${rNoNl.stderr}`);
  assert.equal(JSON.parse(fs.readFileSync(captureFile, 'utf8')).path, gcloudDir);
});

test('issue-148.1b start.sh leaves PATH unchanged when gcloud-dir is missing, empty, CRLF-only, relative (even matching cwd), nonexistent, or a regular file', posixOnly, (t) => {
  const s = scratch(t, 'issue148-startsh-badgcloud-');
  const cwdWithSdk = path.join(s.dir, 'cwd-with-sdk');
  fs.mkdirSync(path.join(cwdWithSdk, 'SDK bin'), { recursive: true });
  fs.mkdirSync(path.join(cwdWithSdk, 'sdk-dot'), { recursive: true });
  const regularFile = path.join(s.dir, 'plain-file');
  fs.writeFileSync(regularFile, 'plain\n');

  const cases = [
    ['missing', null],
    ['empty', ''],
    ['CRLF only', '\r\n'],
    ['relative with space', 'SDK bin\n'],
    ['relative ./sdk-dot', './sdk-dot\n'],
    ['nonexistent absolute dir', `${path.join(s.dir, 'no-such-dir')}\n`],
    ['regular file', `${regularFile}\n`],
  ];

  for (const [label, content] of cases) {
    const home = path.join(s.dir, `home-${label.replace(/\W+/g, '-')}`);
    const cfg = agyConfigDir(home);
    const capFile = path.join(s.dir, `cap-${label.replace(/\W+/g, '-')}.json`);
    const fake = captureNode(s, `node-${label.replace(/\W+/g, '-')}`, capFile);
    fs.writeFileSync(path.join(cfg, 'node-path'), `${fake.file}\n`);
    if (content !== null) fs.writeFileSync(path.join(cfg, 'gcloud-dir'), content);

    for (const basePath of ['', '/usr/bin:/bin']) {
      if (fs.existsSync(capFile)) fs.rmSync(capFile);
      const r = spawnSync('/bin/sh', [START_SH], {
        cwd: cwdWithSdk,
        env: envWithoutOrca({ HOME: home, PATH: basePath }),
        encoding: 'utf8',
        timeout: 3000,
      });
      assert.equal(r.error, undefined, r.error?.message);
      assert.equal(r.status, 0, `${label} (PATH=${JSON.stringify(basePath)}): stderr=${r.stderr}`);
      assert.equal(
        JSON.parse(fs.readFileSync(capFile, 'utf8')).path,
        basePath,
        `${label} (PATH=${JSON.stringify(basePath)}): PATH unchanged`,
      );
    }
  }
});

test('issue-148.1b start.sh ignores relative node-path (even matching cwd) and waits cleanly until SIGTERM; absolute path contrast executes immediately', posixOnly, async (t) => {
  const s = scratch(t, 'issue148-startsh-relnode-');
  const cwdWithNode = path.join(s.dir, 'cwd-with-node');
  fs.mkdirSync(cwdWithNode, { recursive: true });
  const marker = path.join(s.dir, 'rel-node-ran.json');
  const relNode = captureNode(s, path.join('cwd-with-node', 'bin'), marker, { filename: 'node', exitCode: 97 });

  const homeRel = path.join(s.dir, 'home-rel');
  fs.writeFileSync(path.join(agyConfigDir(homeRel), 'node-path'), './bin/node\n');

  for (const pathEnv of ['/usr/bin:/bin', '']) {
    const child = spawn('/bin/sh', [START_SH], {
      cwd: cwdWithNode,
      env: envWithoutOrca({ HOME: homeRel, PATH: pathEnv }),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d) => { stderr += d; });
    const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await exited;
    });

    await waitFor(() => stderr.includes('\n') || child.exitCode !== null, {
      timeoutMs: 5000,
      what: `one log line for ignored relative node-path (PATH=${JSON.stringify(pathEnv)})`,
    });
    await sleep(300);
    assert.equal(fs.existsSync(marker), false, `relative node-path must NOT be executed (PATH=${JSON.stringify(pathEnv)})`);
    assert.equal(child.exitCode, null, `waits cleanly instead of running relative node-path (PATH=${JSON.stringify(pathEnv)})`);

    child.kill('SIGTERM');
    const { code, signal } = await within(exited, 5000, 'start.sh SIGTERM exit');
    assert.equal(signal, null, `clean SIGTERM handling (got signal ${signal})`);
    assert.equal(code, 0, `exit 0 on SIGTERM; stderr: ${stderr}`);
  }

  // Positive contrast: the same executable written as an absolute path runs immediately under PATH="".
  const okCapture = path.join(s.dir, 'abs-node-ran.json');
  const absNode = captureNode(s, path.join('cwd-with-node', 'abs-bin'), okCapture, { filename: 'node', exitCode: 0 });
  const homeAbs = path.join(s.dir, 'home-abs');
  fs.writeFileSync(path.join(agyConfigDir(homeAbs), 'node-path'), `${absNode.file}\n`);
  const rAbs = spawnSync('/bin/sh', [START_SH], {
    cwd: cwdWithNode,
    env: envWithoutOrca({ HOME: homeAbs, PATH: '' }),
    encoding: 'utf8',
    timeout: 3000,
  });
  assert.equal(rAbs.status, 0, `absolute node-path contrast: stderr=${rAbs.stderr}`);
  assert.ok(fs.existsSync(okCapture), 'absolute node-path ran immediately');
  assert.notEqual(relNode.file, absNode.file);
});

test('issue-148.1b start.sh exits 0 immediately without running node-path or touching ~/.agent-msg when any ORCA_* var (including empty ORCA_X="" and non-shell names ORCA_A-B=1, ORCA_A.B=1) is set under empty PATH=""', posixOnly, async (t) => {
  const s = scratch(t, 'issue148-startsh-orca-empty-');
  const home = path.join(s.dir, 'home');
  const ranMarker = path.join(s.dir, 'node-ran.json');
  const fake = captureNode(s, 'node-bin', ranMarker, { exitCode: 0 });
  fs.writeFileSync(path.join(agyConfigDir(home), 'node-path'), `${fake.file}\n`);

  for (const [label, orcaEnv, nonShellName] of [
    ['ORCA_PANE_KEY', { ORCA_PANE_KEY: 'pane-1' }, false],
    ['empty ORCA_X=""', { ORCA_X: '' }, false],
    ['non-shell-identifier ORCA_A-B=1', { 'ORCA_A-B': '1' }, true],
    ['non-shell-identifier ORCA_A.B=1', { 'ORCA_A.B': '1' }, true],
  ]) {
    await t.test(label, (st) => {
      if (nonShellName) {
        const [[name, value]] = Object.entries(orcaEnv);
        const probe = spawnSync('/bin/sh', ['-c', '/usr/bin/env'], {
          env: envWithoutOrca({ PATH: '', [name]: value }),
          encoding: 'utf8',
          timeout: 3000,
        });
        assert.equal(probe.error, undefined, probe.error?.message);
        assert.equal(probe.status, 0, `/bin/sh -c /usr/bin/env probe for ${name}=${value} exited ${probe.status}: ${probe.stderr}`);
        const passedThrough = probe.stdout.split('\n').includes(`${name}=${value}`);
        if (!passedThrough) {
          const reason = `/bin/sh dropped non-shell-identifier ${name}=${value} before starting /usr/bin/env`;
          st.diagnostic(reason);
          st.skip(reason);
          return;
        }
      }

      if (fs.existsSync(ranMarker)) fs.rmSync(ranMarker);
      const r = spawnSync('/bin/sh', ['./start.sh'], {
        cwd: sidecarDir,
        env: envWithoutOrca({ HOME: home, PATH: '', ...orcaEnv }),
        encoding: 'utf8',
        timeout: 3000,
      });
      assert.equal(r.error, undefined, r.error?.message);
      assert.equal(r.status, 0, `${label} under PATH="": exit 0; stderr: ${r.stderr}`);
      assert.equal(r.stderr, '', `${label} under PATH="": no stderr errors`);
      assert.equal(fs.existsSync(ranMarker), false, `${label}: node-path was not executed`);

      const emptyHome = path.join(s.dir, `empty-home-${label.replace(/\W+/g, '-')}`);
      fs.mkdirSync(emptyHome, { recursive: true });
      const rEmpty = spawnSync('/bin/sh', ['./start.sh'], {
        cwd: sidecarDir,
        env: envWithoutOrca({ HOME: emptyHome, PATH: '', ...orcaEnv }),
        encoding: 'utf8',
        timeout: 3000,
      });
      assert.equal(rEmpty.error, undefined, rEmpty.error?.message);
      assert.equal(rEmpty.status, 0, `${label} empty home under PATH="": exit 0; stderr: ${rEmpty.stderr}`);
      assert.equal(rEmpty.stderr, '', `${label} empty home under PATH="": no stderr errors`);
      assert.deepEqual(listTree(emptyHome), [], `${label}: did not touch or create ~/.agent-msg`);
    });
  }

  // Positive contrast: without any ORCA_* var under PATH="", start.sh runs node-path.
  if (fs.existsSync(ranMarker)) fs.rmSync(ranMarker);
  const rContrast = spawnSync('/bin/sh', ['./start.sh'], {
    cwd: sidecarDir,
    env: envWithoutOrca({ HOME: home, PATH: '' }),
    encoding: 'utf8',
    timeout: 3000,
  });
  assert.equal(rContrast.error, undefined, rContrast.error?.message);
  assert.equal(rContrast.status, 0, `no ORCA_* contrast under PATH="": exit 0; stderr: ${rContrast.stderr}`);
  assert.equal(fs.existsSync(ranMarker), true, 'without any ORCA_* var under PATH="", node-path ran');
});

test('issue-148.1b start.sh when not set up under empty PATH="" logs 1 line, stays alive without spinning, and exits 0 on SIGTERM', posixOnly, async (t) => {
  const s = scratch(t, 'issue148-startsh-nosetup-empty-');
  const home = path.join(s.dir, 'home');
  fs.mkdirSync(home, { recursive: true });

  const child = spawn('/bin/sh', ['./start.sh'], {
    cwd: sidecarDir,
    env: envWithoutOrca({ HOME: home, PATH: '' }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (d) => { stderr += d; });
  const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
  });

  await waitFor(() => stderr.includes('\n'), { timeoutMs: 5000, what: 'one log line on stderr under PATH=""' });
  await sleep(450);
  assert.equal(child.exitCode, null, 'still alive (not exiting in a restart loop)');
  const lines = stderr.trim().split('\n').filter(Boolean);
  assert.equal(lines.length, 1, `exactly 1 stderr line (no spinning/not-found spam): ${JSON.stringify(lines)}`);
  assert.doesNotMatch(lines[0], /not found/i, `stderr line is setup notice, not command-not-found: ${lines[0]}`);
  assert.deepEqual(listTree(home), [], 'nothing created under home');

  child.kill('SIGTERM');
  const { code, signal } = await within(exited, 5000, 'start.sh SIGTERM under PATH=""');
  assert.equal(signal, null, `clean SIGTERM exit (got signal ${signal})`);
  assert.equal(code, 0, `exit 0 on SIGTERM; stderr: ${stderr}`);
});

// ============================================================ Point 2: Tool server lease release on stdin EOF

test('issue-148.2 startAntigravityToolServer releases transient lease AT ONCE on stdin EOF during slow send, keeps store open until closed, and late publish writes nothing', { timeout: 30_000 }, async (t) => {
  const { startAntigravityToolServer } = await loadServer();
  const { ticketFor } = await loadPreToolUse();

  const s = scratch(t, 'issue148-srv-eof-');
  const agy = makeHome(s, 'agy', 'antigravity', { machine: 'mac-a', account: 'a-msg@example.com' });
  const peer = makeHome(s, 'peer', 'claude-code', { machine: 'mac-b', account: 'b-msg@example.com' });
  const google = fakeGoogle({ emptyWaitMs: 20 });
  google.addSubscription(`inbox-${agy.id}`);
  google.addSubscription(`dir-${agy.id}`);
  google.addSubscription(`inbox-${peer.id}`);
  google.addSubscription(`dir-${peer.id}`);

  const store = openStore(path.join(agy.dir, 'store.db'));
  s.onCleanup(() => store.close());
  const now = Date.now() - MINUTE;
  befriendOn(store, agy.identity, peer.identity, {
    now,
    cardOpts: { now, address: peer.address, account: peer.account },
  });
  setIdentity(store, 'conv-kb', 'kb');

  const paused = pausedNoticePublish(google.client('agy-tool'));
  const { input, output } = mcpStreams();
  const client = mcpClient(input, output, { timeoutMs: 15_000 });
  const server = await startAntigravityToolServer({
    home: agy.home,
    env: {},
    parentExecutable: APP_LS,
    input,
    output,
    pubsub: paused.pubsub,
    tokens: TOKENS,
    certs,
    submitTimeoutMs: 2500,
    pollMs: 20,
    takeoverMs: 600_000, // huge so release can ONLY come from stdin EOF
    renewMs: 50,
    leaseRetryMs: 20,
  });

  let closedResolved = false;
  server.closed.then(() => { closedResolved = true; });
  let sendPromise;
  let sendSettled = false;

  try {
    assert.equal(server.on, true);
    await client.initialize();

    const decision = JSON.parse(
      ticketFor({
        input: lazyToolInput({
          conversationId: 'conv-kb',
          toolName: 'send',
          args: { to: `${peer.address}/alpha`, body: 'slow send during EOF', wake: false },
        }),
        env: {},
        home: agy.home,
      }),
    );
    sendPromise = client.call('send', decision.overwrite.Arguments);
    sendPromise.finally(() => { sendSettled = true; });

    await waitFor(() => pendingNoticeOutbox(store).length === 1, { timeoutMs: 5000, what: 'pending outbox row' });
    await within(paused.started, 5000, 'slow notice publish to start');

    const beforeEof = leaseRow(store);
    assert.ok(beforeEof.holder !== null && beforeEof.heartbeat > 0, `set-up: transient lease held (${JSON.stringify(beforeEof)})`);

    // Close stdin while the slow publish is still paused.
    client.end();

    // Transient lease must be released AT ONCE while send is still pending and before server.closed resolves.
    await waitFor(() => leaseRow(store).holder === null && leaseRow(store).heartbeat === 0, {
      timeoutMs: 1500,
      intervalMs: 10,
      what: 'transient lease to be released immediately on stdin EOF',
    });
    assert.equal(sendSettled, false, 'in-flight send is still pending when lease is released');
    assert.equal(closedResolved, false, 'server.closed has not resolved while send is still pending');

    // Another Lease with takeoverMs=600_000 can acquire immediately without waiting 45 s.
    const otherStore = openStore(path.join(agy.dir, 'store.db'));
    s.onCleanup(() => otherStore.close());
    const newcomer = new Lease(otherStore, { holder: 'restarted-sidecar', takeoverMs: 600_000, renewMs: 60_000 });
    s.onCleanup(() => newcomer.release());
    assert.equal(newcomer.tryAcquire(), true, 'another Lease acquires immediately after stdin EOF');

    // Unblock the late publish after EOF: it must write nothing to store.db and publish nothing.
    paused.release();
    const sendResult = await within(sendPromise, 5000, 'in-flight send to finish cleanly with store still open');
    assert.ok(sendResult && Array.isArray(sendResult.content), 'send returned a clean MCP tool result (store stayed open)');
    const text = sendResult.content.map((c) => c.text).join('');
    assert.doesNotMatch(text, /database.*closed|not open/i, `no closed-store error: ${text}`);

    await within(server.closed, 5000, 'server.closed after send finishes');
    assert.equal(closedResolved, true);
    assert.equal(google.published.filter((p) => p.topic === 'messages').length, 0, 'late publish wrote/published nothing');
    assert.equal(pendingNoticeOutbox(store).length, 1, 'outbox row remains pending');
    assert.deepEqual(client.checkOnlyJsonLines(), [], 'only JSON-RPC lines emitted');
  } finally {
    paused.release();
    sendPromise?.catch(() => {});
    client.end();
    await within(server.closed, 5000, 'server cleanup').catch(() => {});
  }
});

test('issue-148.2 restarted sidecar takes the lease released on tool-server EOF and drains the pending send while store stays open', { timeout: 30_000 }, async (t) => {
  const { startAntigravityToolServer } = await loadServer();
  const { startAntigravityMailroom } = await loadMailroom();
  const { ticketFor } = await loadPreToolUse();

  const s = scratch(t, 'issue148-srv-eof-handoff-');
  const agy = makeHome(s, 'agy', 'antigravity', { machine: 'mac-a', account: 'a-msg@example.com' });
  const peer = makeHome(s, 'peer', 'claude-code', { machine: 'mac-b', account: 'b-msg@example.com' });
  const google = fakeGoogle({ emptyWaitMs: 20 });
  google.addSubscription(`inbox-${agy.id}`);
  google.addSubscription(`dir-${agy.id}`);
  google.addSubscription(`inbox-${peer.id}`);
  google.addSubscription(`dir-${peer.id}`);

  const store = openStore(path.join(agy.dir, 'store.db'));
  s.onCleanup(() => store.close());
  const now = Date.now() - MINUTE;
  befriendOn(store, agy.identity, peer.identity, {
    now,
    cardOpts: { now, address: peer.address, account: peer.account },
  });
  setIdentity(store, 'conv-kb', 'kb');

  const paused = pausedNoticePublish(google.client('agy-tool'));
  const { input, output } = mcpStreams();
  const client = mcpClient(input, output, { timeoutMs: 15_000 });
  const server = await startAntigravityToolServer({
    home: agy.home,
    env: {},
    parentExecutable: APP_LS,
    input,
    output,
    pubsub: paused.pubsub,
    tokens: TOKENS,
    certs,
    submitTimeoutMs: 10_000,
    pollMs: 20,
    takeoverMs: 600_000,
    renewMs: 50,
    leaseRetryMs: 20,
  });

  let sidecar = null;
  let sendPromise;
  const errors = [];
  try {
    await client.initialize();
    const decision = JSON.parse(
      ticketFor({
        input: lazyToolInput({
          conversationId: 'conv-kb',
          toolName: 'send',
          args: { to: `${peer.address}/alpha`, body: 'handed off on EOF', wake: false },
        }),
        env: {},
        home: agy.home,
      }),
    );
    sendPromise = client.call('send', decision.overwrite.Arguments);
    await within(paused.started, 5000, 'tool server notice publish to start');

    client.end();
    await waitFor(() => leaseHolder(store) === null, {
      timeoutMs: 1500,
      intervalMs: 10,
      what: 'lease released on EOF',
    });

    // Sidecar with takeoverMs=600_000 takes over immediately and publishes the pending row.
    sidecar = await startAntigravityMailroom({
      home: agy.home,
      env: {},
      pubsub: google.client('sidecar-new'),
      tokens: TOKENS,
      certs,
      checkChat: async () => ({ status: 'open', runState: 'IDLE' }),
      sendMessage: async () => true,
      wakeEveryMs: 50,
      log: () => {},
      mailroom: { ...FAST, takeoverMs: 600_000, renewMs: 1000, onError: (e) => errors.push(e) },
    });
    await waitFor(() => sidecar.mailroom.state === 'active', { timeoutMs: 5000, what: 'sidecar active' });

    const res = await within(sendPromise, 10_000, 'in-flight send observes sidecar publish');
    assert.equal(res.isError, false, res.content[0].text);
    assert.match(res.content[0].text, /^published;/, res.content[0].text);

    paused.release();
    await within(server.closed, 5000, 'tool server closed');
    const published = google.published.filter((p) => p.topic === 'messages');
    assert.equal(published.length, 1, 'exactly one notice published');
    assert.equal(published[0].client, 'sidecar-new', 'published by the restarted sidecar');
    assert.deepEqual(errors, [], 'no mailroom errors');
  } finally {
    paused.release();
    sendPromise?.catch(() => {});
    client.end();
    if (sidecar) await within(sidecar.stop(), 5000, 'sidecar stop').catch(() => {});
    await within(server.closed, 5000, 'server cleanup').catch(() => {});
  }
});

test('issue-148.2 startAntigravityToolServer cancels leaseRetryMs timer on stdin EOF and never acquires the lease after EOF', { timeout: 30_000 }, async (t) => {
  const { startAntigravityToolServer } = await loadServer();
  const { ticketFor } = await loadPreToolUse();

  const s = scratch(t, 'issue148-srv-retry-eof-');
  const agy = makeHome(s, 'agy', 'antigravity', { machine: 'mac-a', account: 'a-msg@example.com' });
  const peer = makeHome(s, 'peer', 'claude-code', { machine: 'mac-b', account: 'b-msg@example.com' });
  const google = fakeGoogle({ emptyWaitMs: 20 });
  google.addSubscription(`inbox-${agy.id}`);
  google.addSubscription(`dir-${agy.id}`);
  google.addSubscription(`inbox-${peer.id}`);
  google.addSubscription(`dir-${peer.id}`);

  const store = openStore(path.join(agy.dir, 'store.db'));
  s.onCleanup(() => store.close());
  const now = Date.now() - MINUTE;
  befriendOn(store, agy.identity, peer.identity, {
    now,
    cardOpts: { now, address: peer.address, account: peer.account },
  });
  setIdentity(store, 'conv-kb', 'kb');

  // External holder holds the lease so the tool server must wait on leaseRetryMs.
  const extLease = new Lease(store, { holder: 'external-holder', takeoverMs: 600_000, renewMs: 60_000 });
  s.onCleanup(() => extLease.release());
  assert.equal(extLease.tryAcquire(), true, 'set-up: external holder holds lease');

  const { input, output } = mcpStreams();
  const client = mcpClient(input, output, { timeoutMs: 15_000 });
  const server = await startAntigravityToolServer({
    home: agy.home,
    env: {},
    parentExecutable: APP_LS,
    input,
    output,
    pubsub: google.client('agy-tool-retry'),
    tokens: TOKENS,
    certs,
    submitTimeoutMs: 700,
    pollMs: 20,
    takeoverMs: 600_000,
    renewMs: 50,
    leaseRetryMs: 25,
  });

  let sendPromise;
  try {
    await client.initialize();
    const decision = JSON.parse(
      ticketFor({
        input: lazyToolInput({
          conversationId: 'conv-kb',
          toolName: 'send',
          args: { to: `${peer.address}/alpha`, body: 'waiting on retry when EOF', wake: false },
        }),
        env: {},
        home: agy.home,
      }),
    );
    sendPromise = client.call('send', decision.overwrite.Arguments);
    await waitFor(() => pendingNoticeOutbox(store).length === 1, { timeoutMs: 5000, what: 'pending outbox row' });
    await sleep(80); // let retry timer arm and tick while external holder holds the lease

    const genBeforeRelease = leaseRow(store).generation;
    assert.equal(leaseHolder(store), 'external-holder', 'set-up: external holder still holds lease');

    // Close stdin BEFORE external holder releases the lease.
    client.end();
    await sleep(30);
    extLease.release();

    // Poll across several leaseRetryMs intervals: tool server must NEVER acquire the lease after EOF.
    const deadline = Date.now() + 250;
    while (Date.now() < deadline) {
      const row = leaseRow(store);
      assert.equal(row.holder, null, `tool server must not acquire lease after EOF (got ${row.holder})`);
      assert.equal(row.generation, genBeforeRelease, 'lease generation must not advance after EOF');
      await sleep(15);
    }

    await within(sendPromise, 5000, 'send settles after submitTimeoutMs');
    await within(server.closed, 5000, 'server.closed resolves');
    assert.equal(google.published.filter((p) => p.topic === 'messages').length, 0, 'nothing published after EOF');
    assert.equal(pendingNoticeOutbox(store).length, 1, 'outbox row remains pending');
  } finally {
    extLease.release();
    sendPromise?.catch(() => {});
    client.end();
    await within(server.closed, 5000, 'server cleanup').catch(() => {});
  }
});

// ============================================================ Point 3: Waker & Sidecar stop

test('issue-148.3a agentapiSender respects { signal }: pre-aborted returns unknown without running; aborting kills SIGTERM-trapping child with SIGKILL and reaps it', posixOnly, async (t) => {
  const { agentapiSender } = await loadWaker();
  const s = scratch(t, 'issue148-agentapi-sig-');

  // 1) Pre-aborted signal returns 'unknown' without running `run`.
  let runCalls = 0;
  const fakeSend = agentapiSender({
    exe: '/Applications/Antigravity.app/Contents/Resources/bin/antigravity',
    run: async () => {
      runCalls += 1;
      return { stdout: '{}', stderr: '' };
    },
    timeoutMs: 15_000,
  });
  const preAborted = new AbortController();
  preAborted.abort();
  assert.equal(
    await fakeSend('conv-1', 'agent-msg: 1 unread for kb', { signal: preAborted.signal }),
    'unknown',
    'pre-aborted signal resolves unknown',
  );
  assert.equal(runCalls, 0, 'pre-aborted signal never invokes child');

  // Positive contrast: non-aborted signal invokes child and returns true.
  const fresh = new AbortController();
  assert.equal(
    await fakeSend('conv-1', 'agent-msg: 1 unread for kb', { signal: fresh.signal }),
    true,
    'non-aborted signal runs and returns true',
  );
  assert.equal(runCalls, 1);

  // 2) Real SIGTERM-trapping child aborted via signal -> SIGKILL, reaped before resolving 'unknown' promptly.
  const surrogate = makeHangingAgentapiSurrogate(t, s, 'agentapi-abort');
  const realSend = agentapiSender({ exe: surrogate.exePath, timeoutMs: 15_000 });
  const ac = new AbortController();
  const pending = realSend('conv-1', 'agent-msg: 1 unread for kb', { signal: ac.signal });

  await waitFor(() => fs.existsSync(surrogate.pidFile), {
    timeoutMs: 5000,
    what: 'agentapi surrogate child to start',
  });
  const pid = readPid(surrogate.pidFile);
  surrogate.trackPid(pid);
  assert.equal(isAlive(pid), true, 'set-up: child is alive before abort');

  const t0 = Date.now();
  ac.abort();
  const outcome = await within(pending, 3000, 'agentapiSender to resolve unknown on abort');
  const elapsed = Date.now() - t0;
  assert.equal(outcome, 'unknown', 'aborted child resolves unknown');
  assert.ok(elapsed < 3000, `resolved promptly on abort (${elapsed} ms)`);
  assert.equal(isAlive(pid), false, 'SIGTERM-trapping child killed with SIGKILL and reaped before resolving');
  assert.equal(fs.existsSync(surrogate.markerFile), false, 'child never completed its sleep');
});

test('issue-148.3a conversationChecker respects { signal } and aborts an in-flight fetch promptly', { timeout: 15_000 }, async () => {
  const { conversationChecker } = await loadWaker();

  const fetchEntered = deferred();
  let seenSignal = null;
  const hangingFetch = (_url, init) =>
    new Promise((resolve, reject) => {
      seenSignal = init?.signal ?? null;
      fetchEntered.resolve();
      const onAbort = () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
      if (init?.signal?.aborted) return onAbort();
      init?.signal?.addEventListener('abort', onAbort, { once: true });
    });

  const check = conversationChecker({
    lsAddress: '127.0.0.1:4321',
    csrfToken: 'tok',
    fetch: hangingFetch,
    timeoutMs: 15_000,
  });

  const ac = new AbortController();
  const pending = check('conv-1', { signal: ac.signal });
  await within(fetchEntered.promise, 2000, 'fetch to be called');
  assert.ok(seenSignal, 'fetch received an AbortSignal');
  assert.equal(seenSignal.aborted, false, 'signal not yet aborted');

  const t0 = Date.now();
  ac.abort();
  const result = await within(pending, 2000, 'conversationChecker to finish on signal abort');
  assert.equal(seenSignal.aborted, true, 'abort propagated to fetch signal');
  assert.equal(result.status, 'error', `aborted check returns error status: ${JSON.stringify(result)}`);
  assert.ok(Date.now() - t0 < 2000, 'aborted promptly without waiting for 15 s timeout');

  // Positive contrast: non-aborted signal with 200 fetch returns open.
  const okCheck = conversationChecker({
    lsAddress: '127.0.0.1:4321',
    csrfToken: 'tok',
    fetch: async () => new Response(JSON.stringify({ state: { runState: 'IDLE' } }), { status: 200 }),
    timeoutMs: 5000,
  });
  const okRes = await okCheck('conv-1', { signal: new AbortController().signal });
  assert.equal(okRes.status, 'open');
});

test('issue-148.3a wakeDue passes { signal } only when provided, stops before second chat, and records nothing when aborted during checkChat', async (t) => {
  const { wakeDue, CHANNEL } = await loadWaker();

  // 1) Signal argument forwarding vs omission
  {
    const s = scratch(t, 'issue148-wakedue-opts-');
    const ctx = antigravityStore(s, path.join(s.dir, 'home'));
    setIdentity(ctx.store, 'conv-1', 'kb');
    setIdentity(ctx.store, 'conv-2', 'ops');
    await ctx.seed([
      { n: 1, toBot: 'kb', wake: true },
      { n: 2, toBot: 'ops', wake: true },
    ]);

    const checkArgsNoSig = [];
    const sendArgsNoSig = [];
    await wakeDue(ctx.store, {
      lease: ctx.lease,
      checkChat: async (...args) => { checkArgsNoSig.push(args); return { status: 'open', runState: 'IDLE' }; },
      sendMessage: async (...args) => { sendArgsNoSig.push(args); return true; },
      now: NOW,
      log: () => {},
    });
    assert.equal(checkArgsNoSig[0].length, 1, 'checkChat omits options arg when signal not given');
    assert.equal(sendArgsNoSig[0].length, 2, 'sendMessage omits options arg when signal not given');

    await ctx.seed([{ n: 3, toBot: 'kb', wake: true }], { now: NOW + 1000 });
    const ac = new AbortController();
    const checkArgsSig = [];
    const sendArgsSig = [];
    await wakeDue(ctx.store, {
      lease: ctx.lease,
      checkChat: async (...args) => { checkArgsSig.push(args); return { status: 'open', runState: 'IDLE' }; },
      sendMessage: async (...args) => { sendArgsSig.push(args); return true; },
      now: NOW + 2000,
      log: () => {},
      signal: ac.signal,
    });
    assert.equal(checkArgsSig[0].length, 2, 'checkChat receives { signal } when signal given');
    assert.equal(checkArgsSig[0][1]?.signal, ac.signal);
    assert.equal(sendArgsSig[0].length, 3, 'sendMessage receives { signal } when signal given');
    assert.equal(sendArgsSig[0][2]?.signal, ac.signal);
  }

  // 2) Aborted while checkChat is in flight -> records NO attempt, claims nothing, does NOT call sendMessage.
  {
    const s = scratch(t, 'issue148-wakedue-abort-check-');
    const ctx = antigravityStore(s, path.join(s.dir, 'home'));
    setIdentity(ctx.store, 'conv-1', 'kb');
    const [n1] = await ctx.seed([{ n: 1, toBot: 'kb', wake: true, body: 'ABORT-CHECK-SECRET' }]);

    const ac = new AbortController();
    const checkEntered = deferred();
    const sendCalls = [];
    const logs = [];

    const runPromise = wakeDue(ctx.store, {
      lease: ctx.lease,
      checkChat: async (_chat, opts) => {
        checkEntered.resolve();
        await new Promise((resolve) => opts?.signal?.addEventListener('abort', resolve, { once: true }));
        return { status: 'error', reason: 'aborted' };
      },
      sendMessage: async (...args) => { sendCalls.push(args); return true; },
      now: NOW,
      log: (...a) => logs.push(a.join(' ')),
      signal: ac.signal,
    });

    await within(checkEntered.promise, 2000, 'checkChat to start');
    ac.abort();
    const res = await within(runPromise, 2000, 'wakeDue to stop after checkChat abort');

    assert.deepEqual(res, [], 'returns empty tried list when aborted during checkChat');
    assert.deepEqual(sendCalls, [], 'sendMessage must not be called');
    assert.equal(attemptCount(ctx.store, { messageId: n1.id, chat: 'conv-1', channel: CHANNEL }), 0, 'no attempt recorded');
    assert.deepEqual(claimedIds(ctx.store, 'conv-1'), [], 'nothing claimed in announced');
    assert.deepEqual(logs, [], 'no false failure log when aborted during checkChat');
  }

  // 3) Aborted during sendMessage -> stops before starting second chat, logs 1 line, keeps claim & attempt.
  {
    const s = scratch(t, 'issue148-wakedue-abort-send-');
    const ctx = antigravityStore(s, path.join(s.dir, 'home'));
    setIdentity(ctx.store, 'conv-a', 'kb');
    setIdentity(ctx.store, 'conv-b', 'ops');
    const [n1, n2] = await ctx.seed([
      { n: 1, toBot: 'kb', wake: true, body: 'SECRET-FIRST-CHAT' },
      { n: 2, toBot: 'ops', wake: true, body: 'SECRET-SECOND-CHAT' },
    ]);

    const ac = new AbortController();
    const checked = [];
    const sent = [];
    const logs = [];

    const res = await wakeDue(ctx.store, {
      lease: ctx.lease,
      checkChat: async (chat) => {
        checked.push(chat);
        return { status: 'open', runState: 'IDLE' };
      },
      sendMessage: async (chat, msg) => {
        sent.push([chat, msg]);
        ac.abort();
        return 'unknown';
      },
      now: NOW,
      log: (...a) => logs.push(a.join(' ')),
      signal: ac.signal,
    });

    assert.equal(checked.length, 1, 'did not check second chat after abort');
    assert.equal(sent.length, 1, 'did not send to second chat after abort');
    assert.equal(res.length, 1, 'returns only the first tried chat');
    const firstChat = sent[0][0];
    const firstBot = firstChat === 'conv-a' ? 'kb' : 'ops';
    const firstNotice = firstChat === 'conv-a' ? n1 : n2;
    const secondChat = firstChat === 'conv-a' ? 'conv-b' : 'conv-a';
    const secondNotice = firstChat === 'conv-a' ? n2 : n1;

    assert.deepEqual(claimedIds(ctx.store, firstChat), [firstNotice.id], 'first chat claim kept');
    assert.equal(attemptCount(ctx.store, { messageId: firstNotice.id, chat: firstChat, channel: CHANNEL }), 1, 'first chat attempt kept');
    assert.deepEqual(claimedIds(ctx.store, secondChat), [], 'second chat has no claims');
    assert.equal(attemptCount(ctx.store, { messageId: secondNotice.id, chat: secondChat, channel: CHANNEL }), 0, 'second chat has 0 attempts');
    assertOneUncertainLogLine(logs, {
      bot: firstBot,
      chat: firstChat,
      secrets: ['SECRET-FIRST-CHAT', 'SECRET-SECOND-CHAT'],
    });
  }
});

test('issue-148.3a startAntigravityWaker.stop() returns a Promise that aborts and waits for the in-flight SIGTERM-trapping child to be killed and reaped', posixOnly, async (t) => {
  const { startAntigravityWaker, agentapiSender, CHANNEL } = await loadWaker();
  const s = scratch(t, 'issue148-waker-stop-');
  const surrogate = makeHangingAgentapiSurrogate(t, s, 'waker-direct');
  const ctx = antigravityStore(s, path.join(s.dir, 'home'));
  setIdentity(ctx.store, 'conv-kb', 'kb');
  setIdentity(ctx.store, 'conv-ops', 'ops');

  const [nWake, nPassive, nOps] = await ctx.seed([
    { n: 1, toBot: 'kb', wake: true, body: 'WAKER-STOP-SECRET-KB' },
    { n: 2, toBot: 'kb', wake: false, body: 'WAKER-STOP-PASSIVE-KB' },
    { n: 3, toBot: 'ops', wake: true, body: 'WAKER-STOP-SECRET-OPS' },
  ]);

  // Idle stop() returns a Promise and resolves immediately.
  const idleWaker = startAntigravityWaker({
    store: ctx.store,
    lease: ctx.lease,
    checkChat: async () => ({ status: 'open', runState: 'IDLE' }),
    sendMessage: async () => true,
    everyMs: 60_000,
    clock: () => NOW,
    log: () => {},
  });
  const idleStop = idleWaker.stop();
  assert.equal(typeof idleStop?.then, 'function', 'idle stop() returns a Promise');
  await within(idleStop, 1000, 'idle waker.stop()');

  // Active round with real SIGTERM-trapping child (lease remains held throughout).
  const logs = [];
  const errors = [];
  const waker = startAntigravityWaker({
    store: ctx.store,
    lease: ctx.lease,
    checkChat: async () => ({ status: 'open', runState: 'IDLE' }),
    sendMessage: agentapiSender({ exe: surrogate.exePath, timeoutMs: 15_000 }),
    everyMs: 20,
    clock: () => NOW,
    log: (...a) => logs.push(a.join(' ')),
    onError: (e) => errors.push(e),
  });

  let stopped = false;
  try {
    await waitFor(() => fs.existsSync(surrogate.pidFile), {
      timeoutMs: 10_000,
      what: 'waker to spawn agentapi surrogate child',
    });
    const childPid = readPid(surrogate.pidFile);
    surrogate.trackPid(childPid);
    assert.equal(isAlive(childPid), true, 'set-up: child is alive before waker.stop()');

    stopped = true;
    const stopPromise = waker.stop();
    assert.equal(typeof stopPromise?.then, 'function', 'waker.stop() returns a Promise');
    await within(stopPromise, 5000, 'waker.stop() to kill child and wait for round');

    assert.equal(isAlive(childPid), false, 'SIGTERM-trapping child killed and reaped before stop() resolves');
    assert.equal(fs.existsSync(surrogate.markerFile), false, 'child did not finish sleeping');
    assert.equal(readLaunches(surrogate.launchesFile).length, 1, 'second chat was never woken');

    const launches = readLaunches(surrogate.launchesFile);
    const wokenChat = launches[0].argv[2];
    const wokenBot = wokenChat === 'conv-kb' ? 'kb' : 'ops';
    const wokenIds = wokenChat === 'conv-kb' ? [nWake.id, nPassive.id].sort() : [nOps.id];
    const wokenPrimary = wokenChat === 'conv-kb' ? nWake.id : nOps.id;
    const skippedChat = wokenChat === 'conv-kb' ? 'conv-ops' : 'conv-kb';
    const skippedNotice = wokenChat === 'conv-kb' ? nOps.id : nWake.id;

    assert.deepEqual(claimedIds(ctx.store, wokenChat), wokenIds, 'claims stay in announced');
    assert.equal(attemptCount(ctx.store, { messageId: wokenPrimary, chat: wokenChat, channel: CHANNEL }), 1, 'attempt count stays 1');
    assert.deepEqual(claimedIds(ctx.store, skippedChat), [], 'skipped chat has no claims');
    assert.equal(attemptCount(ctx.store, { messageId: skippedNotice, chat: skippedChat, channel: CHANNEL }), 0, 'skipped chat has 0 attempts');
    assertOneUncertainLogLine(logs, {
      bot: wokenBot,
      chat: wokenChat,
      secrets: ['WAKER-STOP-SECRET-KB', 'WAKER-STOP-PASSIVE-KB', 'WAKER-STOP-SECRET-OPS'],
    });
    assert.deepEqual(errors, [], 'no waker errors');
  } finally {
    if (!stopped) await within(Promise.resolve(waker.stop()), 5000, 'waker cleanup').catch(() => {});
  }
});

test('issue-148.3b startAntigravityMailroom.stop() kills & reaps in-flight SIGTERM-trapping wake child, keeps unknown outcome, skips second chat, logs 1 line, and releases lease', posixOnly, async (t) => {
  const { startAntigravityMailroom } = await loadMailroom();
  const { agentapiSender, CHANNEL } = await loadWaker();
  const { preInvocationFor } = await loadPreInvocation();

  const s = scratch(t, 'issue148-sidecar-stop-');
  const surrogate = makeHangingAgentapiSurrogate(t, s, 'sidecar-surrogate');
  const homeMeta = makeHome(s, 'home', 'antigravity', { machine: 'mac-b', account: 'b-msg@example.com' });
  const google = fakeGoogle({ emptyWaitMs: 20 });
  google.addSubscription(`inbox-${homeMeta.id}`);
  google.addSubscription(`dir-${homeMeta.id}`);

  const base = Date.now() - MINUTE;
  const ctx = antigravityStoreFor(s, homeMeta, { base });
  setIdentity(ctx.store, 'conv-kb', 'kb');
  setIdentity(ctx.store, 'conv-ops', 'ops');

  const secretWake = 'sidecar-stop-secret-wake-kb-148';
  const secretPassive = 'sidecar-stop-secret-passive-kb-148';
  const secretOps = 'sidecar-stop-secret-wake-ops-148';
  const [nWake, nPassive, nOps] = await ctx.seed(
    [
      { n: 1, toBot: 'kb', wake: true, body: secretWake },
      { n: 2, toBot: 'kb', wake: false, body: secretPassive },
      { n: 3, toBot: 'ops', wake: true, body: secretOps },
    ],
    { now: base + 1000 },
  );
  ctx.lease.release();

  const logs = [];
  const errors = [];
  const sc = await startAntigravityMailroom({
    home: homeMeta.home,
    env: {},
    pubsub: google.client('agy-sidecar'),
    tokens: TOKENS,
    certs,
    checkChat: async () => ({ status: 'open', runState: 'IDLE' }),
    sendMessage: agentapiSender({ exe: surrogate.exePath, timeoutMs: 15_000 }),
    wakeEveryMs: 20,
    log: (...a) => logs.push(a.join(' ')),
    mailroom: { ...FAST, onError: (e) => errors.push(e) },
  });

  let stopped = false;
  try {
    assert.equal(sc.on, true);
    assert.equal(sc.ready, true);
    await waitFor(() => fs.existsSync(surrogate.pidFile), {
      timeoutMs: 10_000,
      what: 'sidecar waker to spawn agentapi surrogate child',
    });
    const childPid = readPid(surrogate.pidFile);
    surrogate.trackPid(childPid);
    assert.equal(isAlive(childPid), true, 'set-up: surrogate child is alive before stop()');
    assert.ok(leaseHolder(ctx.store), 'set-up: sidecar holds the lease');

    stopped = true;
    const t0 = Date.now();
    await within(sc.stop(), 5000, 'startAntigravityMailroom.stop()');
    const elapsed = Date.now() - t0;

    // 1 & 2: child killed with SIGKILL and reaped before stop() resolves, promptly.
    assert.equal(isAlive(childPid), false, 'wake child must be killed with SIGKILL and reaped before stop() resolves');
    assert.equal(fs.existsSync(surrogate.markerFile), false, 'stopped wake child never wrote completion marker');
    assert.ok(elapsed < 5000, `stop() resolved promptly (${elapsed} ms)`);

    // Identify which chat ran first (only 1 must have run).
    const launches = readLaunches(surrogate.launchesFile);
    assert.equal(launches.length, 1, 'second chat must NOT be woken when sidecar stops');
    const wokenChat = launches[0].argv[2];
    const wokenBot = wokenChat === 'conv-kb' ? 'kb' : 'ops';
    const wokenIds = wokenChat === 'conv-kb' ? [nWake.id, nPassive.id].sort() : [nOps.id];
    const wokenPrimary = wokenChat === 'conv-kb' ? nWake.id : nOps.id;
    const skippedChat = wokenChat === 'conv-kb' ? 'conv-ops' : 'conv-kb';
    const skippedNotice = wokenChat === 'conv-kb' ? nOps.id : nWake.id;

    // 3: outcome stays unknown — claims & attempt stay, notices stay unread, PreInvocation returns '{}', 1 log line.
    assert.deepEqual(claimedIds(ctx.store, wokenChat), wokenIds, 'announced claim stays for woken chat');
    assert.equal(attemptCount(ctx.store, { messageId: wokenPrimary, chat: wokenChat, channel: CHANNEL }), 1, 'attempts count stays 1');
    for (const id of wokenIds) {
      assert.equal(noticeState(ctx.store, id), 'unread', `notice ${id} stays unread`);
    }
    assert.deepEqual(
      listUnread(ctx.store, { chat: wokenChat }).map((n) => n.messageId).sort(),
      wokenIds,
      'notices remain unread for inbox',
    );
    assert.equal(
      preInvocationFor({ input: preInvocationInput({ conversationId: wokenChat, invocationNum: 0 }), env: {}, home: homeMeta.home }),
      '{}',
      'PreInvocation at invocationNum 0 returns {} (no separate hint)',
    );
    assertOneUncertainLogLine(logs, {
      bot: wokenBot,
      chat: wokenChat,
      secrets: [secretWake, secretPassive, secretOps],
    });

    // 4: second chat untouched.
    assert.deepEqual(claimedIds(ctx.store, skippedChat), [], 'second chat has no claims');
    assert.equal(attemptCount(ctx.store, { messageId: skippedNotice, chat: skippedChat, channel: CHANNEL }), 0, 'second chat has 0 attempts');
    assert.equal(noticeState(ctx.store, skippedNotice), 'unread', 'second chat notice stays unread');

    // 5: lease released after round ends.
    assert.equal(leaseHolder(ctx.store), null, 'lease is released after stop() resolves');
    assert.deepEqual(errors, [], 'no mailroom errors');
  } finally {
    if (!stopped) await within(sc.stop(), 5000, 'sidecar cleanup').catch(() => {});
  }
});

test('issue-148.3b startAntigravityMailroom.stop() releases the lease AT ONCE while wake round is in flight, and late-settling sendMessage (unknown or false) writes nothing (plus fast-exit contrast)', { timeout: 30_000 }, async (t) => {
  const { startAntigravityMailroom } = await loadMailroom();
  const { agentapiSender, CHANNEL } = await loadWaker();

  // Immediate lease release + late-settling sendMessage (both 'unknown' and false).
  for (const lateOutcome of ['unknown', false]) {
    const s = scratch(t, `issue148-sidecar-release-${String(lateOutcome)}-`);
    const homeMeta = makeHome(s, 'home', 'antigravity', { machine: 'mac-b', account: 'b-msg@example.com' });
    const google = fakeGoogle({ emptyWaitMs: 20 });
    google.addSubscription(`inbox-${homeMeta.id}`);
    google.addSubscription(`dir-${homeMeta.id}`);

    const base = Date.now() - MINUTE;
    const ctx = antigravityStoreFor(s, homeMeta, { base });
    setIdentity(ctx.store, 'conv-kb', 'kb');
    setIdentity(ctx.store, 'conv-ops', 'ops');
    const [nKb, nOps] = await ctx.seed(
      [
        { n: 1, toBot: 'kb', wake: true, body: 'LATE-SETTLE-SECRET-KB' },
        { n: 2, toBot: 'ops', wake: true, body: 'LATE-SETTLE-SECRET-OPS' },
      ],
      { now: base + 1000 },
    );
    ctx.lease.release();

    const entered = deferred();
    const releaseSend = deferred();
    let abortObserved = false;
    const checkedChats = [];
    const sentChats = [];
    const logs = [];
    const errors = [];

    const sc = await startAntigravityMailroom({
      home: homeMeta.home,
      env: {},
      pubsub: google.client(`agy-release-${String(lateOutcome)}`),
      tokens: TOKENS,
      certs,
      checkChat: async (chat) => {
        checkedChats.push(chat);
        return { status: 'open', runState: 'IDLE' };
      },
      sendMessage: async (chat, _msg, opts) => {
        sentChats.push(chat);
        entered.resolve();
        if (opts?.signal?.aborted) {
          abortObserved = true;
        } else {
          opts?.signal?.addEventListener('abort', () => { abortObserved = true; }, { once: true });
        }
        await releaseSend.promise;
        return lateOutcome;
      },
      wakeEveryMs: 20,
      log: (...a) => logs.push(a.join(' ')),
      mailroom: { ...FAST, takeoverMs: 600_000, onError: (e) => errors.push(e) },
    });

    let stopPromise = null;
    try {
      await within(entered.promise, 5000, 'sendMessage to start');
      const beforeStop = leaseRow(ctx.store);
      assert.ok(beforeStop.holder !== null && beforeStop.heartbeat > 0, `set-up: sidecar holds lease (${JSON.stringify(beforeStop)})`);

      const t0 = Date.now();
      let stopResolved = false;
      stopPromise = sc.stop();
      stopPromise.then(() => { stopResolved = true; });

      // Lease must be released AT ONCE (< 1 s) while sendMessage is still paused.
      await waitFor(
        () => {
          const row = leaseRow(ctx.store);
          return row.holder === null && row.heartbeat === 0;
        },
        { timeoutMs: 1000, intervalMs: 10, what: `lease released immediately on stop() (lateOutcome=${String(lateOutcome)})` },
      );
      const releaseMs = Date.now() - t0;
      assert.ok(releaseMs < 1000, `lease released within 1 s (${releaseMs} ms, lateOutcome=${String(lateOutcome)})`);
      assert.equal(abortObserved, true, `waker aborted in-flight sendMessage signal (lateOutcome=${String(lateOutcome)})`);

      // stop() still waits for the paused round after releasing the lease.
      await sleep(100);
      assert.equal(stopResolved, false, `stop() waits for paused round after releasing lease (lateOutcome=${String(lateOutcome)})`);

      // Another Lease with huge takeoverMs can acquire immediately while sendMessage is still paused.
      const otherStore = openStore(path.join(homeMeta.dir, 'store.db'));
      s.onCleanup(() => otherStore.close());
      const newcomer = new Lease(otherStore, { holder: 'restarted-sidecar', takeoverMs: 600_000, renewMs: 60_000 });
      s.onCleanup(() => newcomer.release());
      assert.equal(newcomer.tryAcquire(), true, `another Lease acquires immediately while sendMessage is paused (lateOutcome=${String(lateOutcome)})`);
      newcomer.release();

      // Now let the paused sendMessage settle AFTER lease release: writes nothing, 1 log line, no second chat.
      releaseSend.resolve();
      await within(stopPromise, 5000, `sidecar stop() after lateOutcome=${String(lateOutcome)}`);

      assert.equal(checkedChats.length, 1, `no second chat checked (lateOutcome=${String(lateOutcome)})`);
      assert.equal(sentChats.length, 1, `no second chat woken (lateOutcome=${String(lateOutcome)})`);
      const wokenChat = sentChats[0];
      const wokenBot = wokenChat === 'conv-kb' ? 'kb' : 'ops';
      const wokenNotice = wokenChat === 'conv-kb' ? nKb : nOps;
      const skippedChat = wokenChat === 'conv-kb' ? 'conv-ops' : 'conv-kb';
      const skippedNotice = wokenChat === 'conv-kb' ? nOps : nKb;

      assert.deepEqual(claimedIds(ctx.store, wokenChat), [wokenNotice.id], `announced claim stays after lease release (lateOutcome=${String(lateOutcome)})`);
      assert.equal(attemptCount(ctx.store, { messageId: wokenNotice.id, chat: wokenChat, channel: CHANNEL }), 1, `attempts count stays 1 (lateOutcome=${String(lateOutcome)})`);
      assert.equal(noticeState(ctx.store, wokenNotice.id), 'unread', `notice stays unread (lateOutcome=${String(lateOutcome)})`);
      assert.deepEqual(claimedIds(ctx.store, skippedChat), [], `second chat has no claims (lateOutcome=${String(lateOutcome)})`);
      assert.equal(attemptCount(ctx.store, { messageId: skippedNotice.id, chat: skippedChat, channel: CHANNEL }), 0, `second chat has 0 attempts (lateOutcome=${String(lateOutcome)})`);
      assertOneUncertainLogLine(logs, {
        bot: wokenBot,
        chat: wokenChat,
        secrets: ['LATE-SETTLE-SECRET-KB', 'LATE-SETTLE-SECRET-OPS'],
      });
      assert.equal(leaseHolder(ctx.store), null, 'lease remains released');
      assert.deepEqual(errors, [], 'no mailroom errors');
    } finally {
      releaseSend.resolve();
      await within(stopPromise ?? sc.stop(), 5000, 'cleanup stop').catch(() => {});
    }
  }

  // Positive contrast: fast-exit-0 surrogate completes cleanly with 0 error log lines.
  if (process.platform !== 'win32') {
    const s = scratch(t, 'issue148-sidecar-fast-ok-');
    const fast = makeFastAgentapiSurrogate(s, 'fast-ok');
    const homeMeta = makeHome(s, 'home', 'antigravity', { machine: 'mac-b', account: 'b-msg@example.com' });
    const google = fakeGoogle({ emptyWaitMs: 20 });
    google.addSubscription(`inbox-${homeMeta.id}`);
    google.addSubscription(`dir-${homeMeta.id}`);

    const base = Date.now() - MINUTE;
    const ctx = antigravityStoreFor(s, homeMeta, { base });
    setIdentity(ctx.store, 'conv-kb', 'kb');
    const [n1] = await ctx.seed([{ n: 1, toBot: 'kb', wake: true, body: 'CONTRAST-SECRET' }], { now: base + 1000 });
    ctx.lease.release();

    const logs = [];
    const sc = await startAntigravityMailroom({
      home: homeMeta.home,
      env: {},
      pubsub: google.client('agy-fast'),
      tokens: TOKENS,
      certs,
      checkChat: async () => ({ status: 'open', runState: 'IDLE' }),
      sendMessage: agentapiSender({ exe: fast.exePath, timeoutMs: 10_000 }),
      wakeEveryMs: 20,
      log: (...a) => logs.push(a.join(' ')),
      mailroom: FAST,
    });
    try {
      await waitFor(() => fs.existsSync(fast.doneFile), { timeoutMs: 10_000, what: 'fast surrogate to run' });
      await sleep(100);
      const launches = readLaunches(fast.launchesFile);
      assert.equal(launches.length, 1);
      assert.ok(launches[0].argv[3].startsWith(unreadLine(1, 'kb')), launches[0].argv[3]);
      assert.deepEqual(claimedIds(ctx.store, 'conv-kb'), [n1.id]);
      assert.deepEqual(logs, [], 'no error logs on clean wake');
    } finally {
      await within(sc.stop(), 5000, 'contrast sidecar stop');
    }
    assert.equal(leaseHolder(ctx.store), null, 'lease released on clean stop');
    assert.deepEqual(logs, [], 'still 0 error logs after clean stop');
  }
});

test('issue-148.3b startAntigravityMailroom.stop() releases lease within 1 s and resolves within ~5 s when wake child spawns a descendant holding stdout/stderr open', posixOnly, async (t) => {
  const { startAntigravityMailroom } = await loadMailroom();
  const { agentapiSender, CHANNEL } = await loadWaker();
  const { preInvocationFor } = await loadPreInvocation();

  const s = scratch(t, 'issue148-sidecar-descendant-');
  const surrogate = makeDescendantAgentapiSurrogate(t, s, 'sidecar-descendant', { descendantSleepMs: 15_000 });
  const homeMeta = makeHome(s, 'home', 'antigravity', { machine: 'mac-b', account: 'b-msg@example.com' });
  const google = fakeGoogle({ emptyWaitMs: 20 });
  google.addSubscription(`inbox-${homeMeta.id}`);
  google.addSubscription(`dir-${homeMeta.id}`);

  const base = Date.now() - MINUTE;
  const ctx = antigravityStoreFor(s, homeMeta, { base });
  setIdentity(ctx.store, 'conv-kb', 'kb');
  setIdentity(ctx.store, 'conv-ops', 'ops');

  const secretWake = 'descendant-stop-secret-wake-kb-148';
  const secretPassive = 'descendant-stop-secret-passive-kb-148';
  const secretOps = 'descendant-stop-secret-wake-ops-148';
  const [nWake, nPassive, nOps] = await ctx.seed(
    [
      { n: 1, toBot: 'kb', wake: true, body: secretWake },
      { n: 2, toBot: 'kb', wake: false, body: secretPassive },
      { n: 3, toBot: 'ops', wake: true, body: secretOps },
    ],
    { now: base + 1000 },
  );
  ctx.lease.release();

  const unhandled = [];
  const onUnhandled = (err) => unhandled.push(err);
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.off('unhandledRejection', onUnhandled));

  const logs = [];
  const errors = [];
  const sc = await startAntigravityMailroom({
    home: homeMeta.home,
    env: {},
    pubsub: google.client('agy-descendant'),
    tokens: TOKENS,
    certs,
    checkChat: async () => ({ status: 'open', runState: 'IDLE' }),
    sendMessage: agentapiSender({ exe: surrogate.exePath, timeoutMs: 25_000 }),
    wakeEveryMs: 20,
    log: (...a) => logs.push(a.join(' ')),
    mailroom: { ...FAST, takeoverMs: 600_000, onError: (e) => errors.push(e) },
  });

  let stopPromise = null;
  let childPid = null;
  let grandchildPid = null;
  try {
    await waitFor(
      () => fs.existsSync(surrogate.pidFile) && fs.existsSync(surrogate.grandReadyFile),
      { timeoutMs: 10_000, what: 'wake child and its descendant sleeper to start' },
    );
    childPid = readPid(surrogate.pidFile);
    grandchildPid = readPid(surrogate.grandReadyFile);
    surrogate.trackPid(childPid);
    surrogate.trackPid(grandchildPid);
    assert.equal(isAlive(childPid), true, 'set-up: direct wake child is alive');
    assert.equal(isAlive(grandchildPid), true, 'set-up: descendant sleeper is alive');
    const beforeStop = leaseRow(ctx.store);
    assert.ok(beforeStop.holder !== null && beforeStop.heartbeat > 0, `set-up: sidecar holds lease (${JSON.stringify(beforeStop)})`);

    const t0 = Date.now();
    stopPromise = sc.stop();

    // (a) Mailroom lease is released within 1 s, well before the 5 s wait cap and 15 s descendant.
    await waitFor(
      () => {
        const row = leaseRow(ctx.store);
        return row.holder === null && row.heartbeat === 0;
      },
      { timeoutMs: 1000, intervalMs: 10, what: 'mailroom lease to be released within 1 s on stop()' },
    );
    const leaseReleaseMs = Date.now() - t0;
    assert.ok(leaseReleaseMs < 1000, `mailroom lease released within 1 s (${leaseReleaseMs} ms)`);

    // Immediately acquirable by another Lease while descendant still holds stdout/stderr open.
    const otherStore = openStore(path.join(homeMeta.dir, 'store.db'));
    s.onCleanup(() => otherStore.close());
    const newcomer = new Lease(otherStore, { holder: 'restarted-sidecar', takeoverMs: 600_000, renewMs: 60_000 });
    s.onCleanup(() => newcomer.release());
    assert.equal(newcomer.tryAcquire(), true, 'another Lease acquires immediately while descendant is still running');
    newcomer.release();

    // Direct wake child is killed promptly by SIGKILL even though descendant keeps pipes open.
    await waitFor(() => !isAlive(childPid), {
      timeoutMs: 2000,
      intervalMs: 10,
      what: `direct wake child ${childPid} to die to SIGKILL`,
    });
    assert.equal(isAlive(childPid), false, 'direct wake child killed promptly');

    // (b) stop() resolves within ~5 s cap, NOT waiting for the 15 s descendant.
    await within(stopPromise, 7500, 'startAntigravityMailroom.stop() bounded to ~5 s');
    const stopElapsedMs = Date.now() - t0;
    assert.ok(stopElapsedMs < 7500, `stop() settled within ~5 s cap (${stopElapsedMs} ms, descendant sleeps 15 s)`);
    assert.equal(isAlive(grandchildPid), true, 'descendant was still running when stop() settled at the 5 s cap');

    // Kill the descendant right after stop() closes the store and confirm the late-settling round
    // throws no unhandled rejection and writes nothing.
    try { process.kill(grandchildPid, 'SIGKILL'); } catch {}
    await waitFor(() => !isAlive(grandchildPid), {
      timeoutMs: 2000,
      intervalMs: 10,
      what: `descendant ${grandchildPid} to exit after SIGKILL`,
    });
    await sleep(200);
    assert.deepEqual(
      unhandled,
      [],
      `no unhandled rejection when descendant exits after stop() closed store: ${unhandled.map((e) => e?.stack || String(e)).join('\n')}`,
    );

    // (c) Claim and attempt count stay in store.db, notice stays unread, PreInvocation returns '{}'.
    const launches = readLaunches(surrogate.launchesFile);
    assert.equal(launches.length, 1, 'second chat was never woken');
    const wokenChat = launches[0].argv[2];
    const wokenIds = wokenChat === 'conv-kb' ? [nWake.id, nPassive.id].sort() : [nOps.id];
    const wokenPrimary = wokenChat === 'conv-kb' ? nWake.id : nOps.id;
    const skippedChat = wokenChat === 'conv-kb' ? 'conv-ops' : 'conv-kb';
    const skippedNotice = wokenChat === 'conv-kb' ? nOps.id : nWake.id;

    assert.deepEqual(claimedIds(ctx.store, wokenChat), wokenIds, 'announced claim stays in store.db');
    assert.equal(attemptCount(ctx.store, { messageId: wokenPrimary, chat: wokenChat, channel: CHANNEL }), 1, 'attempts count stays 1');
    for (const id of wokenIds) {
      assert.equal(noticeState(ctx.store, id), 'unread', `notice ${id} stays unread`);
    }
    assert.deepEqual(
      listUnread(ctx.store, { chat: wokenChat }).map((n) => n.messageId).sort(),
      wokenIds,
      'notices remain unread for inbox',
    );
    assert.equal(
      preInvocationFor({ input: preInvocationInput({ conversationId: wokenChat, invocationNum: 0 }), env: {}, home: homeMeta.home }),
      '{}',
      'PreInvocation at invocationNum 0 returns {}',
    );
    for (const line of logs) {
      for (const secret of [secretWake, secretPassive, secretOps]) {
        assert.ok(!line.includes(secret), `log line must not leak notice body: ${JSON.stringify(line)}`);
      }
    }
    assert.deepEqual(claimedIds(ctx.store, skippedChat), [], 'second chat has no claims');
    assert.equal(attemptCount(ctx.store, { messageId: skippedNotice, chat: skippedChat, channel: CHANNEL }), 0, 'second chat has 0 attempts');
    assert.equal(leaseHolder(ctx.store), null, 'lease remains released');
    assert.deepEqual(errors, [], 'no mailroom errors');

    // (d) Zero test processes remain running.
    assert.equal(isAlive(childPid), false, 'direct wake child is gone');
    assert.equal(isAlive(grandchildPid), false, 'descendant process is gone');
  } finally {
    surrogate.killAll();
    await within(stopPromise ?? sc.stop(), 5000, 'sidecar descendant test cleanup').catch(() => {});
  }
});

// ============================================================ Point 4: /bin/ps in Antigravity gate

test('issue-148.4 Antigravity gate parentExecutable(process.ppid) resolves under empty PATH="" and still returns null for invalid/exited pids', posixOnly, (t) => {
  const s = scratch(t, 'issue148-agy-gate-');
  const probe = path.join(s.dir, 'probe.mjs');
  const exitedPid = spawnSync(REAL_NODE, ['-e', '']).pid;
  assert.ok(Number.isInteger(exitedPid) && exitedPid > 1, 'set-up: captured exited pid');

  fs.writeFileSync(
    probe,
    `import { parentExecutable } from ${JSON.stringify(GATE_URL)};
process.stdout.write(JSON.stringify({
  pid: process.pid,
  ppid: process.ppid,
  ppidExe: parentExecutable(process.ppid),
  invalidZero: parentExecutable(0),
  invalidNeg: parentExecutable(-1),
  invalidHigh: parentExecutable(999999999),
  exitedExe: parentExecutable(${exitedPid}),
}));
`,
  );

  // Positive contrast: with /bin on PATH, parentExecutable(process.ppid) succeeds.
  const withBin = spawnSync(REAL_NODE, [probe], {
    env: { PATH: '/bin:/usr/bin' },
    encoding: 'utf8',
    timeout: 10_000,
  });
  assert.equal(withBin.error, undefined, withBin.error?.message);
  assert.equal(withBin.status, 0, `with /bin: stderr=${withBin.stderr}`);
  const ref = JSON.parse(withBin.stdout);
  assert.notEqual(ref.ppid, ref.pid, 'set-up: tests process.ppid distinct from process.pid');
  assert.equal(typeof ref.ppidExe, 'string', `contrast with /bin returned string: ${JSON.stringify(ref)}`);
  assert.ok(ref.ppidExe.length > 0, 'contrast executable path non-empty');

  // Target: with completely empty PATH="", parentExecutable(process.ppid) still resolves via /bin/ps.
  const emptyPath = spawnSync(REAL_NODE, [probe], {
    env: { PATH: '' },
    encoding: 'utf8',
    timeout: 10_000,
  });
  assert.equal(emptyPath.error, undefined, emptyPath.error?.message);
  assert.equal(emptyPath.status, 0, `empty PATH: stderr=${emptyPath.stderr}`);
  const got = JSON.parse(emptyPath.stdout);
  assert.notEqual(got.ppid, got.pid, 'tested pid distinct from process.pid');
  assert.equal(typeof got.ppidExe, 'string', `parentExecutable(ppid) under PATH="" returned ${JSON.stringify(got.ppidExe)}`);
  assert.ok(got.ppidExe.length > 0, 'non-empty executable path under PATH=""');
  assert.equal(got.ppidExe, ref.ppidExe, 'matches result obtained with /bin on PATH');
  assert.equal(got.invalidZero, null, 'pid 0 -> null');
  assert.equal(got.invalidNeg, null, 'pid -1 -> null');
  assert.equal(got.invalidHigh, null, 'nonexistent pid -> null');
  assert.equal(got.exitedExe, null, 'exited pid -> null');
});
