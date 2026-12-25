// Builds test/core/fixtures/encoding-fixtures.json (the notice payload has str
// to chat, empty when none, and str reply-to, a full 4- or 5-part address, after
// to bot):
// the fixture identity, a second key set for the same identity id (the keys a
// rotate moves to), and one signed-bytes fixture per kind. The kind `end` and
// the wake value 2 of a job come from the table "Wire format v1 additions" in
// openspec/changes/hand-over-jobs-with-trust-per-friend/design.md.
//
// Run once, by hand:
//   node test/core/fixtures/build-encoding-fixtures.js
// then cross-check it with:
//   python3 test/core/fixtures/check-encoding-fixtures.py
//
// It does NOT import the code under test. Public keys come from node:crypto
// as docs/design.md "Crypto" says (X-Wing seed per draft-connolly-cfrg-xwing-kem-11
// §5.2: expanded = SHAKE256(seed, 96); ML-KEM-768 from expanded[0:64],
// X25519 from expanded[64:96]; Ed25519 and ML-DSA-65 from 32-byte seeds).
// The signed bytes come from wire-assemble.js, written from the docs/design.md
// table. The friend code is SHA-256 and base32 by hand here, and recomputed in
// Python by the checker; the tests hold the 52-character answer as a literal.

import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import crypto from 'node:crypto';
import { assemble } from './wire-assemble.js';

const seq = (start, n = 32) => Buffer.from(Array.from({ length: n }, (_, i) => (start + i) & 0xff));
const hex = (b) => Buffer.from(b).toString('hex');
const raw = (key) => crypto.createPublicKey(key).export({ format: 'raw-public' });

function publicKeys(seeds) {
  const expanded = crypto.createHash('shake256', { outputLength: 96 }).update(seeds.xwing).digest();
  const mlkem = crypto.createPrivateKey({
    key: expanded.subarray(0, 64), format: 'raw-seed', asymmetricKeyType: 'ml-kem-768',
  });
  const x25519 = crypto.createPrivateKey({
    key: expanded.subarray(64, 96), format: 'raw-private', asymmetricKeyType: 'x25519',
  });
  const ed25519 = crypto.createPrivateKey({
    key: seeds.ed25519, format: 'raw-private', asymmetricKeyType: 'ed25519',
  });
  const mldsa = crypto.createPrivateKey({
    key: seeds.mldsa, format: 'raw-seed', asymmetricKeyType: 'ml-dsa-65',
  });
  const pub = { x25519: raw(x25519), mlkem: raw(mlkem), ed25519: raw(ed25519), mldsa: raw(mldsa) };
  const sizes = { x25519: 32, mlkem: 1184, ed25519: 32, mldsa: 1952 };
  for (const [k, n] of Object.entries(sizes)) {
    if (pub[k].length !== n) throw new Error(`${k}: ${pub[k].length} bytes, want ${n}`);
  }
  return pub;
}

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function base32(buf) {
  let bits = '';
  for (const b of buf) bits += b.toString(2).padStart(8, '0');
  while (bits.length % 5) bits += '0';
  let out = '';
  for (let i = 0; i < bits.length; i += 5) out += B32[parseInt(bits.slice(i, i + 5), 2)];
  return out;
}

function identity(id, seeds) {
  const pub = publicKeys(seeds);
  const codeRaw = crypto
    .createHash('sha256')
    .update(Buffer.concat([id, pub.x25519, pub.mlkem, pub.ed25519, pub.mldsa]))
    .digest();
  const code = base32(codeRaw);
  if (code.length !== 52) throw new Error(`code has ${code.length} characters`);
  return {
    id: hex(id),
    seeds: { xwing: hex(seeds.xwing), ed25519: hex(seeds.ed25519), mldsa: hex(seeds.mldsa) },
    public: {
      x25519: hex(pub.x25519), mlkem: hex(pub.mlkem), ed25519: hex(pub.ed25519), mldsa: hex(pub.mldsa),
    },
    friendCodeRaw: hex(codeRaw),
    friendCode: code,
  };
}

// The fixture identity: fixed id and three fixed seeds.
const ID = seq(0x00, 16);
const me = identity(ID, { xwing: seq(0x20), ed25519: seq(0x40), mldsa: seq(0x60) });
// New keys for the same identity id, used by the rotate fixture and as
// "another identity's keys" in the signature tests.
const newKeys = identity(ID, { xwing: seq(0x80), ed25519: seq(0xa0), mldsa: seq(0xc0) });
// A peer: only an id and a raw friend code are needed.
const peer = { id: hex(seq(0xf0, 16)), friendCodeRaw: hex(seq(0x11, 32)) };
const ZERO16 = '00'.repeat(16);

const DAY = 86_400_000;
// 2026-12-18T10:00:00.000Z = 1797588000000 ms, above 2^32.
const T = Date.UTC(2026, 11, 18, 10, 0, 0);
if (T !== 1797588000000) throw new Error(`T is ${T}`);

const inputs = {
  card: {
    kind: 'card',
    from: me.id,
    to: ZERO16,
    id: hex(seq(0x30, 16)),
    created: T + 1,
    expires: T + 1 + 14 * DAY,
    account: 'mac-mini-msg@my-gcp-project.iam.gserviceaccount.com',
    payload: {
      address: 'owner/mac-mini/claude-code',
      x25519: me.public.x25519,
      mlkem: me.public.mlkem,
      ed25519: me.public.ed25519,
      mldsa: me.public.mldsa,
    },
  },
  cardNewKeys: {
    kind: 'card',
    from: me.id,
    to: ZERO16,
    id: hex(seq(0x38, 16)),
    created: T + 2 * DAY,
    expires: T + 2 * DAY + 30 * DAY,
    account: 'mac-mini-msg@my-gcp-project.iam.gserviceaccount.com',
    payload: {
      address: 'owner/mac-mini/claude-code',
      x25519: newKeys.public.x25519,
      mlkem: newKeys.public.mlkem,
      ed25519: newKeys.public.ed25519,
      mldsa: newKeys.public.mldsa,
    },
  },
  hello: {
    kind: 'hello',
    from: me.id,
    to: peer.id,
    id: hex(seq(0x40, 16)),
    created: T + 60_000 + 7,
    expires: T + 60_000 + 7 + 7 * DAY,
    account: "o'neil+tag@example.com",
    payload: {
      request: hex(seq(0x50, 16)),
      senderCode: me.friendCodeRaw,
      receiverCode: peer.friendCodeRaw,
    },
  },
  accept: {
    kind: 'accept',
    from: peer.id,
    to: me.id,
    id: hex(seq(0x60, 16)),
    created: T + 120_000 + 13,
    expires: T + 120_000 + 13 + 3 * DAY,
    account: 'peer@example.com',
    payload: {
      request: hex(seq(0x50, 16)),
      senderCode: peer.friendCodeRaw,
      receiverCode: me.friendCodeRaw,
    },
  },
  rotate: {
    kind: 'rotate',
    from: me.id,
    to: peer.id,
    id: hex(seq(0x70, 16)),
    created: T + 2 * DAY + 5,
    expires: T + 2 * DAY + 5 + 7 * DAY - 1,
    account: 'mac-mini-msg@my-gcp-project.iam.gserviceaccount.com',
    payload: {
      card: null, // filled below with cardNewKeys' signed bytes
      ed25519: hex(Buffer.alloc(64, 0xe5)),
      mldsa: hex(seq(0x09, 3309)),
    },
  },
  notice: {
    kind: 'notice',
    from: me.id,
    to: peer.id,
    id: hex(seq(0x80, 16)),
    created: T + 3_600_000 + 42,
    expires: T + 3_600_000 + 42 + 7 * DAY,
    account: 'mac-mini-msg@my-gcp-project.iam.gserviceaccount.com',
    payload: {
      fromBot: 'kq',
      toBot: 'shop-helper',
      toChat: 'review',
      replyTo: 'owner/mac-mini/claude-code/kq/home',
      wake: true,
      body: '检查完了 ✅ checks are green.\nSee issue 6 😀',
    },
  },
  noticeQuiet: {
    kind: 'notice',
    from: peer.id,
    to: me.id,
    id: hex(seq(0x90, 16)),
    created: T + 7_200_000,
    expires: T + 7_200_000 + 1000,
    account: 'peer@example.com',
    payload: { fromBot: 'bot-2', toBot: 'kq', toChat: '', replyTo: 'owner/mac-x/codex/bot-2', wake: false, body: 'ok' },
  },
  // The peer says that it read the notice of the fixture `notice`.
  read: {
    kind: 'read',
    from: peer.id,
    to: me.id,
    id: hex(seq(0xa0, 16)),
    created: T + 10_800_000 + 99,
    expires: T + 10_800_000 + 99 + 7 * DAY,
    account: 'peer@example.com',
    payload: { notice: hex(seq(0x80, 16)) },
  },
  // The end of a job (design.md of the change hand-over-jobs-with-trust-per-friend,
  // "Wire format v1 additions"): the peer ends the job of the fixture `notice`
  // as done, started by a press of its user, with a result.
  end: {
    kind: 'end',
    from: peer.id,
    to: me.id,
    id: hex(seq(0xb0, 16)),
    created: T + 14_400_000 + 3,
    expires: T + 14_400_000 + 3 + 7 * DAY,
    account: 'peer@example.com',
    payload: {
      notice: hex(seq(0x80, 16)),
      outcome: 'done',
      start: 'press',
      startAt: T + 3_700_000 + 11,
      result: '完成 ✅ all checks green.\nPR #7 merged 😀',
    },
  },
  // Refused with no start recorded: start 0, start time 0, an empty result.
  endRefused: {
    kind: 'end',
    from: peer.id,
    to: me.id,
    id: hex(seq(0xc0, 16)),
    created: T + 18_000_000,
    expires: T + 18_000_000 + DAY,
    account: 'peer@example.com',
    payload: {
      notice: hex(seq(0x80, 16)),
      outcome: 'refused',
      start: 'none',
      startAt: 0,
      result: '',
    },
  },
};

const fromHex = (input) => {
  const m = structuredClone(input);
  for (const k of ['from', 'to', 'id']) m[k] = Buffer.from(m[k], 'hex');
  for (const [k, v] of Object.entries(m.payload)) {
    if (typeof v === 'string' && !['address', 'fromBot', 'toBot', 'toChat', 'replyTo', 'body', 'outcome', 'start', 'result'].includes(k)) {
      m.payload[k] = Buffer.from(v, 'hex');
    }
  }
  return m;
};

const messages = {};
for (const name of ['card', 'cardNewKeys', 'hello', 'accept']) {
  messages[name] = { input: inputs[name], hex: hex(assemble(fromHex(inputs[name]))) };
}
inputs.rotate.payload.card = messages.cardNewKeys.hex;
for (const name of ['rotate', 'notice', 'noticeQuiet', 'read', 'end', 'endRefused']) {
  messages[name] = { input: inputs[name], hex: hex(assemble(fromHex(inputs[name]))) };
}

const here = path.dirname(fileURLToPath(import.meta.url));
const target = path.join(here, 'encoding-fixtures.json');
const doc = {
  source:
    'Built by test/core/fixtures/build-encoding-fixtures.js from the design.md "Wire format v1" table and "Friend code" paragraph, not from core/. Cross-checked by check-encoding-fixtures.py.',
  identity: me,
  newKeys,
  peer,
  messages,
};
writeFileSync(target, JSON.stringify(doc, null, 2) + '\n');
console.log(`wrote ${Object.keys(messages).length} messages to ${target}`);
console.log(`friend code ${me.friendCode}`);
console.log(`new-keys friend code ${newKeys.friendCode}`);
