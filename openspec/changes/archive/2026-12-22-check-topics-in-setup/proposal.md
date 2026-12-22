## Why

`agent-msg setup` promises to check everything before it writes anything, but its first phase checks only subscriptions and never checks whether the two Pub/Sub topics exist (issue 138). On a new Google Cloud project without the `messages` or `directory` topic, setup writes `identity.json`, `config.json`, and `store.db` before failing at the inbox step.

## What Changes

- Extend `identity-and-friends` requirement "One identity per person, machine and harness, made by the owner" so setup checks both configured Pub/Sub topics before writing anything: stopping with nothing written and printing the `gcloud pubsub topics create` command for each missing topic (with 31-day retention for the directory topic), continuing with a one-line note when Google answers 403 (`pubsub.topics.get` denied), and failing on other Pub/Sub errors as for subscriptions.
- Add `getTopic(topic)` to `core/pubsub.js`, check both configured topics in Phase 1 of `core/setup.js` using the owner's account, and print unchecked-topic notes in `core/cli.js` without printing the owner's account name in any new place.
- Document the two-topic precondition in the Setup section of the root `README.md` and update `docs/design.md` to match.

## Impact

- `core/pubsub.js`, `core/setup.js`, `core/cli.js`, and built plugin copies under `plugins/*/core/`.
- `README.md` (Setup section), `docs/design.md`, and `openspec/changes/check-topics-in-setup/`.
- Does not change `doctor`, topic creation policy (setup still never creates topics), or files owned by issue 139.
