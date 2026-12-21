#!/usr/bin/env node
// The agent-msg command (issues 12, 18): `agent-msg setup --harness <h>`,
// `agent-msg doctor [--harness <h>]`, and `agent-msg rotate --harness <h>`.
// The work is in core/setup.js and core/rotate.js; this file reads the
// arguments and prints. Exit codes: 0 ok, 1 problems, 2 usage.

import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { HARNESSES, setup, doctor } from './setup.js';
import { MESSAGES_TOPIC, DIRECTORY_TOPIC } from './pubsub.js';
import { rotate } from './rotate.js';

const USAGE = `usage:
  agent-msg setup --harness <${HARNESSES.join('|')}>
                  [--person <p>] [--machine <m>] [--account <email>]
                  [--robot <email>] [--project <id>] [--fallback <name>]
                  [--messages-topic <name>] [--directory-topic <name>]
  agent-msg doctor [--harness <${HARNESSES.join('|')}>]
  agent-msg rotate --harness <${HARNESSES.join('|')}>
`;

const SETUP_OPTIONS = [
  'harness',
  'person',
  'machine',
  'account',
  'robot',
  'project',
  'fallback',
  'bot-father',
  'messages-topic',
  'directory-topic',
];
const DOCTOR_OPTIONS = ['harness'];
const ROTATE_OPTIONS = ['harness'];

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
          : null;
  if (!allowed) return null;
  if (Object.keys(values).some((name) => !allowed.includes(name))) return null;
  if ((command === 'setup' || command === 'rotate') && values.harness === undefined) return null;
  if (values.harness !== undefined && !HARNESSES.includes(values.harness)) return null;
  // Kebab-case flags reach setup in camelCase.
  const {
    'bot-father': botFather,
    'messages-topic': messagesTopic,
    'directory-topic': directoryTopic,
    ...rest
  } = values;
  return {
    command,
    values: {
      ...rest,
      ...(botFather !== undefined ? { botFather } : {}),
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
    return await runRotate(values, options, say, stderr);
  } catch (error) {
    stderr.write(`agent-msg ${command} failed: ${error?.message ?? error}\n`);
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

async function runSetup(values, options, { stdin, stdout, stderr, say }) {
  const ask = options.ask ?? terminalAsk(stdin, stdout);
  const r = await setup({ ...options, ...(ask ? { ask } : {}), ...values });
  if (!r.ok) {
    for (const problem of r.problems) stderr.write(`problem: ${problem}\n`);
    if (r.changes.length > 0) stderr.write(`done so far: ${r.changes.join(', ')}\n`);
    if (r.fallbackDefaulted) {
      stderr.write(`note: fallback defaulted to ${r.fallback} (no terminal); use --fallback <name> to change it\n`);
    }
    return 1;
  }
  say(`agent-msg setup: ${r.harness}`);
  say(`id: ${r.id}`);
  say(`address: ${r.address}`);
  say(`project: ${r.project}`);
  say(`account: ${r.account}${r.robot ? ` (publishing as ${r.robot})` : ''}`);
  if (r.messagesTopic !== MESSAGES_TOPIC || r.directoryTopic !== DIRECTORY_TOPIC) {
    say(`topics: messages=${r.messagesTopic}, directory=${r.directoryTopic}`);
  }
  say(`fallback: ${r.fallback}`);
  if (r.fallbackDefaulted) say('note: fallback defaulted to main (no terminal); use --fallback <name> to change it');
  say(`card: ${r.card === 'mailroom' ? 'the running mailroom publishes it' : r.card}`);
  say(r.alreadySetUp ? 'already set up' : `done: ${r.changes.join(', ')}`);
  say(`friend code: ${r.code}`);
  if (r.harness === 'antigravity') {
    say('antigravity tools: the plugin PreToolUse hook auto-approves whoami, send and inbox (honouring explicit user-configured rules)');
    say('antigravity friends: allow friends once when Antigravity prompts; to take that back, quit Antigravity and remove mcp(agent-msg_msg/friends) from ~/.gemini/config/config.json');
  }
  if (r.harness === 'copilot') {
    say("copilot tools: the plugin permissionRequest hook auto-approves whoami, send and inbox; friends follows the app's own approval setting: a card in a chat that asks for approval, none in a chat set to approve everything");
  }
  return 0;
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
    if (r.rotated && r.code) stderr.write(`new friend code: ${r.code}\n`);
    return 1;
  }
  say(`agent-msg rotate: ${r.harness}`);
  say(`id: ${r.id}`);
  say(`address: ${r.address}`);
  say(`project: ${r.project}`);
  say(`account: ${r.account}${r.robot ? ` (publishing as ${r.robot})` : ''}`);
  say(`card: ${r.card === 'mailroom' ? 'the running mailroom published it' : r.card}`);
  say(`rotate notices: ${r.friendsQueued} queued (${r.friendsPublished} published, ${r.friendsPending} pending)`);
  say(`previous friend code: ${r.previousCode}`);
  say(`new friend code: ${r.code}`);
  say("confirm the new friend code on each friend's side");
  return 0;
}

if (import.meta.main) {
  process.exitCode = await main(process.argv.slice(2));
}
