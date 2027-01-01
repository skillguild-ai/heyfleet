// A stand-in app for the page of the choice (step 7 of the change
// hand-over-jobs-with-trust-per-friend; spec chat-views "The choice in the chat
// that got a job", "A press is checked against the record"; design.md
// decision 18). It runs the one inline script of the page with node:vm in a
// small fake window and DOM, and speaks MCP Apps with it by postMessage
// JSON-RPC 2.0, as a host would: it answers `ui/initialize`, then sends
// `ui/notifications/tool-input` and `ui/notifications/tool-result` of the
// agent's `show_choice` call, and forwards every `tools/call` of the page to
// the tool server. Not a test file (no .test.js suffix).
//
// No timer decides anything here (2027-01-01): settled() resolves once the
// host has nothing in flight for the page, and the page's own timers run only
// when the test moves the page's clock with tick(ms).
//
// Also the fixed texts of step 7 that the tests compare, spelled out here and
// not imported, so a wrong text in the code is caught.

import vm from 'node:vm';
import assert from 'node:assert/strict';

// The real setImmediate, kept before any test puts the timers on its own clock.
const realSetImmediate = setImmediate;
const turn = () => new Promise((resolve) => realSetImmediate(resolve));

// The line under the buttons (spec chat-views; design.md decision 26), the
// same as AT_ONCE_LINE of core/tools.js.
export const AT_ONCE_LINE =
  'Start at once means that every job from any chat of that app starts at once, without a question. This can be changed back in the panel at any time.';

// The first line above the text of a job that waits, when the app offers
// show_choice: the words part of the step-5 line is replaced.
export const JOB_CHOICE_TOLD =
  'Job waits for your user; do not start it. Heyfleet tells the sender it waits. Call show_choice with this id, then wait; your user may also answer in words. On a yes in words, call inbox with start set to this id, then do it; on no, end it as refused.';
export const JOB_CHOICE = JOB_CHOICE_TOLD.replace('Heyfleet tells the sender it waits. ', '');
// The same line in Orca, mail and inbox (2026-12-28): Orca draws no silent
// turn, so its show_choice sentence also says to end the turn with a visible
// line, not NO_REPLY. Kept short, so that a worst-case answer stays under the
// size limit (review of 2026-12-28). The other apps keep the line above.
const SHOW_CHOICE_SENTENCE = 'Call show_choice with this id, then wait; your user may also answer in words. ';
export const ORCA_SHOW_CHOICE_SENTENCE =
  'Call show_choice with this id, end the turn with a visible line, not NO_REPLY, then wait for a press or words. ';
const inOrca = (line) => {
  assert.ok(line.includes(SHOW_CHOICE_SENTENCE), `the line holds the show_choice sentence: ${line}`);
  return line.replace(SHOW_CHOICE_SENTENCE, ORCA_SHOW_CHOICE_SENTENCE);
};
export const JOB_CHOICE_TOLD_ORCA = inOrca(JOB_CHOICE_TOLD);
export const JOB_CHOICE_ORCA = inOrca(JOB_CHOICE);

export const CHOICE_URI_TEXT = 'ui://heyfleet/choice.html';
export const PAGE_MIME_TEXT = 'text/html;profile=mcp-app';
export const CHOICE_TOOL_NAMES = ['show_choice', 'choice_state', 'choice_press'];
// The ids the page uses, all present in its HTML.
export const PAGE_IDS = ['from', 'text', 'said', 'line', 'buttons', 'start', 'do-not', 'always'];
export const BUTTON_LABELS = { start: 'Start', 'do-not': 'Do not', always: 'From now on always start' };

const INITIALIZE_RESULT = { protocolVersion: '2026-01-26', hostInfo: { name: 'stand-in', version: '1' }, hostCapabilities: {}, hostContext: {} };

const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

// The inline scripts of the page. The end tag is taken as a browser takes it:
// any case, and with spaces or other characters before its `>`.
export function scriptsOf(html) {
  return [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\b[^>]*>/gi)].map((m) => ({ attrs: m[1], code: m[2] }));
}

// One fake element per id in the HTML, with the attributes hidden and
// disabled as the HTML sets them, and the plain text right after its tag.
function elementsOf(html) {
  const els = {};
  for (const m of html.matchAll(/<([a-zA-Z][\w-]*)\b([^>]*)>([^<]*)/g)) {
    const [, tag, attrs, after] = m;
    const idMatch = attrs.match(/\bid\s*=\s*"([^"]+)"/) ?? attrs.match(/\bid\s*=\s*'([^']+)'/);
    if (!idMatch) continue;
    const listeners = [];
    const el = {
      id: idMatch[1],
      tagName: tag.toUpperCase(),
      textContent: after.trim(),
      hidden: /(^|\s)hidden(\s|=|$)/i.test(attrs),
      disabled: /(^|\s)disabled(\s|=|$)/i.test(attrs),
      onclick: null,
      style: {},
      dataset: {},
      addEventListener(type, f) {
        if (type === 'click') listeners.push(f);
      },
      removeEventListener() {},
      setAttribute(name, value) {
        if (name === 'hidden' || name === 'disabled') el[name] = true;
        else el[name] = value;
      },
      removeAttribute(name) {
        if (name === 'hidden' || name === 'disabled') el[name] = false;
      },
      clickListeners: listeners,
    };
    els[el.id] = el;
  }
  return els;
}

// Opens one instance of the page `html`.
// - call(params): forwards a `tools/call` of the page and resolves with the
//   whole JSON-RPC reply of the tool server ({ result } or { error }).
// - toolInput: the arguments of the agent's show_choice call ({ id }).
// - toolResult: the result of that call, as the tool server gave it.
// - answers: [[name, reply], ...] the host gives in place of the next
//   tools/call of each `name` (see answerNext below), from the first call on.
// Answers { els, fromPage, replies, toolCalls(name), press(id), answerNext(name, reply),
// settled(), tick(ms), close() }.
export function openPage({ html, call, toolInput, toolResult, answers = [] }) {
  const scripts = scriptsOf(html);
  assert.equal(scripts.length, 1, 'the page has one script');
  assert.doesNotMatch(scripts[0].attrs, /\bsrc\s*=/i, 'the script is inline');
  const els = elementsOf(html);
  for (const id of PAGE_IDS) assert.ok(els[id], `the page has an element with the id ${id}`);

  const listeners = [];
  const fromPage = []; // every message the page posted, in order
  const replies = []; // { params, reply } of every tools/call the host forwarded
  const logged = [];
  // What the host has in flight for the page: messages queued for it, and
  // tools/call requests not yet answered. `activity` counts every message
  // either way, so settled() sees work that started while it looked.
  let inFlight = 0;
  let activity = 0;
  let quietWaiters = [];
  const moved = () => {
    activity += 1;
    if (inFlight > 0) return;
    const waiters = quietWaiters;
    quietWaiters = [];
    for (const resolve of waiters) resolve();
  };
  // name -> [reply, ...]: what the host answers in place of the tool server,
  // once each, for the next tools/call of that name.
  const instead = new Map();
  const answerNext = (name, reply) => instead.set(name, [...(instead.get(name) ?? []), reply]);
  for (const [name, reply] of answers) answerNext(name, reply);
  let closed = false;

  const deliver = (data) => {
    inFlight += 1;
    setImmediate(() => {
      try {
        if (closed) return;
        for (const f of [...listeners]) f({ source: parent, data: clone(data), origin: 'null' });
      } finally {
        inFlight -= 1;
        moved();
      }
    });
  };

  const parent = {
    postMessage(message, targetOrigin) {
      if (closed) return;
      const m = clone(typeof message === 'string' ? JSON.parse(message) : message);
      fromPage.push({ message: m, targetOrigin });
      activity += 1;
      if (m?.jsonrpc !== '2.0') return;
      if (typeof m.method === 'string' && m.id !== undefined) {
        if (m.method === 'ui/initialize') return deliver({ jsonrpc: '2.0', id: m.id, result: INITIALIZE_RESULT });
        if (m.method === 'tools/call') {
          const queued = instead.get(m.params?.name);
          const given = queued?.length ? queued.shift() : undefined;
          inFlight += 1;
          let answer;
          try {
            answer = given === undefined ? call(m.params) : { jsonrpc: '2.0', id: m.id, ...clone(given) };
          } catch (error) {
            inFlight -= 1;
            moved();
            throw error;
          }
          Promise.resolve(answer)
            .then(
              (reply) => {
                replies.push({ params: m.params, reply });
                deliver(reply.error ? { jsonrpc: '2.0', id: m.id, error: reply.error } : { jsonrpc: '2.0', id: m.id, result: reply.result });
              },
              (error) => deliver({ jsonrpc: '2.0', id: m.id, error: { code: -32603, message: String(error?.message ?? error) } }),
            )
            .finally(() => {
              inFlight -= 1;
              moved();
            });
          return;
        }
        return deliver({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: `the stand-in does not know ${m.method}` } });
      }
      if (m.method === 'ui/notifications/initialized') {
        deliver({ jsonrpc: '2.0', method: 'ui/notifications/tool-input', params: { arguments: clone(toolInput) } });
        deliver({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: clone(toolResult) });
      }
    },
  };

  // The page's timers, on a clock of the stand-in that only tick(ms) moves.
  // A delay below 1 ms is 1 ms, as in Node, so a timer that sets itself
  // again cannot hold tick() in one place.
  let pageNow = 0;
  let nextTimer = 1;
  const pageTimers = new Map(); // id -> { at, every, f, args }
  const schedule = (f, ms, args, repeat) => {
    const delay = Math.max(1, Math.trunc(Number(ms)) || 1);
    const id = nextTimer++;
    pageTimers.set(id, { at: pageNow + delay, every: repeat ? delay : null, f, args });
    return id;
  };
  const unschedule = (id) => {
    pageTimers.delete(id);
  };
  const context = {
    parent,
    document: {
      getElementById: (id) => els[id] ?? null,
      documentElement: { scrollWidth: 480, scrollHeight: 320 },
    },
    addEventListener(type, f) {
      if (type === 'message') listeners.push(f);
    },
    removeEventListener(type, f) {
      const at = listeners.indexOf(f);
      if (at >= 0) listeners.splice(at, 1);
    },
    console: {
      log: (...a) => logged.push(a),
      info: (...a) => logged.push(a),
      warn: (...a) => logged.push(a),
      error: (...a) => logged.push(a),
      debug: (...a) => logged.push(a),
    },
    setTimeout: (f, ms, ...args) => schedule(f, ms, args, false),
    clearTimeout: unschedule,
    setInterval: (f, ms, ...args) => schedule(f, ms, args, true),
    clearInterval: unschedule,
    queueMicrotask,
  };
  context.window = context;
  context.self = context;
  vm.createContext(context);
  vm.runInContext(scripts[0].code, context, { filename: 'choice-page.js' });

  return {
    els,
    fromPage,
    replies,
    logged,
    // The tools/call requests the page sent for the tool `name`.
    toolCalls: (name) =>
      fromPage.map((p) => p.message).filter((m) => m?.method === 'tools/call' && m.params?.name === name),
    // The answered tools/call requests for `name`.
    answered: (name) => replies.filter((r) => r.params?.name === name),
    // The host answers the next tools/call of `name` itself with `reply`,
    // { error: { code, message } } or { result }, and does not forward it.
    answerNext,
    // A press of the user on the button with the id `id`.
    press(id) {
      const el = els[id];
      assert.ok(typeof el.onclick === 'function' || el.clickListeners.length > 0, `the button ${id} can be pressed`);
      const event = { isTrusted: true, type: 'click', target: el, currentTarget: el, preventDefault() {}, stopPropagation() {} };
      if (typeof el.onclick === 'function') el.onclick(event);
      else for (const f of el.clickListeners) f(event);
    },
    // Resolves once the host has nothing in flight for the page: every
    // message queued for it delivered, every tools/call answered and its
    // answer delivered, and what the page did with them (its promise turns)
    // done without starting anything new.
    async settled() {
      for (;;) {
        while (inFlight > 0) await new Promise((resolve) => quietWaiters.push(resolve));
        const seen = activity;
        await turn();
        if (inFlight === 0 && activity === seen) return;
      }
    },
    // Moves the page's clock by ms: runs each page timer that falls due, in
    // time order (by when it was set on a tie), an interval again each period.
    tick(ms) {
      const end = pageNow + ms;
      for (;;) {
        let next = null;
        for (const [id, timer] of pageTimers) {
          if (timer.at <= end && (next === null || timer.at < next.timer.at)) next = { id, timer };
        }
        if (next === null || closed) break;
        const { id, timer } = next;
        pageNow = timer.at;
        if (timer.every === null) pageTimers.delete(id);
        else timer.at += timer.every;
        timer.f(...timer.args);
      }
      pageNow = end;
    },
    close() {
      closed = true;
      listeners.length = 0;
      pageTimers.clear();
    },
  };
}

// Waits until the page has settled, and checks that by then it asked for the
// state of its job at least `n` times and drew the answer (`said` set).
export async function drawn(page, { n = 1 } = {}) {
  await page.settled();
  assert.ok(
    page.answered('choice_state').length >= n && page.els.said.textContent !== '',
    `the page settled before choice_state was answered ${n} time(s) and its answer drawn (said set)`,
  );
}

// Presses `id`, waits until the page has settled, checks that the press was
// answered, and returns the answer.
export async function pressAndWait(page, id) {
  const before = page.answered('choice_press').length;
  page.press(id);
  await page.settled();
  assert.ok(page.answered('choice_press').length > before, `the page settled before the press of ${id} was answered`);
  return page.answered('choice_press').at(-1).reply;
}

// Every row of every table but the lease, as plain objects.
export function tablesOf(db) {
  const tables = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name <> 'lease' ORDER BY name`).all();
  return Object.fromEntries(
    tables.map(({ name }) => [
      name,
      db.prepare(`SELECT * FROM "${name}"`).all().map((row) =>
        Object.fromEntries(Object.entries(row).map(([k, v]) => [k, v instanceof Uint8Array ? Buffer.from(v).toString('base64') : v])),
      ),
    ]),
  );
}
