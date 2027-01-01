// Offline tests of core/account-proof.js.
// Written from the public interface and the spec, not from the code.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  createHash,
  createHmac,
  generateKeyPairSync,
  sign as cryptoSign,
} from 'node:crypto';
import {
  OUTCOMES,
  GOOGLE_ISSUER,
  GOOGLE_CERTS_URL,
  audienceFor,
  checkAccountProof,
  googleCerts,
} from '../../core/account-proof.js';

// ---------- fixtures ----------

const KID = 'test-key-1';
const LABEL = 'mac-mini-msg@my-gcp-project.iam.gserviceaccount.com';
const BYTES = Buffer.from('signed bytes of message one');
const OTHER_BYTES = Buffer.from('signed bytes of message two');
const HEX = createHash('sha256').update(BYTES).digest('hex');
const AUD = `msg:${HEX}`;

const IAT = 1_797_000_000; // JWT seconds
const EXP = IAT + 3600;
const NOW_MS = (IAT + 600) * 1000; // ten minutes into the token's hour

function rsaKey(kid) {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid, alg: 'RS256', use: 'sig' };
  return { jwk, privateKey, publicKey };
}

const KEY_A = rsaKey(KID);
const KEY_B = rsaKey(KID); // another key pair that claims the same kid

const b64u = (value) =>
  Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64url');

// The issuer is written out here so the tests do not lean on the module's constant.
const GOOGLE_ISSUER_LITERAL = 'https://accounts.google.com';

function claims(overrides = {}) {
  return {
    iss: GOOGLE_ISSUER_LITERAL,
    aud: AUD,
    azp: '100000000000000000001',
    sub: '100000000000000000001',
    email: LABEL,
    email_verified: true,
    iat: IAT,
    exp: EXP,
    ...overrides,
  };
}
function header(overrides = {}) {
  return { alg: 'RS256', kid: KID, typ: 'JWT', ...overrides };
}

function signRs256(h, p, privateKey = KEY_A.privateKey) {
  const input = `${b64u(h)}.${b64u(p)}`;
  const sig = cryptoSign('sha256', Buffer.from(input), privateKey).toString('base64url');
  return `${input}.${sig}`;
}

function makeToken({ h = {}, p = {}, key = KEY_A.privateKey } = {}) {
  return signRs256(header(h), claims(p), key);
}

const certsOf = (...jwks) => async () => ({ keys: jwks });

// Calls checkAccountProof with good defaults, and checks the token never
// shows up in the result.
async function check(token, opts = {}) {
  const result = await checkAccountProof({
    token,
    signedBytes: BYTES,
    label: LABEL,
    certs: certsOf(KEY_A.jwk),
    now: () => NOW_MS,
    ...opts,
  });
  const text = JSON.stringify(result);
  if (typeof token === 'string' && token.length > 0) {
    assert.ok(!text.includes(token), 'result must not contain the token');
    const sig = token.split('.')[2];
    if (sig && sig.length > 16) assert.ok(!text.includes(sig), 'result must not contain the signature');
  }
  return result;
}

const expect = (outcome, reason) => ({ outcome, reason });

// ---------- constants ----------

describe('constants', () => {
  test('OUTCOMES has the four outcomes, frozen', () => {
    assert.deepEqual({ ...OUTCOMES }, {
      VERIFIED: 'verified by Google',
      LATE: 'late, not checked',
      MISMATCH: 'token did not match',
      LABEL_ONLY: 'label only',
    });
    assert.ok(Object.isFrozen(OUTCOMES));
  });

  test('GOOGLE_ISSUER and GOOGLE_CERTS_URL', () => {
    assert.equal(GOOGLE_ISSUER, 'https://accounts.google.com');
    assert.equal(GOOGLE_CERTS_URL, 'https://www.googleapis.com/oauth2/v3/certs');
  });
});

// ---------- audienceFor ----------

describe('audienceFor', () => {
  test('empty bytes give msg: plus the SHA-256 of nothing', () => {
    assert.equal(
      audienceFor(Buffer.alloc(0)),
      'msg:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    );
  });

  test('"abc" gives msg: plus its SHA-256 in lowercase hex', () => {
    assert.equal(
      audienceFor(Buffer.from('abc')),
      'msg:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
  });

  test('takes a plain Uint8Array too', () => {
    assert.equal(
      audienceFor(new Uint8Array([0x61, 0x62, 0x63])),
      'msg:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
  });
});

// ---------- checkAccountProof: the good case ----------

describe('checkAccountProof: valid token', () => {
  test('a valid token is verified by Google', async () => {
    assert.deepEqual(await check(makeToken()), expect(OUTCOMES.VERIFIED, 'ok'));
  });

  test('the token as a Buffer works', async () => {
    const token = makeToken();
    assert.deepEqual(await check(Buffer.from(token, 'utf8')), expect(OUTCOMES.VERIFIED, 'ok'));
  });

  test('the token as a plain Uint8Array works', async () => {
    const token = makeToken();
    const bytes = new Uint8Array(Buffer.from(token, 'utf8'));
    assert.deepEqual(await check(bytes), expect(OUTCOMES.VERIFIED, 'ok'));
  });

  test('signedBytes as a plain Uint8Array works', async () => {
    const result = await check(makeToken(), { signedBytes: new Uint8Array(BYTES) });
    assert.deepEqual(result, expect(OUTCOMES.VERIFIED, 'ok'));
  });

  test('the right key is found among several published keys', async () => {
    const other = rsaKey('another-kid');
    const result = await check(makeToken(), { certs: certsOf(other.jwk, KEY_A.jwk) });
    assert.deepEqual(result, expect(OUTCOMES.VERIFIED, 'ok'));
  });
});

// ---------- no token ----------

describe('checkAccountProof: no token', () => {
  for (const [name, token] of [
    ['undefined', undefined],
    ['null', null],
    ['empty string', ''],
    ['zero-length Buffer', Buffer.alloc(0)],
    ['zero-length Uint8Array', new Uint8Array(0)],
  ]) {
    test(`${name} gives label only`, async () => {
      assert.deepEqual(await check(token), expect(OUTCOMES.LABEL_ONLY, 'no token'));
    });
  }
});

// ---------- malformed ----------

describe('checkAccountProof: malformed tokens do not throw', () => {
  const good = makeToken();
  const [gh, gp, gs] = good.split('.');
  for (const [name, token] of [
    ['one part', 'justonepart'],
    ['two parts', `${gh}.${gp}`],
    ['four parts', `${good}.${gs}`],
    ['bad base64url', '%%%.***.$$$'],
    ['header not JSON', `${b64u('not json')}.${gp}.${gs}`],
    ['payload not JSON', `${gh}.${b64u('not json {')}.${gs}`],
    ['payload a JSON array', `${gh}.${b64u('[1,2,3]')}.${gs}`],
    ['payload JSON null', `${gh}.${b64u('null')}.${gs}`],
    ['header a JSON string', `${b64u('"RS256"')}.${gp}.${gs}`],
  ]) {
    test(`${name} → token did not match (malformed)`, async () => {
      assert.deepEqual(await check(token), expect(OUTCOMES.MISMATCH, 'malformed'));
    });
  }

  test('malformed bytes (not UTF-8 JSON) → malformed', async () => {
    const bytes = Buffer.from([0xff, 0xfe, 0x2e, 0x00, 0x2e, 0x01]);
    assert.deepEqual(await check(bytes), expect(OUTCOMES.MISMATCH, 'malformed'));
  });
});

// ---------- alg ----------

describe('checkAccountProof: algorithm', () => {
  test('alg "none" → mismatch (alg)', async () => {
    // A non-empty signature part, so the only fault is the alg.
    const token = signRs256(header({ alg: 'none' }), claims());
    assert.deepEqual(await check(token), expect(OUTCOMES.MISMATCH, 'alg'));
  });

  test('alg "HS256" keyed with the public key → mismatch (alg)', async () => {
    const h = header({ alg: 'HS256' });
    const input = `${b64u(h)}.${b64u(claims())}`;
    const secret = KEY_A.publicKey.export({ format: 'pem', type: 'spki' });
    const sig = createHmac('sha256', secret).update(input).digest('base64url');
    assert.deepEqual(await check(`${input}.${sig}`), expect(OUTCOMES.MISMATCH, 'alg'));
  });

  test('alg "rs256" (wrong case) → mismatch (alg)', async () => {
    const token = signRs256(header({ alg: 'rs256' }), claims());
    assert.deepEqual(await check(token), expect(OUTCOMES.MISMATCH, 'alg'));
  });

  test('no alg → mismatch (alg)', async () => {
    const token = signRs256({ kid: KID, typ: 'JWT' }, claims());
    assert.deepEqual(await check(token), expect(OUTCOMES.MISMATCH, 'alg'));
  });
});

// ---------- key lookup ----------

describe('checkAccountProof: key not published', () => {
  test('kid not in certs → late, not checked', async () => {
    const token = makeToken({ h: { kid: 'retired-key' } });
    assert.deepEqual(await check(token), expect(OUTCOMES.LATE, 'key not published'));
  });

});

// ---------- kid ----------

describe('checkAccountProof: kid', () => {
  // A certs source that counts its calls.
  function countingCerts() {
    const source = async () => {
      source.calls += 1;
      return { keys: [KEY_A.jwk] };
    };
    source.calls = 0;
    return source;
  }

  for (const [name, h] of [
    ['no kid', { kid: undefined }],
    ['an empty kid', { kid: '' }],
    ['a number kid', { kid: 42 }],
    ['a null kid', { kid: null }],
  ]) {
    test(`${name} → mismatch (kid), certs not called`, async () => {
      const certs = countingCerts();
      const token = makeToken({ h });
      assert.deepEqual(await check(token, { certs }), expect(OUTCOMES.MISMATCH, 'kid'));
      assert.equal(certs.calls, 0);
    });
  }

  test('bad alg and no kid → alg (alg is checked first)', async () => {
    const certs = countingCerts();
    const token = signRs256(header({ alg: 'HS256', kid: undefined }), claims());
    assert.deepEqual(await check(token, { certs }), expect(OUTCOMES.MISMATCH, 'alg'));
    assert.equal(certs.calls, 0);
  });
});

// ---------- signature ----------

describe('checkAccountProof: signature', () => {
  test('signed by another key with the same kid → mismatch (signature)', async () => {
    const token = makeToken({ key: KEY_B.privateKey });
    assert.deepEqual(await check(token), expect(OUTCOMES.MISMATCH, 'signature'));
  });

  test('tampered payload → mismatch (signature)', async () => {
    const [h, , s] = makeToken().split('.');
    const forged = b64u(claims({ email: 'someone-else@example.com' }));
    assert.deepEqual(await check(`${h}.${forged}.${s}`), expect(OUTCOMES.MISMATCH, 'signature'));
  });

  test('tampered header → mismatch (signature)', async () => {
    const [, p, s] = makeToken().split('.');
    const h = b64u(header({ typ: 'XYZ' }));
    assert.deepEqual(await check(`${h}.${p}.${s}`), expect(OUTCOMES.MISMATCH, 'signature'));
  });

  test('signature part cut short → mismatch (signature)', async () => {
    const token = makeToken();
    const cut = token.slice(0, token.length - 10);
    assert.deepEqual(await check(cut), expect(OUTCOMES.MISMATCH, 'signature'));
  });

  test('an EC key published under the kid → mismatch (signature)', async () => {
    const { publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const ecJwk = { ...publicKey.export({ format: 'jwk' }), kid: KID, alg: 'RS256', use: 'sig' };
    assert.equal(ecJwk.kty, 'EC');
    const result = await check(makeToken(), { certs: certsOf(ecJwk) });
    assert.deepEqual(result, expect(OUTCOMES.MISMATCH, 'signature'));
  });

  test('a token really signed by an EC key, with that EC key published, → mismatch (signature)', async () => {
    // The ECDSA signature itself is valid (DER, Node's default), so only the
    // RSA-only rule can turn this token away.
    const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const ecJwk = { ...publicKey.export({ format: 'jwk' }), kid: KID, alg: 'RS256', use: 'sig' };
    const token = signRs256(header(), claims(), privateKey);
    const result = await check(token, { certs: certsOf(ecJwk) });
    assert.deepEqual(result, expect(OUTCOMES.MISMATCH, 'signature'));
  });

  test('an RSA key that cannot be imported → mismatch (signature), no throw', async () => {
    const broken = { kty: 'RSA', kid: KID, alg: 'RS256', use: 'sig', n: '***', e: '***' };
    const result = await check(makeToken(), { certs: certsOf(broken) });
    assert.deepEqual(result, expect(OUTCOMES.MISMATCH, 'signature'));
  });
});

// ---------- issuer ----------

describe('checkAccountProof: issuer', () => {
  for (const [name, iss] of [
    ['without https://', 'accounts.google.com'],
    ['with a trailing slash', 'https://accounts.google.com/'],
    ['over http://', 'http://accounts.google.com'],
    ['another issuer', 'https://evil.example.com'],
    ['upper case host', 'https://ACCOUNTS.GOOGLE.COM'],
    ['missing', undefined],
  ]) {
    test(`iss ${name} → mismatch (iss)`, async () => {
      const token = makeToken({ p: { iss } });
      assert.deepEqual(await check(token), expect(OUTCOMES.MISMATCH, 'iss'));
    });
  }
});

// ---------- audience ----------

describe('checkAccountProof: audience', () => {
  test('a token made for another message → token did not match (aud)', async () => {
    const result = await check(makeToken(), { signedBytes: OTHER_BYTES });
    assert.deepEqual(result, expect(OUTCOMES.MISMATCH, 'aud'));
  });

  test('aud without the msg: prefix → mismatch (aud)', async () => {
    const token = makeToken({ p: { aud: HEX } });
    assert.deepEqual(await check(token), expect(OUTCOMES.MISMATCH, 'aud'));
  });

  test('aud with UPPERCASE hex → mismatch (aud)', async () => {
    const token = makeToken({ p: { aud: `msg:${HEX.toUpperCase()}` } });
    assert.deepEqual(await check(token), expect(OUTCOMES.MISMATCH, 'aud'));
  });

  test('aud as an array holding the right value → mismatch (aud)', async () => {
    const token = makeToken({ p: { aud: [AUD] } });
    assert.deepEqual(await check(token), expect(OUTCOMES.MISMATCH, 'aud'));
  });

  test('aud missing → mismatch (aud)', async () => {
    const token = makeToken({ p: { aud: undefined } });
    assert.deepEqual(await check(token), expect(OUTCOMES.MISMATCH, 'aud'));
  });
});

// ---------- time ----------

describe('checkAccountProof: time window', () => {
  const at = (ms) => ({ now: () => ms });

  test('next-day delivery → late, not checked (expired)', async () => {
    const result = await check(makeToken(), at((EXP + 86400) * 1000));
    assert.deepEqual(result, expect(OUTCOMES.LATE, 'expired'));
  });

  test('nowSec = exp - 1 passes', async () => {
    const result = await check(makeToken(), at((EXP - 1) * 1000));
    assert.deepEqual(result, expect(OUTCOMES.VERIFIED, 'ok'));
  });

  test('now in ms just below exp (exp*1000 - 1) passes', async () => {
    const result = await check(makeToken(), at(EXP * 1000 - 1));
    assert.deepEqual(result, expect(OUTCOMES.VERIFIED, 'ok'));
  });

  test('nowSec = exp is late (expired)', async () => {
    const result = await check(makeToken(), at(EXP * 1000));
    assert.deepEqual(result, expect(OUTCOMES.LATE, 'expired'));
  });

  test('nowSec = iat passes', async () => {
    const result = await check(makeToken(), at(IAT * 1000));
    assert.deepEqual(result, expect(OUTCOMES.VERIFIED, 'ok'));
  });

  test('nowSec = iat - 1 → mismatch (not yet valid)', async () => {
    const result = await check(makeToken(), at((IAT - 1) * 1000));
    assert.deepEqual(result, expect(OUTCOMES.MISMATCH, 'not yet valid'));
  });

  test('now in ms just below iat (iat*1000 - 1) → mismatch (not yet valid)', async () => {
    const result = await check(makeToken(), at(IAT * 1000 - 1));
    assert.deepEqual(result, expect(OUTCOMES.MISMATCH, 'not yet valid'));
  });

  for (const [name, p] of [
    ['exp as a string', { exp: String(EXP) }],
    ['iat as a string', { iat: String(IAT) }],
    ['exp null', { exp: null }],
    ['exp missing', { exp: undefined }],
    ['iat missing', { iat: undefined }],
    ['exp a boolean', { exp: true }],
  ]) {
    test(`${name} → mismatch (time)`, async () => {
      assert.deepEqual(await check(makeToken({ p })), expect(OUTCOMES.MISMATCH, 'time'));
    });
  }
});

// ---------- email ----------

describe('checkAccountProof: email', () => {
  for (const [name, p] of [
    ['email_verified false', { email_verified: false }],
    ['email_verified missing', { email_verified: undefined }],
    ['email_verified the string "true"', { email_verified: 'true' }],
  ]) {
    test(`${name} → mismatch (email_verified)`, async () => {
      assert.deepEqual(await check(makeToken({ p })), expect(OUTCOMES.MISMATCH, 'email_verified'));
    });
  }

  test('email different from the label → mismatch (email)', async () => {
    const token = makeToken({ p: { email: 'other-robot@my-gcp-project.iam.gserviceaccount.com' } });
    assert.deepEqual(await check(token), expect(OUTCOMES.MISMATCH, 'email'));
  });

  test('email differing from the label only in case → mismatch (email)', async () => {
    const token = makeToken({ p: { email: LABEL.toUpperCase() } });
    assert.deepEqual(await check(token), expect(OUTCOMES.MISMATCH, 'email'));
  });

  test('email missing → mismatch (email)', async () => {
    const token = makeToken({ p: { email: undefined } });
    assert.deepEqual(await check(token), expect(OUTCOMES.MISMATCH, 'email'));
  });

  test('a label different from the email → mismatch (email)', async () => {
    const result = await check(makeToken(), { label: 'someone@example.com' });
    assert.deepEqual(result, expect(OUTCOMES.MISMATCH, 'email'));
  });
});

// ---------- order of checks ----------

describe('checkAccountProof: the first failing check decides', () => {
  test('bad alg and unknown kid → alg, not key not published', async () => {
    const token = signRs256(header({ alg: 'HS256', kid: 'retired-key' }), claims());
    assert.deepEqual(await check(token), expect(OUTCOMES.MISMATCH, 'alg'));
  });

  test('unknown kid and wrong issuer → key not published', async () => {
    const token = makeToken({ h: { kid: 'retired-key' }, p: { iss: 'https://evil.example.com' } });
    assert.deepEqual(await check(token), expect(OUTCOMES.LATE, 'key not published'));
  });

  test('bad signature and wrong issuer → signature', async () => {
    const token = makeToken({ key: KEY_B.privateKey, p: { iss: 'https://evil.example.com' } });
    assert.deepEqual(await check(token), expect(OUTCOMES.MISMATCH, 'signature'));
  });

  test('wrong issuer and wrong aud → iss', async () => {
    const token = makeToken({ p: { iss: 'accounts.google.com', aud: 'msg:00' } });
    assert.deepEqual(await check(token), expect(OUTCOMES.MISMATCH, 'iss'));
  });

  test('wrong aud on an expired token → aud, not late', async () => {
    const result = await check(makeToken(), {
      signedBytes: OTHER_BYTES,
      now: () => (EXP + 86400) * 1000,
    });
    assert.deepEqual(result, expect(OUTCOMES.MISMATCH, 'aud'));
  });

  test('expired and email_verified false → expired', async () => {
    const result = await check(makeToken({ p: { email_verified: false } }), {
      now: () => (EXP + 86400) * 1000,
    });
    assert.deepEqual(result, expect(OUTCOMES.LATE, 'expired'));
  });

  test('email_verified false and wrong email → email_verified', async () => {
    const token = makeToken({ p: { email_verified: false, email: 'x@example.com' } });
    assert.deepEqual(await check(token), expect(OUTCOMES.MISMATCH, 'email_verified'));
  });
});

// ---------- certs failure ----------

describe('checkAccountProof: certs failure', () => {
  test('certs() rejecting makes checkAccountProof reject, without the token in the error', async () => {
    const token = makeToken();
    const certs = async () => {
      throw new Error('certs unavailable');
    };
    let caught;
    try {
      await checkAccountProof({ token, signedBytes: BYTES, label: LABEL, certs, now: () => NOW_MS });
    } catch (err) {
      caught = err;
    }
    assert.ok(caught, 'checkAccountProof must reject when certs() rejects');
    assert.ok(!String(caught?.message).includes(token), 'error message must not contain the token');
    assert.ok(!String(caught?.stack).includes(token), 'error stack must not contain the token');
  });

  for (const [name, set] of [
    ['{}', {}],
    ['{ keys: "x" }', { keys: 'x' }],
  ]) {
    test(`certs() returning ${name} makes checkAccountProof reject`, async () => {
      await assert.rejects(check(makeToken(), { certs: async () => set }));
    });
  }
});

// ---------- googleCerts ----------

describe('googleCerts', () => {
  const JWKS = { keys: [{ kid: 'k', kty: 'RSA', n: 'AQAB', e: 'AQAB', alg: 'RS256', use: 'sig' }] };
  const MAX_AGE = 'public, max-age=100, must-revalidate, no-transform';

  const respond = ({ status = 200, cacheControl = MAX_AGE, body = JWKS } = {}) => {
    const headers = { 'content-type': 'application/json; charset=UTF-8' };
    if (cacheControl) headers['cache-control'] = cacheControl;
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers });
  };

  // A fake fetch that answers call i with responders[i] (the last one repeats).
  function fakeFetch(...responders) {
    if (responders.length === 0) responders = [() => respond()];
    const calls = [];
    const fetch = (url, init) => {
      calls.push({ url, init });
      const responder = responders[Math.min(calls.length - 1, responders.length - 1)];
      return Promise.resolve().then(responder);
    };
    return { fetch, calls };
  }

  // Never resolves, and ignores any abort signal.
  const hang = () => new Promise(() => {});
  // Headers arrive, the body never finishes.
  const hangBody = () =>
    new Response(new ReadableStream({ start() {} }), {
      status: 200,
      headers: { 'cache-control': MAX_AGE },
    });

  // Lets the promise and stream steps that are already due run. No real timer
  // and no I/O is involved, so turns of the event loop bound it, not time.
  async function turns() {
    for (let i = 0; i < 50; i += 1) await new Promise(setImmediate);
  }

  // Notes how p ends without waiting for it: a broken implementation may leave
  // it open for good.
  function watch(p) {
    const seen = { outcome: null };
    p.then(
      (value) => { seen.outcome = { value }; },
      (error) => { seen.outcome = { error }; },
    );
    return seen;
  }

  // Runs one request on a mocked clock: it is still open 1 ms before timeoutMs
  // and rejected at timeoutMs.
  async function expectRejectAt(t, request, timeoutMs) {
    t.mock.timers.enable({ apis: ['AbortSignal.timeout', 'setTimeout'] });
    const seen = watch(request());
    await turns();
    t.mock.timers.tick(timeoutMs - 1);
    await turns();
    assert.equal(seen.outcome, null, 'still open 1 ms before timeoutMs');
    t.mock.timers.tick(1);
    await turns();
    assert.ok(seen.outcome?.error instanceof Error, 'rejected at timeoutMs');
  }

  const urlOf = (call) => (typeof call.url === 'string' ? call.url : String(call.url?.url ?? call.url));

  test('returns the JSON from GOOGLE_CERTS_URL', async () => {
    const { fetch, calls } = fakeFetch();
    const certs = googleCerts({ fetch, now: () => 1_000_000 });
    assert.deepEqual(await certs(), JWKS);
    assert.equal(calls.length, 1);
    assert.equal(urlOf(calls[0]), 'https://www.googleapis.com/oauth2/v3/certs');
  });

  test('the fetch gets an AbortSignal', async () => {
    const { fetch, calls } = fakeFetch();
    await googleCerts({ fetch, now: () => 1_000_000 })();
    assert.ok(calls[0].init?.signal instanceof AbortSignal, 'fetch(url, { signal }) with an AbortSignal');
  });

  test('caches within Cache-Control max-age', async () => {
    let t = 1_000_000;
    const { fetch, calls } = fakeFetch();
    const certs = googleCerts({ fetch, now: () => t });
    await certs();
    t += 50_000; // half of max-age later
    assert.deepEqual(await certs(), JWKS);
    assert.equal(calls.length, 1);
  });

  test('fetches again after max-age has passed', async () => {
    let t = 1_000_000;
    const { fetch, calls } = fakeFetch();
    const certs = googleCerts({ fetch, now: () => t });
    await certs();
    t += 101_000; // past max-age
    assert.deepEqual(await certs(), JWKS);
    assert.equal(calls.length, 2);
  });

  test('without max-age it fetches every time', async () => {
    const { fetch, calls } = fakeFetch(() => respond({ cacheControl: 'no-cache' }));
    const certs = googleCerts({ fetch, now: () => 1_000_000 });
    await certs();
    await certs();
    assert.equal(calls.length, 2);
  });

  test('without a Cache-Control header it fetches every time', async () => {
    const { fetch, calls } = fakeFetch(() => respond({ cacheControl: null }));
    const certs = googleCerts({ fetch, now: () => 1_000_000 });
    await certs();
    await certs();
    assert.equal(calls.length, 2);
  });

  test('a non-OK response rejects', async () => {
    const { fetch } = fakeFetch(() => respond({ status: 500 }));
    const certs = googleCerts({ fetch, now: () => 1_000_000 });
    await assert.rejects(certs());
  });

  test('a 404 rejects too', async () => {
    const { fetch } = fakeFetch(() => respond({ status: 404, cacheControl: null }));
    const certs = googleCerts({ fetch, now: () => 1_000_000 });
    await assert.rejects(certs());
  });

  test('concurrent cold calls make one fetch and all get the result', async (t) => {
    t.mock.timers.enable({ apis: ['AbortSignal.timeout'] }); // no deadline passes here
    // The answer is held back until the test gives it, so all three calls are
    // made while the one fetch is still open.
    let answer;
    const answered = new Promise((resolve) => { answer = resolve; });
    const { fetch, calls } = fakeFetch(() => answered.then(() => respond()));
    const certs = googleCerts({ fetch, now: () => 1_000_000 });
    const all = watch(Promise.all([certs(), certs(), certs()]));
    await turns();
    assert.equal(calls.length, 1, 'one fetch for the three calls');
    assert.equal(all.outcome, null, 'still open until the fetch answers');
    answer();
    await turns();
    assert.deepEqual(all.outcome, { value: [JWKS, JWKS, JWKS] });
    assert.equal(calls.length, 1);
  });

  test('a fetch that never answers (and ignores the signal) rejects near timeoutMs', async (t) => {
    const { fetch } = fakeFetch(hang);
    const certs = googleCerts({ fetch, now: () => 1_000_000, timeoutMs: 200 });
    await expectRejectAt(t, certs, 200);
  });

  test('a body that never finishes rejects near timeoutMs', async (t) => {
    const { fetch } = fakeFetch(hangBody);
    const certs = googleCerts({ fetch, now: () => 1_000_000, timeoutMs: 200 });
    await expectRejectAt(t, certs, 200);
  });

  test('after a timeout the next call fetches again', async (t) => {
    const { fetch, calls } = fakeFetch(hang, () => respond());
    const certs = googleCerts({ fetch, now: () => 1_000_000, timeoutMs: 200 });
    await expectRejectAt(t, certs, 200);
    const next = watch(certs());
    await turns();
    assert.deepEqual(next.outcome, { value: JWKS }, 'the next call gets the keys');
    assert.equal(calls.length, 2);
  });

  test('after a 500 the next call fetches again', async () => {
    const { fetch, calls } = fakeFetch(() => respond({ status: 500 }), () => respond());
    const certs = googleCerts({ fetch, now: () => 1_000_000 });
    await assert.rejects(certs());
    assert.deepEqual(await certs(), JWKS);
    assert.equal(calls.length, 2);
  });

  test('a body that is not JSON rejects and is not cached', async () => {
    const { fetch, calls } = fakeFetch(() => respond({ body: 'not json {' }), () => respond());
    const certs = googleCerts({ fetch, now: () => 1_000_000 });
    await assert.rejects(certs());
    assert.deepEqual(await certs(), JWKS);
    assert.equal(calls.length, 2);
  });

  for (const [name, body] of [
    ['{}', {}],
    ['{ keys: [] }', { keys: [] }],
    ['{ keys: "x" }', { keys: 'x' }],
    ['{ keys: [null] }', { keys: [null] }],
    ['an array', [JWKS]],
  ]) {
    test(`a malformed set ${name} with a positive max-age rejects and is not cached`, async () => {
      const { fetch, calls } = fakeFetch(() => respond({ body }), () => respond());
      const certs = googleCerts({ fetch, now: () => 1_000_000 });
      await assert.rejects(certs());
      assert.deepEqual(await certs(), JWKS);
      assert.equal(calls.length, 2);
    });
  }

  test('works as the certs of checkAccountProof', async () => {
    const { fetch } = fakeFetch(() => respond({ body: { keys: [KEY_A.jwk] } }));
    const certs = googleCerts({ fetch, now: () => NOW_MS });
    const result = await check(makeToken(), { certs });
    assert.deepEqual(result, expect(OUTCOMES.VERIFIED, 'ok'));
  });
});
