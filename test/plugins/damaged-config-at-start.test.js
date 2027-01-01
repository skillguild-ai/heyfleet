// Tests of what each tool server and mailroom writes when it is started with a
// damaged config.json or identity.json: one line that names the file and
// heyfleet doctor, with nothing of the file and no path. The tool server of
// Antigravity reads identity.json only when a tool needs it, so there the answer
// of whoami says it.
//
// Written by another author than the code, from the requirement (spec
// message-delivery "Damaged settings are named and never quoted", 2026-12-23).
// Each program runs as its app runs it, as a process of its own over a scratch
// home, with no gcloud on its PATH.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { APP_EXECUTABLE } from '../../core/copilot-app.js';
import {
  BAD_TOPICS, IDENTITY_DAMAGED, LACKS, NOT_READABLE, NO_JSON, NO_SETUP, assertQuotesNothing, damageIdentity, setUpDir, whole,
} from '../core/helpers/damaged-config.js';
import { mcpClient } from '../core/helpers/mcp-client.js';
import { APP_NAME, FORBIDDEN_CLI } from '../core/helpers/not-set-up.js';
import { repoRoot, scratch } from '../core/helpers/procs.js';

const T = { timeout: 60_000 };
const LONG = 20_000; // only an upper limit, for a busy machine

// The plugins of Codex, Copilot and Antigravity look which app started them.
// This, loaded before the program, answers for /bin/ps: the parent process is
// `parent`, and the one above it is the GitHub Copilot app.
const startedBy = (parent) => ['--import', `data:text/javascript,${encodeURIComponent(`
  import fs from 'node:fs';
  import childProcess from 'node:child_process';
  import { syncBuiltinESMExports } from 'node:module';
  for (const name of ['readlinkSync', 'readFileSync']) {
    const real = fs[name];
    fs[name] = (file, ...rest) => {
      if (String(file).startsWith('/proc/')) throw new Error('no /proc');
      return real(file, ...rest);
    };
  }
  const ABOVE = 4242;
  childProcess.spawnSync = (file, [, field, , pid]) => {
    if (file !== '/bin/ps') throw new Error('only ps');
    const name = Number(pid) === ABOVE ? ${JSON.stringify(APP_EXECUTABLE)} : ${JSON.stringify(parent)};
    return { status: 0, stdout: (field === 'ppid=' ? ABOVE : name) + '\\n' };
  };
  syncBuiltinESMExports();
`)}`];

const SERVER = 'heyfleet tool server';
const CLAUDE_CODE_PROGRAMS = 'plugins/claude-code/scripts';
const ANTIGRAVITY_SERVER = 'plugins/antigravity/scripts/server.js';
const PROGRAMS = [
  // With --home, and no set-up in the user's own home.
  { file: 'core/tool-server.js', harness: 'claude-code', from: SERVER, args: (home) => ['--harness', 'claude-code', '--home', home] },
  { file: `${CLAUDE_CODE_PROGRAMS}/server.js`, harness: 'claude-code', from: SERVER, env: { CLAUDE_CODE_ENTRYPOINT: 'claude-desktop' } },
  { file: 'plugins/codex/scripts/server.js', harness: 'codex', from: SERVER, parent: '/Applications/ChatGPT.app/Contents/Resources/codex' },
  { file: 'plugins/copilot/scripts/server.js', harness: 'copilot', from: SERVER, parent: '/anywhere/copilot-runtime' },
  { file: ANTIGRAVITY_SERVER, harness: 'antigravity', from: SERVER, parent: '/Applications/Antigravity.app/Contents/Resources/bin/language_server' },
  { file: 'plugins/antigravity/sidecars/mailroom/main.js', harness: 'antigravity', from: 'heyfleet antigravity mailroom' },
  { file: 'plugins/orca/bin/server.js', harness: 'orca', from: SERVER },
  { file: 'plugins/orca/bin/mailroom.js', harness: 'orca', from: 'heyfleet orca mailroom' },
  { file: 'plugins/orca/bin/copilot.js', harness: 'copilot', from: 'heyfleet Copilot mailroom' },
];

// Starts the program over a home whose config.json holds `text`. `damage` may
// spoil the set-up folder first. Killed after LONG.
function start(t, { file, harness, args, env = {}, parent }, text, damage = () => {}) {
  const s = scratch(t, 'damaged-start-');
  const home = path.join(s.dir, 'private-home');
  const empty = path.join(s.dir, 'empty');
  fs.mkdirSync(empty);
  const dir = path.join(home, '.heyfleet', harness);
  setUpDir(dir, text(harness));
  damage(dir);
  const own = args ? empty : home;
  const child = spawn(process.execPath, [...(parent ? startedBy(parent) : []), path.join(repoRoot, file), ...(args?.(home) ?? [])], {
    cwd: empty,
    env: { HOME: own, USERPROFILE: own, PATH: empty, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
    timeout: LONG,
    killSignal: 'SIGKILL',
  });
  const out = { child, stdout: '', stderr: '' };
  for (const name of ['stdout', 'stderr']) child[name].setEncoding('utf8').on('data', (data) => { out[name] += data; });
  child.stdin.on('error', () => {}); // it may end first
  out.closed = new Promise((resolve) => child.once('close', (code, signal) => resolve({ code, signal })));
  return out;
}

// Checks that the program ends by itself with one line that quotes nothing, and
// gives that line. Standard input stays open, as with an app that goes on.
async function lineOf(t, program, text, damage) {
  const out = start(t, program, text, damage);
  const end = await out.closed;
  assertQuotesNothing(out.stderr, { what: 'standard error' });
  for (const folder of ['private-home', '.heyfleet', 'file://']) assert.ok(!out.stderr.includes(folder), `no path: ${out.stderr}`);
  assert.match(out.stderr, /^[^\n]+\n$/, 'one line');
  assert.deepEqual(end, { code: 1, signal: null }, `it ends by itself; standard error: ${out.stderr}`);
  assert.equal(out.stdout, '');
  return out.stderr;
}

describe('a program that cannot start because of its settings', { concurrency: true }, () => {
  for (const program of PROGRAMS) {
    const { file, harness, from } = program;
    const app = APP_NAME[harness] ?? harness;
    const step = `. Ask your agent to check Heyfleet's status for ${app}\n`;
    test(`${file}, no JSON: one line with the safe words asking the agent to check status (no CLI command), exit code 1`, T, async (t) => {
      const line = await lineOf(t, program, NO_JSON['the quote before the account is missing']);
      assert.equal(line, `${from}: ${NOT_READABLE}${step}`);
      assert.doesNotMatch(line, FORBIDDEN_CLI, line);
    });
    for (const [what, text] of [['null', NO_SETUP.null], ['an empty object', LACKS['an empty object']], ['no machine', LACKS['no machine']], ['a topic that cannot be used', BAD_TOPICS['a topic with a space']]]) {
      test(`${file}, ${what}: one line with config.json asking the agent to check status (no CLI command), exit code 1`, T, async (t) => {
        const line = await lineOf(t, program, text);
        assert.ok(line.startsWith(`${from}: config.json`), line);
        assert.ok(line.endsWith(step) && !line.includes('..'), line);
        assert.doesNotMatch(line, FORBIDDEN_CLI, line);
      });
    }
    if (file === ANTIGRAVITY_SERVER) continue;
    test(`${file}, identity.json is damaged: one line with the safe words asking the agent to check status (no CLI command), exit code 1`, T, async (t) => {
      const line = await lineOf(t, program, whole, damageIdentity);
      assert.equal(line, `${from}: ${IDENTITY_DAMAGED}${step}`);
      assert.doesNotMatch(line, FORBIDDEN_CLI, line);
    });
  }

  test(`${ANTIGRAVITY_SERVER}, identity.json is damaged: it starts, and whoami answers with the safe words asking the agent to check status (no CLI command)`, T, async (t) => {
    const out = start(t, PROGRAMS.find(({ file }) => file === ANTIGRAVITY_SERVER), whole, damageIdentity);
    const client = mcpClient(out.child.stdin, out.child.stdout);
    await client.initialize();
    const answer = await client.call('whoami');
    client.end();
    assert.deepEqual(await out.closed, { code: 0, signal: null });
    assert.deepEqual(answer, {
      content: [{ type: 'text', text: `error: ${IDENTITY_DAMAGED}. Ask your agent to check Heyfleet's status for Antigravity` }],
      isError: true,
    });
    assert.doesNotMatch(answer.content[0].text, FORBIDDEN_CLI, answer.content[0].text);
    assert.equal(out.stderr, '');
  });
});
