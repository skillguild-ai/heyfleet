## 1. Independent tests (red first)

- [ ] 1.1 Write the public interface and have a separate test author write the tests from the issue, this change and that interface, with no real timer: the look-up of the address, the press in Antigravity, the row that cannot open its chat, the switch
- [ ] 1.2 Run them and read the red failures before writing code

## 2. Implementation

- [ ] 2.1 The look-up of the app's current address from `hub_<port>.json`, and the link of a chat
- [ ] 2.2 The press in Antigravity: `panel_change` `open` gives the link, the page asks the app with `ui/open-link`, and a row that cannot open its chat says so, at the draw and at the press
- [ ] 2.3 `npm run build`, and the plugin copies

## 3. Checks

- [ ] 3.1 Run `npm test`, `npm run spec:validate`, and deliberate breaks of the new code in a scratch copy

## 4. Live check in the Antigravity app, with a test build

- [ ] 4.1 A press on a held row opens that chat
- [ ] 4.2 After Antigravity started again, on another port, a press opens that chat
- [ ] 4.3 A row whose chat cannot be opened says so, and nothing else changes
- [ ] 4.4 If the app hands the link to the web browser instead of opening the chat, the switch stays off and the maintainer is asked
- [ ] 4.5 Turn `PANEL_PRESS_ON.antigravity` on after 4.1 and 4.2; put the published release back

## 5. Documents

- [ ] 5.1 Update `docs/design.md` (the Antigravity row of the press, the live check with its date) and the README of the Antigravity plugin
- [ ] 5.2 Answer the review, then archive the change as the last commit
