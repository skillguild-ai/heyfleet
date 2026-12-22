// Every message is signed twice over the same signed bytes (docs/design.md):
// Ed25519 (pure, 64 bytes) and ML-DSA-65 with context "heyfleet/1"
// (3309 bytes). A message counts as signed only when both verify.

import { createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';

const CONTEXT = Buffer.from('heyfleet/1');

function privateKey(seed, type, format) {
  if (!(seed instanceof Uint8Array) || seed.length !== 32) {
    throw new RangeError(`${type} seed must be 32 bytes`);
  }
  return createPrivateKey({ key: seed, format, asymmetricKeyType: type });
}

export function signBoth(signed, seeds) {
  if (!(signed instanceof Uint8Array)) throw new TypeError('signed must be bytes');
  const ed = privateKey(seeds?.ed25519, 'ed25519', 'raw-private');
  const ml = privateKey(seeds?.mldsa, 'ml-dsa-65', 'raw-seed');
  return {
    ed25519: sign(null, signed, ed),
    mldsa: sign(null, signed, { key: ml, context: CONTEXT }),
  };
}

// True only when both signatures verify against the given public keys.
// A bad key, signature or length gives false, never a throw.
export function verifyBoth(signed, signatures, publicKeys) {
  try {
    const ed = createPublicKey({
      key: publicKeys.ed25519,
      format: 'raw-public',
      asymmetricKeyType: 'ed25519',
    });
    const ml = createPublicKey({
      key: publicKeys.mldsa,
      format: 'raw-public',
      asymmetricKeyType: 'ml-dsa-65',
    });
    const edOk = verify(null, signed, ed, signatures.ed25519);
    const mlOk = verify(null, signed, { key: ml, context: CONTEXT }, signatures.mldsa);
    return edOk === true && mlOk === true;
  } catch {
    return false;
  }
}
