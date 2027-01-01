// Tests of core/problems.js, the words and the 10 minutes that every report of
// a problem shares, and of problemLines({ what, from }) in core/tool-server.js.
//
// Written by another author than the code, from the requirement (spec
// message-delivery "A mailroom that fails says so once") and the interface:
//   - problemText(error): the words a line may carry about an error;
//   - newProblems({ now }) gives (text) => boolean: true for a new problem.
// What problemLines itself does with them is in say-what-is-wrong-mailroom.test.js.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { googleCerts } from '../../core/account-proof.js';
import { loadOrCreateIdentity, readIdentity } from '../../core/identity.js';
import { PubSubError, topicsReader } from '../../core/pubsub.js';
import { LOGIN_PROBLEM } from '../../core/login.js';
import * as toolServer from '../../core/tool-server.js';
import { APP_NAME, FORBIDDEN_CLI } from './helpers/not-set-up.js';
import { scratch } from './helpers/procs.js';

// Loaded in each test: a missing module fails its own tests only.
const loadProblems = () => import('../../core/problems.js');

const MINUTE = 60_000;
const NOTICE = 'the notice text that only its reader may see';

const thrownBy = async (fn) => {
  try {
    await fn();
  } catch (error) {
    return error;
  }
  return assert.fail('set-up: it must throw');
};

describe('problemText: the words that a line may carry', () => {
  test('an error of our Pub/Sub client: its message', async () => {
    const { problemText } = await loadProblems();
    assert.equal(problemText(new PubSubError('PERMISSION_DENIED', 'pull inbox-abc: HTTP 403 PERMISSION_DENIED', 403)), 'pull inbox-abc: HTTP 403 PERMISSION_DENIED');
  });

  test('a damaged identity.json: the file without its folder', async (t) => {
    const { problemText } = await loadProblems();
    const dir = path.join(scratch(t, 'problems-').dir, 'private-folder');
    loadOrCreateIdentity(dir);
    fs.writeFileSync(path.join(dir, 'identity.json'), '{');
    const error = await thrownBy(() => readIdentity(dir));
    assert.ok(error.message.includes(dir), 'set-up: its message holds the path');
    assert.equal(problemText(error), 'identity.json is damaged or cannot be read');
  });

  test('an error of SQLite: SQLite\'s words for its kind', async () => {
    const { problemText } = await loadProblems();
    const db = new DatabaseSync(':memory:');
    const error = await thrownBy(() => db.exec(`SELECT * FROM "${NOTICE}"`));
    db.close();
    assert.ok(error.message.includes(NOTICE), 'set-up: its message quotes the statement');
    assert.equal(problemText(error), `store.db: ${error.errstr}`);
  });

  test('an error of googleCerts: its message', async () => {
    const { problemText } = await loadProblems();
    const down = await thrownBy(googleCerts({ fetch: async () => { throw new TypeError(NOTICE); } }));
    assert.equal(problemText(down), "could not fetch Google's certs: no connection");
    const refused = await thrownBy(googleCerts({ fetch: async () => new Response(NOTICE, { status: 503 }) }));
    assert.equal(problemText(refused), "could not fetch Google's certs: HTTP 503");
  });

  // The messages end differently; the line goes on with a full stop of its own.
  test('config.json changed or cannot be used: its message, with no full stop at the end', async (t) => {
    const { problemText } = await loadProblems();
    const { dir } = scratch(t, 'problems-');
    const file = path.join(dir, 'config.json');
    const config = { v: 1, harness: 'orca', person: 'owner', machine: 'mac-a', project: 'p', account: 'someone.private@example.com', robot: null };
    const read = topicsReader(dir, config);
    const textOf = async (content) => {
      fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
      return problemText(await thrownBy(read));
    };
    assert.equal(await textOf({ ...config, machine: 'mac-b' }), 'config.json changed address (machine); quit Orca and open it again to restart it');
    assert.equal(await textOf(`{ ${NOTICE}`), 'config.json could not be read or is not valid JSON');
    assert.equal(await textOf({ ...config, messagesTopic: 'same', directoryTopic: 'same' }), 'config.json: messagesTopic and directoryTopic must be different topics');
  });

  test('any other error: its name and code, never its text', async () => {
    const { problemText } = await loadProblems();
    assert.equal(problemText(new Error(NOTICE)), 'Error');
    assert.equal(problemText(new RangeError(NOTICE, { cause: new Error(NOTICE) })), 'RangeError');
    assert.equal(problemText(Object.assign(new Error(NOTICE), { code: 'EIO' })), 'Error EIO');
  });

  test('no error at all: an unknown error', async () => {
    const { problemText } = await loadProblems();
    for (const thrown of [NOTICE, 7, { message: NOTICE }, null, undefined]) assert.equal(problemText(thrown), 'an unknown error');
  });
});

describe('newProblems: the same words are new again only after 10 minutes without them', () => {
  async function watch() {
    const { newProblems } = await loadProblems();
    let time = 5000;
    const isNew = newProblems({ now: () => time });
    return { isNew, wait: (ms) => { time += ms; } };
  }

  test('new once; other words are new too', async () => {
    const w = await watch();
    assert.equal(w.isNew('one'), true);
    assert.equal(w.isNew('one'), false);
    assert.equal(w.isNew('two'), true);
    assert.equal(w.isNew('two'), false);
    assert.equal(w.isNew('one'), false);
  });

  test('one that keeps coming within 10 minutes stays one, for hours; more than 10 quiet minutes end it', async () => {
    const w = await watch();
    assert.equal(w.isNew('one'), true);
    for (let i = 0; i < 40; i += 1) {
      w.wait(10 * MINUTE - 1000);
      assert.equal(w.isNew('one'), false, `after ${i + 1} waits`);
    }
    w.wait(10 * MINUTE + 1);
    assert.equal(w.isNew('one'), true);
    assert.equal(w.isNew('one'), false);
  });

  test('each has its own 10 minutes', async () => {
    const w = await watch();
    w.isNew('one');
    for (let i = 0; i < 11; i += 1) {
      w.isNew('two');
      w.wait(MINUTE);
    }
    assert.equal(w.isNew('one'), true, 'it was over');
    assert.equal(w.isNew('two'), false, 'it was not');
  });

  test('two watchers share nothing; the clock may be left out', async () => {
    const { newProblems } = await loadProblems();
    const one = newProblems({});
    const two = newProblems({});
    assert.deepEqual([one('x'), one('x'), two('x')], [true, false, true]);
  });
});

describe('problemLines({ what, from }): what failed, and which program writes', () => {
  const error = new PubSubError('PERMISSION_DENIED', 'pull inbox-abc: HTTP 403 PERMISSION_DENIED', 403);
  const linesOf = (options) => {
    const lines = [];
    const report = toolServer.problemLines({ harness: 'codex', write: (text) => lines.push(text), now: () => 5000, ...options });
    report(error);
    report(error);
    return lines;
  };
  const assertProblemLine = (lines, { from, what, harness }) => {
    assert.equal(lines.length, 1, JSON.stringify(lines));
    const [line] = lines;
    const app = APP_NAME[harness] ?? harness;
    assert.equal(line.indexOf('\n'), line.length - 1, `one line: ${JSON.stringify(line)}`);
    assert.ok(line.startsWith(`${from}: ${what}: pull inbox-abc: HTTP 403 PERMISSION_DENIED.`), line);
    assert.match(line, /\bask\s+(?:your|their)\s+agent\b.*\bcheck\s+Heyfleet'?s?\s+status\b/i, line);
    assert.ok(line.includes(app), `names ${app}: ${line}`);
    assert.doesNotMatch(line, FORBIDDEN_CLI, `no CLI command: ${line}`);
  };

  test('the words given stand in the line', () => {
    assertProblemLine(linesOf({ what: 'waking chats failed' }), { from: 'heyfleet tool server', what: 'waking chats failed', harness: 'codex' });
  });

  test('the program given begins the line', () => {
    assertProblemLine(linesOf({ harness: 'orca', from: 'heyfleet mailroom' }), { from: 'heyfleet mailroom', what: 'the mailroom has a problem', harness: 'orca' });
  });

  test('left out, it is the mailroom of a tool server, as before; unknown harness falls back to its own name', () => {
    assertProblemLine(linesOf({}), { from: 'heyfleet tool server', what: 'the mailroom has a problem', harness: 'codex' });
    assertProblemLine(linesOf({ harness: 'copilot' }), { from: 'heyfleet tool server', what: 'the mailroom has a problem', harness: 'copilot' });
    assertProblemLine(linesOf({ harness: 'custom-app' }), { from: 'heyfleet tool server', what: 'the mailroom has a problem', harness: 'custom-app' });
  });
});

test('LOGIN_PROBLEM stays unchanged and still names gcloud auth login', () => {
  assert.equal(
    LOGIN_PROBLEM,
    'notices do not travel: the Google login of gcloud ran out or cannot be read; the user should run gcloud auth login',
  );
  assert.ok(LOGIN_PROBLEM.includes('gcloud auth login'));
});
