// Shared helpers for the Copilot plugin tests (issue 87, task 36.3). Not a
// test file (no .test.js suffix).
//
// - Loaders for the modules under test (plugins/copilot/scripts/gate.js and
//   the three hook scripts), imported per test, so a missing module or export
//   fails each test by name.
// - Fake process tables for gate.js's injected { pid, exeOf, parentOf }: no
//   real `ps`, no /Applications needed, so the tests run on Linux CI.
// - copilotStore: the Copilot identity's store at
//   <home>/.agent-msg/copilot/store.db, with B and C friends of A and notices
//   seeded through receiveBatch (the real path), as test/plugins/codex/
//   helpers.js codexStore does.
// - workspace: a Copilot chat record at
//   <home>/.copilot/session-state/<sessionId>/workspace.yaml (design.md,
//   "Spike: GitHub Copilot app": client_name github/autopilot in the app,
//   github/cli in the command line).

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { openStore } from '../../../core/store.js';
import { Lease } from '../../../core/lease.js';
import * as receive from '../../../core/receive.js';
import { repoRoot } from '../../core/helpers/procs.js';
import {
  A, B, C, T0, DAY, HOUR,
  SUBSCRIPTION, certs, hex, mid, notice, befriend, storeCardOf, fakePubSub,
} from '../../core/helpers/messages.js';

export const pluginDir = path.join(repoRoot, 'plugins', 'copilot');
export const scriptsDir = path.join(pluginDir, 'scripts');

const load = (file) => import(pathToFileURL(file).href);
export const loadGate = () => load(path.join(scriptsDir, 'gate.js'));
export const loadPermissionRequest = () => load(path.join(scriptsDir, 'permission-request.js'));
export const loadPreToolUse = () => load(path.join(scriptsDir, 'pre-tool-use.js'));
export const loadSessionStart = () => load(path.join(scriptsDir, 'session-start.js'));
export const coreChats = () => import(pathToFileURL(path.join(repoRoot, 'core', 'chats.js')).href);

// ------------------------------------------------------------ paths seen in task 32

// The app's own executable, the parent of copilot-runtime (design.md).
export const APP = '/Applications/GitHub Copilot.app/Contents/MacOS/github';
// The runtime that hosts the app's chats (design.md, "What tells the app apart").
export const RUNTIME = '/Users/someone/Library/Caches/copilot-sdk/cli/1.0.126-4/copilot-runtime';
// The copilot command line.
export const CLI = '/Users/someone/.local/bin/copilot';
export const SHELL = '/bin/zsh';
export const LAUNCHD = '/sbin/launchd';

// Chat ids are UUIDs in Copilot (session-state/<id>).
export const CHAT_1 = '1a2b3c4d-1f2a-4c3d-9e8f-0a1b2c3d4e5f';
export const CHAT_2 = '2b3c4d5e-6a7b-4c8d-9e0f-1a2b3c4d5e6f';
export const CHAT_3 = '3c4d5e6f-2b3c-4d5e-8f90-a1b2c3d4e5f6';

export const HEX32 = /^[0-9a-f]{32}$/;

// The exact hook answers (interface.md, "The three hooks").
export const EMPTY = '{}';
export const ALLOW = '{"behavior":"allow"}';
export const unreadLine = (n, name) => `agent-msg: ${n} unread for ${name}`;

// ------------------------------------------------------------ fake process tables

// A process table: rows maps a pid to [executable path, parent pid]. Lookups
// read the table with a plain object, so a pid given as the string '400'
// finds row 400 (a walk that does not check for integers would go on).
// Every lookup is recorded in `calls` as [name, pid].
export function procTable(rows, start) {
  const table = {};
  for (const [pid, row] of Object.entries(rows)) table[pid] = row;
  const calls = [];
  return {
    pid: start,
    calls,
    exeOf(pid) {
      calls.push(['exeOf', pid]);
      const row = table[pid];
      return row ? row[0] : null;
    },
    parentOf(pid) {
      calls.push(['parentOf', pid]);
      const row = table[pid];
      return row ? row[1] : null;
    },
  };
}

// The ancestry of a hook in a desktop app chat: shell (600) -> copilot-runtime
// (500) -> the app (400) -> launchd (1). `parentExe` replaces the app's path.
export function appAncestry({ parentExe = APP } = {}) {
  return procTable({
    600: [SHELL, 500],
    500: [RUNTIME, 400],
    400: [parentExe, 1],
    1: [LAUNCHD, 0],
  }, 600);
}

// The ancestry of a hook in the copilot command line: shell (600) -> copilot
// (500) -> a terminal shell (400) -> launchd (1).
export function cliAncestry() {
  return procTable({
    600: [SHELL, 500],
    500: [CLI, 400],
    400: ['/bin/zsh', 1],
    1: [LAUNCHD, 0],
  }, 600);
}

// The lookups only, for passing to a hook or gate function.
export const lookups = (t) => ({ pid: t.pid, exeOf: t.exeOf, parentOf: t.parentOf });

// Lookups that record a call and then throw: for "must not be called".
export function untouchable() {
  const calls = [];
  return {
    calls,
    pid: 600,
    exeOf(pid) { calls.push(['exeOf', pid]); throw new Error('exeOf must not be called'); },
    parentOf(pid) { calls.push(['parentOf', pid]); throw new Error('parentOf must not be called'); },
  };
}

// An environment with no ORCA_ variable, whatever the test runner's has.
export function envWithoutOrca(extra = {}) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith('ORCA_')) env[k] = v;
  return { ...env, ...extra };
}

// ------------------------------------------------------------ chat records

export const sessionStateDir = (home, sessionId) => path.join(home, '.copilot', 'session-state', sessionId);

// Writes <home>/.copilot/session-state/<sessionId>/workspace.yaml. `client`
// is the client_name value as written (null: no client_name line); `raw`
// replaces the whole file.
export function workspace(home, sessionId, client, { raw } = {}) {
  const dir = sessionStateDir(home, sessionId);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'workspace.yaml');
  const lines = [
    `id: ${sessionId}`,
    'cwd: /Users/someone/project',
    ...(client === null ? [] : [`client_name: ${client}`]),
    'summary: Agent-msg test',
    'created_at: 2026-12-20T21:50:00.000Z',
  ];
  fs.writeFileSync(file, raw ?? lines.join('\n') + '\n');
  return file;
}

// The ways a record can (or cannot) name its client (review of PR 92). Each
// form is [label, (v) => the whole workspace.yaml], v being the client name.
// The meaning of each was checked by hand with the `yaml` package.
const ID = `id: ${CHAT_1}\n`;
const REST = 'summary: Agent-msg test\n';
const line = (text) => `${ID}${text}\n${REST}`;
const crlf = (text) => text.replaceAll('\n', '\r\n');

// Read as v.
export const READABLE_FORMS = [
  ['plain', (v) => line(`client_name: ${v}`)],
  ['a space before the colon', (v) => line(`client_name : ${v}`)],
  ['several spaces before the colon', (v) => line(`client_name   : ${v}`)],
  ['a tab before the colon', (v) => line(`client_name\t: ${v}`)],
  ['several spaces after the colon', (v) => line(`client_name:   ${v}`)],
  ['a tab after the colon', (v) => line(`client_name:\t${v}`)],
  ['a double-quoted key', (v) => line(`"client_name": ${v}`)],
  ['a single-quoted key', (v) => line(`'client_name': ${v}`)],
  ['a quoted key and a space before the colon', (v) => line(`"client_name" : ${v}`)],
  ['a quoted key and a quoted value', (v) => line(`"client_name": "${v}"`)],
  ['a double-quoted value', (v) => line(`client_name: "${v}"`)],
  ['a single-quoted value', (v) => line(`client_name: '${v}'`)],
  ['spaces after the value', (v) => line(`client_name: ${v}  `)],
  ['a trailing comment', (v) => line(`client_name: ${v} # desktop`)],
  ['a trailing comment after a tab', (v) => line(`client_name: ${v}\t# desktop`)],
  ['a trailing comment with quotes and a colon in it', (v) => line(`client_name: ${v} # was: "github/x"`)],
  ['a double-quoted value and a comment', (v) => line(`client_name: "${v}" # desktop`)],
  ['a single-quoted value and a comment', (v) => line(`client_name: '${v}' # desktop`)],
  ['CRLF line endings', (v) => crlf(line(`client_name: ${v}`))],
  ['CRLF, quotes and a comment', (v) => crlf(line(`client_name: "${v}" # desktop`))],
  ['a byte order mark, the key on the first line', (v) => `\uFEFFclient_name: ${v}\n${ID}`],
  ['a byte order mark, the key further down', (v) => `\uFEFF${line(`client_name: ${v}`)}`],
  ['the last line, with no line ending', (v) => `${ID}client_name: ${v}`],
  ['another client nested elsewhere', (v) => `${ID}nested:\n  client_name: github/other\nclient_name: ${v}\n`],
];

// Named, but not in a form that is read: ''.
export const UNREAD_FORMS = [
  ['the value on the next line', (v) => line(`client_name:\n  ${v}`)],
  ['the value on the next line, CRLF', (v) => crlf(line(`client_name:\n  ${v}`))],
  ['a comment, then the value on the next line', (v) => line(`client_name: # note\n  ${v}`)],
  ['a blank line, then the value', (v) => line(`client_name:\n\n  ${v}`)],
  ['a quoted key with the value on the next line', (v) => line(`"client_name" :\n  ${v}`)],
  ['a plain value that goes on', (v) => line(`client_name: ${v}\n  more`)],
  ['a literal block', (v) => line(`client_name: |\n  ${v}`)],
  ['a stripped literal block', (v) => line(`client_name: |-\n  ${v}`)],
  ['a folded block', (v) => line(`client_name: >\n  ${v}`)],
  ['a stripped folded block', (v) => line(`client_name: >-\n  ${v}`)],
  ['a {...} record on one line', (v) => `{id: ${CHAT_1}, client_name: ${v}}\n`],
  ['a {...} record in JSON', (v) => `${JSON.stringify({ id: CHAT_1, client_name: v })}\n`],
  ['a {...} record on several lines', (v) => `${JSON.stringify({ id: CHAT_1, client_name: v }, null, 2)}\n`],
  ['a {...} record on several lines, not indented', (v) => `{\n"id": "${CHAT_1}",\n"client_name": "${v}"\n}\n`],
  ['an explicit key', (v) => line(`? client_name\n: ${v}`)],
  ['no blank after the colon', (v) => line(`client_name:${v}`)],
  ['a quoted key and no blank after the colon', (v) => line(`"client_name":${v}`)],
  ['an escape in a double-quoted value', (v) => line(`client_name: "${v.replace('/', '\\/')}"`)],
  ['a doubled quote in a single-quoted value', (v) => line(`client_name: '${v}'''`)],
  ['an unclosed double quote', (v) => line(`client_name: "${v}`)],
  ['an unclosed single quote', (v) => line(`client_name: '${v}`)],
  ['text after the closing quote', (v) => line(`client_name: "${v}" x`)],
  ['a # right after the closing quote', (v) => line(`client_name: "${v}"#x`)],
  ['the key twice', (v) => line(`client_name: ${v}\nclient_name: ${v}`)],
  ['the key twice, github/autopilot first', (v) => line(`client_name: github/autopilot\ncwd: /x\nclient_name: ${v}`)],
  ['the key twice, github/autopilot last', (v) => line(`client_name: ${v}\ncwd: /x\nclient_name: github/autopilot`)],
  ['the key twice, once quoted', (v) => line(`client_name: github/autopilot\n"client_name": ${v}`)],
  ['the whole record indented', (v) => `  id: ${CHAT_1}\n  client_name: ${v}\n`],
  ['the whole record indented, under a comment', (v) => `# record\n\n  id: ${CHAT_1}\n  client_name: ${v}\n`],
  ['an escape in the double-quoted key', (v) => line(`"client\\u005fname": ${v}`)],
  ['an escape in another double-quoted key', (v) => line(`client_name: ${v}\n"cw\\u0064": /x`)],
  ['a tag before the key', (v) => line(`!!str client_name: ${v}`)],
  ['an anchor before the key', (v) => line(`&k client_name: ${v}`)],
  ['a {...} record after a document marker', (v) => `--- {client_name: ${v}}\n`],
];

// No answer from the record: null, so ancestry governs.
export const ABSENT_FORMS = [
  ['no such key', () => `${ID}${REST}`],
  ['an empty value', () => line('client_name:')],
  ['an empty value, then spaces', () => line('client_name:   ')],
  ['an empty value, CRLF', () => crlf(line('client_name:'))],
  ['an empty value on the last line', () => `${ID}client_name:`],
  ['an empty double-quoted value', () => line('client_name: ""')],
  ['an empty single-quoted value', () => line("client_name: ''")],
  ['only a comment for a value', () => line('client_name: # note')],
  ['only a comment that names a client', (v) => line(`client_name: # ${v}`)],
  ['nested under another key', (v) => line(`nested:\n  client_name: ${v}`)],
  ['nested in a list', (v) => line(`items:\n- client_name: ${v}`)],
  ["in another key's block text", (v) => line(`notes: |\n  client_name: ${v}`)],
  ['my_client_name', (v) => line(`my_client_name: ${v}`)],
  ['client_name_old', (v) => line(`client_name_old: ${v}`)],
  ['a comment line', (v) => line(`# client_name: ${v}`)],
  ['an indented comment line', (v) => `  # client_name: ${v}\n${ID}`],
  ['the words in another value', () => line('name: fix client_name bug')],
  ['the words in another quoted value', (v) => line(`name: "client_name: ${v}"`)],
  ['a {...} record without the key', () => `{id: ${CHAT_1}, cwd: /x}\n`],
];

// ------------------------------------------------------------ hook inputs

// The stdin objects Copilot gives (task 32: sessionId, toolName, toolArgs).
// A key given as undefined is left out of the input (so a test can ask for
// "no sessionId" or "no toolArgs"); a key not given takes its default.
function build(base, defaults, opts) {
  const input = { timestamp: 1_800_000_300_000, cwd: '/Users/someone/project', ...base };
  for (const [k, v] of Object.entries({ ...defaults, ...opts })) {
    if (v === undefined) delete input[k];
    else input[k] = v;
  }
  return input;
}

export const sessionStartInput = (opts = {}) => build({ source: 'new' }, { sessionId: CHAT_1 }, opts);

export const preToolUseInput = (opts = {}) =>
  build({}, { sessionId: CHAT_1, toolName: 'agent-msg-whoami', toolArgs: { name: 'kb' } }, opts);

export const permissionInput = (opts = {}) => build({}, { sessionId: CHAT_1, toolName: 'agent-msg/whoami' }, opts);

// ------------------------------------------------------------ the folders

export const copilotDir = (home) => path.join(home, '.agent-msg', 'copilot');
export const copilotStoreFile = (home) => path.join(copilotDir(home), 'store.db');

// Merges patch into <home>/.agent-msg/copilot/config.json (undefined deletes a key).
export function writeConfig(home, patch) {
  const dir = copilotDir(home);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'config.json');
  const prev = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { v: 1, harness: 'copilot' };
  const next = { ...prev, ...patch };
  for (const [k, v] of Object.entries(patch)) if (v === undefined) delete next[k];
  fs.writeFileSync(file, JSON.stringify(next, null, 2) + '\n');
}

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

// Each path under dir with its kind, size, modification time and content
// hash: two equal snapshots mean nothing was created, removed or written.
export function snapshot(dir) {
  const out = {};
  for (const rel of listTree(dir)) {
    const abs = path.join(dir, rel);
    const st = fs.statSync(abs);
    out[rel] = st.isDirectory()
      ? { dir: true, mtimeMs: st.mtimeMs }
      : { size: st.size, mtimeMs: st.mtimeMs, sha256: crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex') };
  }
  return out;
}

// ------------------------------------------------------------ the store

// Opens (and so creates) the Copilot store under home, with B and C friends of
// A since base - DAY, under a seed lease held from the start. seed() stores
// notices through receiveBatch at `now`.
export function copilotStore(s, home, { base = T0 } = {}) {
  const file = copilotStoreFile(home);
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

  // A notice from `from` to name `toBot` (chat name `toChat`, '' = none):
  // id mid(n), created base + n ms, expires base + HOUR unless given.
  const make = ({ n, from = B, toBot = 'kb', toChat = '', wake = false, body = `notice ${n} body`, created = base + n, expires = base + HOUR }) => ({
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

// Gives `chat` the identity (name, chat name) with core setChat, as a whoami
// from that chat does.
export async function setIdentity(store, chat, bot, name = 'home') {
  const { setChat } = await coreChats();
  const r = setChat(store, { chat, bot, name });
  assert.equal(r.status, 'set', `set-up: ${chat} takes ${bot}/${name}`);
  return r;
}

export const ticketCount = (store) => store.db.prepare('SELECT count(*) AS n FROM tickets').get().n;
export const announcedCount = (store) => store.db.prepare('SELECT count(*) AS n FROM announced').get().n;
