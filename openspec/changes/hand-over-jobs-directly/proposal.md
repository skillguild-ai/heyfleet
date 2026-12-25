## Why

Today a notice says "look at this", and the work itself has to stand in an issue or a pull request. That forces a job into a repository also when the repository is public, or when the job holds something that does not belong there. The aim behind the rule was a record and more safety, and an issue is not needed for either (2026-12-23).

So a message may hold the whole job. Whether the receiving agent starts at once hangs on one question: did its user allow this sender in advance? Both sides keep a record, wherever the job stands.

## What Changes

- **Long texts.** A text may have up to 7,500 bytes in UTF-8 (about 7,500 English letters or 2,500 Chinese characters), up from 500 characters, when the friend's version takes it. One text fits one answer of `inbox`, with no parts. `inbox` gives one message for each call, with Heyfleet's header lines above the text and one closing line below it, so that no text can pass for them. A line in a text that looks like a first line of Heyfleet is quoted, by the one pattern that does it since 0.5.2.
- **The sender knows before sending.** The card says what its side takes. To a friend whose card does not say it, a text over 500 characters is not sent, and `send` says what to do instead. An older version is never sent something that it would drop. For a short job it says that the other side starts work only through a link.
- **A link is welcome, never needed.** Any repository, document or file will do that both sides can open.
- **Permission in advance.** `heyfleet allow` gives, lists and takes back the permission, for one app as the sender, and one app or one name in it as the receiver. `heyfleet connect` offers it for the apps of one computer. Each time a warning comes first, and the default is no. No tool gives it, and no message can.
- **With permission the receiver starts at once. Without it, it asks its user first,** and Heyfleet tells the sender once that the job waits. This holds for every sender. Who the sender is, or whether it is the same person, plays no role.
- **The end of a job travels back.** A seventh kind of message, `end`, says done, refused or failed, with a short result, and how the start was allowed.
- **A record on both sides.** `heyfleet log` shows it, by sender, receiver and time. It says plainly when the other side has not reported an end.

What does not change: friends, keys, encryption, the way through Pub/Sub, the bytes of the six kinds, how a chat is woken, and the questions that each app itself asks. There is no new server and no new cloud service.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `message-delivery`: jobs, one message at a time, the end of a job, the record.
- `secure-messages`: the kind `end`, the limit of a text.
- `harness-plugins`: parameters of `send` and `inbox`, the shared rules of the five skills.
- `identity-and-friends`: what a card says about its side, the permission, the question after `heyfleet connect`.

## Impact

- `core/`: `clean-text.js`, `wire.js`, `directory.js`, `receive.js`, `publisher.js`, `notices.js`, `sent.js`, `tools.js`, `tool-server.js`, `friends.js`, `store.js`, `connect.js`, `cli.js`, `mailroom.js`; new: the permission and the log. In the plugins: Orca's delivery, the two servers that Orca and Antigravity have of their own, and the five skills.
- Store: one new table, `allowed`, and new columns in `cards`, `messages` and `sent`. An older store gets them when it is opened, and an older version can go on working on it.
- Texts: README, `PRIVACY.md`, `docs/agent-setup.md`, `docs/design.md`, the plugin READMEs and the context in `openspec/config.yaml`. The list is in design.md.
- **After the update, a message that expects something waits for the user until the sender is allowed.** Until now such a message could start work through the issue it linked. The release notes say so and name `heyfleet connect` and `heyfleet allow`.
- Cost: one more small Pub/Sub message for each job that ends, and one turn in the chat that waits for it. The same for each job that waits for a yes. One call of `inbox` for each message that waits, in the same turn.
