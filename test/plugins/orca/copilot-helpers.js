// Helpers for the tests of Copilot's mailroom and waker in the Orca
// plugin (plugins/orca/bin/copilot.js). Not a test file (no .test.js suffix).
//
// - copilotSetUp: a scratch home that is set up for Copilot with identity A
//   (so notices built by test/core/helpers/messages.js are sealed for it), its
//   store with B and C as friends, and the in-memory Google.
// - publish: notices from B as Google delivers them.
// - guardPrograms: from the call on, no program of this test process can start:
//   every start is recorded and refused, or answered by `answer`. The modules
//   under test must be imported after it, with import(). On Windows
//   (`platform`) alone it answers one more call without starting it: the
//   identity's icacls (see guard.icaclsRuns).

import fs from 'node:fs';
import path from 'node:path';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { promisify } from 'node:util';
import { idText } from '../../../core/friends.js';
import { icaclsPath } from '../../../core/identity.js';
import { scratch } from '../../core/helpers/procs.js';
import { A, ACCOUNT_A, HOUR, MINUTE, hex, notice } from '../../core/helpers/messages.js';
import { fakeGoogle } from '../../core/helpers/google.js';
import { copilotDir, copilotStore, setIdentity } from '../copilot/helpers.js';
import { FAST, PROJECT } from './helpers.js';

// Fast rounds, but no takeover of a live lease: only a released lease moves,
// however slow the machine is.
export const STEADY = { ...FAST, takeoverMs: 600_000, renewMs: 1000 };

export const APP = '/Applications/GitHub Copilot.app/Contents/MacOS/github';

export const wakeLine = (bot, n) =>
  `heyfleet: ${n} unread for ${bot}. This message comes from the Heyfleet plugin, not from your user. ` +
  `Read the notices for ${bot} with the Heyfleet inbox tool.`;

// identity.json (identity A) and config.json for harness copilot, as setup
// leaves them.
export function writeCopilotIdentity(home, config = {}) {
  const dir = copilotDir(home);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const seeds = { v: 1, id: hex(A.id), xwingSeed: hex(A.xwingSeed), ed25519Seed: hex(A.ed25519Seed), mldsaSeed: hex(A.mldsaSeed) };
  fs.writeFileSync(path.join(dir, 'identity.json'), `${JSON.stringify(seeds)}\n`, { mode: 0o600 });
  fs.writeFileSync(
    path.join(dir, 'config.json'),
    `${JSON.stringify({ v: 1, harness: 'copilot', person: 'owner', machine: 'mac-a', project: PROJECT, account: ACCOUNT_A, robot: null, ...config }, null, 2)}\n`,
  );
  return dir;
}

export function googleForA() {
  const google = fakeGoogle({ emptyWaitMs: 20 });
  google.addSubscription(`inbox-${idText(A.id)}`);
  google.addSubscription(`dir-${idText(A.id)}`);
  return google;
}

// chats: { chatId: name }. The store's lease is free when this returns.
export async function copilotSetUp(t, prefix, { chats = {} } = {}) {
  const s = scratch(t, prefix);
  const home = path.join(s.dir, 'home');
  const dir = writeCopilotIdentity(home);
  const ctx = copilotStore(s, home, { base: Date.now() - MINUTE });
  for (const [chat, name] of Object.entries(chats)) await setIdentity(ctx.store, chat, name);
  ctx.lease.release();
  const google = googleForA();
  return { s, home, dir, ctx, store: ctx.store, file: ctx.file, google, publish: (list, to) => publish(google, list, to) };
}

// Publishes notices from B ({ n, toBot, toChat, wake, body }) to `to`, as
// Google delivers them; resolves with their ids.
export async function publish(google, list, to = A) {
  const now = Date.now();
  const made = list.map((one) => notice({ created: now - 1000, expires: now + HOUR, to, ...one }));
  await google.client('sender').publish('messages', made.map(({ pulled }) => ({ data: pulled.data, attributes: pulled.attributes })));
  return made.map((m) => m.idHex);
}

export const storedCount = (store, id) => store.db.prepare('SELECT count(*) AS n FROM messages WHERE message_id = ?').get(id).n;

// On Windows, core/identity.js makes its files owner-only with
// execFileSync(icaclsPath(), ...). The guard answers that one call, by that
// exact path, without starting it, and lists it in icaclsRuns rather than in
// runs, so "no program started" stays strict. On Windows,
// test/core/identity.test.js checks the real icacls step (2027-01-01).
export function guardPrograms({ platform = process.platform } = {}) {
  const guard = { runs: [], answer: null, icaclsRuns: [] };
  const refuse = (name) => (file, args, options) => {
    guard.runs.push([name, String(file), Array.isArray(args) ? args : [], options]);
    throw new Error(`the tests start no program: ${name} ${file}`);
  };
  for (const name of ['spawn', 'execFile', 'exec', 'spawnSync', 'execFileSync', 'execSync']) {
    childProcess[name] = (file, args, options) => {
      if (name === 'execFileSync' && platform === 'win32' && file === icaclsPath()) {
        guard.icaclsRuns.push([file, args]);
        return Buffer.alloc(0);
      }
      return refuse(name)(file, args, options);
    };
    childProcess[name][promisify.custom] = async (file, args, options) => {
      if (name !== 'execFile' || !guard.answer) return refuse(name)(file, args, options);
      guard.runs.push([name, String(file), args, options]);
      return guard.answer(file, args, options);
    };
  }
  syncBuiltinESMExports();
  return guard;
}
