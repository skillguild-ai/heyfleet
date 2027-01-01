// Tests of the 3-hook Codex trust check in checkCodexHooks, doctor --harness codex,
// and the CLI (PreToolUse, UserPromptSubmit, PostToolUse).
//
// Requirements:
//   openspec/changes/handle-a-reminder-at-the-next-step/specs/harness-plugins/spec.md
//     - MODIFIED "Setup and doctor" ("trusted (3 hooks)", fails when PostToolUse or any
//       of the three hooks is missing, disabled, untrusted, or modified; "not known"
//       when empty, unreadable, or no bundled binary)
//
// Written from the requirements and public interface before implementation.
// Never invokes the real `codex` binary: uses an injected fake spawn or fake executable
// scripts under a scratch `ChatGPT.app/Contents/Resources/codex-cli/` folder.
//
// No real time decides a result here (2027-01-01): no test is about the kill
// deadline, so every real child gets one far beyond the test's own limit, and
// it never fires first.

process.env.TZ = 'UTC';

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import * as setupMod from '../../core/setup.js';
import { main } from '../../core/cli.js';
import { SKIP, world, sink } from './helpers/setup-fakes.js';
import { scratch } from './helpers/procs.js';

const T = { timeout: 30_000 };
// A kill deadline that only a stalled child reaches: the test's own limit
// stops the test first, and such a run has no result.
const NO_DEADLINE_MS = 10 * T.timeout;

const HOOK_PRE = 'heyfleet@heyfleet:hooks/hooks.json:pre_tool_use:0:0';
const HOOK_PROMPT = 'heyfleet@heyfleet:hooks/hooks.json:user_prompt_submit:0:0';
const HOOK_POST = 'heyfleet@heyfleet:hooks/hooks.json:post_tool_use:0:0';
const HOOK_OTHER = 'other-plugin@other:hooks/hooks.json:pre_tool_use:0:0';

const ALL_THREE_TRUSTED = [
  { key: HOOK_PRE, enabled: true, trustStatus: 'trusted', currentHash: 'aaaa1111bbbb2222cccc' },
  { key: HOOK_PROMPT, enabled: true, trustStatus: 'trusted', currentHash: 'dddd3333eeee4444ffff' },
  { key: HOOK_POST, enabled: true, trustStatus: 'trusted', currentHash: '11112222333344445555' },
];

const TRUSTED_TEXT = 'trusted (3 hooks)';
const UNKNOWN_TEXT = 'not known';

const shQuote = (str) => `'${str.replace(/'/g, `'\\''`)}'`;
const lastLine = (text) => text.split('\n').filter((l) => l.trim() !== '').at(-1);
const check = (h, name) => h.checks.find((c) => c.name === name);

function assertUntrustedThreeGuidance(text, context = '') {
  assert.ok(text.includes('Settings > Hooks'), `${context}: must name Settings > Hooks, got ${JSON.stringify(text)}`);
  assert.match(text, /switch on/i, `${context}: must say to switch on, got ${JSON.stringify(text)}`);
  assert.match(text, /trust/i, `${context}: must say to trust, got ${JSON.stringify(text)}`);
  assert.match(text, /\b(three|3)\b/i, `${context}: must refer to three hooks, got ${JSON.stringify(text)}`);
  assert.doesNotMatch(text, /\btwo\b/i, `${context}: must not refer to two hooks, got ${JSON.stringify(text)}`);
}

// Writes an executable fake `codex` under `<scratch>/<name>/ChatGPT.app/Contents/Resources/codex-cli/bin/codex`.
function makeFakeCodex(s, name, config = {}) {
  const dir = path.join(s.dir, name);
  const binDir = path.join(dir, 'ChatGPT.app', 'Contents', 'Resources', 'codex-cli', 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const file = path.join(binDir, 'codex');
  const driver = path.join(dir, 'driver.mjs');
  const cfgFile = path.join(dir, 'config.json');
  const pidFile = path.join(dir, 'pid');

  fs.writeFileSync(cfgFile, JSON.stringify(config, null, 2));

  const script = `
import fs from 'node:fs';
import readline from 'node:readline';

const cfg = JSON.parse(fs.readFileSync(${JSON.stringify(cfgFile)}, 'utf8'));
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');

if (cfg.brokenJson !== undefined) {
  process.stdout.write(cfg.brokenJson, () => process.exit(cfg.exitCode ?? 0));
} else {
  const rl = readline.createInterface({ input: process.stdin });
  rl.on('line', (line) => {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (msg.method === 'initialize') {
      send({ id: msg.id, result: { userAgent: 'fake-codex' } });
    } else if (msg.method === 'hooks/list') {
      const requestedCwd = msg.params?.cwds?.[0] ?? process.cwd();
      send({ id: msg.id, result: { data: [{ cwd: requestedCwd, hooks: cfg.hooks ?? [] }] } });
    }
  });
  rl.on('close', () => process.exit(0));
}
`;

  fs.writeFileSync(driver, script);
  fs.writeFileSync(
    file,
    `#!/bin/sh\necho $$ > ${shQuote(pidFile)}\nexec ${shQuote(process.execPath)} ${shQuote(driver)} "$@"\n`,
  );
  fs.chmodSync(file, 0o755);

  s.onCleanup(() => {
    if (!fs.existsSync(pidFile)) return;
    const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    if (Number.isInteger(pid) && pid > 1) {
      try { process.kill(pid, 'SIGKILL'); } catch { /* already dead */ }
    }
  });
  return { file, dir };
}

function makeDummyExecutable(dir, name = 'codex') {
  const file = path.join(dir, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '#!/bin/sh\nexit 0\n');
  fs.chmodSync(file, 0o755);
  return file;
}

function makeFakeSpawn({ hooks = ALL_THREE_TRUSTED } = {}) {
  const spawn = () => {
    const child = new EventEmitter();
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    child.stdin = stdin;
    child.stdout = stdout;
    child.stderr = null;
    child.exitCode = null;
    child.signalCode = null;
    child.killed = false;
    child.kill = (sig) => {
      child.killed = true;
      child.signalCode = sig ?? 'SIGTERM';
      queueMicrotask(() => {
        stdout.end();
        child.emit('exit', null, child.signalCode);
        child.emit('close', null, child.signalCode);
      });
      return true;
    };

    let buf = '';
    stdin.setEncoding('utf8');
    stdin.on('data', (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          stdout.write(JSON.stringify({ id: msg.id, result: { userAgent: 'mock-codex' } }) + '\n');
        } else if (msg.method === 'hooks/list') {
          stdout.write(JSON.stringify({ id: msg.id, result: { data: [{ cwd: msg.params?.cwds?.[0], hooks }] } }) + '\n');
        }
      }
    });
    stdin.on('end', () => {
      if (!child.killed) {
        child.exitCode = 0;
        stdout.end();
        child.emit('exit', 0, null);
        child.emit('close', 0, null);
      }
    });
    return child;
  };
  return { spawn };
}

async function setUpCodex(t) {
  const w = world(t);
  const r = await setupMod.setup({ harness: 'codex', ...w.deps() });
  assert.equal(r.ok, true, `setup should succeed: ${JSON.stringify(r.problems)}`);
  return { w };
}

// doctor and the CLI with a kill deadline that never fires first.
const codexDeps = (w, extra = {}) => w.deps({ codexTimeoutMs: NO_DEADLINE_MS, ...extra });

async function cli(w, argv, extra = {}) {
  const stdout = sink();
  const stderr = sink();
  const code = await main(argv, { stdout, stderr, ...codexDeps(w, extra) });
  return { code, out: stdout.text, err: stderr.text, outLines: stdout.lines };
}

describe('Req 14: Codex 3-hook trust check (PreToolUse, UserPromptSubmit, PostToolUse)', { skip: SKIP }, () => {
  test('all three heyfleet hooks enabled and trusted -> ok: true, status: "trusted", text: "trusted (3 hooks)" in checkCodexHooks, doctor, and CLI', T, async (t) => {
    const s = scratch(t, 'issue170-trust-3-');
    const cwd = path.join(s.dir, 'proj');
    fs.mkdirSync(cwd);
    const dummy = makeDummyExecutable(path.join(s.dir, 'bin'), 'codex');

    // Injected spawn ignores unrelated untrusted hooks from other plugins.
    const mock = makeFakeSpawn({
      hooks: [
        ...ALL_THREE_TRUSTED,
        { key: HOOK_OTHER, enabled: false, trustStatus: 'untrusted', currentHash: '9999' },
      ],
    });
    const res = await setupMod.checkCodexHooks({ codexPaths: [dummy], spawn: mock.spawn, cwd, timeoutMs: 2000 });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.status, 'trusted');
    assert.equal(res.text, TRUSTED_TEXT);

    // Real fake codex binary through doctor() and CLI.
    const { w } = await setUpCodex(t);
    const fake = makeFakeCodex(w.s, 'all-three-trusted', {
      hooks: [
        ...ALL_THREE_TRUSTED,
        { key: HOOK_OTHER, enabled: false, trustStatus: 'modified' },
      ],
    });
    const d = await setupMod.doctor({ harness: 'codex', ...codexDeps(w, { codexPaths: [fake.file] }) });
    assert.equal(d.ok, true, JSON.stringify(d.problems));
    assert.deepEqual(d.problems, []);
    const h = check(d.harnesses[0], 'hooks');
    assert.equal(h?.ok, true);
    assert.equal(h?.text, TRUSTED_TEXT);

    const c = await cli(w, ['doctor', '--harness', 'codex'], { codexPaths: [fake.file] });
    assert.equal(c.code, 0, c.out + c.err);
    assert.ok(c.outLines.some((l) => l.includes('hooks: trusted (3 hooks)')), c.out);
    assert.equal(lastLine(c.out), 'ok');
  });

  test('post_tool_use missing (only pre_tool_use and user_prompt_submit trusted) -> fails checkCodexHooks, doctor, and CLI (exit 1)', T, async (t) => {
    const { w } = await setUpCodex(t);
    const fake = makeFakeCodex(w.s, 'missing-post', {
      hooks: [
        { key: HOOK_PRE, enabled: true, trustStatus: 'trusted' },
        { key: HOOK_PROMPT, enabled: true, trustStatus: 'trusted' },
      ],
    });

    const res = await setupMod.checkCodexHooks({ codexPaths: [fake.file], cwd: w.home, timeoutMs: NO_DEADLINE_MS });
    assert.equal(res.ok, false, JSON.stringify(res));
    assert.equal(res.status, 'untrusted');
    assertUntrustedThreeGuidance(res.text, 'missing post_tool_use');

    const d = await setupMod.doctor({ harness: 'codex', ...codexDeps(w, { codexPaths: [fake.file] }) });
    assert.equal(d.ok, false, 'doctor must fail when post_tool_use is missing');
    assert.equal(d.problems.length, 1);
    const h = check(d.harnesses[0], 'hooks');
    assert.equal(h?.ok, false);
    assertUntrustedThreeGuidance(h?.text, 'doctor missing post_tool_use');

    const c = await cli(w, ['doctor', '--harness', 'codex'], { codexPaths: [fake.file] });
    assert.equal(c.code, 1, c.out + c.err);
    assertUntrustedThreeGuidance(c.out, 'CLI missing post_tool_use');
  });

  // One test per case here and below, so that no test's limit covers many
  // process starts: under load their sum alone passed the limit (2027-01-01).
  describe('post_tool_use disabled, untrusted, or modified -> fails checkCodexHooks, doctor, and CLI (exit 1) with 3-hook guidance', () => {
    for (const [label, postHook] of [
      ['disabled', { key: HOOK_POST, enabled: false, trustStatus: 'trusted' }],
      ['untrusted', { key: HOOK_POST, enabled: true, trustStatus: 'untrusted' }],
      ['modified', { key: HOOK_POST, enabled: true, trustStatus: 'modified' }],
    ]) {
      test(`post_tool_use ${label}`, T, async (t) => {
        const { w } = await setUpCodex(t);
        const fake = makeFakeCodex(w.s, `post-${label}`, {
          hooks: [
            { key: HOOK_PRE, enabled: true, trustStatus: 'trusted' },
            { key: HOOK_PROMPT, enabled: true, trustStatus: 'trusted' },
            postHook,
          ],
        });

        const res = await setupMod.checkCodexHooks({ codexPaths: [fake.file], cwd: w.home, timeoutMs: NO_DEADLINE_MS });
        assert.equal(res.ok, false, label);
        assert.equal(res.status, 'untrusted', label);
        assertUntrustedThreeGuidance(res.text, `checkCodexHooks ${label}`);

        const d = await setupMod.doctor({ harness: 'codex', ...codexDeps(w, { codexPaths: [fake.file] }) });
        assert.equal(d.ok, false, `doctor ${label}`);
        const h = check(d.harnesses[0], 'hooks');
        assert.equal(h?.ok, false, `doctor hooks ${label}`);
        assertUntrustedThreeGuidance(h?.text, `doctor ${label}`);

        const c = await cli(w, ['doctor', '--harness', 'codex'], { codexPaths: [fake.file] });
        assert.equal(c.code, 1, `CLI ${label}: ${c.out}`);
        assertUntrustedThreeGuidance(c.out, `CLI ${label}`);
      });
    }
  });

  test('missing pre_tool_use or user_prompt_submit when post_tool_use is trusted -> fails with 3-hook guidance', T, async (t) => {
    const { w } = await setUpCodex(t);
    const cases = [
      [
        'missing pre_tool_use',
        [
          { key: HOOK_PROMPT, enabled: true, trustStatus: 'trusted' },
          { key: HOOK_POST, enabled: true, trustStatus: 'trusted' },
        ],
      ],
      [
        'missing user_prompt_submit',
        [
          { key: HOOK_PRE, enabled: true, trustStatus: 'trusted' },
          { key: HOOK_POST, enabled: true, trustStatus: 'trusted' },
        ],
      ],
    ];
    for (const [label, hooks] of cases) {
      const fake = makeFakeCodex(w.s, label.replace(/[^a-z0-9]/gi, '-'), { hooks });
      const res = await setupMod.checkCodexHooks({ codexPaths: [fake.file], cwd: w.home, timeoutMs: NO_DEADLINE_MS });
      assert.equal(res.ok, false, label);
      assert.equal(res.status, 'untrusted', label);
      assertUntrustedThreeGuidance(res.text, label);

      const d = await setupMod.doctor({ harness: 'codex', ...codexDeps(w, { codexPaths: [fake.file] }) });
      assert.equal(d.ok, false, label);
      assertUntrustedThreeGuidance(check(d.harnesses[0], 'hooks')?.text, label);
    }
  });

  describe('empty selection, unreadable output, or no bundled binary -> ok: true, status: "unknown", text: "not known" without failing doctor', () => {
    for (const [label, config] of [
      ['empty hooks list', { hooks: [] }],
      ['only unrelated plugin hooks', { hooks: [{ key: HOOK_OTHER, enabled: true, trustStatus: 'trusted' }] }],
      ['unreadable output', { brokenJson: '{not json\n' }],
      ['no bundled binary', null],
    ]) {
      test(label, T, async (t) => {
        const { w } = await setUpCodex(t);
        const codexPaths = config === null ? [] : [makeFakeCodex(w.s, 'unknown', config).file];

        const res = await setupMod.checkCodexHooks({ codexPaths, cwd: w.home, timeoutMs: NO_DEADLINE_MS });
        assert.equal(res.ok, true, `${label}: ${JSON.stringify(res)}`);
        assert.equal(res.status, 'unknown', label);
        assert.equal(res.text, UNKNOWN_TEXT, label);

        const d = await setupMod.doctor({ harness: 'codex', ...codexDeps(w, { codexPaths }) });
        assert.equal(d.ok, true, `${label}: ${JSON.stringify(d.problems)}`);
        const h = check(d.harnesses[0], 'hooks');
        assert.equal(h?.ok, true, label);
        assert.equal(h?.text, UNKNOWN_TEXT, label);

        const c = await cli(w, ['doctor', '--harness', 'codex'], { codexPaths });
        assert.equal(c.code, 0, `${label}: ${c.out}`);
        assert.ok(c.outLines.some((l) => l.includes('hooks: not known')), `${label}: ${c.out}`);
      });
    }
  });
});
