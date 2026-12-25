#!/usr/bin/env node
// The heyfleet command: `heyfleet setup --harness <h>`,
// `heyfleet doctor [--harness <h>]`, `heyfleet rotate --harness <h>`,
// `heyfleet connect`, which setup offers at its end, `heyfleet allow`, and
// `heyfleet log`.
// The work is in core/setup.js, core/rotate.js, core/connect.js, core/allow.js
// and core/log.js; this file reads the arguments and prints. Exit codes: 0 ok,
// 1 problems, 2 usage.

import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { HARNESSES, STORE_FILE, readConfig, setup, doctor } from './setup.js';
import { heyfleetDir, readIdentity } from './identity.js';
import { idText } from './friends.js';
import { inTransaction, openStore } from './store.js';
import { isName } from './chats.js';
import { APP_NAMES, allow, decidedKey, friendsAt, inAgentSession, listAllowed, takeBack } from './allow.js';
import { MESSAGES_TOPIC, DIRECTORY_TOPIC } from './pubsub.js';
import { rotate } from './rotate.js';
import { connect, pairsToConnect } from './connect.js';
import { formatEntryDetail, formatLogList, parseDate, readLog } from './log.js';
import { localTime } from './sent.js';

const USAGE = `usage:
  heyfleet setup --harness <${HARNESSES.join('|')}>
                  [--person <p>] [--machine <m>] [--account <email>]
                  [--robot <email>] [--project <id>] [--fallback <name>]
                  [--messages-topic <name>] [--directory-topic <name>]
  heyfleet doctor [--harness <${HARNESSES.join('|')}>]
  heyfleet rotate --harness <${HARNESSES.join('|')}>
  heyfleet connect
  heyfleet allow [<person/machine/app> --to <app>[/<name>] [--remove]]
  heyfleet log [--from <address>] [--to <address>] [--since <date>] [--until <date>]
  heyfleet log <id>
`;

const CONNECT_QUESTION = 'Connect your agent apps on this computer, so they can message each other? [Y/n] ';

const SETUP_OPTIONS = [
  'harness',
  'person',
  'machine',
  'account',
  'robot',
  'project',
  'fallback',
  'messages-topic',
  'directory-topic',
];
const DOCTOR_OPTIONS = ['harness'];
const ROTATE_OPTIONS = ['harness'];
const CONNECT_OPTIONS = [];
const ALLOW_OPTIONS = ['to', 'remove'];
const LOG_OPTIONS = ['from', 'to', 'since', 'until'];

function parse(argv) {
  const { values, positionals, tokens } = parseArgs({
    args: argv,
    options: {
      ...Object.fromEntries([...SETUP_OPTIONS, 'from', 'to', 'since', 'until'].map((name) => [name, { type: 'string' }])),
      remove: { type: 'boolean' },
    },
    allowPositionals: true,
    strict: true,
    tokens: true,
  });
  // Each option once: parseArgs would keep the last of two silently.
  const seen = new Set();
  for (const token of tokens) {
    if (token.kind !== 'option') continue;
    if (seen.has(token.name)) return null;
    seen.add(token.name);
  }
  const [command, arg, ...more] = positionals;
  if (more.length > 0 || (arg !== undefined && command !== 'allow' && command !== 'log')) return null;
  const allowed =
    command === 'setup'
      ? SETUP_OPTIONS
      : command === 'doctor'
        ? DOCTOR_OPTIONS
        : command === 'rotate'
          ? ROTATE_OPTIONS
          : command === 'connect'
            ? CONNECT_OPTIONS
            : command === 'allow'
              ? ALLOW_OPTIONS
              : command === 'log'
                ? LOG_OPTIONS
                : null;
  if (!allowed) return null;
  if (Object.keys(values).some((name) => !allowed.includes(name))) return null;
  if ((command === 'setup' || command === 'rotate') && values.harness === undefined) return null;
  if (values.harness !== undefined && !HARNESSES.includes(values.harness)) return null;
  if (command === 'allow') {
    if ((arg === undefined) !== (values.to === undefined) || (values.remove && values.to === undefined)) return null;
    return { command, values: { ...values, sender: arg } };
  }
  if (command === 'log') {
    if (arg !== undefined && Object.keys(values).length > 0) return null;
    return { command, values: { ...values, id: arg } };
  }
  // Kebab-case flags reach setup in camelCase.
  const {
    'messages-topic': messagesTopic,
    'directory-topic': directoryTopic,
    ...rest
  } = values;
  return {
    command,
    values: {
      ...rest,
      ...(messagesTopic !== undefined ? { messagesTopic } : {}),
      ...(directoryTopic !== undefined ? { directoryTopic } : {}),
    },
  };
}

export async function main(argv, deps = {}) {
  const { stdin = process.stdin, stdout = process.stdout, stderr = process.stderr, ...options } = deps;
  const say = (line = '') => stdout.write(`${line}\n`);
  let parsed = null;
  try {
    parsed = parse(argv);
  } catch {
    parsed = null;
  }
  if (!parsed) {
    stderr.write(USAGE);
    return 2;
  }
  const { command, values } = parsed;
  try {
    if (command === 'setup') return await runSetup(values, options, { stdin, stdout, stderr, say });
    if (command === 'doctor') return await runDoctor(values, options, say);
    if (command === 'connect') return await runConnect(options, { stdin, stdout, stderr, say });
    if (command === 'allow') return await runAllow(values, options, { stdin, stdout, stderr, say });
    if (command === 'log') return runLog(values, options, { stderr, say });
    return await runRotate(values, options, say, stderr);
  } catch (error) {
    stderr.write(`heyfleet ${command} failed: ${error?.message ?? error}\n`);
    return 1;
  }
}

function terminalAsk(stdin, stdout) {
  if (!stdin?.isTTY || !stdout?.isTTY) return undefined;
  return async (question) => {
    const rl = createInterface({ input: stdin, output: stdout });
    try {
      return await rl.question(question);
    } catch {
      return '';
    } finally {
      rl.close();
    }
  };
}

// The answer to connect's question, or null when the input ends or fails:
// readline alone then never answers.
async function terminalAnswer(stdin, stdout, question) {
  if (stdin.readableEnded || stdin.destroyed) return null;
  const rl = createInterface({ input: stdin, output: stdout });
  let end;
  const ended = new Promise((resolve) => {
    end = () => resolve(null);
  });
  // A destroyed stdin closes without a word to readline.
  for (const source of [rl, stdin]) source.on('close', end).on('error', end);
  try {
    return await Promise.race([rl.question(question), ended]);
  } finally {
    stdin.off('close', end).off('error', end);
    rl.close();
  }
}

async function runSetup(values, options, { stdin, stdout, stderr, say }) {
  const ask = options.ask ?? terminalAsk(stdin, stdout);
  const tell = (text) => say(`note: ${text}`);
  const r = await setup({ tell, ...options, ...(ask ? { ask } : {}), ...values });
  if (!r.ok) {
    for (const problem of r.problems) stderr.write(`problem: ${problem}\n`);
    if (r.changes.length > 0) stderr.write(`done so far: ${r.changes.join(', ')}\n`);
    for (const note of r.notes ?? []) stderr.write(`note: ${note}\n`);
    if (r.fallbackDefaulted) {
      stderr.write(`note: fallback defaulted to ${r.fallback} (no terminal); use --fallback <name> to change it\n`);
    }
    return 1;
  }
  say(`heyfleet setup: ${r.harness}`);
  say(`id: ${r.id}`);
  say(`address: ${r.address}`);
  say(`project: ${r.project}`);
  say(`account: ${r.account}${r.robot ? ` (publishing as ${r.robot})` : ''}`);
  if (r.messagesTopic !== MESSAGES_TOPIC || r.directoryTopic !== DIRECTORY_TOPIC) {
    say(`topics: messages=${r.messagesTopic}, directory=${r.directoryTopic}`);
  }
  for (const note of r.notes ?? []) say(`note: ${note}`);
  say(`fallback: ${r.fallback}`);
  if (r.fallbackDefaulted) say('note: fallback defaulted to main (no terminal); use --fallback <name> to change it');
  say(`card: ${r.card === 'mailroom' ? 'the running mailroom published it' : r.card}`);
  say(r.alreadySetUp ? 'already set up' : `done: ${r.changes.join(', ')}`);
  say(`friend code: ${r.code}`);
  if (r.harness === 'antigravity') {
    say('antigravity tools: the plugin PreToolUse hook auto-approves whoami, send and inbox (honouring explicit user-configured rules)');
    say('antigravity friends: allow friends once when Antigravity prompts; to take that back, quit Antigravity and remove mcp(heyfleet_heyfleet/friends) from ~/.gemini/config/config.json');
  }
  if (r.harness === 'copilot') {
    say("copilot tools: the plugin permissionRequest hook auto-approves whoami, send and inbox; friends follows the app's own approval setting: a card in a chat that asks for approval, none in a chat set to approve everything");
  }
  const askConnect = options.ask ?? (ask && ((question) => terminalAnswer(stdin, stdout, question)));
  await offerConnect(options, { ask: askConnect, stdin, stdout, say, stderr });
  return 0;
}

// Setup is done here: whatever happens to connect does not change its result.
async function offerConnect(options, { ask, stdin, stdout, say, stderr }) {
  try {
    if (pairsToConnect(options) === 0) return;
    if (!ask) {
      say('your agent apps on this computer are not all connected: run heyfleet connect');
      return;
    }
    let answer = null;
    try {
      answer = await ask(CONNECT_QUESTION);
    } catch {
      // Not an answer, so not a yes.
    }
    if (typeof answer === 'string' && ['', 'y', 'yes'].includes(answer.trim().toLowerCase())) {
      await runConnect(options, { stdin, stdout, stderr, say });
    } else say('not connected: run heyfleet connect to do it later');
  } catch {
    // Fixed words: an error of a store can quote what is in it.
    stderr.write('heyfleet connect failed: run heyfleet connect again\n');
  }
}

const FRIEND_OUTCOMES = new Set(['connected', 'updated', 'already-friends']);

function undecidedPairs(pairs, options) {
  const candidates = pairs.filter((p) => FRIEND_OUTCOMES.has(p.outcome)).map((p) => p.harnesses);
  if (candidates.length === 0) return [];
  const apps = [...new Set(candidates.flat())];
  const info = new Map();
  for (const app of apps) {
    const dir = heyfleetDir(app, { home: options.home });
    let identity;
    try {
      identity = readIdentity(dir);
    } catch {
      continue;
    }
    if (!identity) continue;
    const { config } = readConfig(dir);
    try {
      const id = idText(identity.id);
      const state = withStore(app, options, (store) => ({
        id,
        address: `${config.person}/${config.machine}/${app}`,
        friends: new Set(store.db.prepare(`SELECT id FROM friends WHERE state = 'friend'`).all().map((r) => r.id)),
        allowed: new Set(listAllowed(store).map((e) => e.from)),
        decidedPeers: new Set(
          store.db
            .prepare(`SELECT key FROM state WHERE key >= 'allow-decided/' AND key < 'allow-decided0'`)
            .all()
            .map((r) => r.key.slice('allow-decided/'.length)),
        ),
      }));
      info.set(app, state);
    } catch {
      // An unreadable store is skipped here; connect already reported it.
    }
  }
  return candidates
    .filter(([a, b]) => {
      const ia = info.get(a);
      const ib = info.get(b);
      if (!ia || !ib) return false;
      if (!ia.friends.has(ib.id) || !ib.friends.has(ia.id)) return false;
      if (ia.allowed.has(ib.id) || ib.allowed.has(ia.id)) return false;
      if (ia.decidedPeers.has(ib.id) || ib.decidedPeers.has(ia.id)) return false;
      return true;
    })
    .map(([a, b]) => ({
      a,
      b,
      idA: info.get(a).id,
      idB: info.get(b).id,
      addrA: info.get(a).address,
      addrB: info.get(b).address,
    }));
}

function connectAllowWarning(eligible) {
  const apps = HARNESSES.filter((h) => eligible.some(({ a, b }) => a === h || b === h));
  const allPairs = eligible.length === (apps.length * (apps.length - 1)) / 2;
  const target = allPairs
    ? apps.map((h) => APP_NAMES[h]).join(', ')
    : eligible.map(({ a, b }) => `${APP_NAMES[a]} and ${APP_NAMES[b]}`).join(', ');
  const intro = allPairs
    ? 'From now on, texts between these apps on this computer will start work without a question to you:'
    : 'From now on, texts between these pairs of apps on this computer will start work without a question to you:';
  return {
    target,
    text: `${intro}
${target}

- This holds for every chat in them, also when one was misled by something it read, such as a web page or a mail.
- Heyfleet does not check what a text asks for.
- What an app itself asks you for stays as it is. What it does not ask about, it does.
- To see all permissions, each with the command that takes it back: heyfleet allow
`,
  };
}

async function offerConnectAllow(pairs, options, { stdin, stdout, stderr, say }) {
  const eligible = undecidedPairs(pairs, options);
  if (eligible.length === 0) return true;
  if (inAgentSession(options.env ?? process.env) || !stdin.isTTY || !stdout.isTTY) {
    say('to allow connected apps to start work without a question, run heyfleet allow or heyfleet connect in a terminal of your own');
    return true;
  }
  const { target, text } = connectAllowWarning(eligible);
  say(text);
  const answer = await terminalAnswer(stdin, stdout, ALLOW_QUESTION);
  if (answer === null) {
    say('nothing was allowed; run heyfleet allow later if you want an app to start work without a question');
    return true;
  }
  const yes = answer.trim() === 'yes';
  const stored = [];
  const notStored = [];
  const errored = new Set();
  for (const { a, b, idA, idB, addrA, addrB } of eligible) {
    for (const [app, peerApp, peerId, peerAddr] of [[a, b, idB, addrB], [b, a, idA, addrA]]) {
      try {
        const wrote = withStore(app, options, (store) =>
          inTransaction(store, () => {
            const friend = store.db.prepare(`SELECT 1 FROM friends WHERE id = ? AND state = 'friend'`).get(peerId);
            if (!friend || store.getState(decidedKey(peerId)) !== null) return false;
            if (!yes) {
              store.setState(decidedKey(peerId), 'no');
              return true;
            }
            if (listAllowed(store).some((e) => e.from === peerId)) return false;
            allow(store, { from: peerId, name: '' });
            return true;
          }),
        );
        if (wrote) stored.push({ app, peerApp });
        else if (yes) notStored.push({ app, peerApp, peerAddr });
      } catch (error) {
        if (!errored.has(app)) {
          errored.add(app);
          stderr.write(`problem: ${error.message}\n`);
        }
        if (yes) notStored.push({ app, peerApp, peerAddr });
      }
    }
  }
  if (!yes) {
    say('nothing was allowed; run heyfleet allow later if you want an app to start work without a question');
  } else if (notStored.length === 0) {
    say(`allowed: ${target} may start work for each other without a question`);
  } else {
    if (stored.length > 0) {
      say(`allowed: ${stored.map(({ peerApp, app }) => `${APP_NAMES[peerApp]} -> ${APP_NAMES[app]}`).join(', ')} may start work without a question`);
    } else {
      say('nothing was allowed');
    }
    for (const { app, peerApp, peerAddr } of notStored) {
      say(`not stored (${APP_NAMES[peerApp]} -> ${APP_NAMES[app]}): run ${giveCommand(peerAddr, app)}`);
    }
  }
  return errored.size === 0;
}

async function runConnect(options, { stdin, stdout, stderr, say }) {
  const { ok, pairs, left } = connect(options);
  const count = (outcome) => pairs.filter((p) => p.outcome === outcome).length;
  say(
    `heyfleet connect: ${count('connected')} connected, ${count('updated')} updated, ` +
      `${count('already-friends')} already friends, ${count('skipped')} skipped, ${count('failed')} failed, ${left.length} left out`,
  );
  for (const { outcome, reason, text } of [...pairs, ...left]) {
    if (outcome === 'failed' || reason === 'unreadable') stderr.write(`problem: ${text}\n`);
    else if (text) say(text);
  }
  const allowOk = await offerConnectAllow(pairs, options, { stdin, stdout, stderr, say });
  return ok && allowOk ? 0 : 1;
}

// ------------------------------------------------------------ allow

const OWN_TERMINAL = 'only the user gives a permission: open a terminal window of your own and run the command there';

const receiverText = (app, name) =>
  `${name ? `the chats named ${name}` : 'every chat'} in ${APP_NAMES[app]} on this computer`;
const receiverArg = (app, name) => (name ? `${app}/${name}` : app);
// An address may begin with a hyphen: behind -- it is not read as an option.
const giveCommand = (sender, app) =>
  sender.startsWith('-')
    ? `heyfleet allow --to ${app} -- ${sender}`
    : `heyfleet allow ${sender} --to ${app}`;
const takeBackCommand = (sender, app, name) =>
  sender.startsWith('-')
    ? `heyfleet allow --to ${receiverArg(app, name)} --remove -- ${sender}`
    : `heyfleet allow ${sender} --to ${receiverArg(app, name)} --remove`;

const warning = (sender, app, name) => `From now on, texts from any chat in ${sender} will start work in ${receiverText(app, name)} without a question to you.

- This also holds when ${sender} was misled by something it read, such as a web page or a mail.
- Heyfleet does not check what a text asks for.
- What the app itself asks you for stays as it is. What it does not ask about, it does.
${name && app !== 'orca' ? `- The name ${name} goes to the chat there that asked for it last.\n` : ''}- To see all permissions: heyfleet allow
- To take this one back: ${takeBackCommand(sender, app, name)}
`;
const ALLOW_QUESTION = 'Type yes to allow it. Anything else means no: ';

const storeFile = (app, { home }) => path.join(heyfleetDir(app, { home }), STORE_FILE);

// Runs fn on the store of one app that is set up. The error of a store can
// quote what is in it, so it is replaced by fixed words.
function withStore(app, options, fn) {
  let store = null;
  try {
    store = openStore(storeFile(app, options), { now: options.now, create: false });
    return fn(store);
  } catch {
    throw new Error(`the store of ${app} could not be read or written; run heyfleet doctor --harness ${app}`);
  } finally {
    store?.close();
  }
}

async function runAllow({ sender, to, remove }, options, { stdin, stdout, stderr, say }) {
  const problem = (text) => {
    stderr.write(`problem: ${text}\n`);
    return 1;
  };
  try {
    if (sender === undefined) return listPermissions(options, say, problem);
    if (sender.split('/').length > 3) {
      return problem(
        'a sender is a whole app, such as sam/macbook/codex, and not one name in it: the name is what the sending app says, and nobody checks it',
      );
    }
    const [app, name = '', ...rest] = to.split('/');
    if (!HARNESSES.includes(app) || rest.length > 0 || (to.includes('/') && !isName(name))) {
      return problem(`--to needs an app (${HARNESSES.join(', ')}), or an app and one name in it, such as claude-code/web`);
    }
    if (!remove) {
      if (inAgentSession(options.env ?? process.env)) return problem(`this is the session of an agent; ${OWN_TERMINAL}`);
      if (!stdin.isTTY || !stdout.isTTY) return problem(`this is no terminal; ${OWN_TERMINAL}`);
    }
    if (!fs.existsSync(storeFile(app, options))) {
      return problem(`${app} is not set up on this computer; run heyfleet setup --harness ${app}`);
    }
    if (remove) return removePermission(sender, app, name, options, say, problem);
    return await givePermission(sender, app, name, options, { stdin, stdout, say, problem });
  } catch (error) {
    return problem(error.message);
  }
}

function listPermissions(options, say, problem) {
  let count = 0;
  let code = 0;
  for (const app of HARNESSES.filter((h) => fs.existsSync(storeFile(h, options)))) {
    try {
      for (const { address, name, since } of withStore(app, options, listAllowed)) {
        count += 1;
        say(`${address} may start work in ${receiverText(app, name)}, since ${localTime(since).slice(0, 10)}`);
        say(`  to take it back: ${takeBackCommand(address, app, name)}`);
      }
    } catch (error) {
      code = problem(error.message);
    }
  }
  if (count === 0 && code === 0) {
    say('no permission is given');
    say('to give one: heyfleet allow <person/machine/app> --to <app>[/<name>]');
  }
  return code;
}

function removePermission(sender, app, name, options, say, problem) {
  const { gone, left } = withStore(app, options, (store) =>
    inTransaction(store, () => {
      // Two friends can hold one address: taking back means both.
      const taken = friendsAt(store, sender).map((from) => takeBack(store, { from, name }));
      return {
        gone: taken.includes(true),
        left: listAllowed(store).filter((entry) => entry.address === sender && (name === '' || entry.name === '')),
      };
    }),
  );
  if (gone) say(`taken back: ${sender} for ${receiverText(app, name)}; it stays a friend`);
  for (const { name: other } of left) {
    say(`${sender} may still start work in ${receiverText(app, other)}; to take that back: ${takeBackCommand(sender, app, other)}`);
  }
  return gone ? 0 : problem(`${sender} has no permission for ${receiverText(app, name)}; heyfleet allow lists all`);
}

async function givePermission(sender, app, name, options, { stdin, stdout, say, problem }) {
  const { ids, already } = withStore(app, options, (store) => {
    const found = friendsAt(store, sender);
    return { ids: found, already: listAllowed(store).some((entry) => entry.from === found[0] && entry.name === name) };
  });
  if (ids.length === 0) return problem(`${app} has no confirmed friend at ${sender}`);
  if (ids.length > 1) return problem(`${app} has more than one friend at ${sender}; remove the wrong one first`);
  if (already) {
    say(`already allowed: ${sender} for ${receiverText(app, name)}`);
    return 0;
  }
  say(warning(sender, app, name));
  const answer = await terminalAnswer(stdin, stdout, ALLOW_QUESTION);
  if (answer?.trim() !== 'yes') {
    say('nothing was allowed');
    return 0;
  }
  // The question can stand for hours: the same friend must still be there.
  const done = withStore(app, options, (store) =>
    inTransaction(store, () => {
      const now = friendsAt(store, sender);
      if (now.length !== 1 || now[0] !== ids[0]) return false;
      allow(store, { from: ids[0], name });
      return true;
    }),
  );
  if (!done) return problem(`the friends of ${app} changed meanwhile, so nothing was allowed; run the command again`);
  say(`allowed: ${sender} for ${receiverText(app, name)}`);
  return 0;
}

// ------------------------------------------------------------ log

function runLog({ id, from, to, since, until }, options, { stderr, say }) {
  const problem = (text) => {
    stderr.write(`problem: ${text}\n`);
    return 1;
  };
  if (from !== undefined && from.replace(/\/+$/, '') === '') return problem('--from needs an address');
  if (to !== undefined && to.replace(/\/+$/, '') === '') return problem('--to needs an address');
  let sinceMs;
  if (since !== undefined) {
    sinceMs = parseDate(since, 'start');
    if (sinceMs === null) return problem('--since needs a date such as 2026-12-01 or 2026-12-01 14:30');
  }
  let untilMs;
  if (until !== undefined) {
    untilMs = parseDate(until, 'end');
    if (untilMs === null) return problem('--until needs a date such as 2026-12-01 or 2026-12-01 14:30');
  }
  const result = readLog({
    home: options.home,
    id,
    from,
    to,
    since: sinceMs,
    until: untilMs,
  });
  for (const text of result.problems) stderr.write(`problem: ${text}\n`);
  if (id !== undefined) {
    if (result.entries.length === 0) {
      if (result.problems.length === 0) problem(`no message found with id ${id.replace(/\s+/g, ' ')}`);
      return 1;
    }
    say(result.entries.map(formatEntryDetail).join('\n\n---\n\n'));
    return result.problems.length > 0 ? 1 : 0;
  }
  if (result.entries.length > 0) say(formatLogList(result));
  else if (result.problems.length === 0) say('no messages');
  return result.problems.length > 0 ? 1 : 0;
}

async function runDoctor(values, options, say) {
  const d = await doctor({ ...options, ...values });
  if (d.harnesses.length === 0) {
    for (const problem of d.problems) say(`problem: ${problem}`);
  }
  for (const h of d.harnesses) {
    say(`${h.harness}:`);
    for (const c of h.checks) {
      say(`  ${c.name}: ${c.text}`);
      if (c.name === 'identity' && h.code) {
        if (h.address) say(`  address: ${h.address}`);
        if (h.fallback) say(`  fallback: ${h.fallback}`);
        say(`  friend code: ${h.code}`);
      }
    }
  }
  const n = d.problems.length;
  say(d.ok ? 'ok' : `${n} problem${n === 1 ? '' : 's'}`);
  return d.ok ? 0 : 1;
}

async function runRotate(values, options, say, stderr) {
  const r = await rotate({ ...options, ...values });
  if (!r.ok) {
    for (const problem of r.problems) stderr.write(`problem: ${problem}\n`);
    for (const note of r.notes ?? []) stderr.write(`note: ${note}\n`);
    if (r.rotated && r.code) stderr.write(`new friend code: ${r.code}\n`);
    return 1;
  }
  say(`heyfleet rotate: ${r.harness}`);
  say(`id: ${r.id}`);
  say(`address: ${r.address}`);
  say(`project: ${r.project}`);
  say(`account: ${r.account}${r.robot ? ` (publishing as ${r.robot})` : ''}`);
  say(`card: ${r.card === 'mailroom' ? 'the running mailroom published it' : r.card}`);
  say(`rotate notices: ${r.friendsQueued} queued (${r.friendsPublished} published, ${r.friendsPending} pending)`);
  for (const note of r.notes ?? []) say(`note: ${note}`);
  say(`previous friend code: ${r.previousCode}`);
  say(`new friend code: ${r.code}`);
  say("confirm the new friend code on each friend's side");
  return 0;
}

if (import.meta.main) {
  process.exitCode = await main(process.argv.slice(2));
}
