// Bot Father's fixed name for the codex identity, as setup recorded it in
// config.json (default bot-father).
import fs from 'node:fs';
import path from 'node:path';
import { BOT_FATHER } from '../core/chats.js';

export function botFatherOf(home) {
  try {
    const config = JSON.parse(fs.readFileSync(path.join(home, '.agent-msg', 'codex', 'config.json'), 'utf8'));
    return typeof config?.botFather === 'string' && config.botFather !== '' ? config.botFather : BOT_FATHER;
  } catch {
    return BOT_FATHER;
  }
}
