#!/usr/bin/env node
// The agent-msg command (issue 12): `agent-msg setup --harness <h>` and
// `agent-msg doctor [--harness <h>]`. The work is in core/setup.js; this file
// reads the arguments and prints. Exit codes: 0 ok, 1 problems, 2 usage.

import { parseArgs } from 'node:util';
import { HARNESSES, setup, doctor } from './setup.js';

const USAGE = `usage:
  agent-msg setup --harness <${HARNESSES.join('|')}>
                  [--person <p>] [--machine <m>] [--account <email>]
                  [--robot <email>] [--project <id>] [--bot-father <name>]
  agent-msg doctor [--harness <${HARNESSES.join('|')}>]
`;

const SETUP_OPTIONS = ['harness', 'person', 'machine', 'account', 'robot', 'project', 'bot-father'];
const DOCTOR_OPTIONS = ['harness'];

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
  const allowed = command === 'setup' ? SETUP_OPTIONS : command === 'doctor' ? DOCTOR_OPTIONS : null;
  if (!allowed) return null;
  if (Object.keys(values).some((name) => !allowed.includes(name))) return null;
  if (command === 'setup' && values.harness === undefined) return null;
  if (values.harness !== undefined && !HARNESSES.includes(values.harness)) return null;
  // --bot-father reaches setup as botFather.
  const { 'bot-father': botFather, ...rest } = values;
  return { command, values: botFather === undefined ? rest : { ...rest, botFather } };
}

export async function main(argv, deps = {}) {
  const { stdout = process.stdout, stderr = process.stderr, ...options } = deps;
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
    return command === 'setup' ? await runSetup(values, options, say, stderr) : await runDoctor(values, options, say);
  } catch (error) {
    stderr.write(`agent-msg ${command} failed: ${error?.message ?? error}\n`);
    return 1;
  }
}

async function runSetup(values, options, say, stderr) {
  const r = await setup({ ...options, ...values });
  if (!r.ok) {
    for (const problem of r.problems) stderr.write(`problem: ${problem}\n`);
    if (r.changes.length > 0) stderr.write(`done so far: ${r.changes.join(', ')}\n`);
    return 1;
  }
  say(`agent-msg setup: ${r.harness}`);
  say(`id: ${r.id}`);
  say(`address: ${r.address}`);
  say(`project: ${r.project}`);
  say(`account: ${r.account}${r.robot ? ` (publishing as ${r.robot})` : ''}`);
  say(`card: ${r.card === 'mailroom' ? 'the running mailroom publishes it' : r.card}`);
  say(r.alreadySetUp ? 'already set up' : `done: ${r.changes.join(', ')}`);
  say(`friend code: ${r.code}`);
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
        say(`  friend code: ${h.code}`);
      }
    }
  }
  const n = d.problems.length;
  say(d.ok ? 'ok' : `${n} problem${n === 1 ? '' : 's'}`);
  return d.ok ? 0 : 1;
}

if (import.meta.main) {
  process.exitCode = await main(process.argv.slice(2));
}
