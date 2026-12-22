## Why

The code is about to become public. Setup and every reader still take the fallback under an older key of `config.json` and an older option of `heyfleet setup`, from before the fallback had its present name. No identity folder in use can hold the older key any more, so this only adds code and words that a new reader has to understand.

## What Changes

- Every reader takes the fallback from `fallback` in `config.json` only, and `main` when that is absent or not a name. The older key is not read.
- `heyfleet setup` takes `--fallback` only. The older option is an unknown option: the command prints its usage, exits 2 and writes nothing.
- With one option left, two options cannot disagree, so that refusal goes.
- The routing answer for a notice that reached the fallback is called `fallback` in the code too.
- What the fallback does stays as it is: setup asks once, records it, keeps it on a later run, and `doctor` shows it.

Dropped: reading the older key once more to rewrite it. Nobody has a file that needs it.

## Impact

- `core/chats.js`, `core/notices.js`, `core/receive.js`, `core/mailroom.js`, `core/tools.js`, `core/tool-server.js`, `core/copilot-waker.js`, `core/setup.js`, `core/cli.js`, and the built copies under `plugins/*/core/`.
- `plugins/codex/scripts/config.js`, `plugins/codex/scripts/waker.js`, `plugins/orca/lib/waker.js`.
- `docs/design.md` and the plugin READMEs.
- No change to the wire format, the store's tables or the hook definitions.
