// The environment of every `claude` child that a test starts, and the only
// way a test starts one. Not a test file (no .test.js suffix). One helper for
// all such tests, so that they cannot drift apart (2026-12-29; until then an
// older test gave claude the caller's whole environment, while a newer one had
// a clean copy of its own, and a launch that lost its env argument inherited
// the caller's environment unseen).
//
// No ORCA_ variable, nothing of the Claude Code session that runs the tests,
// no key; a scratch config folder and HOME, so that the caller's settings are
// not used; and always no nonessential traffic (no usage data, no update
// check), whatever the parent has.

import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

export function claudeEnv(dir, parent = process.env) {
  const env = {};
  for (const [k, v] of Object.entries(parent)) {
    if (k.startsWith('ORCA_') || k.startsWith('CLAUDE') || k.startsWith('ANTHROPIC_')) continue;
    env[k] = v;
  }
  // Windows spells the search path `Path` and ignores the case of a name, but
  // this plain copy does not, so give it as `PATH` (2027-01-01).
  const spelled = Object.hasOwn(env, 'PATH') ? undefined : Object.keys(env).find((k) => k.toUpperCase() === 'PATH');
  if (spelled !== undefined) {
    env.PATH = env[spelled];
    delete env[spelled];
  }
  const config = path.join(dir, 'claude-config');
  const home = path.join(dir, 'claude-home');
  fs.mkdirSync(config, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  return { ...env, CLAUDE_CONFIG_DIR: config, HOME: home, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' };
}

// The env of a start of claude, from the caller's options and extra
// variables: `extra` adds variables (such as CLAUDE_CODE_ENTRYPOINT) but
// cannot change the scratch folders or the traffic setting.
function startEnv(dir, options, extra) {
  if (typeof dir !== 'string' || dir === '') throw new TypeError('a start of claude needs the scratch folder of the test');
  if ('env' in options) throw new TypeError('a start of claude builds its env itself; pass extra variables instead');
  const clean = claudeEnv(dir);
  return {
    ...clean,
    ...extra,
    CLAUDE_CONFIG_DIR: clean.CLAUDE_CONFIG_DIR,
    HOME: clean.HOME,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: clean.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC,
  };
}

export function spawnClaude(dir, args, options = {}, extra = {}) {
  const env = startEnv(dir, options, extra);
  return spawn('claude', args, { ...options, env });
}

export function spawnSyncClaude(dir, args, options = {}, extra = {}) {
  const env = startEnv(dir, options, extra);
  return spawnSync('claude', args, { ...options, env });
}
