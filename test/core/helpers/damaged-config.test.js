// Tests that damaged-config.test.js does not false-positive when run from a
// checkout path whose name happens to contain substrings of its fixture values,
// and that real fixture leaks in messages or JSON.parse errors are still caught
// from such a checkout (2026-12-31).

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
  return checkout;
}

function tapCount(output, key) {
  const match = output.match(new RegExp(`^# ${key} (\\d+)$`, 'm'));
  return match ? Number(match[1]) : null;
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
  // makes Node skip running the child test file as a recursive invocation.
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

describe('damaged-config.test.js under checkout paths with fixture substrings', () => {
  const checkouts = [
    ['iter- substring in folder name', 'waiter-deadline'],
    ['example substring in folder name', 'example-worktree'],
    ['cobalt substring in folder name', 'cobalt-branch'],
    ['space and iter- substring in folder name', 'waiter-deadline copy'],
  ];

  for (const [label, folderName] of checkouts) {
    test(`passes with ${label} (${folderName})`, (t) => {
      const checkout = copyCheckout(t, folderName);
      const res = spawnSync(
        process.execPath,
        ['--test', '--test-reporter=tap', 'test/core/damaged-config.test.js'],
        { cwd: checkout, env: childEnv(), encoding: 'utf8', timeout: PROCESS_TIMEOUT_MS },
      );
      const output = `${res.stdout ?? ''}\n${res.stderr ?? ''}`;
      assert.ifError(res.error);
      assert.equal(res.signal, null, formatRun(res));
      assert.equal(res.status, 0, `expected damaged-config.test.js to pass in ${folderName}\n${formatRun(res)}`);

      const tests = tapCount(output, 'tests');
      const pass = tapCount(output, 'pass');
      const fail = tapCount(output, 'fail');
      const cancelled = tapCount(output, 'cancelled');
      assert.ok(tests !== null && tests > 0, `missing or empty TAP tests count\n${formatRun(res)}`);
      assert.ok(pass !== null && pass > 0, `missing or empty TAP pass count\n${formatRun(res)}`);
      assert.equal(fail, 0, `expected zero failures in ${folderName}\n${formatRun(res)}`);
      assert.equal(cancelled, 0, `expected zero cancellations in ${folderName}\n${formatRun(res)}`);
    });
  }
});

describe('leak detection remains active inside a waiter-deadline checkout', () => {
  test('catches full fixture values alongside a waiter-deadline checkout stack frame', (t) => {
    const checkout = copyCheckout(t, 'waiter-deadline');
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
    const checkout = copyCheckout(t, 'waiter-deadline');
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
    const checkout = copyCheckout(t, 'waiter-deadline');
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
