// Gets Google tokens by running gcloud (design.md, "Talking to Google without
// a library"; issue 7, task 7.1). Access tokens are cached per account and
// impersonation target and refreshed 5 minutes before expiry; an ID token is
// made for each message. No token is ever printed, logged or put in an error.
import { execFile } from 'node:child_process';

const REFRESH_BEFORE_MS = 5 * 60 * 1000;

export class TokenError extends Error {
  constructor(message) {
    super(message);
    this.name = 'TokenError';
  }
}

// gcloud must not log HTTP traffic (which holds tokens) or write log files.
const QUIET = { CLOUDSDK_CORE_LOG_HTTP: 'false', CLOUDSDK_CORE_DISABLE_FILE_LOGGING: 'true' };

const needString = (value, name, fn) => {
  if (typeof value !== 'string' || !value) throw new TypeError(`${fn} needs ${name}`);
};

export function createTokenHelper({ command = 'gcloud', env = process.env, now = Date.now, timeoutMs = 30000 } = {}) {
  const cache = new Map(); // key -> { token, expiry } or { pending }

  function run(args, name) {
    return new Promise((resolve, reject) => {
      const childEnv = { ...env, ...QUIET };
      execFile(command, args, { env: childEnv, timeout: timeoutMs, windowsHide: true }, (err, stdout) => {
        if (!err) return resolve(stdout);
        // A fresh error with no output: gcloud's stdout and stderr may hold a
        // token, and execFile's own error carries both.
        let why;
        if (err.signal || err.killed) why = `stopped by ${err.signal ?? 'SIGTERM'}`;
        else if (typeof err.code === 'number') why = `exit ${err.code}`;
        else why = `could not start (${err.code ?? 'unknown error'})`;
        reject(new TokenError(`gcloud ${name} failed: ${why}`));
      });
    });
  }

  async function fetchAccessToken(account, impersonate) {
    const args = ['config', 'config-helper', '--format=json', '--force-auth-refresh', `--account=${account}`];
    if (impersonate) args.push(`--impersonate-service-account=${impersonate}`);
    const stdout = await run(args, 'config config-helper');
    let token, expiry;
    try {
      const credential = JSON.parse(stdout).credential;
      token = credential.access_token;
      expiry = Date.parse(credential.token_expiry);
    } catch {
      throw new TokenError('gcloud config config-helper printed no readable credential');
    }
    if (typeof token !== 'string' || !token || !Number.isFinite(expiry)) {
      throw new TokenError('gcloud config config-helper printed no access token or expiry');
    }
    if (expiry <= now()) throw new TokenError('gcloud config config-helper printed an expired access token');
    return { token, expiry };
  }

  function accessToken({ account, impersonate } = {}) {
    try {
      needString(account, 'account', 'accessToken');
    } catch (err) {
      return Promise.reject(err);
    }
    const key = JSON.stringify([account ?? null, impersonate ?? null]);
    const entry = cache.get(key);
    if (entry?.pending) return entry.pending;
    if (entry && now() < entry.expiry - REFRESH_BEFORE_MS) return Promise.resolve(entry.token);
    const pending = fetchAccessToken(account, impersonate).then(
      (fresh) => {
        if (cache.get(key)?.pending === pending) cache.set(key, fresh);
        return fresh.token;
      },
      (err) => {
        if (cache.get(key)?.pending === pending) cache.delete(key);
        throw err;
      },
    );
    cache.set(key, { pending });
    return pending;
  }

  async function idToken({ impersonate, audience, account } = {}) {
    needString(account, 'account', 'idToken');
    needString(impersonate, 'impersonate', 'idToken');
    needString(audience, 'audience', 'idToken');
    const args = [
      'auth',
      'print-identity-token',
      `--impersonate-service-account=${impersonate}`,
      `--audiences=${audience}`,
      '--include-email',
      `--account=${account}`,
    ];
    const token = (await run(args, 'auth print-identity-token')).trim();
    if (!token) throw new TokenError('gcloud auth print-identity-token printed no token');
    return token;
  }

  return { accessToken, idToken, clear: () => cache.clear() };
}
