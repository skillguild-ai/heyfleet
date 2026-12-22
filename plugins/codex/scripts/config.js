// The fallback name for the codex identity, as setup recorded it in
// config.json (fallback, else main), via the shared core reader.
import { heyfleetDir } from '../core/identity.js';
import { readFallback } from '../core/chats.js';

export function fallbackOf(home) {
  return readFallback(heyfleetDir('codex', { home }));
}
