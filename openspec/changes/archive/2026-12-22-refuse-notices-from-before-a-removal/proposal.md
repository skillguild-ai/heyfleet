## Why

A notice written by a friend before the owner removed that friend and arriving after the owner re-added them is currently stored in `messages` and logged as `stored` in `core/receive.js`, yet `core/notices.js` hides it (`m.created > f.removed_at`). Also, when a peer's clock runs ahead, a notice stored before removal could reappear after a re-add. Refusing pre-removal notices after a new add as `stale` at commit and promotion and marking stored unread notices of a removed peer out of `unread` at removal aligns notices with `hello`, `accept`, and `rotate` (issue 145).

## What Changes

- Extend `identity-and-friends` requirement "Remove a friend" to specify that after a new add, a notice created at or before the removal (by the times the two sides signed and recorded) is refused as `stale` on arrival and when promoted from `pending` (while the peer stays removed, notices are refused as `not-friends`), and notices already stored before the removal stay hidden.
- Update `docs/design.md` ("Friend states") for clock skew on arriving notices, `removeFriend` taking stored unread notices out of `unread`, and `stale` vs `not-friends`.
- Enforce the `created <= removed_at` stale refusal for notices in `core/receive.js` (`commitNotice` and `promoteNotices`) and mark stored unread notices of a removed peer `read` in `core/friends.js` (`removeFriend`).

## Impact

- `openspec/changes/refuse-notices-from-before-a-removal/` (`proposal.md`, `tasks.md`, `specs/identity-and-friends/spec.md`).
- `docs/design.md` ("Friend states").
- `core/receive.js`, `core/friends.js`, and built copies under `plugins/*/core/`.
- Does not change wire format, `core/notices.js`, or removal semantics for current friends.
