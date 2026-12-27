// The start records of Copilot's tool servers (docs/design.md "Copilot
// plugin", "When Copilot did not start the tool server"; 2026-12-27).
//
// Copilot sometimes brings back a chat with its hooks but without the
// plugin's tool server. Each tool server that the app starts writes one
// record for the chat that Copilot gives it in COPILOT_AGENT_SESSION_ID:
// <Heyfleet's Copilot folder>/servers/<pid>.json = {"chat","pid","startedAt"}
// (chat null when Copilot gave none). Copilot kills its servers with no signal
// they can see, so a record is never removed on exit: the next start removes
// the records whose process no longer runs, and a reader asks whether the
// process runs. The session-start hook and the waker ask whether a server of
// a chat runs; they say something only on a clear no.

import fs from 'node:fs';
import path from 'node:path';

export const STARTS_FOLDER = 'servers';

const RECORD = /^(\d+)\.json$/;

// Whether process pid runs: kill(pid, 0) works, or is refused (EPERM) for a
// process of another user.
export function processRuns(pid) {
  if (!Number.isInteger(pid) || pid < 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

// One record, or null when it cannot be read or is not one.
function readRecord(file) {
  let record;
  try {
    record = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
  if (record === null || typeof record !== 'object' || !Number.isInteger(record.pid)) return null;
  const chat = typeof record.chat === 'string' && record.chat !== '' ? record.chat : null;
  return { chat, pid: record.pid };
}

function recordFiles(folder) {
  return fs.readdirSync(folder).filter((name) => RECORD.test(name)).map((name) => path.join(folder, name));
}

// Writes this server's record and removes the records whose process no
// longer runs. dir is Heyfleet's Copilot folder, which this never creates.
// true when the record was written. Never throws.
export function recordServerStart(dir, { chat, pid = process.pid, now = Date.now(), isAlive = processRuns } = {}) {
  try {
    if (typeof dir !== 'string' || dir === '' || !fs.statSync(dir).isDirectory()) return false;
    const folder = path.join(dir, STARTS_FOLDER);
    try {
      fs.mkdirSync(folder, { mode: 0o700 });
    } catch (error) {
      if (error?.code !== 'EEXIST') return false;
    }
    if (!fs.statSync(folder).isDirectory()) return false;
    for (const file of recordFiles(folder)) {
      const record = readRecord(file);
      if (!record || record.pid === pid) continue;
      try {
        if (!isAlive(record.pid)) fs.rmSync(file, { force: true });
      } catch {
        // kept: it is asked again at the next start
      }
    }
    const record = { chat: typeof chat === 'string' && chat !== '' ? chat : null, pid, startedAt: now };
    const file = path.join(folder, `${pid}.json`);
    // Written whole, then renamed, so that a reader never sees half a record.
    const part = `${file}.part`;
    fs.writeFileSync(part, JSON.stringify(record), { mode: 0o600 });
    fs.renameSync(part, file);
    return true;
  } catch {
    return false;
  }
}

// Whether a tool server of this chat runs: true (a record of this chat whose
// process runs), false (the folder was read, and there is none), or null
// (the folder is missing or cannot be read, or a server whose chat is not
// known runs, so it cannot tell). A record that cannot be read counts as no
// record. It writes nothing. An error of isAlive is thrown on.
export function chatServerRuns(dir, chat, { isAlive = processRuns } = {}) {
  if (typeof dir !== 'string' || dir === '' || typeof chat !== 'string' || chat === '') return null;
  let files;
  try {
    files = recordFiles(path.join(dir, STARTS_FOLDER));
  } catch {
    return null;
  }
  let unknown = false;
  for (const file of files) {
    const record = readRecord(file);
    if (!record || (record.chat !== null && record.chat !== chat)) continue;
    if (!isAlive(record.pid)) continue;
    if (record.chat === chat) return true;
    unknown = true;
  }
  return unknown ? null : false;
}
