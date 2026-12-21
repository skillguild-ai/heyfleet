// Offline tests for Issue 121: RFC 3986 path-segment percent-encoding of topic
// and subscription names in Pub/Sub request URLs while keeping JSON bodies
// unchanged. Intercepts globalThis.fetch so no network or loopback socket is
// opened.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  createPubSub,
  MESSAGES_TOPIC,
  DIRECTORY_TOPIC,
} from '../../core/pubsub.js';

const PROJECT = 'my-gcp-project';
const OWNER = 'owner@example.com';
const BASE = `https://pubsub.googleapis.com/v1/projects/${PROJECT}`;
const SEEK_MS = 1797588000000; // 2026-12-18T10:00:00.000Z

function stubFetch(t, responder) {
  const requests = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const rec = {
      url: String(url),
      method: init.method ?? 'GET',
      body: init.body ?? null,
    };
    requests.push(rec);
    return responder(rec, requests.length);
  };
  t.after(() => {
    globalThis.fetch = realFetch;
  });
  return requests;
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function makeClient() {
  return createPubSub({
    project: PROJECT,
    account: OWNER,
    tokens: { accessToken: async () => 'fake-access-token' },
    attempts: 1,
    sleep: async () => {},
  });
}

describe('Pub/Sub URL path-segment encoding (issue 121)', () => {
  test('publish encodes % in custom topic name once and preserves :publish suffix', async (t) => {
    const requests = stubFetch(t, () => jsonResponse({ messageIds: ['m-1'] }));
    const client = makeClient();

    const ids = await client.publish('team%41', [{ data: Buffer.from('hi') }]);

    assert.deepEqual(ids, ['m-1']);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].method, 'POST');
    assert.equal(requests[0].url, `${BASE}/topics/team%2541:publish`);
  });

  test('publish encodes already-percent-like and multiple-% topic names exactly once', async (t) => {
    const requests = stubFetch(t, () => jsonResponse({ messageIds: ['m-1'] }));
    const client = makeClient();

    await client.publish('team%2541', [{ data: Buffer.from('a') }]);
    await client.publish('a%41%2F%25b', [{ data: Buffer.from('b') }]);

    assert.deepEqual(
      requests.map((r) => ({ method: r.method, url: r.url })),
      [
        { method: 'POST', url: `${BASE}/topics/team%252541:publish` },
        { method: 'POST', url: `${BASE}/topics/a%2541%252F%2525b:publish` },
      ],
    );
  });

  test('publish encodes + and % while keeping unreserved characters unchanged', async (t) => {
    const requests = stubFetch(t, () => jsonResponse({ messageIds: ['m-1'] }));
    const client = makeClient();

    await client.publish('A1._~+%-z', [{ data: Buffer.from('hi') }]);

    assert.equal(requests.length, 1);
    assert.equal(requests[0].method, 'POST');
    assert.equal(requests[0].url, `${BASE}/topics/A1._~%2B%25-z:publish`);
  });

  test('createSubscription encodes % in subscription URL while keeping custom topic unencoded in JSON body', async (t) => {
    const requests = stubFetch(t, () => jsonResponse({ name: `projects/${PROJECT}/subscriptions/sub%41` }));
    const client = makeClient();

    await client.createSubscription('sub%41', { topic: 'team%41' });

    assert.equal(requests.length, 1);
    assert.equal(requests[0].method, 'PUT');
    assert.equal(requests[0].url, `${BASE}/subscriptions/sub%2541`);
    assert.equal(JSON.parse(requests[0].body).topic, `projects/${PROJECT}/topics/team%41`);
  });

  test('createSubscription keeps custom topic with % unencoded in JSON body when subscription name is ordinary', async (t) => {
    const requests = stubFetch(t, () => jsonResponse({ name: 'ok' }));
    const client = makeClient();

    await client.createSubscription('inbox-a234567bcdefghijklmnopqrst', { topic: 'team%41' });
    await client.createSubscription('dir-a234567bcdefghijklmnopqrst', { topic: 'team%2541' });

    assert.deepEqual(
      requests.map((r) => ({
        method: r.method,
        url: r.url,
        topic: JSON.parse(r.body).topic,
      })),
      [
        {
          method: 'PUT',
          url: `${BASE}/subscriptions/inbox-a234567bcdefghijklmnopqrst`,
          topic: `projects/${PROJECT}/topics/team%41`,
        },
        {
          method: 'PUT',
          url: `${BASE}/subscriptions/dir-a234567bcdefghijklmnopqrst`,
          topic: `projects/${PROJECT}/topics/team%2541`,
        },
      ],
    );
  });

  test('createSubscription encodes + and % in subscription URL and leaves both unchanged in JSON body topic', async (t) => {
    const requests = stubFetch(t, () => jsonResponse({ name: 'ok' }));
    const client = makeClient();

    await client.createSubscription('A1._~+%-z', { topic: 'A1._~+%-z' });

    assert.equal(requests.length, 1);
    assert.equal(requests[0].method, 'PUT');
    assert.equal(requests[0].url, `${BASE}/subscriptions/A1._~%2B%25-z`);
    assert.equal(JSON.parse(requests[0].body).topic, `projects/${PROJECT}/topics/A1._~+%-z`);
  });

  test('getSubscription encodes % and + in subscription URL once, including 404 responses', async (t) => {
    const requests = stubFetch(t, (_rec, n) => {
      if (n === 3) {
        return jsonResponse({ error: { code: 404, status: 'NOT_FOUND', message: 'not found' } }, 404);
      }
      return jsonResponse({ name: `sub-${n}` });
    });
    const client = makeClient();

    const first = await client.getSubscription('sub%41');
    const second = await client.getSubscription('sub%2541');
    const missing = await client.getSubscription('A1._~+%-z');

    assert.deepEqual(first, { name: 'sub-1' });
    assert.deepEqual(second, { name: 'sub-2' });
    assert.equal(missing, null);
    assert.deepEqual(
      requests.map((r) => ({ method: r.method, url: r.url })),
      [
        { method: 'GET', url: `${BASE}/subscriptions/sub%2541` },
        { method: 'GET', url: `${BASE}/subscriptions/sub%252541` },
        { method: 'GET', url: `${BASE}/subscriptions/A1._~%2B%25-z` },
      ],
    );
  });

  test('pull encodes % and + in subscription URL once and preserves :pull suffix', async (t) => {
    const requests = stubFetch(t, () => jsonResponse({}));
    const client = makeClient();

    await client.pull('sub%41');
    await client.pull('A1._~+%-z', { maxMessages: 5 });

    assert.deepEqual(
      requests.map((r) => ({ method: r.method, url: r.url })),
      [
        { method: 'POST', url: `${BASE}/subscriptions/sub%2541:pull` },
        { method: 'POST', url: `${BASE}/subscriptions/A1._~%2B%25-z:pull` },
      ],
    );
  });

  test('acknowledge encodes % and + in subscription URL once and preserves :acknowledge suffix', async (t) => {
    const requests = stubFetch(t, () => jsonResponse({}));
    const client = makeClient();

    await client.acknowledge('sub%41', ['ack-1']);
    await client.acknowledge('A1._~+%-z', ['ack-2']);

    assert.deepEqual(
      requests.map((r) => ({ method: r.method, url: r.url })),
      [
        { method: 'POST', url: `${BASE}/subscriptions/sub%2541:acknowledge` },
        { method: 'POST', url: `${BASE}/subscriptions/A1._~%2B%25-z:acknowledge` },
      ],
    );
  });

  test('seek encodes % and + in subscription URL once and preserves :seek suffix', async (t) => {
    const requests = stubFetch(t, () => jsonResponse({}));
    const client = makeClient();

    await client.seek('sub%41', SEEK_MS);
    await client.seek('A1._~+%-z', SEEK_MS);

    assert.deepEqual(
      requests.map((r) => ({ method: r.method, url: r.url })),
      [
        { method: 'POST', url: `${BASE}/subscriptions/sub%2541:seek` },
        { method: 'POST', url: `${BASE}/subscriptions/A1._~%2B%25-z:seek` },
      ],
    );
  });

  test('default topics (messages, directory) and ordinary subscriptions keep the exact same URLs and JSON bodies', async (t) => {
    const requests = stubFetch(t, (rec) => {
      if (rec.url.endsWith(':publish')) return jsonResponse({ messageIds: ['m-1'] });
      return jsonResponse({});
    });
    const client = makeClient();
    const inboxSub = 'inbox-a234567bcdefghijklmnopqrst';
    const dirSub = 'dir-a234567bcdefghijklmnopqrst';

    await client.publish(MESSAGES_TOPIC, [{ data: Buffer.from('m') }]);
    await client.publish(DIRECTORY_TOPIC, [{ data: Buffer.from('d') }]);
    await client.createSubscription(inboxSub, { topic: MESSAGES_TOPIC });
    await client.createSubscription(dirSub, { topic: DIRECTORY_TOPIC });
    await client.getSubscription(inboxSub);
    await client.pull(inboxSub);
    await client.acknowledge(inboxSub, ['ack-1']);
    await client.seek(inboxSub, SEEK_MS);

    assert.deepEqual(
      requests.map((r) => ({ method: r.method, url: r.url })),
      [
        { method: 'POST', url: `${BASE}/topics/messages:publish` },
        { method: 'POST', url: `${BASE}/topics/directory:publish` },
        { method: 'PUT', url: `${BASE}/subscriptions/${inboxSub}` },
        { method: 'PUT', url: `${BASE}/subscriptions/${dirSub}` },
        { method: 'GET', url: `${BASE}/subscriptions/${inboxSub}` },
        { method: 'POST', url: `${BASE}/subscriptions/${inboxSub}:pull` },
        { method: 'POST', url: `${BASE}/subscriptions/${inboxSub}:acknowledge` },
        { method: 'POST', url: `${BASE}/subscriptions/${inboxSub}:seek` },
      ],
    );
    assert.equal(JSON.parse(requests[2].body).topic, `projects/${PROJECT}/topics/messages`);
    assert.equal(JSON.parse(requests[3].body).topic, `projects/${PROJECT}/topics/directory`);
  });
});
