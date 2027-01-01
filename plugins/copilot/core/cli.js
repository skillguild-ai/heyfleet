#!/usr/bin/env node
// The heyfleet command: `heyfleet setup --harness <h>`,
// `heyfleet doctor [--harness <h>]`, `heyfleet rotate --harness <h>`, and
// `heyfleet connect`, which setup offers at its end.
// The work is in core/setup.js, core/rotate.js and core/connect.js; this file
// reads the arguments and prints. Exit codes: 0 ok, 1 problems, 2 usage.

import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { HARNESSES, setup, doctor } from './setup.js';
import { MESSAGES_TOPIC, DIRECTORY_TOPIC } from './pubsub.js';
import { rotate } from './rotate.js';
import { connect, connectReport, pairsToConnect } from './connect.js';

const USAGE = `usage:
  heyfleet setup --harness <${HARNESSES.join('|')}>
                  [--person <p>] [--machine <m>] [--account <email>]
                  [--robot <email>] [--project <id>] [--fallback <name>]
                  [--messages-topic <name>] [--directory-topic <name>]
  heyfleet doctor [--harness <${HARNESSES.join('|')}>]
  heyfleet rotate --harness <${HARNESSES.join('|')}>
  heyfleet connect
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

function parse(argv) {
  const { values, positionals, tokens } = parseArgs({
    args: argv,
    options: Object.fromEntries(SETUP_OPTIONS.map((name) => [name, { type: 'string' }])),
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
  if (positionals.length !== 1) return null;
  const [command] = positionals;
  const allowed =
    command === 'setup'
      ? SETUP_OPTIONS
      : command === 'doctor'
        ? DOCTOR_OPTIONS
        : command === 'rotate'
          ? ROTATE_OPTIONS
          : command === 'connect'
            ? CONNECT_OPTIONS
            : null;
  if (!allowed) return null;
  if (Object.keys(values).some((name) => !allowed.includes(name))) return null;
  if ((command === 'setup' || command === 'rotate') && values.harness === undefined) return null;
  if (values.harness !== undefined && !HARNESSES.includes(values.harness)) return null;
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
    if (command === 'connect') return runConnect(options, say, stderr);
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
      stderr.write(`note: fallback defaulted to ${r.fallback} (no terminal); ask your agent to change it with setup's --fallback option\n`);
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
  if (r.fallbackDefaulted) say(`note: fallback defaulted to ${r.fallback} (no terminal); ask your agent to change it with setup's --fallback option`);
  say(`card: ${r.card === 'mailroom' ? 'the running mailroom published it' : r.card}`);
  say(r.alreadySetUp ? 'already set up' : `done: ${r.changes.join(', ')}`);
  say(`friend code: ${r.code}`);
  if (r.harness === 'antigravity') {
    say('antigravity tools: the plugin PreToolUse hook auto-approves whoami, send and inbox (honouring explicit user-configured rules)');
    say('antigravity friends: allow friends once when Antigravity prompts; to take that back, quit Antigravity and remove mcp(heyfleet_heyfleet/friends) from ~/.gemini/config/config.json');
  }
  if (r.harness === 'copilot') {
    say("copilot tools: the plugin permissionRequest hook auto-approves whoami, send and inbox; its start tool heyfleet_start_tools runs with no approval card, while Copilot still decides whether its extension may launch; friends follows the app's own approval setting: a card in a chat that asks for approval, none in a chat set to approve everything");
  }
  const askConnect = options.ask ?? (ask && ((question) => terminalAnswer(stdin, stdout, question)));
  await offerConnect(options, { ask: askConnect, say, stderr });
  return 0;
}

// The lines after setup name the agent, never a command for the user to type
// (spec identity-and-friends "Connect every identity on one machine", 2026-12-25).
const AGENT_CONNECTS = 'your agent can connect them when you ask it to';

// Setup is done here: whatever happens to connect does not change its result.
async function offerConnect(options, { ask, say, stderr }) {
  try {
    if (pairsToConnect(options) === 0) return;
    if (!ask) {
      say(`your agent apps on this computer are not all connected: ${AGENT_CONNECTS}`);
      return;
    }
    let answer = null;
    try {
      answer = await ask(CONNECT_QUESTION);
    } catch {
      // Not an answer, so not a yes.
    }
    if (typeof answer === 'string' && ['', 'y', 'yes'].includes(answer.trim().toLowerCase())) runConnect(options, say, stderr);
    else say(`not connected: ${AGENT_CONNECTS}`);
  } catch {
    // Fixed words: an error of a store can quote what is in it.
    stderr.write('connecting the apps failed: your agent can try again when you ask it to\n');
  }
}

function runConnect(options, say, stderr) {
  const { ok, pairs, left } = connect(options);
  const { counts, lines } = connectReport({ pairs, left });
  say(`heyfleet connect: ${counts}`);
  for (const { text, problem } of lines) {
    if (problem) stderr.write(`problem: ${text}\n`);
    else say(text);
  }
  return ok ? 0 : 1;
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
  say('for the apps on this computer, your agent can connect them again when you ask it to; then no confirm is needed for them');
  return 0;
}

if (import.meta.main) {
  process.exitCode = await main(process.argv.slice(2));
}
