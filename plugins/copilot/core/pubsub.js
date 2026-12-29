// Pub/Sub REST over fetch (docs/design.md, "Talking to Google without a library").
// Tokens come from the caller's token helper (core/gcloud-tokens.js)
// for a named account. The token goes only into the Authorization header.
// Nothing here logs, and no error carries a token, message data, an attribute
// value or the text of Google's answer.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { DEFAULT_TAKEOVER_MS } from './lease.js';

export const MAX_PULL_MESSAGES = 50;
export const ACK_DEADLINE_SECONDS = 60;
export const RETENTION_SECONDS = 604800; // 7 days

export const MAX_PULL_TIMEOUT_MS = DEFAULT_TAKEOVER_MS; // the lease expires after 45 s (docs/design.md)
const MAX_BACKOFF_MS = 60000;

const RETRYABLE = new Set(['RATE_LIMITED', 'UNAVAILABLE', 'TIMEOUT', 'NETWORK']);

export class PubSubError extends Error {
  constructor(code, message, status) {
    super(message);
    this.name = 'PubSubError';
    this.code = code;
    this.status = status;
    this.retryable = RETRYABLE.has(code);
  }
}

function codeFor(status) {
  if (status === 401) return 'UNAUTHENTICATED';
  if (status === 403) return 'PERMISSION_DENIED';
  if (status === 404) return 'NOT_FOUND';
  if (status === 409) return 'ALREADY_EXISTS';
  if (status === 429) return 'RATE_LIMITED';
  if (status >= 500 && status <= 599) return 'UNAVAILABLE';
  return 'BAD_REQUEST';
}

const ID = /^[a-z2-7]{26}$/;

export function inboxFilter(id) {
  if (typeof id !== 'string' || !ID.test(id)) throw new TypeError('inboxFilter needs a 26-character lowercase base32 id');
  return `attributes.to = "${id}"`;
}

export function backoffMs(attempt) {
  return Math.min(1000 * 2 ** attempt, MAX_BACKOFF_MS);
}

export const MESSAGES_TOPIC = 'messages';
export const DIRECTORY_TOPIC = 'directory';

const NAME = /^[A-Za-z][A-Za-z0-9._~+%-]{2,254}$/;

export function isPubSubName(name) {
  return typeof name === 'string' && NAME.test(name) && !name.toLowerCase().startsWith('goog');
}

// Reads optional messagesTopic / directoryTopic overrides from a parsed
// config.json object. Omitted fields default to MESSAGES_TOPIC /
// DIRECTORY_TOPIC; non-object configs and invalid or colliding values are
// returned in `problems`.
export function topicsFromConfig(config) {
  if (config === null || typeof config !== 'object' || Array.isArray(config)) {
    return {
      messagesTopic: undefined,
      directoryTopic: undefined,
      problems: ['config.json does not hold a valid setup object.'],
    };
  }
  const problems = [];
  const hasMessages = config.messagesTopic !== undefined;
  const hasDirectory = config.directoryTopic !== undefined;
  const messagesTopic = hasMessages ? config.messagesTopic : MESSAGES_TOPIC;
  const directoryTopic = hasDirectory ? config.directoryTopic : DIRECTORY_TOPIC;
  if (hasMessages && !isPubSubName(messagesTopic)) {
    problems.push('messagesTopic must be a valid Pub/Sub topic name (3 to 255 characters starting with a letter, not goog*).');
  }
  if (hasDirectory && !isPubSubName(directoryTopic)) {
    problems.push('directoryTopic must be a valid Pub/Sub topic name (3 to 255 characters starting with a letter, not goog*).');
  }
  if (problems.length === 0 && messagesTopic === directoryTopic) {
    problems.push('messagesTopic and directoryTopic must be different topics.');
  }
  return {
    messagesTopic: isPubSubName(messagesTopic) ? messagesTopic : undefined,
    directoryTopic: isPubSubName(directoryTopic) ? directoryTopic : undefined,
    problems,
  };
}

export function requireTopics(config) {
  const { messagesTopic, directoryTopic, problems } = topicsFromConfig(config);
  if (problems.length > 0) throw unreadable(new TypeError(`config.json: ${problems.join(' ')}`));
  return { messagesTopic, directoryTopic };
}

function unreadable(error) {
  error.code = CONFIG_UNREADABLE;
  return error;
}

// What config.json holds. The error of JSON.parse quotes the text around the
// fault, a piece of the account for example, so it never leaves here.
export function readConfigFile(dir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));
  } catch {
    throw unreadable(new Error('config.json could not be read or is not valid JSON'));
  }
}

export const CONFIG_CHANGED = 'HEYFLEET_CONFIG_CHANGED';
export const CONFIG_CHANGE_KEY = Symbol('configChangeKey');
export const CONFIG_UNREADABLE = 'HEYFLEET_CONFIG_UNREADABLE';

export const APP_NAMES = Object.freeze({
  'claude-code': 'Claude',
  codex: 'Codex',
  orca: 'Orca',
  antigravity: 'Antigravity',
  copilot: 'GitHub Copilot',
});

export function appNameFor(harness) {
  return APP_NAMES[harness] ?? null;
}

export function restartAdvice(harness) {
  const app = appNameFor(harness);
  return app ? `quit ${app} and open it again` : 'quit the app and open it again';
}

export function normAddressPart(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().toLowerCase();
  return trimmed === '' ? null : trimmed;
}

// Validates the initial config snapshot immediately and binds it to the
// project, account, robot, person and machine used to build the client and
// address. Each reload re-reads and validates config.json, rejecting damaged
// documents, invalid or colliding topic pairs, or a project/account/robot/
// person/machine change (including a field missing where it stood before or
// added where it was missing) that needs the app to be quit and opened again.
// The code of the error says which: CONFIG_UNREADABLE or CONFIG_CHANGED.
export function topicsReader(dir, initialConfig) {
  requireTopics(initialConfig);
  const boundHarness = initialConfig.harness;
  const boundProject = initialConfig.project;
  const boundAccount = initialConfig.account;
  const boundRobot = initialConfig.robot ?? null;
  const boundPerson = normAddressPart(initialConfig.person);
  const boundMachine = normAddressPart(initialConfig.machine);
  return () => {
    const config = readConfigFile(dir);
    const topics = requireTopics(config);
    const nextPerson = normAddressPart(config.person);
    const nextMachine = normAddressPart(config.machine);
    const changed = [];
    if (config.project !== boundProject) changed.push('project');
    if (config.account !== boundAccount) changed.push('account');
    if ((config.robot ?? null) !== boundRobot) changed.push('robot');
    const addressChanged = [];
    if (nextPerson !== boundPerson) addressChanged.push('person');
    if (nextMachine !== boundMachine) addressChanged.push('machine');
    if (addressChanged.length > 0) changed.push(`address (${addressChanged.join(', ')})`);
    if (changed.length > 0) {
      const error = new Error(
        `config.json changed ${changed.join(', ')}; ${restartAdvice(boundHarness)} to restart it`,
      );
      error.code = CONFIG_CHANGED;
      error[CONFIG_CHANGE_KEY] = createHash('sha256')
        .update(
          JSON.stringify([
            config.project ?? null,
            config.account ?? null,
            config.robot ?? null,
            nextPerson,
            nextMachine,
          ]),
        )
        .digest('hex');
      throw error;
    }
    return topics;
  };
}

function needName(name, what, op) {
  if (!isPubSubName(name)) {
    throw new TypeError(`${op} needs a valid ${what} name`);
  }
}

const needText = (value, what) => {
  if (typeof value !== 'string' || !value) throw new TypeError(`createPubSub needs ${what}`);
};

const abortedError = (op, name) => new PubSubError('ABORTED', `${op} ${name}: aborted`);

function awaitToken(promise, op, name, signal) {
  if (!signal) return promise;
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(abortedError(op, name));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      promise.catch(() => {});
      reject(abortedError(op, name));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

async function waitRetry(sleepFn, ms, signal) {
  if (!signal) {
    await sleepFn(ms);
    return;
  }
  if (signal.aborted) return;
  if (sleepFn === delay) {
    await delay(ms, undefined, { signal, ref: false }).catch(() => {});
    return;
  }
  await new Promise((resolve, reject) => {
    const onAbort = () => resolve();
    signal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve()
      .then(() => sleepFn(ms, { signal }))
      .then(
        () => {
          signal.removeEventListener('abort', onAbort);
          resolve();
        },
        (err) => {
          signal.removeEventListener('abort', onAbort);
          if (signal.aborted) resolve();
          else reject(err);
        },
      );
  });
}

export function createPubSub({
  project,
  account,
  impersonate,
  tokens,
  endpoint = 'https://pubsub.googleapis.com',
  timeoutMs = 30000,
  pullTimeoutMs = 40000,
  attempts = 3,
  sleep = delay,
  random = Math.random,
  // (ms, op) => the AbortSignal that ends one request when its time is up; a
  // test fires it itself instead of waiting on the clock (2026-12-29).
  timeoutSignal = (ms) => AbortSignal.timeout(ms),
} = {}) {
  needText(project, 'project');
  needText(account, 'account');
  if (typeof tokens?.accessToken !== 'function') throw new TypeError('createPubSub needs tokens');
  if (!(pullTimeoutMs > 0 && pullTimeoutMs < MAX_PULL_TIMEOUT_MS)) {
    throw new TypeError(`createPubSub needs pullTimeoutMs above 0 and under ${MAX_PULL_TIMEOUT_MS}`);
  }
  if (!Number.isInteger(attempts) || attempts < 1) throw new TypeError('createPubSub needs attempts of 1 or more');
  const base = `${endpoint.replace(/\/+$/, '')}/v1/projects/${encodeURIComponent(project)}`;
  const pulling = new Set();

  // guard, when given, runs after the token lookup and before each request,
  // retries included. If it throws, its error propagates at once: no request,
  // no retry (the mailroom passes its lease check).
  async function once(op, name, method, path, body, timeout, guard, signal) {
    if (signal?.aborted) throw abortedError(op, name);
    const token = signal
      ? await awaitToken(Promise.resolve(tokens.accessToken({ account, impersonate })), op, name, signal)
      : await tokens.accessToken({ account, impersonate });
    guard?.();
    if (signal?.aborted) throw abortedError(op, name);
    const headers = { Authorization: `Bearer ${token}` };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const timer = timeoutSignal(timeout, op);
    const requestSignal = signal ? AbortSignal.any([timer, signal]) : timer;
    let res;
    try {
      res = await fetch(base + path, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: requestSignal,
      });
    } catch (err) {
      if (signal?.aborted) throw abortedError(op, name);
      if (err?.name === 'TimeoutError') throw new PubSubError('TIMEOUT', `${op} ${name}: no answer within ${timeout} ms`);
      const error = new PubSubError('NETWORK', `${op} ${name}: request failed (${err?.cause?.code ?? err?.name ?? 'error'})`);
      // The cause's code (ENOTFOUND, ECONNREFUSED, ...) tells a publish that
      // never left this machine from one whose answer was lost.
      error.networkCode = err?.cause?.code;
      throw error;
    }
    if (!res.ok) {
      // The status decides the error; the body is dropped unread, so a
      // body cut off after a 403 is still a 403.
      const code = codeFor(res.status);
      await res.body?.cancel().catch(() => {});
      throw new PubSubError(code, `${op} ${name}: HTTP ${res.status} ${code}`, res.status);
    }
    let text;
    try {
      text = await res.text();
    } catch (err) {
      if (signal?.aborted) throw abortedError(op, name);
      if (err?.name === 'TimeoutError') throw new PubSubError('TIMEOUT', `${op} ${name}: no answer within ${timeout} ms`);
      throw new PubSubError('NETWORK', `${op} ${name}: answer cut off`);
    }
    let json;
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = undefined;
    }
    if (json === null || typeof json !== 'object' || Array.isArray(json)) {
      throw new PubSubError('BAD_RESPONSE', `${op} ${name}: answer is not a JSON object`, res.status);
    }
    return json;
  }

  // Retries a retryable error up to `tries` in all, with jitter: each sleep
  // lies between half and all of backoffMs(attempt), so clients that fail
  // together do not retry together.
  async function call(op, name, method, path, body, timeout = timeoutMs, tries = attempts, guard = undefined, signal = undefined, onRetry = undefined) {
    for (let attempt = 0; ; attempt++) {
      if (signal?.aborted) throw abortedError(op, name);
      try {
        return await once(op, name, method, path, body, timeout, guard, signal);
      } catch (err) {
        if (err instanceof PubSubError && err.retryable && signal?.aborted) throw abortedError(op, name);
        if (!(err instanceof PubSubError) || !err.retryable || attempt + 1 >= tries) {
          if (attempt > 0 && err instanceof Error && err.code !== 'ABORTED') err.afterRetry = true;
          throw err;
        }
        onRetry?.();
        await waitRetry(sleep, Math.round(backoffMs(attempt) * (0.5 + random() / 2)), signal);
        if (signal?.aborted) throw abortedError(op, name);
      }
    }
  }

  async function publish(topic, messages, { guard } = {}) {
    needName(topic, 'topic', 'publish');
    if (!Array.isArray(messages) || messages.length === 0) throw new TypeError('publish needs a non-empty array of messages');
    const body = {
      messages: messages.map((message) => {
        if (!(message?.data instanceof Uint8Array)) throw new TypeError('publish needs data as bytes');
        const attributes = message.attributes ?? {};
        if (typeof attributes !== 'object' || Array.isArray(attributes)) throw new TypeError('publish needs attributes as an object');
        for (const value of Object.values(attributes)) {
          if (typeof value !== 'string') throw new TypeError('publish needs string attribute values');
        }
        const data = Buffer.from(message.data.buffer, message.data.byteOffset, message.data.byteLength).toString('base64');
        return { data, attributes: { ...attributes } };
      }),
    };
    // One attempt only, always. If Google accepted a publish and the reply was
    // lost, a retry here could make a second Pub/Sub message, and a later
    // error would hide the first unknown outcome. The caller (the outbox
    // drain) retries with the same message id, and the receiver drops
    // a repeat by that id.
    const json = await call('publish', topic, 'POST', `/topics/${encodeURIComponent(topic)}:publish`, body, timeoutMs, 1, guard);
    if (!Array.isArray(json.messageIds)) throw new PubSubError('BAD_RESPONSE', `publish ${topic}: answer has no messageIds`);
    return json.messageIds;
  }

  // onRetry() is told of each try that failed and is repeated here: Google can
  // have handed out messages in it, which come again only after the ack deadline.
  async function pull(subscription, { maxMessages = MAX_PULL_MESSAGES, guard, signal, onRetry } = {}) {
    needName(subscription, 'subscription', 'pull');
    if (!Number.isInteger(maxMessages) || maxMessages < 1 || maxMessages > MAX_PULL_MESSAGES) {
      throw new TypeError(`pull needs maxMessages from 1 to ${MAX_PULL_MESSAGES}`);
    }
    if (signal !== undefined && !(signal instanceof AbortSignal)) {
      throw new TypeError('pull needs signal as an AbortSignal');
    }
    if (pulling.has(subscription)) throw new PubSubError('BUSY', `pull ${subscription}: a pull is already in flight`);
    pulling.add(subscription);
    try {
      const json = await call('pull', subscription, 'POST', `/subscriptions/${encodeURIComponent(subscription)}:pull`, { maxMessages }, pullTimeoutMs, attempts, guard, signal, onRetry);
      const received = json.receivedMessages ?? [];
      if (!Array.isArray(received)) throw new PubSubError('BAD_RESPONSE', `pull ${subscription}: receivedMessages is not a list`);
      return received.map((item) => {
        const message = item?.message ?? {};
        return {
          ackId: item?.ackId,
          messageId: message.messageId,
          publishTime: message.publishTime,
          data: Buffer.from(message.data ?? '', 'base64'),
          attributes: message.attributes ?? {},
        };
      });
    } finally {
      pulling.delete(subscription);
    }
  }

  async function acknowledge(subscription, ackIds, { guard } = {}) {
    needName(subscription, 'subscription', 'acknowledge');
    if (!Array.isArray(ackIds) || ackIds.length === 0 || !ackIds.every((id) => typeof id === 'string' && id)) {
      throw new TypeError('acknowledge needs a non-empty array of ack ids');
    }
    await call('acknowledge', subscription, 'POST', `/subscriptions/${encodeURIComponent(subscription)}:acknowledge`, { ackIds }, timeoutMs, attempts, guard);
  }

  async function seek(subscription, time, { guard } = {}) {
    needName(subscription, 'subscription', 'seek');
    const ms = time instanceof Date ? time.getTime() : time;
    if (typeof ms !== 'number' || !Number.isFinite(ms)) throw new TypeError('seek needs a Date or Unix milliseconds');
    await call('seek', subscription, 'POST', `/subscriptions/${encodeURIComponent(subscription)}:seek`, { time: new Date(ms).toISOString() }, timeoutMs, attempts, guard);
  }

  async function getTopic(topic) {
    needName(topic, 'topic', 'getTopic');
    try {
      return await call('getTopic', topic, 'GET', `/topics/${encodeURIComponent(topic)}`);
    } catch (err) {
      if (err instanceof PubSubError && err.code === 'NOT_FOUND') return null;
      throw err;
    }
  }

  async function getSubscription(subscription) {
    needName(subscription, 'subscription', 'getSubscription');
    try {
      return await call('getSubscription', subscription, 'GET', `/subscriptions/${encodeURIComponent(subscription)}`);
    } catch (err) {
      if (err instanceof PubSubError && err.code === 'NOT_FOUND') return null;
      throw err;
    }
  }

  async function createSubscription(subscription, { topic, filter } = {}) {
    needName(subscription, 'subscription', 'createSubscription');
    needName(topic, 'topic', 'createSubscription');
    if (filter !== undefined && typeof filter !== 'string') throw new TypeError('createSubscription needs filter as a string');
    const body = { topic: `projects/${project}/topics/${topic}` };
    if (filter !== undefined) body.filter = filter;
    body.ackDeadlineSeconds = ACK_DEADLINE_SECONDS;
    body.messageRetentionDuration = `${RETENTION_SECONDS}s`;
    body.expirationPolicy = {}; // no ttl: never expires
    return call('createSubscription', subscription, 'PUT', `/subscriptions/${encodeURIComponent(subscription)}`, body);
  }

  return { publish, pull, acknowledge, seek, getTopic, getSubscription, createSubscription };
}
