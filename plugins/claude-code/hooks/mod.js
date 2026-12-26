// The mod of Heyfleet's Claude Code plugin: the choice of a job and the panel,
// drawn by Claude Code itself (spec chat-views "Where each app shows the
// choice and the panel", "The panel button of Claude Code only in chats that
// use Heyfleet", "A press is checked against the record" and "The panel of an
// app"; design.md of the change hand-over-jobs-with-trust-per-friend,
// decisions 12, 18, 40, 43, 44 and 70; 2026-12-25).
//
// Claude Code drew an MCP App page but refused a press on it, so this module,
// which Claude Code loads into its own process (hooks.json `modules`), draws
// the choice in the row of the agent's call of show_choice, a button above the
// prompt and the panel in a pane at the right. It holds no data of its own: it
// asks the plugin's tool server each time, through the tools that only a page
// or a mod may call (choice_state, choice_press, panel_state, panel_change),
// and every press is checked against the record there. It imports nothing,
// because Claude Code loads it alone; it reads no file and starts no program:
// the press on a held mailbox row is a link that the app opens itself.

// The plugin's server, as Claude Code lists it: plugin:<the name in
// plugin.json>:<the key of the server in .mcp.json>.
const PLUGIN = 'heyfleet';
const SERVER = 'heyfleet';
export const SERVER_NAME = `plugin:${PLUGIN}:${SERVER}`;
export const PANE_ID = 'heyfleet-panel';

// The tools that the agent calls; the page-only tools do not count, and
// neither does a tool of another server.
const AGENT_TOOLS = new Set(['whoami', 'send', 'inbox', 'friends', 'log', 'show_choice', 'open_panel']);
const TOOL_NAME = /^mcp__(.*heyfleet.*)__([a-z][a-z_]*)$/;
const toolOf = (name) => (typeof name === 'string' ? TOOL_NAME.exec(name)?.[2] ?? null : null);
const agentTool = (name) => AGENT_TOOLS.has(toolOf(name));
const showChoice = (name) => toolOf(name) === 'show_choice';

// A first look waits this long at most before the band is drawn; the drawing
// is asked for again when the look ends.
const LOOK_WAIT_MS = 1500;

const textOf = (result) =>
  Array.isArray(result?.content) ? result.content.map((c) => (typeof c?.text === 'string' ? c.text : '')).join('') : '';
const structured = (result) =>
  result?.structuredContent && typeof result.structuredContent === 'object' ? result.structuredContent : null;
const messageOf = (error) => (error instanceof Error ? error.message : String(error));

const pad = (n) => String(n).padStart(2, '0');
function localTime(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

// At most `ms` of waiting for `promise`; it goes on afterwards.
function within(promise, ms) {
  let timer;
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise((resolve) => {
      timer = setTimeout(resolve, ms);
    }),
  ]);
}

export function register(on) {
  // What this module knows of each chat, by its session id. Nothing of it is
  // kept: a new start of the app asks again.
  const sessions = new Map();
  const sessionOf = (id) => {
    let s = sessions.get(id);
    if (!s) {
      s = { id, look: null, off: false, used: false, answered: false, panel: null, panelText: null, note: '', busy: false, choices: new Map() };
      sessions.set(id, s);
    }
    return s;
  };
  const current = async ($) => sessionOf(await $.session.id());

  const redraw = ($) => {
    try {
      Promise.resolve($.ui.invalidate('ui.render')).catch(() => {});
    } catch {
      // nothing to redraw
    }
  };
  const call = async ($, tool, args = {}) => {
    const result = await $.mcp.call(SERVER_NAME, tool, args, { asApp: true });
    return result && typeof result === 'object' ? result : {};
  };

  // The panel's state, from the tool server. A call that fails means that the
  // plugin is off here (its server lists no tools), or not reached.
  async function askPanel($, s) {
    try {
      const result = await call($, 'panel_state');
      s.answered = true;
      const state = structured(result);
      if (result.isError || !state) {
        s.panel = null;
        s.panelText = textOf(result) || 'Heyfleet gave no answer.';
      } else {
        s.panel = state;
        s.panelText = null;
      }
    } catch (error) {
      s.answered = false;
      s.panel = null;
      s.panelText = `No link to Heyfleet: ${messageOf(error)}`;
    }
  }

  // Whether this chat called a Heyfleet tool before, as its own record says
  // (a chat that was started again). Read in memory only.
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

  // The first look of a chat, once: off outside the desktop app (no call at
  // all), else whether the chat called a Heyfleet tool, and the panel's state,
  // which also says whether the chat holds a name.
  function lookOnce($, s) {
    if (!s.look) {
      s.look = (async () => {
        if ((await $.env.get('CLAUDE_CODE_ENTRYPOINT')) !== 'claude-desktop') {
          s.off = true;
          return;
        }
        if (await calledBefore($)) s.used = true;
        await askPanel($, s);
      })()
        .catch(() => {})
        .finally(() => redraw($));
    }
    return s.look;
  }

  const holdsName = (s) => Array.isArray(s.panel?.mailboxes) && s.panel.mailboxes.some((m) => m?.chat === s.id);
  const usesHeyfleet = (s) => !s.off && s.answered && (s.used || holdsName(s));

  // A Heyfleet tool of the agent: the chat uses Heyfleet now, and what the
  // pane and the choices show is asked again, since the call may have changed
  // it (a friend's setting, a start in words). The call itself goes on as it is.
  on('tool.call', async ($, e, next) => {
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
        for (const choice of s.choices.values()) choice.stale = true;
        void lookOnce($, s)
          .then(() => (s.off ? undefined : askPanel($, s)))
          .finally(() => redraw($));
      }
    }
  });

  // ------------------------------------------------------------ the button

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e?.props?.hasSurvey) return next(e);
    const s = await current($);
    await within(lookOnce($, s), LOOK_WAIT_MS);
    if (!usesHeyfleet(s)) return next(e);
    const { Box, Button } = $.ui.resolve(e);
    return Box({
      flexDirection: 'row',
      children: [
        Button({
          key: 'heyfleet',
          label: 'Heyfleet',
          onPress: async () => {
            await askPanel($, s);
            await $.ui.open({ id: PANE_ID, title: 'Heyfleet', focus: true, closeOnEscape: true });
            redraw($);
          },
        }),
      ],
    });
  });

  // ------------------------------------------------------------ the pane

  on('ui.render', { component: 'Pane' }, async ($, e, next) => {
    if (e?.requestId !== PANE_ID) return next(e);
    const s = await current($);
    await within(lookOnce($, s), LOOK_WAIT_MS);
    if (s.off) return next(e);
    if (s.panel === null && s.panelText === null) await askPanel($, s);
    return drawPanel($, e, s);
  });

  function drawPanel($, e, s) {
    const { Box, Text, Button, Input, Link } = $.ui.resolve(e);
    const text = (value, extra = {}) => Text({ ...extra, children: [String(value)] });
    const change = (args) => async () => {
      if (s.busy) return;
      s.busy = true;
      s.note = 'Working';
      redraw($);
      try {
        const result = await call($, 'panel_change', args);
        const sc = structured(result);
        const said = (typeof sc?.result?.text === 'string' ? sc.result.text : '') || textOf(result);
        if (sc?.state && typeof sc.state === 'object') {
          s.panel = sc.state;
          s.panelText = null;
        }
        s.note = said + (sc?.stateError ? ` The panel could not be refreshed: ${sc.stateError}` : '');
      } catch (error) {
        s.note = `Not done: ${messageOf(error)}`;
      } finally {
        s.busy = false;
        redraw($);
      }
    };
    const refresh = Button({
      key: 'refresh',
      label: 'Refresh',
      onPress: async () => {
        if (s.busy) return;
        await askPanel($, s);
        s.note = '';
        redraw($);
      },
    });
    const children = [text('Heyfleet in Claude Code', { bold: true })];
    const p = s.panel;
    if (!p) {
      children.push(text(s.panelText ?? 'Asking Heyfleet...'), refresh);
      if (s.note) children.push(text(s.note, { dimColor: true }));
      return Box({ flexDirection: 'column', children });
    }
    const friends = Array.isArray(p.friends) ? p.friends : [];
    const addedYou = Array.isArray(p.addedYou) ? p.addedYou : [];
    const mailboxes = Array.isArray(p.mailboxes) ? p.mailboxes : [];
    children.push(
      text((p.connected ? 'Connected' : `Not connected${p.problem ? `: ${p.problem}` : ''}`) + (p.codeProblem ? ` Friend code not available: ${p.codeProblem}` : '')),
      text('Address', { bold: true }),
      text(p.address ?? ''),
      text('Friend code', { bold: true }),
      text(p.code ?? ''),
    );
    if (typeof p.code === 'string' && p.code !== '') {
      children.push(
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
            s.note = copied ? 'Copied' : 'Not copied: select the code above and copy it with the keys of your computer';
            redraw($);
          },
        }),
      );
    }
    children.push(
      text('Add a friend', { bold: true }),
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
      text('Friends', { bold: true }),
    );
    if (friends.length === 0) children.push(text('No friends yet', { dimColor: true }));
    for (const f of friends) {
      const rows = [
        text(`${f.address ?? '(no card yet)'}${f.account ? ` — account ${f.account}` : ''}${f.state !== 'friend' ? ` — ${f.state}` : ''}`),
        text(f.code ?? '', { dimColor: true }),
      ];
      if (f.state === 'friend') {
        rows.push(
          Box({
            flexDirection: 'row',
            columnGap: 2,
            children: [
              text('Jobs:'),
              Button({ key: `ask:${f.code}`, label: `${f.jobs === 'ask' ? '● ' : '○ '}ask me each time`, onPress: change({ action: 'jobs', address: f.address, start: 'ask', code: f.code }) }),
              Button({ key: `at-once:${f.code}`, label: `${f.jobs === 'at-once' ? '● ' : '○ '}start at once`, onPress: change({ action: 'jobs', address: f.address, start: 'at-once', code: f.code }) }),
            ],
          }),
          text(p.atOnceLine ?? '', { dimColor: true }),
        );
      }
      rows.push(Button({ key: `remove:${f.code}`, label: 'Remove', onPress: change({ action: 'remove', code: f.code }) }));
      children.push(Box({ flexDirection: 'column', children: rows }));
    }
    children.push(text('Added you, not added by you yet', { bold: true }));
    if (addedYou.length === 0) children.push(text('Nobody', { dimColor: true }));
    for (const a of addedYou) {
      children.push(
        Box({
          flexDirection: 'column',
          children: [
            text(`${a.address ?? '(no card yet)'}${a.account ? ` — account ${a.account}` : ''}${Number.isFinite(a.received) ? ` — came ${localTime(a.received)}` : ''}`),
            text(a.code ?? '', { dimColor: true }),
            Button({ key: `add:${a.code}`, label: 'Add', onPress: change({ action: 'add', code: a.code }) }),
          ],
        }),
      );
    }
    children.push(text('Mailboxes of this app on this computer', { bold: true }));
    for (const m of mailboxes) {
      const name = `${m.bot}/${m.name}`;
      const where = m.chat !== null && m.chat !== undefined ? `chat ${m.chat} since ${localTime(m.since)}` : 'held by no chat';
      const line = `${name} — ${where}${m.fallback ? ' — the fallback name' : ''}`;
      // A held row with a press is a link to its chat, which the app opens
      // itself when the user clicks it; the plugin starts no program.
      children.push(
        m.press === true && typeof m.link === 'string' && m.link !== ''
          ? Text({ children: [Link({ href: m.link, label: line })] })
          : text(line),
      );
    }
    children.push(text('A name moves to another chat when you tell the agent in that chat.', { dimColor: true }), refresh);
    if (s.note) children.push(text(s.note, { dimColor: true }));
    return Box({ flexDirection: 'column', children });
  }

  // ------------------------------------------------------------ the choice

  // Claude Code folds tool calls into one line: the group that holds a call of
  // show_choice is unfolded, so that its row, and the choice, are seen.
  on('ui.render', { component: 'ToolGroup' }, async ($, e, next) => {
    const calls = Array.isArray(e?.props?.calls) ? e.props.calls : [];
    return calls.some((c) => showChoice(c?.tool)) ? next({ ...e, props: { ...e.props, isExpanded: true } }) : next(e);
  });

  async function askChoice($, choice) {
    choice.stale = false;
    try {
      const result = await call($, 'choice_state', { id: choice.id });
      const state = structured(result);
      choice.state = state;
      choice.note = state ? '' : textOf(result) || 'Heyfleet gave no state for this job.';
    } catch (error) {
      choice.state = null;
      choice.note = `Heyfleet could not be asked: ${messageOf(error)}`;
    }
  }

  on('ui.render', { component: 'ToolUse' }, async ($, e, next) => {
    const p = e?.props ?? {};
    const id = p.input && typeof p.input === 'object' ? p.input.id : undefined;
    if (!showChoice(p.tool) || p.isRunning || p.isErrored || typeof id !== 'string' || id === '') return next(e);
    const s = await current($);
    await within(lookOnce($, s), LOOK_WAIT_MS);
    if (s.off) return next(e);
    const key = typeof p.tool_use_id === 'string' && p.tool_use_id !== '' ? p.tool_use_id : `job:${id}`;
    let choice = s.choices.get(key);
    if (!choice) {
      choice = { id, state: null, note: '', busy: false, stale: true, asked: null };
      s.choices.set(key, choice);
    }
    if (choice.stale && !choice.busy) choice.asked = askChoice($, choice).finally(() => redraw($));
    if (choice.asked) await within(choice.asked, LOOK_WAIT_MS);
    return drawChoice($, e, choice);
  });

  function drawChoice($, e, choice) {
    const { Box, Text, Button } = $.ui.resolve(e);
    const text = (value, extra = {}) => Text({ ...extra, children: [String(value)] });
    const press = (pressed) => async () => {
      if (choice.busy) return;
      choice.busy = true;
      choice.note = 'Sending your choice to Heyfleet...';
      redraw($);
      let note = '';
      try {
        const result = await call($, 'choice_press', { id: choice.id, choice: pressed });
        const state = structured(result);
        if (state) choice.state = state;
        else note = `Not recorded: ${textOf(result) || 'Heyfleet gave no clear answer'}.`;
      } catch (error) {
        note = `Not recorded: ${messageOf(error)}.`;
      }
      if (note) await askChoice($, choice);
      choice.note = note;
      choice.busy = false;
      redraw($);
    };
    const s = choice.state;
    const children = [text(`Heyfleet: the choice of job ${choice.id}`, { bold: true })];
    if (s) {
      if (s.app) children.push(text(`From ${s.app}${s.machine ? ` on ${s.machine}` : ''}${s.from ? ` (${s.from})` : ''}`));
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
    } else if (!choice.note) {
      children.push(text('Asking Heyfleet for the state of this job...'));
    }
    if (choice.note) children.push(text(choice.note, { dimColor: true }));
    return Box({ flexDirection: 'column', children });
  }
}
