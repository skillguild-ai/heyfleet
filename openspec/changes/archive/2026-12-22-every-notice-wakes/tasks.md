## 1. Independent tests (red first)

- [x] 1.1 Write the public interface and have a separate test author write the tests, and change the old ones that say a notice can be quiet
- [x] 1.2 Run them and read the red failures before writing code

## 2. Implementation

- [x] 2.1 `fyi` in `send`, in the outbox, in the notice that `inbox` gives and in the wrapped text; the byte on the wire keeps its place and gets its new meaning
- [x] 2.2 Every unread notice wakes: take the wake-on switch out of `core/notices.js` and the wakers of the five plugins
- [x] 2.3 The answer of `send` for each app; version 0.3.0; `npm run build`

## 3. Documents and checks

- [x] 3.1 The five skills with the shared table, the READMEs and `docs/design.md`
- [x] 3.2 Run the affected tests, `npm run spec:validate`, and at least six deliberate breaks in a scratch copy
- [x] 3.3 Answer the review, then archive `openspec/changes/every-notice-wakes/` as the last commit
