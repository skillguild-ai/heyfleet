## Why

Nothing stops two computers from having the same address (person/machine/app). When a machine takes a name that another one already has, a friend's answer goes to the one that the friend pinned at that address, and the sender sees `published`. Until now only the README asked the owner to compare the addresses by hand.

## What Changes

- `heyfleet doctor` says it when the directory cards in the store hold a current card of another identity with this address. It is a problem (exit 1) when another computer certainly uses the address now, and a hint (still `ok`) when the card can also be the old one of this same computer.
- `heyfleet setup` says the same before it writes or publishes anything. It refuses only one case: this identity would newly take an address that another computer certainly uses now. An identity whose own card already has the address is never refused.
- The README, step 3 of "A second machine", says that `doctor` tells it.

## Impact

- `core/directory.js`, `core/setup.js`, `core/cli.js` and the built copies under `plugins/*/core/`.
- `README.md`, `docs/design.md`.
- No new option, no new table or key in the store, no new call to Google. The wire format, `send`, `friends` and the mailroom stay as they are.
