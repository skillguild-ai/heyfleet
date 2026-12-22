// Loads a chat in the ChatGPT app without bringing the app forward (issue
// 179; design.md, the Codex row of the wake table). Codex starts a queued
// message only in a chat that the app has loaded, and the app's documented
// link codex://threads/<id> loads one. `open -g` keeps the app behind.
//
// The question before it, whether ChatGPT is behind another app, is one call
// of lsappinfo, which needs no permission of the user. Its answer for the app:
//   [ NULL ]  ASN:0x0-0x19ec8eaf: (in front)
//       bundleID="com.openai.codex"
// without "(in front)" when another app is in front, and nothing at all when
// ChatGPT does not run (seen 2026-12-22, macOS 27.2). `open` would start an app
// that does not run, so only a clear answer is a yes.

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const APP_BUNDLE = 'com.openai.codex';
const CHAT_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export const isChatId = (chat) => typeof chat === 'string' && CHAT_ID.test(chat);

// Runs a tool without a shell. The time limit and an abort of signal both kill
// it with SIGKILL: execFile's own signal option sends SIGTERM even with
// killSignal set.
export async function runKillable(run, file, args, { signal, timeoutMs }) {
  const pending = run(file, args, { timeout: timeoutMs, killSignal: 'SIGKILL', shell: false });
  const stop = () => pending.child?.kill('SIGKILL');
  signal?.addEventListener('abort', stop, { once: true });
  if (signal?.aborted) stop();
  try {
    return await pending;
  } finally {
    signal?.removeEventListener('abort', stop);
  }
}

// { behind, open } for startWaker, or null on another system than macOS.
// Neither ever throws. A no of behind is kept for againMs, so a line that
// waits while the user has ChatGPT in front does not run the tool each second.
export function chatOpener({
  run = promisify(execFile),
  clock = Date.now,
  againMs = 10_000,
  timeoutMs = 10_000,
  platform = process.platform,
} = {}) {
  if (platform !== 'darwin') return null;
  let noAt = -Infinity;
  return {
    async behind({ signal } = {}) {
      if (signal?.aborted || Math.abs(clock() - noAt) < againMs) return false;
      try {
        const { stdout } = await runKillable(run, '/usr/bin/lsappinfo', ['info', '-only', 'bundleid', APP_BUNDLE], { signal, timeoutMs });
        const answer = String(stdout);
        if (answer.includes(`bundleID="${APP_BUNDLE}"`) && !answer.includes('(in front)')) return true;
      } catch {
        // no answer is a no
      }
      noAt = clock();
      return false;
    },
    async open(chat, { signal } = {}) {
      if (!isChatId(chat) || signal?.aborted) return false;
      try {
        await runKillable(run, '/usr/bin/open', ['-g', `codex://threads/${chat}`], { signal, timeoutMs });
        return true;
      } catch {
        return false;
      }
    },
  };
}
