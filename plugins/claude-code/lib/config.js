// config.json as `agent-msg setup` wrote it, or null when setup has not run.
import fs from 'node:fs';
import path from 'node:path';
import { agentMsgDir, IDENTITY_FILE } from '../core/identity.js';

export function readSetupConfig(home) {
  const dir = agentMsgDir('claude-code', { home });
  if (!fs.existsSync(path.join(dir, IDENTITY_FILE))) return null;
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));
  } catch {
    return null;
  }
}
