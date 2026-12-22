// Fakes for the tests of issue 12 (setup and doctor): a fake gcloud on a
// temporary PATH, fake `node` programs for Antigravity, and a fake Pub/Sub
// that keeps state in Google's shape and records every call with the client
// (makePubSub's arguments) that made it.
// Written from work/issue-12-setup/interface.md, not from core/setup.js.
// Not a test file (no .test.js suffix).

import fs from 'node:fs';
import path from 'node:path';
import util from 'node:util';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { PubSubError } from '../../../core/pubsub.js';
import { cardKeys } from '../../../core/directory.js';
import { friendCode } from '../../../core/friend-code.js';
import { idText } from '../../../core/friends.js';
import { scratch } from './procs.js';

export const SKIP = process.platform === 'win32' ? 'the fake gcloud and node are shebang scripts' : false;

export const OWNER = 'owner@example.com';
export const OTHER = 'other@example.com';
export const ROBOT = 'mac-mini-msg@example-project.iam.gserviceaccount.com';
export const DAY = 86_400_000;
export const ID26 = /^[a-z2-7]{26}$/;
export const CODE52 = /^[A-Z2-7]{52}$/;
export const HARNESS_NAMES = ['claude-code', 'codex', 'orca', 'antigravity', 'copilot'];
// The checks doctor names for a harness without a robot (interface "doctor").
export const PROJECT = 'example-project';
export const BASE_CHECKS = ['node', 'identity', 'config', 'gcloud', 'inbox', 'directory', 'card', 'mailroom'];

// Pieces of everything the fake gcloud prints that is not the account: none
// may ever show up in an output, a problem, an error or a returned value.
export const SECRETS = [
  'FAKE-access-token',
  'FAKE-id-sig',
  'ya29.',
  'FAKE-GCLOUD-STDERR',
  'LEAKED-in-stderr',
  'STDOUT-OF-A-FAILING-RUN',
];

// The fake gcloud. Its shebang is this Node's full path, so it runs whatever
// `node` the test puts on PATH. Each run appends its argv as one JSON line
// to $FAKE_GCLOUD_LOG and behaves per $FAKE_GCLOUD_CONTROL, read at each run:
//   account: what `config get-value account` prints ('' = signed out)
//   helper: 'ok' | 'fail'       config-helper for the account
//   impersonate: 'ok' | 'fail'  config-helper with --impersonate-service-account
// It always writes noise with a token-like string to stderr.
const FAKE_GCLOUD = [
  `#!${process.execPath}`,
  "const fs = process.getBuiltinModule('node:fs');",
  'const args = process.argv.slice(2);',
  "fs.appendFileSync(process.env.FAKE_GCLOUD_LOG, JSON.stringify(args) + '\\n');",
  "const control = JSON.parse(fs.readFileSync(process.env.FAKE_GCLOUD_CONTROL, 'utf8'));",
  "process.stderr.write('FAKE-GCLOUD-STDERR WARNING ya29.LEAKED-in-stderr-0123456789\\n');",
  "if (args[0] === 'config' && args[1] === 'get-value' && args[2] === 'account') {",
  "  if (control.account) process.stdout.write(control.account + '\\n');",
  "  else process.stderr.write('(unset)\\n');",
  '  process.exitCode = 0;',
  "} else if (args[0] === 'config' && args[1] === 'get-value' && args[2] === 'project') {",
  "  if (control.projectExit) {",
  "    process.stdout.write('STDOUT-OF-A-FAILING-RUN ya29.FAKE-access-token-failed\\n');",
  '    process.exitCode = 1;',
  "  } else if (control.project) {",
  "    process.stdout.write(control.project + '\\n');",
  '    process.exitCode = 0;',
  '  } else {',
  "    process.stderr.write('(unset)\\n');",
  '    process.exitCode = 0;',
  '  }',
  "} else if (args[0] === 'config' && args[1] === 'config-helper') {",
  "  const robot = args.some((a) => a.startsWith('--impersonate-service-account='));",
  "  const fail = control.helper === 'fail' || (robot && control.impersonate === 'fail');",
  '  if (fail) {',
  "    process.stdout.write('STDOUT-OF-A-FAILING-RUN ya29.FAKE-access-token-failed\\n');",
  '    process.exitCode = 1;',
  '  } else {',
  '    process.stdout.write(JSON.stringify({',
  "      configuration: { active_configuration: 'default' },",
  '      credential: {',
  "        access_token: 'ya29.FAKE-access-token-' + process.pid + '-abcdefghijklmnop',",
  "        id_token: 'eyJhbGciOiJSUzI1NiJ9.e30.FAKE-id-sig',",
  '        token_expiry: new Date(Date.now() + 3600000).toISOString(),',
  '      },',
  "    }) + '\\n');",
  '    process.exitCode = 0;',
  '  }',
  '} else {',
  "  process.stderr.write('fake gcloud: unexpected command\\n');",
  '  process.exitCode = 3;',
  '}',
  '',
].join('\n');

// ------------------------------------------------------------ fake Pub/Sub

const shape = (project, name, opts) => ({
  name: `projects/${project}/subscriptions/${name}`,
  topic: `projects/${project}/topics/${opts.topic}`,
  ...(opts.filter !== undefined ? { filter: opts.filter } : {}),
  pushConfig: {}, // Google returns this for a pull subscription
  state: 'ACTIVE',
  ackDeadlineSeconds: 60,
  messageRetentionDuration: '604800s',
  expirationPolicy: {},
});

export function fakeGoogle() {
  const subs = new Map(); // full name 'projects/<p>/subscriptions/<s>' -> Google's shape
  const missingTopics = new Set(); // full name 'projects/<p>/topics/<t>' absent in Google
  const full = (project, name) => `projects/${project}/subscriptions/${name}`;
  const topicFull = (project, name) => `projects/${project}/topics/${name}`;
  const calls = []; // { op, name, opts, client }; client = makePubSub's argument
  const published = []; // { topic, messages, client }
  const made = []; // every makePubSub argument
  const rules = []; // { op, prefix, code, times }
  const hidden = new Map(); // name -> how many more gets answer null (404)
  const conflicts = []; // { prefix, hiddenGets, change }
  let messageNo = 0;

  function failing(op, name) {
    for (const rule of rules) {
      if (rule.op !== op || rule.times <= 0) continue;
      if (rule.prefix !== undefined && !String(name).startsWith(rule.prefix)) continue;
      rule.times -= 1;
      return new PubSubError(rule.code, `${op} ${name}: HTTP 4xx ${rule.code}`);
    }
    return null;
  }

  function makePubSub(args) {
    const client = Object.freeze({ project: args?.project, account: args?.account, impersonate: args?.impersonate });
    made.push(client);
    const record = (op, name, opts) => calls.push({ op, name, opts, client });
    return {
      async getTopic(name) {
        record('getTopic', name);
        const error = failing('getTopic', name);
        if (error) throw error;
        const key = topicFull(client.project, name);
        if (missingTopics.has(key)) return null;
        return { name: key };
      },
      async getSubscription(name) {
        record('getSubscription', name);
        const error = failing('getSubscription', name);
        if (error) throw error;
        const left = hidden.get(name) ?? 0;
        if (left > 0) {
          hidden.set(name, left - 1);
          return null;
        }
        const sub = subs.get(full(client.project, name));
        return sub ? structuredClone(sub) : null;
      },
      async createSubscription(name, opts = {}) {
        record('createSubscription', name, { ...opts });
        const error = failing('createSubscription', name);
        if (error) throw error;
        const at = conflicts.findIndex((c) => name.startsWith(c.prefix));
        if (at >= 0) {
          // Someone else made it just now, and a GET keeps answering 404 for a while.
          const [conflict] = conflicts.splice(at, 1);
          const sub = shape(client.project, name, opts);
          for (const [key, value] of Object.entries(conflict.change ?? {})) {
            if (value === undefined) delete sub[key];
            else sub[key] = value;
          }
          subs.set(full(client.project, name), sub);
          hidden.set(name, conflict.hiddenGets);
          throw new PubSubError('ALREADY_EXISTS', `createSubscription ${name}: HTTP 409 ALREADY_EXISTS`, 409);
        }
        const key = full(client.project, name);
        if (missingTopics.has(topicFull(client.project, opts.topic))) {
          throw new PubSubError('NOT_FOUND', `createSubscription ${name}: HTTP 404 NOT_FOUND`, 404);
        }
        if (subs.has(key)) {
          throw new PubSubError('ALREADY_EXISTS', `createSubscription ${name}: HTTP 409 ALREADY_EXISTS`, 409);
        }
        subs.set(key, shape(client.project, name, opts));
        return structuredClone(subs.get(key));
      },
      async seek(name, time) {
        record('seek', name, { time });
        const error = failing('seek', name);
        if (error) throw error;
        if (!subs.has(full(client.project, name))) throw new PubSubError('NOT_FOUND', `seek ${name}: HTTP 404 NOT_FOUND`, 404);
        return {};
      },
      async publish(topic, messages) {
        record('publish', topic, { messages });
        const error = failing('publish', topic);
        if (error) throw error;
        published.push({ topic, messages, client });
        return messages.map(() => String(++messageNo));
      },
      async pull(name) {
        record('pull', name);
        return [];
      },
      async acknowledge(name) {
        record('acknowledge', name);
      },
    };
  }

  return {
    subs,
    calls,
    published,
    made,
    makePubSub,
    // Make the next `times` calls of op (on names starting with prefix) fail with code.
    fail(op, { prefix, code = 'UNAVAILABLE', times = Infinity } = {}) {
      rules.push({ op, prefix, code, times });
    },
    clearFailures() {
      rules.length = 0;
    },
    // The next n gets of name answer 404 (null).
    hide(name, n) {
      hidden.set(name, n);
    },
    // The next create of a name starting with prefix answers ALREADY_EXISTS;
    // the subscription is there (as created, then with `change` applied; a
    // value undefined deletes the field), but the next hiddenGets gets answer 404.
    conflictOnCreate(prefix, hiddenGets, change) {
      conflicts.push({ prefix, hiddenGets, change });
    },
    // The stored subscription, or undefined.
    get: (name, project = PROJECT) => subs.get(full(project, name)),
    // Delete a stored subscription (it expired).
    remove(name, project = PROJECT) {
      assert.ok(subs.delete(full(project, name)), `fake has no subscription ${name}`);
    },
    // Change a stored subscription; a value undefined deletes the field.
    patch(name, change, project = PROJECT) {
      const sub = subs.get(full(project, name));
      assert.ok(sub, `fake has no subscription ${name}`);
      for (const [key, value] of Object.entries(change)) {
        if (value === undefined) delete sub[key];
        else sub[key] = value;
      }
    },
    // Mark a topic as missing (getTopic answers null / 404, createSubscription throws NOT_FOUND).
    missingTopic(name, project = PROJECT) {
      missingTopics.add(topicFull(project, name));
    },
    // Restore a topic previously marked missing.
    addTopic(name, project = PROJECT) {
      missingTopics.delete(topicFull(project, name));
    },
    mark: () => calls.length,
    since: (mark) => calls.slice(mark),
    ops: (list, op) => list.filter((c) => c.op === op),
  };
}

// ------------------------------------------------------------ the world

// One test's world: a scratch folder (removed after the test) holding the
// home folder, a bin folder with the fake gcloud, an empty bin folder, and
// the fake Pub/Sub. deps() gives setup/doctor every dependency explicitly.
export function world(t) {
  const s = scratch(t, 'issue12-');
  const home = path.join(s.dir, 'home');
  const bin = path.join(s.dir, 'bin');
  const empty = path.join(s.dir, 'empty-bin');
  for (const dir of [home, bin, empty]) fs.mkdirSync(dir);
  fs.writeFileSync(path.join(bin, 'gcloud'), FAKE_GCLOUD);
  fs.chmodSync(path.join(bin, 'gcloud'), 0o755);
  const logFile = path.join(s.dir, 'gcloud-runs.log');
  const controlFile = path.join(s.dir, 'gcloud-control.json');
  const setGcloud = (control = {}) =>
    fs.writeFileSync(controlFile, JSON.stringify({ account: OWNER, project: PROJECT, helper: 'ok', impersonate: 'ok', ...control }));
  setGcloud();
  const env = { PATH: bin, FAKE_GCLOUD_LOG: logFile, FAKE_GCLOUD_CONTROL: controlFile };
  const gcloudRuns = () =>
    fs.existsSync(logFile)
      ? fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))
      : [];
  const google = fakeGoogle();
  const sleeps = [];
  const T = Date.now();
  const deps = (extra = {}) => ({
    home,
    env,
    gcloud: 'gcloud',
    codexPaths: [],
    makePubSub: google.makePubSub,
    nodeVersion: '26.11.1',
    username: 'owner',
    hostname: 'mac-mini.local',
    now: () => T,
    sleep: async (ms) => {
      sleeps.push(ms);
      await new Promise((resolve) => setImmediate(resolve));
    },
    existsWaitMs: 200,
    existsPollMs: 10,
    leaseWaitMs: 50,
    leasePollMs: 10,
    ...extra,
  });
  const dir = (harness) => path.join(home, '.agent-msg', harness);
  // A folder holding a `node` that prints `version` for --version.
  const fakeNode = (name, version) => {
    const folder = path.join(s.dir, name);
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder, 'node'), `#!/bin/sh\necho ${version}\n`);
    fs.chmodSync(path.join(folder, 'node'), 0o755);
    return folder;
  };
  return { s, home, bin, empty, env, setGcloud, gcloudRuns, google, sleeps, T, deps, dir, fakeNode };
}

// Writes the mailroom lease row of store.db directly, as a mailroom that
// crashed would leave it: a holder and its last heartbeat (ms).
export function setLeaseRow(file, { holder, heartbeat }) {
  const db = new DatabaseSync(file);
  try {
    db.prepare('UPDATE lease SET holder = ?, generation = generation + 1, heartbeat = ? WHERE one = 1').run(holder, heartbeat);
  } finally {
    db.close();
  }
}

export const isGetValue = (argv) => argv[0] === 'config' && argv[1] === 'get-value' && argv[2] === 'account';
export const isGetProject = (argv) => argv[0] === 'config' && argv[1] === 'get-value' && argv[2] === 'project';
export const isConfigHelper = (argv) => argv[0] === 'config' && argv[1] === 'config-helper';

// ------------------------------------------------------------ expectations by hand

// The identity in <dir>/identity.json, its id text and friend code, computed
// here from the file (cardKeys and friendCode are not under test).
export function identityFromFile(dir) {
  const json = JSON.parse(fs.readFileSync(path.join(dir, 'identity.json'), 'utf8'));
  const identity = {
    id: Buffer.from(json.id, 'hex'),
    xwingSeed: Buffer.from(json.xwingSeed, 'hex'),
    ed25519Seed: Buffer.from(json.ed25519Seed, 'hex'),
    mldsaSeed: Buffer.from(json.mldsaSeed, 'hex'),
  };
  const keys = cardKeys(identity);
  const seeds = [json.xwingSeed, json.ed25519Seed, json.mldsaSeed];
  // Each seed as hex (either case) and as base64.
  const seedForms = seeds.flatMap((hex) => [hex, hex.toUpperCase(), Buffer.from(hex, 'hex').toString('base64')]);
  return { identity, keys, id: idText(identity.id), code: friendCode({ id: identity.id, ...keys }), seedForms };
}

// Every file and folder under root: relative path -> { type, mode, bytes }.
// skipSqliteSidecars leaves out store.db-wal and store.db-shm, SQLite's own
// side files, which a read-only open of a WAL database can make.
export function snapshot(root, { skipSqliteSidecars = false } = {}) {
  const out = {};
  if (!fs.existsSync(root)) return out;
  const walk = (dir) => {
    for (const name of fs.readdirSync(dir).sort()) {
      if (skipSqliteSidecars && /\.db-(wal|shm)$/.test(name)) continue;
      const full = path.join(dir, name);
      const st = fs.lstatSync(full);
      const rel = path.relative(root, full);
      if (st.isDirectory()) {
        out[rel] = { type: 'dir', mode: st.mode & 0o777 };
        walk(full);
      } else {
        out[rel] = { type: 'file', mode: st.mode & 0o777, bytes: fs.readFileSync(full).toString('base64') };
      }
    }
  };
  walk(root);
  return out;
}

export const modeOf = (file) => fs.statSync(file).mode & 0o777;

export function assertNoSecrets(text, what, extra = []) {
  const s = String(text);
  for (const secret of [...SECRETS, ...extra]) {
    assert.ok(!s.includes(secret), `${what} carries something it must not (${secret.slice(0, 12)}...)`);
  }
}

// Text of a value as deep as it goes: results, errors with stack and cause.
export const deepText = (value) =>
  value instanceof Error
    ? [value.message, value.stack, util.inspect(value, { depth: 10, showHidden: true })].join('\n')
    : JSON.stringify(value) + '\n' + util.inspect(value, { depth: 10 });

// Records everything written to stdout, stderr and console while fn runs.
export async function captureOutput(fn) {
  const chunks = [];
  const record = (c) => chunks.push(typeof c === 'string' ? c : Buffer.from(c).toString());
  const outWrite = process.stdout.write;
  const errWrite = process.stderr.write;
  const methods = ['log', 'info', 'warn', 'error', 'debug', 'trace', 'dir'];
  const saved = Object.fromEntries(methods.map((m) => [m, console[m]]));
  process.stdout.write = function (c, ...rest) {
    record(c);
    return outWrite.call(process.stdout, c, ...rest);
  };
  process.stderr.write = function (c, ...rest) {
    record(c);
    return errWrite.call(process.stderr, c, ...rest);
  };
  for (const m of methods) console[m] = (...a) => chunks.push(util.format(...a));
  let result;
  let error;
  try {
    result = await fn();
  } catch (e) {
    error = e;
  } finally {
    process.stdout.write = outWrite;
    process.stderr.write = errWrite;
    for (const m of methods) console[m] = saved[m];
  }
  return { result, error, written: chunks.join('') };
}

// A writable stand-in for stdout/stderr that keeps what is written.
export function sink() {
  const chunks = [];
  return {
    write(chunk) {
      chunks.push(String(chunk));
      return true;
    },
    get text() {
      return chunks.join('');
    },
    get lines() {
      return chunks.join('').split('\n');
    },
  };
}
