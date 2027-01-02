// Takes the checkout root out of a text before a test checks its wording.
// Not a test file (no .test.js suffix).

import { repoRoot } from './procs.js';

// Advice quotes full paths under the checkout, and the checkout's own folder
// names are no part of its wording: a check for a word must not fail on them.
// Only the root folder, written with forward slashes or with backslashes,
// becomes <PATH>; all other text stays, the path behind the root too
// (2027-01-01).
export function withoutCheckoutPath(text, root = repoRoot) {
  const folder = root.replace(/[\\/]+$/, '');
  return text
    .replaceAll(folder.replaceAll('\\', '/'), '<PATH>')
    .replaceAll(folder.replaceAll('/', '\\'), '<PATH>');
}
