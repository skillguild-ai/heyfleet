// Tests of what the tool server writes to standard error when its mailroom
// fails (core/tool-server.js, core/pubsub.js).
//
// Written by another author than the code, from the requirement (spec
// message-delivery "A mailroom that fails says so once") and the public
// interface:
//   - problemLines({ harness, write, now }) gives (error) => void;
//   - startToolServer without mailroom.onError writes these lines to `stderr`;
//   - CONFIG_UNREADABLE is the code of what topicsReader throws when
//     config.json cannot be used.
//
// The clock of the 10 minutes is moved by hand in the tests of problemLines.
// The tests of the tool server run in real time; the pauses after failed pulls
// stay the real ones (1, 2, 4 ... s), and every wait is only an upper limit.

process.env.TZ = 'UTC';

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
// As a namespace: a name that is missing then fails its own tests only.
import * as toolServer from '../../core/tool-server.js';
import * as pubsubMod from '../../core/pubsub.js';
import { loadOrCreateIdentity, readIdentity } from '../../core/identity.js';
import { idText } from '../../core/friends.js';
import { scratch, sleep, waitFor } from './helpers/procs.js';
import { certs } from './helpers/messages.js';
import { fakeGoogle } from './helpers/google.js';
import { mcpStreams, mcpClient } from './helpers/mcp-client.js';
import { APP_NAME, FORBIDDEN_CLI } from './helpers/not-set-up.js';

const T = { timeout: 120_000 };
const LONG = 30_000; // only an upper limit, for a busy machine
const HARNESSES = ['claude-code', 'codex', 'copilot'];
const PROJECT = 'heyfleet-test';
const ACCOUNT = 'someone.private@example.com';
const TOKEN = 'ya29.FAKE-access-token-0123456789';
const NOTICE = 'the notice text that only its reader may see';
const MARKER = 'RAW-CONFIG-MARKER-4242';
const MINUTE = 60_000;
// Fast loops; the lease never changes hands, however slow the machine is.
const STEADY = { takeoverMs: 600_000, renewMs: 50, acquireEveryMs: 30, pollMs: 20, retryMs: 100, minEmptyGapMs: 10 };
const NO_ROOT = process.platform === 'win32' || process.getuid?.() === 0 ? 'needs a user whom file modes bind' : false;

const { PubSubError } = pubsubMod;
const refusal = (subscription) => new PubSubError('PERMISSION_DENIED', `pull ${subscription}: HTTP 403 PERMISSION_DENIED`, 403);

function within(promise, ms, what) {
  let timer;
  return Promise.race([
    Promise.resolve(promise).finally(() => clearTimeout(timer)),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${what} did not finish within ${ms} ms`)), ms);
    }),
  ]);
}

// One whole line: from which program, names the app, asks the agent to check status, no CLI command, and nothing private.
function assertLine(text, harness, what) {
  assert.equal(typeof text, 'string', what);
  assert.ok(text.startsWith('heyfleet tool server: '), `${what}: says which program writes: ${text}`);
  const app = APP_NAME[harness] ?? harness;
  assert.ok(text.includes(app), `${what}: names ${app}: ${text}`);
  assert.match(text, /\bask\s+(?:your|their)\s+agent\b.*\bcheck\s+Heyfleet'?s?\s+status\b/i, `${what}: asks agent to check status: ${text}`);
  assert.doesNotMatch(text, FORBIDDEN_CLI, `${what}: must not name a CLI command: ${text}`);
  assert.equal(text.indexOf('\n'), text.length - 1, `${what}: is one whole line: ${JSON.stringify(text)}`);
  for (const secret of [ACCOUNT, TOKEN, 'ya29.', NOTICE, MARKER]) {
    assert.ok(!text.includes(secret), `${what}: must not carry "${secret}": ${text}`);
  }
}

// ================================================================ problemLines

// A reporter on a clock that only the test moves.
function reporter(harness = 'codex') {
  assert.equal(typeof toolServer.problemLines, 'function', 'core/tool-server.js exports problemLines');
  const lines = [];
  let time = 5000;
  const report = toolServer.problemLines({ harness, write: (text) => lines.push(text), now: () => time });
  return { report, lines, wait: (ms) => { time += ms; } };
}

// A real error of node:sqlite. Its message quotes what the statement held.
function sqliteError(sql) {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('CREATE TABLE one (id INTEGER PRIMARY KEY); INSERT INTO one VALUES (1);');
    db.exec(sql);
  } catch (error) {
    return error;
  } finally {
    db.close();
  }
  throw new Error('fixture: the statement must fail');
}

describe('problemLines: one line for each new problem', () => {
  for (const harness of HARNESSES) {
    test(`${harness}: a refusal of Google is one line with its message and doctor, however often it comes`, () => {
      const r = reporter(harness);
      for (let i = 0; i < 50; i += 1) {
        r.report(refusal('inbox-abc'));
        r.wait(MINUTE);
      }
      assert.equal(r.lines.length, 1, r.lines.join(''));
      assertLine(r.lines[0], harness, 'the refusal');
      assert.ok(r.lines[0].includes('pull inbox-abc: HTTP 403 PERMISSION_DENIED'), r.lines[0]);
    });
  }

  test('two problems that take turns: one line each', () => {
    const r = reporter();
    for (let i = 0; i < 20; i += 1) {
      r.report(refusal('inbox-abc'));
      r.report(refusal('dir-abc'));
      r.wait(1000);
    }
    assert.equal(r.lines.length, 2, r.lines.join(''));
    assert.ok(r.lines[0].includes('inbox-abc') && r.lines[1].includes('dir-abc'), r.lines.join(''));
  });

  test('another answer for the same subscription is a new problem', () => {
    const r = reporter();
    r.report(refusal('inbox-abc'));
    r.report(new PubSubError('NOT_FOUND', 'pull inbox-abc: HTTP 404 NOT_FOUND', 404));
    r.report(refusal('inbox-abc'));
    assert.equal(r.lines.length, 2, r.lines.join(''));
    assert.ok(r.lines[1].includes('HTTP 404 NOT_FOUND'), r.lines[1]);
  });

  test('a problem that did not come back for more than 10 minutes is written again, once', () => {
    const r = reporter();
    r.report(refusal('inbox-abc'));
    r.wait(10 * MINUTE + 1);
    r.report(refusal('inbox-abc'));
    assert.equal(r.lines.length, 2, 'the next one is new');
    assertLine(r.lines[1], 'codex', 'the second line');
    r.wait(1000);
    r.report(refusal('inbox-abc'));
    assert.equal(r.lines.length, 2, 'and is not repeated');
  });

  test('a problem that keeps coming back within 10 minutes stays one, however long it lasts in all', () => {
    const r = reporter();
    for (let i = 0; i < 30; i += 1) {
      r.report(refusal('inbox-abc'));
      r.wait(10 * MINUTE - 1000); // 30 of them: about 5 hours
    }
    assert.equal(r.lines.length, 1, r.lines.join(''));
  });

  test('each problem has its own 10 minutes: one that goes on neither ends nor keeps another', () => {
    const r = reporter();
    r.report(refusal('inbox-abc'));
    for (let i = 0; i < 11; i += 1) {
      r.report(refusal('dir-abc'));
      r.wait(MINUTE);
    }
    r.report(refusal('dir-abc'));
    assert.equal(r.lines.length, 2, 'set-up: one line for each');
    r.report(refusal('inbox-abc'));
    assert.equal(r.lines.length, 3, 'inbox-abc was over');
    assert.ok(r.lines[2].includes('inbox-abc'), r.lines[2]);
    r.report(refusal('dir-abc'));
    assert.equal(r.lines.length, 3, 'dir-abc was not');
  });

  test('two reporters do not share what they have written', () => {
    const one = reporter('codex');
    const two = reporter('copilot');
    one.report(refusal('inbox-abc'));
    two.report(refusal('inbox-abc'));
    assert.deepEqual([one.lines.length, two.lines.length], [1, 1]);
  });

  test('without now it reads its own clock', () => {
    assert.equal(typeof toolServer.problemLines, 'function', 'core/tool-server.js exports problemLines');
    const lines = [];
    const report = toolServer.problemLines({ harness: 'codex', write: (text) => lines.push(text) });
    report(refusal('inbox-abc'));
    report(refusal('inbox-abc'));
    assert.equal(lines.length, 1);
    assertLine(lines[0], 'codex', 'the line');
  });
});

describe('problemLines: an error that can quote a notice is named by its kind only', () => {
  test('an error with a name, and one with a code', () => {
    const r = reporter();
    r.report(new RangeError(`bad value: ${NOTICE} for ${ACCOUNT}`));
    r.report(Object.assign(new Error(`could not write ${NOTICE}`, { cause: new Error(TOKEN) }), { code: 'EIO' }));
    assert.equal(r.lines.length, 2, r.lines.join(''));
    assertLine(r.lines[0], 'codex', 'RangeError');
    assert.match(r.lines[0], /\bRangeError\b/);
    assertLine(r.lines[1], 'codex', 'EIO');
    assert.match(r.lines[1], /\bEIO\b/);
  });

  // The hidden text changes with each notice; the problem is the same.
  test('the same kind with another text each time is one line', () => {
    const r = reporter();
    for (let i = 0; i < 5; i += 1) r.report(new RangeError(`bad value ${i}: ${NOTICE}`));
    assert.equal(r.lines.length, 1, r.lines.join(''));
  });

  test('an error of SQLite is named by SQLite\'s own words for its kind, not by its message', () => {
    const missing = sqliteError(`SELECT * FROM "${NOTICE}"`);
    const twice = sqliteError('INSERT INTO one VALUES (1)');
    assert.ok(missing.message.includes(NOTICE), 'fixture: the message quotes the text');
    assert.notEqual(missing.errstr, twice.errstr, 'fixture: two kinds');
    const r = reporter();
    r.report(missing);
    r.report(twice);
    r.report(missing);
    assert.equal(r.lines.length, 2, r.lines.join(''));
    assertLine(r.lines[0], 'codex', 'the missing table');
    assert.ok(r.lines[0].includes(missing.errstr), `holds "${missing.errstr}": ${r.lines[0]}`);
    assertLine(r.lines[1], 'codex', 'the second row');
    assert.ok(r.lines[1].includes(twice.errstr), `holds "${twice.errstr}": ${r.lines[1]}`);
    assert.ok(!r.lines[1].includes('one.id'), `not its message: ${r.lines[1]}`);
  });

  test('something thrown that is no error: a line without its text, and no failure', () => {
    for (const thrown of [NOTICE, { message: NOTICE }, null, undefined]) {
      const r = reporter();
      assert.doesNotThrow(() => r.report(thrown));
      assert.equal(r.lines.length, 1, String(thrown));
      assertLine(r.lines[0], 'codex', String(typeof thrown));
    }
  });
});

// These lines are copied into reports, and the path holds the user's name.
function assertNoPath(text, home) {
  assert.ok(!text.includes(home), `no path of a folder: ${text}`);
  assert.doesNotMatch(text, /\.heyfleet|[\\/]identity\.json/, `the name of the file only: ${text}`);
}

describe('a damaged identity.json: the line names the file without its folder', () => {
  for (const [what, spoil] of [
    ['no valid JSON', () => `{ "xwingSeed": "${MARKER}`],
    ['no object', () => '[]'],
    ['a key is missing', (json) => JSON.stringify({ ...json, mldsaSeed: undefined })],
    ['a key is too short', (json) => JSON.stringify({ ...json, xwingSeed: 'ab' })],
    ['a damaged former key', (json) => JSON.stringify({ ...json, previous: { xwingSeed: 'ab', rotatedAt: 1 } })],
  ]) {
    test(`problemLines, ${what}`, (t) => {
      const h = makeHome(t, 'codex');
      const file = path.join(h.dir, 'identity.json');
      fs.writeFileSync(file, spoil(JSON.parse(fs.readFileSync(file, 'utf8'))));
      let error;
      try {
        readIdentity(h.dir);
      } catch (thrown) {
        error = thrown;
      }
      assert.ok(error, 'fixture: the identity cannot be read');
      const r = reporter();
      r.report(error);
      assert.equal(r.lines.length, 1);
      assertLine(r.lines[0], 'codex', what);
      assert.match(r.lines[0], /\bidentity\.json\b/);
      assertNoPath(r.lines[0], h.home);
    });
  }

  test('the tool server, whose identity.json is damaged while its mailroom runs', T, async (t) => {
    const h = makeHome(t, 'claude-code');
    const fake = fakeGoogle({ emptyWaitMs: 10 });
    fake.addSubscription(`inbox-${h.id}`);
    fake.addSubscription(`dir-${h.id}`);
    const one = await start(t, h, 'claude-code', { pubsub: fake.client('server') });
    await active(one);
    fs.writeFileSync(path.join(h.dir, 'identity.json'), '{');
    const about = () => one.written.filter((line) => line.includes('identity.json'));
    await waitFor(() => about().length > 0, { timeoutMs: LONG, what: 'the line about identity.json' });
    await sleep(400); // the mailroom looks again every 30 ms
    assert.equal(about().length, 1, `one line, got:\n${one.written.join('')}`);
    for (const line of one.written) {
      assertLine(line, 'claude-code', 'a line');
      assertNoPath(line, h.home);
    }
  });
});

// ================================================================ topicsReader

const CONFIG = { v: 1, harness: 'codex', person: 'owner', machine: 'mac-a', project: PROJECT, account: ACCOUNT, robot: null };

describe('topicsReader: a config.json that cannot be used has a code of its own', () => {
  function reader(t) {
    const s = scratch(t, 'wrong-topics-');
    const file = path.join(s.dir, 'config.json');
    const put = (value) => fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
    put(CONFIG);
    return { file, put, read: pubsubMod.topicsReader(s.dir, CONFIG) };
  }
  const thrownBy = (fn) => {
    try {
      fn();
    } catch (error) {
      return error;
    }
    return assert.fail('must throw');
  };
  function assertUnreadable(error, what) {
    assert.equal(pubsubMod.CONFIG_UNREADABLE, 'HEYFLEET_CONFIG_UNREADABLE', 'core/pubsub.js exports CONFIG_UNREADABLE');
    assert.equal(error.code, 'HEYFLEET_CONFIG_UNREADABLE', `${what}: ${error.message}`);
    assert.ok(error.message.includes('config.json'), error.message);
    for (const secret of [ACCOUNT, MARKER]) assert.ok(!error.message.includes(secret), error.message);
  }

  for (const [what, value] of [
    ['no valid JSON', `{ "account": "${ACCOUNT}", "x": ${MARKER}`],
    ['empty', ''],
    ['null', 'null'],
    ['an array', '[]'],
    ['a string', `"${MARKER}"`],
    ['a topic that is no name', { ...CONFIG, messagesTopic: 7 }],
    ['a topic name that Google refuses', { ...CONFIG, directoryTopic: `goog ${MARKER}` }],
    ['one topic for both', { ...CONFIG, messagesTopic: 'same-topic', directoryTopic: 'same-topic' }],
  ]) {
    test(`${what}: CONFIG_UNREADABLE, and the topics again after the repair`, (t) => {
      const r = reader(t);
      const topics = r.read();
      r.put(value);
      assertUnreadable(thrownBy(r.read), what);
      r.put(CONFIG);
      assert.deepEqual(r.read(), topics);
    });
  }

  test('no file: CONFIG_UNREADABLE', (t) => {
    const r = reader(t);
    fs.rmSync(r.file);
    assertUnreadable(thrownBy(r.read), 'no file');
  });

  test('no right to read it: CONFIG_UNREADABLE', { skip: NO_ROOT }, (t) => {
    const r = reader(t);
    fs.chmodSync(r.file, 0o000);
    assertUnreadable(thrownBy(r.read), 'mode 000');
  });

  test('changed settings keep their own code', (t) => {
    const r = reader(t);
    r.put({ ...CONFIG, machine: 'mac-b' });
    assert.equal(thrownBy(r.read).code, pubsubMod.CONFIG_CHANGED);
    assert.equal(pubsubMod.CONFIG_CHANGED, 'HEYFLEET_CONFIG_CHANGED');
  });
});

// ================================================================ the tool server

function makeHome(t, harness) {
  const s = scratch(t, 'wrong-server-');
  const home = path.join(s.dir, 'home');
  const dir = path.join(home, '.heyfleet', harness);
  const id = idText(loadOrCreateIdentity(dir).id);
  const file = path.join(dir, 'config.json');
  const repair = () => fs.writeFileSync(file, `${JSON.stringify({ ...CONFIG, harness })}\n`, { mode: 0o600 });
  repair();
  return { s, home, dir, id, file, repair };
}

const TOKENS = {
  async idToken() {
    throw new Error('no robot in these tests: idToken must not be called');
  },
  async accessToken() {
    return TOKEN;
  },
};

async function start(t, h, harness, { pubsub, mailroom = {} }) {
  const written = [];
  const { input, output } = mcpStreams();
  const client = mcpClient(input, output);
  const server = await toolServer.startToolServer({
    harness,
    home: h.home,
    input,
    output,
    stderr: { write: (text) => written.push(String(text)) },
    pubsub,
    tokens: TOKENS,
    certs,
    mailroom: { ...STEADY, ...mailroom },
  });
  t.after(async () => {
    client.end();
    await within(server.closed, LONG, 'the server to close');
  });
  await client.initialize();
  return { server, client, written };
}

const active = (one) => waitFor(() => one.server.mailroom.state === 'active', { timeoutMs: LONG, what: 'the server to run the mailroom' });

// A stand-in for Google's own server: it takes each publish and answers each
// pull with 403 and a body that quotes the account, the token and a notice.
async function refusingGoogle(t) {
  const pulls = new Map();
  const web = http.createServer((request, response) => {
    request.resume();
    request.on('end', () => {
      const pulled = /\/subscriptions\/([^/:]+):pull$/.exec(request.url);
      if (!pulled) {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ messageIds: ['1'] }));
        return;
      }
      pulls.set(pulled[1], (pulls.get(pulled[1]) ?? 0) + 1);
      response.writeHead(403, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: { message: `${ACCOUNT} with ${request.headers.authorization} may not: ${NOTICE}` } }));
    });
  });
  await new Promise((resolve) => web.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => {
    web.close(resolve);
    web.closeAllConnections();
  }));
  return { endpoint: `http://127.0.0.1:${web.address().port}`, tries: (name) => pulls.get(name) ?? 0 };
}

describe('the tool server: Google refuses the pulls', { concurrency: true }, () => {
  for (const harness of HARNESSES) {
    test(`${harness}: 403 on both subscriptions over several tries gives exactly two lines on standard error`, T, async (t) => {
      const google = await refusingGoogle(t);
      const h = makeHome(t, harness);
      const pubsub = pubsubMod.createPubSub({ project: PROJECT, account: ACCOUNT, tokens: TOKENS, endpoint: google.endpoint });
      const one = await start(t, h, harness, { pubsub });
      const names = [`inbox-${h.id}`, `dir-${h.id}`];
      await waitFor(() => names.every((name) => google.tries(name) >= 4), { timeoutMs: LONG, what: 'four refused pulls of each subscription' });
      assert.equal(one.server.mailroom.state, 'active', 'the mailroom goes on trying');
      assert.equal(one.written.length, 2, `two lines, got:\n${one.written.join('')}`);
      for (const line of one.written) {
        assertLine(line, harness, 'a refused pull');
        assert.match(line, /HTTP 403/, line);
      }
      for (const name of names) assert.equal(one.written.filter((line) => line.includes(name)).length, 1, `one line for ${name}: ${one.written.join('')}`);
      assert.deepEqual(one.client.checkOnlyJsonLines(), [], 'only MCP on standard output');
    });
  }
});

describe('the tool server: other errors of the mailroom', { concurrency: true }, () => {
  function google(h, hooks = {}) {
    const fake = fakeGoogle({ emptyWaitMs: 10 });
    fake.addSubscription(`inbox-${h.id}`);
    fake.addSubscription(`dir-${h.id}`);
    return fake.client('server', hooks);
  }

  test('an error that quotes a notice: its kind is written, its text is not', T, async (t) => {
    const h = makeHome(t, 'codex');
    let tries = 0;
    const pubsub = google(h, {
      pull(name) {
        if (!name.startsWith('inbox-')) return null;
        tries += 1;
        return new RangeError(`bad notice "${NOTICE}" of ${ACCOUNT}`);
      },
    });
    const one = await start(t, h, 'codex', { pubsub });
    await waitFor(() => tries >= 3, { timeoutMs: LONG, what: 'a third failed pull' });
    assert.equal(one.written.length, 1, `one line, got:\n${one.written.join('')}`);
    assertLine(one.written[0], 'codex', 'the error');
    assert.match(one.written[0], /\bRangeError\b/);
  });

  test('a mailroom that works writes nothing', T, async (t) => {
    const h = makeHome(t, 'copilot');
    const pubsub = google(h);
    const one = await start(t, h, 'copilot', { pubsub });
    await active(one);
    await waitFor(() => pubsub.pulls >= 10, { timeoutMs: LONG, what: 'ten pulls' });
    assert.deepEqual(one.written, []);
  });

  test('a caller with its own mailroom.onError gets every error, and standard error none', T, async (t) => {
    const h = makeHome(t, 'claude-code');
    const errors = [];
    const pubsub = google(h, { pull: (name) => (name.startsWith('inbox-') ? refusal(name) : null) });
    const one = await start(t, h, 'claude-code', { pubsub, mailroom: { onError: (error) => errors.push(error) } });
    await waitFor(() => errors.length >= 3, { timeoutMs: LONG, what: 'the third error' });
    fs.writeFileSync(h.file, '{');
    await waitFor(() => errors.some((error) => error.message.includes('config.json')), { timeoutMs: LONG, what: 'the error of config.json' });
    assert.ok(errors.slice(0, 3).every((error) => error.code === 'PERMISSION_DENIED'), 'each one, also the same one again');
    assert.deepEqual(one.written, []);
  });
});

describe('the tool server: a damaged config.json', { concurrency: true }, () => {
  const put = (text) => (h) => fs.writeFileSync(h.file, text);
  const CASES = [
    ['claude-code', 'no valid JSON', put(`{ "account": "${ACCOUNT}", ${MARKER}`)],
    ['codex', 'no valid JSON', put(`{ "account": "${ACCOUNT}", ${MARKER}`)],
    ['copilot', 'no valid JSON', put(`{ "account": "${ACCOUNT}", ${MARKER}`)],
    ['claude-code', 'no object', put(`["${MARKER}"]`)],
    ['codex', 'topics that cannot be used', (h) => put(JSON.stringify({ ...CONFIG, harness: 'codex', messagesTopic: 'same', directoryTopic: 'same' }))(h)],
    ['copilot', 'no file', (h) => fs.rmSync(h.file)],
    ['claude-code', 'no right to read it', (h) => fs.chmodSync(h.file, 0o000), NO_ROOT],
  ];
  for (const [harness, what, damage, skip = false] of CASES) {
    test(`${harness}, ${what}: one line for each of two times, and the mailroom runs again after the repair`, { ...T, skip }, async (t) => {
      const h = makeHome(t, harness);
      const fake = fakeGoogle({ emptyWaitMs: 10 });
      fake.addSubscription(`inbox-${h.id}`);
      fake.addSubscription(`dir-${h.id}`);
      const pubsub = fake.client('server');
      const one = await start(t, h, harness, { pubsub });
      await active(one);
      for (const count of [1, 2]) {
        damage(h);
        await waitFor(() => one.server.mailroom.state === 'standby', { timeoutMs: LONG, what: 'the mailroom to stop' });
        await waitFor(() => one.written.length >= count, { timeoutMs: 10_000, what: `line ${count}` });
        // The mailroom looks again every 30 ms.
        await sleep(400);
        assert.equal(one.written.length, count, `strictly ${count} so far, got:\n${one.written.join('')}`);
        assertLine(one.written[count - 1], harness, `time ${count}`);
        assert.ok(one.written[count - 1].includes('config.json'), one.written[count - 1]);

        if (fs.existsSync(h.file)) fs.chmodSync(h.file, 0o600);
        h.repair();
        await active(one);
        const before = pubsub.pulls;
        await waitFor(() => pubsub.pulls > before, { timeoutMs: LONG, what: 'the mailroom to pull again' });
        assert.equal(one.written.length, count, `the repair writes nothing:\n${one.written.join('')}`);
      }
    });
  }
});
