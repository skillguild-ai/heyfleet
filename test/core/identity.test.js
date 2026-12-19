// Tests for issue #9.1, identity.json with owner-only access.
// Spec: design.md "On each machine": `~/.agent-msg/<harness>/` built with
//   path.join; `identity.json` holds the identity id and the three seeds,
//   mode 0600 on macOS and Linux, a user-only access rule on Windows.
// specs/identity-and-friends/spec.md "Private keys stay inside the mailroom's
//   code": no error message prints a private key.
// Interface: work/issue-9-store/interface.md, core/identity.js.
// Windows (icacls) is not tested here: the mode checks are skipped on win32.
// Not tested: that the file is never briefly wider than 0600 while it is
// being created. A window that short cannot be observed reliably from a test.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { agentMsgDir, loadOrCreateIdentity, IDENTITY_FILE } from '../../core/identity.js';
import { scratch } from './helpers/procs.js';

const isWindows = process.platform === 'win32';
const WINDOWS_NOTE = 'Windows uses an icacls rule for the user alone; untested here';
const mode = (p) => {
  assert.ok(fs.existsSync(p), `${p} exists`);
  return fs.statSync(p).mode & 0o777;
};
const hex = (b) => Buffer.from(b).toString('hex');
const asHex = (ident) => ({
  id: hex(ident.id),
  xwingSeed: hex(ident.xwingSeed),
  ed25519Seed: hex(ident.ed25519Seed),
  mldsaSeed: hex(ident.mldsaSeed),
});

function assertIdentityShape(ident) {
  assert.ok(ident && typeof ident === 'object', 'loadOrCreateIdentity returns an object');
  assert.ok(Buffer.isBuffer(ident.id), 'id is a Buffer');
  assert.equal(ident.id.length, 16, 'id is 16 bytes');
  for (const k of ['xwingSeed', 'ed25519Seed', 'mldsaSeed']) {
    assert.ok(Buffer.isBuffer(ident[k]), `${k} is a Buffer`);
    assert.equal(ident[k].length, 32, `${k} is 32 bytes`);
  }
}

// A thrown error must be code AGENT_MSG_IDENTITY and must not carry any piece
// of the file or any seed.
function assertIdentityError(fn, fileContent, secrets = []) {
  let caught;
  try {
    fn();
  } catch (e) {
    caught = e;
  }
  assert.ok(caught instanceof Error, 'throws an Error');
  assert.equal(caught.code, 'AGENT_MSG_IDENTITY');
  const text = `${caught.message}\n${caught.stack ?? ''}`;
  const content = String(fileContent);
  for (let i = 0; i + 16 <= content.length; i += 8) {
    const piece = content.slice(i, i + 16);
    assert.ok(!text.includes(piece), `error text must not contain file content: ${JSON.stringify(piece)}`);
  }
  for (const s of secrets) {
    for (const enc of ['hex', 'base64', 'base64url']) {
      assert.ok(!text.includes(s.toString(enc)), `error text must not contain a seed (${enc})`);
    }
  }
}

// ---- agentMsgDir ----

// design.md "On each machine": `~/.agent-msg/<harness>/` built with path.join.
test('agentMsgDir puts each harness under <home>/.agent-msg/<harness>', (t) => {
  const s = scratch(t);
  for (const harness of ['claude-code', 'codex', 'orca']) {
    assert.equal(agentMsgDir(harness, { home: s.dir }), path.join(s.dir, '.agent-msg', harness));
  }
});

// interface: home defaults to os.homedir().
test('agentMsgDir defaults home to the user home folder', () => {
  assert.equal(agentMsgDir('codex'), path.join(os.homedir(), '.agent-msg', 'codex'));
});

// interface: agentMsgDir "Creates nothing".
test('agentMsgDir creates no folder', (t) => {
  const s = scratch(t);
  const dir = agentMsgDir('codex', { home: s.dir });
  assert.equal(dir, path.join(s.dir, '.agent-msg', 'codex'));
  assert.equal(fs.existsSync(path.join(s.dir, '.agent-msg')), false);
});

// interface: harness must match /^[a-z0-9][a-z0-9-]*$/, else TypeError.
test('agentMsgDir rejects harness names that are not lowercase words', (t) => {
  const s = scratch(t);
  for (const bad of ['', '.', '..', 'a/b', 'a\\b', '../codex', 'Codex', 'CODEX', '-codex', 'co dex', 'codex/', 'co.dex']) {
    assert.throws(() => agentMsgDir(bad, { home: s.dir }), TypeError, `harness ${JSON.stringify(bad)} must be refused`);
  }
});

// ---- loadOrCreateIdentity: creation ----

// interface: first call returns a random id (16 bytes) and three random seeds (32 bytes).
test('first call creates an identity: id of 16 bytes and three seeds of 32 bytes', (t) => {
  const s = scratch(t);
  const ident = loadOrCreateIdentity(path.join(s.dir, 'codex'));
  assertIdentityShape(ident);
});

// interface: creates dir and parents; writes identity.json.
test('first call creates the folder, its parents, and identity.json', (t) => {
  const s = scratch(t);
  const dir = path.join(s.dir, 'home', '.agent-msg', 'codex');
  loadOrCreateIdentity(dir);
  assert.equal(IDENTITY_FILE, 'identity.json');
  assert.ok(fs.existsSync(dir) && fs.statSync(dir).isDirectory(), 'folder created');
  const file = path.join(dir, 'identity.json');
  assert.ok(fs.existsSync(file) && fs.statSync(file).isFile(), 'identity.json created');
  JSON.parse(fs.readFileSync(path.join(dir, 'identity.json'), 'utf8')); // it is JSON
});

// interface: "random id and three random seeds".
test('two new identities differ, and the three seeds of one identity differ', (t) => {
  const s = scratch(t);
  const a = loadOrCreateIdentity(path.join(s.dir, 'a'));
  const b = loadOrCreateIdentity(path.join(s.dir, 'b'));
  assertIdentityShape(a);
  assertIdentityShape(b);
  for (const k of ['id', 'xwingSeed', 'ed25519Seed', 'mldsaSeed']) {
    assert.notEqual(hex(a[k]), hex(b[k]), `${k} must be random`);
  }
  assert.notEqual(hex(a.xwingSeed), hex(a.ed25519Seed));
  assert.notEqual(hex(a.xwingSeed), hex(a.mldsaSeed));
  assert.notEqual(hex(a.ed25519Seed), hex(a.mldsaSeed));
});

// issue 9.1 / design.md: identity.json mode 0600 on macOS and Linux.
test('identity.json is owner-only (0600)', { skip: isWindows && WINDOWS_NOTE }, (t) => {
  const s = scratch(t);
  const dir = path.join(s.dir, 'codex');
  loadOrCreateIdentity(dir);
  assert.equal(mode(path.join(dir, 'identity.json')).toString(8), '600');
});

// interface: a directory it creates gets mode 0700.
test('folders it creates are owner-only (0700)', { skip: isWindows && WINDOWS_NOTE }, (t) => {
  const s = scratch(t);
  const parent = path.join(s.dir, 'home');
  const dir = path.join(parent, '.agent-msg', 'codex');
  loadOrCreateIdentity(dir);
  assert.equal(mode(dir).toString(8), '700', 'the identity folder');
  assert.equal(mode(path.join(parent, '.agent-msg')).toString(8), '700', 'a parent it created');
  assert.equal(mode(parent).toString(8), '700', 'the top parent it created');
});

// ---- loadOrCreateIdentity: reload ----

// interface: later calls return exactly the same values.
test('a second call in the same process returns the same identity', (t) => {
  const s = scratch(t);
  const dir = path.join(s.dir, 'codex');
  const first = loadOrCreateIdentity(dir);
  assertIdentityShape(first);
  const before = fs.readFileSync(path.join(dir, 'identity.json'));
  const second = loadOrCreateIdentity(dir);
  assertIdentityShape(second);
  assert.deepEqual(asHex(second), asHex(first));
  assert.deepEqual(fs.readFileSync(path.join(dir, 'identity.json')), before, 'the file is not rewritten');
});

// interface: later calls from another process return the same values.
test('another process loads the same identity', async (t) => {
  const s = scratch(t);
  const dir = path.join(s.dir, 'codex');
  const mine = loadOrCreateIdentity(dir);
  assertIdentityShape(mine);
  const child = await s.identityChild(dir);
  const reply = await child.request('go');
  assert.equal(reply.ok, true, `child failed: ${JSON.stringify(reply.error)}`);
  assert.deepEqual(reply.identity, asHex(mine));
});

// interface: two processes creating at once on an empty dir get the same
// identity; one file, never overwritten.
test('processes creating the identity at the same moment all end with one identity', async (t) => {
  const s = scratch(t);
  const dir = path.join(s.dir, 'home', '.agent-msg', 'codex');
  const children = await Promise.all([1, 2, 3, 4].map(() => s.identityChild(dir)));
  const at = Date.now() + 300;
  const replies = await Promise.all(children.map((c) => c.request('go', { at })));
  for (const r of replies) assert.equal(r.ok, true, `a child failed: ${JSON.stringify(r.error)}`);
  const first = replies[0].identity;
  assert.ok(first && first.id && first.id.length === 32, 'child returned an identity');
  for (const r of replies) assert.deepEqual(r.identity, first, 'every process got the same identity');
  assert.deepEqual(asHex(loadOrCreateIdentity(dir)), first, 'the file holds that identity');
  assert.deepEqual(fs.readdirSync(dir), ['identity.json'], 'one file, no leftovers');
});

// interface: an existing identity.json with group/other access is tightened to 0600 on load.
test('a 0644 identity.json is tightened to 0600 on load, same identity', { skip: isWindows && WINDOWS_NOTE }, (t) => {
  const s = scratch(t);
  const dir = path.join(s.dir, 'codex');
  const file = path.join(dir, 'identity.json');
  const first = loadOrCreateIdentity(dir);
  assertIdentityShape(first);
  fs.chmodSync(file, 0o644);
  assert.equal(mode(file).toString(8), '644', 'setup: file widened');
  const again = loadOrCreateIdentity(dir);
  assert.equal(mode(file).toString(8), '600');
  assert.deepEqual(asHex(again), asHex(first));
});

// ---- loadOrCreateIdentity: corrupt files ----

// interface: not JSON -> AGENT_MSG_IDENTITY, file left exactly as it was, no content in the message.
test('a file that is not JSON throws AGENT_MSG_IDENTITY and is left unchanged', (t) => {
  const s = scratch(t);
  const dir = path.join(s.dir, 'codex');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'identity.json');
  const content = 'this-is-not-json SECRETMARKER-7f3a9c1e5b {{{';
  fs.writeFileSync(file, content, { mode: 0o600 });
  assertIdentityError(() => loadOrCreateIdentity(dir), content);
  assert.equal(fs.readFileSync(file, 'utf8'), content, 'file left byte for byte');
  assert.deepEqual(fs.readdirSync(dir), ['identity.json'], 'no new identity written beside it');
});

// interface: JSON missing a field -> AGENT_MSG_IDENTITY, unchanged.
test('JSON without the identity fields throws AGENT_MSG_IDENTITY and is left unchanged', (t) => {
  const s = scratch(t);
  const dir = path.join(s.dir, 'codex');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'identity.json');
  for (const content of ['{}', '{"note":"SECRETMARKER-2b8d4e6f0a1c"}', '[]', 'null']) {
    fs.writeFileSync(file, content, { mode: 0o600 });
    assertIdentityError(() => loadOrCreateIdentity(dir), content);
    assert.equal(fs.readFileSync(file, 'utf8'), content, `file ${content} left byte for byte`);
  }
});

// interface: incomplete file -> AGENT_MSG_IDENTITY, unchanged, no seed in the message.
test('a cut-off identity.json throws AGENT_MSG_IDENTITY without leaking a seed', (t) => {
  const s = scratch(t);
  const dir = path.join(s.dir, 'codex');
  const file = path.join(dir, 'identity.json');
  const ident = loadOrCreateIdentity(dir);
  assertIdentityShape(ident);
  const full = fs.readFileSync(file, 'utf8');
  const cut = full.slice(0, Math.floor(full.length / 2));
  fs.writeFileSync(file, cut);
  assertIdentityError(() => loadOrCreateIdentity(dir), cut, [ident.id, ident.xwingSeed, ident.ed25519Seed, ident.mldsaSeed]);
  assert.equal(fs.readFileSync(file, 'utf8'), cut, 'file left byte for byte');
});

// interface: a field of the wrong length -> AGENT_MSG_IDENTITY, unchanged.
// The file layout is internal, so this finds the seed in the file by its
// hex, base64 or base64url form and shortens it by one byte in the same form.
test('a seed of the wrong length throws AGENT_MSG_IDENTITY and is left unchanged', (t) => {
  const s = scratch(t);
  const dir = path.join(s.dir, 'codex');
  const file = path.join(dir, 'identity.json');
  const ident = loadOrCreateIdentity(dir);
  assertIdentityShape(ident);
  const full = fs.readFileSync(file, 'utf8');
  const enc = ['hex', 'base64', 'base64url'].find((e) => full.includes(ident.xwingSeed.toString(e)));
  if (!enc) {
    t.skip('the X-Wing seed is not stored as hex, base64 or base64url; cannot shorten it without knowing the layout');
    return;
  }
  const broken = full.replace(ident.xwingSeed.toString(enc), ident.xwingSeed.subarray(0, 31).toString(enc));
  fs.writeFileSync(file, broken);
  assertIdentityError(() => loadOrCreateIdentity(dir), broken, [ident.id, ident.xwingSeed, ident.ed25519Seed, ident.mldsaSeed]);
  assert.equal(fs.readFileSync(file, 'utf8'), broken, 'file left byte for byte');
});

// ---- Windows access rules (review of PR 25, finding 5) ----
// Interface "Changes after the review round", item 5. These run only on
// Windows, when the Windows job is started by hand; on macOS and Linux they
// are skipped. They read `icacls <path>`, whose output is the path, then one
// entry per line, NAME:(flags), then a blank line and a summary line.

const WINDOWS_ONLY = !isWindows && 'Windows only: runs when the Windows job is started by hand';

function parseIcacls(out, p) {
  const entries = [];
  for (const raw of out.split(/\r?\n/)) {
    let line = raw.startsWith(p) ? raw.slice(p.length) : raw;
    line = line.trim();
    if (!line) {
      if (entries.length > 0) break; // a blank line ends the entries; the summary follows
      continue;
    }
    const m = /^(.*?):((?:\([^)]*\))+)$/.exec(line);
    assert.ok(m, `could not read icacls line: ${JSON.stringify(raw)}`);
    entries.push({ name: m[1], flags: m[2] });
  }
  return entries;
}

function icaclsEntries(p) {
  const out = execFileSync('icacls', [p], { encoding: 'utf8' });
  const entries = parseIcacls(out, p);
  assert.ok(entries.length > 0, `icacls listed no entries for ${p}:\n${out}`);
  return entries;
}

function assertOwnerOnly(p) {
  const me = execFileSync('whoami', { encoding: 'utf8' }).trim().toLowerCase();
  for (const { name, flags } of icaclsEntries(p)) {
    assert.equal(name.toLowerCase(), me, `${p}: only the current user is listed (found ${name}:${flags})`);
    assert.ok(!flags.includes('(I)'), `${p}: no inherited entry (found ${name}:${flags})`);
  }
}

// interface item 5: the identity folder and identity.json list the current user alone, none inherited.
test('Windows: a new identity folder and identity.json are for the current user alone', { skip: WINDOWS_ONLY }, (t) => {
  const s = scratch(t);
  const dir = path.join(s.dir, 'home', '.agent-msg', 'codex');
  assertIdentityShape(loadOrCreateIdentity(dir));
  assertOwnerOnly(dir);
  assertOwnerOnly(path.join(dir, 'identity.json'));
});

// interface item 5: an explicit grant to Everyone is removed on load, and the same identity loads.
test('Windows: identity.json readable by Everyone is made owner-only on load', { skip: WINDOWS_ONLY }, (t) => {
  const s = scratch(t);
  const dir = path.join(s.dir, 'codex');
  const file = path.join(dir, 'identity.json');
  const first = loadOrCreateIdentity(dir);
  assertIdentityShape(first);
  execFileSync('icacls', [file, '/grant', '*S-1-1-0:R']);
  const me = execFileSync('whoami', { encoding: 'utf8' }).trim().toLowerCase();
  assert.ok(icaclsEntries(file).some((e) => e.name.toLowerCase() !== me), 'setup: another entry was added');
  const again = loadOrCreateIdentity(dir);
  assert.deepEqual(asHex(again), asHex(first));
  assertOwnerOnly(file);
});
