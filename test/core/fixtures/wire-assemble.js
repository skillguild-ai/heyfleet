// A test-side assembler for the signed bytes of docs/design.md, "Wire format v1".
// It is written from the table, by the test author, and never imports core/.
// The fixture builder uses it to write the expected hex; the tests use it to
// build malformed variants one field at a time. check-encoding-fixtures.py
// re-assembles every fixture in Python from the same table, as a cross-check.
//
// Primitives (docs/design.md): u8; u64 = 8-byte big-endian; bytes = 4-byte
// big-endian length, then the bytes; str = bytes holding UTF-8.

export const u8 = (n) => Buffer.from([n]);

export const u32 = (n) => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
};

export const u64 = (n) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64BE(BigInt(n));
  return b;
};

// bytes(x): length prefix of x, or `len` when a test wants a false prefix.
export const bytes = (x, len = x.length) => Buffer.concat([u32(len), Buffer.from(x)]);

// str(s): a JS string as UTF-8, or raw bytes as they are (for invalid UTF-8).
export const str = (s) => bytes(typeof s === 'string' ? Buffer.from(s, 'utf8') : Buffer.from(s));

export const KIND = { card: 1, hello: 2, accept: 3, rotate: 4, notice: 5, read: 6, end: 7 };

// The end of a job (design.md of the change hand-over-jobs-with-trust-per-friend,
// "Wire format v1 additions"): u8 outcome and u8 start. A number is written as
// it is, so a test can build a value that the table refuses.
export const OUTCOME = { done: 1, refused: 2, failed: 3 };
export const START = { none: 0, 'at-once': 1, press: 2, word: 3 };
const byName = (table, v) => (typeof v === 'number' ? v : table[v]);

export const MAGIC = 'heyfleet/1';

// The payload's inner fields, in table order, each already encoded.
export function payloadFields(kind, p) {
  switch (kind) {
    case 'card':
      return [str(p.address), bytes(p.x25519), bytes(p.mlkem), bytes(p.ed25519), bytes(p.mldsa)];
    case 'hello':
    case 'accept':
      return [bytes(p.request), bytes(p.senderCode), bytes(p.receiverCode)];
    case 'rotate':
      return [bytes(p.card), bytes(p.ed25519), bytes(p.mldsa)];
    case 'notice':
      // str from bot; str to bot; str to chat (empty when
      // none); str reply-to (a full address); u8 wake; str body.
      // wake: 0 for information, 1 expects something, 2 a job (the additions).
      return [str(p.fromBot), str(p.toBot), str(p.toChat), str(p.replyTo), u8(p.job ? 2 : p.wake ? 1 : 0), str(p.body)];
    case 'read':
      // bytes(16): the id of the notice that was read, and nothing else.
      return [bytes(p.notice)];
    case 'end':
      // bytes(16) id of the job's notice; u8 outcome; u8 start; u64 start
      // time; str result.
      return [bytes(p.notice), u8(byName(OUTCOME, p.outcome)), u8(byName(START, p.start)), u64(p.startAt), str(p.result)];
    default:
      throw new Error(`unknown kind ${kind}`);
  }
}

// The nine top-level fields, in table order, each already encoded.
// Replace one entry and Buffer.concat the array to make a variant.
export function fields(m) {
  return [
    str(MAGIC),
    u8(KIND[m.kind]),
    bytes(m.from),
    bytes(m.to),
    bytes(m.id),
    u64(m.created),
    u64(m.expires),
    str(m.account),
    bytes(Buffer.concat(payloadFields(m.kind, m.payload))),
  ];
}

export const F = {
  magic: 0, kind: 1, from: 2, to: 3, id: 4, created: 5, expires: 6, account: 7, payload: 8,
};

export const assemble = (m) => Buffer.concat(fields(m));

// Replace top-level field `name` with the encoded chunk `chunk`.
export function withField(m, name, chunk) {
  const fs = fields(m);
  fs[F[name]] = chunk;
  return Buffer.concat(fs);
}

// Replace inner payload field number `i` with `chunk` (payload re-wrapped).
export function withPayloadField(m, i, chunk) {
  const inner = payloadFields(m.kind, m.payload);
  inner[i] = chunk;
  return withField(m, 'payload', bytes(Buffer.concat(inner)));
}

// Fixture input (byte fields as hex) to a message (byte fields as Uint8Array).
const PAYLOAD_BYTES = {
  card: ['x25519', 'mlkem', 'ed25519', 'mldsa'],
  hello: ['request', 'senderCode', 'receiverCode'],
  accept: ['request', 'senderCode', 'receiverCode'],
  rotate: ['card', 'ed25519', 'mldsa'],
  notice: [],
  read: ['notice'],
  end: ['notice'],
};

const unhex = (s) => new Uint8Array(Buffer.from(s, 'hex'));

export function toMessage(input) {
  const payload = { ...input.payload };
  for (const k of PAYLOAD_BYTES[input.kind]) payload[k] = unhex(input.payload[k]);
  return {
    ...input,
    from: unhex(input.from),
    to: unhex(input.to),
    id: unhex(input.id),
    payload,
  };
}

// Any message-like value with byte fields turned to hex, for deepEqual.
export function toPlain(v) {
  if (v instanceof Uint8Array) return Buffer.from(v).toString('hex');
  if (Array.isArray(v)) return v.map(toPlain);
  if (v && typeof v === 'object') {
    const out = {};
    for (const [k, x] of Object.entries(v)) out[k] = toPlain(x);
    return out;
  }
  return v;
}
