// Shared behavioral assertion for duplicate-address `send` refusal (spec
// identity-and-friends "Two friends at the same address"). Independent of
// core/tools.js: never imports refusal text from production code.
import assert from 'node:assert/strict';
import { FORBIDDEN_CLI } from './not-set-up.js';

export function assertDupRefusal(out, prefix, label = prefix) {
  assert.equal(out.status, 'not-sent', label);
  assert.equal(out.messageId, null, label);
  assert.equal(typeof out.reason, 'string', label);
  assert.equal(out.text, `not sent: ${out.reason}`, label);
  assert.ok(out.reason.includes(prefix), `${label}: names duplicate prefix ${prefix}: ${out.reason}`);
  assert.match(
    out.reason,
    /\bask\s+(?:your|their)\s+agent\b.*\b(?:computers?|machines?)\b.*\banother name\b/i,
    `${label}: tells user to ask their agent on one of those computers to give it another name: ${out.reason}`,
  );
  assert.match(out.reason, /\bquit\b.*\b(?:reopen|open)\b/i, `${label}: mentions quitting and reopening the app: ${out.reason}`);
  assert.match(out.reason, /\bremove\b.*\b(?:re-?add|add)\b/i, `${label}: mentions removing and re-adding that friend: ${out.reason}`);
  assert.match(out.reason, /\bfriends list\b/i, `${label}: mentions checking friends list: ${out.reason}`);
  assert.match(
    out.reason,
    /\bif both still (?:show|hold|have|match)\b[^;]*\bsame address\b[^;]*\bwait a minute\b.*\b(?:do it again|repeat)\b/i,
    `${label}: states that if both still show the same address, wait a minute and repeat: ${out.reason}`,
  );
  assert.doesNotMatch(out.reason, FORBIDDEN_CLI, `${label}: must not name any CLI command: ${out.reason}`);
}
