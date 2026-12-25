Each numbered step is one pull request with one review. In each, the tests come first, from another author than the code, and are seen to fail for the expected reason. Each step that touches `core/` runs `npm run build` and `npm run spec:validate`. Each step corrects `PRIVACY.md` for what it makes true.

Order: steps 1, 2 and 3 can run side by side. Step 2 takes the numbers of design.md as constants in one place (`core/limits.js`); step 1 is done before a release and corrects them if it must. Step 4 needs step 2. Step 5 needs steps 2, 3 and 4. Step 6 needs step 4 and can run beside step 5. Step 7 comes last. Main can be released after each merge: until step 5 no agent is told to start a job, no app says that it takes jobs, and `heyfleet connect` asks nothing new.

## 1. Try the limits in the live apps (no product code)

- [ ] 1.1 A throwaway tool server that answers with a known number of bytes and a mark at the end, in English and in Chinese, with many line breaks, quotes and backslashes in the text
- [ ] 1.2 The six tries of design.md, "Still to try in the live apps", one chat turn each; take the tool out again afterwards
- [ ] 1.3 Write each result with its date into design.md; if a worst-case answer for 7,500 bytes does not come whole everywhere, correct the limit, or how it is counted, there and in the spec

## 2. Long texts, one message at a time

- [x] 2.1 Tests: the scenarios of "Plain, short text only" for a notice, "Heyfleet's lines stand above the text" for a notice and Orca mail, "One message at a time" without the list of open jobs, and "A card says what its side takes", with Chinese text and characters of 4 bytes
- [x] 2.2 `takes` on the card with the word `long`, its column in `cards`, and its place in the record of the last published card
- [x] 2.3 The limit by friend in `send`, with its two refusals, and 7,500 UTF-8 bytes on both sides; the new limit in the tool descriptions, the five skills and the README
- [x] 2.4 `inbox` with one message and `id`, the lines above the text, also in Orca's mail, each first line with `[heyfleet notice` or `[heyfleet report` as now; the quoting with the pattern that is there (`FIRST_LINE`); the limit from step 1
- [x] 2.5 What an answer left unread is announced again after 5 minutes, in Claude Code, Codex, Antigravity and Copilot
- [x] 2.6 Run the published 0.5.2 against the new card and against a store of this version
- [x] 2.7 Drop parts: one limit of 7,500 UTF-8 bytes on both sides, no `part` in `inbox`, worst-case answer under 10,240 bytes

## 3. The permission

- [x] 3.1 Tests: the scenarios of "Permission in advance is the user's"; the guard with and without a terminal and with each mark of an agent
- [x] 3.2 The table `allowed`, its lookup by name, and its end when the friend is removed
- [x] 3.3 `heyfleet allow`: list, give with the warning, take back. It works; the README and the help of the command name it with step 5
- [x] 3.4 Run the published 0.5.2 against a store of this version, with a friend removed there and added again

## 4. The end of a job and what is recorded

- [ ] 4.1 Tests: the scenarios of "The end of a job travels back" and of the wire format, with a byte fixture for `end` written from the table in design.md
- [ ] 4.2 The kind `end` on the wire, its publishing for up to 7 days, and its checks on arrival. The card does not say `jobs` yet
- [ ] 4.3 The new columns in `messages` and `sent`; removing a friend marks its rows and deletes none
- [ ] 4.4 `send` with `ends` and `outcome`, its refusals, and the notice to an older version
- [ ] 4.5 The end as an unread message for the chat that waits, with Heyfleet's lines above the result, and the result quoted as every text
- [ ] 4.6 Run the published 0.5.2 against an `end` and against a store of this version

## 5. What the agents are told

- [ ] 5.1 Tests: the scenarios of "A job starts at once only with permission in advance", "Heyfleet's lines stand above the text" for a job, "Connect offers the permission" and "A skill that teaches the habit", also for Orca mail; the list of open jobs
- [ ] 5.2 The lines of a job by its record, in `inbox` and in Orca's mail, `yes`, the start in the job's row, and the list of open jobs
- [ ] 5.3 The question after `heyfleet connect`, the line without a terminal, and the line in the answer to a friend added
- [ ] 5.4 The word `jobs` on the card, and the line in the answer of `send` for a friend without it
- [ ] 5.5 The five skills and the tool descriptions, also in the servers of Orca and Antigravity
- [ ] 5.6 README, plugin READMEs and `docs/agent-setup.md`, by the list in design.md
- [ ] 5.7 Read all public texts once for a place that trusts a sender because it is the same person

## 6. The record

- [ ] 6.1 Tests: the scenarios of "Both sides keep a record", with a store from 0.5.2
- [ ] 6.2 `heyfleet log` with its filters and with an id; its part in the README
- [ ] 6.3 `PRIVACY.md`: read it whole against design.md, "The record"; what is kept, where, for how long and how to delete it

## 7. Close the change

- [ ] 7.1 Live: one job from one app to another, allowed in advance; one that waits for a yes, once in Orca, whose mail calls it a handoff; one ended as refused; one of 2,500 Chinese characters (7,500 bytes); then `heyfleet log` on both sides
- [ ] 7.2 Live, once in each app: a job of a sender that is not allowed, whose text copies the lines of an allowed one; the chat has to ask
- [ ] 7.3 `docs/design.md` and the context in `openspec/config.yaml`
- [ ] 7.4 Compare the changed requirements with the main specs, because other changes can have touched them since; then archive the change as the last commit
- [ ] 7.5 The release notes: update every copy, then quit and open every app; run `heyfleet connect` or `heyfleet allow`; what waits for a yes until then
