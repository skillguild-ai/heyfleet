// A config.json with made-up values, the ways to damage it, and the check that
// a text holds no piece of it. Not a test file (no .test.js suffix).
//
// JSON.parse quotes about 10 characters on each side of the fault in its
// message (seen on 2026-12-23), so whole values are not enough to look for.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadOrCreateIdentity } from '../../../core/identity.js';
import { repoRoot } from './procs.js';

const VALUES = {
  person: 'wexford',
  machine: 'jupiter-9k',
  project: 'zq-cobalt-7431',
  account: 'quillon.vexby@example.com',
};
export const { account: ACCOUNT, project: PROJECT, machine: MACHINE } = VALUES;

export const configOf = (harness) => ({ v: 1, harness, ...VALUES, robot: null, fallback: 'main' });

// As setup writes it.
export const whole = (harness) => `${JSON.stringify(configOf(harness), null, 2)}\n`;

// The words for a file that cannot be read or is no JSON.
export const NOT_READABLE = 'config.json could not be read or is not valid JSON';

// No JSON. The first and the third make JSON.parse quote a value.
export const NO_JSON = {
  'the quote before the account is missing': (harness) => whole(harness).replace(`"${ACCOUNT}`, ACCOUNT),
  'cut off in the middle of the project': (harness) => whole(harness).split(PROJECT)[0] + PROJECT.slice(0, 7),
  'a stray word before the machine': (harness) => whole(harness).replace(`"${MACHINE}`, `an "${MACHINE}`),
};

// Valid JSON that is no setup, or whose topics cannot be used.
export const NO_SETUP = {
  'null': () => 'null\n',
  'a list': (harness) => `[${whole(harness)}]\n`,
};
// An object without a value that every setup writes: missing, empty or no text.
export const MISSING = ['project', 'account', 'person', 'machine'];
export const without = (name, value) => (harness) => `${JSON.stringify({ ...configOf(harness), [name]: value }, null, 2)}\n`;
export const LACKS = {
  'an empty object': () => '{}\n',
  ...Object.fromEntries(MISSING.flatMap((name) => [
    [`no ${name}`, without(name, undefined)],
    [`${name} is empty`, without(name, '')],
    [`${name} is no text`, without(name, 7)],
  ])),
};
export const BAD_TOPICS = {
  'a topic with a space': (harness) => JSON.stringify({ ...configOf(harness), messagesTopic: `${PROJECT} topic` }),
  'the same topic twice': (harness) => JSON.stringify({ ...configOf(harness), messagesTopic: PROJECT, directoryTopic: PROJECT }),
};

// Writes a set-up folder whose config.json holds `text`.
export function setUpDir(dir, text) {
  loadOrCreateIdentity(dir);
  fs.writeFileSync(path.join(dir, 'config.json'), text, { mode: 0o600 });
}

// The words for an identity.json that cannot be used.
export const IDENTITY_DAMAGED = 'identity.json is damaged or cannot be read';

// Cuts identity.json off near its end, in the middle of a key.
export function damageIdentity(dir) {
  const file = path.join(dir, 'identity.json');
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').slice(0, -20));
}

const WIDTH = 5;
// Each run of 5 characters of a value.
const PIECES = Object.values(VALUES).flatMap((value) =>
  Array.from({ length: value.length - WIDTH + 1 }, (_, at) => value.slice(at, at + WIDTH)));

// Exact spellings of this checkout's root (filesystem path and file:// URL,
// with a trailing separator) so stack frames and scratch paths under the repo
// do not look like quoted fixture values.
function repoRootSpellings() {
  const bases = new Set([path.resolve(repoRoot)]);
  try {
    bases.add(fs.realpathSync(repoRoot));
  } catch { /* keep the unresolved path */ }
  const spellings = new Set();
  for (const base of bases) {
    const withSep = base.endsWith(path.sep) ? base : `${base}${path.sep}`;
    spellings.add(withSep);
    const url = pathToFileURL(base).href;
    spellings.add(url.endsWith('/') ? url : `${url}/`);
  }
  return [...spellings].sort((a, b) => b.length - a.length);
}

const REPO_ROOTS = repoRootSpellings();

function withoutRepoRoot(text) {
  let out = text;
  for (const root of REPO_ROOTS) out = out.replaceAll(root, '<repo>/');
  return out;
}

// The pieces of the file's values in `text`. `known`: words that may stand in
// the text for another reason; a piece that is in them too does not count.
// Paths rooted at this checkout are replaced first so folder names cannot
// cause false positives without globally suppressing any piece.
export const piecesIn = (text, known = '') => {
  const scanned = withoutRepoRoot(text);
  return PIECES.filter((piece) => scanned.includes(piece) && !known.includes(piece));
};

export function assertQuotesNothing(text, { known, what = 'the text' } = {}) {
  assert.deepEqual(piecesIn(text, known), [], `${what} holds a piece of config.json:\n${text}`);
}
