// Tests that a damaged config.json or identity.json is named, with no piece and
// no folder of it: the readers of core/tool-server.js and its running tool
// server, startProblem of core/problems.js, core/tools.js, and the commands of
// core/cli.js. The programs themselves are in
// test/plugins/damaged-config-at-start.test.js.
//
// Written by another author than the code, from the requirement (spec
// message-delivery "Damaged settings are named and never quoted", 2026-12-23)
// and the interface.

process.env.TZ = 'UTC';

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { inspect } from 'node:util';
import { main } from '../../core/cli.js';
import { CONFIG_UNREADABLE, requireTopics } from '../../core/pubsub.js';
import { identityReader, readIdentity } from '../../core/identity.js';
import { openStore } from '../../core/store.js';
import { readSetup, readSetupConfig, startToolServer } from '../../core/tool-server.js';
import { createTools } from '../../core/tools.js';
import {
  ACCOUNT, BAD_TOPICS, IDENTITY_DAMAGED, LACKS, MACHINE, NOT_READABLE, NO_JSON, NO_SETUP,
  assertQuotesNothing, configOf, damageIdentity, piecesIn, setUpDir, whole,
} from './helpers/damaged-config.js';
import { fakeGoogle } from './helpers/google.js';
import { mcpClient, mcpStreams } from './helpers/mcp-client.js';
import { certs } from './helpers/messages.js';
import { scratch, waitFor } from './helpers/procs.js';
import { OWNER, PROJECT, SKIP, sink, world } from './helpers/setup-fakes.js';

const H = 'codex';

function thrownBy(fn) {
  try {
    fn();
  } catch (error) {
    return error;
  }
  return assert.fail('it must throw');
}

test('the check can fail: JSON.parse itself quotes pieces of the account and of the machine', () => {
  for (const [name, piece] of [['the quote before the account is missing', ACCOUNT.slice(0, 5)], ['a stray word before the machine', MACHINE.slice(0, 5)]]) {
    const { message } = thrownBy(() => JSON.parse(NO_JSON[name](H)));
    assert.ok(piecesIn(message).includes(piece), message);
    assert.throws(() => assertQuotesNothing(message), assert.AssertionError);
  }
  // And the fixed words hold none.
  assertQuotesNothing(`heyfleet Copilot mailroom: ${NOT_READABLE}. Run heyfleet doctor --harness claude-code`);
});

describe('readSetupConfig and readSetup', () => {
  const readers = { readSetupConfig, readSetup };
  const assertUnreadable = (dir) => {
    for (const [name, read] of Object.entries(readers)) {
      const error = thrownBy(() => read(dir));
      assert.ok(error instanceof Error, name);
      assert.equal(error.code, CONFIG_UNREADABLE, name);
      assert.equal(error.message, NOT_READABLE, name);
      // With its stack, its cause and all else that a log could print of it.
      assertQuotesNothing(inspect(error, { depth: 10, showHidden: true }), { what: name });
    }
  };

  for (const [what, text] of Object.entries(NO_JSON)) {
    test(`${what}: the safe words and the code`, (t) => {
      const { dir } = scratch(t, 'damaged-config-');
      setUpDir(dir, text(H));
      assertUnreadable(dir);
    });
  }

  for (const [what, text] of Object.entries({ ...NO_SETUP, ...LACKS })) {
    test(`valid JSON that holds no setup, ${what}: the code, and words that name config.json and quote nothing`, (t) => {
      const { dir } = scratch(t, 'damaged-config-');
      setUpDir(dir, text(H));
      for (const [name, read] of Object.entries(readers)) {
        const error = thrownBy(() => read(dir));
        assert.equal(error.code, CONFIG_UNREADABLE, `${name}: ${error.message}`);
        assert.match(error.message, /^config\.json/, name);
        assert.ok(!error.message.includes(dir), `${name}: no folder`);
        assertQuotesNothing(inspect(error, { depth: 10, showHidden: true }), { what: name });
      }
    });
  }

  test('config.json is there and cannot be read: the same', (t) => {
    const { dir } = scratch(t, 'damaged-config-');
    setUpDir(dir, '');
    fs.rmSync(path.join(dir, 'config.json'));
    fs.mkdirSync(path.join(dir, 'config.json')); // for root too, unlike a file with no rights
    assertUnreadable(dir);
  });

  test('one of the two files is missing: null, as before', (t) => {
    const { dir } = scratch(t, 'damaged-config-');
    for (const read of Object.values(readers)) assert.equal(read(dir), null, 'both missing');
    setUpDir(dir, NO_JSON['the quote before the account is missing'](H));
    fs.rmSync(path.join(dir, 'identity.json'));
    for (const read of Object.values(readers)) assert.equal(read(dir), null, 'no identity.json');
    setUpDir(dir, '');
    fs.rmSync(path.join(dir, 'config.json'));
    for (const read of Object.values(readers)) assert.equal(read(dir), null, 'no config.json');
  });
});

for (const [what, text] of Object.entries({ ...NO_SETUP, ...BAD_TOPICS })) {
  test(`requireTopics, ${what}: a TypeError with the code, which names config.json and quotes nothing`, () => {
    const error = thrownBy(() => requireTopics(JSON.parse(text(H))));
    assert.ok(error instanceof TypeError);
    assert.equal(error.code, CONFIG_UNREADABLE);
    assert.match(error.message, /^config\.json/);
    assertQuotesNothing(inspect(error));
  });
}

describe('startProblem: what a program says that cannot start', () => {
  // Loaded in each test: a missing export fails its own tests only.
  const load = async () => {
    const { startProblem } = await import('../../core/problems.js');
    assert.equal(typeof startProblem, 'function', 'core/problems.js exports startProblem');
    return startProblem;
  };

  test('config.json: the safe words with one full stop, and doctor for that harness', async () => {
    const startProblem = await load();
    const unreadable = Object.assign(new Error(NOT_READABLE), { code: CONFIG_UNREADABLE });
    assert.equal(startProblem(unreadable, 'orca'), `${NOT_READABLE}. Run heyfleet doctor --harness orca`);
    const same = thrownBy(() => requireTopics(JSON.parse(BAD_TOPICS['the same topic twice'](H))));
    same.code = CONFIG_UNREADABLE;
    assert.equal(startProblem(same, H), 'config.json: messagesTopic and directoryTopic must be different topics. Run heyfleet doctor --harness codex');
  });

  test('identity.json: the safe words without its folder, and doctor for that harness', async (t) => {
    const startProblem = await load();
    const { dir } = scratch(t, 'damaged-config-');
    setUpDir(dir, whole(H));
    damageIdentity(dir);
    const error = thrownBy(() => readIdentity(dir));
    assert.ok(error.message.includes(dir), 'set-up: its message holds the folder');
    assert.equal(startProblem(error, 'orca'), `${IDENTITY_DAMAGED}. Run heyfleet doctor --harness orca`);
  });

  test('any other error: its message, as before', async () => {
    const startProblem = await load();
    const error = new Error('not set up: run heyfleet setup --harness orca');
    assert.equal(startProblem(error, 'orca'), error.message);
  });
});

test('createTools: whoami, and an add, with a damaged identity.json throw the safe words', async (t) => {
  const s = scratch(t, 'damaged-config-');
  setUpDir(s.dir, whole(H));
  const store = openStore(path.join(s.dir, 'store.db'));
  s.onCleanup(() => store.close());
  const tools = createTools({ store, identity: identityReader(s.dir), address: 'owner/mac-a/orca', account: ACCOUNT });
  damageIdentity(s.dir);
  const wanted = { name: 'Error', message: `${IDENTITY_DAMAGED}. Run heyfleet doctor --harness orca` };
  await assert.rejects(async () => tools.whoami({}, {}), wanted);
  await assert.rejects(async () => tools.friends({ action: 'add', code: 'A'.repeat(52) }), wanted);
});

describe('a tool server that already runs', () => {
  // On, over a whole set-up, with its mailroom active.
  async function running(t) {
    const s = scratch(t, 'damaged-config-');
    const home = path.join(s.dir, 'private-home');
    const dir = path.join(home, '.heyfleet', H);
    setUpDir(dir, whole(H));
    const { inboxSubscription, directorySubscription } = readSetup(dir);
    const google = fakeGoogle({ emptyWaitMs: 10 });
    google.addSubscription(inboxSubscription);
    google.addSubscription(directorySubscription);
    const { input, output } = mcpStreams();
    const client = mcpClient(input, output);
    const lines = [];
    const server = await startToolServer({
      harness: H, home, input, output, certs,
      stderr: { write: (line) => lines.push(line) },
      pubsub: google.client('server'),
      tokens: { accessToken: async () => 'token', idToken: async () => 'token' },
      mailroom: { acquireEveryMs: 20, pollMs: 20, retryMs: 20, minEmptyGapMs: 10 },
    });
    t.after(async () => {
      client.end();
      await server.closed;
    });
    await waitFor(() => server.mailroom.state === 'active', { timeoutMs: 20_000, what: 'the mailroom to run' });
    return { dir, client, lines };
  }

  test('identity.json is damaged: whoami answers with the safe words and doctor', { timeout: 60_000 }, async (t) => {
    const { dir, client } = await running(t);
    damageIdentity(dir);
    assert.deepEqual(await client.call('whoami'), {
      content: [{ type: 'text', text: `error: ${IDENTITY_DAMAGED}. Run heyfleet doctor --harness ${H}` }],
      isError: true,
    });
  });

  test('identity.json is gone: whoami answers the same, and as before once it is back', { timeout: 60_000 }, async (t) => {
    const { dir, client } = await running(t);
    const file = path.join(dir, 'identity.json');
    const before = await client.call('whoami');
    assert.ok(!before.isError, 'set-up: whoami answers');
    fs.renameSync(file, `${file}.away`);
    assert.deepEqual(await client.call('whoami'), {
      content: [{ type: 'text', text: `error: ${IDENTITY_DAMAGED}. Run heyfleet doctor --harness ${H}` }],
      isError: true,
    });
    fs.renameSync(`${file}.away`, file);
    assert.deepEqual(await client.call('whoami'), before);
  });

  // Holds before and after 2026-12-23: only a program that starts reads it as no setup.
  test('its person is gone: the line is still the one for changed settings', { timeout: 60_000 }, async (t) => {
    const { dir, lines } = await running(t);
    fs.writeFileSync(path.join(dir, 'config.json'), LACKS['no person'](H));
    await waitFor(() => lines.length > 0, { timeoutMs: 20_000, what: 'the line' });
    assert.equal(lines.length, 1);
    assert.match(lines[0], /config\.json changed address \(person\); /);
  });

  test('its topics cannot be used any more: the line has one full stop before its next sentence', { timeout: 60_000 }, async (t) => {
    const { dir, lines } = await running(t);
    fs.writeFileSync(path.join(dir, 'config.json'), BAD_TOPICS['a topic with a space'](H));
    await waitFor(() => lines.length > 0, { timeoutMs: 20_000, what: 'the line' });
    assert.deepEqual(lines, [
      'heyfleet tool server: config.json: messagesTopic must be a valid Pub/Sub topic name (3 to 255 characters starting with a letter, not goog*). ' +
        `The mailroom stands still: run heyfleet doctor --harness ${H}\n`,
    ]);
  });
});

// The commands quoted nothing before 2026-12-23 either; this keeps it so.
describe('the commands in the terminal', { skip: SKIP }, () => {
  const known = `${OWNER} ${PROJECT}`; // of the signed-in user, not of the file

  for (const [what, text] of Object.entries({ ...NO_JSON, ...NO_SETUP })) {
    test(`${what}: setup, doctor, rotate and connect show nothing of the file`, async (t) => {
      const w = world(t);
      const run = async (...argv) => {
        const stdout = sink();
        const stderr = sink();
        const code = await main(argv, { stdout, stderr, ...w.deps() });
        return { code, text: stdout.text + stderr.text };
      };
      for (const harness of [H, 'claude-code']) {
        const made = await run('setup', '--harness', harness);
        assert.equal(made.code, 0, `set-up: ${made.text}`);
      }
      const file = path.join(w.dir(H), 'config.json');
      fs.writeFileSync(file, text(H));
      for (const command of ['setup', 'doctor', 'rotate']) {
        const r = await run(command, '--harness', H);
        assertQuotesNothing(r.text, { known, what: command });
        assert.equal(r.code, 1, `${command}: ${r.text}`);
        assert.match(r.text, /config\.json .*: fix or delete it/, command);
      }
      const connected = await run('connect');
      assertQuotesNothing(connected.text, { known, what: 'connect' });
      assert.ok(connected.text.includes('heyfleet setup --harness codex'), connected.text);
      assert.equal(fs.readFileSync(file, 'utf8'), text(H), 'the file is left as it is');
    });
  }
});

// The user has to see which word to repair, so this one word is shown.
test('rotate with a person or machine name that is not valid: how to repair it, said once', { skip: SKIP }, async (t) => {
  const w = world(t);
  const deps = (stdout, stderr) => ({ stdout, stderr, ...w.deps() });
  assert.equal(await main(['setup', '--harness', H], deps(sink(), sink())), 0, 'set-up');
  fs.writeFileSync(path.join(w.dir(H), 'config.json'), JSON.stringify({ ...configOf(H), person: 'Not Valid', machine: 'no_good' }));
  const stderr = sink();
  assert.equal(await main(['rotate', '--harness', H], deps(sink(), stderr)), 1);
  const about = stderr.lines.filter((line) => line.includes('must be 1 to 32'));
  const step = 'must be 1 to 32 of a-z, 0-9 and -: fix config.json or run heyfleet setup --harness codex.';
  assert.deepEqual(about, [`problem: person "Not Valid" ${step}`, `problem: machine "no_good" ${step}`]);
  assertQuotesNothing(about.join('\n'), { what: 'the two lines' });
  assert.ok(!about.join('').includes(w.home), 'no folder');
});

test('set-up: the whole file is read as it is', (t) => {
  const { dir } = scratch(t, 'damaged-config-');
  setUpDir(dir, JSON.stringify(configOf(H)));
  assert.deepEqual(readSetupConfig(dir), { config: configOf(H), robot: null });
});
