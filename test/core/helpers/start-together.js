// The child's side of "start together" (helpers/procs.js, TogetherChild).
// Not a test file (no .test.js suffix).
//
// armed(rid, go): tells the test that this child is armed for the request
// `rid` and holds it; go() runs when the test's release for `rid` comes, which
// it sends to every child of the group in one loop once all have armed. The
// child keeps answering other requests meanwhile. No clock decides when
// (2027-01-01).

const held = new Map(); // rid -> what to run once released

process.on('message', (m) => {
  if (m?.cmd !== 'release') return;
  const go = held.get(m.of);
  held.delete(m.of);
  go?.();
});

export function armed(rid, go) {
  held.set(rid, go);
  process.send({ type: 'armed', of: rid });
}
