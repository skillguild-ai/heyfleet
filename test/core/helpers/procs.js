// Shared test helpers: scratch folders under <repo>/.tmp and
// child processes that are always killed when the test ends.
// Not a test file (no .test.js suffix).

import fs from 'node:fs';
import path from 'node:path';
import { fork, spawnSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

export const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const helpersDir = fileURLToPath(new URL('./', import.meta.url));

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Poll until fn() returns a truthy value; return that value, or throw after timeoutMs.
// The timeout runs on performance.now(), so it still ends when a test holds Date.
export async function waitFor(fn, { timeoutMs = 5000, intervalMs = 20, what = 'condition' } = {}) {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (performance.now() > deadline) throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`);
    await sleep(intervalMs);
  }
}

// Puts Date and setInterval of this process on a clock that only the test moves
// (Node's mock timers; put back when the test ends). A Lease reads the time from
// Date and renews with setInterval, so it ages and renews on one clock, however
// long the process stands still. A mailroom's own loops use neither: they stay
// on real time. Call it before the first lease is taken.
export function holdLeaseClock(t) {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.now() });
}

// Moves that clock by ms in steps of 10 ms, with real time after each step for
// the loops that run on it, then calls onStep with the time passed so far.
export async function moveLeaseClock(t, ms, onStep = () => {}) {
  for (let passed = 10; passed <= ms; passed += 10) {
    t.mock.timers.tick(10);
    await sleep(10);
    onStep(passed);
  }
}

// Moves that clock over twice takeoverMs; a mailroom that waits for the lease
// tries many times meanwhile. After each step, takeoverMs itself among them, the
// holder of `lease` must have renewed it in time: the stored heartbeat is younger
// than takeoverMs, under that lease's generation. That does not depend on when
// the other mailroom tries.
export async function keepsLease(t, store, lease, takeoverMs) {
  const stored = store.db.prepare('SELECT generation, heartbeat FROM lease WHERE one = 1');
  await moveLeaseClock(t, 2 * takeoverMs, (passed) => {
    const { generation, heartbeat } = stored.get();
    if (generation !== lease.generation) throw new Error(`after ${passed} ms the lease has generation ${generation}, not ${lease.generation}: its holder lost it`);
    const age = Date.now() - heartbeat;
    if (age >= takeoverMs) throw new Error(`after ${passed} ms the lease's heartbeat is ${age} ms old, not younger than takeoverMs (${takeoverMs} ms): its holder did not renew in time`);
  });
}

class Child {
  constructor(script, args) {
    this.stderr = '';
    this.proc = fork(path.join(helpersDir, script), args, {
      execArgv: [],
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    });
    this.proc.stderr.on('data', (d) => { this.stderr += d; });
    this.nextId = 1;
    this.pending = new Map();
    this.messages = [];
    this.waiters = [];
    this.exited = new Promise((resolve) => {
      this.proc.once('exit', (code, signal) => {
        for (const { reject } of this.pending.values()) {
          reject(new Error(`child exited (code ${code}, signal ${signal}) before replying. stderr: ${this.stderr}`));
        }
        this.pending.clear();
        resolve({ code, signal });
      });
    });
    this.proc.on('message', (m) => {
      if (m && m.rid && this.pending.has(m.rid)) {
        const p = this.pending.get(m.rid);
        this.pending.delete(m.rid);
        clearTimeout(p.timer);
        p.resolve(m);
        return;
      }
      this.messages.push(m);
      for (const w of [...this.waiters]) {
        if (w.match(m)) {
          this.waiters.splice(this.waiters.indexOf(w), 1);
          clearTimeout(w.timer);
          w.resolve(m);
        }
      }
    });
  }

  get pid() { return this.proc.pid; }

  // Resolve with the first message (past or future) of the given type.
  waitMessage(type, timeoutMs = 10000) {
    const found = this.messages.find((m) => m && m.type === type);
    if (found) return Promise.resolve(found);
    return new Promise((resolve, reject) => {
      const w = { match: (m) => m && m.type === type, resolve };
      w.timer = setTimeout(() => {
        this.waiters.splice(this.waiters.indexOf(w), 1);
        reject(new Error(`no '${type}' message from child within ${timeoutMs} ms. stderr: ${this.stderr}`));
      }, timeoutMs);
      this.waiters.push(w);
    });
  }

  ready() { return this.waitMessage('ready'); }

  // Send a command; resolve with the child's reply object.
  request(cmd, args = {}, { timeoutMs = 10000 } = {}) {
    const rid = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(rid);
        reject(new Error(`child gave no reply to '${cmd}' within ${timeoutMs} ms. stderr: ${this.stderr}`));
      }, timeoutMs);
      this.pending.set(rid, { resolve, reject, timer });
      this.proc.send({ rid, cmd, ...args });
    });
  }

  send(msg) { this.proc.send(msg); }

  kill(signal) { return this.proc.kill(signal); }

  async destroy() {
    if (this.proc.exitCode === null && this.proc.signalCode === null) {
      this.proc.kill('SIGKILL'); // also ends a SIGSTOPped child
    }
    await this.exited;
  }
}

// One scratch folder under <repo>/.tmp per test, plus every child started in
// it. All children are killed and the folder removed when the test ends,
// pass or fail.
export function scratch(t, prefix = 'issue9-') {
  const base = path.join(repoRoot, '.tmp');
  fs.mkdirSync(base, { recursive: true });
  const dir = fs.mkdtempSync(path.join(base, prefix));
  const children = [];
  const closers = [];
  t.after(async () => {
    const errors = [];
    const childResults = await Promise.allSettled(children.map((c) => c.destroy()));
    for (const r of childResults) {
      if (r.status === 'rejected') errors.push(r.reason);
    }
    while (closers.length > 0) { // last opened, first closed (including nested registrations)
      const close = closers.pop();
      try {
        await close();
      } catch (err) {
        errors.push(err);
      }
    }
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (err) {
      errors.push(err);
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, 'scratch cleanup failed');
  });
  return {
    dir,
    // A worker process (helpers/worker.js) that opens the store at cfg.file
    // and, if cfg.lease, a Lease on it.
    async worker(cfg) {
      const c = new Child('worker.js', [JSON.stringify(cfg)]);
      children.push(c);
      const ready = await c.ready();
      c.startError = ready.startError;
      return c;
    },
    // A process (helpers/identity-child.js) that loads or creates the identity in dir.
    async identityChild(identityDir) {
      const c = new Child('identity-child.js', [identityDir]);
      children.push(c);
      await c.ready();
      return c;
    },
    // A process (helpers/open-child.js) that opens a store file on command.
    async openChild() {
      const c = new Child('open-child.js', []);
      children.push(c);
      await c.ready();
      return c;
    },
    // A process (helpers/receive-child.js) that runs receiveBatch under its
    // own Lease on cfg.file (crash tests).
    async receiveChild(cfg) {
      const c = new Child('receive-child.js', [JSON.stringify(cfg)]);
      children.push(c);
      const ready = await c.ready();
      c.startError = ready.startError;
      return c;
    },
    onCleanup(fn) { closers.push(fn); },
  };
}

function formatProcFailure(res) {
  const parts = [];
  if (res?.error) {
    const detail = res.error.code ? `${res.error.code}: ${res.error.message}` : String(res.error.message ?? res.error);
    parts.push(`error=${JSON.stringify(detail)}`);
  }
  if (res?.status !== undefined) parts.push(`status=${res.status}`);
  if (res?.signal) parts.push(`signal=${res.signal}`);
  const stderr = (res?.stderr ?? '').trim();
  if (stderr) parts.push(`stderr=${JSON.stringify(stderr)}`);
  const stdout = (res?.stdout ?? '').trim();
  if (stdout) parts.push(`stdout=${JSON.stringify(stdout)}`);
  return parts.join(', ') || 'no details';
}

// Fail fast with an explicit "no result" error when this environment cannot
// list processes with /bin/ps or /usr/bin/pgrep (e.g. EPERM or missing
// sysmond in a sandboxed run), instead of giving a false pass, a silent skip,
// or an unexplained downstream failure (2026-12-31).
export function requireProcessList({
  tool = 'ps',
  pids,
  pid = process.pid,
  ppid = process.ppid,
  run = spawnSync,
} = {}) {
  if (tool === 'ps') {
    const targets = pids ?? [pid];
    if (!Array.isArray(targets) || targets.length === 0) {
      throw new RangeError('requireProcessList: pids must be a non-empty array');
    }
    for (const target of targets) {
      const want = String(target);
      const res = run('/bin/ps', ['-o', 'pid=', '-p', want], { encoding: 'utf8' });
      const got = (res?.stdout ?? '').trim();
      if (res?.error || res?.status !== 0 || got !== want) {
        throw new Error(
          `no result: this environment cannot list processes via /bin/ps (pid=${want}, ${formatProcFailure(res)})`,
        );
      }
    }
    return;
  }
  if (tool === 'pgrep') {
    const want = String(pid);
    const parent = String(ppid);
    // On macOS BSD pgrep, -a is required so pgrep includes its ancestor
    // process.pid; on Linux procps-ng, -a prints "<pid> <cmdline>" and also
    // includes process.pid. Matching the first whitespace-separated token
    // handles both formats cleanly.
    const res = run('/usr/bin/pgrep', ['-a', '-P', parent], { encoding: 'utf8' });
    const found = (res?.stdout ?? '')
      .split(/\r?\n/)
      .some((line) => line.trim().split(/\s+/)[0] === want);
    if (res?.error || res?.status !== 0 || !found) {
      throw new Error(
        `no result: this environment cannot list processes via /usr/bin/pgrep (pid=${want}, ppid=${parent}, ${formatProcFailure(res)})`,
      );
    }
    return;
  }
  throw new RangeError(`requireProcessList: unknown tool ${JSON.stringify(tool)}`);
}

// Run /usr/bin/pgrep -f <pattern> and return matching numeric PIDs.
// Only exit status 1 with no spawn error and empty stderr counts as zero
// matches; any other error throws a clear "no result" error (2026-12-31).
export function pgrepPids(pattern, { run = spawnSync } = {}) {
  const res = run('/usr/bin/pgrep', ['-f', pattern], { encoding: 'utf8' });
  const stderr = (res?.stderr ?? '').trim();
  if (!res?.error && res?.status === 0) {
    return (res.stdout ?? '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map(Number);
  }
  if (!res?.error && res?.status === 1 && stderr === '') {
    return [];
  }
  throw new Error(
    `no result: this environment cannot list processes via /usr/bin/pgrep (pattern=${JSON.stringify(pattern)}, ${formatProcFailure(res)})`,
  );
}
