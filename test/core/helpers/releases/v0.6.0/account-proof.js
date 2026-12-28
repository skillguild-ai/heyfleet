// The receiver's check of a Google ID token attached to a message
// (docs/design.md, "Talking to Google without a library").
// It only decides which outcome is logged and shown with the notice. No outcome
// refuses a message.
import { createHash, createPublicKey, verify } from 'node:crypto';

export const OUTCOMES = Object.freeze({
  VERIFIED: 'verified by Google',
  LATE: 'late, not checked',
  MISMATCH: 'token did not match',
  LABEL_ONLY: 'label only',
});
export const GOOGLE_ISSUER = 'https://accounts.google.com';
export const GOOGLE_CERTS_URL = 'https://www.googleapis.com/oauth2/v3/certs';

// The audience a sender asks Google for: it ties the token to one message.
export function audienceFor(signedBytes) {
  return 'msg:' + createHash('sha256').update(signedBytes).digest('hex');
}

// A key set is usable only when keys is a non-empty array of objects.
const validKeySet = (json) =>
  json !== null &&
  typeof json === 'object' &&
  Array.isArray(json.keys) &&
  json.keys.length > 0 &&
  json.keys.every((k) => k !== null && typeof k === 'object');

// Its message never holds the raw reason: it goes into logs (core/problems.js).
class CertsError extends Error {
  constructor(reason) {
    super(`could not fetch Google's certs: ${reason}`);
    this.name = 'CertsError';
  }
}

// Fetches Google's public keys, cached for the response's max-age. The whole
// request, body included, must finish within timeoutMs. Concurrent calls share
// one request. Failures are never cached, so the next call tries again.
export function googleCerts({ fetch = globalThis.fetch, now = Date.now, timeoutMs = 5000 } = {}) {
  let cached = null;
  let until = 0;
  let pending = null;

  async function load() {
    const signal = AbortSignal.timeout(timeoutMs);
    const timedOut = new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(new CertsError('timed out')), {
        once: true,
      });
    });
    const request = (async () => {
      const res = await fetch(GOOGLE_CERTS_URL, { signal }).catch(() => {
        throw new CertsError('no connection');
      });
      if (!res.ok) throw new CertsError(`HTTP ${res.status}`);
      const json = await res.json().catch(() => null); // not JSON: no usable keys
      return { json, cacheControl: res.headers.get('cache-control') ?? '' };
    })();
    request.catch(() => {}); // a late failure after the timeout is not unhandled
    const { json, cacheControl } = await Promise.race([request, timedOut]);
    if (!validKeySet(json)) throw new CertsError('no usable keys');
    const maxAge = /(?:^|,)\s*max-age=(\d+)/i.exec(cacheControl);
    cached = maxAge ? json : null;
    until = maxAge ? now() + Number(maxAge[1]) * 1000 : 0;
    return json;
  }

  return () => {
    if (cached && now() < until) return Promise.resolve(cached);
    if (!pending) {
      pending = load().finally(() => {
        pending = null;
      });
    }
    return pending;
  };
}

const defaultCerts = googleCerts();

const result = (outcome, reason) => ({ outcome, reason });
const mismatch = (reason) => result(OUTCOMES.MISMATCH, reason);

const BASE64URL = /^[A-Za-z0-9_-]+$/;

function decodePart(part) {
  if (!BASE64URL.test(part)) return null;
  try {
    const value = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

export async function checkAccountProof({ token, signedBytes, label, certs = defaultCerts, now = Date.now }) {
  if (token == null || token.length === 0) return result(OUTCOMES.LABEL_ONLY, 'no token');
  const text = typeof token === 'string' ? token : Buffer.from(token).toString('utf8');

  const parts = text.split('.');
  if (parts.length !== 3) return mismatch('malformed');
  const [h, p, s] = parts;
  if (!BASE64URL.test(s) || s.length % 4 === 1) return mismatch('malformed');
  const header = decodePart(h);
  const claims = decodePart(p);
  if (!header || !claims) return mismatch('malformed');
  if (header.alg !== 'RS256') return mismatch('alg');
  if (typeof header.kid !== 'string' || !header.kid) return mismatch('kid');

  const set = await certs();
  if (!validKeySet(set)) throw new Error('the certs source gave no usable keys');
  const jwk = set.keys.find((k) => k.kid === header.kid);
  if (!jwk) return result(OUTCOMES.LATE, 'key not published');
  if (jwk.kty !== 'RSA') return mismatch('signature');
  let signatureOk = false;
  try {
    const key = createPublicKey({ key: jwk, format: 'jwk' });
    signatureOk = verify('RSA-SHA256', Buffer.from(`${h}.${p}`), key, Buffer.from(s, 'base64url'));
  } catch {
    signatureOk = false;
  }
  if (!signatureOk) return mismatch('signature');

  if (claims.iss !== GOOGLE_ISSUER) return mismatch('iss');
  if (claims.aud !== audienceFor(signedBytes)) return mismatch('aud');
  if (!Number.isFinite(claims.iat) || !Number.isFinite(claims.exp)) return mismatch('time');
  const nowSec = Math.floor(now() / 1000);
  if (nowSec >= claims.exp) return result(OUTCOMES.LATE, 'expired');
  if (nowSec < claims.iat) return mismatch('not yet valid');
  if (claims.email_verified !== true) return mismatch('email_verified');
  if (claims.email !== label) return mismatch('email');
  return result(OUTCOMES.VERIFIED, 'ok');
}
