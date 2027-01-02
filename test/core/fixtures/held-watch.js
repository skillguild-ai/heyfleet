// Two things that tests on a held clock need beside fixtures/held-clock.js
// (2027-01-01). Not a test file (no .test.js suffix).
//
// - watch: something that must not happen is checked after every millisecond
//   of a span, so that one that comes late, or comes and goes again, is seen.
// - pullsOut: a stop waits for the Pub/Sub pulls that are out, and the fake
//   Google (helpers/google.js) answers an empty one emptyWaitMs after it
//   began. With this a test knows how much of the clock a close may still
//   need, and holds the close to that: a later one, and one that never ends,
//   is an assertion.

// Moves `clock` by ms, one millisecond at a time; after each one calls check
// with the milliseconds moved so far.
export async function watch(clock, ms, check) {
  for (let passed = 1; passed <= ms; passed += 1) {
    await clock.advance(1);
    await check(passed);
  }
}

// Notes the pulls of one fake Pub/Sub client from now on: call it before the
// client is handed to what pulls. Gives a function that says how many
// milliseconds of the test's clock the pulls that are out still need at most,
// 0 with none out.
export function pullsOut(pubsub, emptyWaitMs) {
  const out = new Set();
  const pull = pubsub.pull.bind(pubsub);
  pubsub.pull = async (...args) => {
    const mine = { back: Date.now() + emptyWaitMs };
    out.add(mine);
    try {
      return await pull(...args);
    } finally {
      out.delete(mine);
    }
  };
  return () => Math.max(0, ...[...out].map(({ back }) => back - Date.now()));
}
