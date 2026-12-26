// A stand-in of Claude Code's engine for the plugin's mod
// (plugins/claude-code/hooks/mod.js; step 9 of the change
// hand-over-jobs-with-trust-per-friend). Not a test file (no .test.js suffix).
//
// Written from the public interface that the step describes, not from the
// mod's code: `register(on)` calls `on(event, matcher, handler)` or
// `on(event, handler)`; a handler is `async ($, e, next)`; `$` is one object
// per chat (session) with env, session, mcp and ui. This stand-in records the
// handlers, dispatches `ui.render` by `component` and `tool.call` to every
// handler of that event, and gives each session its own `$`.
//
// `next(e)` answers a fresh object { $passed: true, e } and records what it
// got, so a test can tell "the mod passed" from "the mod drew its own".
// The components of `$.ui.resolve(e)` answer plain elements
// { type: 'Box' | 'Text' | 'Button' | 'Input' | 'Link', props }; a Link has
// `href` and `label`, and Claude Code itself opens it on the user's click.
//
// Each engine loads its own copy of the module (a fresh import), as an app
// that was started again would.
//
// The clock and the panes (2026-12-25, the pane that re-reads while open):
// `$.clock.every(ms, fn)` records a timer { ms, fn, cancelled } and answers
// { cancel }; it never runs by itself: a test fires the live timers with
// `s.tick()` (or `en.tick(s)`) and counts them with `s.liveTimers()`.
// `$.clock.after` and `$.clock.sleep` take real time. `$.ui.panes()` lists the
// panes the test holds open ({ id, title, isShown, isFocused, isPlaced });
// `$.ui.open({ id })` adds one as shown, and so does a drawing of `Pane` with
// that requestId when it is not listed yet (a pane that is drawn is open).
// `s.showPane(id, bool)` and `s.dropPane(id)` change the list behind the
// mod's back; `en.close(s, id)` dispatches `ui.close` with { id, origin },
// and the pane goes from the list only when the mod passes the event on.

import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { PLUGIN_DIR } from './helpers.js';

export const MOD_FILE = path.join(PLUGIN_DIR, 'hooks', 'mod.js');
let loads = 0;

// The mod, loaded anew each time: a missing module fails each test by name.
export function loadMod({ fresh = true } = {}) {
  const url = pathToFileURL(MOD_FILE).href;
  loads += 1;
  return import(fresh ? `${url}?load=${loads}` : url);
}

export const DESKTOP = Object.freeze({ CLAUDE_CODE_ENTRYPOINT: 'claude-desktop' });
export const AGENT_TOOL = (name, server = 'plugin_heyfleet_heyfleet') => `mcp__${server}__${name}`;

export const isPassed = (value) => value !== null && typeof value === 'object' && value.$passed === true;

const COMPONENTS = Object.freeze({
  Box: (props = {}) => ({ type: 'Box', props }),
  Text: (props = {}) => ({ type: 'Text', props }),
  Button: (props = {}) => ({ type: 'Button', props }),
  Input: (props = {}) => ({ type: 'Input', props }),
  Link: (props = {}) => ({ type: 'Link', props }),
});

const turn = () => new Promise((resolve) => setImmediate(resolve));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// A stable text of a drawing: functions and passed results by a mark.
export function keyOf(tree) {
  return JSON.stringify(tree, (k, v) => {
    if (typeof v === 'function') return '[fn]';
    if (isPassed(v)) return { $passed: true, props: v.e?.props ?? null };
    return v;
  });
}

// Every element of a drawing, depth first.
export function elementsOf(tree) {
  const out = [];
  const walk = (node) => {
    if (node === null || node === undefined || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    if (isPassed(node)) return;
    if (typeof node.type === 'string' && node.props && typeof node.props === 'object') {
      out.push(node);
      walk(node.props.children);
    }
  };
  walk(tree);
  return out;
}

const flatStrings = (children) => {
  if (children === null || children === undefined || children === false) return [];
  if (typeof children === 'string' || typeof children === 'number') return [String(children)];
  if (Array.isArray(children)) return children.flatMap(flatStrings);
  return [];
};

// The text of each Text element (its strings joined) and the label of each
// Button and each Link, in drawing order.
export function linesOf(tree) {
  const lines = [];
  for (const el of elementsOf(tree)) {
    if (el.type === 'Text') lines.push(flatStrings(el.props.children).join(''));
    if ((el.type === 'Button' || el.type === 'Link') && el.props.label !== undefined) lines.push(String(el.props.label));
  }
  return lines;
}

// The Links of a drawing ({ href, label }), each with the Text that holds it.
export function linksOf(tree) {
  const out = [];
  const walk = (node, text) => {
    for (const el of elementsOf(node)) {
      if (el.type === 'Link') out.push({ ...el.props, inText: text });
    }
  };
  for (const el of elementsOf(tree)) {
    if (el.type !== 'Text') continue;
    walk(el.props.children, true);
  }
  // Links that stand outside any Text.
  const inside = new Set(out.map((l) => `${l.href}\u0000${l.label}`));
  for (const el of elementsOf(tree)) {
    if (el.type === 'Link' && !inside.has(`${el.props.href}\u0000${el.props.label}`)) out.push({ ...el.props, inText: false });
  }
  return out;
}
export const allText = (tree) => linesOf(tree).join('\n');

// The Buttons and the Inputs of a drawing, by key.
export function buttonsOf(tree) {
  const out = {};
  for (const el of elementsOf(tree)) if (el.type === 'Button') out[el.props.key] = el.props;
  return out;
}
export function inputsOf(tree) {
  const out = {};
  for (const el of elementsOf(tree)) if (el.type === 'Input') out[el.props.key] = el.props;
  return out;
}

// The engine: one loaded mod, its handlers, and sessions.
// `answer(tool, args, { session, server, options })` plays the plugin's tool
// server for `$.mcp.call`; it may be async, and may throw to reject.
export async function engine({ mod, answer = async () => { throw new Error('no tool server'); } } = {}) {
  const m = mod ?? (await loadMod());
  const handlers = [];
  const registered = [];
  const on = (event, a, b) => {
    registered.push(typeof a === 'function' ? [event] : [event, a]);
    if (typeof a === 'function') handlers.push({ event, matcher: null, handler: a });
    else handlers.push({ event, matcher: a ?? null, handler: b });
  };
  await m.register(on);

  // A matcher object matches when each of its keys matches the event's (an
  // array: one of them), e.g. { component } for ui.render or { id } for ui.close.
  const matches = (matcher, e) => {
    if (!matcher || typeof matcher !== 'object') return true;
    for (const [key, want] of Object.entries(matcher)) {
      if (want === undefined) continue;
      if (Array.isArray(want) ? !want.includes(e?.[key]) : want !== e?.[key]) return false;
    }
    return true;
  };

  const nexts = []; // what each final next got

  // Runs the handlers of `event` that match `e` as a chain; the last next is
  // ours (and calls `onPassed(e)` when given, as the app's own handling).
  async function dispatch($, event, e, onPassed) {
    const chain = handlers.filter((h) => h.event === event && matches(h.matcher, e));
    const run = async (i, current) => {
      if (i >= chain.length) {
        nexts.push({ event, e: current });
        if (onPassed) onPassed(current);
        return { $passed: true, e: current };
      }
      return chain[i].handler($, current, (e2) => run(i + 1, e2 === undefined ? current : e2));
    };
    return run(0, e);
  }

  function session({ id = 'chat-1', env = DESKTOP, messages = [] } = {}) {
    const s = {
      id,
      env: { ...env },
      messages, // replace or push: read at each call
      calls: [], // every $.mcp.call: { server, tool, args, options }
      pending: 0,
      opened: [],
      invalidated: 0,
      copies: [],
      messageAsks: [],
      timers: [], // every $.clock.every: { ms, fn, cancelled }
      panes: [], // the open panes: { id, title, isShown, isFocused, isPlaced }
    };
    const addPane = (id, title = '') => {
      if (id === undefined || s.panes.some((p) => p.id === id)) return;
      s.panes.push({ id, title, isShown: true, isFocused: true, isPlaced: true });
    };
    s.addPane = addPane;
    s.$ = {
      env: { get: (name) => (Object.hasOwn(s.env, name) ? s.env[name] : undefined) },
      session: {
        id: () => s.id,
        messages: (options) => {
          s.messageAsks.push(options);
          return JSON.parse(JSON.stringify(s.messages));
        },
      },
      mcp: {
        call: async (server, tool, args, options) => {
          s.calls.push({ server, tool, args: args === undefined ? undefined : JSON.parse(JSON.stringify(args)), options });
          s.pending += 1;
          try {
            await turn();
            return await answer(tool, args, { session: s, server, options });
          } finally {
            s.pending -= 1;
          }
        },
      },
      clock: {
        every: (ms, fn) => {
          const timer = { ms, fn, cancelled: false };
          s.timers.push(timer);
          return { cancel: () => { timer.cancelled = true; } };
        },
        after: (ms, fn) => {
          const handle = setTimeout(fn, ms);
          return { cancel: () => clearTimeout(handle) };
        },
        sleep: (ms) => sleep(ms),
      },
      ui: {
        open: (options) => {
          s.opened.push(options);
          addPane(options?.id, options?.title ?? '');
        },
        panes: () => s.panes.map((p) => ({ ...p })),
        invalidate: () => {
          s.invalidated += 1;
        },
        copy: (options) => {
          s.copies.push(options);
          return { isCopied: true };
        },
        resolve: () => COMPONENTS,
      },
    };
    s.callsOf = (tool) => s.calls.filter((c) => c.tool === tool);
    s.liveTimers = () => s.timers.filter((t) => !t.cancelled);
    // Fires each live timer once, as the clock would at its time; answers when
    // what the timers returned has settled (a held call is not waited for).
    s.tick = () => {
      const outs = [];
      for (const t of s.liveTimers()) {
        try {
          const out = t.fn();
          if (out && typeof out.then === 'function') outs.push(out.catch(() => {}));
        } catch {
          // a timer that throws is the mod's own fault; the test sees its effect
        }
      }
      return outs;
    };
    s.showPane = (id, shown) => {
      const p = s.panes.find((x) => x.id === id);
      if (p) Object.assign(p, { isShown: shown, isFocused: shown && p.isFocused });
    };
    s.dropPane = (id) => {
      s.panes = s.panes.filter((p) => p.id !== id);
    };
    return s;
  }

  // One drawing of `component` in session s.
  const render = (s, component, props = {}, { requestId } = {}) => {
    if (component === 'Pane' && requestId !== undefined) s.addPane(requestId);
    return dispatch(s.$, 'ui.render', { component, props, surface: 'desktop', ...(requestId === undefined ? {} : { requestId }) });
  };

  // Draws, lets the mod's lookups end, and draws again until two drawings in a
  // row are the same and no call is in flight (at most `ms`).
  async function settled(s, component, props = {}, options = {}, ms = 2000) {
    let last = await render(s, component, props, options);
    let lastKey = keyOf(last);
    let same = 0;
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      for (let i = 0; i < 5; i += 1) await turn();
      await sleep(5);
      const next = await render(s, component, props, options);
      const key = keyOf(next);
      if (key === lastKey && s.pending === 0) {
        same += 1;
        if (same >= 2) return next;
      } else {
        same = 0;
      }
      last = next;
      lastKey = key;
    }
    return last;
  }

  // Lets work in flight end (no drawing).
  async function idle(s, ms = 2000) {
    const deadline = Date.now() + ms;
    for (let i = 0; i < 10; i += 1) await turn();
    while (s.pending > 0 && Date.now() < deadline) await sleep(5);
    for (let i = 0; i < 10; i += 1) await turn();
  }

  // A tool call of the agent, as Claude Code gives it to the mod.
  const toolCall = (s, tool, args = {}, toolUseId = 'toolu_call_1') =>
    dispatch(s.$, 'tool.call', { tool, tool_use_id: toolUseId, ...args });

  // The user closes pane `id`: ui.close goes to the mod, and the pane goes from
  // the list only when the event is passed on. Answers what the chain gave and
  // the e it was given.
  async function close(s, id, origin = 'user') {
    const e = { id, origin };
    const out = await dispatch(s.$, 'ui.close', e, (passed) => s.dropPane(passed.id));
    return { e, out };
  }

  // Fires the live timers of session s (see s.tick).
  const tick = (s) => s.tick();

  return { mod: m, handlers, registered, nexts, session, render, settled, idle, toolCall, dispatch, close, tick };
}

// An MCP tool result as the tool server gives it.
export const result = (structuredContent, { isError = false } = {}) => ({
  content: [{ type: 'text', text: JSON.stringify(structuredContent) }],
  structuredContent,
  ...(isError ? { isError: true } : {}),
});
export const errorResult = (text) => ({ content: [{ type: 'text', text }], isError: true });

// Presses a Button and lets the mod's work end.
export async function press(en, s, button) {
  if (!button) throw new Error('no such button');
  await button.onPress({ surface: 'desktop' });
  await en.idle(s);
}

// Lets the event loop run for about `ms` without waiting for calls in flight
// (a test may hold one on purpose).
export async function pause(ms = 30) {
  for (let i = 0; i < 10; i += 1) await turn();
  await sleep(ms);
  for (let i = 0; i < 10; i += 1) await turn();
}

// Presses a Button without waiting for what it starts (its call may be held).
export function fire(button) {
  if (!button) throw new Error('no such button');
  const out = button.onPress({ surface: 'desktop' });
  if (out && typeof out.then === 'function') out.catch(() => {});
  return out;
}

// The text of each Text element only (no Button or Link labels).
export function textLinesOf(tree) {
  return elementsOf(tree).filter((el) => el.type === 'Text').map((el) => flatStrings(el.props.children).join(''));
}

// Runs one drawing of `component` with an e that the test keeps, so a test can
// check that the mod passed exactly that e on.
export async function drawWith(en, s, component, props, { requestId } = {}) {
  const e = { component, props, surface: 'desktop', ...(requestId === undefined ? {} : { requestId }) };
  const out = await en.dispatch(s.$, 'ui.render', e);
  return { e, out };
}
