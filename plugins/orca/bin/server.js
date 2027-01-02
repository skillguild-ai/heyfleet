// The Orca bots' tool server (spec harness-plugins "Orca plugin
// is Orca's mailroom" and "The same tools everywhere"; docs/design.md, the Orca
// bullet of "Each plugin"). Whoever keeps a bot gives it to the bot with
//   orca bot tools add '<node 26> <plugin folder>/bin/server.js' --bot <bot> --name heyfleet-orca
// and Orca starts it for each chat of that bot (and its workers, which run in
// the bot's folder).
//
// The tools of every harness, on the `orca` identity's store. It runs no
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

import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { heyfleetDir, identityReader } from '../core/identity.js';
import { openStore } from '../core/store.js';
import { createTools } from '../core/tools.js';
import { topicsReader } from '../core/pubsub.js';
import { ERROR_STATUSES, NO_CALLER, STORE_FILE, notSetUpText, packageVersion, readSetup, chatsLog, chatsLogReader, servedTools, servedResources, mcpAnswer } from '../core/tool-server.js';
import { choiceOn } from '../core/views.js';
import { serveMcp } from '../core/mcp.js';
import { startProblem } from '../core/problems.js';
import { HOME, readFallback } from '../core/chats.js';
import { agentTypeOf, resolveCaller } from '../lib/caller.js';
import { ensureHome, homeKey, isHomeKey, orcaBots } from '../lib/bots.js';
import { findOrca, orcaRunner } from '../lib/orca-cli.js';

const HARNESS = 'orca';

// What whoami takes here differs from the other apps (see above), so its
// description does too: an agent follows it before it is refused.
const WHOAMI_IN_ORCA = {
  description:
    'Your Heyfleet address, this identity\'s friend code and Google account, and this chat\'s identity. ' +
    'The Home Chat of an Orca bot has its name without a call. In another chat of the bot, the Orca bot\'s name and ' +
    'a chat name other than home give that chat its name; that is set once. A worker never takes one. ' +
    'Others add you with the whole friend code.',
  inputSchema: {
    type: 'object',
    properties: {
      name: { type: 'string', description: 'the name of this chat\'s own Orca bot; sets this chat\'s identity, together with chat' },
      bot: { type: 'string', description: 'older alias for name' },
      chat: { type: 'string', description: 'this chat\'s name, [a-z0-9-]{1,32}, needed with name; the Home Chat\'s own name, home, is refused in every other chat' },
    },
  },
};

const refused = (text) => ({ status: 'refused', text: `refused: ${text}` });

// The agents in whose chats Orca draws the page of a plugin and passes the
// page's calls on (Orca 1.4.330, read in its code 2027-01-02). In a chat of
// another agent, such as Antigravity, no page is drawn, yet that agent may
// offer the page-only tools to the model (seen 2027-01-02): there a call can
// only come from the model, so they refuse. When Orca's list gives no clear
// answer, they work as before (docs/design.md "Which tools each app offers
// the model").
// Such a chat also counts as an app that does not draw the choice: inbox and
// show_choice there tell the agent to ask in words (owner, 2027-01-02).
const PAGE_AGENTS = new Set(['claude', 'codex']);
const PAGE_ONLY = new Set(['choice_state', 'choice_press']);
const WORDS_WITHOUT_PAGE = new Set(['inbox', 'show_choice']);
const NO_PAGE = refused(
  'this tool is for the page of the choice only, and Orca draws that page only in a chat that runs Claude Code or Codex. ' +
    'Ask your user in words whether to start the job, and record a start with inbox and start',
);

// The mailboxes of Orca (design.md of the change, decision 43): the home of
// each Orca bot is held under its key orca-home:<bot>, which is never shown;
// the row shows the bot's real Home Chat, by the id that
// `orca bot chats --bot <id> --all` marks home, with no time. When Orca cannot
// say, the row names the Home Chat of the bot without an id. No title.
export function orcaMailboxes({ run, home }) {
  return async (rows) => {
    if (!rows.some((row) => isHomeKey(row.chat))) return rows;
    let bots = new Map();
    try {
      const ps = await run(['worktree', 'ps']);
      if (ps?.ok === true) bots = orcaBots({ ps, home });
    } catch {
      // the rows say the Home Chat without an id
    }
    const homes = new Map();
    const homeChatOf = async (bot) => {
      if (homes.has(bot)) return homes.get(bot);
      let id = null;
      const known = bots.get(bot);
      if (known) {
        try {
          const answer = await run(['bot', 'chats', '--bot', known.id, '--all']);
          const chats = answer?.ok === true && Array.isArray(answer.result?.chats) ? answer.result.chats : [];
          const found = chats.filter((chat) => chat?.home === true && typeof chat.id === 'string' && chat.id !== '');
          id = found.length === 1 ? found[0].id : null;
        } catch {
          id = null;
        }
      }
      homes.set(bot, id);
      return id;
    };
    const out = [];
    for (const row of rows) {
      if (!isHomeKey(row.chat)) out.push(row);
      else out.push({ ...row, chat: await homeChatOf(row.bot), since: null, homeChat: true });
    }
    return out;
  };
}

export async function startOrcaToolServer({ home = os.homedir(), env = process.env, orca, input, output, submitTimeoutMs = 10000, choice } = {}) {
  const offersChoice = choiceOn(HARNESS, choice);
  const dir = heyfleetDir(HARNESS, { home });
  const run = orca ?? orcaRunner({ bin: findOrca({ env, home }), env });
  const ready = readSetup(dir);
  let store = null;
  let tools = null;
  let readTopics = null;
  if (ready) {
    const { config, robot } = ready;
    readTopics = topicsReader(dir, config);
    // Read again when identity.json changes, so a key rotation applies
    // without a restart.
    const identity = identityReader(dir);
    store = openStore(path.join(dir, STORE_FILE));
    const log = chatsLog(dir);
    tools = createTools({
      store,
      identity,
      address: `${config.person}/${config.machine}/${HARNESS}`,
      account: config.account,
      robot,
      fallback: () => readFallback(dir),
      log,
      readChatsLog: chatsLogReader(dir),
      submitTimeoutMs,
      checkConfig: readTopics,
      home,
      choice: offersChoice,
      describeMailboxes: orcaMailboxes({ run, home }),
    });
  }

  async function whoami(args, caller) {
    if (caller.kind === 'worker') return tools.whoami(args, { worker: true });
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
    if (wanted === null || caller.kind === 'none') {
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

  const definitions = servedTools(HARNESS, offersChoice).map((definition) => ({
    ...definition,
    ...(definition.name === 'whoami' ? WHOAMI_IN_ORCA : {}),
    call: async (input) => {
      if (!tools) return { text: notSetUpText(HARNESS), isError: true };
      // A chat_ticket or any other field never names the chat here.
      const { chat_ticket: _ignored, ...args } = input && typeof input === 'object' ? input : {};
      let drawsChoice = true;
      if (PAGE_ONLY.has(definition.name) || (offersChoice && WORDS_WITHOUT_PAGE.has(definition.name))) {
        const agent = await agentTypeOf({ env, orca: run });
        drawsChoice = agent === null || PAGE_AGENTS.has(agent);
        if (!drawsChoice && PAGE_ONLY.has(definition.name)) return mcpAnswer(definition.name, NO_PAGE);
      }
      // No lookup of the caller for a tool that takes none: it asks Orca and can write the Home Chat.
      // friends mailboxes and friends free work on what the app holds, as
      // Orca's sidebar does: no caller is looked up, so nothing is written
      // (2026-12-25, extended for free 2026-12-31).
      if (NO_CALLER.has(definition.name) || (definition.name === 'friends' && (args.action === 'mailboxes' || args.action === 'free'))) {
        const result = await tools[definition.name](args, { drawsChoice });
        return mcpAnswer(definition.name, result);
      }
      const caller = await callerOf();
      const result =
        definition.name === 'whoami'
          ? await whoami(args, caller)
          : await tools[definition.name](args, { chat: caller.key, worker: caller.kind === 'worker', drawsChoice });
      const error =
        ERROR_STATUSES.has(result.status) || (definition.name === 'whoami' && caller.kind === 'worker' && result.status === 'no-identity');
      return { text: result.text, isError: error };
    },
  }));
  const served = serveMcp({
    input,
    output,
    server: { name: 'heyfleet', version: packageVersion() },
    tools: definitions,
    resources: servedResources(HARNESS, offersChoice),
  });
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
        process.stderr.write(`heyfleet tool server: ${startProblem(error, HARNESS)}\n`);
        process.exit(1);
      },
    );
}
