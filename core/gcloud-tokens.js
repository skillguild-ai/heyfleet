// Gets Google tokens by running gcloud (design.md, "Talking to Google without
// a library"; issue 7, task 7.1). Access tokens are cached per account and
// impersonation target and refreshed 5 minutes before expiry; an ID token is
// made for each message. No token is ever printed, logged or put in an error.
import { execFile } from 'node:child_process';

const REFRESH_BEFORE_MS = 5 * 60 * 1000;

// reason: 'start' (gcloud could not be started), 'exit' (it ran and failed),
// 'signal' (it was stopped), 'unsafe' (an argument cmd.exe could misread),
// 'output' (it ran but printed nothing usable). Only 'exit' means gcloud
// itself refused: a login or a permission problem.
export class TokenError extends Error {
  constructor(message, reason) {
    super(message);
    this.name = 'TokenError';
    this.reason = reason;
  }
}

// gcloud must not log HTTP traffic (which holds tokens) or write log files.
const QUIET = { CLOUDSDK_CORE_LOG_HTTP: 'false', CLOUDSDK_CORE_DISABLE_FILE_LOGGING: 'true' };

const needString = (value, name, fn) => {
  if (typeof value !== 'string' || !value) throw new TypeError(`${fn} needs ${name}`);
};

// How to start a program. On Windows a .cmd or .bat file cannot be started by
// execFile itself (Node's docs, "Spawning .bat and .cmd files on Windows"): it
// goes through cmd.exe, /d (no AutoRun) /s /c "<"command" "arg" ...>", with
// verbatim arguments so Node adds no quoting of its own. Inside double quotes
// cmd.exe still expands %...% and !...!, and a quote or a line break would end
// the quoting, so a command or argument holding one of those is refused.
const CMD_UNSAFE = /["%!\r\n]/;

export function launch(command, args, { platform = process.platform, comSpec } = {}) {
  if (platform === 'win32' && /\.(cmd|bat)$/i.test(command)) {
    for (const part of [command, ...args]) {
      if (CMD_UNSAFE.test(part)) {
        throw new TokenError('gcloud was not run: an argument holds a character cmd.exe would misread', 'unsafe');
      }
    }
    const line = [command, ...args].map((part) => `"${part}"`).join(' ');
    return {
      file: comSpec ?? process.env.ComSpec ?? 'cmd.exe',
      args: ['/d', '/s', '/c', `"${line}"`],
      options: { windowsVerbatimArguments: true },
    };
  }
  return { file: command, args: [...args], options: {} };
}

// Runs a program and resolves with its stdout. A failure is a fresh
// TokenError that carries only why, never the program's stdout or stderr
// (which may hold a token): execFile's own error carries both.
export function runCommand(command, args, { env = process.env, timeoutMs = 30000, platform = process.platform } = {}) {
  return new Promise((resolve, reject) => {
    let how;
    try {
      how = launch(command, args, { platform, comSpec: env.ComSpec });
    } catch (err) {
      reject(err);
      return;
    }
    const options = { ...how.options, env: { ...env, ...QUIET }, timeout: timeoutMs, killSignal: 'SIGKILL', windowsHide: true };
    execFile(how.file, how.args, options, (err, stdout) => {
      if (!err) return resolve(String(stdout));
      if (err.signal || err.killed) reject(new TokenError(`stopped by ${err.signal ?? 'SIGKILL'}`, 'signal'));
      else if (typeof err.code === 'number') reject(new TokenError(`exit ${err.code}`, 'exit'));
      else reject(new TokenError(`could not start (${err.code ?? 'unknown error'})`, 'start'));
    });
  });
}

export function createTokenHelper({
  command = 'gcloud',
  env = process.env,
  now = Date.now,
  timeoutMs = 30000,
  platform = process.platform,
} = {}) {
  const cache = new Map(); // key -> { token, expiry } or { pending }

  async function run(args, name) {
    try {
      return await runCommand(command, args, { env, timeoutMs, platform });
    } catch (err) {
      throw new TokenError(`gcloud ${name} failed: ${err.message}`, err.reason);
    }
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
      throw new TokenError('gcloud config config-helper printed no readable credential', 'output');
    }
    if (typeof token !== 'string' || !token || !Number.isFinite(expiry)) {
      throw new TokenError('gcloud config config-helper printed no access token or expiry', 'output');
    }
    if (expiry <= now()) throw new TokenError('gcloud config config-helper printed an expired access token', 'output');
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
    if (!token) throw new TokenError('gcloud auth print-identity-token printed no token', 'output');
    return token;
  }

  return { accessToken, idToken, clear: () => cache.clear() };
}

