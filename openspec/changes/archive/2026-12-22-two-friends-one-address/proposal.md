## Why

When two machines have the same machine name, two identities can share the same address prefix (for example `sam/macbook/codex`). Adding both friend codes succeeds without warning, and `send` picks the first matching friend it finds, so a notice meant for one machine can be published to the other while the sender sees `published` (issue 165).

## What Changes

- Add an `identity-and-friends` requirement (`Two friends at the same address`) with one scenario:
  - A fresh `send` resolves the target address prefix and queues the outbox row in one atomic transaction (kicking and waiting outside it). It counts confirmed friends (`state = 'friend'`) by pinned address (including legacy unpinned fallback) first and checks usable keys only on a unique match, answering `not friends yet` when a unique friend lacks usable keys rather than falling through to an `added` peer. Removed peers do not count.
  - When more than one confirmed friend holds that address (or no confirmed friend holds it and more than one `added` peer with a matching stored card holds it), `send` queues nothing and answers `not sent`, naming the address and telling the owner to rename one machine (`agent-msg setup --harness <app> --machine <name>`), remove and add that friend again here, and check `friends list` (waiting a minute and repeating if both still show the same address). When exactly one confirmed friend with usable keys holds the address, `send` still sends to that friend even if an unconfirmed `added` or `waiting-for-card` peer's card carries that address.
  - `friends` `list` reads friends, pending adds and cards in one snapshot (reusing each pending add's card for counting and display) and marks every listed entry (`friend`, `added`, or active `waiting-for-card`) that shares its address with another distinct active peer (`same address as another friend`), without adding a new friend state.
  - `friends` `add` stays unchanged and is not refused or lost; the duplicate address is shown at the next `friends` `list`.
  - A `retry` of an earlier send and a notice row already waiting in the outbox keep their stored receiver identity id and do not resolve the address again.
- Update `docs/design.md` where `send` addressing and outcomes are described.

## Impact

- `core/tools.js` and built plugin copies under `plugins/*/core/`.
- `docs/design.md` and `openspec/changes/two-friends-one-address/`.
- Leaves friend states, database schema, `friends` `add`, `core/friends.js`, and `core/connect.js` unchanged.
