## Why

A code-against-spec check (issue 146) found several places where `setup`, `rotate`, `connect`, `friends`, and `inbox` either acted on stale config or did not report what really happened:

- `core/rotate.js` passed fixed topic names from Phase 1 to `publishCard`, `cardFresh`, and `createPublisher`, so a topic change during rotation was ignored and waiting notices could go to the old topic; and when draining the outbox stopped after the new card was already published, `rotate` reported `card: 'pending'` and claimed publishing the new card failed.
- `core/rotate.js` and `core/connect.js` did not validate `config.project` with setup's standard project ID check (`validProject`).
- `core/tools.js` `friends` `list` showed `(no card yet)` for a `waiting-for-card` pending add even after the card with that exact code had arrived; `friends` `add` answered `queued` when the pending add was cancelled by `remove` while waiting; and `inbox` called `identityOf` a second time outside its read transaction.
- `core/setup.js` accepted `--robot ""` (or whitespace) in Phase 1, and when a live mailroom published a card while a second setup waited, `setup` did not count `card` as a change and `core/cli.js` printed present tense `"the running mailroom publishes it"`.

## What Changes

- Extend `identity-and-friends` ("Custom Pub/Sub topic names") so `rotate` also re-reads `config.json` via `topicsReader` for both the card (`publishCard` and `cardFresh`) and outgoing messages, never publishing to an old topic after a change.
- Extend `identity-and-friends` ("Friend states shown to the owner") so a `waiting-for-card` entry in `friends` `list` shows the address and account of a stored card with that exact code (never a card for another code of the same identity), while its state stays `waiting-for-card`.
- Extend `identity-and-friends` ("Remove a friend") so an in-flight `friends` `add` cancelled while waiting returns status `cancelled` with one plain sentence naming the removed peer.
- Extend `identity-and-friends` ("Connect every identity on one machine") so an identity with an invalid Google Cloud project ID in `config.json` is left out like a broken setup, with that reason and no account name or key.
- Extend `harness-plugins` ("Setup and doctor") so `rotate` checks the Google Cloud project ID with setup's rule before making new keys, and reports the three post-rotation outcomes truthfully, decided by card confirmation and pending rotate notices: card publish not confirmed (exit 1, `card: 'pending'`, never saying to rotate again), card published with pending rotate notices (exit 0, one note with pending count, reason when any, and any config/restart prerequisite before the mailroom sends them), and card published with zero pending notices (exit 0, no note).
- Update `docs/design.md` for these behaviours and for the existing-spec repairs (`setup` counting a mailroom-published card as a change with past-tense wording, refusing empty/blank `--robot`, and `inbox` reading chat identity in the same transaction).

## Impact

- `core/setup.js`, `core/rotate.js`, `core/connect.js`, `core/tools.js`, `core/cli.js`, and built plugin copies under `plugins/*/core/`.
- `docs/design.md` and `openspec/changes/say-what-really-happened/`.
- Leaves the five plugin `SKILL.md` files untouched (none lists the answers of `friends` `add`).
