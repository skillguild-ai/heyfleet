## Why

Three gaps let somebody who may write in the Google project put more into a receiver than the specs say (found on 2026-12-22, on made-up data):

- The account label of a letter could be any text of any length. It is printed raw in the first line of a notice, above the sentence that says it is no instruction, and in the answers of `friends`. A friend's label with a line break put the first line of a report into `inbox`.
- The cleaning of a body left one direction control (U+061C) and four variation selectors (U+180B to U+180D, U+180F).
- Hellos and accepts that wait for their sender's card had no limit in number or size, though nothing about them is verified yet.

## What Changes

- `core/wire.js` refuses an account label that is not 1 to 320 characters of those that an email address or a `principal://` name needs, when it encodes and when it decodes. Labels in use today pass. A stored card or pending rotation that breaks the rule counts as not there, and setup refuses such an account before it writes anything.
- `cleanText()` removes the five missing characters. The spec already asks for it.
- An unknown kind in the attributes of a message is no longer copied into the log.
- At most 1,000 unexpired hellos and accepts wait for a card, and none over 8 KB.

## Impact

- Specs: `secure-messages` ("Plain, short text only"), `identity-and-friends` ("Mutual friend add"). `docs/design.md` (wire table, "Friend states", "Guard against poisoning").
- `core/wire.js`, `core/clean-text.js`, `core/receive.js`, `core/directory.js`, `core/friends.js`, `core/setup.js`, and the copies under `plugins/*/core/`.
- The wire format does not change. An older version still takes any label and the five characters; a newer receiver refuses a notice of an older sender that has one.
