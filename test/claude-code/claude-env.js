// The environment of every `claude` child that a test starts. Not a test file
// (no .test.js suffix). One helper for all such tests, so that they cannot
// drift apart (2026-12-29; until then an older test gave claude the caller's
// whole environment, while a newer one had a clean copy of its own).
//
// No ORCA_ variable, nothing of the Claude Code session that runs the tests,
// no key; a scratch config folder and HOME, so that the caller's settings are
// not used; and always no nonessential traffic (no usage data, no update
// check), whatever the parent has.

import fs from 'node:fs';
import path from 'node:path';

export function claudeEnv(dir, parent = process.env) {
  const env = {};
  for (const [k, v] of Object.entries(parent)) {
    if (k.startsWith('ORCA_') || k.startsWith('CLAUDE') || k.startsWith('ANTHROPIC_')) continue;
    env[k] = v;
  }
  const config = path.join(dir, 'claude-config');
  const home = path.join(dir, 'claude-home');
  fs.mkdirSync(config, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  return { ...env, CLAUDE_CONFIG_DIR: config, HOME: home, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' };
}
