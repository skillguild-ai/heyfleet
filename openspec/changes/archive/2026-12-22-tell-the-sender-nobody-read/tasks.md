## 1. Independent tests (red first)

- [x] 1.1 Write the public interface and have a separate test author write the tests
- [x] 1.2 Run them and read the red failures before writing code

## 2. Implementation

- [x] 2.1 The kind `read` on the wire, its publishing and its checks on arrival
- [x] 2.2 Queue it in the transaction that marks a notice read, at `inbox` and at Orca's delivery
- [x] 2.3 The list of sent notices, the time to be read, and the answer of `send`
- [x] 2.4 The report: after an empty pull that counts, once, to the chat that waits
- [x] 2.5 The upgrade of an older store; version 0.4.0; `npm run build`

## 3. Documents and checks

- [x] 3.1 Update `docs/design.md`, the README and the five skills
- [x] 3.2 Run the published 0.3.0 against a `read` and against a store of this version
- [x] 3.3 Run the affected tests, `npm run spec:validate`, and at least eight deliberate breaks in a scratch copy
- [x] 3.4 Answer the review, then archive `openspec/changes/tell-the-sender-nobody-read/` as the last commit
