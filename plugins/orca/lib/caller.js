// Which Orca chat calls a tool (issue 17.1; spec identity-and-friends "A
// chat's identity, set once with whoami"; design.md "Chat identity, routing
// and reply-to" and the Orca bullet of "Each plugin").
//
// Only from Orca: ORCA_AGENT_SESSION_ID, which Orca sets in the chat's own
// tool server (seen in task 27), looked up in `orca worktree ps --json`. A
// bot's own chats have parentPaneKey null; its workers have it set. The Home
// Chat is the one `orca bot chats --bot <id> --json` marks home: true. A
// worker, a chat id the listing does not show, a chat outside a bot home, no
// value, or an orca call that fails: no identity (kind none or worker). Only
// an unambiguous listing counts: the id once among the agents, its parent
// present and null, and once in a successful `bot chats` with a boolean home.

import { orcaBots } from './bots.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const none = (chatId = null) => ({ kind: 'none', chatId, bot: null });

export async function resolveCaller({ env = process.env, home, orca } = {}) {
  const chatId = env?.ORCA_AGENT_SESSION_ID;
  if (typeof chatId !== 'string' || !UUID.test(chatId)) return none();
  try {
    const ps = await orca(['worktree', 'ps']);
    if (ps?.ok !== true || !Array.isArray(ps.result?.worktrees)) return none(chatId);
    const bots = orcaBots({ ps, home });
    // Every listing of this chat id, in any workspace: exactly one may match.
    const found = [];
    for (const row of ps.result.worktrees) {
      for (const agent of Array.isArray(row?.agents) ? row.agents : []) {
        if (agent?.orcaSessionId === chatId) found.push({ row, agent });
      }
    }
    if (found.length !== 1) return none(chatId);
    const [{ row, agent }] = found;
    const bot = [...bots.values()].find((b) => b.path === row.path) ?? null;
    if (!bot) return none(chatId); // not in a bot home
    if (typeof agent.parentPaneKey === 'string' && agent.parentPaneKey !== '') return { kind: 'worker', chatId, bot };
    if (agent.parentPaneKey !== null) return none(chatId); // missing or of another type
    const chats = await orca(['bot', 'chats', '--bot', bot.id]);
    if (chats?.ok !== true || !Array.isArray(chats.result?.chats)) return none(chatId);
    const listed = chats.result.chats.filter((c) => c?.id === chatId);
    if (listed.length !== 1 || typeof listed[0].home !== 'boolean') return none(chatId);
    return { kind: listed[0].home ? 'home' : 'own', chatId, bot };
  } catch {
    return none(chatId);
  }
}
