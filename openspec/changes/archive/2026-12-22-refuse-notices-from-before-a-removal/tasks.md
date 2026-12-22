## 1. Spec and design

- [x] 1.1 Create `openspec/changes/refuse-notices-from-before-a-removal/` with `proposal.md`, `tasks.md`, and `specs/identity-and-friends/spec.md`
- [x] 1.2 Update `docs/design.md` ("Friend states") for pre-removal notices, clock skew, and stored unread notices on removal

## 2. Independent tests (red first)

- [x] 2.1 Have a separate test author write tests for pre-removal notice refusal at commit and promotion and stored clock-ahead notices after removal and re-add
- [x] 2.2 Run the new tests and observe clean red failures before writing production code

## 3. Implementation and verification

- [x] 3.1 Refuse notices with `created <= removed_at` as `stale` in `core/receive.js` (`commitNotice` and `promoteNotices`) and mark stored unread notices `read` in `core/friends.js` (`removeFriend`)
- [x] 3.2 Run `npm run build` and verify tests and `npm run spec:validate` pass
- [x] 3.3 Archive `openspec/changes/refuse-notices-from-before-a-removal/` as the last commit after review
