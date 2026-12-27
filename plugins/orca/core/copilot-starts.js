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
// A record while it is written; renamed to <pid>.json when it is whole.
const PART = /^(\d+)\.json\.part$/;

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

// The pid in a file's name.
const namePid = (name) => Number((RECORD.exec(name) ?? PART.exec(name))[1]);

// Writes this server's record and removes the records and parts whose
// process (the pid in the file's name) no longer runs; a part whose writer
// runs stays. dir is Heyfleet's Copilot folder, which this never creates.
// When the record cannot be written, its part is removed and a record with
// no chat is written in its place where that can be, so that the readers
// cannot tell rather than see no server (review, 2026-12-27). true when the
// record was written. Never throws.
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
    for (const name of fs.readdirSync(folder)) {
      if (!RECORD.test(name) && !PART.test(name)) continue;
      const owner = namePid(name);
      if (owner === pid) continue;
      try {
        if (!isAlive(owner)) fs.rmSync(path.join(folder, name), { force: true });
      } catch {
        // kept: it is asked again at the next start
      }
    }
    const file = path.join(folder, `${pid}.json`);
    // Written whole, then renamed, so that a reader never sees half a record.
    const part = `${file}.part`;
    try {
      fs.writeFileSync(part, JSON.stringify({ chat: typeof chat === 'string' && chat !== '' ? chat : null, pid, startedAt: now }), { mode: 0o600 });
      fs.renameSync(part, file);
      return true;
    } catch {
      try {
        fs.rmSync(part, { force: true });
      } catch {
        // not a file of ours (a folder): left as it is
      }
      try {
        fs.writeFileSync(file, JSON.stringify({ chat: null, pid, startedAt: now }), { mode: 0o600 });
      } catch {
        // nothing more can be done here
      }
      return false;
    }
  } catch {
    return false;
  }
}

// Whether a tool server of this chat runs: true (a record of this chat whose
// process runs), false (the folder was read, and there is none), or null
// when it cannot tell: the folder is missing, cannot be read or cannot be
// written by this user (then a server could not have written its record), a
// server whose chat is not known runs, or the part of a writer that runs is
// there (judged by the pid in its name). A record that cannot be read counts
// as no record. It writes nothing. An error of isAlive is thrown on.
export function chatServerRuns(dir, chat, { isAlive = processRuns } = {}) {
  if (typeof dir !== 'string' || dir === '' || typeof chat !== 'string' || chat === '') return null;
  const folder = path.join(dir, STARTS_FOLDER);
  let names;
  try {
    names = fs.readdirSync(folder);
  } catch {
    return null;
  }
  let unknown = false;
  for (const name of names) {
    if (PART.test(name)) {
      if (isAlive(namePid(name))) unknown = true;
      continue;
    }
    if (!RECORD.test(name)) continue;
    const record = readRecord(path.join(folder, name));
    if (!record || (record.chat !== null && record.chat !== chat)) continue;
    if (!isAlive(record.pid)) continue;
    if (record.chat === chat) return true;
    unknown = true;
  }
  if (unknown) return null;
  try {
    fs.accessSync(folder, fs.constants.W_OK);
  } catch {
    return null;
  }
  return false;
}
