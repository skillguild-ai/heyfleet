## 1. Spec

- [x] 1.1 Create this change folder from the owner's decision of 2027-01-02, and run `npm run spec:validate`

## 2. Independent tests (red first)

- [x] 2.1 A separate test author writes the tests from the spec and the public interface, with no real time: `inbox` and `show_choice` in Orca chats of Antigravity and of another agent, of Claude Code and Codex, and with no clear answer from Orca; a yes and a no in words after that; `choice_state` and `choice_press` still refused; the list of tools unchanged; the worst-case size of the words line in Orca
- [x] 2.2 Run them and read the red failures before the code goes in

## 3. Implementation, build and checks

- [x] 3.1 `core/tools.js`: `inbox` and `show_choice` take whether the calling chat draws the choice; `plugins/orca/bin/server.js` asks Orca for the chat's agent for them
- [x] 3.2 `npm run build`, and the plugin copies
- [x] 3.3 `npm test`, `npm run spec:validate`, and deliberate breaks of the new logic in a scratch copy, each caught by a test
- [x] 3.4 `docs/design.md`: the Orca row of the table of the choice, and the decision of 2027-01-02, whose open question this settles; the Orca row of the README's table of the choice, and the Jobs line of the Orca README

## 4. Archive

- [x] 4.1 Archive this change in the pull request that finishes it, before its review round
