// A Google login that ran out is shown to the user (spec message-delivery "A
// Google login that ran out is shown"; issue 173).
//
// The mailroom that sees gcloud fail is often another process than the one
// that answers the user's chat, so the failure is one key in the store's
// `state` table: the mailroom writes and removes it, under the lease, and the
// tools read it. No text here names the account or holds gcloud's output; the
// message of a TokenError (core/gcloud-tokens.js) has neither.

export const LOGIN_KEY = 'login-failed';
export const LOGIN_PROBLEM =
  'notices do not travel: the Google login of gcloud ran out or cannot be read; the user should run gcloud auth login';
const LOGIN_WORKS = 'the Google login of gcloud works again';

// Failed tries in a row that make a failure. With the pauses of the pull loop
// (1, 2, 4 and 8 s) the fifth comes after 15 s or more. One stopped gcloud
// call is no alarm, nor is a laptop that wakes with its token expired and its
// network not back yet: gcloud cannot refresh the token then either.
export const LOGIN_TRIES = 5;

const failing = (store) => store.getState(LOGIN_KEY) !== null;

export const loginProblem = (store) => (failing(store) ? LOGIN_PROBLEM : null);

export const isTokenError = (error) => error?.name === 'TokenError';

// failed(error): an inbox pull got no token. works(): a request to Google has
// its token. begin(): this process became the mailroom. onLogin(problem, line)
// is told each start (the sentence) and each end (null), with a line to log.
export function watchLogin({ lease, clock = Date.now, tries: limit = LOGIN_TRIES, onLogin } = {}) {
  const { store } = lease;
  let tries = 0;
  let told = false; // the start was told here, and its end not yet

  function tell(problem, line) {
    told = problem !== null;
    try {
      onLogin?.(problem, line);
    } catch {
      // a failing callback stops nothing
    }
  }

  // Without the lease nothing is counted, written or told: another process is
  // the mailroom now. A store that is busy changes nothing here: the next try
  // or request comes back to it.
  const quietly = (fn) => (...args) => {
    try {
      if (lease.check()) fn(...args);
    } catch {
      // see above
    }
  };

  return {
    begin() {
      tries = 0;
    },
    failed: quietly((error) => {
      tries += 1;
      const known = failing(store);
      if (known ? told : tries < limit) return;
      if (!known) lease.commit((s) => s.setState(LOGIN_KEY, String(clock())));
      tell(LOGIN_PROBLEM, `${LOGIN_PROBLEM} (${error.message})`);
    }),
    works: quietly(() => {
      tries = 0;
      const known = failing(store);
      if (known) lease.commit((s) => s.db.prepare('DELETE FROM state WHERE key = ?').run(LOGIN_KEY));
      if (known || told) tell(null, LOGIN_WORKS);
    }),
  };
}
