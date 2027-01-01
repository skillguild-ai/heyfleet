// Setup and doctor (spec harness-plugins "Setup and doctor",
// identity-and-friends "One identity per person, machine and harness",
// message-delivery "Each identity has a lasting inbox in Google"; docs/design.md
// "Google Cloud layout", "Each plugin" and "On each machine").
//
// setup() makes one identity for one harness on this machine:
// - Phase 1 checks everything and writes nothing: Node 26, gcloud and its
//   login (and the robot, when one is set), Pub/Sub, and any subscription a
//   stopped run left behind (the full check of core/subscriptions.js). Every
//   problem found is returned. Then, when the store holds a current card of another
//   identity with this address, setup says it here, and refuses to newly take
//   an address that another computer uses.
// - Phase 2 writes, each step skipped when already done, so a run that
//   stopped at any step is finished by running setup again: identity.json,
//   config.json, store.db, the inbox inbox-<id> (filter attributes.to =
//   "<id>"), the directory reader dir-<id> (joinDirectory, which seeks back
//   once), the card (under the lease; it waits, with a bound, for a lease
//   another process holds, and never reports success without a card), and for
//   Antigravity, Orca and Copilot the absolute paths of Node 26 and of
//   gcloud's folder, which Antigravity's sidecar (start.sh), Orca's plugin
//   worker and Copilot's launcher (scripts/run-node.sh) read to start the
//   mailroom on Node 26.
// - What was last published (project, address, account, friend code) is
//   recorded in the store, apart from config.json: a changed project, address
//   or account publishes again.
//
// doctor() reports what is there and what is wrong, and changes nothing:
// no file or folder made, no mode fixed, store.db opened read-only (SQLite can
// leave its own side files, store.db-wal and store.db-shm), and only
// getSubscription asked of Google.
//
// gcloud runs only to read the active account and project and, through the
// token helper, to get access tokens, always through runCommand of
// core/gcloud-tokens.js. Tokens never leave the helper and Pub/Sub's headers:
// no result, problem or error here carries a token or gcloud's output.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn as spawnChild } from 'node:child_process';
import readline from 'node:readline';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import { heyfleetDir, loadOrCreateIdentity, readIdentity, IDENTITY_FILE } from './identity.js';
import { createTokenHelper, runCommand } from './gcloud-tokens.js';
import {
  appNameFor,
  createPubSub,
  inboxFilter,
  MESSAGES_TOPIC,
  DIRECTORY_TOPIC,
  topicsFromConfig,
  normAddressPart,
  restartAdvice,
} from './pubsub.js';
import { openStore } from './store.js';
import { Lease, DEFAULT_TAKEOVER_MS } from './lease.js';
import {
  cardKeys,
  directorySubscription,
  getCard,
  joinDirectory,
  publishCard,
  publishedCard,
  sameAddressCard,
  CARD_IN_USE_MS,
  CARD_REFRESH_MS,
  SUBSCRIPTION,
} from './directory.js';
import { subscriptionProblems } from './subscriptions.js';
import { friendCode } from './friend-code.js';
import { idText } from './friends.js';
import { isAccountLabel } from './wire.js';
import { resolveOwnVersion } from './version.js';
import { DEFAULT_FALLBACK, fallbackFromConfig, readFallback, isName } from './chats.js';

export const HARNESSES = Object.freeze(['claude-code', 'codex', 'orca', 'antigravity', 'copilot']);
const NEEDS_NODE_AND_GCLOUD = new Set(['antigravity', 'orca', 'copilot']);
export { MESSAGES_TOPIC };
export const CONFIG_FILE = 'config.json';

export const STORE_FILE = 'store.db';
const NODE_PATH_FILE = 'node-path';
const GCLOUD_DIR_FILE = 'gcloud-dir';
const PROBE = 'heyfleet-setup-check';
const NEED_NODE = 26;
const FALLBACK_QUESTION = 'Which name receives notices that match no one? [main] ';
const ID_TEXT = /^[a-z2-7]{26}$/;
const LOGIN = 'run: gcloud auth login';
export const BUNDLED_CODEX_PATHS = Object.freeze([
  '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex',
  '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex',
]);
const CODEX_HOOK_PREFIX = 'heyfleet@heyfleet:';
const CODEX_HOOKS_TIMEOUT_MS = 5000;
const CODEX_HOOKS_BAD = 'not on: open Settings > Hooks in the Codex app, and switch on and trust all three Heyfleet hooks';
const CODEX_HOOKS_UNKNOWN = Object.freeze({ ok: true, status: 'unknown', text: 'not known' });

function evalCodexHooks(data) {
  if (!Array.isArray(data)) return { ...CODEX_HOOKS_UNKNOWN };
  const hooks = [];
  for (const entry of data) {
    if (!Array.isArray(entry?.hooks)) return { ...CODEX_HOOKS_UNKNOWN };
    for (const h of entry.hooks) {
      if (typeof h?.key === 'string' && h.key.startsWith(CODEX_HOOK_PREFIX)) hooks.push(h);
    }
  }
  if (hooks.length === 0) return { ...CODEX_HOOKS_UNKNOWN };
  const ok =
    hooks.some((h) => h.key.includes(':pre_tool_use:')) &&
    hooks.some((h) => h.key.includes(':user_prompt_submit:')) &&
    hooks.some((h) => h.key.includes(':post_tool_use:')) &&
    hooks.every((h) => h.enabled === true && h.trustStatus === 'trusted');
  return ok
    ? { ok: true, status: 'trusted', text: 'trusted (3 hooks)' }
    : { ok: false, status: 'untrusted', text: CODEX_HOOKS_BAD };
}

// Asks the bundled Codex CLI (`codex app-server`) over stdio whether all three
// heyfleet hooks are enabled and trusted. Read-only, no shell, SIGKILL timeout.
export async function checkCodexHooks({ codexPaths = BUNDLED_CODEX_PATHS, spawn = spawnChild, cwd = os.homedir(), env = process.env, timeoutMs = CODEX_HOOKS_TIMEOUT_MS } = {}) {
  const program = Array.isArray(codexPaths) ? codexPaths.find((p) => typeof p === 'string' && executable(p, process.platform)) : null;
  if (!program) return { ...CODEX_HOOKS_UNKNOWN };
  let child;
  try {
    child = spawn(program, ['app-server'], { cwd, env, stdio: ['pipe', 'pipe', 'ignore'], shell: false, timeout: timeoutMs, killSignal: 'SIGKILL' });
  } catch {
    return { ...CODEX_HOOKS_UNKNOWN };
  }
  if (!child?.stdin || !child?.stdout) return { ...CODEX_HOOKS_UNKNOWN };
  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  const exited = typeof child.pid === 'number' ? new Promise((r) => { child.once('exit', r); child.once('error', r); }) : null;
  child.on('error', () => rl.close());
  child.once('exit', () => setImmediate(() => rl.close()));
  child.stdin.on('error', () => {});
  child.stdout.on('error', () => {});
  const send = (m) => { try { child.stdin.write(`${JSON.stringify(m)}\n`); } catch {} };
  let initialized = false;
  try {
    queueMicrotask(() => send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'heyfleet-doctor', version: '0' } } }));
    for await (const line of rl) {
      let m;
      try { m = JSON.parse(line); } catch { continue; }
      if (!m || typeof m !== 'object') continue;
      if (m.id === 1 && !initialized) {
        if (m.error) return { ...CODEX_HOOKS_UNKNOWN };
        initialized = true;
        send({ method: 'initialized' });
        send({ id: 2, method: 'hooks/list', params: { cwds: [cwd] } });
      } else if (m.id === 2 && initialized) {
        return m.error ? { ...CODEX_HOOKS_UNKNOWN } : evalCodexHooks(m.result?.data);
      }
    }
    return { ...CODEX_HOOKS_UNKNOWN };
  } catch {
    return { ...CODEX_HOOKS_UNKNOWN };
  } finally {
    rl.close();
    child.stdin.destroy?.();
    child.stdout.destroy?.();
    try { child.kill('SIGKILL'); } catch {}
    if (exited && child.exitCode === null && child.signalCode === null) await exited;
  }
}

export function inboxSubscription(id) {
  if (typeof id === 'string') {
    if (!ID_TEXT.test(id)) throw new TypeError('inboxSubscription needs 16 bytes or 26 lowercase base32 characters');
    return `inbox-${id}`;
  }
  if (!(id instanceof Uint8Array) || id.length !== 16) {
    throw new TypeError('inboxSubscription needs 16 bytes or 26 lowercase base32 characters');
  }
  return `inbox-${idText(id)}`;
}

function needHarness(harness, fn) {
  if (!HARNESSES.includes(harness)) throw new TypeError(`${fn} needs a harness: one of ${HARNESSES.join(', ')}`);
}

const appName = (harness) => appNameFor(harness) ?? harness;

function setupDetails({
  project,
  explicitProject,
  messagesTopic,
  directoryTopic,
  explicitMessagesTopic,
  explicitDirectoryTopic,
} = {}) {
  const details = [];
  if (project && explicitProject) details.push(`project ${project}`);
  if (messagesTopic && (messagesTopic !== MESSAGES_TOPIC || explicitMessagesTopic)) {
    details.push(`messages topic ${messagesTopic}`);
  }
  if (directoryTopic && (directoryTopic !== DIRECTORY_TOPIC || explicitDirectoryTopic)) {
    details.push(`directory topic ${directoryTopic}`);
  }
  return details.length > 0 ? ` with ${details.join(', ')}` : '';
}

const setUpAppAgain = (harness, details) =>
  `ask your agent to set up ${appName(harness)} again${setupDetails(details)}`;
const finishSetupApp = (harness, details) =>
  `ask your agent to finish setup for ${appName(harness)}${setupDetails(details)}`;
const checkStatusAgain = (harness) =>
  `ask your agent to check Heyfleet's status for ${appName(harness)} again`;

// ------------------------------------------------------------ small helpers

const major = (version) => Number(/^v?(\d+)\./.exec(String(version))?.[1] ?? NaN);

// Lowercase, every run of other characters one dash, no dash at either end,
// at most 32 characters.
function clean(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
    .replace(/-+$/, '');
}

function executable(file, platform) {
  try {
    if (!fs.statSync(file).isFile()) return false;
    if (platform !== 'win32') fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

const namesOf = (name, platform) => (platform === 'win32' ? [`${name}.exe`, `${name}.cmd`, name] : [name]);

// Every executable called `name` on PATH, in PATH order, as an absolute path:
// a relative PATH entry is resolved against the current folder (links are
// not resolved).
function onPath(name, env, platform) {
  const found = [];
  for (const dir of String(env.PATH ?? env.Path ?? '').split(path.delimiter)) {
    if (!dir) continue;
    for (const n of namesOf(name, platform)) {
      const file = path.resolve(dir, n);
      if (executable(file, platform)) found.push(file);
    }
  }
  return found;
}

function findGcloud(gcloud, env, platform) {
  if (gcloud.includes('/') || gcloud.includes(path.sep)) {
    const file = path.resolve(gcloud);
    return executable(file, platform) ? file : null;
  }
  return onPath(gcloud, env, platform)[0] ?? null;
}

async function nodeVersionOf(file, env, platform) {
  try {
    const out = (await runCommand(file, ['--version'], { env, timeoutMs: 10_000, platform })).trim();
    return /^v\d+\.\d+\.\d+/.test(out) ? out : null;
  } catch {
    return null;
  }
}

// The first `node` on PATH that is Node 26 or newer.
async function findNode(env, platform) {
  for (const file of onPath('node', env, platform)) {
    const version = await nodeVersionOf(file, env, platform);
    if (version && major(version) >= NEED_NODE) return file;
  }
  return null;
}

const missingTopicProblem = (kind, name, { project, directory, harness, retryDetails }) =>
  `${kind} topic ${name} does not exist in project ${project}. ` +
  (directory
    ? 'Create it with 31-day message retention (or ask your agent to create it), '
    : 'Create it (or ask your agent to create it), ') +
  `then ${setUpAppAgain(harness, retryDetails)}.`;

const subscriptionProblem = (
  name,
  wrong,
  { project, explicitProject, harness, messagesTopic, directoryTopic, explicitMessagesTopic, explicitDirectoryTopic },
) =>
  `subscription ${name} in project ${project} is not right: ${wrong.join('; ')}. ` +
  'Deleting a subscription loses waiting inbox messages; have the user delete it ' +
  `(for example in Google Cloud Console, never by an agent), then ${setUpAppAgain(harness, {
    project,
    explicitProject,
    messagesTopic,
    directoryTopic,
    explicitMessagesTopic,
    explicitDirectoryTopic,
  })}.`;

// A subscription that answered 404 right after its create may still exist:
// Google can answer 404 for about 10 s (docs/design.md). Read it again every
// pollMs for at most waitMs.
async function readAgain(pubsub, name, { sleep, waitMs, pollMs }) {
  for (let waited = 0; ; waited += pollMs) {
    const sub = await pubsub.getSubscription(name);
    if (sub !== null) return sub;
    if (waited + pollMs > waitMs) return null;
    await sleep(pollMs);
  }
}

export function readConfig(dir, harness) {
  const file = path.join(dir, CONFIG_FILE);
  if (!fs.existsSync(file)) return { config: null };
  const again = harness ? setUpAppAgain(harness) : 'ask your agent to set up Heyfleet again';
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return { damaged: `${file} is not valid JSON: have the user fix or delete it (never by an agent), then ${again}.` };
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { damaged: `${file} does not hold a setup: have the user fix or delete it (never by an agent), then ${again}.` };
  }
  return { config: parsed };
}

const text = (value) => (typeof value === 'string' && value ? value : undefined);

const PROJECT_ID = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;

// A Google Cloud project ID: 6 to 30 lowercase letters, digits or hyphens,
// starting with a letter and not ending with a hyphen.
export function validProject(value) {
  if (typeof value !== 'string') return undefined;
  return PROJECT_ID.test(value) ? value : undefined;
}

// Writes a file whole, owner-only: a private temporary file, then a rename.
// Only when its content changes; returns whether it wrote and the previous
// file contents (null if the file did not exist).
function writeIfChangedWithPrevious(file, content) {
  let previous = null;
  try {
    previous = fs.readFileSync(file, 'utf8');
    if (previous === content) return { written: false, previous };
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    if (process.platform !== 'win32') fs.fchmodSync(fd, 0o600);
    fs.writeFileSync(fd, content);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.renameSync(tmp, file);
  } catch (error) {
    fs.rmSync(tmp, { force: true });
    throw error;
  }
  return { written: true, previous };
}

function writeIfChanged(file, content) {
  return writeIfChangedWithPrevious(file, content).written;
}

function defaults(options) {
  return {
    home: options.home ?? os.homedir(),
    env: options.env ?? process.env,
    gcloud: options.gcloud ?? 'gcloud',
    platform: options.platform ?? process.platform,
    nodeVersion: options.nodeVersion ?? process.versions.node,
    now: options.now ?? Date.now,
    sleep: options.sleep ?? delay,
    existsPollMs: options.existsPollMs ?? 1000,
  };
}

function pubsubFactory(makePubSub, tokens) {
  return makePubSub ?? (({ project, account, impersonate }) => createPubSub({ project, account, impersonate, tokens }));
}

const gcloudMissing = (gcloud, again = 'ask your agent to set up Heyfleet again') =>
  `${gcloud} was not found: install the Google Cloud CLI (gcloud), sign in, then ${again}.`;
const nodeTooOld = (version) => `this is Node ${version}; Heyfleet needs Node 26 or newer.`;
// gcloud ran and refused (reason 'exit') is a login or role problem; anything
// else (could not start, stopped, an unsafe argument, unreadable output) is
// gcloud itself not running, with its reason.
const gcloudBroken = (error, again = 'ask your agent to set up Heyfleet again') =>
  `gcloud could not be run (${error?.message ?? error}): check the gcloud install, then ${again}.`;

// What a card says, and what the store recorded as last published.
const topicOf = (card) => (Object.hasOwn(card, 'topic') ? card.topic : DIRECTORY_TOPIC);
const wantedCard = ({ project, address, label, code, topic = DIRECTORY_TOPIC }) => ({
  project,
  address,
  account: label,
  code,
  ...(topic !== DIRECTORY_TOPIC ? { topic } : {}),
});
const sameCard = (a, b) =>
  a !== null &&
  b !== null &&
  a.project === b.project &&
  a.address === b.address &&
  a.account === b.account &&
  a.code === b.code &&
  topicOf(a) === topicOf(b);


const sameKeys = (a, b) => Object.keys(b).every((k) => a?.[k] && Buffer.from(a[k]).equals(Buffer.from(b[k])));

// The card is fresh when the store's record of the last publish is exactly
// the wanted card, and the identity's own card is there, unexpired, less
// than a day old, with the same address, account and keys.
function cardFresh(store, { identity, wanted, now }) {
  if (!sameCard(publishedCard(store), wanted)) return false;
  const own = getCard(store, { id: identity.id }, { now });
  return (
    own !== null &&
    !own.stale &&
    now - own.created < CARD_REFRESH_MS &&
    own.address === wanted.address &&
    own.account === wanted.account &&
    sameKeys(own.keys, cardKeys(identity))
  );
}

// ------------------------------------------------------------ what to do

// The first of these paths that is there and that the user may not use so, and
// how to repair it. Such a file can be whole, so nothing here says to delete it.
function rightsStep(paths, need, what) {
  for (const file of paths) {
    if (!fs.existsSync(file)) continue;
    const folder = fs.statSync(file).isDirectory();
    try {
      fs.accessSync(file, folder ? need | fs.constants.X_OK : need);
    } catch {
      const mode = folder ? 700 : 600;
      return `your user has no right to ${what} ${file}: make your user its owner with owner-only permissions (mode ${mode}, for example in Finder or your file manager), and try again.`;
    }
  }
  return null;
}

export const identityProblem = (error, { harness, dir }) =>
  rightsStep([path.join(dir, IDENTITY_FILE)], fs.constants.R_OK, 'read') ??
  `${error.message}: the identity is damaged, and setup does not replace it. Put the file back from a backup. Without one, ` +
    `this app's friends, chat names and unread notices are lost, and it gets a new friend code: quit your agent apps, ` +
    `have the user delete the folder ${dir} (for example by moving it to Trash in Finder or your file manager; never deleted by an agent), ` +
    `and ${setUpAppAgain(harness)} with the options you gave it the first time. Then add each other ` +
    `again on both sides: each friend removes the old code and adds the new one, and you add each friend here.`;

// Every file here is made or replaced in the folder, and SQLite writes to the
// store's side files, so the rights of all of them count.
export const storeRights = (dir) =>
  rightsStep(
    [dir, ...['', '-wal', '-shm'].map((end) => path.join(dir, `${STORE_FILE}${end}`))],
    fs.constants.R_OK | fs.constants.W_OK,
    'read and write',
  );

// The codes of a store that SQLite refuses, and of our own card in it when it is
// damaged so that setup cannot replace it. HEYFLEET_FORMAT is none of them: such a
// row counts as no card (fromRow in directory.js), and setup writes a new one.
export const STORE_ERRORS = new Set(['ERR_SQLITE_ERROR', 'HEYFLEET_UTF8', 'HEYFLEET_LIFETIME', 'HEYFLEET_SIGNATURE']);
const SQLITE_DAMAGED = new Set([11, 26]); // SQLITE_CORRUPT, SQLITE_NOTADB

// The step for an error of the store, or of our own card in it. `again` is the
// plain recovery action for the check that met it. Only what is damaged is ever
// to be deleted, and always by the user.
export function storeStep(error, { dir, harness, again }) {
  const retry = `quit your agent apps and ${again}.`;
  if (error?.code === 'ERR_SQLITE_ERROR' && !SQLITE_DAMAGED.has(error.errcode & 0xff)) {
    return `${retry} If this problem stays, check whether the disk is full.`;
  }
  return (
    `${retry} Only if the problem stays (stop if trying again succeeds), have the user delete ${STORE_FILE}, ` +
    `${STORE_FILE}-wal and ${STORE_FILE}-shm in ${dir} (for example by moving them to Trash in Finder or your file manager; ` +
    `never deleted by an agent), and ${setUpAppAgain(harness)}. Your friend code stays the same, but the friends, ` +
    `chat names and unread notices of this app are lost: add the friends again.`
  );
}

// What can be done about an error of Google: `who` asked for it.
export function googleStep(error, { project, who = 'your account' }) {
  if (error?.code === 'PERMISSION_DENIED') {
    return (
      `enable the Pub/Sub API (pubsub.googleapis.com) in project ${project}; if that does not help, ` +
      `the owner of the project must give ${who} the role Pub/Sub Editor (roles/pubsub.editor)`
    );
  }
  if (error?.code === 'UNAUTHENTICATED' || error?.name === 'TokenError') return LOGIN;
  if (error?.code === 'NOT_FOUND') return `check that the project ${project} and its two topics exist`;
  return 'check the internet connection';
}

// ------------------------------------------------------------ the same address

const day = (ms) => new Date(ms).toISOString().slice(0, 10);

// What setup and doctor say about another identity's card with this address
// (sameAddressCard).
function sameAddressText({ address, created, expires, inUse }, { harness, retryDetails } = {}) {
  const rename = `ask your agent to give this computer another name for ${appName(harness)} using setup's --machine option${setupDetails(retryDetails)}`;
  return inUse
    ? `another computer uses the address ${address} (its card is of ${day(created)}). A notice for one of the two ` +
        `can reach the other: ${rename}`
    : `there is another card with the address ${address}, of ${day(created)}. If you set this app up again after ` +
        `~/.heyfleet was deleted, or do not use that computer any more, it is an old card: there is nothing to do, and ` +
        `it ends on ${day(expires)}. If another computer of yours has this name, a notice for one of the two can reach ` +
        `the other: ${rename}`;
}

// When the name is free if the other computer stopped using it, to the minute
// and never too early.
const freeFrom = ({ created }) =>
  `${new Date(Math.ceil((created + CARD_IN_USE_MS) / 60_000) * 60_000).toISOString().slice(0, 16).replace('T', ' ')} UTC`;

// The address this identity last published. When its own card cannot be read,
// the store's record of the last publish says it.
function ownAddress(db, id, now) {
  try {
    const own = getCard({ db }, { id }, { now });
    if (own) return own.address;
  } catch {
    // a damaged row
  }
  return publishedCard(stateOf(db))?.address;
}

// The other card with this address in store.db, opened read-only, and whether
// this identity has published its own card with the address already. The
// identity is read here and not before the questions to Google: another first
// setup can have made it since. A store that cannot be read says nothing here:
// the steps after this one report it.
function sameAddressIn(dir, { address, topic, now }) {
  const file = path.join(dir, STORE_FILE);
  let db = null;
  try {
    if (!fs.existsSync(file)) return null;
    const id = readIdentity(dir)?.id;
    db = new DatabaseSync(file, { readOnly: true, timeout: 5000 });
    const other = sameAddressCard({ db }, { id, address, topic }, { now });
    return other && { other, held: id !== undefined && ownAddress(db, id, now) === address };
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

// ------------------------------------------------------------ setup

export async function setup(options = {}) {
  const { harness } = options;
  needHarness(harness, 'setup');
  const ownVersion = resolveOwnVersion({ version: options.version, versionBaseUrl: options.versionBaseUrl });
  const { home, env, gcloud, platform, nodeVersion, now, sleep, existsPollMs } = defaults(options);
  const existsWaitMs = options.existsWaitMs ?? 30_000;
  const leaseWaitMs = options.leaseWaitMs ?? 60_000;
  const leasePollMs = options.leasePollMs ?? 1000;
  const dir = heyfleetDir(harness, { home });
  const problems = [];

  // ---------------- phase 1: checks; nothing is written

  const saved = readConfig(dir, harness);
  if (saved.damaged) problems.push(saved.damaged);
  const prior = saved.config ?? {};

  const person = options.person ?? text(prior.person) ?? clean(options.username ?? os.userInfo().username);
  const machine =
    options.machine ?? text(prior.machine) ?? clean(String(options.hostname ?? os.hostname()).replace(/\.local$/i, ''));
  const hasExplicitProject = options.project !== undefined;
  const hasSavedProject = Object.hasOwn(prior, 'project');
  let project = hasExplicitProject ? validProject(options.project) : hasSavedProject ? validProject(prior.project) : undefined;
  const badExplicitProject = hasExplicitProject && !project;
  const badSavedProject = !hasExplicitProject && hasSavedProject && !project;
  if (badExplicitProject) {
    problems.push(
      'project must be a valid Google Cloud project ID (6 to 30 lowercase letters, digits or hyphens, starting with a letter and not ending with a hyphen; legacy domain-scoped IDs are not supported): pass --project <id>.',
    );
  } else if (badSavedProject) {
    problems.push(
      `${CONFIG_FILE} has an unsupported Google Cloud project ID (legacy domain-scoped IDs are not supported): pass --project <id> or have the user fix ${CONFIG_FILE}.`,
    );
  }
  let account = options.account ?? text(prior.account);
  const hasExplicitRobot = options.robot !== undefined;
  const badExplicitRobot = hasExplicitRobot && (typeof options.robot !== 'string' || options.robot.trim() === '');
  if (badExplicitRobot) {
    problems.push(`robot "${options.robot}" must not be empty: give --robot <email>.`);
  }
  const robot = hasExplicitRobot ? (badExplicitRobot ? null : options.robot) : (text(prior.robot) ?? null);
  const mergedTopics = {
    ...(options.messagesTopic !== undefined
      ? { messagesTopic: options.messagesTopic }
      : prior.messagesTopic !== undefined
        ? { messagesTopic: prior.messagesTopic }
        : {}),
    ...(options.directoryTopic !== undefined
      ? { directoryTopic: options.directoryTopic }
      : prior.directoryTopic !== undefined
        ? { directoryTopic: prior.directoryTopic }
        : {}),
  };
  const resolvedTopics = topicsFromConfig(mergedTopics);
  for (const problem of resolvedTopics.problems) {
    problems.push(`${problem} Pass --messages-topic <name> / --directory-topic <name> or have the user fix ${CONFIG_FILE}.`);
  }
  const messagesTopic = resolvedTopics.messagesTopic;
  const directoryTopic = resolvedTopics.directoryTopic;
  const validTopics = resolvedTopics.problems.length === 0;
  const retryDetails = {
    project,
    explicitProject: hasExplicitProject,
    messagesTopic,
    directoryTopic,
    explicitMessagesTopic: options.messagesTopic !== undefined,
    explicitDirectoryTopic: options.directoryTopic !== undefined,
  };
  const phase1Retry = setUpAppAgain(harness, retryDetails);
  // The fallback name whose home chat receives notices for names nobody set
  // up (docs/design.md "Names, the fallback and the first question").
  const givenFallback = options.fallback;
  const hasExplicitFallback = givenFallback !== undefined;
  const recordedFallback = fallbackFromConfig(prior) ?? undefined;
  let fallback = hasExplicitFallback ? givenFallback : recordedFallback;
  let fallbackDefaulted = false;
  if (hasExplicitFallback && !isName(givenFallback)) {
    problems.push(`fallback "${givenFallback}" must be 1 to 32 of a-z, 0-9 and -: give --fallback.`);
  }
  if (!isName(person)) problems.push(`person "${person}" must be 1 to 32 of a-z, 0-9 and -: give --person.`);
  if (!isName(machine)) problems.push(`machine "${machine}" must be 1 to 32 of a-z, 0-9 and -: give --machine.`);

  if (!(major(nodeVersion) >= NEED_NODE)) problems.push(nodeTooOld(nodeVersion));

  let nodePath = null;
  let gcloudDir = null;
  const gcloudPath = findGcloud(gcloud, env, platform);
  if (NEEDS_NODE_AND_GCLOUD.has(harness)) {
    nodePath = await findNode(env, platform);
    const who = harness === 'orca' ? 'Orca' : harness === 'copilot' ? 'Copilot' : 'Antigravity';
    if (!nodePath) problems.push(`no Node 26 or newer was found on PATH: the ${who} mailroom needs it. Install Node 26.`);
    if (gcloudPath) gcloudDir = path.dirname(gcloudPath);
  }

  const tokens = gcloudPath ? createTokenHelper({ command: gcloudPath, env, platform }) : null;
  let signedIn = false;
  if (!gcloudPath) {
    problems.push(gcloudMissing(gcloud, phase1Retry));
  } else if (!badExplicitProject && !badSavedProject) {
    let runs = true;
    if (!account) {
      try {
        account = (await runCommand(gcloudPath, ['config', 'get-value', 'account'], { env, platform })).trim();
        if (!account) problems.push(`gcloud is not signed in: ${LOGIN}`);
      } catch (error) {
        runs = false;
        problems.push(
          error?.reason === 'exit'
            ? `gcloud could not say which account is signed in (${error.message}): ${LOGIN}`
            : gcloudBroken(error, phase1Retry),
        );
      }
    }
    if (!project && !hasExplicitProject && !hasSavedProject && runs) {
      try {
        const raw = await runCommand(gcloudPath, ['config', 'get-value', 'project'], { env, platform });
        project = validProject(raw.replace(/\r?\n$/, ''));
        if (!project) {
          problems.push('no valid Google Cloud project is set: pass --project <id> to setup or set a default project in gcloud.');
        }
      } catch (error) {
        runs = false;
        problems.push(
          error?.reason === 'exit'
            ? `gcloud could not say which project is set (${error.message}): pass --project <id> to setup or set a default project in gcloud.`
            : gcloudBroken(error, phase1Retry),
        );
      }
    }
    // The name that every letter and card will carry, before anything is written.
    const label = robot ?? account;
    if (label && !isAccountLabel(label)) {
      runs = false;
      problems.push(
        `${robot ? 'the robot account' : 'the account'} "${label.replace(/[^\x20-\x7e\p{L}]/gu, '?')}" cannot be used: it must be an email address or a ` +
          `principal:// name of 1 to 320 characters, with no space, bracket or letter outside a-z. Give ${robot ? '--robot' : '--account'} <email>.`,
      );
    }
    if (account && runs) {
      try {
        await tokens.accessToken({ account });
        signedIn = true;
      } catch (error) {
        problems.push(
          error?.reason === 'exit' ? `gcloud has no valid login for ${account}: ${LOGIN}` : gcloudBroken(error, phase1Retry),
        );
      }
    }
    if (signedIn && robot) {
      try {
        await tokens.accessToken({ account, impersonate: robot });
      } catch (error) {
        problems.push(
          error?.reason === 'exit'
            ? `${account} cannot act as the robot account ${robot}: check its name, and give ${account} ` +
                `the Service Account Token Creator role on it.`
            : gcloudBroken(error, phase1Retry),
        );
      }
    }
  }

  const rights = storeRights(dir);
  if (rights) problems.push(rights);
  let known = null; // an identity a stopped run left
  try {
    known = readIdentity(dir);
  } catch (error) {
    problems.push(identityProblem(error, { harness, dir }));
  }

  const makePubSub = pubsubFactory(options.makePubSub, tokens);
  let owner = null;
  let foundInbox = false;
  const notes = [];
  if (signedIn && project && validTopics && !saved.damaged) {
    owner = makePubSub({ project, account });
    const uncheckedTopics = [];
    try {
      if (known) {
        const id = idText(known.id);
        for (const [name, spec, isInbox] of [
          [inboxSubscription(id), { topic: messagesTopic, filter: inboxFilter(id) }, true],
          [directorySubscription(id), { topic: directoryTopic }, false],
        ]) {
          const sub = await owner.getSubscription(name);
          if (!sub) continue;
          const wrong = subscriptionProblems(sub, { project, name, ...spec });
          if (wrong.length) {
            problems.push(
              subscriptionProblem(name, wrong, {
                project,
                explicitProject: hasExplicitProject,
                harness,
                messagesTopic,
                directoryTopic,
                explicitMessagesTopic: options.messagesTopic !== undefined,
                explicitDirectoryTopic: options.directoryTopic !== undefined,
              }),
            );
          } else if (isInbox) foundInbox = true;
        }
      } else {
        await owner.getSubscription(PROBE);
      }
      let topicError = null;
      for (const [kind, topic, directory] of [
        ['messages', messagesTopic, false],
        ['directory', directoryTopic, true],
      ]) {
        try {
          const found = await owner.getTopic(topic);
          if (found === null) {
            problems.push(missingTopicProblem(kind, topic, { project, directory, harness, retryDetails }));
          }
        } catch (error) {
          if (error?.code === 'PERMISSION_DENIED') uncheckedTopics.push(topic);
          else if (!topicError) topicError = error;
        }
      }
      if (topicError) throw topicError;
    } catch (error) {
      problems.push(`Pub/Sub in project ${project} did not answer as it should (${error.message}): ${googleStep(error, { project })}. Then ${phase1Retry}.`);
    }
    if (uncheckedTopics.length > 0) {
      const what =
        uncheckedTopics.length === 1
          ? `topic ${uncheckedTopics[0]} exists`
          : `topics ${uncheckedTopics.join(' and ')} exist`;
      notes.push(`could not check whether ${what} in project ${project} (permission denied on pubsub.topics.get)`);
    }
  }

  // Only when all other checks passed: a read-only open can leave SQLite's own
  // side files, and a setup that stops for another reason need not open it.
  let sameAddress = null;
  if (problems.length === 0) {
    const address = `${person}/${machine}/${harness}`;
    const found = sameAddressIn(dir, { address, topic: directoryTopic, now: now() });
    if (found) {
      sameAddress = sameAddressText(found.other, { harness, retryDetails });
      if (found.other.inUse && !found.held) {
        // A refused run saves nothing: retrying must repeat the refused run's original options.
        const refusedOptions = [
          ...(hasExplicitProject ? [`project ${project}`] : []),
          ...(options.messagesTopic !== undefined ? [`messages topic ${messagesTopic}`] : []),
          ...(options.directoryTopic !== undefined ? [`directory topic ${directoryTopic}`] : []),
          ...['person', 'account', 'robot', 'fallback']
            .filter((name) => options[name] !== undefined)
            .map((name) => `${name} ${options[name]}`),
        ];
        const repeatNote =
          refusedOptions.length > 0
            ? `None of this refused run's options were saved; when retrying setup with another --machine, repeat the refused run's original options (${refusedOptions.join(', ')}), changing only --machine.`
            : "None of this refused run's options were saved; when retrying setup with another --machine, repeat the refused run's original options, changing only --machine.";
        problems.push(
          `${sameAddressText(found.other, { harness, retryDetails })}. ${repeatNote} If that computer does not use Heyfleet any more, the name is free from ${freeFrom(found.other)}: ${setUpAppAgain(harness, retryDetails)} then.`,
        );
      }
    }
  }

  if (!hasExplicitFallback && fallback === undefined && problems.length === 0) {
    if (typeof options.ask === 'function') {
      const answer = await options.ask(FALLBACK_QUESTION);
      if (answer !== undefined && answer !== null && typeof answer !== 'string') {
        problems.push(`fallback "${answer}" must be 1 to 32 of a-z, 0-9 and -: give --fallback.`);
      } else {
        const trimmed = typeof answer === 'string' ? answer.trim() : '';
        fallback = trimmed === '' ? DEFAULT_FALLBACK : trimmed;
        if (!isName(fallback)) {
          problems.push(`fallback "${fallback}" must be 1 to 32 of a-z, 0-9 and -: give --fallback.`);
        }
      }
    } else {
      fallback = DEFAULT_FALLBACK;
      fallbackDefaulted = true;
    }
  }

  if (problems.length > 0) return { ok: false, problems, changes: [], notes };

  // Said now, before the card with this address goes out: a note in the result
  // comes after it.
  if (sameAddress) {
    if (typeof options.tell === 'function') options.tell(sameAddress);
    else notes.push(sameAddress);
  }

  // ---------------- phase 2: writes, each skipped when already done

  const changes = [];
  let configWritten = false;
  const stopped = (problem) => ({
    ok: false,
    incomplete: true,
    problems: [problem],
    changes,
    notes,
    ...(configWritten ? { fallback, fallbackDefaulted } : {}),
  });
  let step = 'identity';
  let store = null;
  let lease = null;
  try {
    const hadIdentity = fs.existsSync(path.join(dir, IDENTITY_FILE));
    const identity = loadOrCreateIdentity(dir);
    if (!hadIdentity) changes.push('identity');
    const id = idText(identity.id);
    const code = friendCode({ id: identity.id, ...cardKeys(identity) });
    const address = `${person}/${machine}/${harness}`;
    const label = robot ?? account;

    step = 'config';
    const config = {
      v: 1,
      harness,
      person,
      machine,
      project,
      account,
      robot,
      fallback,
      ...(messagesTopic !== MESSAGES_TOPIC ? { messagesTopic } : {}),
      ...(directoryTopic !== DIRECTORY_TOPIC ? { directoryTopic } : {}),
    };
    const { written, previous } = writeIfChangedWithPrevious(path.join(dir, CONFIG_FILE), `${JSON.stringify(config, null, 2)}\n`);
    if (written) changes.push('config');
    configWritten = true;
    if (hadIdentity && written && previous !== null) {
      let prevConfig = null;
      try {
        const parsed = JSON.parse(previous);
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) prevConfig = parsed;
      } catch {
        prevConfig = null;
      }
      if (
        prevConfig !== null &&
        (normAddressPart(prevConfig.person) !== normAddressPart(person) ||
          normAddressPart(prevConfig.machine) !== normAddressPart(machine))
      ) {
        notes.push(`address changed to ${address}; ${restartAdvice(harness)}`);
      }
    }

    step = 'store';
    const storeFile = path.join(dir, STORE_FILE);
    const hadStore = fs.existsSync(storeFile);
    store = openStore(storeFile);
    if (!hadStore) changes.push('store');

    step = 'inbox';
    if (!foundInbox) {
      const name = inboxSubscription(id);
      const spec = { topic: messagesTopic, filter: inboxFilter(id) };
      try {
        await owner.createSubscription(name, spec);
        changes.push('inbox');
      } catch (error) {
        if (error?.code !== 'ALREADY_EXISTS') throw error;
        const sub = await readAgain(owner, name, { sleep, waitMs: existsWaitMs, pollMs: existsPollMs });
        if (sub === null) throw new Error(`${name} exists but could not be read`);
        const wrong = subscriptionProblems(sub, { project, name, ...spec });
        if (wrong.length) {
          throw new Error(
            subscriptionProblem(name, wrong, {
              project,
              explicitProject: hasExplicitProject,
              harness,
              messagesTopic,
              directoryTopic,
              explicitMessagesTopic: options.messagesTopic !== undefined,
              explicitDirectoryTopic: options.directoryTopic !== undefined,
            }),
          );
        }
      }
    }

    step = 'directory';
    const joined = await joinDirectory({
      pubsub: owner,
      store,
      subscription: directorySubscription(id),
      self: id,
      topic: directoryTopic,
      project,
      now: now(),
      sleep,
      existsWaitMs,
      existsPollMs,
    });
    if (joined.created) changes.push('directory');

    step = 'card';
    const wanted = wantedCard({ project, address, label, code, topic: directoryTopic });
    let card = null;
    if (cardFresh(store, { identity, wanted, now: now() })) card = 'fresh';
    lease = new Lease(store);
    for (let waited = 0; card === null; waited += leasePollMs) {
      if (lease.tryAcquire()) {
        const publisher = makePubSub({ project, account, impersonate: robot ?? undefined });
        // The record goes in the commit that stores the card (core/directory.js).
        await publishCard({ lease, pubsub: publisher, identity, address, account: label, topic: directoryTopic, now: now(), project, version: ownVersion });
        card = 'published';
        changes.push('card');
        break;
      }
      if (waited + leasePollMs > leaseWaitMs) {
        return stopped(
          `setup is not finished: the card is not published. Another process holds the mailroom lease ` +
            `(a running mailroom, or one that stopped less than ${DEFAULT_TAKEOVER_MS / 1000} s ago) and did not ` +
            `publish this card while setup waited: ${finishSetupApp(harness, retryDetails)}.`,
        );
      }
      await sleep(leasePollMs);
      if (cardFresh(store, { identity, wanted, now: now() })) {
        card = 'mailroom';
        changes.push('card');
      }
    }

    if (NEEDS_NODE_AND_GCLOUD.has(harness)) {
      step = 'node-path';
      if (writeIfChanged(path.join(dir, NODE_PATH_FILE), `${nodePath}\n`)) changes.push('node-path');
      step = 'gcloud-dir';
      if (writeIfChanged(path.join(dir, GCLOUD_DIR_FILE), `${gcloudDir}\n`)) changes.push('gcloud-dir');
    }

    return {
      ok: true,
      problems: [],
      notes,
      harness,
      id,
      code,
      address,
      project,
      account,
      robot,
      fallback,
      fallbackDefaulted,
      messagesTopic,
      directoryTopic,
      card,
      changes,
      alreadySetUp: changes.length === 0,
    };
  } catch (error) {
    const what = `setup stopped at the ${step} step: ${error?.message ?? error}; `;
    if (STORE_ERRORS.has(error?.code)) return stopped(`${what}${storeStep(error, { dir, harness, again: phase1Retry })}`);
    if (error?.code === SUBSCRIPTION && error.message.includes('is not a directory subscription:')) {
      return stopped(
        `${what}Deleting a subscription loses waiting inbox messages; have the user delete it ` +
          `(for example in Google Cloud Console, never by an agent), then ${finishSetupApp(harness, retryDetails)} (what is done stays done).`,
      );
    }
    // The card goes out as the robot, when there is one.
    const first =
      error?.name === 'PubSubError' || error?.name === 'TokenError'
        ? `${googleStep(error, { project, ...(step === 'card' && robot ? { who: 'the robot account' } : {}) })}, then `
        : '';
    return stopped(`${what}${first}${finishSetupApp(harness, retryDetails)} (what is done stays done).`);
  } finally {
    lease?.release();
    store?.close();
  }
}

// ------------------------------------------------------------ doctor

export async function doctor(options = {}) {
  const { harness } = options;
  if (harness !== undefined) needHarness(harness, 'doctor');
  const deps = defaults(options);
  deps.existsWaitMs = options.existsWaitMs ?? 15_000;
  deps.makePubSub = options.makePubSub;
  deps.codexPaths = options.codexPaths;
  deps.codexSpawn = options.codexSpawn;
  deps.codexTimeoutMs = options.codexTimeoutMs;

  const wanted = harness
    ? [harness]
    : HARNESSES.filter((h) => fs.existsSync(heyfleetDir(h, { home: deps.home })));
  if (wanted.length === 0) {
    return { ok: false, problems: ['not set up: ask your agent to set Heyfleet up for your app.'], harnesses: [] };
  }
  const harnesses = [];
  for (const h of wanted) harnesses.push(await doctorOne(h, deps));
  const problems = harnesses.flatMap((r) => r.checks.filter((c) => !c.ok).map((c) => `${r.harness}: ${c.text}`));
  return { ok: problems.length === 0, problems, harnesses };
}

function readLine(file) {
  try {
    return fs.readFileSync(file, 'utf8').trim() || null;
  } catch {
    return null;
  }
}

async function doctorOne(harness, deps) {
  const { home, env, gcloud, platform, nodeVersion, now, sleep, existsWaitMs, existsPollMs, makePubSub } = deps;
  const dir = heyfleetDir(harness, { home });
  const checks = [];
  const result = { harness, ok: false, checks };
  const add = (name, ok, text) => checks.push({ name, ok, text });
  const done = () => {
    result.ok = checks.every((c) => c.ok);
    return result;
  };

  add('node', major(nodeVersion) >= NEED_NODE, major(nodeVersion) >= NEED_NODE ? `Node ${nodeVersion}` : nodeTooOld(nodeVersion));

  const rights = storeRights(dir);
  // identity
  let identity;
  try {
    identity = readIdentity(dir);
  } catch (error) {
    add('identity', false, identityProblem(error, { harness, dir }));
    return done();
  }
  if (!identity) {
    add('identity', false, rights ?? `not set up: ask your agent to set Heyfleet up for ${appName(harness)}.`);
    return done();
  }
  const id = idText(identity.id);
  result.id = id;
  result.code = friendCode({ id: identity.id, ...cardKeys(identity) });
  const file = path.join(dir, IDENTITY_FILE);
  const mode = fs.statSync(file).mode & 0o777;
  if (platform !== 'win32' && (mode & 0o077) !== 0) {
    add(
      'identity',
      false,
      `${file} can be read by others (mode ${mode.toString(8)}): restrict it to owner-only permissions (mode 600, for example in Finder or your file manager).`,
    );
  } else {
    add('identity', true, id);
  }

  // config
  const { config, damaged } = readConfig(dir, harness);
  let project;
  let account;
  let robot = null;
  let topics = null;
  if (damaged) add('config', false, damaged);
  else if (!config) add('config', false, `${CONFIG_FILE} is missing: ${setUpAppAgain(harness)}.`);
  else {
    const hasRawProject = config.project !== undefined && config.project !== null && config.project !== '';
    project = validProject(config.project);
    account = text(config.account);
    robot = text(config.robot) ?? null;
    topics = topicsFromConfig(config);
    const fallback = readFallback(dir);
    result.fallback = fallback;
    if (text(config.person) && text(config.machine)) result.address = `${config.person}/${config.machine}/${harness}`;
    if (!project && hasRawProject) {
      const extra = account ? '' : ' and no account is set';
      add(
        'config',
        false,
        `${CONFIG_FILE} project is not a supported Google Cloud project ID (6 to 30 lowercase letters, digits or hyphens, starting with a letter and not ending with a hyphen; legacy domain-scoped IDs are not supported)${extra}: ${setUpAppAgain(harness)} with a valid project ID (--project).`,
      );
    } else if (!project || !account) add('config', false, `${CONFIG_FILE} has no project or account: ${setUpAppAgain(harness)}.`);
    else if (!result.address) {
      const missing = ['person', 'machine'].filter((name) => !text(config[name])).join(' or ');
      add('config', false, `${CONFIG_FILE} has no ${missing}: ${setUpAppAgain(harness)}.`);
    } else if (topics.problems.length > 0) {
      add('config', false, `${CONFIG_FILE} has invalid topics (${topics.problems.join(' ')}): ${setUpAppAgain(harness)}.`);
    } else {
      const topicNote =
        topics.messagesTopic !== MESSAGES_TOPIC || topics.directoryTopic !== DIRECTORY_TOPIC
          ? `, topics ${topics.messagesTopic}/${topics.directoryTopic}`
          : '';
      add('config', true, `project ${project}, account ${account}${robot ? `, robot ${robot}` : ''}, fallback ${fallback}${topicNote}`);
    }
  }

  // gcloud, robot, and the two subscriptions
  if (project && account && topics?.problems.length === 0) {
    const gcloudPath = findGcloud(gcloud, env, platform);
    const tokens = gcloudPath ? createTokenHelper({ command: gcloudPath, env, platform }) : null;
    let signedIn = false;
    if (!gcloudPath) add('gcloud', false, gcloudMissing(gcloud, checkStatusAgain(harness)));
    else {
      try {
        await tokens.accessToken({ account });
        signedIn = true;
        add('gcloud', true, `signed in as ${account}`);
      } catch (error) {
        add(
          'gcloud',
          false,
          error?.reason === 'exit'
            ? `gcloud has no valid login for ${account}: ${LOGIN}`
            : gcloudBroken(error, checkStatusAgain(harness)),
        );
      }
    }
    if (robot && signedIn) {
      try {
        await tokens.accessToken({ account, impersonate: robot });
        add('robot', true, `${account} can act as ${robot}`);
      } catch (error) {
        add(
          'robot',
          false,
          error?.reason === 'exit'
            ? `${account} cannot act as the robot account ${robot}: check its Service Account Token Creator role.`
            : gcloudBroken(error, checkStatusAgain(harness)),
        );
      }
    }
    if (signedIn) {
      const owner = pubsubFactory(makePubSub, tokens)({ project, account });
      const wait = { sleep, waitMs: existsWaitMs, pollMs: existsPollMs };
      for (const [name, sub, spec] of [
        ['inbox', inboxSubscription(id), { topic: topics.messagesTopic, filter: inboxFilter(id) }],
        ['directory', directorySubscription(id), { topic: topics.directoryTopic }],
      ]) {
        try {
          const found = await readAgain(owner, sub, wait);
          if (found === null) {
            add(name, false, `${sub} is missing. Most likely somebody deleted it, because setup makes it without an expiry: ${setUpAppAgain(harness)}.`);
          } else {
            const wrong = subscriptionProblems(found, { project, name: sub, ...spec });
            if (wrong.length) {
              add(name, false, subscriptionProblem(sub, wrong, { project, harness, messagesTopic: topics.messagesTopic, directoryTopic: topics.directoryTopic }));
            } else add(name, true, `${sub} ok`);
          }
        } catch (error) {
          add(
            name,
            false,
            `Pub/Sub in project ${project} could not read ${sub} (${error.message}): ` +
              `${googleStep(error, { project })}. Then ${checkStatusAgain(harness)}.`,
          );
        }
      }
    }
  }

  // card and mailroom, from store.db opened read-only
  const storeFile = path.join(dir, STORE_FILE);
  let db = null;
  if (rights) add('card', false, rights);
  try {
    if (!rights && fs.existsSync(storeFile)) db = new DatabaseSync(storeFile, { readOnly: true, timeout: 5000 });
  } catch (error) {
    add('card', false, `${storeFile} could not be read (${error.message}): ${storeStep(error, { dir, harness, again: checkStatusAgain(harness) })}`);
  }
  try {
    const at = now();
    if (!db) {
      if (!checks.some((c) => c.name === 'card')) add('card', false, `${STORE_FILE} is missing: ${finishSetupApp(harness)}.`);
      add('mailroom', true, 'not running');
    } else {
      add('card', ...cardCheck(db, { id, code: result.code, config, harness, dir, at }));
      if (result.address && topics.problems.length === 0) {
        let other = null;
        try {
          other = sameAddressCard({ db }, { id, address: result.address, topic: topics.directoryTopic }, { now: at });
        } catch {
          // the card check has said that the store cannot be read
        }
        if (other) add('same-address', !other.inUse, sameAddressText(other, { harness }));
      }
      let running = false;
      try {
        const row = db.prepare('SELECT holder, heartbeat FROM lease WHERE one = 1').get();
        running = Boolean(row?.holder) && at - row.heartbeat < DEFAULT_TAKEOVER_MS;
      } catch {
        running = false;
      }
      add('mailroom', true, running ? 'running' : 'not running');
    }
  } finally {
    if (db?.isOpen) db.close();
  }

  if (harness === 'codex') {
    const hooks = await checkCodexHooks({
      codexPaths: deps.codexPaths,
      spawn: deps.codexSpawn,
      cwd: home,
      env: 'HOME' in env ? env : { HOME: home, ...env },
      timeoutMs: deps.codexTimeoutMs,
    });
    add('hooks', hooks.ok, hooks.text);
  }

  if (NEEDS_NODE_AND_GCLOUD.has(harness)) {
    const nodePath = readLine(path.join(dir, NODE_PATH_FILE));
    if (!nodePath) add('node-path', false, `${NODE_PATH_FILE} is missing: ${finishSetupApp(harness)}.`);
    else if (!path.isAbsolute(nodePath)) add('node-path', false, `${NODE_PATH_FILE} holds ${nodePath}, not an absolute path: ${finishSetupApp(harness)}.`);
    else {
      const version = await nodeVersionOf(nodePath, env, platform);
      if (version && major(version) >= NEED_NODE) add('node-path', true, `${nodePath} (${version})`);
      else add('node-path', false, `${nodePath} is not Node 26 or newer: install Node 26, then ${finishSetupApp(harness)}.`);
    }
    const gcloudDir = readLine(path.join(dir, GCLOUD_DIR_FILE));
    if (!gcloudDir) add('gcloud-dir', false, `${GCLOUD_DIR_FILE} is missing: ${finishSetupApp(harness)}.`);
    else if (!path.isAbsolute(gcloudDir)) add('gcloud-dir', false, `${GCLOUD_DIR_FILE} holds ${gcloudDir}, not an absolute path: ${finishSetupApp(harness)}.`);
    else if (!namesOf('gcloud', platform).some((n) => executable(path.join(gcloudDir, n), platform))) {
      add('gcloud-dir', false, `${gcloudDir} holds no gcloud: ${finishSetupApp(harness)}.`);
    } else add('gcloud-dir', true, gcloudDir);
  }

  return done();
}

// What publishedCard reads, for a store opened read-only.
const stateOf = (db) => ({
  getState: (key) => db.prepare('SELECT value FROM state WHERE key = ?').get(key)?.value ?? null,
});

// The store's record of the last published card, and the card that config.json
// and the identity give now: same says that setup finished (doctor, connect).
export function recordedCard(db, { code, config, harness }) {
  // A store from before the state table has no record: publishedCard gives null.
  const published = publishedCard(stateOf(db));
  const now = config
    ? wantedCard({
        project: text(config.project),
        address: `${config.person}/${config.machine}/${harness}`,
        label: text(config.robot) ?? text(config.account),
        code,
        topic: Object.hasOwn(config, 'directoryTopic') ? config.directoryTopic : DIRECTORY_TOPIC,
      })
    : null;
  return { published, now, same: sameCard(published, now) };
}

// The card check: the record of the last publish matches what config.json
// and the identity now give, and the own card is there and unexpired.
function cardCheck(db, { id, code, config, harness, dir, at }) {
  let own;
  try {
    own = getCard({ db }, { id }, { now: at });
  } catch (error) {
    return [false, `the card could not be read (${error.message}): ${storeStep(error, { dir, harness, again: checkStatusAgain(harness) })}`];
  }
  if (!own) return [false, `no card of this identity is published: ${finishSetupApp(harness)}.`];
  if (own.stale) {
    return [false, `the card expired on ${new Date(own.expires).toISOString()}: ${finishSetupApp(harness)}, or open a chat so the mailroom refreshes it.`];
  }
  const { published, now, same } = recordedCard(db, { code, config, harness });
  if (!published) return [false, `there is no record of a published card for this setup: ${finishSetupApp(harness)}.`];
  if (!same) {
    const pubTopic = topicOf(published);
    const nowTopic = now ? topicOf(now) : undefined;
    const topicDiff = pubTopic !== nowTopic;
    return [
      false,
      `the card was last published for project ${published.project}, address ${published.address}, account ` +
        `${published.account}${topicDiff ? `, topic ${pubTopic}` : ''}, but the setup now says project ${now?.project}, ` +
        `address ${now?.address}, account ${now?.account}${topicDiff ? `, topic ${nowTopic}` : ''}: ${finishSetupApp(harness)}.`,
    ];
  }
  return [true, `published, expires ${new Date(own.expires).toISOString()}`];
}
