## What setup can know

- Setup on a new machine has an empty `store.db`. The cards of the others come only when a mailroom reads the directory, after setup. Setup itself pulls nothing: a pull needs the lease, the checks and the acknowledgements of the mailroom, and an empty pull right after the seek proves nothing.
- So the first setup says nothing, and a later run (a rename above all) says what the store knows. `doctor` reads the same store and always says it. On the machine that was there first, its running mailroom has the new card soon after the second setup.

## Two cases that look alike

A machine that was set up anew after `~/.heyfleet` was deleted leaves its old card in the directory until it expires (at most 30 days). It has the same address and another identity, and it is harmless.

- A running mailroom makes its card new every 24 hours. The old card of this computer is never made again, so it is always older than the new setup.
- The store records when this identity last sought the directory back (`directory-sought:dir-<id>`, with the topic added when it is a custom one). That is its first setup, or a later one that had to create the subscription again. After such a later one, a real clash is unclear until the other computer makes its card new, within a day.
- **In use**: the other card was made after that moment, and less than 2 days ago (two refreshes). Only another computer can have made it.
- **Unclear**: every other current card. It is the old card of this computer, or a computer that is off or was not refreshed since this setup. Within a day or so of both running, the second kind turns into "in use" by itself.
- With no record of the moment (also a store from before the `state` table), the case is unclear.
- The moment is this computer's own clock: when the clock is set back between its last card and a new setup after `~/.heyfleet` was deleted, its own old card can count as in use, for at most 2 days plus the step. No tolerance is built in for it.
- The limit of 2 days keeps a computer that was retired after a real clash from being called a problem for a month.

## Refuse or warn

- Setup refuses, before it writes anything, when the identity would newly take an address that is in use. The other choice, to warn and go on, sends the wrong card out in the same second in which the owner reads the warning.
- It only warns when the case is unclear. A refusal there would lock an owner out of the name of their own computer for up to 30 days after a new setup, and would need an option to get past it.
- A refusal ends by itself 2 days after the last card of the other computer, and the text says when. So a computer that replaces another can take its name.
- An identity whose own card in the store already has the address only gets the text: its card went out with the address before, and a refusal would keep it from repairing its setup. This holds also when that own card has expired.

## How setup looks

- Setup opens the store read-only, as `doctor` does, so a refused setup does not change `store.db`, also when a killed mailroom left content in `store.db-wal`.
- It looks only when its other checks have passed: a setup that stops for another reason does not open the store, and SQLite leaves no side files next to it.
- When the own card cannot be read, the store's record of the last publish says which address the identity had.

## Not a clash

An expired card; the own identity, also after `rotate` (the identity id stays, and the store keeps one card for each id); another app of the same machine (the app is part of the address). A card row that cannot be read counts as no card.
