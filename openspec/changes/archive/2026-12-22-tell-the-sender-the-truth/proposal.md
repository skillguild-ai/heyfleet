## Why

An audit on 2026-12-22 found cases where `send` and the report "nobody read your notice" tell the sender something that is not so:

- A notice past its end was still published after a late retry or a late drain. The receiver drops it, and the answer said that the other app tries to wake the chat now.
- `send` named the chat that is told by its stored name, also when no chat holds that name. The report then went to the fallback's chat, or to nobody.
- A retry of a notice that was read or reported said nothing about it. After a first `read` it still said that the receiver had reported none.
- The report said that the notice still waits there and that sending it again does not help. When the receiver has removed this side, or has not confirmed its new keys, the notice was dropped, and a new one after that is settled is what helps.
- A notice that waited in the outbox when its friend was removed went out after a new add, and was in no list.

## What Changes

- `send` and the mailroom do not publish a notice past its end, nor one written before its receiver was removed. The answer says why, and advises no retry that cannot work. A `retry` of such a notice, or of one that was read, is answered at once and queues nothing.
- The line on being told names the chat that the routing picks now, or says that there is none, and is true for a notice that was read, reported or is no longer listed.
- The report and the five skills give both possible reasons and say what helps in each.

## Impact

- `core/publisher.js`, `core/sent.js`, `core/friends.js`, `core/tools.js` and the copies in the plugins; one item in each of the five skills; `docs/design.md`.
- No change to the wire format, the store or the tools' parameters.

A removal marks every notice in the outbox that this side wrote to that friend, the waiting ones and the finished ones, in its own transaction. The mark, and not a comparison of times, says what was written before the removal: both happen in one store, so their order is known, and a clock that is set back changes nothing. Because finished rows are marked too, the mark also stops a `retry` of a notice that had failed before the removal, which cancelling only the waiting rows would not. What arrives from the other side is still compared by the signed times.
