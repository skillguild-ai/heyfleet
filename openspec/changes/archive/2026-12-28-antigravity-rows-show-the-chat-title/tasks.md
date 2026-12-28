## 1. Independent tests (red first)

- [x] 1.1 Write the public interface and have a separate test author write the tests from the issue, this change and that interface, with no real time: the reader of titles (a title, no file, another shape, a locked file, no row, an empty title, hidden characters, a long title, the file left unchanged), `panel_state` in Antigravity with and without titles, `friends` `mailboxes` without titles, the page with a title and with none, the other apps unchanged
- [x] 1.2 Run them and read the red failures before writing code

## 2. Implementation

- [x] 2.1 `core/antigravity-titles.js`: read the titles read-only, never throw
- [x] 2.2 `panel_state` gives a held row its title in Antigravity; the page shows it, or that none was found
- [x] 2.3 `npm run build`, and the plugin copies

## 3. Checks

- [x] 3.1 Run `npm test`, `npm run spec:validate`, and deliberate breaks of the new code in a scratch copy (2026-12-28: every break was caught; the full suite failed only in four timing tests of other parts, whose race is followed separately, and passed in the new tests)

## 4. Documents

- [x] 4.1 Update `docs/design.md` (the probes of 2026-12-28, the Antigravity row), `PRIVACY.md`, the README of the Antigravity plugin, and every other text that names the panel's rows

## 5. Live check in the Antigravity app, with a test build

- [x] 5.1 A held row shows the chat's title, as the app's sidebar shows it (2026-12-28, Antigravity 2.43.1; a title of 217 characters showed as its first 199 and "…")
- [x] 5.2 After the chat is renamed in the app, the next draw shows the new title (the draw that the panel's Refresh button makes; a page opened again from the sidebar keeps its last state)
- [x] 5.3 A row whose title is not found says so and shows the id: such a chat could not be made in the app (each chat takes its title from its first message, a blank rename is refused, an archived chat keeps its title), so this is checked by the tests only, not live
- [x] 5.4 Put the published release back and check the installed version (2026-12-28: the published 0.6.0, the same files as the release)
- [x] 5.5 Answer the review, then archive the change as the last commit
