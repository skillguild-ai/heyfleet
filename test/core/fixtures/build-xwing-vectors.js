// Builds test/core/fixtures/xwing-vectors.json from the plain-text copy of
// draft-connolly-cfrg-xwing-kem-11, Appendix C.
//
// Run once, by hand:
//   node test/core/fixtures/build-xwing-vectors.js <path to xwing-11.txt>
//
// It does NOT import the code under test. For each vector it takes seed, pk,
// ct and ss from the draft, and derives the combiner's component values
// (ss_M, ss_X, ct_X, pk_X) with node:crypto directly, following draft §5.2 and
// §5.5. Before writing, it checks its own derivation against the draft:
// pk_M ‖ pk_X must equal the draft's pk, and SHA3-256(ss_M ‖ ss_X ‖ ct_X ‖
// pk_X ‖ XWingLabel) must equal the draft's ss. If either check fails it
// writes nothing.

import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import crypto from 'node:crypto';

const draftPath = process.argv[2];
if (!draftPath) {
  console.error('usage: node build-xwing-vectors.js <xwing-11.txt>');
  process.exit(2);
}

const text = readFileSync(draftPath, 'utf8');
// The table of contents also names Appendix C; take the body, the last one.
const start = text.lastIndexOf('Appendix C.  Test vectors');
const end = text.indexOf('Appendix D.  Example of use in X.509', start);
if (start < 0 || end < 0) throw new Error('Appendix C not found');
const body = text.slice(start, end);

const vectors = [];
let current = null;
let field = null;
for (const line of body.split('\n')) {
  const head = /^(seed|sk|pk|eseed|ct|ss)\b\s*([0-9a-f]*)\s*$/.exec(line);
  if (head) {
    field = head[1];
    if (field === 'seed') {
      current = {};
      vectors.push(current);
    }
    current[field] = head[2];
    continue;
  }
  const more = /^\s+([0-9a-f]+)\s*$/.exec(line);
  if (more && current && field) current[field] += more[1];
}

const sizes = { seed: 32, sk: 32, pk: 1216, eseed: 64, ct: 1120, ss: 32 };
if (vectors.length !== 3) throw new Error(`expected 3 vectors, got ${vectors.length}`);
for (const v of vectors) {
  for (const [k, n] of Object.entries(sizes)) {
    if (v[k].length !== n * 2) throw new Error(`${k}: ${v[k].length / 2} bytes, want ${n}`);
  }
  if (v.seed !== v.sk) throw new Error('seed and sk differ');
}

const X25519_PKCS8 = Buffer.from('302e020100300506032b656e04220420', 'hex');
const X25519_SPKI = Buffer.from('302a300506032b656e032100', 'hex');
const XWING_LABEL = Buffer.from('5c2e2f2f5e5c', 'hex');

const out = [];
for (const v of vectors) {
  const seed = Buffer.from(v.seed, 'hex');
  const ct = Buffer.from(v.ct, 'hex');
  // §5.2 expandDecapsulationKey
  const expanded = crypto.createHash('shake256', { outputLength: 96 }).update(seed).digest();
  const mlkemPriv = crypto.createPrivateKey({
    key: expanded.subarray(0, 64),
    format: 'raw-seed',
    asymmetricKeyType: 'ml-kem-768',
  });
  const pkM = crypto.createPublicKey(mlkemPriv).export({ format: 'raw-public' });
  const skX = crypto.createPrivateKey({
    key: Buffer.concat([X25519_PKCS8, expanded.subarray(64, 96)]),
    format: 'der',
    type: 'pkcs8',
  });
  const pkX = crypto.createPublicKey(skX).export({ format: 'der', type: 'spki' }).subarray(12);
  // §5.5 Decapsulate, components only
  const ctM = ct.subarray(0, 1088);
  const ctX = ct.subarray(1088, 1120);
  const ssM = crypto.decapsulate(mlkemPriv, ctM);
  const ssX = crypto.diffieHellman({
    privateKey: skX,
    publicKey: crypto.createPublicKey({
      key: Buffer.concat([X25519_SPKI, ctX]),
      format: 'der',
      type: 'spki',
    }),
  });

  const pk = Buffer.concat([pkM, pkX]).toString('hex');
  if (pk !== v.pk) throw new Error('derived pk does not match the draft');
  const ss = crypto
    .createHash('sha3-256')
    .update(Buffer.concat([ssM, ssX, ctX, pkX, XWING_LABEL]))
    .digest('hex');
  if (ss !== v.ss) throw new Error('derived components do not give the draft ss');

  out.push({
    seed: v.seed,
    pk: v.pk,
    ct: v.ct,
    ss: v.ss,
    ssM: Buffer.from(ssM).toString('hex'),
    ssX: Buffer.from(ssX).toString('hex'),
    ctX: Buffer.from(ctX).toString('hex'),
    pkX: Buffer.from(pkX).toString('hex'),
  });
}

const here = path.dirname(fileURLToPath(import.meta.url));
const target = path.join(here, 'xwing-vectors.json');
const doc = {
  source:
    'draft-connolly-cfrg-xwing-kem-11, Appendix C (seed, pk, ct, ss). ssM, ssX, ctX, pkX derived by test/core/fixtures/build-xwing-vectors.js with node:crypto, checked to reproduce the draft pk and ss.',
  vectors: out,
};
writeFileSync(target, JSON.stringify(doc, null, 2) + '\n');
console.log(`wrote ${out.length} vectors to ${target}`);
