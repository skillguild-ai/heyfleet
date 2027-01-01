// The identity of one harness on one machine (docs/design.md "On each machine"):
// ~/.heyfleet/<harness>/identity.json holds the identity id and three
// 32-byte seeds (X-Wing, Ed25519, ML-DSA-65), plus after a key rotation
// `previous: { xwingSeed, rotatedAt }` for opening in-flight mail only (no
// old signing seeds stay on disk). Only the owner may read it: mode 0600 on
// macOS and Linux. On Windows, Node's file mode cannot express it, so icacls
// sets access for the current user alone, with inheritance removed: on the
// folder before the file is created, and on identity.json again at every load.
// The Windows path is not tested on this Mac.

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

export function heyfleetDir(harness, { home } = {}) {
  if (typeof harness !== 'string' || !HARNESS.test(harness)) {
    throw new TypeError('harness must be lowercase letters, digits and dashes');
  }
  return path.join(home ?? os.homedir(), '.heyfleet', harness);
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
  error.code = 'HEYFLEET_IDENTITY';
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

// Windows' icacls, by its full path under %SystemRoot%\System32. A bare name
// is looked up in the current folder before PATH, so an icacls.exe there
// would run instead, and a PATH without System32 finds none (2027-01-01).
// Windows matches the variable's name without regard to case; a value that is
// not a full drive path falls back to C:\Windows.
const DRIVE_PATH = /^[A-Za-z]:[\\/]/;

export function icaclsPath(env = process.env) {
  const name = Object.keys(env).find((key) => key.toUpperCase() === 'SYSTEMROOT' && DRIVE_PATH.test(env[key]));
  return path.win32.join(name ? env[name] : 'C:\\Windows', 'System32', 'icacls.exe');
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
  const icacls = icaclsPath();
  execFileSync(icacls, [target, '/reset'], options);
  execFileSync(icacls, [target, '/inheritance:r', '/grant:r', grant], options);
}

// Atomically replaces `file` via a private temporary file + rename so it is
// never half-written and stays owner-only.
function writeAtomic(file, object) {
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    if (!WINDOWS) fs.fchmodSync(fd, 0o600);
    fs.writeFileSync(fd, `${JSON.stringify(object)}\n`);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    if (WINDOWS) ownerOnly(tmp);
    fs.renameSync(tmp, file);
    if (WINDOWS) ownerOnly(file);
  } catch (error) {
    fs.rmSync(tmp, { force: true });
    throw error;
  }
}

const NEXT_IDENTITY_FILE = 'identity.next.json';

export function prepareRotation(dir, { now = Date.now() } = {}) {
  if (!Number.isSafeInteger(now) || now < 0) {
    throw new TypeError('now must be a non-negative safe integer');
  }
  const file = path.join(dir, IDENTITY_FILE);
  if (!fs.existsSync(file)) throw identityError(`${file} does not exist`);
  const previous = load(file);
  const next = {
    v: 1,
    id: previous.id.toString('hex'),
    xwingSeed: randomBytes(32).toString('hex'),
    ed25519Seed: randomBytes(32).toString('hex'),
    mldsaSeed: randomBytes(32).toString('hex'),
    previous: {
      xwingSeed: previous.xwingSeed.toString('hex'),
      rotatedAt: now,
    },
  };
  const nextFile = path.join(dir, NEXT_IDENTITY_FILE);
  writeAtomic(nextFile, next);
  return { previous, current: parse(nextFile), nextFile };
}

export function finishRotation(dir) {
  const file = path.join(dir, IDENTITY_FILE);
  const nextFile = path.join(dir, NEXT_IDENTITY_FILE);
  if (!fs.existsSync(nextFile)) throw identityError(`${nextFile} does not exist`);
  // Validate staged file before replacing identity.json.
  parse(nextFile);
  fs.renameSync(nextFile, file);
  if (WINDOWS) ownerOnly(file);
  return parse(file);
}

export function rotateIdentity(dir, { now = Date.now() } = {}) {
  const { previous } = prepareRotation(dir, { now });
  const current = finishRotation(dir);
  return { previous, current };
}

export function identityReader(dir) {
  const file = path.join(dir, IDENTITY_FILE);
  let cached = null;
  let tag = null;
  return function readCurrentIdentity() {
    const st = fs.statSync(file, { throwIfNoEntry: false });
    if (!st) throw identityError(`${file} does not exist`);
    const nextTag = `${st.ino}:${st.mtimeMs}:${st.ctimeMs}:${st.size}`;
    if (cached && tag === nextTag) return cached;
    cached = parse(file);
    tag = nextTag;
    return cached;
  };
}

export function resolveIdentity(identity) {
  return typeof identity === 'function' ? identity() : identity;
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
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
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
  if (parsed.previous === undefined || parsed.previous === null) {
    identity.previous = null;
  } else {
    const prev = parsed.previous;
    if (typeof prev !== 'object' || Array.isArray(prev)) {
      throw identityError(`${file}: previous is invalid`);
    }
    const seed = prev.xwingSeed;
    if (typeof seed !== 'string' || !/^[0-9a-f]*$/.test(seed) || seed.length !== 64) {
      throw identityError(`${file}: previous.xwingSeed is missing or not 32 bytes`);
    }
    if (!Number.isSafeInteger(prev.rotatedAt) || prev.rotatedAt < 0) {
      throw identityError(`${file}: previous.rotatedAt is invalid`);
    }
    identity.previous = { xwingSeed: Buffer.from(seed, 'hex'), rotatedAt: prev.rotatedAt };
  }
  return identity;
}
