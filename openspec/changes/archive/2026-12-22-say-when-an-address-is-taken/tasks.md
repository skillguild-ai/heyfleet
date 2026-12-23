## 1. Spec and design

- [x] 1.1 Create `openspec/changes/say-when-an-address-is-taken/`
- [x] 1.2 Update `docs/design.md` and the README

## 2. Independent tests (red first)

- [x] 2.1 Another author writes the tests from the spec and the public interface
- [x] 2.2 Run them and read the red failures before the code

## 3. Implementation, build and checks

- [x] 3.1 `core/directory.js`, `core/setup.js`, `core/cli.js`; `npm run build`
- [x] 3.2 Affected tests and `npm run spec:validate`
- [x] 3.3 At least four deliberate breaks in a scratch copy, each caught

## 4. Review and archive

- [x] 4.1 Answer the review: tests by the other author, red first, then the repairs
- [x] 4.2 Archive the change as the last commit
