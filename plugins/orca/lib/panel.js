// What Orca's panel in the right sidebar shows and changes (spec chat-views
// "The panel of an app" and "Where each app shows the choice and the panel";
// design decisions 40, 42, 43 and 44 of the change
// hand-over-jobs-with-trust-per-friend).
//
// It runs in bin/panel.js on Node 26, which the worker starts for each request
// of the panel. A change does what the `friends` tool does, through the same
// tools on the same store, so it is recorded the same way. The panel takes,
// gives and moves no names.
//
// Only this panel shows a chat's title: the `title` of the chat in Orca's own
// list of a bot's chats (`orca bot chats --bot <id> --all`, so that a closed
// chat is found too). Only that field is used, and nothing of it is kept. The
// home of an Orca bot is held under the fixed key orca-home:<bot>; it is shown
// as the bot's Home Chat, the chat that list marks home: true, with no time,
// because the key's set_at says when the plugin first set it. The key itself is
// never shown. Orca has no known means to open a chat yet (decision 44), so a
// row has no press.

import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { heyfleetDir, identityReader, resolveIdentity } from '../core/identity.js';
import { openStore } from '../core/store.js';
import { createTools, AT_ONCE_LINE } from '../core/tools.js';
import { topicsReader } from '../core/pubsub.js';
import { STORE_FILE, readSetup, chatsLog, chatsLogReader } from '../core/tool-server.js';
import { readFallback } from '../core/chats.js';
import { listMailboxes } from '../core/mailboxes.js';
import { loginProblem } from '../core/login.js';
import { localTime } from '../core/sent.js';
import { cardKeys } from '../core/directory.js';
import { friendCode } from '../core/friend-code.js';
import { startProblem } from '../core/problems.js';
import { isHomeKey, orcaBots } from './bots.js';

const HARNESS = 'orca';
const ACTIONS = new Set(['add', 'remove', 'jobs']);

const text = (value) => (typeof value === 'string' && value !== '' ? value : null);

// Orca's list of one bot's chats, closed ones too, or null when it cannot be read.
async function chatsOf(orca, botId) {
  try {
    const answer = await orca(['bot', 'chats', '--bot', botId, '--all']);
    const chats = answer?.ok === true ? answer.result?.chats : null;
    return Array.isArray(chats) ? chats.filter((chat) => chat && typeof chat === 'object') : null;
  } catch {
    return null;
  }
}

async function knownBots(orca, home) {
  try {
    const ps = await orca(['worktree', 'ps']);
    return ps?.ok === true ? orcaBots({ ps, home }) : new Map();
  } catch {
    return new Map();
  }
}

// The rows of listMailboxes, as Orca's panel shows them.
export async function orcaMailboxes(rows, { orca, home = os.homedir() } = {}) {
  const list = Array.isArray(rows) ? rows : [];
  const held = list.filter((row) => typeof row?.chat === 'string' && row.chat !== '');
  const bots = held.length > 0 && typeof orca === 'function' ? await knownBots(orca, home) : new Map();
  const lists = new Map(); // bot name -> promise of its chats, asked once
  const chatsFor = (name) => {
    const bot = bots.get(name);
    if (!bot) return Promise.resolve(null);
    if (!lists.has(name)) lists.set(name, chatsOf(orca, bot.id));
    return lists.get(name);
  };
  return Promise.all(
    list.map(async (row) => {
      const { bot, name } = row;
      const fallback = row.fallback === true;
      if (isHomeKey(row.chat)) {
        const chats = await chatsFor(bot);
        const homeChat = chats?.find((chat) => chat.home === true && text(chat.id)) ?? null;
        return { bot, name, chat: homeChat ? homeChat.id : null, title: text(homeChat?.title), since: null, homeChat: true, fallback };
      }
      if (typeof row.chat === 'string' && row.chat !== '') {
        const chats = await chatsFor(bot);
        const found = chats?.find((chat) => chat.id === row.chat) ?? null;
        return { bot, name, chat: row.chat, title: text(found?.title), since: row.since ?? null, homeChat: false, fallback };
      }
      return { bot, name, chat: null, title: null, since: null, homeChat: false, fallback };
    }),
  );
}

// The system clipboard, for the button that copies the friend code: pbcopy on
// a Mac, xclip on Linux, clip on Windows. It settles when the command exits, not
// when its output closes: xclip leaves a helper behind that holds the clipboard
// and its standard output and error, so those are not piped at all. An input
// that the command does not read is no error of its own; its exit code says.
export function systemCopy(value, { platform = process.platform, env = process.env, timeoutMs = 5000 } = {}) {
  const command = platform === 'darwin' ? 'pbcopy' : platform === 'win32' ? 'clip' : 'xclip';
  const args = command === 'xclip' ? ['-selection', 'clipboard'] : [];
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(command, args, { stdio: ['pipe', 'ignore', 'ignore'], env, shell: false });
    } catch (error) {
      reject(error);
      return;
    }
    let done = false;
    const finish = (error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve();
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(new Error(`${command} did not finish in time`));
    }, timeoutMs);
    child.once('error', finish);
    child.once('exit', (code, signal) => finish(code === 0 ? null : new Error(`${command} ended with ${signal ?? code}`)));
    child.stdin.on('error', () => {});
    child.stdin.end(String(value));
  });
}

// Opens what the panel needs, or null when Heyfleet is not set up for Orca.
function open({ home, clock }) {
  const dir = heyfleetDir(HARNESS, { home });
  const ready = readSetup(dir);
  if (!ready) return null;
  const { config, robot } = ready;
  const identity = identityReader(dir);
  const store = openStore(path.join(dir, STORE_FILE));
  const address = `${config.person}/${config.machine}/${HARNESS}`;
  const tools = createTools({
    store,
    identity,
    address,
    account: config.account,
    robot,
    fallback: () => readFallback(dir),
    log: chatsLog(dir),
    readChatsLog: chatsLogReader(dir),
    checkConfig: topicsReader(dir, config),
    clock,
    home,
  });
  const ownCode = () => {
    const current = resolveIdentity(identity);
    return friendCode({ id: current.id, ...cardKeys(current) });
  };
  return { dir, store, tools, address, ownCode };
}

async function stateOf(opened, { home, orca, clock }) {
  const { dir, store, tools, address, ownCode } = opened;
  const listed = await tools.friends({ action: 'list' });
  const problem = loginProblem(store);
  const rows = listMailboxes(store, { fallback: () => readFallback(dir), now: clock() });
  const mailboxes = (await orcaMailboxes(rows, { orca, home })).map((row) => ({
    ...row,
    sinceText: row.since === null ? null : localTime(row.since),
  }));
  return {
    setup: true,
    app: 'Orca',
    connected: problem === null,
    problem,
    address,
    code: ownCode(),
    atOnceLine: AT_ONCE_LINE,
    friends: listed.friends,
    addedYou: listed.addedYou,
    mailboxes,
  };
}

function notSetUp(error) {
  return error ? { setup: false, problem: startProblem(error, HARNESS) } : { setup: false };
}

export async function panelState({ home = os.homedir(), orca, clock = Date.now } = {}) {
  let opened;
  try {
    opened = open({ home, clock });
  } catch (error) {
    return notSetUp(error);
  }
  if (!opened) return notSetUp();
  try {
    return await stateOf(opened, { home, orca, clock });
  } finally {
    opened.store.close();
  }
}

export async function panelChange(input, { home = os.homedir(), orca, clock = Date.now, copy = systemCopy } = {}) {
  const { action, code, address, start } = input && typeof input === 'object' ? input : {};
  let opened;
  try {
    opened = open({ home, clock });
  } catch (error) {
    return { status: 'refused', text: 'Heyfleet is not set up for Orca', state: notSetUp(error) };
  }
  if (!opened) return { status: 'refused', text: 'Heyfleet is not set up for Orca', state: notSetUp() };
  try {
    let result;
    if (ACTIONS.has(action)) {
      result = await opened.tools.friends({ action, code, address, start });
    } else if (action === 'copy') {
      try {
        await copy(opened.ownCode());
        result = { status: 'ok', text: 'The friend code is copied.' };
      } catch {
        result = { status: 'failed', text: 'The friend code could not be copied; select it in the panel and copy it.' };
      }
    } else {
      result = { status: 'refused', text: 'action must be add, remove, jobs or copy' };
    }
    return { status: result.status, text: result.text, state: await stateOf(opened, { home, orca, clock }) };
  } finally {
    opened.store.close();
  }
}
