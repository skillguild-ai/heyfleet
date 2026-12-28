## 1. Independent tests (red first)

- [ ] 1.1 Write the public interface and have a separate test author write the tests from the issue, this change and that interface, with no real time: the reader of titles (a title, no file, another shape, a locked file, no row, an empty title, hidden characters, a long title, the file left unchanged), `panel_state` in Antigravity with and without titles, `friends` `mailboxes` without titles, the page with a title and with none, the other apps unchanged
- [ ] 1.2 Run them and read the red failures before writing code

## 2. Implementation

- [ ] 2.1 `core/antigravity-titles.js`: read the titles read-only, never throw
- [ ] 2.2 `panel_state` gives a held row its title in Antigravity; the page shows it, or that none was found
- [ ] 2.3 `npm run build`, and the plugin copies

## 3. Checks

- [ ] 3.1 Run `npm test`, `npm run spec:validate`, and deliberate breaks of the new code in a scratch copy

## 4. Documents

- [ ] 4.1 Update `docs/design.md` (the probes of 2026-12-28, the Antigravity row), `PRIVACY.md`, the README of the Antigravity plugin, and every other text that names the panel's rows

## 5. Live check in the Antigravity app, with a test build

- [ ] 5.1 A held row shows the chat's title, as the app's sidebar shows it
- [ ] 5.2 After the chat is renamed in the app, the next draw shows the new title
- [ ] 5.3 A row whose title is not found says so and shows the id
- [ ] 5.4 Put the published release back and check the installed version
- [ ] 5.5 Answer the review, then archive the change as the last commit
