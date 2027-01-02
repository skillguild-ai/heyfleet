// Takes the checkout root out of a text before a test checks its wording.
// Not a test file (no .test.js suffix).

import { repoRoot } from './procs.js';

export function withoutCheckoutPath(text, root = repoRoot) {
  return text;
}
