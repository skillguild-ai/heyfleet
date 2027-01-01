// Tests of the hook that gives a heyfleet call its ticket: it keeps text that is not English exactly as it was written, also when
// the bytes of its input arrive in pieces that end inside a character.
//
// Requirement: text that is not English must not be damaged when a Claude
//   Code chat sends it, so the hook decodes the whole stream as UTF-8.
// Spec: openspec/specs/harness-plugins/spec.md "The same tools everywhere".
//
// The seam is the real hook command of plugins/claude-code/hooks/hooks.json
// for the heyfleet tools, run by a shell as Claude Code runs it, with a send
// as its PreToolUse input. The expected body is the one the test wrote.
//
// So that the pieces really arrive apart with no real-time sleep (2026-12-31):
// a tiny preload observes `process.stdin.push` inside the child and writes the
// cumulative raw byte count to fd 3. The parent waits for each piece's exact
// byte count to be pushed into `process.stdin` before writing the next piece,
// so the OS pipe can never coalesce adjacent pieces — even 1-byte mid-character
// pieces.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { makeHome, childEnv, preToolInput, within, ON_ENV, PLUGIN_DIR, TOOL, HEX32 } from './helpers.js';

const T = { skip: process.platform === 'win32' ? 'the hook command is run by /bin/sh' : false, timeout: 60_000 };
const TO = 'owner/mac-b/codex/kq-b';
const BODY = '你好，构建完成了：见 PR 147 𠮷。谢谢';

// Preload script that reports every raw chunk pushed into process.stdin over
// fd 3 so the parent can gate each piece on the previous piece's delivery.
const STDIN_BARRIER_PRELOAD = `import fs from 'node:fs';
let seen = 0;
const origPush = process.stdin.push;
process.stdin.push = function (chunk, encoding) {
  const res = origPush.call(this, chunk, encoding);
  if (chunk !== null && chunk !== undefined) {
    const len = Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(chunk, encoding);
    if (len > 0) {
      seen += len;
      fs.writeSync(3, seen + '\\n');
    }
  }
  return res;
};
`;

// The one command hooks.json gives for a call of the heyfleet tool `tool`.
function hookCommand(tool) {
  const { hooks } = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, 'hooks', 'hooks.json'), 'utf8'));
  const found = hooks.PreToolUse.filter((entry) => new RegExp(`^(?:${entry.matcher})$`).test(TOOL(tool))).flatMap((entry) => entry.hooks);
  assert.equal(found.length, 1, `set-up: one PreToolUse hook for ${TOOL(tool)}`);
  return found[0].command;
}

// Runs the hook of `send` with its input in the pieces that `cut` gives (from
// the input's bytes and the place where the body starts); resolves
// { code, stdout, stderr }.
async function runHook(ctx, args, cut) {
  const input = preToolInput('chat-zh', 'send', args);
  const bytes = Buffer.from(JSON.stringify(input), 'utf8');
  const bodyAt = bytes.indexOf(Buffer.from(args.body, 'utf8'));
  assert.ok(bodyAt >= 0, 'set-up: the body is in the input bytes');
  const pieces = cut(bytes, bodyAt);
  assert.deepEqual(Buffer.concat(pieces), bytes, 'set-up: the pieces are the whole input');

  const preloadFile = path.join(ctx.s.dir, 'stdin-barrier-preload.mjs');
  fs.writeFileSync(preloadFile, STDIN_BARRIER_PRELOAD);
  const env = { ...childEnv(ctx.home, ON_ENV), CLAUDE_PLUGIN_ROOT: PLUGIN_DIR };
  env.PATH = `${path.dirname(process.execPath)}:${env.PATH ?? '/usr/bin:/bin'}`;
  env.NODE_OPTIONS = [env.NODE_OPTIONS, `--import=${pathToFileURL(preloadFile).href}`].filter(Boolean).join(' ');

  const child = spawn('/bin/sh', ['-c', hookCommand('send')], {
    cwd: ctx.s.dir,
    env,
    stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
    detached: true,
  });
  const out = [];
  const err = [];
  child.stdout.on('data', (d) => out.push(d));
  child.stderr.on('data', (d) => err.push(d));
  child.stdin.on('error', () => {}); // a hook that ends before it has read all
  const closed = new Promise((resolve) => child.once('close', (code) => resolve(code)));
  ctx.s.onCleanup(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        // already gone
      }
    }
    await closed;
  });

  let acked = 0;
  let ackClosed = false;
  let ackBuf = '';
  const ackWaiters = new Set();
  const notifyAck = () => {
    for (const wake of [...ackWaiters]) wake();
  };
  const ackStream = child.stdio[3];
  ackStream.setEncoding('utf8');
  ackStream.on('data', (chunk) => {
    ackBuf += chunk;
    let nl;
    while ((nl = ackBuf.indexOf('\n')) >= 0) {
      const n = Number(ackBuf.slice(0, nl));
      if (Number.isFinite(n) && n > acked) acked = n;
      ackBuf = ackBuf.slice(nl + 1);
    }
    notifyAck();
  });
  ackStream.once('close', () => {
    ackClosed = true;
    notifyAck();
  });
  closed.then(() => {
    ackClosed = true;
    notifyAck();
  });
  const waitForAck = (target) =>
    new Promise((resolve) => {
      const check = () => {
        if (acked >= target || ackClosed) {
          ackWaiters.delete(check);
          resolve();
        }
      };
      ackWaiters.add(check);
      check();
    });

  let sent = 0;
  for (const [i, piece] of pieces.entries()) {
    sent += piece.length;
    await within(new Promise((resolve) => child.stdin.write(piece, () => resolve())), 20_000, `piece ${i + 1} to be written`);
    await within(waitForAck(sent), 20_000, `piece ${i + 1} to be delivered to process.stdin`);
    if (ackClosed) break;
    assert.equal(
      acked,
      sent,
      i + 1 < pieces.length
        ? `set-up: piece ${i + 1} delivered as its own raw chunk before piece ${i + 2}`
        : `set-up: final piece ${i + 1} delivered to process.stdin`,
    );
  }
  child.stdin.end();
  const code = await within(closed, 20_000, 'the hook to end');
  const stdout = Buffer.concat(out).toString('utf8');
  const stderr = Buffer.concat(err).toString('utf8');
  assert.equal(acked, bytes.length, `set-up: all input bytes delivered to process.stdin (code=${code}, stderr=${stderr})`);
  return { code, stdout, stderr };
}

const hex = (text) => Buffer.from(text, 'utf8').toString('hex');

async function assertExact(t, cut) {
  const ctx = makeHome(t, { prefix: 'issue147-zh-' });
  const args = { to: TO, body: BODY, wake: true };
  const r = await runHook(ctx, args, cut);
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
