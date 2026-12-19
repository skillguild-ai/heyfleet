// X-Wing KEM (X25519 + ML-KEM-768), draft-connolly-cfrg-xwing-kem-11 §5.
// Node built-in crypto only.

import {
  createHash,
  createPrivateKey,
  createPublicKey,
  decapsulate as kemDecapsulate,
  diffieHellman,
  encapsulate as kemEncapsulate,
  generateKeyPairSync,
  randomBytes,
} from 'node:crypto';

const XWING_LABEL = Buffer.from('5c2e2f2f5e5c', 'hex'); // "\./" "/^\"

function bytes(value, length, name) {
  if (!(value instanceof Uint8Array) || value.length !== length) {
    throw new RangeError(`${name} must be ${length} bytes`);
  }
  return value;
}

// §5.2: expandDecapsulationKey. The ML-KEM key is imported from its 64-byte
// seed (d ‖ z), which is KeyGen_internal(d, z).
function expand(seed) {
  bytes(seed, 32, 'seed');
  const expanded = createHash('shake256', { outputLength: 96 }).update(seed).digest();
  const skM = createPrivateKey({
    key: expanded.subarray(0, 64),
    format: 'raw-seed',
    asymmetricKeyType: 'ml-kem-768',
  });
  const skX = createPrivateKey({
    key: expanded.subarray(64, 96),
    format: 'raw-private',
    asymmetricKeyType: 'x25519',
  });
  const pkM = createPublicKey(skM).export({ format: 'raw-public' });
  const pkX = createPublicKey(skX).export({ format: 'raw-public' });
  return { skM, skX, pkM, pkX };
}

function x25519Public(raw) {
  return createPublicKey({ key: raw, format: 'raw-public', asymmetricKeyType: 'x25519' });
}

// §5.2.1: GenerateKeyPairDerand
export function deriveKeyPair(seed) {
  const { pkM, pkX } = expand(seed);
  return { seed: Uint8Array.from(seed), publicKey: Buffer.concat([pkM, pkX]) };
}

// §5.2: GenerateKeyPair = GenerateKeyPairDerand(random(32))
export function generateKeyPair() {
  return deriveKeyPair(randomBytes(32));
}

// §5.4. Importing pk_M runs the ML-KEM encapsulation key check (FIPS 203
// §7.2); a key that fails it throws.
export function encapsulate(publicKey) {
  bytes(publicKey, 1216, 'publicKey');
  const pkM = createPublicKey({
    key: publicKey.subarray(0, 1184),
    format: 'raw-public',
    asymmetricKeyType: 'ml-kem-768',
  });
  const pkX = publicKey.subarray(1184, 1216);
  const ek = generateKeyPairSync('x25519');
  const ctX = ek.publicKey.export({ format: 'raw-public' });
  const ssX = diffieHellman({ privateKey: ek.privateKey, publicKey: x25519Public(pkX) });
  const { sharedKey: ssM, ciphertext: ctM } = kemEncapsulate(pkM);
  return {
    sharedSecret: combiner(ssM, ssX, ctX, pkX),
    ciphertext: Buffer.concat([ctM, ctX]),
  };
}

// §5.5
export function decapsulate(ciphertext, seed) {
  bytes(ciphertext, 1120, 'ciphertext');
  const { skM, skX, pkX } = expand(seed);
  const ctM = ciphertext.subarray(0, 1088);
  const ctX = ciphertext.subarray(1088, 1120);
  const ssM = kemDecapsulate(skM, ctM);
  // Differs from draft-11 §5.5 on purpose: when ct_X is a low-order point
  // (the X25519 result is all zeros), OpenSSL refuses the derivation and this
  // throws, where the draft would compute a secret. Such a ct_X cannot come
  // from §5.4 encapsulation (a fresh key times the base point), and issue 5
  // requires a modified message to fail, so the throw is kept.
  const ssX = diffieHellman({ privateKey: skX, publicKey: x25519Public(ctX) });
  return combiner(ssM, ssX, ctX, pkX);
}

// §5.3: SHA3-256(ss_M ‖ ss_X ‖ ct_X ‖ pk_X ‖ XWingLabel)
export function combiner(ssM, ssX, ctX, pkX) {
  return createHash('sha3-256')
    .update(bytes(ssM, 32, 'ssM'))
    .update(bytes(ssX, 32, 'ssX'))
    .update(bytes(ctX, 32, 'ctX'))
    .update(bytes(pkX, 32, 'pkX'))
    .update(XWING_LABEL)
    .digest();
}
