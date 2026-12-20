// One pass of the reopener on this Mac (task 31.2, issue 65; design.md
// "Reopening a stopped Claude Code home chat when the Mac is idle"). The
// Orca plugin's worker starts this file every 5 minutes on system Node 26,
// one pass at a time; it makes one pass (lib/reopen.js) and exits. Its log
// lines go to standard error.
//
// The Mac, without a permission prompt: idle time from `ioreg -c IOHIDSystem`
// (HIDIdleTime, nanoseconds); the front app and Claude's state, and hiding
// Claude, through AppKit from `osascript -l JavaScript`, which sends no Apple
// Event; `open -b <bundle id>` to bring an app back; `open <link>` for the
// continue link. No shell: each runs with its arguments as given.

import { execFile } from 'node:child_process';
import { runPass, CLAUDE_BUNDLE } from '../lib/reopen.js';

const TIME_LIMIT_MS = 10_000;
const running = new Set();

// Runs a tool with its arguments (no shell) and resolves its standard
// output. At the time limit the tool is killed with SIGKILL, so one that
// ignores SIGTERM cannot hold up the pass. Every tool still running is
// tracked, so a stopped pass ends them too (killTools).
export function runTool(file, args, { timeoutMs = TIME_LIMIT_MS } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(
      file,
      args,
      { timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 4 * 1024 * 1024, encoding: 'utf8' },
      (error, stdout) => {
        running.delete(child);
        if (error) reject(error);
        else resolve(stdout);
      },
    );
    running.add(child);
  });
}

// Kills (SIGKILL) every tool runTool started that still runs; how many.
export function killTools() {
  let n = 0;
  for (const child of running) {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
      n += 1;
    }
    running.delete(child);
  }
  return n;
}

const run = (file, args) => runTool(file, args);

// HIDIdleTime of `ioreg -c IOHIDSystem` in milliseconds, or null.
export function parseIdle(text) {
  const match = /"HIDIdleTime"\s*=\s*(\d+)/.exec(String(text ?? ''));
  if (!match) return null;
  return Number(BigInt(match[1]) / 1_000_000n);
}

const SCREEN_JS = `ObjC.import('AppKit');
function run() {
  const f = $.NSWorkspace.sharedWorkspace.frontmostApplication;
  const c = $.NSRunningApplication.runningApplicationsWithBundleIdentifier('${CLAUDE_BUNDLE}');
  const claude = c.count > 0 ? c.objectAtIndex(0) : null;
  return JSON.stringify({
    running: claude !== null,
    hidden: claude ? claude.hidden : false,
    front: f ? ObjC.unwrap(f.bundleIdentifier) : null,
  });
}`;

const HIDE_JS = `ObjC.import('AppKit');
function run() {
  const c = $.NSRunningApplication.runningApplicationsWithBundleIdentifier('${CLAUDE_BUNDLE}');
  if (c.count > 0) c.objectAtIndex(0).hide;
  return 'done';
}`;

export const mac = {
  async idleMs() {
    try {
      return parseIdle(await run('/usr/sbin/ioreg', ['-c', 'IOHIDSystem']));
    } catch {
      return null;
    }
  },
  async screen() {
    const value = JSON.parse(await run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', SCREEN_JS]));
    return {
      running: value.running === true,
      hidden: value.hidden === true,
      front: typeof value.front === 'string' ? value.front : null,
    };
  },
  async hide() {
    await run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', HIDE_JS]);
  },
  async activate(bundleId) {
    await run('/usr/bin/open', ['-b', bundleId]);
  },
  async open(url) {
    await run('/usr/bin/open', [url]);
  },
};

async function main() {
  const log = (line) => process.stderr.write(`${line}\n`);
  // The worker stops a pass with SIGTERM: end every tool it runs, then exit.
  process.once('SIGTERM', () => {
    killTools();
    process.exit(143);
  });
  await runPass({ ...mac, log });
}

if (import.meta.main) {
  main().then(
    () => process.exit(0),
    (error) => {
      process.stderr.write(`agent-msg reopen: error: ${error?.message ?? error}\n`);
      process.exit(1);
    },
  );
}
