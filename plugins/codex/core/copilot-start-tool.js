// The decision and the answers of the Copilot plugin's start tool,
// heyfleet_start_tools (docs/design.md "Copilot plugin", "When Copilot did not
// start the tool server"; 2026-12-28). Copilot sometimes brings back a chat
// without Heyfleet's tool server; the plugin's extension, which Copilot starts
// only when an agent calls the tool, asks Copilot once to start that server
// again by name. This file holds no I/O: it reads the chat's two answers
// (isServerRunning and listConfigured) and says what they mean, and it holds
// the exact texts of the answers and of the line.

export const SERVER = 'heyfleet';

export const ANSWERS = Object.freeze({
  off: 'Heyfleet is off in this chat. No server was started.',
  connected: "Heyfleet's tool server is connected in this chat. Try its tools now.",
  loading: "Heyfleet's tools are starting in this chat. Try them again.",
  askedBefore:
    "This chat already asked Copilot once to start Heyfleet's tool server, and it is still down. " +
    'Ask your user to type /mcp reload in this chat and send it, then try again.',
  startedConnected: "Asked Copilot to start Heyfleet's tool server, and it is connected now. Try its tools now.",
  startedLoading: "Asked Copilot to start Heyfleet's tool server, and it is starting. Try its tools again.",
  startedDown:
    "Asked Copilot to start Heyfleet's tool server, but it does not run. " +
    'Ask your user to type /mcp reload in this chat and send it, then try again.',
  startedUnconfirmed:
    "Asked Copilot to start Heyfleet's tool server, but could not confirm that it runs. " +
    'If you need its tools, ask your user to type /mcp reload in this chat and send it, then try again.',
});

// The reasons of the not-confirmed answer (spec: the list after `<reason>`).
export const REASONS = Object.freeze({
  notListed: 'not listed',
  twice: 'listed more than once',
  otherSource: 'listed from another source',
  turnedOff: 'turned off',
  signIn: 'waiting for a sign-in',
  stopped: 'stopped',
  disagree: 'answers disagree',
  noAnswer: 'no answer',
  closing: 'the chat is closing',
});

export const notConfirmed = (reason) =>
  `Could not confirm that Heyfleet's tools can be started here (${reason}). Nothing was started. ` +
  'If you need them, ask your user to type /mcp reload in this chat and send it, then try again.';

// After a start: what the answer and the end of the line say for each outcome.
const AFTER_START = {
  connected: [ANSWERS.startedConnected, 'it is connected now'],
  loading: [ANSWERS.startedLoading, 'it is starting'],
  down: [ANSWERS.startedDown, 'it does not run'],
};
const UNCONFIRMED = [ANSWERS.startedUnconfirmed, 'not confirmed'];

// [answer, the line's outcome] after a start, for the state the fresh answers
// show (null: they did not confirm one).
export const afterStart = (state) => AFTER_START[state] ?? UNCONFIRMED;

export const lineFor = (chat, outcome) =>
  `heyfleet: Heyfleet's tool server was not running in chat ${chat}; asked Copilot to start it on the agent's request; ${outcome}`;

const STATUSES = new Set(['connected', 'failed', 'needs-auth', 'pending', 'disabled', 'stopped', 'not_configured']);
const DOWN = new Set(['failed', 'not_configured', undefined]);
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

// What the two answers of the chat say about Heyfleet's server: { state } with
// state 'connected', 'loading' or 'down' when they agree on a confirmed entry,
// else { reason } (one of REASONS). It uses only the name, source, plugin,
// on/off, state and tool-list readiness of the entries.
export function readChat(runningAnswer, listAnswer, pluginName) {
  if (!isObject(runningAnswer) || typeof runningAnswer.running !== 'boolean') return { reason: REASONS.noAnswer };
  if (!isObject(listAnswer) || !Array.isArray(listAnswer.servers)) return { reason: REASONS.noAnswer };
  // Every entry must carry its name before any is picked out: an entry that
  // cannot be read could be another `heyfleet`.
  if (!listAnswer.servers.every((entry) => isObject(entry) && typeof entry.name === 'string')) return { reason: REASONS.noAnswer };
  const mine = listAnswer.servers.filter((entry) => entry.name === SERVER);
  if (mine.length === 0) return { reason: REASONS.notListed };
  if (mine.length > 1) return { reason: REASONS.twice };
  const [entry] = mine;
  if (typeof entry.enabled !== 'boolean' || typeof entry.source !== 'string') return { reason: REASONS.noAnswer };
  // No live state at all is allowed (no state); live state that is there must
  // be whole: a known status, and readiness, when given, a real boolean.
  const { live } = entry;
  if (live !== undefined) {
    if (!isObject(live) || !STATUSES.has(live.status)) return { reason: REASONS.noAnswer };
    if (live.toolsLoaded !== undefined && typeof live.toolsLoaded !== 'boolean') return { reason: REASONS.noAnswer };
  }
  const status = live?.status;
  if (entry.source !== 'plugin' || entry.sourcePlugin !== pluginName) return { reason: REASONS.otherSource };
  if (!entry.enabled || status === 'disabled') return { reason: REASONS.turnedOff };
  if (status === 'needs-auth') return { reason: REASONS.signIn };
  if (status === 'stopped') return { reason: REASONS.stopped };
  const runs = runningAnswer.running;
  if (status === 'connected' && runs) return { state: entry.live.toolsLoaded === false ? 'loading' : 'connected' };
  if (status === 'pending' && !runs) return { state: 'loading' };
  if (DOWN.has(status) && !runs) return { state: 'down' };
  return { reason: REASONS.disagree };
}
