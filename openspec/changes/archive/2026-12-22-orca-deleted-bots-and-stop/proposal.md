## Why

Two rules of the Orca plugin are missing in the specs and in the code (issue 147). When an Orca bot is deleted, the row of its named chat stays, so a notice to `<bot>/<chat>` is routed to a chat that nobody can reach, and never reaches the fallback. And when the Orca mailroom stops while it sends a notice as Orca mail, that send goes on without it: the mailroom does not end it and does not wait for the round before it gives up its lease and closes its store, as Codex and Copilot do since issue 103.

## What Changes

- Add a requirement to `harness-plugins`: the named chats of an Orca bot lose their names once the bot was missing from 21 good lists in a row (30 s apart, so at least 10 minutes), all asked for after the chat took its name. A list that fails counts for nothing.
- Add a requirement to `harness-plugins`: a stopping Orca mailroom starts no new delivery, ends the one under way, and waits for its round before it gives up the lease and closes the store, also when Orca or the worker has died.
- Describe both in the Orca part of `docs/design.md` and in `plugins/orca/README.md`.

The same issue repairs three things that need no change of a spec: the Claude Code hooks decode their input as one UTF-8 stream, `whoami` with a name is no longer marked as an error for an Orca chat that cannot be told (as in the other four harnesses), and a test holds the rule that the reopener ends its pass when a last check fails.

## Impact

- `plugins/orca/` (`lib/bots.js`, `lib/waker.js`, `lib/deliver.js`, `lib/orca-cli.js`, `bin/mailroom.js`, `bin/server.js`, `worker.mjs`, `README.md`) and `plugins/claude-code/bin/stdin.js`.
- `docs/design.md`.
- Does not touch `core/`, the other plugins or the database schema.
