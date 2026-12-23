#!/usr/bin/env node
// UserPromptSubmit hook: the fixed hint for notices newly claimed for this chat.
// Off outside the desktop app: it exits at once, before reading its input.
import os from 'node:os';
import { pluginOn, promptHook } from '../lib/plugin.js';
import { readInput } from './stdin.js';

if (!pluginOn(process.env)) process.exit(0);
const input = await readInput();
const out = promptHook({ env: process.env, home: os.homedir(), input, parentPid: process.ppid });
if (out) process.stdout.write(`${out}\n`);
