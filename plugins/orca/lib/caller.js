// Which Orca chat calls a tool (spec identity-and-friends "A
// chat's identity, set once with whoami"; docs/design.md "Chat identity, routing
// and reply-to" and the Orca bullet of "Each plugin").
//
// Only from Orca: ORCA_AGENT_SESSION_ID, which Orca sets in the chat's own
// tool server (seen in a test), looked up in `orca worktree ps --json`. A
// bot's own chats have parentPaneKey null; its workers have it set. The Home
// Chat is the one `orca bot chats --bot <id> --json` marks home: true. A
// worker, a chat id the listing does not show, a chat outside a bot home, no
// value, or an orca call that fails: no identity (kind none or worker). Only
// an unambiguous listing counts: the id once among the agents, its parent
// present and null, and once in a successful `bot chats` with a boolean home.

import { orcaBots } from './bots.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const none = (chatId = null) => ({ kind: 'none', chatId, bot: null });

// The agent that runs the calling chat, as Orca lists it: the agentType of
// the one row of ORCA_AGENT_SESSION_ID in `orca worktree ps`, in any workspace
// (claude, codex and antigravity seen in Orca 1.4.330, 2027-01-02). null when
// Orca gives no clear answer. It asks nothing else and writes nothing.
export async function agentTypeOf({ env = process.env, orca } = {}) {
  const chatId = env?.ORCA_AGENT_SESSION_ID;
  if (typeof chatId !== 'string' || !UUID.test(chatId)) return null;
  try {
    const ps = await orca(['worktree', 'ps']);
    if (ps?.ok !== true || !Array.isArray(ps.result?.worktrees)) return null;
    const found = ps.result.worktrees.flatMap((row) => (Array.isArray(row?.agents) ? row.agents : [])).filter((agent) => agent?.orcaSessionId === chatId);
    const type = found.length === 1 ? found[0].agentType : null;
    return typeof type === 'string' && type !== '' ? type : null;
  } catch {
    return null;
  }
}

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
