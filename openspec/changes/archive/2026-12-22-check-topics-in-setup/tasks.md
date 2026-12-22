## 1. Spec and docs

- [x] 1.1 Create `openspec/changes/check-topics-in-setup/` with `proposal.md`, `tasks.md`, and `specs/identity-and-friends/spec.md`
- [x] 1.2 Update the Setup section of root `README.md` to name the two topics as a precondition
- [x] 1.3 Update `docs/design.md` sentences on topics, `topics.get`, and setup Phase 1

## 2. Independent tests (red first)

- [x] 2.1 Write public interface (`interface.md`) and have a separate test author write offline tests covering `getTopic`, missing topic(s) (default and custom), 403 permission denied (fresh and repeat setup), other Pub/Sub errors, zero writes on refusal, and no owner account name in new output
- [x] 2.2 Run the new tests and confirm clean red failures before writing production code

## 3. Implementation and build

- [x] 3.1 Add `getTopic(topic)` to `core/pubsub.js`
- [x] 3.2 Check both configured topics in Phase 1 of `core/setup.js` and surface 403 notes in `core/cli.js`
- [x] 3.3 Run `npm run build` and verify affected unit tests and `npm run spec:validate` pass

## 4. Mutation check and review prep

- [x] 4.1 Run hand mutation checks in a scratch copy (at least four meaningful breaks) and verify each is caught by tests
- [x] 4.2 Archive `openspec/changes/check-topics-in-setup/` as the last commit after review
