// The Orca bots' tool server (issue 17.1; spec harness-plugins "Orca plugin
// is Orca's mailroom" and "The same tools everywhere"; design.md, the Orca
// bullet of "Each plugin"). Whoever keeps a bot gives it to the bot with
//   orca bot tools add '<node 26> <plugin folder>/bin/server.js' --bot <bot> --name agent-msg
// and Orca starts it for each chat of that bot (and its workers, which run in
// the bot's folder).
//
// The four tools of every harness, on the `orca` identity's store. It runs no
// mailroom and never takes the lease: send and friends write the outbox, and
// the Orca mailroom under the plugin's worker carries them out.
//
// Which chat calls comes only from Orca (lib/caller.js): the chat's
// ORCA_AGENT_SESSION_ID in this process, looked up with `orca worktree ps` and
// `orca bot chats`. Arguments never name the chat. In Orca:
// - the Home Chat holds <bot>/home without whoami (its key orca-home:<bot>);
// - another own chat of the bot sets <bot>/<chat> with whoami, once;
// - whoami takes the chat's own Orca bot as its name (bot is an alias), or
//   is refused;
// - a worker, or a chat Orca does not show, has no identity: it sends only
//   with from and reply_to, and has no inbox. For a worker, whoami with a name
//   is an error; for a chat Orca does not show it is none, as in the other
//   harnesses.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { agentMsgDir, loadOrCreateIdentity, identityReader, IDENTITY_FILE } from '../core/identity.js';
import { openStore } from '../core/store.js';
import { createTools } from '../core/tools.js';
import { topicsReader } from '../core/pubsub.js';
import { TOOL_DEFINITIONS } from '../core/tool-server.js';
import { serveMcp } from '../core/mcp.js';
import { HOME, readFallback } from '../core/chats.js';
import { resolveCaller } from '../lib/caller.js';
import { ensureHome, homeKey } from '../lib/bots.js';
import { findOrca, orcaRunner } from '../lib/orca-cli.js';

const HARNESS = 'orca';
const ERROR_STATUSES = new Set(['not-sent', 'refused']);

function readSetup(dir) {
  if (!fs.existsSync(path.join(dir, IDENTITY_FILE)) || !fs.existsSync(path.join(dir, 'config.json'))) return null;
  const config = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));
  return { config, identity: loadOrCreateIdentity(dir) };
}

const refused = (text) => ({ status: 'refused', text: `refused: ${text}` });

export async function startOrcaToolServer({ home = os.homedir(), env = process.env, orca, input, output, submitTimeoutMs = 10000 } = {}) {
  const dir = agentMsgDir(HARNESS, { home });
  const ready = readSetup(dir);
  let store = null;
  let tools = null;
  let readTopics = null;
  if (ready) {
    const { config } = ready;
    readTopics = topicsReader(dir, config);
    // Read again when identity.json changes, so a key rotation applies
    // without a restart.
    const identity = identityReader(dir);
    store = openStore(path.join(dir, 'store.db'));
    const log = (line) => {
      try {
        fs.appendFileSync(path.join(dir, 'chats.log'), `${line}\n`, { mode: 0o600 });
      } catch {
        // the log is a record only
      }
    };
    tools = createTools({
      store,
      identity,
      address: `${config.person}/${config.machine}/${HARNESS}`,
      account: config.account,
      robot: config.robot ?? null,
      fallback: () => readFallback(dir),
      log,
      submitTimeoutMs,
      checkConfig: readTopics,
    });
  }
  const run = orca ?? orcaRunner({ bin: findOrca({ env, home }), env });

  async function whoami(args, caller) {
    const given = (value) => value !== undefined && value !== null;
    const chat = caller.kind === 'home' || caller.kind === 'own' ? caller.key : undefined;
    if (readTopics) {
      try {
        readTopics();
      } catch {
        return tools.whoami({}, { chat });
      }
    }
    // name, or bot as its alias; both and different is core's refusal.
    if (given(args.name) && given(args.bot) && args.name !== args.bot) return tools.whoami(args, { chat });
    const wanted = given(args.name) ? args.name : given(args.bot) ? args.bot : null;
    if (wanted === null || caller.kind === 'none' || caller.kind === 'worker') {
      return tools.whoami(args, { chat });
    }
    const own = caller.bot.name;
    if (wanted !== own) return refused(`this chat belongs to the Orca bot ${own}; whoami takes the name ${own} or no name`);
    const name = args.chat === undefined || args.chat === null ? null : args.chat;
    if (caller.kind === 'home') {
      if (name !== null && name !== HOME) return refused(`this chat already holds ${own}/${HOME}; a chat's identity is set once`);
      return tools.whoami({ name: own, chat: HOME }, { chat: caller.key });
    }
    if (name === null || name === HOME) {
      return refused(`in Orca, ${own}/${HOME} is the Orca bot's Home Chat; name this chat with whoami and a chat name`);
    }
    return tools.whoami({ name: own, chat: name }, { chat: caller.key });
  }

  async function callerOf() {
    const caller = await resolveCaller({ env, home, orca: run });
    if (caller.kind === 'home') {
      ensureHome(store, caller.bot.name);
      return { ...caller, key: homeKey(caller.bot.name) };
    }
    if (caller.kind === 'own') return { ...caller, key: caller.chatId };
    return { ...caller, key: undefined };
  }

  const definitions = TOOL_DEFINITIONS.map((definition) => ({
    ...definition,
    call: async (input) => {
      if (!tools) return { text: `not set up: run agent-msg setup --harness ${HARNESS}`, isError: true };
      // A chat_ticket or any other field never names the chat here.
      const { chat_ticket: _ignored, ...args } = input && typeof input === 'object' ? input : {};
      const caller = await callerOf();
      const result =
        definition.name === 'whoami' ? await whoami(args, caller) : await tools[definition.name](args, { chat: caller.key });
      const error =
        ERROR_STATUSES.has(result.status) || (definition.name === 'whoami' && caller.kind === 'worker' && result.status === 'no-identity');
      return { text: result.text, isError: error };
    },
  }));
  const served = serveMcp({ input, output, server: { name: 'agent-msg', version: '0.0.0' }, tools: definitions });
  const closed = served.closed.then(() => store?.close());
  return { closed };
}

if (import.meta.main) {
  const inputEnded = new Promise((resolve) => process.stdin.once('end', resolve));
  startOrcaToolServer({ input: process.stdin, output: process.stdout })
    .then((server) => Promise.race([server.closed, inputEnded.then(() => delay(1000, undefined, { ref: false }))]))
    .then(
      () => process.exit(0),
      (error) => {
        process.stderr.write(`agent-msg tool server: ${error?.message ?? error}\n`);
        process.exit(1);
      },
    );
}
