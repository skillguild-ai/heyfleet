// The panel's two requests reach the real worker: plugins/orca/worker.mjs
// `activate(orca)` registers `state` and `change` with orca.panels.handle
// (interface of step 10). For Orca's own test kit: test/plugins/orca/panel-ui.test.js
// copies this file into src/ of a copy of plugins/orca and runs it there, and
// names an empty temporary home in HEYFLEET_PANEL_TEST_HOME. activate starts
// the worker on HOME, so each test sets HOME to that home for the worker and
// refuses to run without it: it must never reach the user's own ~/.heyfleet.
// HOME itself cannot carry it: `orca plugin test` (seen in Orca 1.4.326,
// 2026-12-29) gives its test runner a fresh HOME of its own, and passes
// HEYFLEET_PANEL_TEST_HOME through.

import { mountWorker, test, assert } from 'orca/testing'
import * as worker from '../worker.mjs'

declare const process: { env: Record<string, string | undefined> }

async function onTestHome(body: () => Promise<void>) {
  const testHome = process.env.HEYFLEET_PANEL_TEST_HOME
  assert.ok(testHome, 'runs only on the temporary home that panel-ui.test.js names in HEYFLEET_PANEL_TEST_HOME; never with the real HOME')
  const home = process.env.HOME
  process.env.HOME = testHome
  try {
    await body()
  } finally {
    process.env.HOME = home
  }
}

test('the worker answers the panel\'s state request: { setup: false } on a home that is not set up', () => onTestHome(async () => {
  const w = await mountWorker(worker as any)
  try {
    assert.deepEqual(await w.request('state' as any, {} as any), { setup: false })
  } finally {
    await w.deactivate()
  }
}))

test('the worker answers the panel\'s change request: { setup: false } on a home that is not set up', () => onTestHome(async () => {
  const w = await mountWorker(worker as any)
  try {
    assert.deepEqual(await w.request('change' as any, { action: 'copy' } as any), { setup: false })
  } finally {
    await w.deactivate()
  }
}))
