// Independent tests that setup finds a missing topic before it writes anything.
//
// Requirements covered:
//   1. core/pubsub.js `createPubSub(...).getTopic(topic)`:
//      - GET /v1/projects/<encoded project>/topics/<encoded topic> with Bearer token;
//        returns parsed JSON object on 200; encodes % and + in topic names once.
//      - Returns null on HTTP 404 (NOT_FOUND) without retrying.
//      - Rejects with PubSubError (matching code and status, no token/body leak)
//        on 403/401/400 (no retry), 500/429 (retried up to attempts), timeout and
//        network errors (retried up to attempts), and malformed 200 JSON (BAD_RESPONSE).
//      - Validates topic with isPubSubName and rejects invalid names with TypeError
//        before fetching a token or calling fetch.
//   2. core/setup.js `setup(options)` Phase 1 topic checks:
//      - Missing messages, missing directory, or both missing (404) stop in Phase 1
//        before writing anything or prompting fallback, name every missing topic,
//        print exact gcloud create commands (31d retention for directory only), and
//        omit the owner's account name.
//      - Custom topic names (including % and +) and saved custom topics on repeat runs;
//        project resolved from gcloud config; owner client always used even with --robot.
//      - 403 PERMISSION_DENIED on one or both topics does not stop setup (fresh or
//        repeat) and records one single-line note naming unchecked topic(s) without
//        the owner's account name.
//      - Mixed 403 + 404 checks both, stops with nothing written, reports 404 in
//        problems and 403 in one note without owner account.
//      - Non-403/non-404 getTopic errors stop in Phase 1 with nothing written.
//      - Repeat setup on an already set up machine works when topics exist, goes on
//        with a note on 403, and stops without modifying files on 404.
//   3. core/cli.js `main(argv, deps)` for `setup`:
//      - Missing topic(s) exit 1, write nothing, print problem: lines on stderr with
//        create commands, and print no owner account anywhere.
//      - 403 on one or both topics (fresh and repeat) exits 0 and prints one note:
//        line on stdout without owner account.
//      - Mixed 403 + 404 exits 1, writes nothing, prints problem: and note: on stderr,
//        and prints no owner account anywhere.
//
// Tested strictly through the public interfaces: createPubSub(), setup(), and CLI main().

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import util from 'node:util';
import { createPubSub, PubSubError } from '../../core/pubsub.js';
import { setup } from '../../core/setup.js';
import { main } from '../../core/cli.js';
import {
  SKIP,
  OWNER,
  ROBOT,
  PROJECT,
  CODE52,
  world,
  identityFromFile,
  snapshot,
  assertNoSecrets,
  deepText,
  sink,
} from './helpers/setup-fakes.js';
import { assertNoCliOrder, assertNoCliOrders, PLAIN_SETUP_RETRY } from './helpers/cli-diagnostics.js';

const PUBSUB_PROJECT = 'my-gcp-project';
const PUBSUB_BASE = `https://pubsub.googleapis.com/v1/projects/${PUBSUB_PROJECT}`;
const TOKEN_PREFIX = 'ya29.FAKE-TOKEN-SECRET-';
const BODY_SECRET = 'BODY-SECRET-do-not-leak-98765';
const PUBSUB_SECRETS = ['FAKE-TOKEN-SECRET', BODY_SECRET];

const WRITES = ['createSubscription', 'seek', 'publish', 'pull', 'acknowledge'];

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function assertCleanPubSubError(err, code, expectedStatus) {
  assert.ok(err instanceof PubSubError, `expected PubSubError, got ${err?.constructor?.name}: ${err?.message}`);
  assert.equal(err.name, 'PubSubError');
  assert.equal(err.code, code);
  if (expectedStatus !== undefined) assert.equal(err.status, expectedStatus);
  const full = deepText(err);
  for (const secret of PUBSUB_SECRETS) {
    assert.ok(!full.includes(secret), `error leaked secret marker (${secret})`);
  }
  for (let c = err.cause, depth = 0; c !== undefined && depth < 10; c = c?.cause, depth += 1) {
    const causeText = util.inspect(c, { depth: 10, showHidden: true });
    for (const secret of PUBSUB_SECRETS) {
      assert.ok(!causeText.includes(secret), `error cause leaked secret marker (${secret})`);
    }
  }
}

function stubFetch(t, responder) {
  const requests = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const headers = new Headers(init.headers ?? {});
    const rec = {
      url: String(url),
      method: (init.method ?? 'GET').toUpperCase(),
      headers,
      body: init.body ?? null,
      signal: init.signal ?? null,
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

function rawResponse(body, status = 200, contentType = 'text/plain') {
  return new Response(body, {
    status,
    headers: { 'content-type': contentType },
  });
}

function googleErrorResponse(status, statusText) {
  return jsonResponse({
    error: {
      code: status,
      message: `${BODY_SECRET} echoed ${TOKEN_PREFIX}resp`,
      status: statusText,
    },
  }, status);
}

function makePubSubClient(opts = {}) {
  const tokenCalls = [];
  const sleeps = [];
  const tokens = {
    accessToken: async (args) => {
      tokenCalls.push({ ...args });
      return `${TOKEN_PREFIX}${tokenCalls.length}`;
    },
  };
  const sleep = async (ms) => {
    sleeps.push(ms);
  };
  const client = createPubSub({
    project: PUBSUB_PROJECT,
    account: OWNER,
    tokens,
    attempts: 1,
    sleep,
    random: () => 0.5,
    ...opts,
  });
  return { client, tokenCalls, sleeps };
}

const runSetup = (w, opts = {}) => setup({ harness: 'codex', ...w.deps(), ...opts });

async function cli(w, argv, extra = {}) {
  const stdout = sink();
  const stderr = sink();
  const code = await main(argv, { stdout, stderr, ...w.deps(extra) });
  return { code, out: stdout.text, err: stderr.text, outLines: stdout.lines, errLines: stderr.lines };
}

function assertNoWrites(w, mark = 0) {
  const writes = w.google.since(mark).filter((c) => WRITES.includes(c.op));
  assert.deepEqual(writes, [], `expected no Phase 2 Pub/Sub writes, got ${JSON.stringify(writes)}`);
}

function assertNothingWritten(w, mark = 0) {
  assert.equal(fs.existsSync(path.join(w.home, '.heyfleet')), false, 'expected no .heyfleet directory created');
  assertNoWrites(w, mark);
}

function assertNoOwnerIn(text, what) {
  assert.ok(!String(text).includes(OWNER), `${what} must not contain owner account (${OWNER}): ${text}`);
}

function assertSinglePermissionNote(notes, { include = [], exclude = [] }) {
  assert.ok(Array.isArray(notes), `expected notes array, got ${typeof notes}`);
  assert.equal(notes.length, 1, `expected exactly 1 note, got: ${JSON.stringify(notes)}`);
  const [note] = notes;
  assert.equal(typeof note, 'string');
  assert.ok(!note.includes('\n'), `note must be a single line: ${JSON.stringify(note)}`);
  assert.match(note, /pubsub\.topics\.get|permission denied/i, `note should explain permission denied / pubsub.topics.get: ${note}`);
  assert.doesNotMatch(note, /\bcontinuing\b/i, `403 note must not say "continuing" (or "; continuing"): ${note}`);
  for (const name of include) {
    assert.ok(note.includes(name), `note should name unchecked topic "${name}": ${note}`);
  }
  for (const name of exclude) {
    assert.ok(!note.includes(name), `note should not name checked topic "${name}": ${note}`);
  }
  assertNoOwnerIn(note, '403 note');
  assertNoSecrets(note, '403 note');
}

function assertMissingTopicAdvice(problems, { topic, project, isDirectory }) {
  const joined = problems.join('\n');
  assert.ok(joined.includes(topic), `problems should name missing topic "${topic}": ${joined}`);
  assert.ok(joined.includes(project), `problems should name project "${project}": ${joined}`);
  assert.match(joined, /\bcreat(?:e|ing)\b/i, `problems should state plain action to create the topic:\n${joined}`);
  assert.match(joined, PLAIN_SETUP_RETRY, `problems should state plain action to retry setup:\n${joined}`);
  assertNoCliOrder(joined, `missing topic ${topic}`);
  assert.doesNotMatch(joined, /--message-retention-duration/i, `missing topic must not print gcloud retention flag:\n${joined}`);

  const topicLines = problems.filter((p) => p.includes(topic));
  assert.ok(topicLines.length > 0, `expected a problem naming "${topic}":\n${joined}`);
  if (isDirectory) {
    assert.ok(
      topicLines.some((line) => /\b31[\s-]days?\b/i.test(line) && /\bretention|keep/i.test(line)) ||
        (/\b31[\s-]days?\b/i.test(joined) && /\bretention|keep/i.test(joined)),
      `missing directory topic must note 31-day retention in plain words:\n${joined}`,
    );
  } else {
    for (const line of topicLines) {
      if (!line.includes('directory')) {
        assert.doesNotMatch(line, /\b31[\s-]days?\b|\b31d\b|retention/i, `messages topic line must not mention 31-day retention:\n${line}`);
      }
    }
  }
}

// ============================================================ 1. core/pubsub.js getTopic()

describe('core/pubsub.js client.getTopic(topic)', () => {
  test('GETs /v1/projects/<project>/topics/<topic> with Bearer token and returns parsed JSON on 200', async (t) => {
    const expectedBody = {
      name: `projects/${PUBSUB_PROJECT}/topics/directory`,
      messageRetentionDuration: '2678400s',
    };
    const requests = stubFetch(t, () => jsonResponse(expectedBody, 200));
    const { client, tokenCalls } = makePubSubClient();

    const topic = await client.getTopic('directory');

    assert.deepEqual(topic, expectedBody);
    assert.equal(tokenCalls.length, 1);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].method, 'GET');
    assert.equal(requests[0].url, `${PUBSUB_BASE}/topics/directory`);
    assert.equal(requests[0].headers.get('authorization'), `Bearer ${TOKEN_PREFIX}1`);
    assert.equal(requests[0].body, null);

    // Also verifies custom endpoint option is respected.
    const { client: customClient } = makePubSubClient({ endpoint: 'https://pubsub.local:8443' });
    await customClient.getTopic('messages');
    assert.equal(requests[1].method, 'GET');
    assert.equal(requests[1].url, `https://pubsub.local:8443/v1/projects/${PUBSUB_PROJECT}/topics/messages`);
  });

  test('percent-encodes % and + in custom topic names exactly once', async (t) => {
    const requests = stubFetch(t, (req) => jsonResponse({ name: req.url }, 200));
    const { client } = makePubSubClient();

    await client.getTopic('team%41');
    await client.getTopic('team+ops');
    await client.getTopic('team%25+1');
    await client.getTopic('a%41%2F%25b');

    assert.deepEqual(
      requests.map((r) => ({ method: r.method, url: r.url })),
      [
        { method: 'GET', url: `${PUBSUB_BASE}/topics/team%2541` },
        { method: 'GET', url: `${PUBSUB_BASE}/topics/team%2Bops` },
        { method: 'GET', url: `${PUBSUB_BASE}/topics/team%2525%2B1` },
        { method: 'GET', url: `${PUBSUB_BASE}/topics/a%2541%252F%2525b` },
      ],
    );
  });

  test('returns null on HTTP 404 (NOT_FOUND) without retrying', async (t) => {
    const requests = stubFetch(t, () => googleErrorResponse(404, 'NOT_FOUND'));
    const { client, sleeps } = makePubSubClient({ attempts: 3 });

    const topic = await client.getTopic('missing-topic');

    assert.equal(topic, null);
    assert.equal(requests.length, 1);
    assert.equal(sleeps.length, 0);
  });

  test('rejects with PubSubError without retrying on 403, 401, and 400, leaking no token or body', async (t) => {
    for (const [status, statusText, expectedCode] of [
      [403, 'PERMISSION_DENIED', 'PERMISSION_DENIED'],
      [401, 'UNAUTHENTICATED', 'UNAUTHENTICATED'],
      [400, 'INVALID_ARGUMENT', 'BAD_REQUEST'],
    ]) {
      await t.test(`HTTP ${status} -> ${expectedCode}`, async (st) => {
        const requests = stubFetch(st, () => googleErrorResponse(status, statusText));
        const { client, sleeps } = makePubSubClient({ attempts: 3 });

        let caught;
        try {
          await client.getTopic('messages');
        } catch (e) {
          caught = e;
        }
        assert.ok(caught, 'expected rejection');
        assertCleanPubSubError(caught, expectedCode, status);
        assert.equal(requests.length, 1, `HTTP ${status} must not be retried`);
        assert.equal(sleeps.length, 0);
      });
    }
  });

  test('retries 500 and 429 up to attempts with backoff, succeeding on recovery or rejecting cleanly', async (t) => {
    await t.test('500 then 200 recovers on retry', async (st) => {
      const expected = { name: `projects/${PUBSUB_PROJECT}/topics/messages` };
      const requests = stubFetch(st, (_req, n) =>
        n === 1 ? googleErrorResponse(500, 'INTERNAL') : jsonResponse(expected, 200),
      );
      const { client, sleeps } = makePubSubClient({ attempts: 3 });

      const result = await client.getTopic('messages');
      assert.deepEqual(result, expected);
      assert.equal(requests.length, 2);
      assert.equal(sleeps.length, 1);
    });

    for (const [status, statusText, expectedCode] of [
      [500, 'INTERNAL', 'UNAVAILABLE'],
      [429, 'RESOURCE_EXHAUSTED', 'RATE_LIMITED'],
    ]) {
      await t.test(`HTTP ${status} exhausts attempts -> ${expectedCode}`, async (st) => {
        const requests = stubFetch(st, () => googleErrorResponse(status, statusText));
        const { client, sleeps } = makePubSubClient({ attempts: 3 });

        let caught;
        try {
          await client.getTopic('messages');
        } catch (e) {
          caught = e;
        }
        assert.ok(caught, 'expected rejection');
        assertCleanPubSubError(caught, expectedCode, status);
        assert.equal(requests.length, 3);
        assert.equal(sleeps.length, 2);
      });
    }
  });

  test('retries timeout and network errors up to attempts and rejects with PubSubError leaking no token', async (t) => {
    await t.test('timeout -> TIMEOUT', async (st) => {
      const requests = stubFetch(st, (req) => new Promise((_resolve, reject) => {
        assert.ok(req.signal, 'expected fetch to receive an AbortSignal for timeoutMs');
        const abort = () => reject(req.signal.reason ?? Object.assign(new Error('aborted'), { name: 'AbortError' }));
        if (req.signal.aborted) abort();
        else req.signal.addEventListener('abort', abort, { once: true });
      }));
      const { client, sleeps } = makePubSubClient({ attempts: 2, timeoutMs: 25 });

      let caught;
      try {
        await client.getTopic('messages');
      } catch (e) {
        caught = e;
      }
      assert.ok(caught, 'expected timeout rejection');
      assertCleanPubSubError(caught, 'TIMEOUT');
      assert.equal(requests.length, 2);
      assert.equal(sleeps.length, 1);
    });

    await t.test('network failure -> NETWORK', async (st) => {
      const requests = stubFetch(st, () => {
        throw new TypeError(`fetch failed for ${TOKEN_PREFIX}net ${BODY_SECRET}`);
      });
      const { client, sleeps } = makePubSubClient({ attempts: 2 });

      let caught;
      try {
        await client.getTopic('messages');
      } catch (e) {
        caught = e;
      }
      assert.ok(caught, 'expected network rejection');
      assertCleanPubSubError(caught, 'NETWORK');
      assert.equal(requests.length, 2);
      assert.equal(sleeps.length, 1);
    });
  });

  test('rejects malformed 200 responses (non-JSON, array, null, primitive) with BAD_RESPONSE and no leak', async (t) => {
    for (const [label, responder] of [
      ['non-JSON text', () => rawResponse(`not-json ${BODY_SECRET} ${TOKEN_PREFIX}raw`, 200)],
      ['JSON array', () => jsonResponse([BODY_SECRET, TOKEN_PREFIX], 200)],
      ['JSON null', () => rawResponse('null', 200, 'application/json')],
      ['JSON string primitive', () => jsonResponse(`${BODY_SECRET} ${TOKEN_PREFIX}`, 200)],
    ]) {
      await t.test(label, async (st) => {
        stubFetch(st, responder);
        const { client } = makePubSubClient({ attempts: 1 });

        let caught;
        try {
          await client.getTopic('messages');
        } catch (e) {
          caught = e;
        }
        assert.ok(caught, 'expected BAD_RESPONSE rejection');
        assertCleanPubSubError(caught, 'BAD_RESPONSE');
      });
    }
  });

  test('validates topic with isPubSubName and rejects invalid names with TypeError before token or fetch', async (t) => {
    const requests = stubFetch(t, () => jsonResponse({ name: 'ok' }, 200));
    const { client, tokenCalls } = makePubSubClient();

    const invalid = [
      ['empty', ''],
      ['too short (2 chars)', 'ab'],
      ['too long (256 chars)', 'a'.repeat(256)],
      ['starts with digit', '1topic'],
      ['starts with goog', 'goog-topic'],
      ['starts with GOOG', 'GOOG_topic'],
      ['contains space', 'bad topic'],
      ['contains slash', 'a/b'],
      ['null', null],
      ['undefined', undefined],
      ['number', 123],
      ['object', { name: 'messages' }],
    ];

    for (const [label, bad] of invalid) {
      await assert.rejects(
        () => client.getTopic(bad),
        (err) => err instanceof TypeError,
        `expected TypeError for invalid topic (${label})`,
      );
    }
    assert.equal(tokenCalls.length, 0, 'invalid topic must not fetch an access token');
    assert.equal(requests.length, 0, 'invalid topic must not call fetch');

    // Contrast: valid length boundaries (3 and 255) succeed and reach fetch.
    const minValid = await client.getTopic('abc');
    const maxValid = await client.getTopic('a'.repeat(255));
    assert.deepEqual(minValid, { name: 'ok' });
    assert.deepEqual(maxValid, { name: 'ok' });
    assert.equal(requests.length, 2);
  });
});

// ============================================================ 2. core/setup.js Phase 1 topic checks

describe('core/setup.js Phase 1 topic checks', { skip: SKIP }, () => {
  test('fresh run with only messages missing (404) stops in Phase 1 with nothing written and plain advice without 31-day retention or CLI commands', async (t) => {
    const w = world(t);
    w.google.missingTopic('messages');
    let asked = 0;

    const r = await runSetup(w, {
      ask: () => {
        asked += 1;
        return 'ops';
      },
    });

    assert.equal(r.ok, false);
    assert.ok(!r.incomplete, 'must stop in Phase 1, not Phase 2 incomplete');
    assert.deepEqual(r.changes, []);
    assert.deepEqual(r.notes, []);
    assert.equal(asked, 0, 'must not prompt for fallback when Phase 1 fails');
    assertNothingWritten(w);

    const topicGets = w.google.ops(w.google.calls, 'getTopic').map((c) => c.name);
    assert.ok(topicGets.includes('messages'), 'checks messages topic');
    assert.ok(topicGets.includes('directory'), 'checks directory topic too');

    assertMissingTopicAdvice(r.problems, { topic: 'messages', project: PROJECT, isDirectory: false });
    const joined = r.problems.join('\n');
    assert.doesNotMatch(joined, /\b31[\s-]days?\b|\b31d\b|retention/i, `messages-only failure must not mention 31-day retention:\n${joined}`);
    assert.ok(!joined.includes('directory'), `must not report existing directory topic as missing:\n${joined}`);
    assertNoOwnerIn(joined, 'missing-messages problems');
    assertNoSecrets(deepText(r), 'missing-messages result');
  });

  test('fresh run with only directory missing (404) stops in Phase 1 with nothing written and plain 31-day retention advice without CLI commands', async (t) => {
    const w = world(t);
    w.google.missingTopic('directory');
    let asked = 0;

    const r = await runSetup(w, {
      ask: () => {
        asked += 1;
        return 'ops';
      },
    });

    assert.equal(r.ok, false);
    assert.ok(!r.incomplete);
    assert.deepEqual(r.changes, []);
    assert.deepEqual(r.notes, []);
    assert.equal(asked, 0);
    assertNothingWritten(w);

    const topicGets = w.google.ops(w.google.calls, 'getTopic').map((c) => c.name);
    assert.ok(topicGets.includes('messages'));
    assert.ok(topicGets.includes('directory'));

    assertMissingTopicAdvice(r.problems, { topic: 'directory', project: PROJECT, isDirectory: true });
    const joined = r.problems.join('\n');
    assert.ok(!joined.includes('messages'), `must not report existing messages topic as missing:\n${joined}`);
    assertNoOwnerIn(joined, 'missing-directory problems');
    assertNoSecrets(deepText(r), 'missing-directory result');
  });

  test('fresh run with BOTH topics missing (404) checks both, writes nothing, and names both topics with 31-day retention for directory only and no CLI commands', async (t) => {
    const w = world(t);
    w.google.missingTopic('messages');
    w.google.missingTopic('directory');
    let asked = 0;

    const r = await runSetup(w, {
      ask: () => {
        asked += 1;
        return 'ops';
      },
    });

    assert.equal(r.ok, false);
    assert.ok(!r.incomplete);
    assert.deepEqual(r.changes, []);
    assert.deepEqual(r.notes, []);
    assert.equal(asked, 0);
    assertNothingWritten(w);

    const topicGets = w.google.ops(w.google.calls, 'getTopic').map((c) => c.name);
    assert.ok(topicGets.includes('messages'), 'must check messages');
    assert.ok(topicGets.includes('directory'), 'must check directory');

    assertMissingTopicAdvice(r.problems, { topic: 'messages', project: PROJECT, isDirectory: false });
    assertMissingTopicAdvice(r.problems, { topic: 'directory', project: PROJECT, isDirectory: true });
    assertNoOwnerIn(r.problems.join('\n'), 'both-missing problems');
    assertNoSecrets(deepText(r), 'both-missing result');
  });

  test('custom topic names (including % and +) on fresh run and saved custom names on repeat run', async (t) => {
    const customMsg = 'team%41-msg';
    const customDir = 'team+dir';

    await t.test('fresh run checks custom topics, stops with nothing written, and preserves custom topics and project in plain retry advice without CLI commands', async (st) => {
      const w = world(st);
      const customProject = 'custom-proj-9';
      w.google.missingTopic(customMsg, customProject);
      w.google.missingTopic(customDir, customProject);

      const r = await runSetup(w, {
        project: customProject,
        messagesTopic: customMsg,
        directoryTopic: customDir,
      });

      assert.equal(r.ok, false);
      assert.ok(!r.incomplete);
      assert.deepEqual(r.changes, []);
      assert.deepEqual(r.notes, []);
      assertNothingWritten(w);

      const topicGets = w.google.ops(w.google.calls, 'getTopic').map((c) => c.name);
      assert.deepEqual(topicGets.slice().sort(), [customMsg, customDir].sort(), 'must check only custom topic names');

      assertMissingTopicAdvice(r.problems, { topic: customMsg, project: customProject, isDirectory: false });
      assertMissingTopicAdvice(r.problems, { topic: customDir, project: customProject, isDirectory: true });

      const joined = r.problems.join('\n');
      assert.ok(joined.includes(customMsg), `retry advice must preserve custom messages topic:\n${joined}`);
      assert.ok(joined.includes(customDir), `retry advice must preserve custom directory topic:\n${joined}`);
      assert.ok(joined.includes(customProject), `retry advice must preserve selected project:\n${joined}`);
      assertNoOwnerIn(joined, 'custom-topic problems');
      assertNoSecrets(deepText(r), 'custom-topic result');
    });

    await t.test('repeat run reads saved custom topic names from config.json and stops untouched when one is missing', async (st) => {
      const w = world(st);
      const r1 = await runSetup(w, { messagesTopic: customMsg, directoryTopic: customDir });
      assert.equal(r1.ok, true, JSON.stringify(r1.problems));
      assert.deepEqual(r1.notes, []);

      const before = snapshot(w.home, { skipSqliteSidecars: true });
      const mark = w.google.mark();
      w.google.missingTopic(customDir);

      // Repeat run with no explicit topic flags must check saved custom topics.
      const r2 = await runSetup(w);
      assert.equal(r2.ok, false);
      assert.ok(!r2.incomplete);
      assert.deepEqual(r2.changes, []);
      assert.deepEqual(r2.notes, []);

      const topicGets = w.google.ops(w.google.since(mark), 'getTopic').map((c) => c.name);
      assert.deepEqual(topicGets.slice().sort(), [customMsg, customDir].sort(), 'must check saved custom topics, not defaults');
      assertNoWrites(w, mark);
      assert.deepEqual(snapshot(w.home, { skipSqliteSidecars: true }), before, 'existing files must remain untouched');
      assertMissingTopicAdvice(r2.problems, { topic: customDir, project: PROJECT, isDirectory: true });
      assertNoOwnerIn(r2.problems.join('\n'), 'repeat saved-custom problems');
    });
  });

  test('uses project resolved from gcloud config get-value project in plain missing-topic advice', async (t) => {
    const w = world(t);
    const resolvedProject = 'resolved-proj-42';
    w.setGcloud({ project: resolvedProject });
    w.google.missingTopic('messages', resolvedProject);
    w.google.missingTopic('directory', resolvedProject);

    const r = await runSetup(w); // no explicit project option

    assert.equal(r.ok, false);
    assert.ok(!r.incomplete);
    assert.deepEqual(r.changes, []);
    assert.deepEqual(r.notes, []);
    assertNothingWritten(w);

    assertMissingTopicAdvice(r.problems, { topic: 'messages', project: resolvedProject, isDirectory: false });
    assertMissingTopicAdvice(r.problems, { topic: 'directory', project: resolvedProject, isDirectory: true });
    const joined = r.problems.join('\n');
    assert.ok(!joined.includes(PROJECT), `must use resolved project, not default ${PROJECT}:\n${joined}`);
    assertNoOwnerIn(joined, 'resolved-project problems');
  });

  test('always uses owner client (impersonate === undefined) for topic checks even when --robot is set', async (t) => {
    for (const [label, missing] of [
      ['topics exist', false],
      ['topic missing', true],
    ]) {
      await t.test(label, async (st) => {
        const w = world(st);
        if (missing) w.google.missingTopic('messages');

        const r = await runSetup(w, { robot: ROBOT });
        assert.equal(r.ok, !missing);

        const topicGets = w.google.ops(w.google.calls, 'getTopic');
        assert.ok(topicGets.length >= 2, `expected getTopic calls for both topics, got ${topicGets.length}`);
        for (const call of topicGets) {
          assert.equal(call.client.project, PROJECT);
          assert.equal(call.client.account, OWNER);
          assert.equal(call.client.impersonate, undefined, 'Phase 1 getTopic must never impersonate robot');
        }
      });
    }
  });

  test('403 PERMISSION_DENIED on messages, directory, or both allows setup to succeed with one single-line note and no owner account', async (t) => {
    for (const [label, failOpts, include, exclude] of [
      ['messages 403 only', { prefix: 'messages', code: 'PERMISSION_DENIED' }, ['messages'], ['directory']],
      ['directory 403 only', { prefix: 'directory', code: 'PERMISSION_DENIED' }, ['directory'], ['messages']],
      ['both topics 403', { code: 'PERMISSION_DENIED' }, ['messages', 'directory'], []],
    ]) {
      await t.test(label, async (st) => {
        const w = world(st);
        w.google.fail('getTopic', failOpts);

        const r = await runSetup(w);
        assert.equal(r.ok, true, JSON.stringify(r.problems));
        assert.equal(fs.existsSync(path.join(w.dir('codex'), 'identity.json')), true, 'setup wrote identity');
        assert.equal(fs.existsSync(path.join(w.dir('codex'), 'config.json')), true, 'setup wrote config');
        assert.ok(w.google.published.length > 0, 'setup published card');
        assertSinglePermissionNote(r.notes, { include, exclude });
        assertNoSecrets(deepText(r), '403 setup result');
      });
    }
  });

  test('mixed 403 and 404 checks both, stops with nothing written, reports 404 in problems and 403 in one note', async (t) => {
    for (const [label, deniedTopic, missingTopic, missingIsDir] of [
      ['messages 403 + directory 404', 'messages', 'directory', true],
      ['messages 404 + directory 403', 'directory', 'messages', false],
    ]) {
      await t.test(label, async (st) => {
        const w = world(st);
        w.google.fail('getTopic', { prefix: deniedTopic, code: 'PERMISSION_DENIED' });
        w.google.missingTopic(missingTopic);
        let asked = 0;

        const r = await runSetup(w, {
          ask: () => {
            asked += 1;
            return 'ops';
          },
        });

        assert.equal(r.ok, false);
        assert.ok(!r.incomplete);
        assert.deepEqual(r.changes, []);
        assert.equal(asked, 0);
        assertNothingWritten(w);

        const topicGets = w.google.ops(w.google.calls, 'getTopic').map((c) => c.name);
        assert.ok(topicGets.includes('messages'), 'checked messages');
        assert.ok(topicGets.includes('directory'), 'checked directory');

        assertMissingTopicAdvice(r.problems, { topic: missingTopic, project: PROJECT, isDirectory: missingIsDir });
        assert.ok(
          !r.problems.join('\n').includes(deniedTopic),
          `403 topic "${deniedTopic}" must not be reported as missing in problems:\n${r.problems.join('\n')}`,
        );
        assertNoOwnerIn(r.problems.join('\n'), 'mixed 403+404 problems');

        assertSinglePermissionNote(r.notes, { include: [deniedTopic], exclude: [missingTopic] });
        assertNoCliOrders(r.notes, 'mixed 403+404 notes');
        assertNoSecrets(deepText(r), 'mixed 403+404 result');
      });
    }
  });

  test('non-403/non-404 getTopic errors stop in Phase 1 with nothing written and report Pub/Sub failure', async (t) => {
    for (const code of ['UNAVAILABLE', 'UNAUTHENTICATED', 'TIMEOUT', 'NETWORK']) {
      await t.test(`getTopic ${code}`, async (st) => {
        const w = world(st);
        w.google.fail('getTopic', { prefix: 'messages', code });
        let asked = 0;

        const r = await runSetup(w, {
          ask: () => {
            asked += 1;
            return 'ops';
          },
        });

        assert.equal(r.ok, false);
        assert.ok(!r.incomplete);
        assert.deepEqual(r.changes, []);
        assert.deepEqual(r.notes, []);
        assert.equal(asked, 0);
        assertNothingWritten(w);

        const joined = r.problems.join('\n');
        assert.ok(
          joined.includes(`Pub/Sub in project ${PROJECT} did not answer as it should (`),
          `expected Pub/Sub failure wording, got:\n${joined}`,
        );
        if (code === 'UNAUTHENTICATED') {
          assert.ok(joined.includes('run: gcloud auth login'), `UNAUTHENTICATED must keep run: gcloud auth login:\n${joined}`);
        } else {
          assert.match(joined, /internet connection/i, `${code} should check internet connection:\n${joined}`);
          assert.ok(!joined.includes('gcloud auth login'), `${code} must not claim login problem:\n${joined}`);
          assertNoCliOrder(joined, `${code} problems`);
        }
        assertNoOwnerIn(joined, `${code} problems`);
        assertNoSecrets(deepText(r), `${code} result`);
      });
    }
  });

  test('repeat setup on an already set up machine handles existing topics, 403, and 404 safely', async (t) => {
    await t.test('topics exist -> alreadySetUp true, changes [], notes []', async (st) => {
      const w = world(st);
      const r1 = await runSetup(w);
      assert.equal(r1.ok, true, JSON.stringify(r1.problems));
      assert.deepEqual(r1.notes, []);
      const me = identityFromFile(w.dir('codex'));
      assert.equal(typeof r1.code, 'string');
      assert.match(r1.code, CODE52);
      assert.equal(r1.code, me.code);

      const before = snapshot(w.home, { skipSqliteSidecars: true });
      const mark = w.google.mark();

      const r2 = await runSetup(w);
      assert.equal(r2.ok, true, JSON.stringify(r2.problems));
      assert.equal(r2.alreadySetUp, true);
      assert.deepEqual(r2.changes, []);
      assert.deepEqual(r2.notes, []);
      assert.equal(r2.code, r1.code);
      assertNoWrites(w, mark);
      assert.deepEqual(snapshot(w.home, { skipSqliteSidecars: true }), before);
    });

    await t.test('topics answer 403 -> alreadySetUp true, changes [], single note, files untouched', async (st) => {
      const w = world(st);
      const r1 = await runSetup(w);
      assert.equal(r1.ok, true, JSON.stringify(r1.problems));
      const me = identityFromFile(w.dir('codex'));
      assert.equal(typeof r1.code, 'string');
      assert.match(r1.code, CODE52);
      assert.equal(r1.code, me.code);

      const before = snapshot(w.home, { skipSqliteSidecars: true });
      const mark = w.google.mark();
      w.google.fail('getTopic', { code: 'PERMISSION_DENIED' });

      const r2 = await runSetup(w);
      assert.equal(r2.ok, true, JSON.stringify(r2.problems));
      assert.equal(r2.alreadySetUp, true);
      assert.deepEqual(r2.changes, []);
      assert.equal(r2.code, r1.code);
      assertSinglePermissionNote(r2.notes, { include: ['messages', 'directory'] });
      assertNoWrites(w, mark);
      assert.deepEqual(snapshot(w.home, { skipSqliteSidecars: true }), before);
    });

    await t.test('deleted topic (404) on repeat setup -> stops in Phase 1, existing files untouched', async (st) => {
      const w = world(st);
      const r1 = await runSetup(w);
      assert.equal(r1.ok, true, JSON.stringify(r1.problems));

      const before = snapshot(w.home, { skipSqliteSidecars: true });
      const mark = w.google.mark();
      w.google.missingTopic('directory');

      const r2 = await runSetup(w);
      assert.equal(r2.ok, false);
      assert.ok(!r2.incomplete);
      assert.deepEqual(r2.changes, []);
      assert.deepEqual(r2.notes, []);
      assertNoWrites(w, mark);
      assert.deepEqual(snapshot(w.home, { skipSqliteSidecars: true }), before);
      assertMissingTopicAdvice(r2.problems, { topic: 'directory', project: PROJECT, isDirectory: true });
      assertNoOwnerIn(r2.problems.join('\n'), 'repeat deleted-topic problems');
    });

    await t.test('switching to a missing custom topic on repeat setup -> stops in Phase 1, config untouched', async (st) => {
      const w = world(st);
      const r1 = await runSetup(w);
      assert.equal(r1.ok, true, JSON.stringify(r1.problems));

      const before = snapshot(w.home, { skipSqliteSidecars: true });
      const mark = w.google.mark();
      w.google.missingTopic('new-missing-msg');

      const r2 = await runSetup(w, { messagesTopic: 'new-missing-msg' });
      assert.equal(r2.ok, false);
      assert.ok(!r2.incomplete);
      assert.deepEqual(r2.changes, []);
      assert.deepEqual(r2.notes, []);
      assertNoWrites(w, mark);
      assert.deepEqual(snapshot(w.home, { skipSqliteSidecars: true }), before);
      assertMissingTopicAdvice(r2.problems, { topic: 'new-missing-msg', project: PROJECT, isDirectory: false });
      assertNoOwnerIn(r2.problems.join('\n'), 'repeat switch-topic problems');
    });
  });

  test('first topic non-403/404 error still checks second topic; getSubscription failure skips topic checks', async (t) => {
    await t.test('messages UNAVAILABLE + directory 404 checks both and reports both problems', async (st) => {
      const w = world(st);
      w.google.fail('getTopic', { prefix: 'messages', code: 'UNAVAILABLE' });
      w.google.missingTopic('directory');
      let asked = 0;

      const r = await runSetup(w, {
        ask: () => {
          asked += 1;
          return 'ops';
        },
      });

      assert.equal(r.ok, false);
      assert.ok(!r.incomplete);
      assert.deepEqual(r.changes, []);
      assert.deepEqual(r.notes, []);
      assert.equal(asked, 0);
      assertNothingWritten(w);

      const topicGets = w.google.ops(w.google.calls, 'getTopic').map((c) => c.name);
      assert.ok(topicGets.includes('messages'), 'checked messages topic');
      assert.ok(topicGets.includes('directory'), 'still checked directory topic after messages UNAVAILABLE');

      const joined = r.problems.join('\n');
      assert.ok(
        joined.includes(`Pub/Sub in project ${PROJECT} did not answer as it should (`),
        `expected Pub/Sub failure problem, got:\n${joined}`,
      );
      assertMissingTopicAdvice(r.problems, { topic: 'directory', project: PROJECT, isDirectory: true });
      assertNoOwnerIn(joined, 'UNAVAILABLE+404 problems');
      assertNoSecrets(deepText(r), 'UNAVAILABLE+404 result');
    });

    await t.test('messages UNAVAILABLE + directory 403 checks both, reports error in problems and 403 in one note', async (st) => {
      const w = world(st);
      w.google.fail('getTopic', { prefix: 'messages', code: 'UNAVAILABLE' });
      w.google.fail('getTopic', { prefix: 'directory', code: 'PERMISSION_DENIED' });
      let asked = 0;

      const r = await runSetup(w, {
        ask: () => {
          asked += 1;
          return 'ops';
        },
      });

      assert.equal(r.ok, false);
      assert.ok(!r.incomplete);
      assert.deepEqual(r.changes, []);
      assert.equal(asked, 0);
      assertNothingWritten(w);

      const topicGets = w.google.ops(w.google.calls, 'getTopic').map((c) => c.name);
      assert.ok(topicGets.includes('messages'), 'checked messages topic');
      assert.ok(topicGets.includes('directory'), 'still checked directory topic after messages UNAVAILABLE');

      const joined = r.problems.join('\n');
      assert.ok(
        joined.includes(`Pub/Sub in project ${PROJECT} did not answer as it should (`),
        `expected Pub/Sub failure problem, got:\n${joined}`,
      );
      assertSinglePermissionNote(r.notes, { include: ['directory'], exclude: ['messages'] });
      assertNoOwnerIn(joined, 'UNAVAILABLE+403 problems');
      assertNoSecrets(deepText(r), 'UNAVAILABLE+403 result');
    });

    await t.test('contrast: when getSubscription itself fails with UNAVAILABLE, getTopic is not called', async (st) => {
      const w = world(st);
      const r1 = await runSetup(w);
      assert.equal(r1.ok, true, JSON.stringify(r1.problems));

      const before = snapshot(w.home, { skipSqliteSidecars: true });
      const mark = w.google.mark();
      w.google.fail('getSubscription', { code: 'UNAVAILABLE' });

      const r2 = await runSetup(w);
      assert.equal(r2.ok, false);
      assert.ok(!r2.incomplete);
      assert.deepEqual(r2.changes, []);
      assert.deepEqual(r2.notes, []);
      assertNoWrites(w, mark);
      assert.deepEqual(snapshot(w.home, { skipSqliteSidecars: true }), before);

      const since = w.google.since(mark);
      const subGets = w.google.ops(since, 'getSubscription');
      const topicGets = w.google.ops(since, 'getTopic');
      assert.ok(subGets.length > 0, 'expected getSubscription to run and fail');
      assert.deepEqual(topicGets, [], 'must not call getTopic when getSubscription failed');

      const joined = r2.problems.join('\n');
      assert.ok(
        joined.includes(`Pub/Sub in project ${PROJECT} did not answer as it should (`),
        `expected Pub/Sub failure problem, got:\n${joined}`,
      );
      assertNoOwnerIn(joined, 'getSubscription UNAVAILABLE problems');
      assertNoSecrets(deepText(r2), 'getSubscription UNAVAILABLE result');
    });
  });
});

// ============================================================ 3. core/cli.js main() for setup

describe('core/cli.js main() output and exit codes for topic checks', { skip: SKIP }, () => {
  test('missing topic(s) exit 1, write nothing, print plain problem: lines on stderr without CLI commands and no owner account', async (t) => {
    for (const [label, missing, argv, checks] of [
      [
        'messages missing',
        ['messages'],
        ['setup', '--harness', 'codex'],
        [{ topic: 'messages', project: PROJECT, isDirectory: false }],
      ],
      [
        'directory missing',
        ['directory'],
        ['setup', '--harness', 'codex'],
        [{ topic: 'directory', project: PROJECT, isDirectory: true }],
      ],
      [
        'both custom topics missing',
        ['team%41-msg', 'team+dir'],
        ['setup', '--harness', 'codex', '--messages-topic', 'team%41-msg', '--directory-topic', 'team+dir'],
        [
          { topic: 'team%41-msg', project: PROJECT, isDirectory: false },
          { topic: 'team+dir', project: PROJECT, isDirectory: true },
        ],
      ],
    ]) {
      await t.test(label, async (st) => {
        const w = world(st);
        for (const name of missing) w.google.missingTopic(name);

        const res = await cli(w, argv);
        assert.equal(res.code, 1);
        assert.equal(res.out, '', `expected empty stdout on failure, got:\n${res.out}`);
        assertNothingWritten(w);

        const problemLines = res.errLines.filter((l) => l.startsWith('problem: '));
        assert.ok(problemLines.length > 0, `expected problem: lines on stderr, got:\n${res.err}`);
        for (const c of checks) {
          assertMissingTopicAdvice(problemLines, c);
        }
        assertNoOwnerIn(res.out, 'CLI stdout');
        assertNoOwnerIn(res.err, 'CLI stderr');
        assertNoSecrets(res.out + res.err, 'CLI missing-topic output');
      });
    }
  });

  test('403 on one or both topics (fresh and repeat) exits 0 and prints one note: line on stdout without owner account', async (t) => {
    await t.test('fresh setup with messages 403 only', async (st) => {
      const w = world(st);
      w.google.fail('getTopic', { prefix: 'messages', code: 'PERMISSION_DENIED' });

      const res = await cli(w, ['setup', '--harness', 'codex', '--fallback', 'main']);
      assert.equal(res.code, 0, res.err);
      assert.equal(res.err, '');

      const noteLines = res.outLines.filter((l) => l.startsWith('note: '));
      assert.equal(noteLines.length, 1, `expected one note: line on stdout, got:\n${res.out}`);
      assertSinglePermissionNote([noteLines[0].slice('note: '.length)], { include: ['messages'], exclude: ['directory'] });
      assertNoSecrets(res.out, 'CLI 403 stdout');
    });

    await t.test('fresh setup with both topics 403', async (st) => {
      const w = world(st);
      w.google.fail('getTopic', { code: 'PERMISSION_DENIED' });

      const res = await cli(w, ['setup', '--harness', 'codex', '--fallback', 'main']);
      assert.equal(res.code, 0, res.err);
      assert.equal(res.err, '');

      const noteLines = res.outLines.filter((l) => l.startsWith('note: '));
      assert.equal(noteLines.length, 1, `expected one note: line on stdout, got:\n${res.out}`);
      assertSinglePermissionNote([noteLines[0].slice('note: '.length)], { include: ['messages', 'directory'] });
      assertNoSecrets(res.out, 'CLI 403 stdout');
    });

    await t.test('repeat setup with both topics 403', async (st) => {
      const w = world(st);
      const r1 = await cli(w, ['setup', '--harness', 'codex', '--fallback', 'main']);
      assert.equal(r1.code, 0, r1.err);
      assert.equal(r1.outLines.filter((l) => l.startsWith('note: ')).length, 0);

      const before = snapshot(w.home, { skipSqliteSidecars: true });
      w.google.fail('getTopic', { code: 'PERMISSION_DENIED' });

      const r2 = await cli(w, ['setup', '--harness', 'codex']);
      assert.equal(r2.code, 0, r2.err);
      assert.equal(r2.err, '');
      assert.ok(r2.out.includes('already set up'), `expected "already set up" on repeat run:\n${r2.out}`);

      const noteLines = r2.outLines.filter((l) => l.startsWith('note: '));
      assert.equal(noteLines.length, 1, `expected one note: line on stdout, got:\n${r2.out}`);
      assertSinglePermissionNote([noteLines[0].slice('note: '.length)], { include: ['messages', 'directory'] });
      assert.deepEqual(snapshot(w.home, { skipSqliteSidecars: true }), before);
      assertNoSecrets(r2.out, 'CLI repeat 403 stdout');
    });
  });

  test('mixed 403 and 404 exits 1, writes nothing, prints problem: and note: on stderr, and prints no owner account anywhere', async (t) => {
    for (const [label, deniedTopic, missingTopic, missingIsDir] of [
      ['messages 403 + directory 404', 'messages', 'directory', true],
      ['messages 404 + directory 403', 'directory', 'messages', false],
    ]) {
      await t.test(label, async (st) => {
        const w = world(st);
        w.google.fail('getTopic', { prefix: deniedTopic, code: 'PERMISSION_DENIED' });
        w.google.missingTopic(missingTopic);

        const res = await cli(w, ['setup', '--harness', 'codex']);
        assert.equal(res.code, 1);
        assert.equal(res.out, '', `expected empty stdout on failure, got:\n${res.out}`);
        assertNothingWritten(w);

        const problemLines = res.errLines.filter((l) => l.startsWith('problem: '));
        const noteLines = res.errLines.filter((l) => l.startsWith('note: '));
        assert.ok(problemLines.length > 0, `expected problem: line on stderr, got:\n${res.err}`);
        assertMissingTopicAdvice(problemLines, { topic: missingTopic, project: PROJECT, isDirectory: missingIsDir });
        assert.equal(noteLines.length, 1, `expected one note: line on stderr, got:\n${res.err}`);
        assertSinglePermissionNote([noteLines[0].slice('note: '.length)], { include: [deniedTopic], exclude: [missingTopic] });

        assertNoOwnerIn(res.out, 'CLI mixed stdout');
        assertNoOwnerIn(res.err, 'CLI mixed stderr');
        assertNoSecrets(res.out + res.err, 'CLI mixed output');
      });
    }
  });
});
