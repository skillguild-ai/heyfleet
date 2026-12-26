// The panel's two requests reach the real worker: plugins/orca/worker.mjs
// `activate(orca)` registers `state` and `change` with orca.panels.handle
// (interface of step 10). For Orca's own test kit: test/plugins/orca/panel-ui.test.js
// copies this file into src/ of a copy of plugins/orca and runs it there, with
// HOME an empty temporary home that it also names in HEYFLEET_PANEL_TEST_HOME.
// activate starts the worker on HOME, so this file refuses to run on any
// other home: it must never reach the user's own ~/.heyfleet.

import { mountWorker, test, assert } from 'orca/testing'
import * as worker from '../worker.mjs'

declare const process: { env: Record<string, string | undefined> }

function onTestHome() {
  const home = process.env.HOME
  const testHome = process.env.HEYFLEET_PANEL_TEST_HOME
  assert.ok(testHome && home === testHome, 'runs only on the temporary home that panel-ui.test.js sets; never with the real HOME')
}

test('the worker answers the panel\'s state request: { setup: false } on a home that is not set up', async () => {
  onTestHome()
  const w = await mountWorker(worker as any)
  try {
    assert.deepEqual(await w.request('state' as any, {} as any), { setup: false })
  } finally {
    await w.deactivate()
  }
})

test('the worker answers the panel\'s change request: { setup: false } on a home that is not set up', async () => {
  onTestHome()
  const w = await mountWorker(worker as any)
  try {
    assert.deepEqual(await w.request('change' as any, { action: 'copy' } as any), { setup: false })
  } finally {
    await w.deactivate()
  }
})
