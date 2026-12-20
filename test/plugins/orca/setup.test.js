// Tests for setup of harness orca (issue 17.1): core/setup.js setup().
// Requirement: work/issue-17-orca-plugin/interface.md
//   AC14 setup for harness orca records the Node 26 path (node-path) and
//      gcloud's folder (gcloud-dir) in ~/.agent-msg/orca/, as it does for
//      antigravity; it fails with a problem and writes nothing when no Node 26
//      is found on PATH.
// design.md the Orca row of the wake table: the worker runs on Orca's Node
//   24 and starts the mailroom as a child on system Node 26 by the full path
//   setup records, as for Antigravity.
//
// The same fakes as test/core/setup.test.js (test/core/helpers/setup-fakes.js):
// gcloud is a fake script on a temporary PATH, `node` fake scripts that print
// a version, Pub/Sub a fake client; the home is a scratch folder.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { setup } from '../../../core/setup.js';
import { SKIP, world } from '../../core/helpers/setup-fakes.js';

const STEPS = ['identity', 'config', 'store', 'inbox', 'directory', 'card'];
const WRITES = ['createSubscription', 'seek', 'publish', 'pull', 'acknowledge'];
const run = (w, opts = {}) => setup({ harness: 'orca', ...w.deps(), ...opts });

describe('AC14 setup: orca records Node 26 and the gcloud folder', { skip: SKIP }, () => {
  test('node-path and gcloud-dir hold the paths found on PATH, skipping a Node 24 found first', async (t) => {
    const w = world(t);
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
    const w = world(t);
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
    const w = world(t);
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
