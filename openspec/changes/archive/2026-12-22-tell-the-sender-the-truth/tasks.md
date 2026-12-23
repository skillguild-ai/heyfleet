## 1. Spec

- [x] 1.1 Proposal and delta specs for `message-delivery` and `identity-and-friends`

## 2. Tests first, by another author

- [x] 2.1 Tests for the five points, written from the spec and the public interface; seen red before the code
- [x] 2.2 Tests that held the old answers changed, each with its reason

## 3. Code and texts

- [x] 3.1 The publisher refuses a notice past its end, and one written before its receiver was removed
- [x] 3.2 The line on being told, and the answers of `send` for a notice that cannot go out any more
- [x] 3.3 The text of the report, and the item in the five skills
- [x] 3.4 `docs/design.md`

## 4. Check

- [x] 4.1 Deliberate breaks in a scratch copy, each caught by a test
- [x] 4.2 Review answered: a removal marks our notices instead of comparing times, a retry that cannot work or was read queues nothing, the check and the attempt are one transaction, and the chat named comes from the routing itself
- [x] 4.3 Change archived
