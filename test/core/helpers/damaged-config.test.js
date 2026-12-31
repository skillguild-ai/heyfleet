// Tests that damaged-config readers and output checks do not false-positive when
// run from a checkout path whose name happens to contain substrings of fixture
// values, and that real fixture leaks in messages or JSON.parse errors are
// still caught from such a checkout (2026-12-31).

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { repoRoot, scratch } from './procs.js';

const PROCESS_TIMEOUT_MS = 60_000;

function copyCheckout(t, folderName) {
  const { dir } = scratch(t, 'damaged-config-checkout-');
  const checkout = path.join(dir, folderName);
  fs.mkdirSync(checkout, { recursive: true });
  for (const entry of ['package.json', 'core', 'test/core']) {
    fs.cpSync(path.join(repoRoot, entry), path.join(checkout, entry), { recursive: true });
  }
  return { dir, checkout };
}

function formatRun(res) {
  const lines = [];
  if (res.error) lines.push(`error: ${res.error.message}`);
  lines.push(`status: ${res.status}, signal: ${res.signal}`);
  if (res.stdout) lines.push(`--- stdout ---\n${res.stdout}`);
  if (res.stderr) lines.push(`--- stderr ---\n${res.stderr}`);
  return lines.join('\n');
}

function childEnv() {
  const env = { ...process.env };
  // Running `node --test` from inside a test inherits NODE_TEST_CONTEXT, which
  // makes Node skip running a child test invocation recursively.
  delete env.NODE_TEST_CONTEXT;
  return env;
}

function runInlineInCheckout(checkout, script) {
  const res = spawnSync(
    process.execPath,
    ['--input-type=module', '-e', script],
    { cwd: checkout, env: childEnv(), encoding: 'utf8', timeout: PROCESS_TIMEOUT_MS },
  );
  assert.ifError(res.error);
  assert.equal(res.signal, null, formatRun(res));
  assert.equal(res.status, 0, formatRun(res));
}

function runScriptViaSymlink(symlinkDir, checkout, script) {
  const scriptFile = path.join(checkout, '.symlink-check.mjs');
  fs.writeFileSync(scriptFile, script, 'utf8');
  try {
    const res = spawnSync(
      process.execPath,
      ['--preserve-symlinks', '--preserve-symlinks-main', path.join(symlinkDir, '.symlink-check.mjs')],
      { cwd: symlinkDir, env: childEnv(), encoding: 'utf8', timeout: PROCESS_TIMEOUT_MS },
    );
    assert.ifError(res.error);
    assert.equal(res.signal, null, formatRun(res));
    assert.equal(res.status, 0, formatRun(res));
  } finally {
    fs.rmSync(scriptFile, { force: true });
  }
}

function checkoutCheckScript({ expectedFolder, realFolder = null, checkAllSlices = false }) {
  return `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import path from 'node:path';
    import { inspect } from 'node:util';
    import { CONFIG_UNREADABLE, requireTopics } from './core/pubsub.js';
    import { readSetup, readSetupConfig } from './core/tool-server.js';
    import {
      ACCOUNT, BAD_TOPICS, LACKS, MACHINE, NO_JSON, NO_SETUP, PROJECT,
      assertQuotesNothing, configOf, piecesIn, setUpDir,
    } from './test/core/helpers/damaged-config.js';
    import { repoRoot } from './test/core/helpers/procs.js';

    const H = 'codex';
    const expectedFolder = ${JSON.stringify(expectedFolder)};
    const realFolder = ${JSON.stringify(realFolder)};
    const checkAllSlices = ${JSON.stringify(checkAllSlices)};
    const encodedFolder = encodeURIComponent(expectedFolder);

    assert.equal(path.basename(repoRoot), expectedFolder);

    const hasFolderName = (text, name) =>
      text.includes(name) || text.includes(encodeURIComponent(name));

    const thrownBy = (fn) => {
      try {
        fn();
      } catch (error) {
        return error;
      }
      return assert.fail('expected error to be thrown');
    };

    const tmpBase = path.join(repoRoot, '.tmp');
    fs.mkdirSync(tmpBase, { recursive: true });
    const dir = fs.mkdtempSync(path.join(tmpBase, 'damaged-config-direct-'));
    try {
      const noJsonCases = [
        'the quote before the account is missing',
        'a stray word before the machine',
        'cut off in the middle of the project',
      ];
      const noSetupCases = [
        ['null', NO_SETUP['null']],
        ['no machine', LACKS['no machine']],
      ];
      const badTopicCases = [
        'a topic with a space',
        'the same topic twice',
      ];

      let sampleInspected = null;

      for (const name of noJsonCases) {
        setUpDir(dir, NO_JSON[name](H));
        for (const [readerName, read] of Object.entries({ readSetupConfig, readSetup })) {
          const error = thrownBy(() => read(dir));
          assert.equal(error.code, CONFIG_UNREADABLE, \`\${name} (\${readerName})\`);
          const inspected = inspect(error, { depth: 10, showHidden: true });
          assert.ok(
            hasFolderName(inspected, expectedFolder),
            \`\${name} (\${readerName}) stack missed folder \${expectedFolder} / \${encodedFolder}: \${inspected}\`,
          );
          assert.deepEqual(piecesIn(inspected), [], \`\${name} (\${readerName})\`);
          assertQuotesNothing(inspected, { what: \`\${name} (\${readerName})\` });
          if (sampleInspected === null) sampleInspected = inspected;
        }
      }

      for (const [name, build] of noSetupCases) {
        setUpDir(dir, build(H));
        for (const [readerName, read] of Object.entries({ readSetupConfig, readSetup })) {
          const error = thrownBy(() => read(dir));
          assert.equal(error.code, CONFIG_UNREADABLE, \`\${name} (\${readerName})\`);
          const inspected = inspect(error, { depth: 10, showHidden: true });
          assert.ok(
            hasFolderName(inspected, expectedFolder),
            \`\${name} (\${readerName}) stack missed folder \${expectedFolder} / \${encodedFolder}: \${inspected}\`,
          );
          assert.deepEqual(piecesIn(inspected), [], \`\${name} (\${readerName})\`);
          assertQuotesNothing(inspected, { what: \`\${name} (\${readerName})\` });
        }
      }

      for (const name of badTopicCases) {
        const error = thrownBy(() => requireTopics(JSON.parse(BAD_TOPICS[name](H))));
        assert.equal(error.code, CONFIG_UNREADABLE, \`requireTopics: \${name}\`);
        const inspected = inspect(error, { depth: 10, showHidden: true });
        assert.ok(
          hasFolderName(inspected, expectedFolder),
          \`requireTopics (\${name}) stack missed folder \${expectedFolder} / \${encodedFolder}: \${inspected}\`,
        );
        assert.deepEqual(piecesIn(inspected), [], \`requireTopics: \${name}\`);
        assertQuotesNothing(inspected, { what: \`requireTopics: \${name}\` });
      }

      const cliMessage = \`problem: \${path.join(dir, 'config.json')} does not hold a setup: fix or delete it, then run setup again.\`;
      assert.ok(cliMessage.includes(expectedFolder), \`CLI message missed raw folder \${expectedFolder}: \${cliMessage}\`);
      assert.deepEqual(piecesIn(cliMessage), [], 'CLI message');
      assertQuotesNothing(cliMessage, { what: 'CLI message' });

      if (realFolder !== null) {
        const realRoot = fs.realpathSync(repoRoot);
        assert.equal(path.basename(realRoot), realFolder);
        const realCliMessage = \`problem: \${path.join(realRoot, '.tmp', path.basename(dir), 'config.json')} does not hold a setup: fix or delete it, then run setup again.\`;
        assert.ok(realCliMessage.includes(realFolder), \`real CLI message missed folder \${realFolder}: \${realCliMessage}\`);
        assert.deepEqual(piecesIn(realCliMessage), [], 'real CLI message');
        assertQuotesNothing(realCliMessage, { what: 'real CLI message' });
      }

      const values = {
        person: configOf(H).person,
        machine: MACHINE,
        project: PROJECT,
        account: ACCOUNT,
      };
      const slices = checkAllSlices
        ? Object.entries(values).flatMap(([name, value]) =>
            Array.from({ length: value.length - 5 + 1 }, (_, at) => [\`\${name}[\${at}..\${at + 5}]\`, value.slice(at, at + 5)]))
        : Object.entries(values).map(([name, value]) => [\`\${name}[0..5]\`, value.slice(0, 5)]);

      for (const [label, slice] of slices) {
        for (const [kind, base] of [['inspected error', sampleInspected], ['CLI message', cliMessage]]) {
          const leaked = \`\${base}\\nleaked: \${slice}\`;
          assert.ok(
            piecesIn(leaked).includes(slice),
            \`\${kind} missed \${label} (\${JSON.stringify(slice)})\`,
          );
          assert.throws(
            () => assertQuotesNothing(leaked),
            assert.AssertionError,
            \`\${kind} \${label} (\${JSON.stringify(slice)})\`,
          );
        }
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  `;
}

describe('damaged-config direct checks under checkout paths with fixture substrings', () => {
  const checkouts = [
    ['iter- substring in folder name', 'waiter-deadline', true],
    ['example substring in folder name', 'example-worktree', false],
    ['cobalt- substring in folder name', 'cobalt-branch', false],
    ['space and iter- substring in folder name', 'waiter-deadline copy', false],
  ];

  for (const [label, folderName, checkAllSlices] of checkouts) {
    test(`passes with ${label} (${folderName})`, (t) => {
      const { checkout } = copyCheckout(t, folderName);
      runInlineInCheckout(checkout, checkoutCheckScript({ expectedFolder: folderName, checkAllSlices }));
    });
  }

  test('passes through a symlink with spaces pointing to a checkout with a colliding name', (t) => {
    const realFolder = 'waiter-deadline';
    const symlinkFolder = 'example symlink copy';
    const { dir, checkout } = copyCheckout(t, realFolder);
    const symlinkDir = path.join(dir, symlinkFolder);
    fs.symlinkSync(checkout, symlinkDir);
    runScriptViaSymlink(
      symlinkDir,
      checkout,
      checkoutCheckScript({ expectedFolder: symlinkFolder, realFolder }),
    );
  });
});

describe('leak detection remains active inside a waiter-deadline checkout', () => {
  test('catches full fixture values alongside a waiter-deadline checkout stack frame', (t) => {
    const { checkout } = copyCheckout(t, 'waiter-deadline');
    runInlineInCheckout(checkout, `
      import assert from 'node:assert/strict';
      import path from 'node:path';
      import {
        ACCOUNT, MACHINE, NOT_READABLE, PROJECT,
        assertQuotesNothing, configOf, piecesIn,
      } from './test/core/helpers/damaged-config.js';
      import { repoRoot } from './test/core/helpers/procs.js';

      assert.equal(path.basename(repoRoot), 'waiter-deadline');

      const values = {
        person: configOf('codex').person,
        machine: MACHINE,
        project: PROJECT,
        account: ACCOUNT,
      };
      for (const [name, value] of Object.entries(values)) {
        const text = \`Error: config value \${value}\\n    at readSetup (file://\${repoRoot}/core/tool-server.js:1:1)\`;
        const found = piecesIn(text);
        assert.ok(found.includes(value.slice(0, 5)), \`\${name} prefix missing from \${JSON.stringify(found)}\`);
        assert.throws(() => assertQuotesNothing(text), assert.AssertionError, name);
      }

      const clean = \`heyfleet Copilot mailroom: \${NOT_READABLE}. Run heyfleet doctor --harness claude-code\`;
      assert.deepEqual(piecesIn(clean), []);
      assertQuotesNothing(clean);
    `);
  });

  test('catches every 5-character slice of fixture values alongside a waiter-deadline checkout stack frame', (t) => {
    const { checkout } = copyCheckout(t, 'waiter-deadline');
    runInlineInCheckout(checkout, `
      import assert from 'node:assert/strict';
      import path from 'node:path';
      import {
        ACCOUNT, MACHINE, NOT_READABLE, PROJECT,
        assertQuotesNothing, configOf, piecesIn,
      } from './test/core/helpers/damaged-config.js';
      import { repoRoot } from './test/core/helpers/procs.js';

      assert.equal(path.basename(repoRoot), 'waiter-deadline');

      const values = {
        person: configOf('codex').person,
        machine: MACHINE,
        project: PROJECT,
        account: ACCOUNT,
      };
      for (const [name, value] of Object.entries(values)) {
        assert.equal(typeof value, 'string', name);
        assert.ok(value.length >= 5, \`\${name} must be at least 5 characters long\`);
        for (let at = 0; at <= value.length - 5; at += 1) {
          const slice = value.slice(at, at + 5);
          const text = \`Error: leaked \${slice}\\n    at readSetup (file://\${repoRoot}/core/tool-server.js:1:1)\`;
          const found = piecesIn(text);
          assert.ok(
            found.includes(slice),
            \`\${name}[\${at}..\${at + 5}] (\${JSON.stringify(slice)}) missed in \${JSON.stringify(found)}\`,
          );
          assert.throws(
            () => assertQuotesNothing(text),
            assert.AssertionError,
            \`\${name}[\${at}..\${at + 5}] (\${JSON.stringify(slice)})\`,
          );
        }
      }

      const clean = \`heyfleet Copilot mailroom: \${NOT_READABLE}. Run heyfleet doctor --harness claude-code\`;
      assert.deepEqual(piecesIn(clean), []);
      assertQuotesNothing(clean);
    `);
  });

  test('catches JSON.parse errors from NO_JSON inside a waiter-deadline checkout', (t) => {
    const { checkout } = copyCheckout(t, 'waiter-deadline');
    runInlineInCheckout(checkout, `
      import assert from 'node:assert/strict';
      import path from 'node:path';
      import { inspect } from 'node:util';
      import {
        ACCOUNT, MACHINE, NO_JSON, assertQuotesNothing, piecesIn,
      } from './test/core/helpers/damaged-config.js';
      import { repoRoot } from './test/core/helpers/procs.js';

      assert.equal(path.basename(repoRoot), 'waiter-deadline');

      const cases = [
        ['the quote before the account is missing', ACCOUNT.slice(0, 5)],
        ['a stray word before the machine', MACHINE.slice(0, 5)],
      ];
      for (const [name, piece] of cases) {
        let error;
        try {
          JSON.parse(NO_JSON[name]('codex'));
        } catch (caught) {
          error = caught;
        }
        assert.ok(error instanceof SyntaxError, \`\${name}: expected SyntaxError\`);
        assert.ok(
          piecesIn(error.message).includes(piece),
          \`\${name} message missed \${JSON.stringify(piece)}: \${error.message}\`,
        );
        assert.throws(() => assertQuotesNothing(error.message), assert.AssertionError, \`\${name} message\`);
        const inspected = inspect(error, { depth: 10, showHidden: true });
        assert.ok(
          piecesIn(inspected).includes(piece),
          \`\${name} inspect missed \${JSON.stringify(piece)}\`,
        );
        assert.throws(() => assertQuotesNothing(inspected), assert.AssertionError, \`\${name} inspect\`);
      }
    `);
  });
});
