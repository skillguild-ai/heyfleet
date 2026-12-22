// Seal and open one message for one receiver: X-Wing + AES-256-GCM.
// Layout (docs/design.md, Wire format v1):
//   X-Wing ciphertext (1120) ‖ nonce (12) ‖ AES-256-GCM ciphertext ‖ tag (16)
// Associated data: str "heyfleet/1" ‖ str v ‖ str k ‖ str to, in that order,
// where str = 4-byte big-endian length, then strict UTF-8.

import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { decapsulate, encapsulate } from './xwing.js';

const MAGIC = 'heyfleet/1';
const KEM_CT = 1120;
const NONCE = 12;
const TAG = 16;

function str(value, name) {
  if (typeof value !== 'string' || !value.isWellFormed()) {
    throw new TypeError(`${name} must be a well-formed string`);
  }
  const body = Buffer.from(value, 'utf8');
  const length = Buffer.alloc(4);
  length.writeUInt32BE(body.length);
  return Buffer.concat([length, body]);
}

function associatedData(attributes) {
  if (attributes === null || typeof attributes !== 'object') {
    throw new TypeError('attributes must be an object');
  }
  return Buffer.concat([
    str(MAGIC, 'magic'),
    str(attributes.v, 'v'),
    str(attributes.k, 'k'),
    str(attributes.to, 'to'),
  ]);
}

export function seal(publicKey, attributes, plaintext) {
  const ad = associatedData(attributes);
  if (!(plaintext instanceof Uint8Array)) throw new TypeError('plaintext must be bytes');
  const { sharedSecret, ciphertext } = encapsulate(publicKey);
  const nonce = randomBytes(NONCE);
  const cipher = createCipheriv('aes-256-gcm', sharedSecret, nonce, { authTagLength: TAG });
  cipher.setAAD(ad);
  const body = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([ciphertext, nonce, body, cipher.getAuthTag()]);
}

export function open(seed, attributes, data) {
  const ad = associatedData(attributes);
  if (!(data instanceof Uint8Array) || data.length < KEM_CT + NONCE + TAG) {
    throw new RangeError('sealed data too short');
  }
  const key = decapsulate(data.subarray(0, KEM_CT), seed);
  const nonce = data.subarray(KEM_CT, KEM_CT + NONCE);
  const body = data.subarray(KEM_CT + NONCE, data.length - TAG);
  const tag = data.subarray(data.length - TAG);
  const decipher = createDecipheriv('aes-256-gcm', key, nonce, { authTagLength: TAG });
  decipher.setAAD(ad);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(body), decipher.final()]);
}
