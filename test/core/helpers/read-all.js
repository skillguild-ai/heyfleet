// An `inbox` answer holds one message (spec message-delivery "One message at a
// time"). These two read until nothing waits, so that a test about WHICH
// messages a chat gets can still compare the whole list.
// Not a test file (no .test.js suffix).

import assert from 'node:assert/strict';
import { readInbox } from '../../../core/notices.js';

const LIMIT = 1000; // a reader that never ends must fail, not hang

// readInbox until it gives no message: the messages, oldest first, or null for a
// chat with no identity. Checks each time that what is left is a list of ids, one
// shorter than before.
export function readAll(store, options = {}) {
  const out = [];
  let left = null;
  for (let i = 0; i < LIMIT; i += 1) {
    const answer = readInbox(store, options);
    if (answer === null) return null;
    assert.ok(answer !== null && typeof answer === 'object' && !Array.isArray(answer), 'readInbox gives { notice, left }');
    assert.ok(Array.isArray(answer.left), 'readInbox gives { notice, left }');
    if (left !== null) assert.deepEqual([answer.notice?.messageId ?? null, ...answer.left], left.length > 0 ? left : [null], 'the oldest one of those left before');
    if (answer.notice === null) return out;
    out.push(answer.notice);
    left = answer.left;
  }
  return assert.fail('readInbox never came to an end');
}

// The `inbox` tool until it gives no message: { notices, texts, last }, `last`
// being the answer with nothing in it.
export async function inboxAll(tools, caller) {
  const notices = [];
  const texts = [];
  for (let i = 0; i < LIMIT; i += 1) {
    const answer = await tools.inbox({}, caller);
    assert.equal(answer.status, 'ok', answer.text);
    if (answer.notices.length === 0) return { notices, texts, last: answer };
    assert.equal(answer.notices.length, 1, 'one message in one answer');
    notices.push(answer.notices[0]);
    texts.push(answer.text);
  }
  return assert.fail('inbox never came to an end');
}
