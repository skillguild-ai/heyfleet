// One pass of the reopener (docs/design.md "Reopening a
// stopped Claude Code home chat when the Mac is idle"; harness-plugins "A
// stopped Claude Code home chat is reopened when the Mac is idle").
//
// The Orca plugin's worker runs bin/reopen.js every 5 minutes, one pass at a
// time. A pass reads the Claude Code identity's store on this Mac and the
// Claude app's own chat records (read only), and reopens at most one stopped
// home chat with the app's continue link, only while nobody uses the Mac.
// Then it puts the screen back. Everything that touches the Mac (the clock,
// sleeps, idle time, the screen, hide, activate, open, process liveness) is
// passed in, so a test opens nothing.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { heyfleetDir, IDENTITY_FILE } from '../core/identity.js';
import { openStore, inTransaction } from '../core/store.js';
import { HOME, claudeWaiterOver, readClaudeWaiter, readClaudeChat } from '../core/chats.js';

export const CLAUDE_BUNDLE = 'com.anthropic.claudefordesktop';
export const IDLE_MS = 600_000;
export const LOOK_GAP_MS = 60_000;
export const RESTORE_MS = 15_000;
export const RETRY_MS = 3_600_000;
// Keyed by the app's local chat id, so it holds across a change of session_id.
// The attempt is abandoned when the clock moved more than this between its
// write and the open (a pass suspended with the Mac, for example).
export const STALE_MS = 30_000;
export const REOPEN_KEY = (local) => `claude-code/reopen/${local}`;
const LINK = (local) => `claude://code/continue?session=${local}`;

export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

function readJson(text) {
  if (typeof text !== 'string') return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

// The store of the Claude Code identity, only when setup has made it.
function openIfSetUp(home) {
  const dir = heyfleetDir('claude-code', { home });
  for (const file of [IDENTITY_FILE, 'config.json', 'store.db']) {
    if (!fs.existsSync(path.join(dir, file))) return null;
  }
  return openStore(path.join(dir, 'store.db'));
}

const subdirs = (dir) => {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => path.join(dir, e.name));
  } catch {
    return [];
  }
};
const recordFiles = (dir) => {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isFile() && /^local_.*\.json$/.test(e.name))
      .map((e) => path.join(dir, e.name));
  } catch {
    return [];
  }
};

// The folders two levels down (<account>/<organization>) that hold at least
// one local_*.json record.
function recordFolders(sessionsDir) {
  return subdirs(sessionsDir)
    .flatMap(subdirs)
    .filter((dir) => recordFiles(dir).length > 0);
}

// The readable records of one folder; a file that cannot be read or is not a
// JSON object is no record.
function readRecords(folder) {
  const records = [];
  for (const file of recordFiles(folder)) {
    try {
      const value = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (isObject(value)) records.push(value);
    } catch {
      // unreadable: no record
    }
  }
  return records;
}

// Per-chat checks 1, 2 and 6 read only the store.
function stopped(store, chat, { isAlive, now }) {
  const waiter = readClaudeWaiter(store, chat);
  if (waiter && !claudeWaiterOver(waiter, now) && isAlive(waiter.pid)) return 'a live waiter';
  const proc = readClaudeChat(store, chat);
  if (!proc) return 'no process recorded';
  if (isAlive(proc.pid)) return 'its process is alive';
  return null;
}

const lastAttempt = (store, local) => {
  const value = readJson(store.getState(REOPEN_KEY(local)));
  return isObject(value) && Number.isFinite(value.at) ? value.at : null;
};

function triedLately(store, local, now) {
  const at = lastAttempt(store, local);
  return at !== null && now - at < RETRY_MS;
}

// Every per-chat check for one home chat: { local } when it passes, else
// { why }.
// hour: false leaves out the hour rule (right before the open, when the
// pass's own attempt is already written).
function checkChat(store, row, records, { isAlive, now, hour = true }) {
  const chat = row.chat_id;
  if (row.name !== HOME) return { why: 'not a home chat' };
  const why = stopped(store, chat, { isAlive, now });
  if (why) return { why };
  if (records.some((r) => Array.isArray(r.previousCliSessionIds) && r.previousCliSessionIds.includes(chat))) {
    return { why: 'ids changed (an earlier session id)' };
  }
  const matches = records.filter((r) => r.cliSessionId === chat);
  if (matches.length === 0) return { why: 'no app record (deleted, or unreadable)' };
  if (matches.length > 1) return { why: 'more than one app record' };
  const [record] = matches;
  const local = record.sessionId;
  if (typeof local !== 'string' || !/^local_[A-Za-z0-9-]+$/.test(local)) return { why: 'app record without a local id' };
  const proc = readClaudeChat(store, chat);
  if (typeof proc?.local === 'string' && proc.local !== local) return { why: 'ids changed (another local id)' };
  if (record.isArchived !== false) return { why: 'archived' };
  if (record.interruptedByQuitAt !== undefined && record.interruptedByQuitAt !== null) return { why: 'a turn cut short by a quit' };
  if (hour && triedLately(store, local, now)) return { why: 'tried in the last hour' };
  return { local };
}

// The pass-wide checks; null when they hold, else the reason.
async function passWide({ screen, idleMs, sessionsDir }) {
  const seen = await screen();
  if (!seen?.running) return { why: 'Claude is not running' };
  if (seen.front === CLAUDE_BUNDLE) return { why: 'Claude is in front' };
  const idle = await idleMs();
  if (typeof idle !== 'number' || !(idle >= IDLE_MS)) return { why: 'the Mac is in use' };
  const folders = recordFolders(sessionsDir);
  if (folders.length !== 1) return { why: `records under ${folders.length} account folders`, folders: folders.length };
  return { seen, folder: folders[0] };
}

export async function runPass({
  home = os.homedir(),
  sessionsDir = path.join(home, 'Library', 'Application Support', 'Claude', 'claude-code-sessions'),
  now = Date.now,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  idleMs,
  screen,
  hide,
  activate,
  open,
  isAlive = pidAlive,
  log = () => {},
} = {}) {
  const end = (reason) => ({ opened: null, reason });
  const store = openIfSetUp(home);
  if (!store) return end('Claude Code is not set up');
  try {
    const skip = (chat, why) => log(`heyfleet reopen: skip ${chat} (${why})`);
    // About 15 s after the open: put the screen back, unless input came
    // after the open (or the idle time is unknown), checked again before
    // each change.
    const ownerBack = async (openedAt) => {
      const idle = await idleMs();
      return typeof idle !== 'number' || idle < now() - openedAt;
    };
    const putScreenBack = async ({ chat, local, openedAt, oldPid, wasHidden, front }) => {
      await sleep(RESTORE_MS);
      let note;
      if (await ownerBack(openedAt)) note = 'input came after the open: screen left as it is';
      else {
        if (wasHidden) await hide();
        const after = await screen();
        if (await ownerBack(openedAt)) note = 'input came after the open: app in front left as it is';
        else {
          let shown = after?.front ?? null;
          if (front && front !== CLAUDE_BUNDLE && shown !== front) {
            await activate(front);
            shown = front;
          }
          note = `screen: front ${shown ?? 'none'}${wasHidden ? ', Claude hidden again' : ''}`;
        }
      }
      const proc = readClaudeChat(store, chat);
      const back = proc !== null && proc.pid !== oldPid && isAlive(proc.pid);
      log(`heyfleet reopen: opened ${chat} (${local}); process ${back ? 'came back' : 'not back'} within 15 s; ${note}`);
      return { opened: { chat, local }, reason: 'reopened' };
    };
    const start = await passWide({ screen, idleMs, sessionsDir });
    if (start.why) {
      if (start.folders > 1) log(`heyfleet reopen: skip pass (${start.why})`);
      return end(start.why);
    }
    const homeRows = () =>
      store.db.prepare('SELECT chat_id, bot, name FROM chats WHERE name = ? ORDER BY chat_id').all(HOME).map((r) => ({ ...r }));

    // First look: every per-chat check.
    let records = readRecords(start.folder);
    const candidates = [];
    for (const row of homeRows()) {
      const seen = checkChat(store, row, records, { isAlive, now: now() });
      if (seen.why) skip(row.chat_id, seen.why);
      else candidates.push({ row, local: seen.local, at: lastAttempt(store, seen.local) });
    }
    if (candidates.length === 0) return end('no stopped home chat');
    // Oldest last attempt first; never tried first.
    candidates.sort((a, b) => (a.at ?? -Infinity) - (b.at ?? -Infinity) || (a.row.chat_id < b.row.chat_id ? -1 : 1));

    await sleep(LOOK_GAP_MS);

    // Second look, in order; the first that still passes, with the same
    // local id as at the first look, is reopened.
    records = readRecords(start.folder);
    for (const { row, local: firstLocal } of candidates) {
      const chat = row.chat_id;
      const again = checkChat(store, row, records, { isAlive, now: now() });
      if (again.why || again.local !== firstLocal) {
        skip(chat, again.why ?? 'its local id changed between the looks');
        continue;
      }
      const local = again.local;
      // One write transaction: checks 1, 2 and 6 again, then the attempt.
      const key = REOPEN_KEY(local);
      const attempt = inTransaction(store, () => {
        const current = store.db.prepare('SELECT name FROM chats WHERE chat_id = ?').get(chat);
        if (current?.name !== HOME) return { why: 'not a home chat' };
        const at = now();
        const why = stopped(store, chat, { isAlive, now: at });
        if (why) return { why };
        if (triedLately(store, local, at)) return { why: 'tried in the last hour' };
        const before = store.getState(key);
        store.setState(key, JSON.stringify({ at }));
        return { at, before };
      });
      if (attempt.why) {
        skip(chat, attempt.why);
        continue;
      }
      const putBack = () =>
        inTransaction(store, () => {
          if (attempt.before === null) store.db.prepare('DELETE FROM state WHERE key = ?').run(key);
          else store.setState(key, attempt.before);
        });

      // The last checks, in this order: the screen; then every read of the
      // store and the records; then the idle time; then the open, with
      // nothing in between. Any failure before the open puts the attempt back.
      let last;
      try {
        last = await lastChecks();
      } catch (error) {
        putBack();
        throw error;
      }
      if (last.why) {
        putBack();
        if (last.folders > 1) log(`heyfleet reopen: skip pass (${last.why})`);
        return end(last.why);
      }
      // Authoritative synchronous binding check after the caller's final await,
      // directly on the synchronous path into open() with zero microtask gap
      // and no transaction held across the external open() call (2026-12-31).
      let still;
      try {
        still = store.db.prepare('SELECT name FROM chats WHERE chat_id = ?').get(chat);
      } catch (error) {
        putBack();
        throw error;
      }
      if (still?.name !== HOME) {
        putBack();
        return end(still ? 'not a home chat' : 'the chat holds no name any more');
      }
      const openedAt = now();
      await open(LINK(local));
      return await putScreenBack({ chat, local, openedAt, ...last });

      async function lastChecks() {
        const seen = await screen();
        if (!seen?.running) return { why: 'Claude is not running' };
        if (seen.front === CLAUDE_BUNDLE) return { why: 'Claude is in front' };
        const folders = recordFolders(sessionsDir);
        if (folders.length !== 1) return { why: `records under ${folders.length} account folders`, folders: folders.length };
        if (folders[0] !== start.folder) return { why: 'the records folder changed' };
        const row = store.db.prepare('SELECT chat_id, bot, name FROM chats WHERE chat_id = ?').get(chat);
        if (!row) return { why: 'the chat holds no name any more' };
        const final = checkChat(store, { ...row }, readRecords(start.folder), { isAlive, now: now(), hour: false });
        if (final.why) return { why: final.why };
        if (final.local !== local) return { why: 'its local id changed' };
        const oldPid = readClaudeChat(store, chat)?.pid;
        const idle = await idleMs();
        if (typeof idle !== 'number' || !(idle >= IDLE_MS)) return { why: 'the Mac is in use' };
        const at = now();
        if (at < attempt.at || at - attempt.at > STALE_MS) return { why: 'the attempt went stale' };
        return {
          oldPid,
          wasHidden: seen.hidden === true,
          front: typeof seen.front === 'string' && seen.front !== '' ? seen.front : null,
        };
      }
    }
    return end('no chat passed the second look');
  } finally {
    store.close();
  }
}
