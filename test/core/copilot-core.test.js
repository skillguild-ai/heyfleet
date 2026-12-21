// Tests for issue 85 (task 36.1): core support for the `copilot` harness.
// Covers:
//   1. core/setup.js HARNESSES includes 'copilot' (frozen 5-harness array)
//   2. core/setup.js setup({ harness: 'copilot' }) records absolute node-path
//      and gcloud-dir, enforces Node 26+, repeat run, and fallback rules
//   3. core/setup.js doctor({ harness: 'copilot' }) and unfiltered doctor()
//      check node-path and gcloud-dir
//   4. core/rotate.js rotate({ harness: 'copilot' }) rotates keys, keeps id,
//      publishes card, and queues/publishes rotate notices for current friends
//   5. core/cli.js main(argv, deps) for usage, setup (including Copilot
//      permissionRequest note, TTY/non-TTY fallback, no bot/Bot Father wording,
//      no cross-harness note leakage), doctor, and rotate
//   6. core/tools.js createTools(...).send(...) result texts for a copilot
//      receiver with wake on and wake off (and default omitted wake)
//
// Spec & design sources:
//   - openspec/changes/add-agent-messaging/design.md ("send result texts",
//     "Copilot plugin")
//   - openspec/changes/add-agent-messaging/specs/harness-plugins/spec.md
//     ("Copilot plugin in the desktop app only", "The fallback is chosen at
//     setup", "Setup and doctor", "Names, not bots")
//
// Expected values are derived from the requirement, spec, and public interface.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { HARNESSES, setup, doctor } from '../../core/setup.js';
import { rotate } from '../../core/rotate.js';
import { main as cliMain } from '../../core/cli.js';
import { createTools } from '../../core/tools.js';
import { readCard } from '../../core/directory.js';
import { openStore } from '../../core/store.js';
import { idText } from '../../core/friends.js';
import {
  SKIP,
  OWNER,
  PROJECT,
  ID26,
  CODE52,
  HARNESS_NAMES,
  BASE_CHECKS,
  world,
  identityFromFile,
  snapshot,
  modeOf,
  assertNoSecrets,
  deepText,
  captureOutput,
  sink,
} from './helpers/setup-fakes.js';
import { A, B, C, NOW, DAY, HEX32, ACCOUNT_A, setup as setupStore } from './helpers/messages.js';
import { peer, befriendOn, addOn, fakeHolder } from './helpers/peers.js';

const STEPS = ['identity', 'config', 'store', 'inbox', 'directory', 'card'];
const WRITES = ['createSubscription', 'seek', 'publish', 'pull', 'acknowledge'];
const ADVICE = 'agent-msg setup --harness copilot';
const PROMPT_FALLBACK = 'Which name receives notices that match no one? [main] ';

const COPILOT_WAKE =
  "Copilot tries to wake the receiving chat while the app is open and a chat is loaded; if it does not wake, the notice stays unread for that chat's next turn or inbox";
const COPILOT_QUIET = 'the Copilot chat reads it at its next session start or with its inbox tool';
const CODEX_WAKE =
  "Codex tries to wake the receiving chat while the app is open; if it does not wake, the notice stays unread for that chat's next turn or inbox";
const CODEX_QUIET = "Codex shows it at that chat's next turn";

const COPILOT_PEER = peer(0x25, 'owner/mac-c/copilot');

const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const check = (h, name) => h.checks.find((c) => c.name === name);
const lastLine = (text) => text.split('\n').filter((l) => l.trim() !== '').at(-1);
const someProblem = (r, ...parts) =>
  r.problems.some((p) => parts.every((part) => (part instanceof RegExp ? part.test(p) : p.includes(part))));

// A world with Node 26 and fake gcloud on PATH, ready for copilot setup/doctor/rotate.
function copilotWorld(t) {
  const w = world(t);
  const n26 = w.fakeNode('node26', 'v26.11.1');
  const env = { ...w.env, PATH: [n26, w.bin].join(path.delimiter) };
  const deps = (extra = {}) => w.deps({ env, ...extra });
  return { w, n26, env, deps };
}

async function setUpCopilot(t, opts = {}) {
  const cw = copilotWorld(t);
  const r = await setup({ harness: 'copilot', ...cw.deps(), ...opts });
  assert.equal(r.ok, true, `copilot setup failed: ${JSON.stringify(r.problems)}`);
  return { ...cw, r, dir: cw.w.dir('copilot') };
}

function assertRefusedBeforeWrites(w, r, { mark = 0, firstRun = true } = {}) {
  assert.equal(r.ok, false);
  assert.ok(Array.isArray(r.problems) && r.problems.length > 0, 'at least one problem');
  assert.deepEqual(r.changes, []);
  assert.ok(!r.incomplete, 'phase-1 refusal is not incomplete');
  if (firstRun) assert.equal(fs.existsSync(w.dir('copilot')), false, 'copilot folder not created');
  const writes = w.google.since(mark).filter((c) => WRITES.includes(c.op));
  assert.deepEqual(writes, [], 'no Google writes');
}

async function inFolder(folder, fn) {
  const old = process.cwd();
  process.chdir(folder);
  try {
    return await fn();
  } finally {
    process.chdir(old);
  }
}

async function runCli(depsFn, argv, extra = {}) {
  const stdout = sink();
  const stderr = sink();
  const code = await cliMain(argv, { stdout, stderr, ...depsFn(extra) });
  return { code, out: stdout.text, err: stderr.text, outLines: stdout.lines, errLines: stderr.lines };
}

function ttyStreams(answer) {
  const stdin = new PassThrough();
  stdin.isTTY = true;
  const stdout = new PassThrough();
  stdout.isTTY = true;
  const chunks = [];
  stdout.on('data', (c) => chunks.push(String(c)));
  if (answer !== undefined) stdin.end(answer);
  return {
    stdin,
    stdout,
    get text() {
      return chunks.join('');
    },
    get lines() {
      return chunks.join('').split('\n');
    },
  };
}

// ============================================================ 1. HARNESSES

describe('36.1 HARNESSES in core/setup.js', () => {
  test('HARNESSES is the frozen five-harness array including copilot', () => {
    assert.deepEqual([...HARNESSES], ['claude-code', 'codex', 'orca', 'antigravity', 'copilot']);
    assert.deepEqual([...HARNESSES], HARNESS_NAMES);
    assert.ok(Object.isFrozen(HARNESSES));
  });
});

// ============================================================ 2. setup() for copilot

describe('36.1 setup({ harness: "copilot" })', { skip: SKIP }, () => {
  test('fresh setup records node-path and gcloud-dir (skipping Node 24 on PATH), creates subscriptions, publishes card, and leaks no secrets', async (t) => {
    const w = world(t);
    const n24 = w.fakeNode('node24', 'v24.22.0');
    const n26 = w.fakeNode('node26', 'v26.11.1');
    const env = { ...w.env, PATH: [n24, n26, w.bin].join(path.delimiter) };

    const cap = await captureOutput(() => setup({ harness: 'copilot', ...w.deps({ env }) }));
    assert.equal(cap.error, undefined, String(cap.error));
    const r = cap.result;

    assert.equal(r.ok, true, JSON.stringify(r.problems));
    assert.deepEqual(r.problems, []);
    assert.equal(r.harness, 'copilot');
    assert.match(r.id, ID26);
    assert.match(r.code, CODE52);
    assert.equal(r.address, 'owner/mac-mini/copilot');
    assert.equal(r.project, PROJECT);
    assert.equal(r.account, OWNER);
    assert.equal(r.robot, null);
    assert.equal(r.fallback, 'main');
    assert.equal(r.fallbackDefaulted, true);
    assert.equal(r.card, 'published');
    assert.equal(r.alreadySetUp, false);
    assert.deepEqual(r.changes, [...STEPS, 'node-path', 'gcloud-dir']);

    const dir = w.dir('copilot');
    const me = identityFromFile(dir);
    assert.equal(r.id, me.id);
    assert.equal(r.code, me.code);
    assert.equal(modeOf(path.join(dir, 'identity.json')), 0o600);
    assert.equal(modeOf(path.join(dir, 'config.json')), 0o600);
    assert.deepEqual(readJson(path.join(dir, 'config.json')), {
      v: 1,
      harness: 'copilot',
      person: 'owner',
      machine: 'mac-mini',
      project: PROJECT,
      account: OWNER,
      robot: null,
      fallback: 'main',
    });
    assert.equal(fs.readFileSync(path.join(dir, 'node-path'), 'utf8'), `${path.join(n26, 'node')}\n`);
    assert.equal(fs.readFileSync(path.join(dir, 'gcloud-dir'), 'utf8'), `${w.bin}\n`);

    assert.ok(w.google.get(`inbox-${me.id}`), 'inbox subscription created');
    assert.ok(w.google.get(`dir-${me.id}`), 'directory subscription created');
    assert.equal(w.google.published.length, 1);
    const card = readCard(w.google.published[0].messages[0]);
    assert.equal(card.id, me.id);
    assert.equal(card.code, me.code);
    assert.equal(card.address, 'owner/mac-mini/copilot');

    assertNoSecrets(deepText(r) + '\n' + cap.written, 'copilot setup result & output', me.seedForms);
  });

  test('relative PATH entries and relative gcloud option are saved as absolute paths in node-path and gcloud-dir', async (t) => {
    // Relative PATH entries
    {
      const w = world(t);
      w.fakeNode('node26', 'v26.1.0');
      const env = { ...w.env, PATH: ['node26', 'bin'].join(path.delimiter) };
      const { r, cwd } = await inFolder(w.s.dir, async () => ({
        r: await setup({ harness: 'copilot', ...w.deps({ env }) }),
        cwd: process.cwd(),
      }));
      assert.equal(r.ok, true, JSON.stringify(r.problems));
      const dir = w.dir('copilot');
      assert.equal(fs.readFileSync(path.join(dir, 'node-path'), 'utf8'), `${path.resolve(cwd, 'node26', 'node')}\n`);
      assert.equal(fs.readFileSync(path.join(dir, 'gcloud-dir'), 'utf8'), `${path.resolve(cwd, 'bin')}\n`);
    }

    // Relative gcloud path option (with PATH containing only Node 26)
    {
      const w = world(t);
      const n26 = w.fakeNode('node26', 'v26.1.0');
      const env = { ...w.env, PATH: n26 };
      const { r, cwd } = await inFolder(w.s.dir, async () => ({
        r: await setup({ harness: 'copilot', ...w.deps({ env, gcloud: path.join('bin', 'gcloud') }) }),
        cwd: process.cwd(),
      }));
      assert.equal(r.ok, true, JSON.stringify(r.problems));
      assert.equal(
        fs.readFileSync(path.join(w.dir('copilot'), 'gcloud-dir'), 'utf8'),
        `${path.resolve(cwd, 'bin')}\n`,
      );
    }
  });

  test('no Node 26+ on PATH fails in phase 1 naming Node 26, writes nothing, and does not call ask', async (t) => {
    const w = world(t);
    const n24 = w.fakeNode('node24', 'v24.22.0');
    const env = { ...w.env, PATH: [n24, w.bin].join(path.delimiter) };
    let asked = 0;
    const r = await setup({
      harness: 'copilot',
      ...w.deps({ env }),
      ask: () => {
        asked += 1;
        return 'triage';
      },
    });
    assertRefusedBeforeWrites(w, r);
    assert.ok(someProblem(r, 'Node 26'), JSON.stringify(r.problems));
    assert.equal(asked, 0, 'phase-1 Node 26 failure stops before calling ask');
  });

  test('repeat run writes neither node-path nor gcloud-dir again and returns alreadySetUp true with empty changes', async (t) => {
    const { w, deps, r: first, dir } = await setUpCopilot(t);
    const beforeFiles = ['identity.json', 'config.json', 'node-path', 'gcloud-dir'].map((name) => {
      const file = path.join(dir, name);
      return [name, fs.readFileSync(file), modeOf(file)];
    });
    const mark = w.google.mark();

    const second = await setup({ harness: 'copilot', ...deps() });
    assert.equal(second.ok, true, JSON.stringify(second.problems));
    assert.equal(second.alreadySetUp, true);
    assert.deepEqual(second.changes, []);
    assert.equal(second.id, first.id);
    assert.equal(second.code, first.code);
    assert.equal(second.card, 'fresh');
    assert.deepEqual(
      w.google.since(mark).filter((c) => WRITES.includes(c.op)),
      [],
      'no Google writes on repeat run',
    );
    for (const [name, bytes, mode] of beforeFiles) {
      assert.ok(fs.readFileSync(path.join(dir, name)).equals(bytes), `${name} bytes unchanged`);
      assert.equal(modeOf(path.join(dir, name)), mode, `${name} mode unchanged`);
    }
  });

  test('fallback options (fallback and botFather) record fallback without asking; no-terminal defaults to main with fallbackDefaulted true', async (t) => {
    for (const [label, opt, expected] of [
      ['fallback option', { fallback: 'triage' }, 'triage'],
      ['botFather alias', { botFather: 'ops' }, 'ops'],
    ]) {
      await t.test(label, async (st) => {
        const { w, deps } = copilotWorld(st);
        let asked = 0;
        const r = await setup({
          harness: 'copilot',
          ...deps(),
          ...opt,
          ask: () => {
            asked += 1;
            return 'nope';
          },
        });
        assert.equal(r.ok, true, JSON.stringify(r.problems));
        assert.equal(asked, 0);
        assert.equal(r.fallback, expected);
        assert.equal(r.fallbackDefaulted, false);
        const cfg = readJson(path.join(w.dir('copilot'), 'config.json'));
        assert.equal(cfg.fallback, expected);
        assert.equal('botFather' in cfg, false);
      });
    }

    // No terminal and no option -> 'main' with fallbackDefaulted: true
    {
      const { w, deps } = copilotWorld(t);
      const r = await setup({ harness: 'copilot', ...deps() });
      assert.equal(r.ok, true, JSON.stringify(r.problems));
      assert.equal(r.fallback, 'main');
      assert.equal(r.fallbackDefaulted, true);
      assert.equal(readJson(path.join(w.dir('copilot'), 'config.json')).fallback, 'main');
    }
  });

  test('terminal ask prompts once offering main, records answer or main on empty, and refuses bad fallback before writes', async (t) => {
    // Empty answer -> 'main', fallbackDefaulted false
    {
      const { w, deps } = copilotWorld(t);
      const questions = [];
      const r = await setup({
        harness: 'copilot',
        ...deps(),
        ask: (q) => {
          questions.push(q);
          return '';
        },
      });
      assert.equal(r.ok, true, JSON.stringify(r.problems));
      assert.deepEqual(questions, [PROMPT_FALLBACK]);
      assert.equal(r.fallback, 'main');
      assert.equal(r.fallbackDefaulted, false);
      assert.equal(readJson(path.join(w.dir('copilot'), 'config.json')).fallback, 'main');
    }

    // Named answer (trimmed) -> recorded as fallback
    {
      const { w, deps } = copilotWorld(t);
      const questions = [];
      const r = await setup({
        harness: 'copilot',
        ...deps(),
        ask: async (q) => {
          questions.push(q);
          return '  triage  ';
        },
      });
      assert.equal(r.ok, true, JSON.stringify(r.problems));
      assert.deepEqual(questions, [PROMPT_FALLBACK]);
      assert.equal(r.fallback, 'triage');
      assert.equal(r.fallbackDefaulted, false);
      assert.equal(readJson(path.join(w.dir('copilot'), 'config.json')).fallback, 'triage');
    }

    // Bad fallback option refused before writes (and ask not called)
    {
      const { w, deps } = copilotWorld(t);
      let asked = 0;
      const r = await setup({
        harness: 'copilot',
        ...deps(),
        fallback: 'Bad Name',
        ask: () => {
          asked += 1;
          return 'main';
        },
      });
      assertRefusedBeforeWrites(w, r);
      assert.equal(asked, 0);
    }

    // Bad answer from ask refused before writes
    {
      const { w, deps } = copilotWorld(t);
      const r = await setup({ harness: 'copilot', ...deps(), ask: () => 'UPPER' });
      assertRefusedBeforeWrites(w, r);
    }
  });

  test('legacy botFather key in config.json is read as fallback on repeat setup without asking', async (t) => {
    const { deps, dir } = await setUpCopilot(t, { fallback: 'triage' });
    const cfgFile = path.join(dir, 'config.json');
    const cfg = readJson(cfgFile);
    delete cfg.fallback;
    cfg.botFather = 'bot-father';
    fs.writeFileSync(cfgFile, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });

    let asked = 0;
    const second = await setup({
      harness: 'copilot',
      ...deps(),
      ask: () => {
        asked += 1;
        return 'nope';
      },
    });
    assert.equal(second.ok, true, JSON.stringify(second.problems));
    assert.equal(asked, 0);
    assert.equal(second.fallback, 'bot-father');
    assert.equal(second.fallbackDefaulted, false);
  });
});

// ============================================================ 3. doctor() for copilot

describe('36.1 doctor({ harness: "copilot" }) and unfiltered doctor()', { skip: SKIP }, () => {
  async function copilotDoctor(t, change = () => {}) {
    const { w, deps, dir } = await setUpCopilot(t, { fallback: 'triage' });
    change(w, dir);
    const d = await doctor({ harness: 'copilot', ...deps() });
    return { w, deps, dir, d, h: d.harnesses[0] };
  }

  function assertCheckFails(d, h, name) {
    assert.equal(d.ok, false);
    assert.equal(h.ok, false);
    const c = check(h, name);
    assert.ok(c, `expected ${name} check in ${JSON.stringify(h.checks.map((x) => x.name))}`);
    assert.equal(c.ok, false, `${name} should fail: ${c.text}`);
    assert.ok(String(c.text).includes(ADVICE), `${name} should give setup advice (${ADVICE}): ${c.text}`);
  }

  test('healthy copilot setup passes doctor({ harness: "copilot" }) and unfiltered doctor() with node-path and gcloud-dir checks', async (t) => {
    const { w, deps, r } = await setUpCopilot(t, { fallback: 'triage' });
    // Also set up codex to verify unfiltered doctor() checks copilot alongside another harness.
    const codexRes = await setup({ harness: 'codex', ...deps() });
    assert.equal(codexRes.ok, true, JSON.stringify(codexRes.problems));

    // Filtered doctor({ harness: 'copilot' })
    const filtered = await doctor({ harness: 'copilot', ...deps() });
    assert.equal(filtered.ok, true, JSON.stringify(filtered.problems));
    assert.deepEqual(filtered.problems, []);
    assert.equal(filtered.harnesses.length, 1);
    const [h] = filtered.harnesses;
    assert.equal(h.harness, 'copilot');
    assert.equal(h.ok, true);
    assert.equal(h.id, r.id);
    assert.equal(h.code, r.code);
    assert.equal(h.address, 'owner/mac-mini/copilot');
    assert.equal(h.fallback, 'triage');
    assert.deepEqual(h.checks.map((c) => c.name).sort(), [...BASE_CHECKS, 'node-path', 'gcloud-dir'].sort());
    for (const c of h.checks) assert.equal(c.ok, true, `${c.name}: ${c.text}`);
    assert.ok(check(h, 'node-path').text.includes(path.join(w.s.dir, 'node26', 'node')));
    assert.ok(check(h, 'gcloud-dir').text.includes(w.bin));

    // Unfiltered doctor()
    const all = await doctor(deps());
    assert.equal(all.ok, true, JSON.stringify(all.problems));
    const copilotEntry = all.harnesses.find((x) => x.harness === 'copilot');
    assert.ok(copilotEntry, `unfiltered doctor includes copilot: ${JSON.stringify(all.harnesses.map((x) => x.harness))}`);
    assert.equal(copilotEntry.ok, true);
    assert.equal(check(copilotEntry, 'node-path')?.ok, true);
    assert.equal(check(copilotEntry, 'gcloud-dir')?.ok, true);
  });

  test('node-path failures (missing, relative, Node 24) fail doctor with setup advice', async (t) => {
    await t.test('node-path missing', async (st) => {
      const { d, h } = await copilotDoctor(st, (w, dir) => fs.rmSync(path.join(dir, 'node-path')));
      assertCheckFails(d, h, 'node-path');
    });

    await t.test('node-path not absolute', async (st) => {
      const { d, h } = await copilotDoctor(st, (w, dir) => fs.writeFileSync(path.join(dir, 'node-path'), 'node26/node\n'));
      assertCheckFails(d, h, 'node-path');
    });

    await t.test('node-path not Node 26+', async (st) => {
      const { d, h } = await copilotDoctor(st, (w, dir) => {
        const n24 = w.fakeNode('node24', 'v24.22.0');
        fs.writeFileSync(path.join(dir, 'node-path'), `${path.join(n24, 'node')}\n`);
      });
      assertCheckFails(d, h, 'node-path');
    });
  });

  test('gcloud-dir failures (missing, relative, empty folder with no gcloud) fail doctor with setup advice', async (t) => {
    await t.test('gcloud-dir missing', async (st) => {
      const { d, h } = await copilotDoctor(st, (w, dir) => fs.rmSync(path.join(dir, 'gcloud-dir')));
      assertCheckFails(d, h, 'gcloud-dir');
    });

    await t.test('gcloud-dir not absolute', async (st) => {
      const { d, h } = await copilotDoctor(st, (w, dir) => fs.writeFileSync(path.join(dir, 'gcloud-dir'), 'bin\n'));
      assertCheckFails(d, h, 'gcloud-dir');
    });

    await t.test('gcloud-dir holds no gcloud', async (st) => {
      const { d, h } = await copilotDoctor(st, (w, dir) => fs.writeFileSync(path.join(dir, 'gcloud-dir'), `${w.empty}\n`));
      assertCheckFails(d, h, 'gcloud-dir');
    });
  });

  test('doctor({ harness: "copilot" }) when copilot is not set up reports setup advice and creates nothing', async (t) => {
    const { w, deps } = copilotWorld(t);
    const d = await doctor({ harness: 'copilot', ...deps() });
    assert.equal(d.ok, false);
    assert.ok(d.problems.some((p) => p.includes(`run ${ADVICE}`)), JSON.stringify(d.problems));
    assert.deepEqual(fs.readdirSync(w.home), []);
  });
});

// ============================================================ 4. rotate() for copilot

describe('36.1 rotate({ harness: "copilot" })', { skip: SKIP }, () => {
  test('rotates keys keeping the same id, publishes new card, queues/publishes rotate notice for current friends only, and leaves doctor ok', async (t) => {
    const { w, deps, dir } = await setUpCopilot(t);
    const before = identityFromFile(dir);

    // B is a current friend; C is only added (not yet a friend).
    const store = openStore(path.join(dir, 'store.db'), { now: () => w.T });
    befriendOn(store, before.identity, B, { now: w.T - DAY });
    addOn(store, before.identity, C, { now: w.T - DAY });
    store.close();

    const pubMark = w.google.published.length;
    const cap = await captureOutput(() => rotate({ harness: 'copilot', ...deps() }));
    assert.equal(cap.error, undefined, String(cap.error));
    const res = cap.result;
    const after = identityFromFile(dir);

    assert.equal(res.ok, true, JSON.stringify(res.problems));
    assert.equal(res.rotated, true);
    assert.deepEqual(res.problems, []);
    assert.equal(res.harness, 'copilot');
    assert.equal(res.id, before.id, 'keeps the same identity id');
    assert.equal(res.previousCode, before.code);
    assert.equal(res.code, after.code);
    assert.notEqual(res.code, before.code);
    assert.equal(res.address, 'owner/mac-mini/copilot');
    assert.equal(res.project, PROJECT);
    assert.equal(res.account, OWNER);
    assert.equal(res.robot, null);
    assert.equal(res.card, 'published');
    assert.equal(res.friendsQueued, 1);
    assert.equal(res.friendsPublished, 1);
    assert.equal(res.friendsPending, 0);

    const recent = w.google.published.slice(pubMark);
    const dirPubs = recent.filter((p) => p.topic === 'directory');
    const msgPubs = recent.filter((p) => p.topic === 'messages');
    assert.equal(dirPubs.length, 1, 'publishes one new card');
    const card = readCard(dirPubs[0].messages[0]);
    assert.equal(card.id, before.id);
    assert.equal(card.code, after.code);
    assert.equal(card.address, 'owner/mac-mini/copilot');

    assert.equal(msgPubs.length, 1, 'publishes rotate notice for current friend B only');
    assert.deepEqual(msgPubs[0].messages[0].attributes, { v: '1', k: 'rotate', to: idText(B.id) });

    const doc = await doctor({ harness: 'copilot', ...deps() });
    assert.equal(doc.ok, true, JSON.stringify(doc.problems));
    assert.equal(doc.harnesses[0].id, before.id);
    assert.equal(doc.harnesses[0].code, after.code);

    assertNoSecrets(deepText(res) + '\n' + cap.written, 'copilot rotate output', [...before.seedForms, ...after.seedForms]);
  });

  test('rotate({ harness: "copilot" }) when not set up fails in phase 1 without writing anything', async (t) => {
    const { w, deps } = copilotWorld(t);
    const before = snapshot(w.home);
    const res = await rotate({ harness: 'copilot', ...deps() });
    assert.equal(res.ok, false);
    assert.equal(res.rotated, false);
    assert.ok(res.problems.length > 0);
    assert.deepEqual(snapshot(w.home), before);
  });
});

// ============================================================ 5. core/cli.js

describe('36.1 core/cli.js for copilot', { skip: SKIP }, () => {
  test('usage errors exit 2 and name all five harnesses including copilot', async (t) => {
    for (const argv of [[], ['setup'], ['rotate'], ['setup', '--harness', 'vscode']]) {
      const { w, deps } = copilotWorld(t);
      const res = await runCli(deps, argv);
      assert.equal(res.code, 2, `${JSON.stringify(argv)}: ${res.err}`);
      for (const h of HARNESS_NAMES) {
        assert.ok(res.err.includes(h), `usage for ${JSON.stringify(argv)} names ${h}:\n${res.err}`);
      }
      assert.equal(fs.existsSync(path.join(w.home, '.agent-msg')), false, 'nothing written');
    }
  });

  test('setup --harness copilot (non-TTY) prints setup summary, default fallback note, and Copilot permissionRequest note with no bot/Bot Father wording and no Antigravity note; other harnesses omit the Copilot note', async (t) => {
    const { w, deps } = copilotWorld(t);
    const stdin = new PassThrough();
    stdin.isTTY = false;
    stdin.end();

    const res = await runCli(deps, ['setup', '--harness', 'copilot'], { stdin });
    assert.equal(res.code, 0, res.err);
    const me = identityFromFile(w.dir('copilot'));

    assert.ok(res.outLines.includes('agent-msg setup: copilot'), res.out);
    assert.ok(res.outLines.includes(`id: ${me.id}`), res.out);
    assert.ok(res.outLines.includes('address: owner/mac-mini/copilot'), res.out);
    assert.ok(res.outLines.includes('fallback: main'), res.out);
    assert.ok(res.outLines.includes(`friend code: ${me.code}`), res.out);
    assert.ok(res.out.includes('--fallback'), `non-TTY default note names --fallback:\n${res.out}`);

    // Copilot permissionRequest note: auto-approves/allows whoami, send and inbox ONLY,
    // and leaves friends to Copilot's approval prompt (rejects reversed/misassigned clauses).
    assert.ok(res.out.includes('permissionRequest'), `mentions permissionRequest hook:\n${res.out}`);
    assert.match(res.out, /auto[- ]approv|allow/i, `mentions auto-approving/allowing:\n${res.out}`);
    for (const tool of ['whoami', 'send', 'inbox', 'friends']) {
      assert.ok(res.out.includes(tool), `mentions ${tool}:\n${res.out}`);
    }
    assert.match(res.out, /prompt|approval/i, `mentions Copilot approval prompt for friends:\n${res.out}`);

    const permLine = res.outLines.find((line) => line.includes('permissionRequest'));
    assert.ok(permLine, `permissionRequest notice appears on a stdout line:\n${res.out}`);
    const clauses = permLine
      .split(
        /\s*;\s*|\.\s+|\s+[—–-]\s+|\s*\(\s*|(?:,\s*|\s+)(?=(?:while|whereas|but|leaving)\b|and\s+(?:leaves?|leaving|keeps?|keeping|requires?|requiring|needs?|needing|[`'"]?friends[`'"]?\s+(?:keeps?|requires?|needs?|stays?|remains?|still|asks?|must|will|is)\b))/i,
      )
      .map((c) => c.trim())
      .filter(Boolean);
    const hasPositiveAllow = (c) =>
      /\b(?:auto[- ]?approv\w*|allows?|allowing)\b/i.test(c)
      && !/\b(?:not|never|don't|doesn't|cannot|can't)\s+(?:auto[- ]?approv\w*|allows?|allowing)\b/i.test(c);
    const allowClauses = clauses.filter(hasPositiveAllow);
    const promptClauses = clauses.filter(
      (c) => !hasPositiveAllow(c)
        && /\b(?:prompt\w*|approval)\b/i.test(c)
        && !/\b(?:no|without)\s+(?:an?\s+)?(?:approval\s+)?(?:prompt|approval)\b|\b(?:not|never|don't|doesn't)\s+(?:require|need|keep|use|ask\s+for)\b/i.test(c),
    );
    assert.ok(allowClauses.length > 0, `permissionRequest notice has an allow/auto-approve clause:\n${permLine}`);
    assert.ok(promptClauses.length > 0, `permissionRequest notice has a separate approval-prompt clause:\n${permLine}`);
    for (const tool of ['whoami', 'send', 'inbox']) {
      const toolRe = new RegExp(`\\b${tool}\\b`);
      assert.ok(
        allowClauses.some((c) => toolRe.test(c)),
        `allow/auto-approve clause names ${tool}:\n${permLine}`,
      );
      assert.ok(
        promptClauses.every((c) => !toolRe.test(c)),
        `approval-prompt clause must not include ${tool}:\n${permLine}`,
      );
    }
    assert.ok(
      allowClauses.every((c) => !/\bfriends\b/.test(c)),
      `allow/auto-approve clause must not include friends:\n${permLine}`,
    );
    assert.ok(
      promptClauses.some((c) => /\bfriends\b/.test(c)),
      `approval-prompt clause names friends:\n${permLine}`,
    );

    // Names, not bots
    assert.ok(!/\bbot\b/i.test(res.out + '\n' + res.err), `no "bot" word in output:\n${res.out}\n${res.err}`);
    assert.ok(!/bot\s*father/i.test(res.out + '\n' + res.err), `no "Bot Father" in output:\n${res.out}\n${res.err}`);

    // Antigravity note must NOT appear for copilot
    assert.ok(!res.out.includes('mcp(agent-msg_msg/friends)'), `no Antigravity friends rule in copilot output:\n${res.out}`);
    assert.ok(!res.out.includes('~/.gemini/config/config.json'), `no Antigravity config path in copilot output:\n${res.out}`);

    // Contrast: codex and antigravity do NOT print the Copilot permissionRequest note
    for (const other of ['codex', 'antigravity']) {
      const otherRes = await runCli(deps, ['setup', '--harness', other]);
      assert.equal(otherRes.code, 0, `${other} setup failed: ${otherRes.err}`);
      assert.ok(!otherRes.out.includes('permissionRequest'), `${other} must not print Copilot permissionRequest note:\n${otherRes.out}`);
    }

    assertNoSecrets(res.out + '\n' + res.err, 'cli copilot setup output', me.seedForms);
  });

  test('setup --harness copilot in a TTY prompts for fallback, records the answer or main, and prints no bot/Bot Father wording', async (t) => {
    // Named answer
    {
      const { w, deps } = copilotWorld(t);
      const tty = ttyStreams('triage\n');
      const stderr = sink();
      const code = await cliMain(['setup', '--harness', 'copilot'], { stdin: tty.stdin, stdout: tty.stdout, stderr, ...deps() });
      assert.equal(code, 0, stderr.text);
      assert.ok(tty.text.includes('Which name receives notices that match no one? [main]'), tty.text);
      assert.ok(tty.lines.includes('fallback: triage'), tty.text);
      assert.equal(readJson(path.join(w.dir('copilot'), 'config.json')).fallback, 'triage');
      assert.ok(!/\bbot\b/i.test(tty.text + '\n' + stderr.text), `no "bot" word:\n${tty.text}`);
      assert.ok(!/bot\s*father/i.test(tty.text + '\n' + stderr.text), `no "Bot Father":\n${tty.text}`);
    }

    // Empty answer -> main
    {
      const { w, deps } = copilotWorld(t);
      const tty = ttyStreams('\n');
      const stderr = sink();
      const code = await cliMain(['setup', '--harness', 'copilot'], { stdin: tty.stdin, stdout: tty.stdout, stderr, ...deps() });
      assert.equal(code, 0, stderr.text);
      assert.ok(tty.lines.includes('fallback: main'), tty.text);
      assert.equal(readJson(path.join(w.dir('copilot'), 'config.json')).fallback, 'main');
    }
  });

  test('doctor --harness copilot and unfiltered doctor exit 0 on healthy copilot and exit 1 on failing node-path or gcloud-dir', async (t) => {
    const { w, deps, dir } = await setUpCopilot(t, { fallback: 'triage' });
    const me = identityFromFile(dir);

    for (const argv of [['doctor', '--harness', 'copilot'], ['doctor']]) {
      const res = await runCli(deps, argv);
      assert.equal(res.code, 0, `${JSON.stringify(argv)}:\n${res.out}\n${res.err}`);
      assert.ok(res.outLines.includes('copilot:'), res.out);
      assert.ok(res.outLines.some((l) => l.startsWith('  node-path: ')), res.out);
      assert.ok(res.outLines.some((l) => l.startsWith('  gcloud-dir: ')), res.out);
      assert.ok(res.outLines.includes('  fallback: triage'), res.out);
      assert.ok(res.outLines.some((l) => l.trim() === `friend code: ${me.code}`), res.out);
      for (const name of BASE_CHECKS) {
        assert.ok(res.outLines.some((l) => l.startsWith(`  ${name}: `)), `missing check ${name} in:\n${res.out}`);
      }
      assert.equal(lastLine(res.out), 'ok');
    }

    // Break node-path -> exit 1
    const savedNodePath = fs.readFileSync(path.join(dir, 'node-path'), 'utf8');
    fs.rmSync(path.join(dir, 'node-path'));
    const badNode = await runCli(deps, ['doctor', '--harness', 'copilot']);
    assert.equal(badNode.code, 1, badNode.out);
    assert.ok(badNode.out.includes(ADVICE), badNode.out);
    assert.match(lastLine(badNode.out) ?? '', /^\d+ problem/, badNode.out);

    // Restore node-path, break gcloud-dir -> exit 1
    fs.writeFileSync(path.join(dir, 'node-path'), savedNodePath);
    fs.writeFileSync(path.join(dir, 'gcloud-dir'), `${w.empty}\n`);
    const badGcloud = await runCli(deps, ['doctor', '--harness', 'copilot']);
    assert.equal(badGcloud.code, 1, badGcloud.out);
    assert.ok(badGcloud.out.includes(ADVICE), badGcloud.out);
    assert.match(lastLine(badGcloud.out) ?? '', /^\d+ problem/, badGcloud.out);
  });

  test('rotate --harness copilot exits 0 with expected lines and no secrets', async (t) => {
    const { w, deps, dir } = await setUpCopilot(t);
    const before = identityFromFile(dir);
    const store = openStore(path.join(dir, 'store.db'), { now: () => w.T });
    befriendOn(store, before.identity, B, { now: w.T - DAY });
    store.close();

    const res = await runCli(deps, ['rotate', '--harness', 'copilot']);
    assert.equal(res.code, 0, res.err);
    const after = identityFromFile(dir);

    assert.ok(res.outLines.includes('agent-msg rotate: copilot'), res.out);
    assert.ok(res.outLines.includes(`id: ${before.id}`), res.out);
    assert.ok(res.outLines.includes('address: owner/mac-mini/copilot'), res.out);
    assert.ok(res.outLines.includes('rotate notices: 1 queued (1 published, 0 pending)'), res.out);
    assert.ok(res.outLines.includes(`previous friend code: ${before.code}`), res.out);
    assert.ok(res.outLines.includes(`new friend code: ${after.code}`), res.out);
    assertNoSecrets(res.out + '\n' + res.err, 'cli copilot rotate output', [...before.seedForms, ...after.seedForms]);
  });
});

// ============================================================ 6. core/tools.js send() result texts

describe('36.1 core/tools.js send() result texts for a copilot receiver', () => {
  function toolsWorld(t) {
    const ctx = setupStore(t, { prefix: 'issue85-tools-', acquire: false });
    befriendOn(ctx.store, A, COPILOT_PEER);
    befriendOn(ctx.store, A, B);
    fakeHolder(ctx.s, ctx.store, async (row) => {
      if (row.kind === 'notice') return { status: 'published', messageId: row.payload.messageId };
      return { status: 'test holder: closed' };
    });
    const tools = createTools({
      store: ctx.store,
      identity: A,
      address: 'owner/mac-a/claude-code',
      account: ACCOUNT_A,
      robot: null,
      submitTimeoutMs: 3000,
      pollMs: 10,
      kick: () => {},
      clock: () => NOW,
    });
    return { ctx, tools };
  }

  const baseSend = (over = {}) => ({
    from: 'kb-a',
    reply_to: 'owner/mac-a/claude-code/kb-a/home',
    to: 'owner/mac-c/copilot/kb',
    body: 'tests pass, see PR #85',
    ...over,
  });

  test('wake true to copilot receiver (4-part and 5-part) returns exact Copilot wake-on text with no bot/Bot Father wording', async (t) => {
    const { tools } = toolsWorld(t);

    for (const to of ['owner/mac-c/copilot/kb', 'owner/mac-c/copilot/kb/review']) {
      const out = await tools.send(baseSend({ to, wake: true }), { chat: null });
      assert.equal(out.status, 'published', out.text);
      assert.match(out.messageId, HEX32);
      assert.equal(out.text, `published; ${COPILOT_WAKE}\nid: ${out.messageId}`);
      assert.ok(!/\bbot\b/i.test(out.text), `no "bot" word: ${out.text}`);
      assert.ok(!/bot\s*father/i.test(out.text), `no "Bot Father": ${out.text}`);
    }

    // Contrast: codex receiver still produces Codex wake-on text
    const codexOut = await tools.send(baseSend({ to: 'owner/mac-b/codex/kb', wake: true }), { chat: null });
    assert.equal(codexOut.status, 'published');
    assert.equal(codexOut.text, `published; ${CODEX_WAKE}\nid: ${codexOut.messageId}`);
  });

  test('wake false and default omitted wake to copilot receiver return exact Copilot wake-off text with no bot/Bot Father wording', async (t) => {
    const { tools } = toolsWorld(t);

    for (const args of [
      baseSend({ to: 'owner/mac-c/copilot/kb', wake: false }),
      baseSend({ to: 'owner/mac-c/copilot/kb' }), // omitted wake defaults to false
      baseSend({ to: 'owner/mac-c/copilot/kb/review', wake: false }),
    ]) {
      const out = await tools.send(args, { chat: null });
      assert.equal(out.status, 'published', out.text);
      assert.match(out.messageId, HEX32);
      assert.equal(out.text, `published; ${COPILOT_QUIET}\nid: ${out.messageId}`);
      assert.ok(!/\bbot\b/i.test(out.text), `no "bot" word: ${out.text}`);
      assert.ok(!/bot\s*father/i.test(out.text), `no "Bot Father": ${out.text}`);
    }

    // Contrast: codex receiver still produces Codex wake-off text
    const codexOut = await tools.send(baseSend({ to: 'owner/mac-b/codex/kb', wake: false }), { chat: null });
    assert.equal(codexOut.status, 'published');
    assert.equal(codexOut.text, `published; ${CODEX_QUIET}\nid: ${codexOut.messageId}`);
  });
});
