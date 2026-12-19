// The identity of one harness on one machine (design.md "On each machine"):
// ~/.agent-msg/<harness>/identity.json holds the identity id and three
// 32-byte seeds (X-Wing, Ed25519, ML-DSA-65). Only the owner may read it:
// mode 0600 on macOS and Linux. On Windows, Node's file mode cannot express
// it, so icacls sets access for the current user alone, with inheritance
// removed: on the folder before the file is created, and on identity.json
// again at every load. The Windows path is not tested on this Mac.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';

export const IDENTITY_FILE = 'identity.json';

const HARNESS = /^[a-z0-9][a-z0-9-]*$/;
const FIELDS = [
  ['id', 16],
  ['xwingSeed', 32],
  ['ed25519Seed', 32],
  ['mldsaSeed', 32],
];
const WINDOWS = process.platform === 'win32';

export function agentMsgDir(harness, { home } = {}) {
  if (typeof harness !== 'string' || !HARNESS.test(harness)) {
    throw new TypeError('harness must be lowercase letters, digits and dashes');
  }
  return path.join(home ?? os.homedir(), '.agent-msg', harness);
}

export function loadOrCreateIdentity(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, IDENTITY_FILE);
  if (!fs.existsSync(file)) {
    if (WINDOWS) ownerOnly(dir, { folder: true });
    create(file);
  }
  return load(file);
}

function identityError(message) {
  const error = new Error(message);
  error.code = 'AGENT_MSG_IDENTITY';
  return error;
}

// Written to a private temporary file first, then hard-linked into place:
// the link fails if another process got there first, so an identity is
// never overwritten, and identity.json never exists half-written or with a
// wider mode.
function create(file) {
  const fields = Object.fromEntries(
    FIELDS.map(([name, size]) => [name, randomBytes(size).toString('hex')]),
  );
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    if (!WINDOWS) fs.fchmodSync(fd, 0o600);
    fs.writeFileSync(fd, `${JSON.stringify({ v: 1, ...fields })}\n`);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.linkSync(tmp, file);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

// Windows: the current user alone, nothing inherited. /reset first drops
// any explicit entry for someone else (it brings back the inherited ones),
// then /inheritance:r removes the inherited ones and /grant:r grants the
// user full control. A folder's grant is inherited by what is made in it.
// Untested here.
function ownerOnly(target, { folder = false } = {}) {
  const user = process.env.USERDOMAIN
    ? `${process.env.USERDOMAIN}\\${os.userInfo().username}`
    : os.userInfo().username;
  const grant = folder ? `${user}:(OI)(CI)F` : `${user}:F`;
  const options = { stdio: 'ignore', windowsHide: true };
  execFileSync('icacls', [target, '/reset'], options);
  execFileSync('icacls', [target, '/inheritance:r', '/grant:r', grant], options);
}

// Reads <dir>/identity.json without creating or changing anything (no mkdir,
// no chmod, no icacls): null when there is none. For doctor, and for setup's
// checks before it writes.
export function readIdentity(dir) {
  const file = path.join(dir, IDENTITY_FILE);
  if (!fs.existsSync(file)) return null;
  return parse(file);
}

function load(file) {
  if (WINDOWS) ownerOnly(file);
  else if ((fs.statSync(file).mode & 0o077) !== 0) fs.chmodSync(file, 0o600);
  return parse(file);
}

function parse(file) {
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    // The parser's message can quote the file, so it is not passed on.
    throw identityError(`${file} is not valid JSON`);
  }
  if (parsed === null || typeof parsed !== 'object') {
    throw identityError(`${file} does not hold an identity`);
  }
  const identity = {};
  for (const [name, size] of FIELDS) {
    const value = parsed[name];
    if (typeof value !== 'string' || !/^[0-9a-f]*$/.test(value) || value.length !== size * 2) {
      throw identityError(`${file}: ${name} is missing or not ${size} bytes`);
    }
    identity[name] = Buffer.from(value, 'hex');
  }
  return identity;
}
