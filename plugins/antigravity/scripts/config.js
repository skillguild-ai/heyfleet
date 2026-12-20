// Shared constants and config readers for the Antigravity plugin (issue 31).
// Every reader of the fallback goes through core/chats.js readFallback.

import path from 'node:path';
import { agentMsgDir } from '../core/identity.js';
import { readFallback } from '../core/chats.js';

export const HARNESS = 'antigravity';
export const PLUGIN_NAME = 'agent-msg';
export const SERVER_NAME = 'msg';
export const FULL_SERVER_NAME = `${PLUGIN_NAME}_${SERVER_NAME}`;

export function antigravityDir(home) {
  return agentMsgDir(HARNESS, { home });
}

export function fallbackOf(home) {
  return readFallback(antigravityDir(home));
}
