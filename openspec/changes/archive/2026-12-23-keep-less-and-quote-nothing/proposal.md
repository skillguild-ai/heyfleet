## Why

While the privacy page was checked against the code on 2026-12-23, two places were found that keep or write more than they need to. A friend request from an app that the user did not add stays in `store.db` after it ran out, until the next such request comes, and with no later request for good. And when `config.json` is damaged, a program that starts prints the error of `JSON.parse` as it is, which quotes about 20 characters around the fault: a piece of the Google account or of the project ID can land in the log of the app.

## What Changes

- Each round of the mailroom deletes the kept friend requests that ran out, as it does with the other rows that ran out. A request that has not run out stays.
- A program that cannot start because of a damaged `config.json` says that `config.json` is damaged and names `heyfleet doctor`. It uses the words that the mailroom has for it already, and quotes nothing of the file.
- A damaged `identity.json` is named in the same way, at the start and in the answer of `whoami`. Until now both held the whole path of the file, with the name of the user's home folder.

## Impact

- `core/friends.js`, `core/receive.js`, `core/pubsub.js`, `core/problems.js`, `core/tool-server.js` and the built copies under `plugins/*/core/`; the entry points of the tool servers and mailrooms in the plugins.
- `docs/design.md`, `PRIVACY.md`.
- Looked at and left as they are, because they catch the error and quote nothing: `readFallback` (`core/chats.js`), `readConfig` (`core/setup.js`, `core/rotate.js`), the comparison with the settings before (`core/setup.js`), `checkConfig` in the answers of the tools (`core/tools.js`), and the plugins' hooks, which read the file only through `readFallback`.
- No change to the wire format, the store's tables or the answers of the tools.
