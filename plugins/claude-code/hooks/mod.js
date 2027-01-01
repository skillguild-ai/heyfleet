// The mod of Heyfleet's Claude Code plugin: the choice of a job and the panel,
// drawn by Claude Code itself (spec chat-views "Where each app shows the
// choice and the panel", "The panel button of Claude Code only in chats that
// use Heyfleet", "A press is checked against the record" and "The panel of an
// app"; design.md of the change hand-over-jobs-with-trust-per-friend,
// decisions 12, 18, 40, 43, 44 and 70; 2026-12-25).
//
// Claude Code drew an MCP App page but refused a press on it, so this module,
// which Claude Code loads into its own process (hooks.json `modules`), draws
// the choice below the row of the agent's call of show_choice, a button above
// the prompt and the panel in a pane at the right. It holds no data of its
// own: it asks the plugin's tool server, through the tools that only a page or
// a mod may call (choice_state, choice_press, panel_state, panel_change), and
// every press is checked against the record there. It imports nothing,
// because Claude Code loads it alone; it reads no file and starts no program:
// the press on a held mailbox row is a link that the app opens itself.
//
// It changes no component of the app unless it runs in the Claude desktop app
// and the plugin's tool server answers there; everywhere else (the command
// line, an Orca chat, where the plugin's server lists no tools) every
// component passes as it came.

// The plugin's server, as Claude Code lists it: plugin:<the name in
// plugin.json>:<the key of the server in .mcp.json>; and the exact start of
// the names under which Claude Code gives the agent its tools.
const PLUGIN = 'heyfleet';
const SERVER = 'heyfleet';
export const SERVER_NAME = `plugin:${PLUGIN}:${SERVER}`;
export const TOOL_PREFIX = `mcp__plugin_${PLUGIN}_${SERVER}__`;
export const PANE_ID = 'heyfleet-panel';

// A read of the choice's state or of the panel that is younger than this is
// fresh: a drawing asks again only when no read is fresh, so that the redraw
// that a read asks for does not start another read.
export const FRESH_MS = 2000;
// A first lookup of the panel that failed is tried again by a later drawing, at
// most this many times, each this long after the last try.
export const LOOK_RETRIES = 3;
export const LOOK_RETRY_MS = 1000;
// A drawing waits this long at most for a lookup; a redraw is asked for when
// it ends.
const LOOK_WAIT_MS = 1500;
// While the pane is open and shown, it reads the panel again this often, so
// that a name that moved to another chat shows its new holder, and its link,
// without a press of Refresh.
export const PANE_REREAD_MS = 5000;

// The tools that the agent calls, by their full names; the page-only tools do
// not count, and neither does a tool of another server. These are the only
// calls that the mod's tool.call hook hears: Claude Code gives a mod the
// model's copy of the answer to its own $.mcp.call (no structuredContent) when
// one of the mod's own tool.call hooks hears that call, and a hook with no
// matcher, or with a RegExp, hears every call. The mod then never saw the
// state of panel_state or choice_state and never switched on (Claude Code
// 2.1.358, 2026-12-26). Exact names leave the page-only tools unheard.
// `claude plugin validate` shows this matcher only as `tool.call{tool=?}`; the
// list is seen working in the engine itself, not in the validator.
const AGENT_TOOL_NAMES = [
  'mcp__plugin_heyfleet_heyfleet__whoami',
  'mcp__plugin_heyfleet_heyfleet__send',
  'mcp__plugin_heyfleet_heyfleet__inbox',
  'mcp__plugin_heyfleet_heyfleet__friends',
  'mcp__plugin_heyfleet_heyfleet__log',
  'mcp__plugin_heyfleet_heyfleet__show_choice',
  'mcp__plugin_heyfleet_heyfleet__open_panel',
];
const AGENT_TOOLS = new Set(AGENT_TOOL_NAMES.map((name) => name.slice(TOOL_PREFIX.length)));
const toolOf = (name) => (typeof name === 'string' && name.startsWith(TOOL_PREFIX) ? name.slice(TOOL_PREFIX.length) : null);
const agentTool = (name) => AGENT_TOOLS.has(toolOf(name));
const showChoice = (name) => toolOf(name) === 'show_choice';

const NOT_SET_UP = /^not set up:/;

const textOf = (result) =>
  Array.isArray(result?.content) ? result.content.map((c) => (typeof c?.text === 'string' ? c.text : '')).join('') : '';
// The state in an answer: its structuredContent, or else the JSON object in its
// last text block, but only when that object has the shape of the answer of the
// tool that was asked. Claude Code gives the mod the model's copy of an answer,
// with no optional field, whenever a hook may redact it, and a user's own
// PostToolUse hook with the matcher '*' is such a hook for every call; that copy
// holds the structured result's JSON as its last block, in place of the
// server's text. Such a hook may also replace the answer with a text of its
// own, even a JSON object such as {"redacted":true}: that is no state, or the
// mod would draw a panel the server never gave. An answer of about 50,000
// characters or more is saved to a file in that copy and gives no state
// (Claude Code 2.1.358, 2026-12-26). An error gives no state.
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const CHOICE_STATES = new Set(['waits', 'started', 'ended', 'none']);
const panelShape = (v) =>
  isObject(v) &&
  typeof v.app === 'string' &&
  typeof v.connected === 'boolean' &&
  Array.isArray(v.friends) &&
  Array.isArray(v.addedYou) &&
  Array.isArray(v.mailboxes);
const choiceShape = (v) => isObject(v) && typeof v.id === 'string' && CHOICE_STATES.has(v.state);
const changeShape = (v) =>
  isObject(v) && isObject(v.result) && typeof v.result.status === 'string' && (v.state === null || panelShape(v.state));
const SHAPES = { panel_state: panelShape, panel_change: changeShape, choice_state: choiceShape, choice_press: choiceShape };

const structured = (result, tool) => {
  if (isObject(result?.structuredContent)) return result.structuredContent;
  if (!result || result.isError || !Array.isArray(result.content)) return null;
  const last = result.content.filter((c) => typeof c?.text === 'string').at(-1);
  if (!last) return null;
  let value;
  try {
    value = JSON.parse(last.text);
  } catch {
    return null;
  }
  return SHAPES[tool]?.(value) ? value : null;
};
const messageOf = (error) => (error instanceof Error ? error.message : String(error));

const pad = (n) => String(n).padStart(2, '0');
function localTime(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

// At most `ms` of waiting for `promise`; it goes on afterwards. The wait is a
// timer of Claude Code's clock (`$.clock.after`): a module's own environment
// is not promised to have one, and Claude Code's scan refuses a `$` event that
// is read or tested instead of called, so there is no other way to wait.
function within($, promise, ms) {
  let timer = null;
  return Promise.race([
    Promise.resolve(promise).finally(() => {
      try {
        timer?.cancel?.();
      } catch {
        // gone already
      }
    }),
    new Promise((resolve) => {
      timer = $.clock.after(ms, resolve);
    }),
  ]);
}

// ------------------------------------------------------------ the state
//
// Claude Code scans a hooks module before it loads it, and refuses the whole
// module when `$` is passed to a function that is not declared at the top of
// the file, or when a `$` event is read, tested or reached with `?.` instead
// of called (`claude plugin validate`, Claude Code 2.1.358, 2026-12-26). So
// the state lives here, at the top, and so does every function that takes
// `$`; `register` only names the hooks.

// Whether the mod is on in this process: the desktop app (read once), and the
// plugin's tool server, known from an answer of panel_state that only that
// server gives ('ours'), else 'unknown'.
const gate = { desktop: null, server: 'unknown', tries: 0, lastTry: 0 };
// The panel's state, shared by every chat of the process. Requests go in
// order, as on the panel page (core/panel.js): one change at a time, a refresh
// asked during a change waits for it, and a reply that a newer request
// replaced is not drawn.
const panel = { state: null, text: null, readAt: 0, latest: 0, inflight: null, inflightSeq: 0, busy: false, refreshWanted: false, note: '' };
// The state of each job, by its id, shared by every row of that job.
const jobs = new Map();
// What the mod knows of each chat, by its session id; nothing is kept.
const sessions = new Map();
// The timer that reads the open pane again.
const paneTimer = { timer: null };

function sessionOf(id) {
  let s = sessions.get(id);
  if (!s) {
    s = { id, used: false, scanned: null };
    sessions.set(id, s);
  }
  return s;
}
async function current($) {
  return sessionOf(await $.session.id());
}
function jobOf(id) {
  let job = jobs.get(id);
  if (!job) {
    job = { id, state: null, note: '', readAt: 0, old: true, latest: 0, inflight: null, inflightSeq: 0, busy: false };
    jobs.set(id, job);
  }
  return job;
}

function redraw($) {
  try {
    Promise.resolve($.ui.invalidate('ui.render')).catch(() => {});
  } catch {
    // nothing to redraw
  }
}
async function call($, tool, args = {}) {
  const result = await $.mcp.call(SERVER_NAME, tool, args, { asApp: true });
  return result && typeof result === 'object' ? result : {};
}

async function desktop($) {
  if (gate.desktop === null) gate.desktop = (await $.env.get('CLAUDE_CODE_ENTRYPOINT')) === 'claude-desktop';
  return gate.desktop;
}
const isOn = () => gate.desktop === true && gate.server === 'ours';

// ------------------------------------------------------------ the panel's state

function takePanelAnswer(result) {
  const state = structured(result, 'panel_state');
  const text = textOf(result);
  if (state && !result.isError) {
    panel.state = state;
    panel.text = null;
    gate.server = 'ours';
  } else if (result.isError && NOT_SET_UP.test(text)) {
    panel.state = null;
    panel.text = text;
    gate.server = 'ours';
  } else {
    panel.state = null;
    panel.text = text || 'Heyfleet gave no answer.';
  }
}

// Asks panel_state, unless a change runs (then it waits for the change) or the
// newest request is in flight already (then that one is shared).
function refreshPanel($) {
  if (panel.busy) {
    panel.refreshWanted = true;
    return Promise.resolve();
  }
  if (panel.inflight && panel.inflightSeq === panel.latest) return panel.inflight;
  const mine = ++panel.latest;
  const asked = (async () => {
    try {
      const result = await call($, 'panel_state');
      if (mine !== panel.latest) return;
      takePanelAnswer(result);
    } catch (error) {
      if (mine !== panel.latest) return;
      panel.state = null;
      panel.text = `No link to Heyfleet: ${messageOf(error)}`;
    } finally {
      if (mine === panel.latest) panel.readAt = Date.now();
    }
  })().finally(() => {
    if (panel.inflight === asked) panel.inflight = null;
    if (gate.server !== 'ours') gate.lastTry = Date.now();
    redraw($);
  });
  panel.inflight = asked;
  panel.inflightSeq = mine;
  return asked;
}

// The first lookup of the process, and a bounded number of tries again on
// later drawings while the server has not answered.
function lookUp($) {
  if (gate.server === 'ours') return Promise.resolve();
  if (panel.inflight) return panel.inflight;
  if (gate.tries > LOOK_RETRIES) return Promise.resolve();
  if (gate.tries > 0 && Date.now() - gate.lastTry < LOOK_RETRY_MS) return Promise.resolve();
  gate.tries += 1;
  return refreshPanel($);
}

// Whether this chat called one of this plugin's tools before, as its own
// record in the app says (a chat that was started again). Read in memory only;
// what compaction took out of the record is not seen.
async function calledBefore($) {
  try {
    const rows = await $.session.messages({ as: 'api' });
    return (
      Array.isArray(rows) &&
      rows.some((row) => Array.isArray(row?.content) && row.content.some((b) => b?.type === 'tool_use' && agentTool(b.name)))
    );
  } catch {
    return false;
  }
}

// Everything a drawing needs to know whether the mod is on: the desktop app
// (no call at all outside it), the chat's record, and the server.
async function look($, s) {
  if (!(await desktop($))) return;
  if (!s.scanned) {
    s.scanned = calledBefore($).then((called) => {
      if (called) s.used = true;
    });
  }
  await s.scanned;
  await lookUp($);
}
async function lookWithin($, s) {
  try {
    await within($, look($, s), LOOK_WAIT_MS);
  } catch {
    // not on
  }
}

const holdsName = (s) => Array.isArray(panel.state?.mailboxes) && panel.state.mailboxes.some((m) => m?.chat === s.id);
const usesHeyfleet = (s) => isOn() && (s.used || holdsName(s));

// After a change of any kind, every job's state and the panel are asked again
// at their next drawing; the panel at once.
function markJobsOld() {
  for (const job of jobs.values()) job.old = true;
}
function afterChange($) {
  markJobsOld();
  void refreshPanel($);
}

// A call of one of this plugin's tools by the agent: the chat uses Heyfleet
// now, and what the pane and the choices show is asked again, since the call
// may have changed it. The call itself goes on as it is.
async function onToolCall($, e, next) {
  let s = null;
  if (agentTool(e?.tool)) {
    try {
      s = await current($);
      s.used = true;
    } catch {
      s = null;
    }
  }
  try {
    return await next(e);
  } finally {
    if (s) {
      void desktop($)
        .then((onDesktop) => {
          if (onDesktop) afterChange($);
        })
        .catch(() => {})
        .finally(() => redraw($));
    }
  }
}

// ------------------------------------------------------------ the button

async function drawButton($, e, next) {
  if (e?.props?.hasSurvey) return next(e);
  const s = await current($);
  await lookWithin($, s);
  if (!usesHeyfleet(s)) return next(e);
  const { Box, Button } = $.ui.resolve(e);
  return Box({
    flexDirection: 'row',
    children: [
      Button({
        key: 'heyfleet',
        label: 'Heyfleet',
        onPress: async () => {
          await refreshPanel($);
          await $.ui.open({ id: PANE_ID, title: 'Heyfleet', focus: true, closeOnEscape: true });
          startPaneTimer($);
          redraw($);
        },
      }),
    ],
  });
}

// ------------------------------------------------------------ the pane

// While the pane is open, one timer of Claude Code's clock reads the panel
// again every PANE_REREAD_MS, when the pane is the one shown; it stops when
// the pane closes. A read in flight is shared and a change runs first
// (refreshPanel), and a read is drawn only through the redraw it asks for, so
// the timer starts no loop.
function stopPaneTimer() {
  const { timer } = paneTimer;
  paneTimer.timer = null;
  try {
    timer?.cancel?.();
  } catch {
    // stopped already
  }
}
async function paneTick($) {
  let panes;
  try {
    panes = await $.ui.panes();
  } catch {
    return;
  }
  const pane = Array.isArray(panes) ? panes.find((p) => p?.id === PANE_ID) : undefined;
  if (!pane) {
    stopPaneTimer();
    return;
  }
  if (pane.isShown !== true) return;
  await refreshPanel($);
}
function startPaneTimer($) {
  if (paneTimer.timer || !isOn()) return;
  try {
    paneTimer.timer = $.clock.every(PANE_REREAD_MS, () => {
      void paneTick($).catch(() => {});
    });
  } catch {
    paneTimer.timer = null;
  }
}
async function onClose($, e, next) {
  if (e?.id === PANE_ID) stopPaneTimer();
  return next(e);
}

async function drawPane($, e, next) {
  if (e?.requestId !== PANE_ID) return next(e);
  const s = await current($);
  await lookWithin($, s);
  if (!isOn()) return next(e);
  startPaneTimer($);
  if (!panel.busy && Date.now() - panel.readAt >= FRESH_MS) await within($, refreshPanel($), LOOK_WAIT_MS);
  return drawPanel($, e);
}

// One change at a time; its answer carries the state after it.
async function changePanel($, args) {
  if (panel.busy) return;
  panel.busy = true;
  const mine = ++panel.latest;
  panel.note = 'Working';
  redraw($);
  try {
    const result = await call($, 'panel_change', args);
    const sc = structured(result, 'panel_change');
    const said = (typeof sc?.result?.text === 'string' ? sc.result.text : '') || textOf(result);
    if (mine === panel.latest) {
      if (sc?.state && typeof sc.state === 'object') {
        panel.state = sc.state;
        panel.text = null;
        panel.readAt = Date.now();
      } else if (sc && 'state' in sc) {
        // Made, but not read again: the old lists are cleared.
        panel.state = null;
        panel.text = `The panel could not be refreshed${sc.stateError ? `: ${sc.stateError}` : '.'}`;
        panel.readAt = Date.now();
      } else {
        // Text-only MCP error copy (e.g. a redacted stale-holder refusal without
        // structuredContent): request fresh panel_state so stale rows repaint.
        panel.refreshWanted = true;
      }
    }
    panel.note = said;
  } catch (error) {
    panel.note = `Not done: ${messageOf(error)}`;
  } finally {
    panel.busy = false;
    markJobsOld();
    if (panel.refreshWanted) {
      panel.refreshWanted = false;
      void refreshPanel($);
    }
    redraw($);
  }
}

function drawPanel($, e) {
  const { Box, Text, Button, Input, Link } = $.ui.resolve(e);
  const text = (value, extra = {}) => Text({ ...extra, children: [String(value)] });
  const change = (args) => () => changePanel($, args);
  const refresh = Button({
    key: 'refresh',
    label: 'Refresh',
    onPress: async () => {
      panel.note = '';
      await refreshPanel($);
      redraw($);
    },
  });
  // The look (2026-12-26): one framed group for who this app is, one for
  // each friend and each entry of "added you", and the mailboxes as one
  // framed list; labels, codes and explanations dim, more space between
  // groups than inside one. A row of the desktop does not wrap, so a row
  // that holds a text and a button may wrap.
  const group = (rows, extra = {}) => Box({ flexDirection: 'column', borderStyle: 'round', paddingX: 1, gap: 'xs', ...extra, children: rows });
  const section = (title, rows) => Box({ flexDirection: 'column', gap: 'xs', children: [text(title, { bold: true }), ...rows] });
  const spread = (rows) => Box({ flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between', columnGap: 'md', rowGap: 'xs', children: rows });
  const children = [text('Heyfleet in Claude Code', { bold: true, size: 'heading' })];
  const p = panel.state;
  if (!p) {
    children.push(text(panel.text ?? 'Asking Heyfleet...'), refresh);
    if (panel.note) children.push(text(panel.note, { dimColor: true }));
    return Box({ flexDirection: 'column', gap: 'md', children });
  }
  const friends = Array.isArray(p.friends) ? p.friends : [];
  const addedYou = Array.isArray(p.addedYou) ? p.addedYou : [];
  const mailboxes = Array.isArray(p.mailboxes) ? p.mailboxes : [];
  children.push(
    text((p.connected ? 'Connected' : `Not connected${p.problem ? `: ${p.problem}` : ''}`) + (p.codeProblem ? ` Friend code not available: ${p.codeProblem}` : ''), { dimColor: p.connected === true }),
  );
  const own = [text('Address', { dimColor: true }), text(p.address ?? ''), text('Friend code', { dimColor: true }), text(p.code ?? '')];
  if (typeof p.code === 'string' && p.code !== '') {
    own.push(
      Box({
        flexDirection: 'row',
        children: [
          Button({
            key: 'copy',
            label: 'Copy friend code',
            onPress: async (press) => {
              let copied = false;
              try {
                copied = (await $.ui.copy({ text: p.code, surface: press?.surface }))?.isCopied === true;
              } catch {
                copied = false;
              }
              panel.note = copied ? 'Copied' : 'Not copied: select the code above and copy it with the keys of your computer';
              redraw($);
            },
          }),
        ],
      }),
    );
  }
  children.push(
    group(own),
    section('Add a friend', [
      Input({
        key: 'add-code',
        placeholder: 'the whole friend code of the other app',
        submitLabel: 'Add',
        onSubmit: (value) => {
          const code = typeof value === 'string' ? value.trim() : '';
          if (code !== '') return change({ action: 'add', code })();
          return undefined;
        },
      }),
    ]),
  );
  const friendRows = friends.length === 0 ? [text('No friends yet', { dimColor: true })] : [];
  for (const f of friends) {
    const rows = [
      spread([
        text(`${f.address ?? '(no card yet)'}${f.state !== 'friend' ? ` — ${f.state}` : ''}`, { bold: true }),
        Button({ key: `remove:${f.code}`, label: 'Remove', onPress: change({ action: 'remove', code: f.code }) }),
      ]),
      ...(f.account ? [text(`account ${f.account}`, { dimColor: true })] : []),
      text(f.code ?? '', { dimColor: true }),
    ];
    if (f.state === 'friend') {
      rows.push(
        Box({
          flexDirection: 'row',
          flexWrap: 'wrap',
          columnGap: 'xs',
          rowGap: 'xs',
          children: [
            text('Jobs:', { dimColor: true }),
            Button({ key: `ask:${f.code}`, label: `${f.jobs === 'ask' ? '● ' : '○ '}ask me each time`, onPress: change({ action: 'jobs', address: f.address, start: 'ask', code: f.code }) }),
            Button({ key: `at-once:${f.code}`, label: `${f.jobs === 'at-once' ? '● ' : '○ '}start at once`, onPress: change({ action: 'jobs', address: f.address, start: 'at-once', code: f.code }) }),
          ],
        }),
        text(p.atOnceLine ?? '', { dimColor: true }),
      );
    }
    friendRows.push(group(rows, { key: `friend:${f.code}` }));
  }
  const addedRows = addedYou.length === 0 ? [text('Nobody', { dimColor: true })] : [];
  for (const a of addedYou) {
    addedRows.push(
      group(
        [
          spread([
            text(a.address ?? '(no card yet)', { bold: true }),
            Button({ key: `add:${a.code}`, label: 'Add', onPress: change({ action: 'add', code: a.code }) }),
          ]),
          ...(a.account || Number.isFinite(a.received)
            ? [text([a.account ? `account ${a.account}` : '', Number.isFinite(a.received) ? `came ${localTime(a.received)}` : ''].filter(Boolean).join(' — '), { dimColor: true })]
            : []),
          text(a.code ?? '', { dimColor: true }),
        ],
        { key: `added:${a.code}` },
      ),
    );
  }
  const boxRows = [];
  for (const m of mailboxes) {
    const name = `${m.bot}/${m.name}`;
    const held = typeof m.chat === 'string' && m.chat !== '';
    const where = held ? `chat ${m.chat} since ${localTime(m.since)}` : 'held by no chat';
    const line = `${name} — ${where}${m.fallback ? ' — the fallback name' : ''}`;
    // A held row with a press is a link to its chat, which the app opens
    // itself when the user clicks it; the plugin starts no program. The row
    // and its link come from the same read of the panel, so the press opens
    // the chat that the row shows. The press is off until the live checks
    // of step 11 (decision 70). A held non-Orca-home row also offers a quiet
    // Free button passing the shown chat id (2026-12-31).
    const label =
      m.press === true && typeof m.link === 'string' && m.link !== ''
        ? Text({ children: [Link({ href: m.link, label: line })] })
        : text(line);
    boxRows.push(
      held && m.homeChat !== true
        ? spread([label, Button({ key: `free:${name}:${m.chat}`, label: 'Free', onPress: change({ action: 'free', mailbox: name, chat: m.chat }) })])
        : label,
    );
  }
  children.push(
    section('Friends', friendRows),
    section('Added you, not added by you yet', addedRows),
    section('Mailboxes of this app on this computer', [
      ...(boxRows.length > 0 ? [group(boxRows)] : []),
      text('A name moves to another chat when you tell the agent in that chat.', { dimColor: true }),
    ]),
    spread(panel.note ? [text(panel.note, { dimColor: true }), refresh] : [refresh]),
  );
  return Box({ flexDirection: 'column', gap: 'md', children });
}

// ------------------------------------------------------------ the choice

// Claude Code folds tool calls into one line: while the mod is on, the group
// that holds a call of show_choice is unfolded, so that its row and the choice
// are seen.
async function drawToolGroup($, e, next) {
  const calls = Array.isArray(e?.props?.calls) ? e.props.calls : [];
  if (!calls.some((c) => showChoice(c?.tool))) return next(e);
  await lookWithin($, await current($));
  return isOn() ? next({ ...e, props: { ...e.props, isExpanded: true } }) : next(e);
}

// The state of a job, asked again unless the newest read is in flight; a reply
// that a press replaced is not drawn.
function readJob($, job) {
  if (job.inflight && job.inflightSeq === job.latest) return job.inflight;
  const mine = ++job.latest;
  job.old = false;
  const asked = (async () => {
    try {
      const result = await call($, 'choice_state', { id: job.id });
      if (mine !== job.latest) return;
      const state = structured(result, 'choice_state');
      job.state = state;
      job.note = state ? '' : textOf(result) || 'Heyfleet gave no state for this job.';
    } catch (error) {
      if (mine !== job.latest) return;
      job.note = `Heyfleet could not be asked: ${messageOf(error)}`;
    } finally {
      if (mine === job.latest) job.readAt = Date.now();
    }
  })().finally(() => {
    if (job.inflight === asked) job.inflight = null;
    redraw($);
  });
  job.inflight = asked;
  job.inflightSeq = mine;
  return asked;
}
const needsRead = (job) => !job.busy && (job.old || Date.now() - job.readAt >= FRESH_MS);

async function drawToolUse($, e, next) {
  const p = e?.props ?? {};
  const id = p.input && typeof p.input === 'object' ? p.input.id : undefined;
  if (!showChoice(p.tool) || p.isRunning || p.isErrored || typeof id !== 'string' || id === '') return next(e);
  await lookWithin($, await current($));
  if (!isOn()) return next(e);
  const job = jobOf(id);
  if (needsRead(job)) void readJob($, job);
  if (job.inflight) await within($, job.inflight, LOOK_WAIT_MS);
  // The agent's call stays in view; the choice stands below it.
  const row = await next(e);
  const { Box } = $.ui.resolve(e);
  return Box({ flexDirection: 'column', children: [row, ...choiceRows($, e, job)] });
}

// A press on the choice of a job: checked against the record by the tool
// server, which answers the state after it.
async function pressChoice($, job, pressed) {
  if (job.busy) return;
  job.busy = true;
  const mine = ++job.latest;
  job.note = 'Sending your choice to Heyfleet...';
  redraw($);
  let note = '';
  try {
    const result = await call($, 'choice_press', { id: job.id, choice: pressed });
    const state = structured(result, 'choice_press');
    if (state && mine === job.latest) {
      job.state = state;
      job.readAt = Date.now();
    } else if (!state) note = `Not recorded: ${textOf(result) || 'Heyfleet gave no clear answer'}.`;
  } catch (error) {
    note = `Not recorded: ${messageOf(error)}.`;
  }
  job.busy = false;
  // Another job of the same sender, and the panel, may have changed too.
  markJobsOld();
  job.old = note !== '';
  job.note = note;
  void refreshPanel($);
  if (note) await readJob($, job);
  job.note = note;
  redraw($);
}

function senderVersionSuffix(s) {
  if (s.senderVersionState === 'known' && typeof s.senderVersion === 'string' && s.senderVersion !== '') {
    return ` · Heyfleet ${s.senderVersion} (unverified)`;
  }
  if (s.senderVersionState === 'none') return ' · Heyfleet: no valid version received';
  return ' · Heyfleet version not recorded';
}

function choiceRows($, e, job) {
  const { Box, Text, Button } = $.ui.resolve(e);
  const text = (value, extra = {}) => Text({ ...extra, children: [String(value)] });
  const press = (pressed) => () => pressChoice($, job, pressed);
  const s = job.state;
  const children = [text(`Heyfleet: the choice of job ${job.id}`, { bold: true })];
  if (s) {
    if (s.app) {
      children.push(
        text(`From ${s.app}${s.machine ? ` on ${s.machine}` : ''}${s.from ? ` (${s.from})` : ''}${senderVersionSuffix(s)}`),
      );
    }
    if (typeof s.text === 'string' && s.text !== '') children.push(text(s.text));
    if (s.state === 'waits') {
      children.push(
        Box({
          flexDirection: 'row',
          columnGap: 2,
          children: [
            Button({ key: 'start', label: 'Start', onPress: press('start') }),
            Button({ key: 'do-not', label: 'Do not', onPress: press('do-not') }),
            Button({ key: 'always', label: 'From now on always start', onPress: press('always') }),
          ],
        }),
      );
      if (typeof s.line === 'string') children.push(text(s.line, { dimColor: true }));
    }
    if (typeof s.said === 'string' && s.said !== '') children.push(text(s.said));
  } else if (!job.note) {
    children.push(text('Asking Heyfleet for the state of this job...'));
  }
  if (job.note) children.push(text(job.note, { dimColor: true }));
  return children;
}

// ------------------------------------------------------------ the hooks

export function register(on) {
  on('tool.call', { tool: AGENT_TOOL_NAMES }, onToolCall);
  on('ui.render', { component: 'AbovePrompt' }, drawButton);
  on('ui.close', onClose);
  on('ui.render', { component: 'Pane' }, drawPane);
  on('ui.render', { component: 'ToolGroup' }, drawToolGroup);
  on('ui.render', { component: 'ToolUse' }, drawToolUse);
}
