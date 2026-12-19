// The one full check of an existing subscription (issue 12, review round 1;
// design.md "Google Cloud layout"). Setup, doctor and joinDirectory use it
// before they reuse a subscription, after a create answered ALREADY_EXISTS,
// and before any seek. A subscription is right only when it is ours in every
// way that decides what it delivers and how long it lasts: its own name in
// the configured project, the topic of that same project, pull delivery, not
// detached, exactly the filter wanted (none for the directory), an explicit
// never-expire policy (an absent policy means Google's 31-day default), and
// the ack deadline and retention that core/pubsub.js createSubscription sets.

import { ACK_DEADLINE_SECONDS, RETENTION_SECONDS } from './pubsub.js';

const RETENTION = `${RETENTION_SECONDS}s`;

// [] when right; else one plain phrase per thing that is wrong.
export function subscriptionProblems(sub, { project, name, topic, filter } = {}) {
  const wrong = [];
  if (sub === null || typeof sub !== 'object') return ['it could not be read'];
  const wantName = `projects/${project}/subscriptions/${name}`;
  if (sub.name !== wantName) wrong.push(`its name is ${sub.name ?? '(none)'}, not ${wantName}`);
  const wantTopic = `projects/${project}/topics/${topic}`;
  if (sub.topic !== wantTopic) wrong.push(`its topic is ${sub.topic ?? '(none)'}, not ${wantTopic}`);
  if (sub.pushConfig?.pushEndpoint) wrong.push('it delivers by push, not pull');
  if (sub.bigqueryConfig?.table || sub.cloudStorageConfig?.bucket) wrong.push('it delivers to BigQuery or Cloud Storage (push), not pull');
  if (sub.detached === true) wrong.push('it is detached from its topic');
  const has = sub.filter ?? '';
  if (filter) {
    if (has !== filter) wrong.push(has ? `its filter is ${has}, not ${filter}` : `it has no filter (it needs ${filter})`);
  } else if (has) {
    wrong.push(`it has a filter (${has}), and needs none`);
  }
  const policy = sub.expirationPolicy;
  if (policy === null || typeof policy !== 'object') wrong.push('it has no expiration policy, so it expires after 31 days unused');
  else if (policy.ttl) wrong.push(`it expires after ${policy.ttl} unused, and must never expire`);
  if (sub.ackDeadlineSeconds !== ACK_DEADLINE_SECONDS) {
    wrong.push(`its ack deadline is ${sub.ackDeadlineSeconds ?? '(none)'} s, not ${ACK_DEADLINE_SECONDS} s`);
  }
  if (sub.messageRetentionDuration !== RETENTION) {
    wrong.push(`its retention is ${sub.messageRetentionDuration ?? '(none)'}, not ${RETENTION}`);
  }
  return wrong;
}

// The project in a subscription's full name, or undefined.
export function projectOf(fullName) {
  return /^projects\/([^/]+)\/subscriptions\//.exec(String(fullName ?? ''))?.[1];
}
