Each numbered step is one pull request with one review. In each, the tests come first, from another author than the code, and are seen to fail for the expected reason. Each step that touches `core/` runs `npm run build` and `npm run spec:validate`.

Order: steps 1, 2 and 3 can run side by side. Step 4 needs step 2. Step 5 needs steps 2, 3 and 4. Step 6 needs step 4 and can run beside step 5. Step 7 comes last. **No release between the merge of step 2 and the merge of step 6**: until then the command, the tools and the skills do not say the same.

## 1. Try the limits in the live apps (no product code)

- [ ] 1.1 A throwaway tool server that answers with a known number of bytes and a mark at the end, in English and in Chinese
- [ ] 1.2 The six tries of design.md, "Still to try in the live apps", one chat turn each; take the tool out again afterwards
- [ ] 1.3 Write each result with its date into design.md; if 9,500 bytes do not come whole everywhere, correct the numbers there and in the spec

## 2. Long texts

- [ ] 2.1 Tests: the scenarios of "Plain, short text only", "A text comes whole or in parts" and "A card says what its side takes", with Chinese text and characters of 4 bytes
- [ ] 2.2 `takes` on the card with the word `long`, its column in `cards`, and its place in the record of the last published card
- [ ] 2.3 The limit by friend in `send`, with its two refusals, and 20,000 on the receiving side
- [ ] 2.4 `inbox` by size, with `id` and `part`; the id in the first line
- [ ] 2.5 Run the published 0.5.1 against the new card and against a store of this version

## 3. The permission

- [ ] 3.1 Tests: the scenarios of "Permission in advance is the user's" and "Connect offers the permission"; the guard with and without a terminal and with each mark of an agent
- [ ] 3.2 The table `allowed`, its lookup by name, and its end when the friend is removed
- [ ] 3.3 `heyfleet allow`: list, give with the warning, take back
- [ ] 3.4 The question after `heyfleet connect`, the line without a terminal, the line in the answer to a friend added, and the list in `heyfleet doctor`

## 4. The end of a job and what is recorded

- [ ] 4.1 Tests: the scenarios of "The end of a job travels back" and of the wire format, with a byte fixture for `end` written from the table in design.md
- [ ] 4.2 The kind `end` on the wire, its publishing for up to 7 days, its checks on arrival, and the word `end` in `takes`
- [ ] 4.3 The new columns in `messages` and `sent`; removing a friend marks the rows in `sent` and deletes none
- [ ] 4.4 `send` with `ends` and `outcome`, and the notice to an older version
- [ ] 4.5 The end as an unread message for the chat that waits
- [ ] 4.6 Run the published 0.5.1 against an `end` and against a store of this version

## 5. What the agents are told

- [ ] 5.1 Tests: the scenarios of "A job starts at once only with permission in advance" and "A skill that teaches the habit", also for Orca mail
- [ ] 5.2 The lines of a job in `inbox` and in Orca's mail, `yes`, and the start in the job's row
- [ ] 5.3 The five skills and the tool descriptions, also in the servers of Orca and Antigravity
- [ ] 5.4 README, plugin READMEs and `docs/agent-setup.md`, by the list in design.md
- [ ] 5.5 Read all public texts once for a place that trusts a sender because it is the same person

## 6. The record

- [ ] 6.1 Tests: the scenarios of "Both sides keep a record", with a store from 0.5.1
- [ ] 6.2 `heyfleet log` with its filters and with an id; its part in the README
- [ ] 6.3 `PRIVACY.md`: what is kept, where, for how long and how to delete it. It needs the change that brings this file

## 7. Close the change

- [ ] 7.1 Live: one job from one app to another, allowed in advance; one that waits for a yes; one ended as refused; one of 20,000 Chinese characters; then `heyfleet log` on both sides
- [ ] 7.2 `docs/design.md` and the context in `openspec/config.yaml`
- [ ] 7.3 Compare the changed requirements with the main specs, because other changes can have touched them since; then archive the change as the last commit
- [ ] 7.4 The release notes: quit and open the apps after the update, run `heyfleet connect` or `heyfleet allow`, and what waits for a yes until then
