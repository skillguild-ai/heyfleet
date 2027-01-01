// Tests of Orca's panel as Orca draws it, for Orca's own test kit
// (`orca plugin test`). test/plugins/orca/panel-ui.test.js copies this file
// into src/ of a copy of plugins/orca, beside src/panel.tsx, and runs it there.
// Written from the requirement and the public interface, not from the code:
// spec chat-views "The panel of an app" (what it shows; the switch with the
// line beside it; remove; the entries of "added you, not added by you yet";
// the mailboxes, the Orca part, scenario "Orca shows the title"; no press yet
// in Orca, decision 44; the panel takes, gives and moves no name; it shows the
// state each time it is drawn and after each change; no step needs a command
// that the user types) and "Where each app shows the choice and the panel"
// (Orca). The worker is a stand-in (mockHost requests `state` and `change`).

import { mount, mockHost, test, assert } from 'orca/testing'
import * as panel from './panel'

const OWN_CODE = 'OWNCODEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'
const B_CODE = 'BCODEBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB'
const S_CODE = 'SCODESSSSSSSSSSSSSSSSSSSSSSSSSSSSSSSSSSSSSSSSSSSSSSS'
const D_CODE = 'DCODEDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD'
const NEW_CODE = 'NEWCODENNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNN'
const HOME_S = 'c0ffee00-0000-4000-8000-000000000001'
const OWN_S = 'c0ffee00-0000-4000-8000-000000000002'
const AT_ONCE =
  'Start at once means that every job from any chat of that app starts at once, without a question. ' +
  'This can be changed back in the panel at any time.'
const COMMAND = /\b(npm|heyfleet setup|orca plugin)\b/

type Friend = { address: string; code: string; state: string; jobs: string; account: string | null }
type State = Record<string, unknown> & { friends?: Friend[] }

const SET_UP = {
  setup: true,
  app: 'Orca',
  connected: true,
  problem: null,
  address: 'owner/mac-a/orca',
  code: OWN_CODE,
  atOnceLine: AT_ONCE,
  friends: [
    { address: 'owner/mac-b/claude-code', code: B_CODE, state: 'friend', jobs: 'at-once', account: 'b-msg@example.com' },
    { address: 'sam/desk/codex', code: S_CODE, state: 'friend', jobs: 'ask', account: 's-msg@example.com' },
  ],
  addedYou: [{ address: 'owner/mac-c/copilot', account: 'c-msg@example.com', received: 1800000000000, code: D_CODE }],
  mailboxes: [
    { bot: 'kq', name: 'home', chat: HOME_S, title: 'Daily work', since: null, sinceText: null, homeChat: true },
    { bot: 'kq', name: 'review', chat: OWN_S, title: 'Code review', since: 1799989200000, sinceText: '09:00', homeChat: false },
    { bot: 'main', name: 'home', chat: null, title: null, since: null, sinceText: null, homeChat: false },
    { bot: 'qa', name: 'review', chat: null, title: null, since: null, sinceText: null, homeChat: false },
  ],
}
const LABELS = ['kq/home', 'kq/review', 'main/home', 'qa/review']

const copy = <T,>(value: T): T => JSON.parse(JSON.stringify(value))

// The stand-in worker: `state` gives the current state; `change` records its
// input and gives { status, text, state }, the state after it from `after`.
function world(first: State, after?: (input: any, state: State) => State, answer = 'Done.') {
  let current = copy(first)
  const host = mockHost({
    requests: {
      state: () => copy(current),
      change: (input: any) => {
        if (after) current = after(input, current)
        return { status: 'ok', text: answer, state: copy(current) }
      },
    },
  })
  return host
}

const requests = (p: any) => (p.host.callsOf('plugin.request') as any[]).map((c) => c)
const changes = (p: any) => requests(p).filter((c) => c.name === 'change').map((c) => c.input)
const stateAsks = (p: any) => requests(p).filter((c) => c.name === 'state').length
const drawn = (p: any) => JSON.stringify(p.tree())
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')
// The kit joins the parts of a text with spaces ({bot}/{name} reads "kq / home"),
// so a slash may have space around it.
const loose = (text: string) => new RegExp(text.split('/').map(escape).join('\\s*/\\s*'))

const segments = (path: string) => path.split('/')
function common(a: string, b: string) {
  const x = segments(a)
  const y = segments(b)
  let n = 0
  while (n < x.length && n < y.length && x[n] === y[n]) n += 1
  return n
}

// The element matching `query` that is nearest in the drawn tree to the
// innermost element whose text contains `anchor`; it must be the only nearest.
function nearest(p: any, anchor: string, query: Record<string, unknown>) {
  const at = p.find({ text: loose(anchor) })
  assert.ok(at, `something shows ${anchor}`)
  const found = p.findAll(query) as any[]
  assert.ok(found.length > 0, `something matches ${JSON.stringify(query)}`)
  const scored = found.map((e) => ({ e, n: common(e.path, at.path) })).sort((u, v) => v.n - u.n)
  assert.ok(scored.length === 1 || scored[0].n > scored[1].n, `one ${JSON.stringify(query)} belongs to ${anchor}`)
  return scored[0].e
}

// The elements of the mailbox row that shows `label`: the widest part of the
// drawn tree around it that shows no other mailbox and no heading.
function rowOf(p: any, label: string) {
  const all = p.findAll({}) as any[]
  const at = p.find({ text: loose(label) })
  assert.ok(at, `the mailbox ${label} is shown`)
  const others = LABELS.filter((l) => l !== label).map(loose)
  const under = (prefix: string) => all.filter((e) => e.path === prefix || e.path.startsWith(prefix + '/'))
  let best = under(at.path)
  const parts = segments(at.path)
  for (let i = parts.length - 1; i >= 1; i -= 1) {
    const group = under(parts.slice(0, i).join('/'))
    const tooWide = group.some((e) => e.type === 'Heading' || others.some((o) => o.test(e.text)))
    if (tooWide) break
    best = group
  }
  return best
}
const rowText = (row: any[]) => row.map((e) => e.text).join(' | ')

const CONTROLS = ['Button', 'IconButton', 'Switch', 'Input', 'Checkbox', 'Link', 'Select', 'Textarea', 'RadioGroup', 'Slider']
function noControl(row: any[], label: string) {
  for (const e of row) {
    assert.ok(!CONTROLS.includes(e.type), `${label}: no control in the row (${e.type} ${e.text})`)
    for (const handler of ['onPress', 'onChange', 'onSubmit', 'onToggle']) {
      assert.equal(e.props[handler], undefined, `${label}: no ${handler} in the row (${e.type} ${e.text})`)
    }
  }
}

// Every node of the tree snapshot with a handler: none may hold a mailbox.
function textOf(node: any): string {
  if (typeof node === 'string') return node
  if (!node) return ''
  return (node.children ?? []).map(textOf).join('')
}
function handlersHolding(node: any, labels: string[], out: string[] = []) {
  if (!node || typeof node === 'string') return out
  const props = node.props ?? {}
  if (Object.values(props).some((v) => v === '[handler]')) {
    const text = textOf(node)
    for (const l of labels) if (text.includes(l)) out.push(`${node.type} holds ${l}`)
  }
  for (const child of node.children ?? []) handlersHolding(child, labels, out)
  return out
}

// ------------------------------------------------------------ not set up

test('not set up: a line that Heyfleet is not set up for Orca yet, and no command to type', async () => {
  const p = await mount(panel, { host: world({ setup: false }) })
  const text = drawn(p)
  assert.match(text, /not set up/i)
  assert.match(text, /Orca/)
  assert.ok(!COMMAND.test(text), `no command to type: ${text}`)
  assert.equal(p.find({ type: 'Button', text: 'Copy friend code' }), null)
  assert.deepEqual(p.errors, [])
})

// ------------------------------------------------------------ who it is

test('set up: Orca, connected, the address and the code, with a Copy friend code button that sends copy', async () => {
  const p = await mount(panel, { host: world(SET_UP) })
  const text = drawn(p)
  assert.match(text, /Orca/)
  assert.match(text, /connected/i)
  assert.ok(text.includes('owner/mac-a/orca'), 'the address is shown')
  assert.ok(text.includes(OWN_CODE), 'the code is shown')
  assert.ok(!COMMAND.test(text), 'no command to type')
  await p.press({ type: 'Button', text: 'Copy friend code' })
  assert.deepEqual(changes(p), [{ action: 'copy' }])
  assert.deepEqual(p.errors, [])
})

test('a problem is shown in place of connected', async () => {
  const problem = 'notices do not travel: the Google login of gcloud ran out or cannot be read'
  const p = await mount(panel, { host: world({ ...copy(SET_UP), connected: false, problem }) })
  assert.ok(drawn(p).includes(problem), 'the problem is shown')
})

test('the Add a friend input sends add with the whole code', async () => {
  const p = await mount(panel, { host: world(SET_UP) })
  await p.type({ type: 'Input', label: 'Add a friend' }, NEW_CODE, { submit: true })
  assert.deepEqual(changes(p), [{ action: 'add', code: NEW_CODE }])
})

// ------------------------------------------------------------ friends

test('each friend has a Start at once switch, checked when at-once, with the line beside it, and a Remove button', async () => {
  const p = await mount(panel, { host: world(SET_UP) })
  const switches = p.findAll({ type: 'Switch', label: 'Start at once' })
  assert.equal(switches.length, 2, 'one switch for each friend')
  assert.equal(p.valueOf(nearest(p, 'sam/desk/codex', { type: 'Switch', label: 'Start at once' })), false)
  assert.equal(p.valueOf(nearest(p, 'owner/mac-b/claude-code', { type: 'Switch', label: 'Start at once' })), true)
  for (const address of ['sam/desk/codex', 'owner/mac-b/claude-code']) {
    nearest(p, address, { text: AT_ONCE })
    nearest(p, address, { type: 'Button', text: 'Remove' })
  }
})

test('The switch: toggling an ask friend sends jobs at-once for its address', async () => {
  const p = await mount(panel, { host: world(SET_UP) })
  await p.toggle(nearest(p, 'sam/desk/codex', { type: 'Switch', label: 'Start at once' }))
  assert.deepEqual(changes(p), [{ action: 'jobs', address: 'sam/desk/codex', start: 'at-once' }])
})

test('The switch: toggling an at-once friend sends jobs ask for its address', async () => {
  const p = await mount(panel, { host: world(SET_UP) })
  await p.toggle(nearest(p, 'owner/mac-b/claude-code', { type: 'Switch', label: 'Start at once' }))
  assert.deepEqual(changes(p), [{ action: 'jobs', address: 'owner/mac-b/claude-code', start: 'ask' }])
})

test('Remove sends remove with the friend\'s code', async () => {
  const p = await mount(panel, { host: world(SET_UP) })
  await p.press(nearest(p, 'sam/desk/codex', { type: 'Button', text: 'Remove' }))
  assert.deepEqual(changes(p), [{ action: 'remove', code: S_CODE }])
})

test('Added you, not added by you yet: each entry with an Add button that sends add with its code', async () => {
  const p = await mount(panel, { host: world(SET_UP) })
  assert.ok(p.find({ type: 'Heading', text: 'Added you, not added by you yet' }), 'the heading is shown')
  await p.press(nearest(p, 'owner/mac-c/copilot', { type: 'Button', text: 'Add' }))
  assert.deepEqual(changes(p), [{ action: 'add', code: D_CODE }])
})

// ------------------------------------------------------------ mailboxes

test('Mailboxes: kq/home is shown as its Home Chat, "Daily work", with no time', async () => {
  const p = await mount(panel, { host: world(SET_UP) })
  assert.ok(p.find({ type: 'Heading', text: 'Mailboxes' }), 'the heading is shown')
  const text = rowText(rowOf(p, 'kq/home'))
  assert.ok(text.includes('Daily work'), `the title: ${text}`)
  assert.match(text, /home chat/i)
  assert.ok(!text.includes('09:00'), `no time: ${text}`)
  assert.ok(!/null|undefined|NaN/.test(text), `no empty value: ${text}`)
})

test('Mailboxes: a named row shows its title, its chat id and when it took the name', async () => {
  const p = await mount(panel, { host: world(SET_UP) })
  const text = rowText(rowOf(p, 'kq/review'))
  assert.ok(text.includes('Code review'), `the title: ${text}`)
  assert.ok(text.includes(OWN_S), `the chat id: ${text}`)
  assert.ok(text.includes('09:00'), `since: ${text}`)
})

test('Mailboxes: a row held by no chat says so', async () => {
  const p = await mount(panel, { host: world(SET_UP) })
  for (const label of ['main/home', 'qa/review']) {
    const text = rowText(rowOf(p, label))
    assert.match(text, /no chat/i, `${label}: ${text}`)
    assert.ok(!/null|undefined|NaN/.test(text), `${label}: no empty value: ${text}`)
  }
})

// Spec chat-views "Freeing a held mailbox name from the panel" (free-chat-name,
// 2026-12-31): held named-chat rows show a quiet Free button even when press is
// false, while homeChat: true (kq/home) and unheld rows (main/home, qa/review)
// show no control.
test('Mailboxes: without press, only held named-chat rows show a quiet Free button; homeChat and unheld rows have no control', async () => {
  const p = await mount(panel, { host: world(SET_UP) })
  for (const label of ['kq/home', 'main/home', 'qa/review']) noControl(rowOf(p, label), label)
  const reviewRow = rowOf(p, 'kq/review')
  const reviewButtons = reviewRow.filter((e) => e.type === 'Button')
  assert.equal(reviewButtons.length, 1, `kq/review: one Free button: ${rowText(reviewRow)}`)
  const [freeBtn] = reviewButtons
  assert.equal(freeBtn.text, 'Free', 'kq/review: the button says Free')
  assert.equal(freeBtn.props.variant, 'ghost', 'kq/review: Free is quiet (ghost)')
  noControl(reviewRow.filter((e) => e !== freeBtn), 'kq/review')
  assert.deepEqual(handlersHolding(p.tree(), [...LABELS, 'Daily work', 'Code review', HOME_S, OWN_S]), [])
})

test('the panel has no control that takes, gives or moves a name, and never shows orca-home:', async () => {
  const p = await mount(panel, { host: world(SET_UP) })
  for (const button of p.findAll({ type: 'Button' })) {
    assert.ok(!/\b(take|give|move|rename)\b/i.test(button.text), `no such button: ${button.text}`)
  }
  assert.ok(!drawn(p).includes('orca-home:'), 'no orca-home: in the drawn tree')
})

// ------------------------------------------------------------ the state, again

test('after a change the state is asked for again and shown, with the change\'s answer', async () => {
  const answer = 'Jobs from sam/desk/codex now start at once.'
  const host = world(
    SET_UP,
    (input, state) => ({
      ...state,
      friends: (state.friends ?? []).map((f) => (f.address === input.address ? { ...f, jobs: input.start } : f)),
    }),
    answer,
  )
  const p = await mount(panel, { host })
  const before = stateAsks(p)
  assert.ok(before >= 1, 'the state is asked for when the panel is drawn')
  await p.toggle(nearest(p, 'sam/desk/codex', { type: 'Switch', label: 'Start at once' }))
  await p.settled()
  assert.ok(stateAsks(p) > before, 'the state is asked for again after the change')
  assert.equal(p.valueOf(nearest(p, 'sam/desk/codex', { type: 'Switch', label: 'Start at once' })), true, 'the new state is shown')
  assert.ok(drawn(p).includes(answer), 'the answer of the change is shown')
})

test('the state is asked for again when the panel becomes visible again, and with Refresh', async () => {
  const p = await mount(panel, { host: world(SET_UP) })
  const first = stateAsks(p)
  await p.setVisible(false)
  await p.setVisible(true)
  const visible = stateAsks(p)
  assert.ok(visible > first, 'asked again when visible again')
  await p.press({ type: 'Button', text: 'Refresh' })
  assert.ok(stateAsks(p) > visible, 'asked again with Refresh')
})

test('a change by the agent shows after the next refresh', async () => {
  let current: State = copy(SET_UP)
  const host = mockHost({ requests: { state: () => copy(current), change: () => ({ status: 'ok', text: '', state: copy(current) }) } })
  const p = await mount(panel, { host })
  assert.equal(p.valueOf(nearest(p, 'owner/mac-b/claude-code', { type: 'Switch', label: 'Start at once' })), true)
  current = { ...current, friends: (current.friends ?? []).map((f) => ({ ...f, jobs: 'ask' })) }
  await p.press({ type: 'Button', text: 'Refresh' })
  assert.equal(p.valueOf(nearest(p, 'owner/mac-b/claude-code', { type: 'Switch', label: 'Start at once' })), false)
})

// ------------------------------------------------------------ review of 2026-12-25

// Spec identity-and-friends "Those who added you are listed": each entry shows
// the address and the account of the card with that code, when the hello
// came, and the friend code that the hello names; with no card yet, the code.
const E_CODE = 'ECODEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEE'
const RECEIVED = Date.UTC(2031, 5, 15, 12, 0) // a year that nothing else in the state holds
const ADDED = {
  ...copy(SET_UP),
  addedYou: [
    { address: 'owner/mac-c/copilot', account: 'c-msg@example.com', received: RECEIVED, code: D_CODE },
    { address: null, account: null, received: RECEIVED, code: E_CODE },
  ],
}

// The widest part of the drawn tree around `anchor` that shows none of `others` and no heading.
function groupOf(p: any, anchor: string, others: string[]) {
  const all = p.findAll({}) as any[]
  const at = p.find({ text: loose(anchor) })
  assert.ok(at, `${anchor} is shown`)
  const under = (prefix: string) => all.filter((e) => e.path === prefix || e.path.startsWith(prefix + '/'))
  let best = under(at.path)
  const parts = segments(at.path)
  for (let i = parts.length - 1; i >= 1; i -= 1) {
    const group = under(parts.slice(0, i).join('/'))
    if (group.some((e) => e.type === 'Heading' || others.some((o) => e.text.includes(o)))) break
    best = group
  }
  return rowText(best)
}

test('Added you: each entry shows its address, its account, when the hello came and its whole code', async () => {
  const p = await mount(panel, { host: world(ADDED) })
  const text = groupOf(p, D_CODE, [E_CODE])
  for (const part of ['owner/mac-c/copilot', 'c-msg@example.com', D_CODE, '2031']) {
    assert.ok(text.includes(part), `the entry shows ${part}: ${text}`)
  }
})

test('Added you: an entry with no card yet still shows its whole code and when the hello came, and no empty value', async () => {
  const p = await mount(panel, { host: world(ADDED) })
  const text = groupOf(p, E_CODE, [D_CODE, 'owner/mac-c/copilot'])
  assert.ok(text.includes(E_CODE), `the code: ${text}`)
  assert.ok(text.includes('2031'), `when the hello came: ${text}`)
  assert.ok(!/null|undefined|NaN/.test(text), `no empty value: ${text}`)
  await p.press(nearest(p, E_CODE, { type: 'Button', text: 'Add' }))
  assert.deepEqual(changes(p), [{ action: 'add', code: E_CODE }])
})

test('a change whose answer is an error shows that error, not the text of an earlier change', async () => {
  const answers: any[] = [
    { status: 'ok', text: 'Done.', state: copy(SET_UP) },
    { error: 'the panel program stopped before it answered' },
  ]
  const host = mockHost({ requests: { state: () => copy(SET_UP), change: () => answers.shift() } })
  const p = await mount(panel, { host })
  await p.press({ type: 'Button', text: 'Copy friend code' })
  await p.settled()
  assert.ok(drawn(p).includes('Done.'), 'set-up: the first answer is shown')
  await p.press(nearest(p, 'sam/desk/codex', { type: 'Button', text: 'Remove' }))
  await p.settled()
  const text = drawn(p)
  assert.ok(text.includes('the panel program stopped before it answered'), `the error is shown: ${text}`)
  assert.ok(!text.includes('Done.'), 'the earlier answer is no longer shown')
})

// A state asked for before a change, whose answer comes after the change's
// answer and its next state, must not draw the older state over the newer.
test('an overlapping refresh does not overwrite the state after a change', async () => {
  const OLD = copy(SET_UP)
  const NEW = {
    ...copy(SET_UP),
    friends: (SET_UP.friends as Friend[]).map((f) => (f.address === 'sam/desk/codex' ? { ...f, jobs: 'at-once' } : f)),
  }
  let hold = false
  let current: State = OLD
  let release: (() => void) | null = null
  const host = mockHost({
    requests: {
      state: () => {
        if (!hold) return copy(current)
        hold = false
        const answer = copy(OLD)
        return new Promise((resolve) => { release = () => resolve(answer) })
      },
      change: () => {
        current = NEW
        return { status: 'ok', text: 'Jobs from sam/desk/codex now start at once.', state: copy(NEW) }
      },
    },
  })
  const p = await mount(panel, { host })
  const sam = () => nearest(p, 'sam/desk/codex', { type: 'Switch', label: 'Start at once' })
  assert.equal(p.valueOf(sam()), false, 'set-up: ask at first')
  // A refresh whose answer is held back; the press is not awaited, as it may wait for the panel to settle.
  hold = true
  const refreshing = p.press({ type: 'Button', text: 'Refresh' })
  await new Promise((resolve) => setTimeout(resolve, 50))
  assert.ok(release, 'set-up: the refresh asked for the state')
  // The change answers the new state, and so does the state asked for after it.
  // The toggle may wait for the held refresh to settle; it gets half a second.
  const toggling = p.toggle(sam())
  await Promise.race([toggling, new Promise((resolve) => setTimeout(resolve, 500))])
  assert.ok(changes(p).length === 1, 'set-up: the change was sent before the old answer came')
  ;(release as unknown as () => void)()
  await refreshing
  await toggling
  await p.settled()
  assert.equal(p.valueOf(sam()), true, 'the newer state stays shown')
})

// ------------------------------------------------------------ the press on a mailbox row (2026-12-26)

// Spec chat-views "The panel of an app": the main action of a held row is a
// press that opens that chat (scenario "Orca shows the title": a press, once
// switched on, opens that Home Chat); a row that no chat holds has none; the
// press is switched on only after the live checks, so the worker marks each
// row with `press`. Design decisions 40, 43 and 44 (2026-12-26).
const PRESS = {
  ...copy(SET_UP),
  mailboxes: [
    { bot: 'kq', name: 'home', chat: HOME_S, title: 'Daily work', since: null, sinceText: null, homeChat: true, press: true },
    { bot: 'kq', name: 'review', chat: OWN_S, title: 'Code review', since: 1799989200000, sinceText: '09:00', homeChat: false, press: true },
    { bot: 'main', name: 'home', chat: null, title: null, since: null, sinceText: null, homeChat: false, press: false },
    { bot: 'qa', name: 'review', chat: null, title: null, since: null, sinceText: null, homeChat: false, press: false },
  ],
}
const buttonsOf = (row: any[]) => row.filter((e) => e.type === 'Button')
// The one Open chat button of the row that shows `label`.
function openButton(p: any, label: string) {
  const buttons = buttonsOf(rowOf(p, label)).filter((e) => e.text === 'Open chat')
  assert.equal(buttons.length, 1, `${label}: one Open chat button in the row: ${rowText(rowOf(p, label))}`)
  return buttons[0]
}

test('Mailboxes: with press true, kq/home has only Open chat, held named-chat kq/review has Open chat and quiet Free, and unheld rows have no control', async () => {
  const p = await mount(panel, { host: world(PRESS) })
  const homeButtons = buttonsOf(rowOf(p, 'kq/home'))
  assert.equal(homeButtons.length, 1, `kq/home: only Open chat: ${rowText(rowOf(p, 'kq/home'))}`)
  assert.equal(homeButtons[0].text, 'Open chat', 'kq/home: Open chat only, no Free button')

  const reviewButtons = buttonsOf(rowOf(p, 'kq/review'))
  assert.equal(reviewButtons.length, 2, `kq/review: Open chat and Free: ${rowText(rowOf(p, 'kq/review'))}`)
  assert.deepEqual(reviewButtons.map((b) => b.text).sort(), ['Free', 'Open chat'])
  const freeBtn = reviewButtons.find((b) => b.text === 'Free')
  assert.equal(freeBtn?.props.variant, 'ghost', 'Free button is quiet (variant="ghost")')

  for (const label of ['main/home', 'qa/review']) noControl(rowOf(p, label), label)
  assert.deepEqual(p.errors, [])
})

test('Orca shows the title: pressing Open chat on kq/home sends change open with kq/home', async () => {
  const p = await mount(panel, { host: world(PRESS) })
  await p.press(openButton(p, 'kq/home'))
  assert.deepEqual(changes(p), [{ action: 'open', mailbox: 'kq/home' }])
})

test('pressing Open chat on a named chat sends change open with its bot and name', async () => {
  const p = await mount(panel, { host: world(PRESS) })
  await p.press(openButton(p, 'kq/review'))
  assert.deepEqual(changes(p), [{ action: 'open', mailbox: 'kq/review' }])
})

test('after Open chat the panel shows the answer\'s text and the state it returns', async () => {
  const answer = `Opened chat ${OWN_S}.`
  let current: State = copy(PRESS)
  const host = mockHost({
    requests: {
      state: () => copy(current),
      change: () => {
        current = {
          ...current,
          mailboxes: (current.mailboxes as any[]).map((m) => (m.name === 'review' && m.bot === 'kq' ? { ...m, title: 'Code review, renamed' } : m)),
        }
        return { status: 'opened', text: answer, state: copy(current) }
      },
    },
  })
  const p = await mount(panel, { host })
  await p.press(openButton(p, 'kq/review'))
  await p.settled()
  const text = drawn(p)
  assert.ok(text.includes(answer), `the answer is shown: ${text}`)
  assert.ok(text.includes('Code review, renamed'), 'the state that the answer gives is shown')
})

test('after Open chat that opened nothing the panel shows why', async () => {
  const answer = 'Nothing was opened: opening a chat from the panel is not switched on in Orca yet.'
  const host = mockHost({ requests: { state: () => copy(PRESS), change: () => ({ status: 'not-opened', text: answer, state: copy(PRESS) }) } })
  const p = await mount(panel, { host })
  await p.press(openButton(p, 'kq/home'))
  await p.settled()
  assert.ok(drawn(p).includes(answer), 'the answer is shown')
})

test('Mailboxes: with press false on every row, no row has Open chat; kq/home and unheld rows have no control, and kq/review keeps only its quiet Free button', async () => {
  const off = { ...copy(PRESS), mailboxes: (PRESS.mailboxes as any[]).map((m) => ({ ...m, press: false })) }
  const p = await mount(panel, { host: world(off) })
  for (const label of ['kq/home', 'main/home', 'qa/review']) noControl(rowOf(p, label), label)
  const reviewRow = rowOf(p, 'kq/review')
  const reviewButtons = buttonsOf(reviewRow)
  assert.equal(reviewButtons.length, 1, `kq/review: only Free: ${rowText(reviewRow)}`)
  const [freeBtn] = reviewButtons
  assert.equal(freeBtn.text, 'Free')
  assert.equal(freeBtn.props.variant, 'ghost', 'Free button is quiet (variant="ghost")')
  noControl(reviewRow.filter((e) => e !== freeBtn), 'kq/review')
  assert.equal(p.find({ type: 'Button', text: 'Open chat' }), null)
})

// ------------------------------------------------------------ Free button on held named-chat rows (free-chat-name, 2026-12-31)

function freeButton(p: any, label: string) {
  const buttons = buttonsOf(rowOf(p, label)).filter((e) => e.text === 'Free')
  assert.equal(buttons.length, 1, `${label}: one Free button in the row: ${rowText(rowOf(p, label))}`)
  return buttons[0]
}

// All rendered elements inside the Mailboxes section (excluding the footer note).
function mailboxesSectionText(p: any) {
  const heading = p.find({ type: 'Heading', text: 'Mailboxes' })
  assert.ok(heading, 'Mailboxes heading is shown')
  const sectionPath = segments(heading.path).slice(0, -1).join('/')
  const sectionNodes = (p.findAll({}) as any[]).filter((e) => e.path === sectionPath || e.path.startsWith(sectionPath + '/'))
  return rowText(sectionNodes)
}

test('Free button: pressing Free on kq/review (press true) sends action free with mailbox and chat (not open), refreshes state, and shows result in footer note', async () => {
  const answer = `Freed kq/review from chat ${OWN_S}.`
  let current: State = copy(PRESS)
  const host = mockHost({
    requests: {
      state: () => copy(current),
      change: () => {
        current = {
          ...current,
          mailboxes: (current.mailboxes as any[]).filter((m) => !(m.bot === 'kq' && m.name === 'review')),
        }
        return { status: 'freed', text: answer, state: copy(current) }
      },
    },
  })
  const p = await mount(panel, { host })
  const beforeSection = mailboxesSectionText(p)
  assert.ok(loose('kq/review').test(beforeSection) && beforeSection.includes(OWN_S), `set-up: kq/review in Mailboxes section: ${beforeSection}`)
  const btn = freeButton(p, 'kq/review')
  assert.equal(btn.props.variant, 'ghost', 'Free is styled quietly (variant="ghost")')
  await p.press(btn)
  await p.settled()
  assert.deepEqual(changes(p), [{ action: 'free', mailbox: 'kq/review', chat: OWN_S }])
  const text = drawn(p)
  assert.ok(text.includes(answer), `footer note shows result: ${text}`)
  const afterSection = mailboxesSectionText(p)
  assert.ok(!loose('kq/review').test(afterSection), `kq/review removed from Mailboxes section: ${afterSection}`)
  assert.ok(!afterSection.includes(OWN_S), `OWN_S removed from Mailboxes section: ${afterSection}`)
  assert.ok(!afterSection.includes('Code review'), `Code review title removed from Mailboxes section: ${afterSection}`)
  for (const remaining of ['kq/home', 'main/home', 'qa/review']) {
    assert.ok(loose(remaining).test(afterSection), `remaining mailbox ${remaining} still in Mailboxes section: ${afterSection}`)
  }
  assert.equal(p.find({ type: 'Button', text: 'Free' }), null, 'no Free button left once kq/review is removed')
})

test('Free button: pressing Free on kq/review (press false) sends action free with mailbox and chat, and shows stale-holder refusal + refreshed holder', async () => {
  const OWN2_S = 'c0ffee00-0000-4000-8000-000000000009'
  const answer = 'nothing was changed: another chat now holds kq/review; the panel now shows who holds it'
  const off = { ...copy(PRESS), mailboxes: (PRESS.mailboxes as any[]).map((m) => ({ ...m, press: false })) }
  let current: State = copy(off)
  const host = mockHost({
    requests: {
      state: () => copy(current),
      change: () => {
        current = {
          ...current,
          mailboxes: (current.mailboxes as any[]).map((m) =>
            m.bot === 'kq' && m.name === 'review' ? { ...m, chat: OWN2_S, title: 'New review chat' } : m,
          ),
        }
        return { status: 'refused', text: answer, state: copy(current) }
      },
    },
  })
  const p = await mount(panel, { host })
  await p.press(freeButton(p, 'kq/review'))
  await p.settled()
  assert.deepEqual(changes(p), [{ action: 'free', mailbox: 'kq/review', chat: OWN_S }])
  const text = drawn(p)
  assert.ok(text.includes(answer), `footer note shows refusal: ${text}`)
  assert.ok(text.includes(OWN2_S), `refreshed state shows new holder OWN2_S: ${text}`)
  assert.ok(text.includes('New review chat'), `refreshed title shown: ${text}`)
  assert.ok(!text.includes(OWN_S), `stale holder OWN_S replaced: ${text}`)
})
