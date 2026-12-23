// Tests that a damaged config.json is named and never quoted: the readers of
// core/tool-server.js, startProblem of core/problems.js, and the commands of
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
import { readSetup, readSetupConfig } from '../../core/tool-server.js';
import { ACCOUNT, BAD_TOPICS, MACHINE, NOT_READABLE, NO_JSON, NO_SETUP, assertQuotesNothing, configOf, piecesIn, setUpDir } from './helpers/damaged-config.js';
import { scratch } from './helpers/procs.js';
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

  test('any other error: its message, as before', async () => {
    const startProblem = await load();
    for (const error of [new Error('not set up: run heyfleet setup --harness orca'), Object.assign(new Error('the folder/identity.json is not valid JSON'), { code: 'HEYFLEET_IDENTITY' })]) {
      assert.equal(startProblem(error, 'orca'), error.message);
    }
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

test('set-up: the whole file is read as it is', (t) => {
  const { dir } = scratch(t, 'damaged-config-');
  setUpDir(dir, JSON.stringify(configOf(H)));
  assert.deepEqual(readSetupConfig(dir), { config: configOf(H), robot: null });
});
