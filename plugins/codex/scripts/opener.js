// Loads a chat in the ChatGPT app while the user works in another one
// (docs/design.md, "A Codex chat that is not loaded"). Codex starts a queued
// message only in a chat that the app has loaded, and the app's documented
// link codex://threads/<id> loads one. With `open -g` macOS does
// not bring the app forward, but ChatGPT came to the front all the same (seen
// 2026-12-22). So a chat is opened only in a short pause of the user, and the
// app that was in front before is brought back.
//
// None of the questions needs a permission of the user. One call of lsappinfo
// says whether ChatGPT runs and is in front. Its answer for the app:
//   [ NULL ]  ASN:0x0-0x19ec8eaf: (in front)
//       bundleID="com.openai.codex"
// without "(in front)" when another app is in front, and nothing at all when
// ChatGPT does not run (seen 2026-12-22, macOS 27.2). `lsappinfo front` gives
// the ASN of the app in front, and ioreg the time since the last key or mouse
// input. `open` would start an app that does not run, so only a clear answer
// is a yes.

import { execFile } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

const APP_BUNDLE = 'com.openai.codex';
const LSAPPINFO = '/usr/bin/lsappinfo';
const OPEN = '/usr/bin/open';
const ASN = /^ASN:0x[0-9a-f]+-0x[0-9a-f]+:$/i;
const PAUSE_MS = 5000; // without input, before a chat is opened
const LOOK_MS = 3000; // how long ChatGPT can take the front after the opening
const LOOK_EVERY_MS = 250;
// In front on a locked Mac. `open -b` would start them, and nobody is looking.
const NOBODYS = new Set(['com.apple.loginwindow', 'com.apple.ScreenSaver.Engine']);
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

const bundleIn = (answer) => /bundleID="([A-Za-z0-9._-]+)"/.exec(answer)?.[1] ?? null;

// { behind, open } for startWaker, or null on another system than macOS.
// Neither ever throws.
export function chatOpener({
  run = promisify(execFile),
  clock = Date.now,
  sleep = (ms, { signal } = {}) => delay(ms, undefined, { signal }),
  againMs = 10_000,
  timeoutMs = 10_000,
  platform = process.platform,
} = {}) {
  if (platform !== 'darwin') return null;
  let noAt = -Infinity;
  let noMs = 0;

  // The questions. Each gives null when the answer is not clear.
  const ask = async (file, args, signal) => {
    if (signal?.aborted) return null;
    try {
      return String((await runKillable(run, file, args, { signal, timeoutMs })).stdout);
    } catch {
      return null;
    }
  };
  const infoOf = (app, signal) => ask(LSAPPINFO, ['info', '-only', 'bundleid', app], signal);
  const chatGptInFront = async (signal) => {
    const answer = await infoOf(APP_BUNDLE, signal);
    return answer !== null && bundleIn(answer) === APP_BUNDLE ? answer.includes('(in front)') : null;
  };
  const appInFront = async (signal) => {
    const asn = (await ask(LSAPPINFO, ['front'], signal))?.trim() ?? '';
    return ASN.test(asn) ? bundleIn((await infoOf(asn, signal)) ?? '') : null;
  };
  const idleMs = async (signal) => {
    const match = /"HIDIdleTime"\s*=\s*(\d+)/.exec((await ask('/usr/sbin/ioreg', ['-r', '-d', '1', '-c', 'IOHIDSystem'], signal)) ?? '');
    return match ? Number(match[1]) / 1e6 : null;
  };

  // ChatGPT took the front with the link: gives it back to app, once, unless
  // somebody used the Mac since askedAt or a slow tool took too long.
  const giveBack = async ({ app, askedAt }, signal) => {
    const from = clock();
    const over = () => Math.abs(clock() - from) >= LOOK_MS;
    for (;;) {
      if ((await chatGptInFront(signal)) === true) {
        const idle = await idleMs(signal);
        if (idle !== null) {
          if (!over() && idle >= Math.abs(clock() - askedAt)) await ask(OPEN, ['-b', app], signal);
          return;
        }
      }
      if (signal?.aborted || over()) return;
      await sleep(LOOK_EVERY_MS, { signal });
    }
  };

  return {
    // { app, askedAt }: the bundle id of the app that ChatGPT is behind, and
    // when the pause was asked for, so that open sees any input since then. Or
    // null: open nothing now. A null is kept for againMs, so a line that waits while the user has
    // ChatGPT in front does not run the tools each second; after input only
    // until a pause of PAUSE_MS can be over.
    async behind({ signal } = {}) {
      if (signal?.aborted || Math.abs(clock() - noAt) < noMs) return null;
      let idle = null;
      if ((await chatGptInFront(signal)) === false) {
        const app = await appInFront(signal);
        if (app !== null && app !== APP_BUNDLE) {
          const askedAt = clock();
          idle = await idleMs(signal);
          if (idle !== null && idle >= PAUSE_MS) return { app, askedAt };
        }
      }
      noAt = clock();
      noMs = idle === null ? againMs : PAUSE_MS - idle;
      return null;
    },
    // front is what behind gave. True: the link was opened. Resolves when the looking after it is over. A
    // failed open is looked after too: the link can have arrived.
    async open(chat, { front, signal } = {}) {
      if (!isChatId(chat) || signal?.aborted) return false;
      const opened = (await ask(OPEN, ['-g', `codex://threads/${chat}`], signal)) !== null;
      if (front && !NOBODYS.has(front.app)) {
        try {
          await giveBack(front, signal);
        } catch {
          // stopped while it slept
        }
      }
      return opened;
    },
  };
}
