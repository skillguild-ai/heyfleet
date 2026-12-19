#!/usr/bin/env node
// PostToolUse hook on the agent-msg tools: records which bot this chat is.
// Off outside the desktop app: it exits at once, before reading its input.
import os from 'node:os';
import { bindHook, pluginOn } from '../lib/plugin.js';
import { readInput } from './stdin.js';

if (!pluginOn(process.env)) process.exit(0);
const input = await readInput();
bindHook({ env: process.env, home: os.homedir(), input });
