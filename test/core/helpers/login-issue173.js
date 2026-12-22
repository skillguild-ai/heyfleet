// Shared helpers for the tests of a Google login that ran out and is shown to
// the user. Not a test file (no .test.js suffix).
//
// - The texts of the interface, spelled out here and not imported, so a missing
//   core/login.js hides no other failure.
// - gated: a Pub/Sub stand-in over a fakeGoogle client that plays "no token" as
//   the real client does: the TokenError comes before opts.guard() runs.
// - standInGcloud: a script that plays gcloud. When it fails it prints a marker
//   and its arguments (the account among them) on both outputs.
// The real gcloud never runs, and nothing here leaves 127.0.0.1.

import fs from 'node:fs';
import path from 'node:path';
import { TokenError as CoreTokenError } from '../../../core/gcloud-tokens.js';
import { PubSubError } from '../../../core/pubsub.js';

export const LOGIN_KEY = 'login-failed';
export const PROBLEM =
  'notices do not travel: the Google login of gcloud ran out or cannot be read; the user should run gcloud auth login';
export const ENDED = 'the Google login of gcloud works again';
export const FAILED = 'gcloud config config-helper failed: exit 1';
export const STARTED = `${PROBLEM} (${FAILED})`;

// Fast loops, but only a released lease changes hands, however slow the
// machine is. The pauses after failed pulls stay the real ones (1, 2, 4 ... s).
export const STEADY = { takeoverMs: 600_000, renewMs: 50, acquireEveryMs: 30, pollMs: 20, retryMs: 100, minEmptyGapMs: 10 };

export const NO_TOKENS = {
  async idToken() {
    throw new Error('no robot in these tests: idToken must not be called');
  },
  async accessToken() {
    throw new Error('the mailroom itself asks for no access token');
  },
};

export const loginKey = (store) => store.getState(LOGIN_KEY);
export const writeKey = (store) => store.setState(LOGIN_KEY, String(Date.now()));
export const removeKey = (store) => store.db.prepare('DELETE FROM state WHERE key = ?').run(LOGIN_KEY);

export function within(promise, ms, what) {
  let timer;
  return Promise.race([
    Promise.resolve(promise).finally(() => clearTimeout(timer)),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${what} did not finish within ${ms} ms`)), ms);
    }),
  ]);
}

// gate(op, name, n) is asked before each call (n: how many calls of this op and
// name so far, this one included): true (or a promise of it) means "gcloud gives
// no token". `hang` names a subscription whose pull gets its token and then
// waits, as a long poll does, until its signal ends it. TokenError: the class of
// the core copy that the code under test runs on.
export function gated(client, gate, { TokenError = CoreTokenError, hang = null } = {}) {
  const tries = [];
  const count = (op, name) => tries.filter((x) => x.op === op && (name === undefined || x.name === name)).length;
  const token = async (op, name) => {
    tries.push({ op, name });
    if (await gate(op, name, count(op, name))) throw new TokenError(FAILED, 'exit');
    self.withToken += 1;
  };
  const self = {
    withToken: 0, // calls that got a token so far
    tries,
    count,
    async pull(sub, opts = {}) {
      await token('pull', sub);
      if (sub !== hang) return client.pull(sub, opts);
      opts.guard?.();
      await new Promise((resolve) => {
        if (opts.signal?.aborted) resolve();
        else opts.signal?.addEventListener('abort', resolve, { once: true });
      });
      throw new PubSubError('ABORTED', `pull ${sub}: aborted`);
    },
    async publish(topic, messages, opts = {}) {
      await token('publish', topic);
      return client.publish(topic, messages, opts);
    },
    async acknowledge(sub, ackIds, opts = {}) {
      await token('acknowledge', sub);
      return client.acknowledge(sub, ackIds, opts);
    },
  };
  return self;
}

export const MARKER = 'STAND-IN-GCLOUD-MARKER-173';
export const ACCOUNT = 'owner-173@example.com';

// An executable named gcloud in its own folder. say(...modes): run 1 from now on
// does modes[0], run 2 modes[1], and so on; the last one stays. Modes: 'fail'
// (prints, exit 1), 'garbage' (prints no JSON, exit 0), 'ok' (a token).
export function standInGcloud(dir, ...modes) {
  const bin = path.join(dir, 'stand-in');
  fs.mkdirSync(bin, { recursive: true });
  const command = path.join(bin, 'gcloud');
  const file = (name) => path.join(bin, name);
  fs.writeFileSync(
    command,
    `#!/bin/sh
dir='${bin}'
n=$(( $(wc -l < "$dir/runs") + 1 ))
mode=$(sed -n "\${n}p" "$dir/modes")
[ -n "$mode" ] || mode=$(tail -n 1 "$dir/modes")
echo "$mode" >> "$dir/runs"
sleep 0.2
case "$mode" in
  ok)
    echo '{"credential":{"access_token":"stand-in-token","token_expiry":"2099-01-01T00:00:00Z"}}'
    ;;
  garbage)
    echo "${MARKER} $*"
    echo "${MARKER} $*" >&2
    ;;
  *)
    echo "${MARKER} $*"
    echo "ERROR: ${MARKER} $*" >&2
    exit 1
    ;;
esac
`,
  );
  fs.chmodSync(command, 0o755);
  const say = (...next) => {
    fs.writeFileSync(file('modes'), `${next.join('\n')}\n`);
    fs.writeFileSync(file('runs'), '');
  };
  say(...modes);
  return {
    command,
    bin,
    say,
    runs: () => fs.readFileSync(file('runs'), 'utf8').split('\n').filter(Boolean),
  };
}
