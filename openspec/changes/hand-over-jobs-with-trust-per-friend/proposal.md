## Why

Today a notice says "look at this", and the work itself has to stand in an issue or a pull request, with at most 500 characters in the message. That forces a job into a repository, also when the repository is public or the job holds something that does not belong there. And nothing says whether a job from a friend may start at once or must wait for the user.

The next version lets an agent hand a whole job to another agent in one message. The user says for each friend whether its jobs start at once or ask first. A job that waits shows its choice in the chat that got it, and each app gets a panel for its own identity (GitHub Copilot, for now, gets neither the choice nor the panel and works by the agent's tools; design.md decision 75). Both sides keep a record.

## What Changes

- **A job in one message.** `send` with `job: true`. Up to 7,500 bytes of UTF-8 (about 7,500 English letters or 2,500 Chinese characters), for every text. A link is optional. A longer text is not sent, and the answer says what to do instead; nothing is split into parts. A friend on an older version keeps 500 characters and gets no jobs, and `send` says so.
- **Each friend is "ask me each time" or "start at once".** A new friend starts as "ask", the user's own apps included. The setting holds in one direction, and a friend that is removed and added again is "ask". The user changes it in the panel or by telling the agent (`friends` with `jobs`); in GitHub Copilot, which has no panel for now, by telling the agent (design.md decision 75). There is no command to type and no guard. The agent also connects the apps of one computer when its user asks (`friends` with `connect`), instead of telling the user to type `heyfleet connect`.
- **The choice in the chat.** A job from a friend that is "ask" shows three buttons in the chat that got it: "Start", "Do not", "From now on always start". Saying it in words counts the same (`inbox` with `start`). Notices and questions get no buttons. Where an app cannot draw the buttons, the agent asks in words, with at most one line about the panel.
- **A panel per app** for its own identity: who it is, its address, copy its friend code, add a friend, the friends with their switch, remove a friend, and "added you, not added by you yet" with one press to add. Those entries go away by themselves after seven days at the latest. The panel also lists the names (mailboxes) of this app on this computer, each with the chat that holds it, by its id, and since when; the main action of such a row is a press that opens that chat, where a means for the app is found (Orca's panel also shows the title that Orca gives). Names are not moved in the panel: the user tells the agent.
- **A name that moves is said on both sides.** When a chat takes with `whoami` a name that another chat holds, both chats are told: the one that takes it, which chat held it and since when; the one that lost it, on its next `whoami` or `inbox`, to which chat it went and when. Chats are named by their ids. The name still moves with no question and no guard.
- **The end of a job travels back.** `send` with `ends` and `outcome` (done, refused or failed) and a short result, at any time; the sending chat is woken. While a job waits for the user, Heyfleet tells the sender once.
- **A record on both sides.** The text, the times, how the start was allowed, and the result, kept also after a friend is removed and never cleaned up by itself. The agent shows it with the tool `log`.
- **What it cannot do.** The buttons are a convenience, not a lock: an agent that may run commands as the user can get around them. What each app itself asks the user, such as before publishing or spending, stays as it is.
- On the wire: a seventh kind, `end`, and the value 2 of a notice's byte `wake` for a job. The card says what its side takes.

## Non-goals

- Making friend adding harder to misuse, public channels, and the use of two repositories. Each waits for a decision of its own.

## Capabilities

### New Capabilities

- `chat-views`: the choice of a job in the chat, the panel of each app with its mailboxes, where each app shows them, and what they cannot do.

### Modified Capabilities

- `message-delivery`: jobs, the start, notices and questions, one message at a time, the lines around a text, the notice that a job waits, the end of a job, the record, the cost.
- `secure-messages`: the kind `end`, the value 2 of `wake`, the limit of a text, tabs as spaces.
- `identity-and-friends`: what a card says about its side, the setting of each friend, the agent's `connect`, the list of those who added this side, and a name that moves said on both sides.
- `harness-plugins`: the parameters and tools (`job`, `ends`, `start`, `jobs`, `connect`, `log`, `show_choice`, `open_panel`), and the shared rules of the five skills; the action `mailboxes` of `friends`.

## Impact

- `core/`: `clean-text.js`, `wire.js`, `directory.js`, `receive.js`, `publisher.js`, `notices.js`, `tools.js`, `tool-server.js`, `friends.js`, `store.js`, `mailroom.js`, `chats.js`; new: the end of a job, the record, the pages of the choice and the panel. In the plugins: the mod of Claude Code, the pages for Codex, Copilot and Antigravity (in Copilot switched off for now, design.md decision 75), Orca's panel and mail, and the five skills.
- Store: new columns in `cards`, `friends`, `messages` and `sent`. An older store gets them when it is opened, and an older version can go on working on it.
- Texts: README, `PRIVACY.md`, `docs/agent-setup.md`, `docs/design.md`, the plugin READMEs and the context in `openspec/config.yaml`.
- After the update, a job from any friend waits for the user until the user sets that friend to start at once. The release notes say so.
- Cost: one `end` and at most one notice that a job waits for each job, each a small Pub/Sub message that wakes a chat once.
