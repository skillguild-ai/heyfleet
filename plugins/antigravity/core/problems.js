// What a line about a failing part of the mailroom may say, and when a problem
// is a new one (spec message-delivery "A mailroom that fails says so once").
// These lines get copied, so they hold no token, key, account, path or text of
// a message.

import { performance } from 'node:perf_hooks';
import { IDENTITY_FILE } from './identity.js';
import { appNameFor, CONFIG_CHANGED, CONFIG_UNREADABLE } from './pubsub.js';
import { STORE_FILE } from './setup.js';

// Known by name: each plugin has its own copy of these classes.
const MESSAGE_PROBLEM = 'MessageProblem';
const SAFE_MESSAGE = new Set(['PubSubError', 'CertsError', MESSAGE_PROBLEM]);

const IDENTITY_PROBLEM = 'HEYFLEET_IDENTITY';

// The loops try again within minutes, so a problem that has not come back for
// this long was over.
const PROBLEM_OVER_MS = 10 * 60_000;

// Our own errors hold no secret and no text of a message. Another error can
// quote what it failed on (JSON.parse does), so only its kind is said.
export function problemText(error) {
  if (SAFE_MESSAGE.has(error?.name)) return error.message;
  if (error?.code === CONFIG_CHANGED || error?.code === CONFIG_UNREADABLE) return error.message.replace(/\.$/, '');
  // Its message holds the path.
  if (error?.code === IDENTITY_PROBLEM) return `${IDENTITY_FILE} is damaged or cannot be read`;
  if (error?.code === 'ERR_SQLITE_ERROR') return `${STORE_FILE}: ${error.errstr}`;
  if (!(error instanceof Error)) return 'an unknown error';
  return error.code === undefined ? error.name : `${error.name} ${error.code}`;
}

// What a program says when it cannot start, and a tool that cannot answer. A
// damaged config.json or identity.json gets the safe words and the step; any
// other error is said as it is.
export function startProblem(error, harness) {
  if (error?.code === CONFIG_UNREADABLE || error?.code === IDENTITY_PROBLEM) {
    const app = appNameFor(harness) ?? harness;
    return `${problemText(error)}. Ask your agent to check Heyfleet's status for ${app}`;
  }
  return error?.message ?? String(error);
}

// Gives (text) => boolean: whether that text is a new problem.
export function newProblems({ now = () => performance.now() } = {}) {
  const lastSeen = new Map();
  return (text) => {
    const at = now();
    const last = lastSeen.get(text);
    lastSeen.set(text, at);
    return last === undefined || at - last >= PROBLEM_OVER_MS;
  };
}

// Why a message failed, for an onError that may log the message as it is: the
// safe words, and nothing else of the error.
export function messageProblem(text) {
  const problem = new Error(text);
  problem.name = MESSAGE_PROBLEM;
  return problem;
}
