## 1. Independent tests (red first)

- [x] 1.1 Write the public interface and have a separate test author write tests for the five points of issue 147
- [x] 1.2 Run them and read the red failures before writing code

## 2. Implementation

- [x] 2.1 Decode the input of the Claude Code hooks as one UTF-8 stream (`plugins/claude-code/bin/stdin.js`)
- [x] 2.2 Count good lists of Orca's bots in the running mailroom, and drop the named chats of a bot that is really gone (`plugins/orca/lib/bots.js`, `bin/mailroom.js`)
- [x] 2.3 End the delivery under way and wait for the round when the Orca mailroom stops (`plugins/orca/lib/waker.js`, `lib/deliver.js`, `lib/orca-cli.js`, `bin/mailroom.js`, `worker.mjs`)
- [x] 2.4 `whoami` with a name is an error for a worker only (`plugins/orca/bin/server.js`)

## 3. Documents and checks

- [x] 3.1 Update `docs/design.md` and `plugins/orca/README.md`
- [x] 3.2 Run the affected tests, `npm run spec:validate` and a hand mutation check in scratch copies
- [x] 3.3 Answer the review, then archive `openspec/changes/orca-deleted-bots-and-stop/` as the last commit
