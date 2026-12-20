#!/usr/bin/env node
// PreToolUse hook on the agent-msg tools: gives the call a one-time ticket
// for this chat, so the tool server knows which chat calls.
// Off outside the desktop app: it exits at once, before reading its input.
import os from 'node:os';
import { chatHook, pluginOn } from '../lib/plugin.js';
import { readInput } from './stdin.js';

if (!pluginOn(process.env)) process.exit(0);
const input = await readInput();
const out = chatHook({ env: process.env, home: os.homedir(), input });
if (out) process.stdout.write(`${out}\n`);
