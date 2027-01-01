// Heyfleet's panel in Orca's right sidebar, for Orca's own identity (spec
// chat-views "The panel of an app" and "Where each app shows the choice and the
// panel"). Orca draws it from these components; it holds no state of its own:
// what it shows comes from the plugin's worker (`state`), each time it is drawn,
// when it becomes visible again, every half minute while it is seen, and after
// each change (`change`), which does what the `friends` tool does. A mailbox row
// held by a chat has an Open chat button only when the worker says `press`,
// which it does once the press is switched on (2026-12-26). Nothing here takes,
// gives or moves a name: the user tells the agent in the chat that is to hold it.

import {
  atom, Badge, Box, Button, Callout, Code, Heading, host, Input, Row, Separator, Stack, Switch, Text, read, set,
} from 'orca'
import type { OrcaNode, PanelContext } from 'orca'

type Friend = { address: string | null; code: string; state: string; jobs?: string; account?: string | null }
type AddedYou = { address: string | null; account: string | null; received: number; code: string }
type Mailbox = {
  bot: string; name: string; chat: string | null; title: string | null
  since: number | null; sinceText: string | null; homeChat: boolean; fallback?: boolean; press?: boolean
}
type State = {
  setup: boolean; problem?: string | null; error?: string
  app?: string; connected?: boolean; address?: string; code?: string; atOnceLine?: string
  friends?: Friend[]; addedYou?: AddedYou[]; mailboxes?: Mailbox[]
}
type Change =
  | { action: 'add'; code: string }
  | { action: 'remove'; code: string }
  | { action: 'jobs'; address: string; start: 'ask' | 'at-once' }
  | { action: 'copy' }
  | { action: 'open'; mailbox: string }
  | { action: 'free'; mailbox: string; chat: string }

const REFRESH_MS = 30_000
const TIMEOUT_MS = 90_000

const state = atom<State | null>(null)
const note = atom('')
const busy = atom(false)

async function request(name: 'state' | 'change', input?: Change): Promise<Record<string, unknown> | null> {
  try {
    const { output } = await host.call('plugin.request', { name, input, timeoutMs: TIMEOUT_MS }, { timeoutMs: TIMEOUT_MS })
    return output && typeof output === 'object' && !Array.isArray(output) ? (output as Record<string, unknown>) : null
  } catch (error) {
    set(note, 'No answer from Heyfleet: ' + (error as Error).message)
    return null
  }
}

// Each request takes the next number; an answer of the state is shown only
// when no request was started after it, so a slow answer never overwrites a
// newer state.
let latest = 0

async function refresh() {
  const mine = ++latest
  const answer = await request('state')
  if (answer && mine === latest) set(state, answer as unknown as State)
}

async function change(input: Change) {
  if (read(busy)) return
  set(busy, true)
  try {
    const mine = ++latest
    const answer = await request('change', input)
    if (answer) {
      if (typeof answer.text === 'string') set(note, answer.text)
      else if (typeof answer.error === 'string') set(note, answer.error)
      if (answer.state && typeof answer.state === 'object' && mine === latest) set(state, answer.state as State)
    }
    await refresh()
  } finally {
    set(busy, false)
  }
}

// Whether the person can see the panel, from its context; the panel reads it
// while it draws, so it is drawn again when that changes, and asks again when it
// has become visible.
let seen: PanelContext['visible'] | null = null
let wasVisible = true

export function setup(ctx: PanelContext) {
  seen = ctx.visible
  wasVisible = read(ctx.visible)
  void refresh()
  const timer = setInterval(() => {
    if (read(ctx.visible) && !read(busy)) void refresh()
  }, REFRESH_MS)
  // In Orca's test kit the panel runs in Node: the timer must not keep it alive.
  ;(timer as unknown as { unref?: () => void }).unref?.()
  return () => {
    clearInterval(timer)
    seen = null
  }
}

function watchVisible() {
  const visible = seen ? read(seen) : true
  if (visible && !wasVisible) Promise.resolve().then(() => refresh())
  wasVisible = visible
}

const appOf = (address: string | null) => (address ? address.split('/')[2] ?? '' : '')

// The look (2026-12-26): one card for who this app is, one card for each friend
// and each entry of "added you", and the mailboxes as one list. What a row
// says comes first and stronger; ids, codes, times and explanations are
// quieter; the main action of a card stands out and Remove stays quiet.

function Section({ title, children }: { title: string; children?: OrcaNode }) {
  return (
    <Stack gap="sm">
      <Heading level={3}>{title}</Heading>
      {children}
    </Stack>
  )
}

function FriendRow({ friend, line }: { friend: Friend; line: string }) {
  const app = appOf(friend.address)
  const waiting = friend.state === 'friend' ? '' : friend.state === 'added' ? 'added, waiting for their answer' : 'waiting for their card'
  return (
    <Box border radius="md" padding="sm" gap="xs">
      <Box direction="row" justify="between" align="center" gap="sm">
        <Box grow gap="none">
          <Text weight="medium">{friend.address ?? '(no card yet)'}</Text>
        </Box>
        <Box shrink={false}>
          <Button variant="ghost" size="sm" disabled={read(busy)} onPress={() => change({ action: 'remove', code: friend.code })}>Remove</Button>
        </Box>
      </Box>
      <Box direction="row" align="center" gap="sm" wrap>
        <Badge>{app ? `app: ${app}` : 'app: not known yet'}</Badge>
        {waiting ? <Text muted size="sm">{waiting}</Text> : null}
      </Box>
      {friend.state === 'friend' && friend.address ? (
        <Stack gap="xs">
          <Switch
            label="Start at once"
            checked={friend.jobs === 'at-once'}
            disabled={read(busy)}
            onChange={(checked) => change({ action: 'jobs', address: friend.address as string, start: checked ? 'at-once' : 'ask' })}
          />
          <Text muted size="sm">{friend.jobs === 'at-once' ? 'Jobs start at once.' : 'Ask me each time.'}</Text>
          <Text muted size="xs">{line}</Text>
        </Stack>
      ) : null}
    </Box>
  )
}

function AddedRow({ entry }: { entry: AddedYou }) {
  return (
    <Box border radius="md" padding="sm" direction="row" align="center" gap="sm">
      <Box grow gap="xs">
        <Text weight="medium">{entry.address ?? '(no card yet)'}</Text>
        <Text muted size="xs">{entry.account ? `account ${entry.account} · ` : ''}came {new Date(entry.received).toLocaleString()}</Text>
        <Code>{entry.code}</Code>
      </Box>
      <Box shrink={false}>
        <Button size="sm" variant="solid" disabled={read(busy)} onPress={() => change({ action: 'add', code: entry.code })}>Add</Button>
      </Box>
    </Box>
  )
}

// A mailbox row: its name, the chat that holds it (title first, then the id
// and since when), an Open chat button when the worker says `press`, and a
// quiet Free button for held named chats (never for a bot's Home Chat or an
// unheld row; 2026-12-31).
function MailboxRow({ box }: { box: Mailbox }) {
  const tag = box.homeChat ? 'the Home Chat' : box.fallback ? 'the fallback name' : null
  const held = box.homeChat || box.chat
  const canFree = !box.homeChat && typeof box.chat === 'string' && box.chat !== ''
  const mailbox = `${box.bot}/${box.name}`
  const meta = [box.chat ? `chat ${box.chat}` : null, !box.homeChat && box.chat && box.sinceText ? `since ${box.sinceText}` : null]
    .filter(Boolean)
    .join(' · ')
  const hasActions = box.press === true || canFree
  return (
    <Box paddingX="sm" paddingY="xs" gap="none">
      <Box direction="row" justify="between" align="center" gap="sm">
        <Text weight="medium">{box.bot}/{box.name}</Text>
        {hasActions ? (
          <Box direction="row" align="center" gap="sm" shrink={false}>
            {tag ? <Badge>{tag}</Badge> : null}
            {box.press === true ? (
              <Button size="sm" disabled={read(busy)} onPress={() => change({ action: 'open', mailbox })}>Open chat</Button>
            ) : null}
            {canFree ? (
              <Button variant="ghost" size="sm" disabled={read(busy)} onPress={() => change({ action: 'free', mailbox, chat: box.chat as string })}>Free</Button>
            ) : null}
          </Box>
        ) : tag ? <Badge>{tag}</Badge> : null}
      </Box>
      {box.title ? <Text size="sm">{box.title}</Text> : null}
      {held ? null : <Text muted size="sm">no chat holds it now</Text>}
      {meta ? <Text muted size="xs">{meta}</Text> : null}
      {box.homeChat && box.fallback ? <Text muted size="xs">the fallback name</Text> : null}
    </Box>
  )
}

export default function Panel() {
  watchVisible()
  const s = read(state)
  const said = read(note)
  if (!s) return <Stack gap="md"><Text muted>Loading Heyfleet…</Text>{said ? <Text muted size="xs">{said}</Text> : null}</Stack>
  if (s.error) {
    return (
      <Stack gap="md">
        <Callout tone="warning" title="Heyfleet">{s.error}</Callout>
        <Row><Button size="sm" icon="refresh" onPress={() => refresh()}>Refresh</Button></Row>
      </Stack>
    )
  }
  if (!s.setup) {
    return (
      <Stack gap="md">
        <Callout tone="accent" title="Heyfleet is not set up for Orca yet">
          Ask one of your Orca bots to set up Heyfleet for you.
        </Callout>
        {s.problem ? <Text muted size="sm">{s.problem}</Text> : null}
        <Row><Button size="sm" icon="refresh" onPress={() => refresh()}>Refresh</Button></Row>
      </Stack>
    )
  }
  const line = s.atOnceLine ?? ''
  const friends = s.friends ?? []
  const added = s.addedYou ?? []
  const boxes = s.mailboxes ?? []
  return (
    <Stack gap="lg">
      <Stack gap="sm">
        <Row gap="sm" align="center" justify="between">
          <Heading level={2}>{s.app ?? 'Orca'}</Heading>
          <Badge tone={s.connected ? 'success' : 'warning'}>{s.connected ? 'connected' : 'not connected'}</Badge>
        </Row>
        {s.problem ? <Text tone="warning" size="sm">{s.problem}</Text> : null}
        <Box border radius="md" padding="sm" gap="sm">
          <Box gap="none">
            <Text muted size="xs">Address</Text>
            <Text>{s.address ?? ''}</Text>
          </Box>
          <Box gap="xs">
            <Text muted size="xs">Friend code</Text>
            <Code>{s.code ?? ''}</Code>
            <Row><Button size="sm" variant="solid" icon="copy" disabled={read(busy)} onPress={() => change({ action: 'copy' })}>Copy friend code</Button></Row>
          </Box>
        </Box>
        <Input
          label="Add a friend"
          placeholder="their whole friend code"
          disabled={read(busy)}
          onSubmit={(code) => {
            const whole = code.trim()
            if (whole) void change({ action: 'add', code: whole })
          }}
        />
      </Stack>
      <Section title="Friends">
        {friends.length === 0 ? <Text muted size="sm">No friends yet.</Text> : null}
        {friends.map((friend) => <FriendRow key={friend.code} friend={friend} line={line} />)}
      </Section>
      <Section title="Added you, not added by you yet">
        {added.length === 0 ? <Text muted size="sm">Nobody.</Text> : null}
        {added.map((entry) => <AddedRow key={entry.code} entry={entry} />)}
      </Section>
      <Section title="Mailboxes">
        {boxes.length === 0 ? <Text muted size="sm">None.</Text> : (
          <Box border radius="md" paddingY="xs" gap="xs">
            {boxes.map((box, i) => (
              <Stack key={`${box.bot}/${box.name}`} gap="xs">
                {i > 0 ? <Separator /> : null}
                <MailboxRow box={box} />
              </Stack>
            ))}
          </Box>
        )}
        <Text muted size="xs">To give a name to another chat, tell the agent in that chat.</Text>
      </Section>
      <Stack gap="xs">
        <Separator />
        <Box direction="row" justify="between" align="center" gap="sm">
          <Box grow>
            <Text muted size="xs">{said}</Text>
          </Box>
          <Box shrink={false}>
            <Button size="sm" variant="ghost" icon="refresh" disabled={read(busy)} onPress={() => refresh()}>Refresh</Button>
          </Box>
        </Box>
      </Stack>
    </Stack>
  )
}
