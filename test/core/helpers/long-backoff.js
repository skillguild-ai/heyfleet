// The pause after a failed try is fixed in the product: 1 second after the
// first error, 2 after the second. That is less than a busy machine may stand
// still, so a test cannot tell a stop that waits for such a pause from a stop
// that is only slow. longBackoff makes one of these pauses far longer for one
// test. The product still sleeps with its own default sleep.
import timers from 'node:timers/promises';
import { syncBuiltinESMExports } from 'node:module';
import { backoffMs } from '../../../core/pubsub.js';

const real = timers.setTimeout;

// The change holds for the whole process, so one at a time.
export function longBackoff(t, { attempt = 0, ms = 18_000 } = {}) {
  if (timers.setTimeout !== real) throw new Error('longBackoff is already active');
  const put = (fn) => {
    timers.setTimeout = fn;
    syncBuiltinESMExports(); // the product's own import of it changes too
  };
  put((wait, ...rest) => real(wait === backoffMs(attempt) ? ms : wait, ...rest));
  t.after(() => put(real));
}
