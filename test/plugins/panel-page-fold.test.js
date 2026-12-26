// The folds of the panel page: a long text (a friend's code, the code of an
// entry of "added you", the "start at once" line beside a friend's switch)
// opens on a click and closes on the next one. Written from the requirement
// and the public interface, not from the code (2026-12-26), after the review
// of the new look: selecting text inside an open fold, to copy a friend's
// code, must not close it (the browser fires click on mouseup), and a fold
// must read as a control (role button, aria-expanded).
// The page's one script (PANEL_HTML of core/panel.js) runs in node:vm with a
// small fake DOM and a fake app that answers its MCP Apps messages, as in
// panel-page.test.js.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { PANEL_HTML } from '../../core/panel.js';

const T = { timeout: 30_000 };
const AT_ONCE_LINE =
  'Start at once means that every job from any chat of that app starts at once, without a question. This can be changed back in the panel at any time.';

// Made-up friend codes, 52 characters each.
const CODE_A = 'A'.repeat(52); // this app's
const CODE_F = 'F'.repeat(48) + 'F7Q2';
const CODE_G = 'G'.repeat(48) + 'G9K4';
const RECEIVED = Date.UTC(2027, 0, 15, 9, 0);

function baseState() {
  return {
    app: 'codex',
    address: 'someone/mac-x/codex',
    connected: true,
    problem: null,
    code: CODE_A,
    codeProblem: null,
    friends: [{ address: 'someone/mac-y/codex', account: 'y-msg@made-up-project.iam.gserviceaccount.com', code: CODE_F, state: 'friend', jobs: 'ask' }],
    addedYou: [{ address: null, account: null, received: RECEIVED, code: CODE_G }],
    mailboxes: [{ bot: 'main', name: 'home', chat: null, since: null, fallback: true, press: false }],
    atOnceLine: AT_ONCE_LINE,
    pressOn: true,
  };
}

function scriptOf(page) {
  const OPEN = '<script>';
  const CLOSE = '</script>';
  const count = (text) => page.split(text).length - 1;
  assert.equal(count(OPEN), 1, 'the page has one script: one <script>');
  assert.equal(count(CLOSE), 1, 'the page has one script: one </script>');
  const start = page.indexOf(OPEN) + OPEN.length;
  const end = page.indexOf(CLOSE);
  assert.ok(end > start, 'the script closes after it opens');
  return page.slice(start, end);
}

// ------------------------------------------------------------ a small fake DOM

class Node {
  constructor(tag) {
    this.tagName = tag.toUpperCase();
    this.children = [];
    this._text = '';
    this._value = '';
    this._attrs = {};
    this.className = '';
    this.type = '';
    this.disabled = false;
    this.dataset = {};
    this.onclick = null;
    this.onkeydown = null;
    this.onsubmit = null;
    this.id = '';
  }
  get textContent() {
    return this._text + this.children.map((c) => c.textContent).join('');
  }
  set textContent(v) {
    this._text = v === null || v === undefined ? '' : String(v);
    this.children = [];
  }
  get value() {
    return this._value;
  }
  set value(v) {
    this._value = v === null || v === undefined ? '' : String(v);
  }
  // As a browser does: the value is kept as a string.
  setAttribute(name, value) {
    this._attrs[name] = String(value);
  }
  getAttribute(name) {
    return Object.prototype.hasOwnProperty.call(this._attrs, name) ? this._attrs[name] : null;
  }
  removeAttribute(name) {
    delete this._attrs[name];
  }
  append(...xs) {
    for (const x of xs) {
      if (x instanceof Node) this.children.push(x);
      else {
        const t = new Node('#text');
        t._text = String(x);
        this.children.push(t);
      }
    }
  }
  replaceChildren(...xs) {
    this.children = [];
    this.append(...xs);
  }
  select() {
    this.selected = true;
  }
}
const all = (node) => [node, ...node.children.flatMap(all)];
const classes = (n) => String(n.className ?? '').split(/\s+/).filter(Boolean);
const isFold = (n) => classes(n).includes('fold');
const isOpen = (n) => classes(n).includes('open');
const foldsIn = (node) => all(node).filter(isFold);

const IDS = { who: 'h1', connected: 'div', address: 'div', code: 'input', copy: 'button', add: 'form', 'add-code': 'input', friends: 'ul', added: 'ul', mailboxes: 'ul', refresh: 'button', status: 'div' };

// The page, booted with `first` as its first panel_state. With
// withGetSelection, a global getSelection() gives the text set by
// page.select(); without it, there is no getSelection global at all.
async function boot(t, { first = baseState(), withGetSelection = true } = {}) {
  const sent = [];
  const listeners = { message: [], focus: [] };
  const docListeners = { visibilitychange: [] };
  const body = new Node('body');
  const byId = {};
  for (const [id, tag] of Object.entries(IDS)) {
    const n = new Node(tag);
    n.id = id;
    if (tag === 'button') n.textContent = id === 'copy' ? 'Copy' : 'Refresh';
    byId[id] = n;
    body.append(n);
  }
  let selected = '';
  const document = {
    visibilityState: 'visible',
    documentElement: { scrollWidth: 600, scrollHeight: 800 },
    getElementById: (id) => byId[id] ?? null,
    createElement: (tag) => new Node(tag),
    addEventListener: (type, fn) => (docListeners[type] ??= []).push(fn),
    execCommand: () => true,
  };
  const parent = { postMessage: (m) => sent.push(JSON.parse(JSON.stringify(m))) };
  const timers = new Set();
  const globals = {
    parent,
    document,
    navigator: {},
    addEventListener: (type, fn) => (listeners[type] ??= []).push(fn),
    setTimeout: (fn, ms, ...a) => {
      const h = setTimeout(() => {
        timers.delete(h);
        fn(...a);
      }, ms);
      timers.add(h);
      return h;
    },
    clearTimeout: (h) => {
      timers.delete(h);
      clearTimeout(h);
    },
    console,
  };
  // A Selection-like object: its String() is the selected text.
  if (withGetSelection) globals.getSelection = () => ({ toString: () => selected, isCollapsed: selected === '', rangeCount: selected === '' ? 0 : 1 });
  const context = vm.createContext(globals);
  t.after(() => {
    for (const h of timers) clearTimeout(h);
  });
  vm.runInContext(scriptOf(PANEL_HTML), context);

  const flush = async () => {
    for (let i = 0; i < 5; i += 1) await new Promise((r) => setImmediate(r));
  };
  const answered = new Set();
  const requests = () => sent.filter((m) => m.method && m.id !== undefined && m.method !== 'ui/notifications/size-changed');
  const open = () => requests().filter((m) => !answered.has(m.id));
  const reply = async (id, result) => {
    answered.add(id);
    for (const fn of listeners.message) fn({ source: parent, data: { jsonrpc: '2.0', id, result } });
    await flush();
  };
  const toolAnswer = (sc) => ({ content: [{ type: 'text', text: JSON.stringify(sc) }], structuredContent: sc });

  await flush();
  const init = open().find((m) => m.method === 'ui/initialize');
  assert.ok(init, `the page sends ui/initialize first: ${JSON.stringify(sent)}`);
  await reply(init.id, {});
  const st = open().find((m) => m.method === 'tools/call' && m.params?.name === 'panel_state');
  assert.ok(st, `then panel_state: ${JSON.stringify(sent)}`);
  await reply(st.id, toolAnswer(first));

  const oneFold = (list, where, text) => {
    const found = foldsIn(list).filter((n) => n.textContent.includes(text));
    // The innermost folds holding the text: a fold inside a fold counts once.
    const inner = found.filter((n) => !found.some((m) => m !== n && all(n).includes(m)));
    assert.equal(inner.length, 1, `one fold in ${where} holds "${text.slice(0, 30)}…": ${foldsIn(list).map((n) => `[${n.className}] ${n.textContent}`).join(' | ')}`);
    return inner[0];
  };

  return {
    byId,
    select(text) {
      selected = text;
    },
    // Found again each time, in case the page draws the row anew.
    friendCodeFold: () => oneFold(byId.friends, '#friends', CODE_F),
    addedCodeFold: () => oneFold(byId.added, '#added', CODE_G),
    atOnceFold: () => oneFold(byId.friends, '#friends', 'Start at once means'),
    allFolds: () => [...foldsIn(byId.friends), ...foldsIn(byId.added)],
    // A click as a browser fires it, also on mouseup after a drag.
    async click(node) {
      assert.equal(typeof node.onclick, 'function', `the fold [${node.className}] has an onclick handler`);
      node.onclick({ preventDefault() {}, stopPropagation() {}, target: node, currentTarget: node });
      await flush();
    },
    async key(node, key) {
      assert.equal(typeof node.onkeydown, 'function', `the fold [${node.className}] has an onkeydown handler`);
      node.onkeydown({ key, preventDefault() {}, stopPropagation() {}, target: node, currentTarget: node });
      await flush();
    },
  };
}

function assertClosed(fold, what) {
  assert.equal(isOpen(fold), false, `${what} is closed: [${fold.className}]`);
  assert.equal(fold.getAttribute('aria-expanded'), 'false', `${what} has aria-expanded false`);
}
function assertOpen(fold, what) {
  assert.equal(isOpen(fold), true, `${what} is open: [${fold.className}]`);
  assert.equal(fold.getAttribute('aria-expanded'), 'true', `${what} has aria-expanded true`);
}

// ============================================================ a fold reads as a control

test('every fold in #friends and #added has role button and aria-expanded false at first', T, async (t) => {
  const page = await boot(t);
  // At least the friend's code, its "start at once" line and the code of the entry of "added you".
  const named = [page.friendCodeFold(), page.atOnceFold(), page.addedCodeFold()];
  const folds = page.allFolds();
  for (const f of named) assert.ok(folds.includes(f));
  for (const f of folds) {
    assert.equal(f.getAttribute('role'), 'button', `the fold [${f.className}] "${f.textContent.slice(0, 30)}" has role button`);
    assertClosed(f, `the fold "${f.textContent.slice(0, 30)}"`);
  }
});

// ============================================================ a click with no selection toggles

test('a click with no selection opens a friend\'s code fold and sets aria-expanded true; a second click closes it', T, async (t) => {
  const page = await boot(t);
  page.select('');
  assertClosed(page.friendCodeFold(), 'the friend\'s code');
  await page.click(page.friendCodeFold());
  assertOpen(page.friendCodeFold(), 'the friend\'s code after one click');
  await page.click(page.friendCodeFold());
  assertClosed(page.friendCodeFold(), 'the friend\'s code after a second click');
});

test('a click with no selection opens the code fold of an entry of "added you"; a second click closes it', T, async (t) => {
  const page = await boot(t);
  page.select('');
  await page.click(page.addedCodeFold());
  assertOpen(page.addedCodeFold(), 'the code of "added you" after one click');
  await page.click(page.addedCodeFold());
  assertClosed(page.addedCodeFold(), 'the code of "added you" after a second click');
});

// ============================================================ a click that ends a selection does not close

test('with text selected, a click on an open friend\'s code fold leaves it open and aria-expanded true', T, async (t) => {
  const page = await boot(t);
  page.select('');
  await page.click(page.friendCodeFold());
  assertOpen(page.friendCodeFold(), 'set-up: the friend\'s code');
  page.select(CODE_F.slice(4, 40));
  await page.click(page.friendCodeFold());
  assertOpen(page.friendCodeFold(), 'the friend\'s code after a click that ends a selection');
  page.select('');
  await page.click(page.friendCodeFold());
  assertClosed(page.friendCodeFold(), 'the friend\'s code after a later click with no selection');
});

test('with text selected, a click on an open code fold of "added you" leaves it open', T, async (t) => {
  const page = await boot(t);
  page.select('');
  await page.click(page.addedCodeFold());
  assertOpen(page.addedCodeFold(), 'set-up: the code of "added you"');
  page.select(CODE_G);
  await page.click(page.addedCodeFold());
  assertOpen(page.addedCodeFold(), 'the code of "added you" after a click that ends a selection');
});

test('with text selected, a click on the open "start at once" line fold leaves it open and aria-expanded true', T, async (t) => {
  const page = await boot(t);
  page.select('');
  assertClosed(page.atOnceFold(), 'the "start at once" line');
  await page.click(page.atOnceFold());
  assertOpen(page.atOnceFold(), 'set-up: the "start at once" line');
  page.select('every job from any chat');
  await page.click(page.atOnceFold());
  assertOpen(page.atOnceFold(), 'the "start at once" line after a click that ends a selection');
});

// ============================================================ no getSelection at all

test('with no getSelection global, a click still opens and closes a fold', T, async (t) => {
  const page = await boot(t, { withGetSelection: false });
  assertClosed(page.friendCodeFold(), 'the friend\'s code');
  await page.click(page.friendCodeFold());
  assertOpen(page.friendCodeFold(), 'the friend\'s code after one click');
  await page.click(page.friendCodeFold());
  assertClosed(page.friendCodeFold(), 'the friend\'s code after a second click');
});

// ============================================================ the keys

test('Enter on a closed fold opens it and sets aria-expanded true', T, async (t) => {
  const page = await boot(t);
  page.select('');
  assertClosed(page.friendCodeFold(), 'the friend\'s code');
  await page.key(page.friendCodeFold(), 'Enter');
  assertOpen(page.friendCodeFold(), 'the friend\'s code after Enter');
});

test('Space on a closed fold opens it and sets aria-expanded true', T, async (t) => {
  const page = await boot(t);
  page.select('');
  await page.key(page.addedCodeFold(), ' ');
  assertOpen(page.addedCodeFold(), 'the code of "added you" after Space');
});
