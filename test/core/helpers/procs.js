// Shared test helpers: scratch folders under <repo>/.tmp and
// child processes that are always killed when the test ends.
// Not a test file (no .test.js suffix).

import fs from 'node:fs';
import path from 'node:path';
import { fork, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const helpersDir = fileURLToPath(new URL('./', import.meta.url));

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// The process's own monotonic clock in milliseconds. No mock timer, Date
// stand-in or performance.now probe of a test moves it (2027-01-01).
const monotonicMs = () => Number(process.hrtime.bigint() / 1_000_000n);

// The real setImmediate, kept before any test puts the timers on its own clock.
const realSetImmediate = setImmediate;
const turn = () => new Promise((resolve) => realSetImmediate(resolve));
// Event-loop turns after a step of the lease clock: enough for the promise
// chains that the step and its kicks set off, with no timer (2027-01-01).
const STEP_TURNS = 4;

// Poll until fn() returns a truthy value; return that value. Between looks it
// waits pause(intervalMs), by default on this process's setTimeout.
// timeoutMs is only a safety bound against a hang, never a verdict that a
// busy machine or a test's clock can decide: it ends the wait only once both
// more than timeoutMs have passed on now() (the process's monotonic clock,
// not Date and not performance.now) and fn was asked as many times as that
// many milliseconds of polls take. A process that stood still has then still
// looked often enough (2027-01-01).
export async function waitFor(fn, {
  timeoutMs = 5000,
  intervalMs = 20,
  what = 'condition',
  now = monotonicMs,
  pause = sleep,
} = {}) {
  const started = now();
  const looks = Math.max(1, Math.ceil(timeoutMs / intervalMs));
  for (let looked = 1; ; looked += 1) {
    const value = await fn();
    if (value) return value;
    if (looked >= looks && now() - started > timeoutMs) {
      throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`);
    }
    await pause(intervalMs);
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

// Moves that clock by ms in steps of 10 ms. After each step it kicks every
// mailroom in `waiting`, so that one on standby tries for the lease once at
// this reading of the clock, lets what the step and the kicks set off run
// (event-loop turns, no timer), then awaits onStep with the time passed so
// far. No real time passes on purpose (2027-01-01).
export async function moveLeaseClock(t, ms, onStep = () => {}, { waiting = [] } = {}) {
  for (let passed = 10; passed <= ms; passed += 10) {
    t.mock.timers.tick(10);
    for (const room of waiting) room.kick();
    for (let i = 0; i < STEP_TURNS; i += 1) await turn();
    await onStep(passed);
  }
}

// Moves that clock over twice takeoverMs; each mailroom in `waiting` tries for
// the lease at every step. After each step, takeoverMs itself among them, the
// holder of `lease` must have renewed it in time: the stored heartbeat is
// younger than takeoverMs on the test's clock, under that lease's generation.
// The age is counted from the clock's reading at the start plus the time
// moved, and Date must show that same reading: a Date that is not held
// (holdLeaseClock) is an error, not a wall-clock age (2027-01-01).
export async function keepsLease(t, store, lease, takeoverMs, { waiting = [] } = {}) {
  const stored = store.db.prepare('SELECT generation, heartbeat FROM lease WHERE one = 1');
  const start = Date.now();
  await moveLeaseClock(t, 2 * takeoverMs, (passed) => {
    const now = start + passed;
    if (Date.now() !== now) {
      throw new Error(`after ${passed} ms Date reads ${Date.now() - start} ms since the start, not ${passed}: keepsLease needs the lease clock held (holdLeaseClock)`);
    }
    const { generation, heartbeat } = stored.get();
    if (generation !== lease.generation) throw new Error(`after ${passed} ms the lease has generation ${generation}, not ${lease.generation}: its holder lost it`);
    const age = now - heartbeat;
    if (age >= takeoverMs) throw new Error(`after ${passed} ms the lease's heartbeat is ${age} ms old, not younger than takeoverMs (${takeoverMs} ms): its holder did not renew in time`);
  }, { waiting });
}

// A child process on IPC. No timer bounds a wait for it (2027-01-02): a
// request ends by its reply, waitMessage by the message it names, and both by
// the child's end. Once the child has exited and its standard error and IPC
// channel are closed ('close'), every request and every wait for a message
// still pending rejects with the exit code or signal and that standard error,
// and so does each one asked after that. A test's own timeout is the only
// bound against a child that hangs.
class Child {
  constructor(script, args) {
    this.stderr = '';
    this.proc = fork(path.join(helpersDir, script), args, {
      execArgv: [],
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    });
    this.proc.stderr.on('data', (d) => { this.stderr += d; });
    this.nextId = 1;
    this.pending = new Map(); // rid -> { cmd, resolve, reject }
    this.messages = [];
    this.waiters = [];
    this.ended = null; // once the child is gone: (what) => the Error a wait for `what` gets
    this.exited = new Promise((resolve) => {
      this.proc.once('close', (code, signal) => {
        this.ended = (what) => new Error(`child exited (code ${code}, signal ${signal}) before ${what}. stderr: ${this.stderr}`);
        for (const { cmd, reject } of this.pending.values()) reject(this.ended(`replying to '${cmd}'`));
        this.pending.clear();
        for (const w of this.waiters.splice(0)) w.reject(this.ended(`sending a '${w.type}' message`));
        resolve({ code, signal });
      });
    });
    this.proc.on('message', (m) => {
      if (m && m.rid && this.pending.has(m.rid)) {
        const p = this.pending.get(m.rid);
        this.pending.delete(m.rid);
        p.resolve(m);
        return;
      }
      this.messages.push(m);
      this.onNote?.(m);
      for (const w of [...this.waiters]) {
        if (m && m.type === w.type) {
          this.waiters.splice(this.waiters.indexOf(w), 1);
          w.resolve(m);
        }
      }
    });
  }

  get pid() { return this.proc.pid; }

  // Resolve with the first message (past or future) of the given type.
  waitMessage(type) {
    const found = this.messages.find((m) => m && m.type === type);
    if (found) return Promise.resolve(found);
    if (this.ended) return Promise.reject(this.ended(`sending a '${type}' message`));
    return new Promise((resolve, reject) => {
      this.waiters.push({ type, resolve, reject });
    });
  }

  ready() { return this.waitMessage('ready'); }

  // Send a command; resolve with the child's reply object.
  request(cmd, args = {}) {
    if (this.ended) return Promise.reject(this.ended(`replying to '${cmd}'`));
    const rid = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(rid, { cmd, resolve, reject });
      // With a callback, a child that has just ended gives no 'error' event:
      // its pending request fails when it is gone.
      this.proc.send({ rid, cmd, ...args }, () => {});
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

// A child (helpers/identity-child.js, helpers/open-child.js) whose requests
// with the same `at`, given before the next setImmediate, start together.
// `at` only names the group: it is not read as a time. Each child of a group
// says it is armed and holds the request; once every child of the group has
// armed, a release to each, sent in one loop, starts them all at once. No
// clock lines them up (2027-01-01).
class TogetherChild extends Child {
  constructor(script, args, groups) {
    super(script, args);
    this.groups = groups; // at -> the group still open for requests until the next setImmediate
    this.held = new Map(); // rid -> its group, until the child has armed
  }

  request(cmd, args = {}) {
    const at = args.at;
    // A child that is gone joins no group: its request rejects at once.
    if (at === undefined || at === null || this.ended) return super.request(cmd, args);
    let group = this.groups.get(at);
    if (!group) {
      group = { members: [], armed: 0 };
      this.groups.set(at, group);
      realSetImmediate(() => {
        if (this.groups.get(at) === group) this.groups.delete(at);
      });
    }
    const rid = this.nextId; // the rid that super.request gives this request
    group.members.push({ child: this, rid });
    this.held.set(rid, group);
    return super.request(cmd, args);
  }

  onNote(m) {
    if (m?.type !== 'armed') return;
    const group = this.held.get(m.of);
    if (!group) return;
    this.held.delete(m.of);
    group.armed += 1;
    if (group.armed < group.members.length) return;
    for (const [at, open] of this.groups) if (open === group) this.groups.delete(at);
    // With a callback, a child that has just ended gives no 'error' event:
    // its pending request fails when it exits.
    for (const { child, rid } of group.members) child.proc.send({ cmd: 'release', of: rid }, () => {});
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
  const groups = new Map(); // at -> the children asked to start together
  const errors = [];
  const remove = () => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (err) {
      errors.push(err);
    }
    const all = errors.splice(0);
    if (all.length === 1) throw all[0];
    if (all.length > 1) throw new AggregateError(all, 'scratch cleanup failed');
  };
  // node:test runs after-hooks in the order they were registered, and stops
  // at the first that throws. A hook that the test registers after this one,
  // such as a stop of a worker that still writes into the folder, therefore
  // ran after the folder was removed (ENOTEMPTY), or not at all. So every
  // later hook goes through this t.after: it runs in its place, its error is
  // kept for the end, and the removal moves behind it (2027-01-01).
  const original = t.after;
  let later = false; // a hook was registered after this one
  let tail = null; // the one hook, behind all others, that removes the folder
  original.call(t, async () => {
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
    if (!later) remove();
  });
  t.after = function after(fn, ...rest) {
    later = true;
    const result = original.call(t, async function (...args) {
      try {
        await Reflect.apply(fn, this, args);
      } catch (err) {
        errors.push(err);
      }
    }, ...rest);
    if (tail) tail.cancelled = true;
    const mine = { cancelled: false };
    tail = mine;
    original.call(t, () => {
      if (!mine.cancelled) remove();
    });
    return result;
  };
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
      const c = new TogetherChild('identity-child.js', [identityDir], groups);
      children.push(c);
      await c.ready();
      return c;
    },
    // A process (helpers/open-child.js) that opens a store file on command.
    async openChild() {
      const c = new TogetherChild('open-child.js', [], groups);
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
