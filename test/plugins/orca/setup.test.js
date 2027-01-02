// Tests for setup of harness orca: core/setup.js setup().
// Requirement:
//   setup for harness orca records the Node 26 path (node-path) and
//      gcloud's folder (gcloud-dir) in ~/.heyfleet/orca/, as it does for
//      antigravity; it fails with a problem and writes nothing when no Node 26
//      is found on PATH.
// docs/design.md the Orca row of the wake table: the worker runs on Orca's Node
//   24 and starts the mailroom as a child on system Node 26 by the full path
//   setup records, as for Antigravity.
//
// The same fakes as test/core/setup.test.js (test/core/helpers/setup-fakes.js):
// gcloud is a fake script on a temporary PATH, `node` fake scripts that print
// a version, Pub/Sub a fake client; the home is a scratch folder.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import util from 'node:util';
import { setup } from '../../../core/setup.js';
import { SKIP, world } from '../../core/helpers/setup-fakes.js';

const STEPS = ['identity', 'config', 'store', 'inbox', 'directory', 'card'];
const WRITES = ['createSubscription', 'seek', 'publish', 'pull', 'acknowledge'];
const run = (w, opts = {}) => setup({ harness: 'orca', ...w.deps(), ...opts });

// Wraps world(t) so `<fakeNode> --version` answers in this process with no
// child, so no deadline decides the result (2027-01-02). Answers only when
// the launch path, cwd, and on-disk fixture still match; forwards original
// arguments unchanged on pass-through. Reuses one wrapper and version map per
// test `t` so repeated calls on the same `t` restore childProcess.execFile
// (with its promisify.custom) cleanly on t.after.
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
      if (typeof file !== 'string' || file.length === 0 || file.includes('\0')) return undefined;
      if (!Array.isArray(args) || args.length !== 1 || args[0] !== '--version') return undefined;
      if (file.endsWith('/') || file.endsWith('\\') || file.endsWith(path.sep)) return undefined;
      if (!file.includes('/') && !file.includes('\\') && !file.includes(path.sep)) return undefined;
      if (options !== undefined && options !== null && typeof options !== 'object') return undefined;
      if (options?.shell) return undefined;
      const hasOpts = options && typeof options === 'object';
      if (hasOpts && options.cwd !== undefined && options.cwd !== null) {
        if (typeof options.cwd !== 'string') return undefined;
        try {
          if (!fs.statSync(options.cwd).isDirectory()) return undefined;
        } catch {
          return undefined;
        }
      }
      const base = hasOpts && typeof options.cwd === 'string' ? options.cwd : process.cwd();
      const entry = versions.get(path.resolve(base, file));
      if (!entry) return undefined;
      const targetPath = path.isAbsolute(file) ? file : path.join(base, file);
      try {
        if (!fs.statSync(targetPath).isFile()) return undefined;
        fs.accessSync(targetPath, fs.constants.X_OK);
        if (!fs.readFileSync(targetPath).equals(entry.content)) return undefined;
      } catch {
        return undefined;
      }
      return entry.version;
    };
    function wrappedExecFile(file, args, options, callback) {
      if (typeof args === 'function') return Reflect.apply(realExecFile, this, arguments);
      const cb = typeof options === 'function' ? options : callback;
      const opts = typeof options === 'function' ? undefined : options;
      const version = lookup(file, args, opts);
      if (version !== undefined && typeof cb === 'function') {
        process.nextTick(cb, null, `${version}\n`, '');
        return undefined;
      }
      return Reflect.apply(realExecFile, this, arguments);
    }
    if (typeof realCustom === 'function') {
      wrappedExecFile[util.promisify.custom] = function (file, args, options) {
        const version = lookup(file, args, options);
        if (version !== undefined) {
          return new Promise((resolve) => {
            process.nextTick(resolve, { stdout: `${version}\n`, stderr: '' });
          });
        }
        return Reflect.apply(realCustom, this, arguments);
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
      const nodeFile = path.resolve(folder, 'node');
      versions.set(nodeFile, { version, content: Buffer.from(`#!/bin/sh\necho ${version}\n`) });
      return folder;
    },
  };
}

describe('setup: orca records Node 26 and the gcloud folder', { skip: SKIP }, () => {
  test('node-path and gcloud-dir hold the paths found on PATH, skipping a Node 24 found first', async (t) => {
    const w = fakeNodeWorld(t);
    const n24 = w.fakeNode('node24', 'v24.23.0');
    const n26 = w.fakeNode('node26', 'v26.1.0');
    const env = { ...w.env, PATH: [n24, n26, w.bin].join(path.delimiter) };
    const r = await run(w, { env });
    assert.equal(r.ok, true, JSON.stringify(r.problems));
    const dir = w.dir('orca');
    assert.equal(fs.readFileSync(path.join(dir, 'node-path'), 'utf8'), `${path.join(n26, 'node')}\n`);
    assert.equal(fs.readFileSync(path.join(dir, 'gcloud-dir'), 'utf8'), `${w.bin}\n`);
    assert.deepEqual(r.changes, [...STEPS, 'node-path', 'gcloud-dir']);
  });

  test('a second run writes neither file again', async (t) => {
    const w = fakeNodeWorld(t);
    const n26 = w.fakeNode('node26', 'v26.1.0');
    const env = { ...w.env, PATH: [n26, w.bin].join(path.delimiter) };
    const first = await run(w, { env });
    assert.equal(first.ok, true, JSON.stringify(first.problems));
    assert.ok(fs.existsSync(path.join(w.dir('orca'), 'node-path')), 'set-up: node-path written');
    const r = await run(w, { env });
    assert.equal(r.ok, true, JSON.stringify(r.problems));
    assert.deepEqual(r.changes, []);
    assert.equal(r.alreadySetUp, true);
  });

  test('no Node 26 on PATH: a problem naming Node 26, nothing written', async (t) => {
    const w = fakeNodeWorld(t);
    const n24 = w.fakeNode('node24', 'v24.23.0');
    const env = { ...w.env, PATH: [n24, w.bin].join(path.delimiter) };
    const r = await run(w, { env });
    assert.equal(r.ok, false);
    assert.ok(Array.isArray(r.problems) && r.problems.some((p) => typeof p === 'string' && p.includes('Node 26')), JSON.stringify(r.problems));
    assert.deepEqual(r.changes, []);
    assert.equal(fs.existsSync(w.dir('orca')), false, 'the orca folder is not created');
    const writes = w.google.since(0).filter((c) => WRITES.includes(c.op));
    assert.deepEqual(writes, [], 'no create, seek or publish');
  });
});
