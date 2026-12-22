## Why

On 2026-12-22 a chat in Orca sent a notice to a Claude Code chat on another Mac and waited for the answer. The answer came 50 seconds later with wake off, because the answering agent had left `wake` out. Orca tells nobody of such a notice. One screen said "sent", the other showed nothing: each part did what it should, and for the user it was broken.

The switch `wake` mixes two questions: does the receiver hear of the notice now, and is something expected of it. The user wants the first to be always yes (2026-12-22). The second belongs into the notice, where the receiver can read it.

## What Changes

- Every notice wakes its receiver, in all five apps, as soon as that app can. There is no quiet notice any more. The hint at the next turn stays as the way out when a wake did not work.
- **BREAKING**: `send` has no `wake`. A call that still gives it gets no error, and the value counts for nothing.
- `send` has `fyi` instead (default false). With `fyi: true` the receiver is woken all the same, and a line at the top of the notice says that the sender expects nothing back and that it does not answer. This also keeps two chats from waking each other for ever: an answer that closes a matter goes out with `fyi: true`.
- The answer of `send` says what the receiving app does now, for an idle chat and for one in a turn, and what happens when the chat cannot be woken. The five skills carry the same table for all five apps.

## Impact

- The wire format, the database and its version stay. The byte that said "wake" now says "the sender expects something" (1) or "for information" (0). A new version wakes for both. An older receiver stays quiet at 0, and a notice that an older sender sent with wake off shows here as one for information. So both sides should update; the release notes say it.
- Unread notices that an older version stored as quiet are told once after the update.
- During an update a new tool server can share the outbox with an older mailroom that still runs. So each outbox row carries the old key `wake` too, as the opposite of `fyi`; the older mailroom then sends the right byte.
- Cost: each wake is one turn in the receiving chat. Several notices that wait for one chat come with one wake; in Orca each is one mail.
- `core/` (`notices.js`, `tools.js`, `tool-server.js`, `publisher.js`, `copilot-waker.js`, comments in `wire.js`), the wakers of the plugins, the five skills, the READMEs and `docs/design.md`. Version 0.3.0.

Dropped: an answer that takes over the wake of the notice it answers. It mends this one case and keeps the switch that made it.
