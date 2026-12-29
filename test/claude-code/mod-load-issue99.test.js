// The plugin's mod must load in Claude Code's engine at all
// (plugins/claude-code/hooks/mod.js, named under `modules` in hooks.json).
// When the engine refuses the module, the desktop app draws nothing of it: no
// panel button above the prompt, no choice under a show_choice call, and the
// tool group stays folded (seen 2026-12-26 in the Claude desktop app, Claude
// Code 2.1.358, while the same build drew the choice and the panel in the
// other apps).
//
// Written from Claude Code's own contract for a hooks module, not from the
// mod's code: its type file says that `claude plugin validate <dir>` reads a
// plugin's manifest and its hooks module's source the way the engine will and
// reports everything the engine would refuse, before any session loads it.
//
// Test 1 runs that scan and is the authority wherever the `claude` program
// exists. CI has no `claude`, so it is skipped there. Test 2 is a stand-in for
// one rule of the engine's scan, as the engine words it: "$ is passed to X,
// which is not a function declared at the top of this file (a function
// declaration, or a const bound to one), nor one imported from a file of the
// module's own". Test 3 is a stand-in for a second rule: $ is always spelled
// $.noun.event(...) at the call site, so no computed or optional member access
// on $, and no event of $ used as a value instead of called. Tests 2 and 3 run
// everywhere, and each catches only its own rule.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { PLUGIN_DIR, scratch } from './helpers.js';
import { claudeEnv } from './claude-env.js';

const MOD_FILE = path.join(PLUGIN_DIR, 'hooks', 'mod.js');
const VALIDATE_MS = 60_000;

// What `claude --version` gives: 'missing' only when the program is not on
// PATH (ENOENT); 'ok' when it runs and exits 0; otherwise 'broken', with what
// it gave, so that an installed claude that fails is a failure, not a skip.
function claudeVersion(env) {
  const r = spawnSync('claude', ['--version'], { encoding: 'utf8', timeout: 20_000, env });
  if (r.error && r.error.code === 'ENOENT') return { state: 'missing' };
  if (!r.error && r.status === 0) return { state: 'ok' };
  const gave = [
    r.error ? `error ${r.error.code || r.error.message}` : null,
    `exit status ${r.status}`,
    r.signal ? `signal ${r.signal}` : null,
    `stderr: ${(r.stderr || '').trim().slice(0, 2000) || '(empty)'}`,
  ].filter(Boolean).join(', ');
  return { state: 'broken', gave };
}

function run(cmd, args, ms, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], env });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`${cmd} ${args.join(' ')} took more than ${ms} ms`));
    }, ms);
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, out, err });
    });
  });
}

// Every message of the report, wherever it stands, for the assertion texts.
function messagesOf(report) {
  const found = [];
  const walk = (v) => {
    if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === 'object') {
      if (Array.isArray(v.errors)) for (const e of v.errors) found.push(typeof e === 'string' ? e : e && e.message ? e.message : JSON.stringify(e));
      for (const [k, x] of Object.entries(v)) if (k !== 'errors') walk(x);
    }
  };
  walk(report);
  return found;
}

test('claude plugin validate accepts the hooks module mod.js', { timeout: VALIDATE_MS + 30_000 }, async (t) => {
  // Both starts of claude get the clean environment of claude-env.js, so that
  // this run sends no usage data and uses none of the caller's settings.
  const env = claudeEnv(scratch(t, 'validate-').dir);
  const version = claudeVersion(env);
  if (version.state === 'missing') {
    t.skip('the claude program is not on PATH (CI has none), so the engine scan cannot run here');
    return;
  }
  assert.equal(version.state, 'ok', `claude is on PATH but claude --version failed: ${version.gave}`);
  const { code, out, err } = await run('claude', ['plugin', 'validate', '--json', PLUGIN_DIR], VALIDATE_MS, env);
  let report;
  try {
    report = JSON.parse(out);
  } catch {
    assert.fail(`claude plugin validate --json printed no JSON report (exit ${code}).\nstdout: ${out.slice(0, 2000)}\nstderr: ${err.slice(0, 2000)}`);
  }
  const all = messagesOf(report);
  const why = all.length ? `\nthe engine refuses:\n- ${all.join('\n- ')}` : '';

  const hooks = (report.contents || []).find((c) => c && c.type === 'hooks');
  assert.ok(hooks, `the report has no entry of type "hooks" for hooks/hooks.json${why}`);
  const hookErrors = (hooks.errors || []).map((e) => (e && e.message) || JSON.stringify(e));
  assert.deepEqual(hookErrors, [], `hooks/hooks.json has errors in the engine's scan:\n- ${hookErrors.join('\n- ')}`);
  assert.notEqual(hooks.modules, null, `the engine refused the hooks module (modules is null)${why}`);
  assert.ok(hooks.modules !== undefined, `the hooks entry of the report has no modules field${why}`);
  assert.match(JSON.stringify(hooks.modules), /mod\.js/, `the modules the engine accepted do not name mod.js: ${JSON.stringify(hooks.modules)}${why}`);
  assert.equal(report.success, true, `claude plugin validate reports success ${report.success} (exit ${code})${why}`);
  assert.equal(code, 0, `claude plugin validate exits ${code}${why}`);
});

// ---- the stand-in scan of test 2 ----

const KEYWORDS = new Set([
  'if', 'for', 'while', 'switch', 'catch', 'return', 'typeof', 'void', 'await', 'new', 'delete', 'in', 'of',
  'instanceof', 'yield', 'throw', 'case', 'do', 'else', 'with', 'function', 'async', 'super', 'import',
]);
// After one of these, a `/` starts a regular expression, not a division.
const REGEX_AFTER_WORDS = new Set(['return', 'typeof', 'void', 'await', 'case', 'do', 'else', 'in', 'of', 'new', 'delete', 'throw', 'yield', 'instanceof']);

// The source with comments blanked and the text of strings, templates and
// regular expressions blanked, so that nothing in them reads as code. The code
// inside a template's ${...} stays. Every newline stays, so line numbers hold.
function stripSource(src) {
  const out = src.split('');
  const blank = (i) => {
    if (out[i] !== '\n') out[i] = ' ';
  };
  // A stack of open template literals: each entry is the brace depth at which
  // its current ${...} began.
  const templates = [];
  let depth = 0;
  let last = ''; // last significant code token: a word or one punctuation char
  let i = 0;
  const n = src.length;
  const readTemplate = () => {
    // i is just after a ` or a }, inside template text
    while (i < n) {
      const c = src[i];
      if (c === '\\') {
        blank(i);
        if (i + 1 < n) blank(i + 1);
        i += 2;
      } else if (c === '`') {
        i += 1;
        last = 'x';
        return;
      } else if (c === '$' && src[i + 1] === '{') {
        blank(i); // the $ of ${ is not the hook's $
        i += 2;
        templates.push(depth);
        depth += 1;
        last = '{';
        return;
      } else {
        blank(i);
        i += 1;
      }
    }
  };
  while (i < n) {
    const c = src[i];
    const d = src[i + 1];
    if (c === '/' && d === '/') {
      while (i < n && src[i] !== '\n') blank(i++);
    } else if (c === '/' && d === '*') {
      blank(i);
      blank(i + 1);
      i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) blank(i++);
      if (i < n) {
        blank(i);
        blank(i + 1);
        i += 2;
      }
    } else if (c === '"' || c === "'") {
      i += 1;
      while (i < n && src[i] !== c && src[i] !== '\n') {
        if (src[i] === '\\') blank(i++);
        if (i < n) blank(i++);
      }
      i += 1;
      last = 'x';
    } else if (c === '`') {
      i += 1;
      readTemplate();
    } else if (c === '/' && (last === '' || /[(,=:[!&|?{};+\-*%<>~^]/.test(last) || REGEX_AFTER_WORDS.has(last))) {
      // a regular expression literal
      i += 1;
      let inClass = false;
      while (i < n && src[i] !== '\n') {
        const r = src[i];
        if (r === '\\') {
          blank(i++);
          if (i < n) blank(i++);
          continue;
        }
        if (r === '[') inClass = true;
        else if (r === ']') inClass = false;
        else if (r === '/' && !inClass) break;
        blank(i++);
      }
      i += 1;
      while (i < n && /[a-z]/i.test(src[i])) i += 1;
      last = 'x';
    } else if (c === '{') {
      depth += 1;
      last = '{';
      i += 1;
    } else if (c === '}') {
      depth -= 1;
      i += 1;
      if (templates.length && templates[templates.length - 1] === depth) {
        templates.pop();
        readTemplate();
      } else last = '}';
    } else if (/[A-Za-z_$]/.test(c)) {
      let j = i;
      while (j < n && /[\w$]/.test(src[j])) j += 1;
      last = src.slice(i, j);
      i = j;
    } else if (/\s/.test(c)) {
      i += 1;
    } else {
      last = /[0-9.]/.test(c) ? 'x' : c;
      i += 1;
    }
  }
  return out.join('');
}

// Names declared at the top of the file: a function declaration, a const
// bound to a function, or a named import from a file of the module's own.
// `code` is the stripped source; `src` the source itself, at the same
// offsets, for the path of an import (whose text the stripping blanked).
function topLevelFunctions(code, src) {
  const names = new Set();
  const fn = /^(?:export\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/gm;
  for (const m of code.matchAll(fn)) names.add(m[1]);
  const bound = /^(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?(?:function\b|\([^)]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>)/gm;
  for (const m of code.matchAll(bound)) names.add(m[1]);
  const imp = /^import\s*\{([^}]*)\}\s*from\s*(['"])[^'"\n]*\2/gm;
  for (const m of code.matchAll(imp)) {
    const quoted = src.slice(m.index, m.index + m[0].length).match(/(['"])([^'"]*)\1\s*$/);
    if (!quoted || !/^\.{1,2}\//.test(quoted[2])) continue; // not a file of the module's own
    for (const part of m[1].split(',')) {
      const local = part.trim().split(/\s+as\s+/).pop().trim();
      if (local) names.add(local);
    }
  }
  return names;
}

// The arguments of the call whose `(` stands at `open`, split at top-level
// commas, and the index just after its `)`.
function argsAt(code, open) {
  const args = [];
  let depth = 0;
  let start = open + 1;
  for (let i = open; i < code.length; i += 1) {
    const c = code[i];
    if (c === '(' || c === '[' || c === '{') depth += 1;
    else if (c === ')' || c === ']' || c === '}') {
      depth -= 1;
      if (depth === 0) {
        args.push(code.slice(start, i).trim());
        return { args, end: i + 1 };
      }
    } else if (c === ',' && depth === 1) {
      args.push(code.slice(start, i).trim());
      start = i + 1;
    }
  }
  return { args, end: code.length };
}

// Each call that passes `$` itself as an argument, with its callee and line.
// The registration on(...) and next(...) are left out, and so are parameter
// lists: those of a function declaration or expression, of an arrow
// (`(...) =>`) and of a method (`name(...) {`).
function callsPassingDollar(code) {
  const found = [];
  const callee = /([A-Za-z_$][\w$]*(?:\s*\.\s*[A-Za-z_$][\w$]*)*)\s*\(/g;
  for (const m of code.matchAll(callee)) {
    const name = m[1].replace(/\s+/g, '');
    const open = m.index + m[0].length - 1;
    const before = code.slice(0, m.index);
    if (/[\w$.]$/.test(before)) continue; // part of a longer name
    if (/\bfunction\s*\*?\s*$/.test(before)) continue; // function name(...)
    const head = name.split('.')[0];
    if (!name.includes('.') && KEYWORDS.has(name)) continue;
    if (name === 'on' || name === 'next' || head === '$') continue;
    const { args, end } = argsAt(code, open);
    const after = code.slice(end);
    if (/^\s*=>/.test(after) || /^\s*\{/.test(after)) continue; // arrow or method parameters
    if (!args.includes('$')) continue;
    found.push({ callee: name, line: before.split('\n').length });
  }
  return found;
}

test('every call in mod.js that passes $ goes to a function declared at the top of the file', () => {
  const src = fs.readFileSync(MOD_FILE, 'utf8');
  const code = stripSource(src);
  const top = topLevelFunctions(code, src);
  const calls = callsPassingDollar(code);
  assert.ok(calls.length > 0, 'the scan found no call that passes $ in mod.js; the stand-in scan is broken');
  const bad = calls.filter((c) => c.callee.includes('.') || !top.has(c.callee));
  assert.deepEqual(
    bad.map((c) => `mod.js:${c.line}: $ is passed to "${c.callee}"`),
    [],
    'the engine refuses a module that passes $ to anything but a function declared at the top of the file ' +
      '(a function declaration, or a const bound to one) or imported from a file of its own:\n' +
      bad.map((c) => `- mod.js:${c.line}: $ is passed to "${c.callee}"`).join('\n'),
  );
});

// Each use of $ that is not spelled $.noun.event(...), with its line and why.
// The engine's own words (Claude Code 2.1.358, 2026-12-26, on small probe
// modules): "a computed or optional member access on $; $ is always spelled
// $.noun.event(...) at the call site" (for `$?.clock?.after`), and
// "$.clock.after is used as a value (an event of $ bound, passed or read)
// instead of called" (for `typeof $.clock.after === "function"`). A $ that
// stands alone, as an argument or a parameter, is left to test 2.
function badDollarUses(code) {
  const found = [];
  const NAME = /^\s*\.\s*([A-Za-z_$][\w$]*)/;
  for (let i = 0; i < code.length; i += 1) {
    if (code[i] !== '$') continue;
    if (/[\w$]/.test(code[i - 1] || '') || /[\w$]/.test(code[i + 1] || '')) continue; // part of a longer name
    if (/\.\s*$/.test(code.slice(Math.max(0, i - 20), i))) continue; // x.$ is not the hook's $
    const line = code.slice(0, i).split('\n').length;
    let rest = code.slice(i + 1);
    if (/^\s*(\?\.|\[)/.test(rest)) {
      found.push({ line, why: 'a computed or optional member access on $' });
      continue;
    }
    const noun = rest.match(NAME);
    if (!noun) continue; // $ alone
    rest = rest.slice(noun[0].length);
    if (/^\s*(\?\.|\[)/.test(rest)) {
      found.push({ line, why: `a computed or optional member access on $.${noun[1]}` });
      continue;
    }
    const event = rest.match(NAME);
    if (!event) {
      found.push({ line, why: `$.${noun[1]} is used without an event` });
      continue;
    }
    rest = rest.slice(event[0].length);
    if (!/^\s*\(/.test(rest)) found.push({ line, why: `$.${noun[1]}.${event[1]} is used as a value instead of called` });
  }
  return found;
}

test('every use of $ in mod.js is spelled $.noun.event(...), called', () => {
  const code = stripSource(fs.readFileSync(MOD_FILE, 'utf8'));
  assert.ok(/\$\s*\.\s*[A-Za-z_]/.test(code), 'the scan found no $.noun in mod.js; the stand-in scan is broken');
  const bad = badDollarUses(code);
  assert.deepEqual(
    bad.map((b) => `mod.js:${b.line}: ${b.why}`),
    [],
    'the engine refuses a module that does not spell $ as $.noun.event(...) at the call site:\n' +
      bad.map((b) => `- mod.js:${b.line}: ${b.why}`).join('\n'),
  );
});
