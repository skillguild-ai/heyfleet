// The fallback name for the codex identity, as setup recorded it in
// config.json (fallback, else older botFather, else main), via the shared
// core reader.
import { agentMsgDir } from '../core/identity.js';
import { readFallback } from '../core/chats.js';

export function fallbackOf(home) {
  return readFallback(agentMsgDir('codex', { home }));
}

export const botFatherOf = fallbackOf;
