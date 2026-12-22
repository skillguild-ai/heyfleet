## 1. Independent tests (red first)

- [x] 1.1 Write the public interface and have a separate test author write tests for aborting in-flight pulls on stop/lease loss and parallel worker stop
- [x] 1.2 Run them and read the red failures before writing code

## 2. Implementation

- [x] 2.1 Accept an optional `AbortSignal` on `pubsub.pull` (`core/pubsub.js`) and abort in-flight pull requests and retry waits without touching `publish` or `acknowledge`
- [x] 2.2 Pass the mailroom's `AbortSignal` through `core/receive.js`, `core/directory.js` and `core/mailroom.js` so stop and lease loss end both pulls quietly, then run `npm run build`
- [x] 2.3 Stop the reopener pass and the mailroom child at the same time in `plugins/orca/worker.mjs` (keeping both 6 s `SIGKILL` limits)

## 3. Documents and checks

- [x] 3.1 Update `docs/design.md` and `plugins/orca/README.md`
- [x] 3.2 Run the affected tests, `npm run spec:validate`, and five deliberate breaks in a scratch copy
- [x] 3.3 Answer the review, then archive `openspec/changes/end-the-pull-on-stop/` as the last commit
