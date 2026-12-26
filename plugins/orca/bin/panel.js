// One request of Orca's panel (lib/panel.js), run on Node 26 by the plugin's
// worker, which runs on Orca's own Node and imports no core file. It reads one
// JSON object on standard input, { "op": "state" } or
// { "op": "change", "input": { … } }, writes one JSON object on standard output,
// and exits. Nothing else goes to standard output.

import os from 'node:os';
import { panelState, panelChange } from '../lib/panel.js';
import { findOrca, orcaRunner } from '../lib/orca-cli.js';

async function readAll(input) {
  let text = '';
  for await (const chunk of input) text += chunk;
  return text;
}

export async function answerRequest(request, { home = os.homedir(), env = process.env, orca } = {}) {
  const run = orca ?? orcaRunner({ bin: findOrca({ env, home }), env });
  if (request?.op === 'state') return panelState({ home, orca: run });
  if (request?.op === 'change') return panelChange(request.input, { home, orca: run });
  return { error: 'op must be state or change' };
}

if (import.meta.main) {
  let answer;
  try {
    const request = JSON.parse(await readAll(process.stdin));
    answer = await answerRequest(request);
  } catch (error) {
    answer = { error: error instanceof SyntaxError ? 'the request is not JSON' : String(error?.message ?? error) };
  }
  process.stdout.write(`${JSON.stringify(answer)}\n`);
  process.exit(0);
}
