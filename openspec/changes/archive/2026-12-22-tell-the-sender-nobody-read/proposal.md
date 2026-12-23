## Why

`send` ends at "published": Google took the notice. On 2026-12-22 two requests to a chat in GitHub Copilot sat in Pub/Sub for hours, because the app there had nobody to fetch them, and the sender waited. The user wants the sender to be told (2026-12-22).

The sender needs this once, only when something went wrong, and without asking for it: a chat that waits does not ask. It then tells its user or takes another way.

## What Changes

- A sixth kind of message, `read`: the receiving side sends it when a notice that expects something is read. It holds the id of that notice. No other kind and no byte of a notice changes.
- The sender's mailroom lists the notices that expect something. When 30 minutes pass without a `read`, the chat that waits for the answer gets one report from heyfleet itself.
- `send` says whether the sender will be told. A receiver with an older version sends no `read`, so only a friend that has sent one before is judged.
- The five skills and the README say what the sender is told, when, and when not.

Two points are finer than the first sketch of the design:

- The 30 minutes start when the notice first goes out, not when it was written. A notice can wait in the outbox while no mailroom runs, or be "not sent" and be sent with `retry` an hour later. Counted from its writing, it would be reported seconds after it went out.
- Notices that went out before a friend's first `read` stay unjudged also after that `read`. A friend that ran an older version for days read its notices without a word; the first `read` after its update would otherwise set off a false report for each of them.

## Impact

- `core/`: `sent.js` (new), `wire.js`, `receive.js`, `publisher.js`, `pubsub.js`, `notices.js`, `tools.js`, `store.js`, `friends.js`, `tool-server.js`; one line in the Orca waker. No change to `hooks/hooks.json`, permissions or other wakers.
- Store: a new table `sent` and a new column in `friends`. An older store gets both when it is opened, and version 0.3.0 can go on working on it.
- Parts of 0.3.0 that still run beside this version after an update do no harm. An old mailroom marks a `read` in the outbox as not sent and drops one that arrives; an old tool server marks a notice read without a `read`. A notice can then be reported although it was read, which is why the report says "as far as heyfleet knows".
- Cost: one small Pub/Sub message for each notice that expects something, and one turn in the sending chat for each report.
- Version 0.4.0.

Dropped: "no answer after N minutes" without a message from the receiver (it cannot tell a chat that works from one that never saw the notice); a message `arrived` when the other app fetched the notice (the sender would do the same in both cases); a `status` tool; a sign of life from every app.
