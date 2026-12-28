// The Copilot plugin's start tool, heyfleet_start_tools, as the extension in
// com.github.copilot/extensions/heyfleet/ runs it (docs/design.md "Copilot
// plugin", "When Copilot did not start the tool server"; 2026-12-28).
//
// Copilot lists the tool from extension.json and starts the extension only
// when an agent calls it, marking that start with
// COPILOT_EXTENSION_INITIALIZATION=module. Started any other way (a version of
// Copilot that does not read the declaration starts it at each chat load),
// runExtension joins nothing and resolves null, and the extension ends.
// Otherwise it joins the chat with the one declared tool and listens for the
// chat's shutdown report. Each call, one at a time:
//
// 1. Off (no control of the chat called): the plugin's off-switch for this
//    process and the chat's record (gate.js hookOn), or Heyfleet not set up
//    for Copilot (identity.json and config.json, by their presence only).
// 2. The two questions, isServerRunning and listConfigured, read by
//    core/copilot-start-tool.js readChat: connected, loading, down, or a
//    reason why nothing is confirmed.
// 3. Down, and this process has not asked yet: one start by name, then the two
//    questions again, and one line to standard error.
//
// After the shutdown report no control is called: each call not yet answered
// gets its answer at once, and what Copilot answers later leads to nothing.
// The line is best effort and never waited for (lineWriter below).
// The input of a call is ignored. Nothing is written to disk, nothing of the
// store is opened, no service is contacted. All lookups are synchronous, so
// only Copilot's own answers make a call wait.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { hookOn } from './gate.js';
import { heyfleetDir } from '../core/identity.js';
import { ANSWERS, REASONS, SERVER, afterStart, lineFor, notConfirmed, readChat } from '../core/copilot-start-tool.js';

const pluginRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const DECLARATION_FILE = path.join(pluginRoot, 'com.github.copilot', 'extensions', 'heyfleet', 'extension.json');

const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

// The line, best effort, to a stream (standard error by default), taken only
// when there is a line. Taking process.stderr opens it, which sets its pipe
// non-blocking; the line then goes once straight to the stream's descriptor,
// so no write request stays behind to keep the process alive, and no answer,
// shutdown or exit waits for it. A full pipe (EAGAIN) or any other error
// throws, and finish drops the line. A stream that is destroyed, ended or
// still holds queued bytes is left untouched: no write, no listener, no
// event; one with no descriptor too, since Node refuses that descriptor
// before any write. (A process writes at most one line.)
function lineWriter(streamOf) {
  let stream = null;
  return (line) => {
    stream ??= streamOf();
    if (stream.destroyed || stream.writableEnded || stream.writableLength > 0) return;
    fs.writeSync(stream.fd, `${line}\n`); // a throw is caught by finish below
  };
}

// Heyfleet is set up for Copilot: both files are there. Presence only; a
// lookup that throws counts as not there.
function setUp(home, exists) {
  const dir = heyfleetDir('copilot', { home });
  const there = (name) => {
    try {
      return exists(path.join(dir, name)) === true;
    } catch {
      return false;
    }
  };
  const identity = there('identity.json');
  const config = there('config.json');
  return identity && config;
}

// A control's answer as a promise, also when the control throws at once.
function ask(control, ...args) {
  try {
    return Promise.resolve(control(...args));
  } catch (error) {
    return Promise.reject(error);
  }
}

export async function runExtension(options = {}) {
  const {
    env = process.env, join, home = os.homedir(), exists = fs.existsSync,
    pid, exeOf, parentOf,
  } = options;
  const writeLine = options.writeLine ?? lineWriter(() => options.stderr ?? process.stderr);
  if (env?.COPILOT_EXTENSION_INITIALIZATION !== 'module') return null;
  const pluginName = options.pluginName ?? readJson(path.join(pluginRoot, 'plugin.json')).name;
  const [tool] = readJson(DECLARATION_FILE).tools;

  let session = null;
  let asked = false; // this process asked for its one start
  let closing = false; // Copilot reported the chat's shutdown
  let queue = Promise.resolve();
  const open = new Set(); // calls not yet answered

  // Answers a call once; after its start, with the line.
  const finish = (call, answer, outcome) => {
    if (call.done) return;
    call.done = true;
    open.delete(call);
    if (outcome !== undefined) {
      try {
        writeLine(lineFor(session.sessionId, outcome));
      } catch {
        // a line that cannot be written changes nothing
      }
    }
    call.resolve(answer);
  };
  const finishStarted = (call, state) => {
    const [answer, outcome] = afterStart(state);
    finish(call, answer, outcome);
  };

  const questions = async () => {
    const mcp = session.rpc.mcp;
    try {
      const [running, list] = await Promise.all([
        ask((arg) => mcp.isServerRunning(arg), { serverName: SERVER }),
        ask(() => mcp.listConfigured()),
      ]);
      return readChat(running, list, pluginName);
    } catch {
      return { reason: REASONS.noAnswer };
    }
  };

  const run = async (call) => {
    if (call.done) return;
    const on = hookOn({ env, sessionId: session.sessionId, home, pid, exeOf, parentOf }) && setUp(home, exists);
    if (!on) return finish(call, ANSWERS.off);
    const before = await questions();
    if (call.done) return;
    if (before.state === 'connected') return finish(call, ANSWERS.connected);
    if (before.state === 'loading') return finish(call, ANSWERS.loading);
    if (before.state !== 'down') return finish(call, notConfirmed(before.reason));
    if (asked) return finish(call, ANSWERS.askedBefore);
    asked = true;
    call.started = true;
    let refused = false;
    try {
      await ask((arg) => session.rpc.mcp.startServer(arg), { serverName: SERVER });
    } catch {
      refused = true;
    }
    if (call.done) return;
    // The two questions again, also after a refused start; its outcome then
    // stays not confirmed, whatever they say.
    const after = await questions();
    if (call.done) return;
    finishStarted(call, refused ? null : after.state ?? null);
  };

  const handler = () =>
    new Promise((resolve) => {
      const call = { resolve, done: false, started: false };
      if (closing) return finish(call, notConfirmed(REASONS.closing));
      open.add(call);
      queue = queue.then(() => run(call)).catch(() => {
        // an error ends the call with the answer for the case it reached
        if (call.started) finishStarted(call, null);
        else finish(call, notConfirmed(REASONS.noAnswer));
      });
    });

  const onShutdown = () => {
    if (closing) return;
    closing = true;
    for (const call of [...open]) {
      if (call.started) finishStarted(call, null);
      else finish(call, notConfirmed(REASONS.closing));
    }
  };

  // The declaration itself, so that what joins cannot drift from what Copilot lists.
  session = await join({ tools: { definitions: [{ ...tool, handler }] } });
  session.on('session.shutdown', onShutdown);
  return session;
}
