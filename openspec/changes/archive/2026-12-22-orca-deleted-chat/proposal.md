## Why

A notice to a named chat of an Orca bot, such as `kb/review`, whose chat was deleted in Orca is seen by nobody. Orca refuses the mail, and the notice stays unread "for the bot's inbox action". But the row of the deleted chat keeps the name, so the routing still picks that chat, and only that chat could read the notice. It waits there until it expires.

## What Changes

- Add a requirement to `harness-plugins`: when Orca refuses a mail to a named chat, and a good list of that bot's chats does not have the chat any more, neither open nor closed, the name is given up. The notice then goes the usual way, to the bot's Home Chat.
- A closed chat keeps its name and its notices. A list that fails, that does not have the bot's Home Chat (an empty one, for example) or that cannot be read changes nothing.
- The scenarios on a refused Orca mail say where the notice waits.

The refusal itself does not say it: Orca answers with a general error code. The list is asked for with `orca bot chats --bot <id> --all --json`. Without `--all` the command hides closed chats, as its help says, so a closed chat would look deleted. A bot has a Home Chat, so a list without it is not the whole list and does not count.

## Impact

- `plugins/orca/` (`lib/bots.js`, `lib/waker.js`, `bin/mailroom.js`, `README.md`) and `docs/design.md`.
- Does not touch `core/`, the other plugins or the database schema.
