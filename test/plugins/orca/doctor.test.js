// Tests for doctor on harness orca: core/setup.js doctor().
// Requirement:
//   doctor({ harness: 'orca' }) checks node-path and gcloud-dir as it does
//      for antigravity: missing, not absolute, not Node 26, or no gcloud there
//      -> a failing check with the setup advice; a good pair -> passing checks.
// The same fakes as test/core/setup.test.js (test/core/helpers/setup-fakes.js).

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import util from 'node:util';
import { setup, doctor } from '../../../core/setup.js';
import { SKIP, world } from '../../core/helpers/setup-fakes.js';
import { assertNoCliOrder, PLAIN_SETUP_RETRY } from '../../core/helpers/cli-diagnostics.js';

const check = (h, name) => h.checks.find((c) => c.name === name);

// Wraps world(t) so `<fakeNode> --version` answers in this process with no
// child, so no deadline decides the result (2027-01-02). Reuses one wrapper
// and version map per test `t` so repeated calls on the same `t` restore
// childProcess.execFile (with its promisify.custom) cleanly on t.after.
const fakeNodeVersionsByTest = new WeakMap();

function fakeNodeWorld(t) {
  const w = world(t);
  let versions = fakeNodeVersionsByTest.get(t);
  if (!versions) {
    versions = new Map();
    fakeNodeVersionsByTest.set(t, versions);
    const realExecFile = childProcess.execFile;
    const realCustom = realExecFile[util.promisify.custom];
    const lookup = (file, args, options) => {
      if (typeof file !== 'string' || !Array.isArray(args) || args.length !== 1 || args[0] !== '--version') return undefined;
      const base = options && typeof options === 'object' && typeof options.cwd === 'string' ? options.cwd : process.cwd();
      return versions.get(path.resolve(base, file));
    };
    function wrappedExecFile(file, args, options, callback) {
      if (typeof args === 'function') return realExecFile.call(this, file, args);
      const cb = typeof options === 'function' ? options : callback;
      const opts = typeof options === 'function' ? undefined : options;
      const version = lookup(file, args, opts);
      if (version !== undefined && typeof cb === 'function') {
        process.nextTick(cb, null, `${version}\n`, '');
        return undefined;
      }
      return typeof options === 'function'
        ? realExecFile.call(this, file, args, options)
        : realExecFile.call(this, file, args, options, callback);
    }
    if (typeof realCustom === 'function') {
      wrappedExecFile[util.promisify.custom] = function (file, args, options) {
        const version = lookup(file, args, options);
        if (version !== undefined) {
          return new Promise((resolve) => {
            process.nextTick(resolve, { stdout: `${version}\n`, stderr: '' });
          });
        }
        return realCustom.call(this, file, args, options);
      };
    }
    childProcess.execFile = wrappedExecFile;
    syncBuiltinESMExports();
    t.after(() => {
      versions.clear();
      fakeNodeVersionsByTest.delete(t);
      childProcess.execFile = realExecFile;
      syncBuiltinESMExports();
    });
  }
  return {
    ...w,
    fakeNode(name, version) {
      const folder = w.fakeNode(name, version);
      versions.set(path.resolve(folder, 'node'), version);
      return folder;
    },
  };
}

// A healthy orca setup; `change` then alters it before doctor runs.
async function orcaDoctor(t, change = () => {}) {
  const w = fakeNodeWorld(t);
  const n26 = w.fakeNode('node26', 'v26.1.0');
  const env = { ...w.env, PATH: [n26, w.bin].join(path.delimiter) };
  const r = await setup({ harness: 'orca', ...w.deps({ env }) });
  assert.equal(r.ok, true, `set-up: ${JSON.stringify(r.problems)}`);
  change(w, w.dir('orca'));
  const d = await doctor({ harness: 'orca', ...w.deps({ env }) });
  return { w, d, h: d.harnesses[0] };
}

function assertFails(h, name) {
  const c = check(h, name);
  assert.ok(c, `a ${name} check: ${JSON.stringify(h.checks.map((x) => x.name))}`);
  assert.equal(c.ok, false, `${name} fails: ${c.text}`);
  assert.match(String(c.text), PLAIN_SETUP_RETRY, `${name} gives plain setup advice: ${c.text}`);
  assertNoCliOrder(String(c.text), `orca doctor ${name}`);
}

describe('doctor: orca checks node-path and gcloud-dir', { skip: SKIP }, () => {
  test('a good pair: both checks pass', async (t) => {
    const { w, d, h } = await orcaDoctor(t);
    assert.equal(check(h, 'node-path')?.ok, true, JSON.stringify(h.checks));
    assert.equal(check(h, 'gcloud-dir')?.ok, true, JSON.stringify(h.checks));
    assert.ok(check(h, 'node-path').text.includes(path.join(w.s.dir, 'node26', 'node')));
    assert.equal(d.ok, true, JSON.stringify(d.problems));
  });

  test('node-path missing', async (t) => {
    const { d, h } = await orcaDoctor(t, (w, dir) => fs.rmSync(path.join(dir, 'node-path')));
    assertFails(h, 'node-path');
    assert.equal(d.ok, false);
  });

  test('node-path not absolute', async (t) => {
    const { h } = await orcaDoctor(t, (w, dir) => fs.writeFileSync(path.join(dir, 'node-path'), 'node26/node\n'));
    assertFails(h, 'node-path');
  });

  test('node-path not Node 26', async (t) => {
    const { h } = await orcaDoctor(t, (w, dir) => {
      const n24 = w.fakeNode('node24', 'v24.23.0');
      fs.writeFileSync(path.join(dir, 'node-path'), `${path.join(n24, 'node')}\n`);
    });
    assertFails(h, 'node-path');
  });

  test('gcloud-dir missing', async (t) => {
    const { h } = await orcaDoctor(t, (w, dir) => fs.rmSync(path.join(dir, 'gcloud-dir')));
    assertFails(h, 'gcloud-dir');
  });

  test('gcloud-dir not absolute', async (t) => {
    const { h } = await orcaDoctor(t, (w, dir) => fs.writeFileSync(path.join(dir, 'gcloud-dir'), 'bin\n'));
    assertFails(h, 'gcloud-dir');
  });

  test('gcloud-dir holds no gcloud', async (t) => {
    const { h } = await orcaDoctor(t, (w, dir) => fs.writeFileSync(path.join(dir, 'gcloud-dir'), `${w.empty}\n`));
    assertFails(h, 'gcloud-dir');
  });
});
