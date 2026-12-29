#!/usr/bin/env node
// PostToolUse and PostToolUseFailure hook: the fixed hint for notices newly
// claimed for this chat, after a tool call in a running turn. It never blocks
// or changes the tool call: it exits 0 also when something fails, and then
// prints nothing.
// Off outside the desktop app: it exits at once, before reading its input.
import os from 'node:os';
import { pluginOn, toolHook } from '../lib/plugin.js';
import { readInput } from './stdin.js';

if (!pluginOn(process.env)) process.exit(0);
try {
  const input = await readInput();
  const out = toolHook({ env: process.env, home: os.homedir(), input });
  if (out) process.stdout.write(`${out}\n`);
} catch (error) {
  process.stderr.write(`heyfleet tool hook: ${error?.message ?? error}\n`);
}
process.exitCode = 0;
