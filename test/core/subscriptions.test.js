// Tests for core/subscriptions.js (issue 12, review round 1, finding 2:
// "reuse them when they match needs the full topic"): subscriptionProblems,
// the one full check of an existing subscription.
// Written from work/issue-12-setup/interface-round2.md section 2, not from the
// code. Subscriptions are in Google's shape (projects.subscriptions REST
// resource); a pull subscription comes back with pushConfig: {}.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { subscriptionProblems } from '../../core/subscriptions.js';

const P = 'my-gcp-project';
const ID = 'a'.repeat(26);
const INBOX = `inbox-${ID}`;
const FILTER = `attributes.to = "${ID}"`;

// As createSubscription in core/pubsub.js makes them, read back from Google.
const inbox = Object.freeze({
  name: `projects/${P}/subscriptions/${INBOX}`,
  topic: `projects/${P}/topics/messages`,
  filter: FILTER,
  pushConfig: {},
  ackDeadlineSeconds: 60,
  messageRetentionDuration: '604800s',
  expirationPolicy: {},
  state: 'ACTIVE',
});
const dir = Object.freeze({
  name: `projects/${P}/subscriptions/dir-${ID}`,
  topic: `projects/${P}/topics/directory`,
  pushConfig: {},
  ackDeadlineSeconds: 60,
  messageRetentionDuration: '604800s',
  expirationPolicy: {},
  state: 'ACTIVE',
});
const inboxWant = { project: P, name: INBOX, topic: 'messages', filter: FILTER };
const dirWant = { project: P, name: `dir-${ID}`, topic: 'directory', filter: undefined };

const without = (obj, key) => {
  const { [key]: _drop, ...rest } = obj;
  return rest;
};
const has = (problems, word) => problems.some((p) => (word instanceof RegExp ? word.test(p) : p.includes(word)));

describe('subscriptionProblems: a right subscription gives []', () => {
  test('the inbox as Google returns it', () => {
    assert.deepEqual(subscriptionProblems(inbox, inboxWant), []);
  });

  test('the directory subscription as Google returns it', () => {
    assert.deepEqual(subscriptionProblems(dir, dirWant), []);
  });

  test('a ttl of \'\' still never expires', () => {
    assert.deepEqual(subscriptionProblems({ ...inbox, expirationPolicy: { ttl: '' } }, inboxWant), []);
  });

  test('no filter wanted: an empty filter is no filter', () => {
    assert.deepEqual(subscriptionProblems({ ...dir, filter: '' }, dirWant), []);
  });

  test('pushConfig absent is pull delivery too', () => {
    assert.deepEqual(subscriptionProblems(without(dir, 'pushConfig'), dirWant), []);
  });

  test('detached false is not detached', () => {
    assert.deepEqual(subscriptionProblems({ ...dir, detached: false }, dirWant), []);
  });
});

describe('subscriptionProblems: each wrong thing is named (review finding 2)', () => {
  const cases = [
    ['topic in another project', { topic: `projects/other-project/topics/messages` }, 'topic'],
    ['another topic in the project', { topic: `projects/${P}/topics/directory` }, 'topic'],
    ['push delivery', { pushConfig: { pushEndpoint: 'https://example.com/push' } }, 'push'],
    ['detached', { detached: true }, 'detached'],
    ['a different filter', { filter: 'attributes.to = "someoneelse"' }, 'filter'],
    ['no filter when one is wanted', { filter: undefined }, 'filter'],
    ['no expirationPolicy', { expirationPolicy: undefined }, /expir/i],
    ['a ttl', { expirationPolicy: { ttl: '2678400s' } }, /expir/i],
    ['an ack deadline of 10', { ackDeadlineSeconds: 10 }, 'ack deadline'],
    ['an ack deadline absent', { ackDeadlineSeconds: undefined }, 'ack deadline'],
    ["a retention of '600s'", { messageRetentionDuration: '600s' }, 'retention'],
    ['a name in another project', { name: `projects/other-project/subscriptions/${INBOX}` }, 'name'],
    ['another name', { name: `projects/${P}/subscriptions/inbox-other` }, 'name'],
  ];
  for (const [what, change, word] of cases) {
    test(`inbox with ${what}`, () => {
      const sub = { ...inbox };
      for (const [k, v] of Object.entries(change)) {
        if (v === undefined) delete sub[k];
        else sub[k] = v;
      }
      const problems = subscriptionProblems(sub, inboxWant);
      assert.ok(Array.isArray(problems));
      assert.ok(problems.length >= 1, `${what} is wrong`);
      for (const p of problems) assert.equal(typeof p, 'string');
      assert.ok(has(problems, word), `names ${word}: ${JSON.stringify(problems)}`);
    });
  }

  test('a filter on the directory subscription is wrong', () => {
    const problems = subscriptionProblems({ ...dir, filter: 'attributes.k = "card"' }, dirWant);
    assert.ok(has(problems, 'filter'), JSON.stringify(problems));
  });

  test('a directory topic in another project is wrong', () => {
    const problems = subscriptionProblems({ ...dir, topic: 'projects/other-project/topics/directory' }, dirWant);
    assert.ok(has(problems, 'topic'), JSON.stringify(problems));
  });

  test('a BigQuery or Cloud Storage subscription is not pull delivery', () => {
    assert.ok(subscriptionProblems({ ...dir, bigqueryConfig: { table: 'p.d.t' } }, dirWant).length >= 1);
    assert.ok(subscriptionProblems({ ...dir, cloudStorageConfig: { bucket: 'b' } }, dirWant).length >= 1);
  });

  test('several wrong things: one phrase for each', () => {
    const problems = subscriptionProblems(
      { ...inbox, detached: true, ackDeadlineSeconds: 10, messageRetentionDuration: '600s' },
      inboxWant,
    );
    assert.ok(problems.length >= 3, JSON.stringify(problems));
    for (const word of ['detached', 'ack deadline', 'retention']) assert.ok(has(problems, word), word);
  });
});
