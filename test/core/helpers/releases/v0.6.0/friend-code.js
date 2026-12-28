// Friend code (docs/design.md): SHA-256 over identity id (16) ‖ X25519 public (32)
// ‖ ML-KEM-768 public (1184) ‖ Ed25519 public (32) ‖ ML-DSA-65 public (1952),
// written in base32 (RFC 4648 §6 alphabet, uppercase, no padding, unused bits
// zero): 52 characters.

import { createHash } from 'node:crypto';
import { refusal } from './errors.js';

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

const PARTS = [
  ['id', 16],
  ['x25519', 32],
  ['mlkem', 1184],
  ['ed25519', 32],
  ['mldsa', 1952],
];

export function encodeBase32(bytes) {
  if (!(bytes instanceof Uint8Array)) throw new TypeError('bytes must be a Uint8Array');
  let out = '';
  let buffer = 0;
  let bits = 0;
  for (const byte of bytes) {
    buffer = ((buffer << 8) | byte) & 0xfff;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += ALPHABET[(buffer >> bits) & 31];
    }
  }
  if (bits > 0) out += ALPHABET[(buffer << (5 - bits)) & 31];
  return out;
}

export function friendCodeRaw(keys) {
  const hash = createHash('sha256');
  for (const [name, length] of PARTS) {
    const value = keys?.[name];
    if (!(value instanceof Uint8Array) || value.length !== length) {
      throw refusal('HEYFLEET_FORMAT', `${name} must be ${length} bytes`);
    }
    hash.update(value);
  }
  return hash.digest();
}

export function friendCode(keys) {
  return encodeBase32(friendCodeRaw(keys));
}
