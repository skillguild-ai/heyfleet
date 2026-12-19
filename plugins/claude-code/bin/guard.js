#!/usr/bin/env node
// PreToolUse hook: the deny rule for ~/.agent-msg.
// Off outside the desktop app: it exits at once, before reading its input.
import os from 'node:os';
import { guardHook, pluginOn } from '../lib/plugin.js';
import { readInput } from './stdin.js';

if (!pluginOn(process.env)) process.exit(0);
const input = await readInput();
const out = guardHook({ env: process.env, home: os.homedir(), input });
if (out) process.stdout.write(`${out}\n`);
