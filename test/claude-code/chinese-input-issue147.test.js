// Tests for issue 147, point 1: the hook that gives an agent-msg call its
// ticket keeps text that is not English exactly as it was written, also when
// the bytes of its input arrive in pieces that end inside a character.
//
// Requirement: issue 147 ("Text that is not English can be damaged when a
//   Claude Code chat sends it": decode the whole stream as UTF-8).
// Spec: specs/harness-plugins/spec.md "The same tools everywhere".
//
// The seam is the real hook command of plugins/claude-code/hooks/hooks.json
// for the agent-msg tools, run by a shell as Claude Code runs it, with a send
// as its PreToolUse input. The expected body is the one the test wrote.
//
// So that the pieces really arrive apart: the input begins with a long field
// that the hook ignores, longer than any pipe holds. Once the first piece is
// written out, the hook is up and reads; then the test waits before the next.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { makeHome, childEnv, preToolInput, within, sleep, ON_ENV, PLUGIN_DIR, TOOL, HEX32 } from './helpers.js';

const T = { skip: process.platform === 'win32' ? 'the hook command is run by /bin/sh' : false, timeout: 60_000 };
const PADDING = 'x'.repeat(2 * 1024 * 1024);
const GAP_MS = 200; // between two pieces
const TO = 'owner/mac-b/codex/kb-b';
const BODY = '你好，构建完成了：见 PR 147 𠮷。谢谢';

// The one command hooks.json gives for a call of the agent-msg tool `tool`.
function hookCommand(tool) {
  const { hooks } = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, 'hooks', 'hooks.json'), 'utf8'));
  const found = hooks.PreToolUse.filter((entry) => new RegExp(`^(?:${entry.matcher})$`).test(TOOL(tool))).flatMap((entry) => entry.hooks);
  assert.equal(found.length, 1, `set-up: one PreToolUse hook for ${TOOL(tool)}`);
  return found[0].command;
}

// Runs the hook of `send` with its input in the pieces that `cut` gives (from
// the input's bytes and the place where the body starts); resolves
// { code, stdout, stderr }.
async function runHook(t, ctx, args, cut) {
  const input = { padding: PADDING, ...preToolInput('chat-zh', 'send', args) };
  const bytes = Buffer.from(JSON.stringify(input), 'utf8');
  const bodyAt = bytes.indexOf(Buffer.from(args.body, 'utf8'));
  assert.ok(bodyAt > PADDING.length, 'set-up: the body comes after the long field');
  const pieces = cut(bytes, bodyAt);
  assert.deepEqual(Buffer.concat(pieces), bytes, 'set-up: the pieces are the whole input');

  const env = { ...childEnv(ctx.home, ON_ENV), CLAUDE_PLUGIN_ROOT: PLUGIN_DIR };
  env.PATH = `${path.dirname(process.execPath)}:${env.PATH ?? '/usr/bin:/bin'}`;
  const child = spawn('/bin/sh', ['-c', hookCommand('send')], { cwd: ctx.s.dir, env, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
  const out = [];
  const err = [];
  child.stdout.on('data', (d) => out.push(d));
  child.stderr.on('data', (d) => err.push(d));
  child.stdin.on('error', () => {}); // a hook that ends before it has read all
  const closed = new Promise((resolve) => child.once('close', (code) => resolve(code)));
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        // already gone
      }
    }
    await closed;
  });
  for (const [i, piece] of pieces.entries()) {
    if (i > 0) await sleep(GAP_MS);
    await within(new Promise((resolve) => child.stdin.write(piece, () => resolve())), 20_000, `piece ${i + 1} to be read`);
  }
  child.stdin.end();
  const code = await within(closed, 20_000, 'the hook to end');
  return { code, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') };
}

const hex = (text) => Buffer.from(text, 'utf8').toString('hex');

async function assertExact(t, cut) {
  const ctx = makeHome(t, { prefix: 'issue147-zh-' });
  const args = { to: TO, body: BODY, wake: true };
  const r = await runHook(t, ctx, args, cut);
  assert.equal(r.code, 0, `the hook ends well: ${r.stderr}`);
  assert.notEqual(r.stdout, '', `the hook prints its JSON (stderr: ${r.stderr})`);
  const { hookSpecificOutput } = JSON.parse(r.stdout);
  assert.equal(hookSpecificOutput.hookEventName, 'PreToolUse');
  const { chat_ticket: ticket, ...given } = hookSpecificOutput.updatedInput;
  assert.match(String(ticket), HEX32, 'the call has its ticket');
  assert.equal(given.body, BODY, 'send gets the exact body');
  assert.equal(hex(given.body), hex(BODY), 'byte for byte');
  assert.deepEqual(given, args, 'and the other arguments as they were');
}

// One cut `n` bytes into the character `char` of the body.
const inside = (char, n) => (bytes, bodyAt) => {
  const at = bodyAt + Buffer.byteLength(BODY.slice(0, BODY.indexOf(char)), 'utf8') + n;
  assert.equal(bytes[at] & 0xc0, 0x80, 'set-up: the cut is inside a character');
  return [bytes.subarray(0, at), bytes.subarray(at)];
};

test('the contrast: a Chinese send whose input is cut before a character comes out exactly', T, async (t) => {
  await assertExact(t, (bytes, bodyAt) => [bytes.subarray(0, bodyAt), bytes.subarray(bodyAt)]);
});

for (const [what, char, n] of [
  ['after the first byte of a Chinese character', '构', 1],
  ['after the second byte of a Chinese character', '构', 2],
  ['after the first byte of a character of four bytes', '𠮷', 1],
  ['after the second byte of a character of four bytes', '𠮷', 2],
  ['after the third byte of a character of four bytes', '𠮷', 3],
]) {
  test(`a Chinese send whose input is cut ${what}: the hook gives send the exact body`, T, async (t) => {
    await assertExact(t, inside(char, n));
  });
}

test('a Chinese send whose input is cut inside three characters, one of them twice: the hook gives send the exact body', T, async (t) => {
  await assertExact(t, (bytes, bodyAt) => {
    const at = (char, n) => bodyAt + Buffer.byteLength(BODY.slice(0, BODY.indexOf(char)), 'utf8') + n;
    const cuts = [at('你', 1), at('你', 2), at('𠮷', 2), at('谢', 1)];
    return [0, ...cuts].map((from, i) => bytes.subarray(from, cuts[i] ?? bytes.length));
  });
});
