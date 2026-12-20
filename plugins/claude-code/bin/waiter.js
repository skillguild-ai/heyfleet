#!/usr/bin/env node
// Stop hook, and SessionStart hook on `resume` (task 31.2), run with async and
// asyncRewake: waits for a wake-on notice for this chat's bot, then exits 2
// with the fixed hint, which wakes the idle chat.
import os from 'node:os';
import { pluginOn, waiter } from '../lib/plugin.js';
import { readInput } from './stdin.js';

// Off outside the desktop app: it exits at once, before reading its input.
if (!pluginOn(process.env)) process.exit(0);
const input = await readInput();
const stop = new AbortController();
for (const name of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(name, () => stop.abort());
const { code, stderr } = await waiter({ env: process.env, home: os.homedir(), input, parentPid: process.ppid, signal: stop.signal });
if (stop.signal.aborted) process.exit(0);
if (stderr) process.stderr.write(stderr);
process.exit(code);
