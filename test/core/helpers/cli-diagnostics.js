// Shared assertions for plain-word CLI diagnostics in setup, doctor, rotate,
// and cli (openspec/changes/ai-runs-heyfleet-commands, Group 2).
// Independent of production code: never imports diagnostic strings from core/.
//
// Outside `core/cli.js` usage text on exit 2 and Exception #4
// (`run: gcloud auth login` for missing/expired/unauthenticated Google sign-in),
// diagnostics MUST NOT order a human to type `heyfleet` CLI commands, `chmod`,
// or non-login `gcloud` commands.
import assert from 'node:assert/strict';

export const FORBIDDEN_CLI_ORDER =
  /\b(?:heyfleet\s+(?:setup|doctor|rotate|connect)(?!:)|run\s+(?:heyfleet|setup|doctor)|chmod|gcloud\s+(?:pubsub|services\s+enable|config\s+set))\b/i;

export const PLAIN_SETUP_RETRY =
  /\b(?:try|retry|repeat|finish|complete)\b[^.\n]*\bsetup\b|\bsetup\b[^.\n]*\bagain\b|\bset(?:ting)?\s+(?:it|[A-Z][\w -]*|this app|an app|Heyfleet)\s+up(?:\s+again)?\b|\bset\s+up\b[^.\n]*\bagain\b/i;

export function assertNoCliOrder(text, label = 'diagnostic') {
  assert.equal(typeof text, 'string', `${label}: expected a string`);
  assert.doesNotMatch(text, FORBIDDEN_CLI_ORDER, `${label}: must not order a CLI command to type: ${text}`);
}

export function assertNoCliOrders(items, label = 'diagnostics') {
  for (const item of items) assertNoCliOrder(item, label);
}

// Whole-token match for a service host name (e.g., pubsub.googleapis.com),
// rejecting prefix/suffix lookalikes while tolerating surrounding punctuation.
export function hasServiceToken(text, service) {
  return String(text)
    .split(/[^a-z0-9.-]+/i)
    .some((tok) => tok.replace(/\.+$/, '') === service);
}
