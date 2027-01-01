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
// `$.clock.after(ms, fn)` and `$.clock.sleep(ms)` are on the test's clock too
// (2027-01-01): each records a timer { kind, ms, fn, cancelled } in
// `s.afters` that never fires by itself, so no real time decides when a
// drawing stops waiting for a lookup (the mod's lookups here always answer);
// a test that needs one to fire replaces `s.$.clock.after` with its own
// clock, as mod-review.test.js does.
// `settled` and `idle` wait on events, not on time: each `$.mcp.call` in
// flight (`s.inflight`), then turns of the event loop for what follows it,
// bounded by a count of rounds. At the bound they fail with an
// AssertionError that names what did not end.
// `$.ui.panes()` lists the panes the test holds open ({ id, title, isShown,
// isFocused, isPlaced });
// `$.ui.open({ id })` adds one as shown, and so does a drawing of `Pane` with
// that requestId when it is not listed yet (a pane that is drawn is open).
// `s.showPane(id, bool)` and `s.dropPane(id)` change the list behind the
// mod's back; `en.close(s, id)` dispatches `ui.close` with { id, origin },
// and the pane goes from the list only when the mod passes the event on.

import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { PLUGIN_DIR, follow } from './helpers.js';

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

// The bounds of `settled` and `idle`: rounds, not time. A drawing of the mod
// settles in a few drawings, and its work in a few rounds of calls; these are
// far above that, so only a mod that never settles reaches them.
const ROUNDS = 50; // drawings at most in `settled`, rounds of calls at most in `idle`
const TURNS = 10; // turns of the event loop after each round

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
      inflight: new Set(), // the promises of the calls in flight
      afters: [], // every $.clock.after and $.clock.sleep: { kind, ms, fn, cancelled }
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
        call: (server, tool, args, options) => {
          s.calls.push({ server, tool, args: args === undefined ? undefined : JSON.parse(JSON.stringify(args)), options });
          const running = (async () => {
            s.pending += 1;
            try {
              await turn();
              return await answer(tool, args, { session: s, server, options });
            } finally {
              s.pending -= 1;
            }
          })();
          s.inflight.add(running);
          const gone = () => s.inflight.delete(running);
          running.then(gone, gone);
          return running;
        },
      },
      clock: {
        every: (ms, fn) => {
          const timer = { ms, fn, cancelled: false };
          s.timers.push(timer);
          return { cancel: () => { timer.cancelled = true; } };
        },
        // On the test's clock: recorded, never fired by itself.
        after: (ms, fn) => {
          const timer = { kind: 'after', ms, fn, cancelled: false };
          s.afters.push(timer);
          return { cancel: () => { timer.cancelled = true; } };
        },
        sleep: (ms) => new Promise((resolve) => {
          s.afters.push({ kind: 'sleep', ms, fn: resolve, cancelled: false });
        }),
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

  const ended = (p) => p.then(() => {}, () => {});

  // What `promise` (of the mod, in session s) gives, with no clock: while it
  // has not ended, waits for it or for a call in flight to end (events, however
  // long a call takes: every stand-in and the real tool server of these tests
  // answer each call), or, with no call in flight, for turns of the event
  // loop; at most ROUNDS rounds. The mod does no I/O of its own (it has no
  // imports), so with no call in flight only turns can move it. Fails, naming
  // `what`, when it does not end: it then waits on something no event here
  // ends, such as a timer of `$.clock.after` or `$.clock.sleep`.
  async function endOf(s, promise, what) {
    const p = Promise.resolve(promise);
    const seen = follow(p);
    for (let round = 0; round < ROUNDS && !seen.settled; round += 1) {
      if (s.inflight.size > 0) await Promise.race([ended(p), ...[...s.inflight].map(ended)]);
      else for (let i = 0; i < TURNS && !seen.settled; i += 1) await turn();
    }
    if (!seen.settled) {
      const timers = s.afters.filter((x) => !x.cancelled).map((x) => `${x.kind} ${x.ms} ms`);
      assert.fail(`${what} did not end in ${ROUNDS} rounds of calls and turns (calls in flight: ${s.inflight.size}; timers of $.clock.after or sleep that only a test fires: ${timers.join(', ') || 'none'})`);
    }
    if (seen.error) throw seen.error;
    return seen.value;
  }

  // Lets the work in flight end: turns of the event loop, then, while a call
  // is in flight, waits for the calls in flight to end (an event) and turns
  // again; at most ROUNDS rounds. Fails, naming `what`, when calls keep coming.
  async function quiet(s, what) {
    for (let round = 0; round < ROUNDS; round += 1) {
      for (let i = 0; i < TURNS; i += 1) await turn();
      if (s.inflight.size === 0) return;
      await Promise.all([...s.inflight].map(ended));
    }
    assert.fail(`${what}: calls of $.mcp.call still in flight after ${ROUNDS} rounds (${s.inflight.size} now)`);
  }

  // Draws, lets the mod's lookups end, and draws again until two drawings in a
  // row are the same and no call is in flight when the drawing is done; at
  // most ROUNDS drawings, then it fails, naming the component.
  async function settled(s, component, props = {}, options = {}) {
    const what = `the drawing of ${component}`;
    const draw = async () => {
      const tree = await endOf(s, render(s, component, props, options), what);
      return { tree, key: keyOf(tree), busy: s.pending > 0 };
    };
    let last = await draw();
    let same = 0;
    for (let round = 1; round < ROUNDS; round += 1) {
      await quiet(s, `after ${what}`);
      const next = await draw();
      if (next.key === last.key && !next.busy) {
        same += 1;
        if (same >= 2) return next.tree;
      } else {
        same = 0;
      }
      last = next;
    }
    assert.fail(`${what} did not settle in ${ROUNDS} drawings: never two drawings in a row the same with no call in flight (the last: ${last.key.slice(0, 400)})`);
  }

  // Lets work in flight end (no drawing).
  const idle = (s) => quiet(s, 'the work in flight');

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

  return { mod: m, handlers, registered, nexts, session, render, settled, idle, endOf, toolCall, dispatch, close, tick };
}

// An MCP tool result as the tool server gives it.
export const result = (structuredContent, { isError = false } = {}) => ({
  content: [{ type: 'text', text: JSON.stringify(structuredContent) }],
  structuredContent,
  ...(isError ? { isError: true } : {}),
});
export const errorResult = (text) => ({ content: [{ type: 'text', text }], isError: true });

// Presses a Button and lets the mod's work end (no clock: see endOf and idle).
export async function press(en, s, button) {
  if (!button) throw new Error('no such button');
  await en.endOf(s, button.onPress({ surface: 'desktop' }), `the press of ${button.key ?? button.label}`);
  await en.idle(s);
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
