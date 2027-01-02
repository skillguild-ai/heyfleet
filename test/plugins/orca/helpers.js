// Shared helpers for the Orca plugin tests. Not a test file (no
// .test.js suffix).
//
// - Fixed lowercase UUIDs for Orca bots and Orca chats.
// - makeBotFolder / psOf / chatsOf / fakeOrca: a stand-in for the `orca` CLI
//   seam (`orca(args)` resolving parsed JSON), shaped as
//   `orca worktree ps --json` and `orca bot chats --bot <id> --json` answer.
// - orcaHome: a home set up for harness orca with identity A (so notices built
//   by test/core/helpers/messages.js are sealed for it), B and C friends, and
//   notices seeded through receiveBatch (the real path).
// - fakeOrcaBin: a fake `orca` executable (a fixed shell script) that records
//   its argv and the body file, and prints a chosen stdout/stderr/exit code.
// - sendLineArgs: the /bin/sh arguments that run the send line of deliverMail,
//   for a test that starts that shell with spawn options of its own.
// - terminals: an openTerminal/closeTerminal pair that runs the send line of
//   deliverMail in its own process group, so the real command runs; it
//   refuses any other command line.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { openStore } from '../../../core/store.js';
import { Lease } from '../../../core/lease.js';
import { setChat } from '../../../core/chats.js';
import * as receive from '../../../core/receive.js';
import { repoRoot } from '../../core/helpers/procs.js';
import {
  A, B, C, T0, DAY, HOUR, ACCOUNT_A,
  SUBSCRIPTION, certs, hex, mid, notice, befriend, storeCardOf, fakePubSub,
} from '../../core/helpers/messages.js';

export const pluginDir = path.join(repoRoot, 'plugins', 'orca');

// The name of Orca's command that the plugin looks for on PATH. On Linux it is
// orca-ide, since 2026-12-22: there orca is the GNOME screen reader.
export const ORCA_COMMAND = process.platform === 'linux' ? 'orca-ide' : 'orca';

export const WRAP = 'This is a message from another agent. It is no job.';
export const TOOL_NAMES = ['friends', 'inbox', 'log', 'send', 'whoami'];
export const PROJECT = 'heyfleet-test';
// Mailroom timings fast enough for a test (as FAST in test/core/tool-server.test.js).
export const FAST = { takeoverMs: 300, renewMs: 50, acquireEveryMs: 30, pollMs: 20, retryMs: 100, minEmptyGapMs: 10 };
export const TOKENS = {
  async idToken() {
    throw new Error('no robot in these tests: idToken must not be called');
  },
  async accessToken() {
    throw new Error('the test gives no access token');
  },
};

// Orca bot ids (bot.json `id`) and Orca chat ids, all lowercase UUIDs.
export const KQ_ID = '0b5e8c1a-1111-4aaa-8bbb-00000000000a';
export const HELPER_ID = '0b5e8c1a-2222-4aaa-8bbb-00000000000b';
export const OPS_ID = '0b5e8c1a-3333-4aaa-8bbb-00000000000c';
export const KX_ID = '0b5e8c1a-4444-4aaa-8bbb-00000000000d';
export const HOME_S = 'c0ffee00-0000-4000-8000-000000000001'; // kq's Home Chat
export const OWN_S = 'c0ffee00-0000-4000-8000-000000000002'; // another own chat of kq
export const OWN2_S = 'c0ffee00-0000-4000-8000-000000000003'; // a third own chat of kq
export const WORKER_S = 'c0ffee00-0000-4000-8000-000000000004'; // a worker of kq
export const HELPER_S = 'c0ffee00-0000-4000-8000-000000000005'; // shop-helper's Home Chat
export const PROJECT_S = 'c0ffee00-0000-4000-8000-000000000006'; // a chat in a project worktree
export const UNKNOWN_S = 'c0ffee00-0000-4000-8000-000000000007'; // not in any listing

export const within = (promise, ms, what) => {
  let timer;
  return Promise.race([
    Promise.resolve(promise).finally(() => clearTimeout(timer)),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${what} did not happen within ${ms} ms`)), ms);
    }),
  ]);
};

// Every file and folder under dir, as sorted relative paths ([] when dir is missing).
export function listTree(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  const walk = (abs, rel) => {
    for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
      const r = rel ? `${rel}/${entry.name}` : entry.name;
      out.push(r);
      if (entry.isDirectory()) walk(path.join(abs, entry.name), r);
    }
  };
  walk(dir, '');
  return out.sort();
}

// ------------------------------------------------------------ Orca bots and the orca seam

export const botsDir = (home) => path.join(home, '.orca', 'bots');
export const botPath = (home, name) => path.join(home, '.orca', 'bots', name);

// <home>/.orca/bots/<name>/bot.json with the bot's Orca id. bot.json:
// an object to write as JSON, a string to write as it is, or null for none.
export function makeBotFolder(home, name, id, { botJson } = {}) {
  const dir = botPath(home, name);
  fs.mkdirSync(dir, { recursive: true });
  const content = botJson === undefined ? { id, name } : botJson;
  if (content !== null) {
    fs.writeFileSync(path.join(dir, 'bot.json'), typeof content === 'string' ? content : JSON.stringify(content, null, 2) + '\n');
  }
  return { name, id, path: dir };
}

// An agent row of `orca worktree ps --json`.
export const ownChat = (id) => ({ orcaSessionId: id, parentPaneKey: null, agent: 'claude', status: 'idle' });
export const workerChat = (id) => ({ orcaSessionId: id, parentPaneKey: `structured-agent-session-${id.slice(-4)}`, agent: 'claude', status: 'busy' });

// The parsed JSON of `orca worktree ps --json` (seen 2026-12-19).
export function psOf(worktrees) {
  return {
    ok: true,
    result: {
      worktrees: worktrees.map((w) => ({ repo: null, branch: null, botHome: false, bot: null, agents: [], ...w })),
    },
  };
}

// A bot-home worktree entry.
export const botHome = (pathText, bot, agents = []) => ({ path: pathText, botHome: true, bot, agents });

// The parsed JSON of `orca bot chats --bot <id> --json`.
export function chatsOf(bot, chats) {
  return {
    ok: true,
    result: {
      bot,
      chats: chats.map((c) => ({ self: false, closed: false, title: c.home ? 'Home' : 'chat', ...c })),
    },
  };
}

// A stand-in for the orca seam: async orca(args) -> parsed JSON. `ps` is the
// worktree ps answer (an object, an Error to reject with, or a function);
// `chats` maps a bot id (or name) to its bot chats answer (same kinds). A
// trailing '--json' in args is ignored: the seam adds it.
export function fakeOrca({ ps = psOf([]), chats = {} } = {}) {
  const calls = [];
  const answer = async (value, args) => {
    const v = typeof value === 'function' ? await value(args) : value;
    if (v instanceof Error) throw v;
    return structuredClone(v);
  };
  const orca = async (args) => {
    calls.push([...args]);
    const a = args.filter((x) => x !== '--json');
    if (a[0] === 'worktree' && a[1] === 'ps') return answer(ps, a);
    if (a[0] === 'bot' && a[1] === 'chats') {
      const at = a.indexOf('--bot');
      const key = at >= 0 ? a[at + 1] : undefined;
      if (key !== undefined && Object.hasOwn(chats, key)) return answer(chats[key], a);
      return { ok: false, error: { code: 'not_found', message: `no bot ${key}` } };
    }
    return { ok: false, error: { code: 'unknown_command', message: a.join(' ') } };
  };
  return { orca, calls };
}

// ------------------------------------------------------------ the Orca identity's home

export const orcaDir = (home) => path.join(home, '.heyfleet', 'orca');
export const orcaStoreFile = (home) => path.join(orcaDir(home), 'store.db');

// identity.json (identity A) and config.json for harness orca, as setup
// leaves them (the shape of homeA in test/core/tool-server.test.js).
export function writeOrcaIdentity(home, { config = {} } = {}) {
  const dir = orcaDir(home);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const fields = { v: 1, id: hex(A.id), xwingSeed: hex(A.xwingSeed), ed25519Seed: hex(A.ed25519Seed), mldsaSeed: hex(A.mldsaSeed) };
  fs.writeFileSync(path.join(dir, 'identity.json'), JSON.stringify(fields) + '\n', { mode: 0o600 });
  fs.writeFileSync(
    path.join(dir, 'config.json'),
    JSON.stringify({ v: 1, harness: 'orca', person: 'owner', machine: 'mac-a', project: PROJECT, account: ACCOUNT_A, robot: null, ...config }, null, 2) + '\n',
  );
  return { dir, address: 'owner/mac-a/orca' };
}

// Opens (and so creates) the Orca store under home, with B and C friends of
// A since base - DAY, under a seed lease held from the start. seed() stores
// notices through receiveBatch at `now`. With identity: true, identity.json
// and config.json are written too.
export function orcaStore(s, home, { base = T0, identity = false } = {}) {
  if (identity) writeOrcaIdentity(home);
  const file = orcaStoreFile(home);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const store = openStore(file);
  s.onCleanup(() => store.close());
  const lease = new Lease(store, { holder: 'seed', renewMs: 60_000 });
  s.onCleanup(() => lease.release());
  assert.equal(lease.tryAcquire(), true, 'set-up: the seed lease is taken');
  storeCardOf(store, B, { now: base - DAY });
  befriend(store, B, { now: base - DAY, card: false, helloId: mid(0xf0) });
  storeCardOf(store, C, { now: base - DAY });
  befriend(store, C, { now: base - DAY, card: false, helloId: mid(0xf1) });

  // A notice from `from` to bot `toBot` (chat name `toChat`, '' = none): id
  // mid(n), created base + n ms, expires base + HOUR unless given.
  const make = ({ n, from = B, toBot = 'kq', toChat = '', wake = false, body = `notice ${n} body`, created = base + n, expires = base + HOUR }) => ({
    id: hex(mid(n)),
    body,
    m: notice({ n, from, toBot, toChat, wake, body, created, expires }),
  });

  return {
    store,
    file,
    base,
    lease,
    async seed(list, { now = base + 2 * 60_000 } = {}) {
      const made = list.map(make);
      const out = await receive.receiveBatch({
        lease,
        pubsub: fakePubSub(),
        subscription: SUBSCRIPTION,
        identity: A,
        batch: made.map((x) => x.m.pulled),
        now,
        certs,
      });
      assert.deepEqual(out.results.map((r) => r.result), made.map(() => 'stored'), 'set-up: seeded through receiveBatch');
      return made;
    },
  };
}

// The row that every existing Orca bot has: orca-home:<bot> holds <bot>/home.
// Written with core setChat, so a test that is not about syncHomes does not
// depend on it.
export function holdHome(store, bot) {
  const r = setChat(store, { chat: `orca-home:${bot}`, bot, name: 'home' });
  assert.equal(r.status, 'set', `set-up: orca-home:${bot} holds ${bot}/home`);
}

export const announcedRows = (store) =>
  store.db.prepare('SELECT message_id, chat_id FROM announced ORDER BY message_id, chat_id').all().map((r) => ({ ...r }));
export const messageState = (store, id) => store.db.prepare('SELECT state FROM messages WHERE message_id = ?').get(id)?.state;
export const leaseHolder = (store) => store.db.prepare('SELECT holder FROM lease WHERE one = 1').get().holder;
export const noticeRows = (store) =>
  store.db
    .prepare(`SELECT status, payload FROM outbox WHERE kind = 'notice' ORDER BY seq`)
    .all()
    .map((r) => ({ status: r.status, payload: JSON.parse(r.payload) }));

// ------------------------------------------------------------ a fake orca executable

// The fake orca. The script is the same for every test and holds no test
// value: it finds the folder rec beside itself through $0, as the product
// decides its arguments and its environment (2027-01-02).
const FAKE_ORCA_SH = [
  '#!/bin/sh',
  'rec="${0%/*}/rec"',
  'IFS= read -r code < "$rec/code"',
  ': > "$rec/argv.part"',
  'prev=""',
  'for a in "$@"; do',
  '  printf \'%s\\n\' "$a" >> "$rec/argv.part"',
  '  if [ "$prev" = "--body-file" ]; then cat "$a" > "$rec/body" 2>/dev/null; fi',
  '  prev="$a"',
  'done',
  'mv "$rec/argv.part" "$rec/argv"',
  'cat "$rec/stdout"',
  'cat "$rec/stderr" >&2',
  'exit "$code"',
  '',
].join('\n');

// A shell script standing in for the orca CLI. It writes each argument on its
// own line to <rec>/argv, copies the file after --body-file to <rec>/body, then
// prints <rec>/stdout to standard output and <rec>/stderr to standard error
// and exits `code`.
export function fakeOrcaBin(dir, { stdout = '', stderr = '', code = 0 } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const rec = path.join(dir, 'rec');
  fs.mkdirSync(rec, { recursive: true });
  fs.writeFileSync(path.join(rec, 'stdout'), stdout);
  fs.writeFileSync(path.join(rec, 'stderr'), stderr);
  fs.writeFileSync(path.join(rec, 'code'), `${code}\n`);
  const bin = path.join(dir, 'orca');
  fs.writeFileSync(bin, FAKE_ORCA_SH);
  fs.chmodSync(bin, 0o755);
  return {
    bin,
    ran: () => fs.existsSync(path.join(rec, 'argv')),
    argv: () => fs.readFileSync(path.join(rec, 'argv'), 'utf8').split('\n').slice(0, -1),
    body: () => (fs.existsSync(path.join(rec, 'body')) ? fs.readFileSync(path.join(rec, 'body'), 'utf8') : null),
  };
}

// ------------------------------------------------------------ terminals

// The one command line that reaches openTerminal: the send line that
// deliverMail (plugins/orca/lib/deliver.js) builds, whole. Each path is
// absolute, in single quotes, free of single quotes, line breaks and NULs
// (deliver.js's SAFE_PATH), and accepted by isSafePath only when it uses safe
// path characters (Unicode letters/digits, `_ ./@+,:~()-`) or starts with the
// checkout's own valid repoRoot prefix followed by a safe path suffix. The bot
// and chat ids are lowercase UUIDs; the standard output, standard error and
// exit code files are mail.out, mail.err and mail.exit (through mail.exit.tmp)
// in the folder of the body file mail.body (2027-01-02).
const DELIVER_SAFE_PATH = /^\/[^'\n\r\0]*$/;
const SAFE_PATH = /^\/[\p{L}\p{N}_ ./@+,:~()-]*$/u;
const SAFE_PATH_SUFFIX = /^[\p{L}\p{N}_ ./@+,:~()-]*$/u;
const REPO_ROOT_PREFIX = repoRoot.length > 1 ? repoRoot.replace(/\/+$/, '') : '';
const REPO_ROOT_SAFE = REPO_ROOT_PREFIX.length > 1 && DELIVER_SAFE_PATH.test(REPO_ROOT_PREFIX);

const SEND_LINE = /^'(\/[^'\n\r\0]*)' orchestration send --to bot:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?: --chat ([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}))? --from 'Heyfleet' --type handoff --subject 'Heyfleet notice' --body-file '(\/[^'\n\r\0]*)\/mail\.body' --json > '\4\/mail\.out' 2> '\4\/mail\.err'; echo \$\? > '\4\/mail\.exit\.tmp'; mv '\4\/mail\.exit\.tmp' '\4\/mail\.exit'$/;

function isSafePath(value) {
  if (typeof value !== 'string' || !DELIVER_SAFE_PATH.test(value)) return false;
  if (SAFE_PATH.test(value)) return true;
  if (REPO_ROOT_SAFE && (value === REPO_ROOT_PREFIX || value.startsWith(`${REPO_ROOT_PREFIX}/`))) {
    return SAFE_PATH_SUFFIX.test(value.slice(REPO_ROOT_PREFIX.length));
  }
  return false;
}

// That line, run with the values of the line as positional parameters: $1 the
// orca executable, $2 the bot id, $3 the chat id or nothing, $4 the folder of
// the mail files. The same argv and redirections as the line itself; no value
// is ever read as shell code.
const SEND_SCRIPT = [
  'orca=$1 bot=$2 chat=$3 run=$4',
  'shift 4',
  'if [ -n "$chat" ]; then set -- --chat "$chat"; fi',
  '"$orca" orchestration send --to "bot:$bot" "$@" --from \'Heyfleet\' --type handoff --subject \'Heyfleet notice\' --body-file "$run/mail.body" --json > "$run/mail.out" 2> "$run/mail.err"; echo $? > "$run/mail.exit.tmp"; mv "$run/mail.exit.tmp" "$run/mail.exit"',
].join('\n');

// The values of a send line, or null for any other command line. The line is
// tested whole first and both paths are checked by isSafePath before values
// are returned, so a checker that follows outside data into a command (CodeQL)
// sees that the values come from a validated line (2027-01-02).
function sendLineValues(command) {
  if (typeof command !== 'string') return null;
  if (SEND_LINE.test(command)) {
    const [, orca, bot, chat = '', run] = SEND_LINE.exec(command);
    if (!isSafePath(orca) || !isSafePath(run)) return null;
    return { orca, bot, chat, run };
  }
  return null;
}

// The /bin/sh arguments that run SEND_SCRIPT with the values of a send line.
const scriptArgs = ({ orca, bot, chat, run }) => ['-c', SEND_SCRIPT, 'sh', orca, bot, chat, run];

// The /bin/sh arguments that run the send line `command`, for a test that
// starts that shell with spawn options of its own. Any other command line
// fails an assertion, so a test that is handed one neither runs it nor quietly
// runs nothing (2027-01-02).
export function sendLineArgs(command) {
  const line = sendLineValues(command);
  assert.ok(line, `sendLineArgs refuses a command line that is not the send line of deliverMail: ${JSON.stringify(command)}`);
  return scriptArgs(line);
}

// openTerminal runs the send line of deliverMail (SEND_LINE) in the given
// folder, in a process group of its own; closeTerminal kills that group and
// waits for the shell to end. Every terminal opened is recorded; every
// terminal still running when the test ends is killed. Any other command line
// is refused: openTerminal rejects, records nothing and runs nothing.
// exited(terminalId) resolves with the exit code of that terminal's shell
// once it has ended (null for an id that was never opened).
// `fail`: openTerminal rejects. `noId`: the command runs, but openTerminal
// resolves { terminalId: null } (noId true) or {} (noId 'missing'): no id
// came back.
export function terminals(t, { fail = false, noId = false } = {}) {
  const opened = []; // { terminalId, path, title, command }
  const closed = []; // terminalId
  const procs = new Map();
  let n = 0;
  const killGroup = async (proc) => {
    if (proc.exitCode === null && proc.signalCode === null) {
      try {
        process.kill(-proc.pid, 'SIGKILL');
      } catch {
        // already gone
      }
      await proc.exited;
    }
  };
  const cleanup = async () => {
    for (const proc of procs.values()) await killGroup(proc);
  };
  if (typeof t.onCleanup === 'function') t.onCleanup(cleanup);
  else t.after(cleanup);
  return {
    opened,
    closed,
    async openTerminal({ path: cwd, title, command } = {}) {
      if (fail) throw new Error('terminal.create failed');
      const line = sendLineValues(command);
      if (!line) throw new Error(`openTerminal refuses a command line that is not the send line of deliverMail: ${JSON.stringify(command)}`);
      n += 1;
      const terminalId = `term-${n}`;
      opened.push({ terminalId, path: cwd, title, command });
      const proc = spawn('/bin/sh', scriptArgs(line), {
        cwd,
        env: { PATH: '/usr/bin:/bin', HOME: cwd },
        detached: true,
        stdio: 'ignore',
      });
      proc.exited = new Promise((resolve) => proc.once('exit', resolve));
      proc.once('error', () => {});
      procs.set(terminalId, proc);
      if (noId === 'missing') return {};
      if (noId) return { terminalId: null };
      return { terminalId };
    },
    async closeTerminal(terminalId) {
      closed.push(terminalId);
      const proc = procs.get(terminalId);
      if (proc) await killGroup(proc);
    },
    exited(terminalId) {
      return procs.get(terminalId)?.exited ?? Promise.resolve(null);
    },
  };
}

export { A, B, C, T0, DAY, HOUR, hex, mid, notice };
