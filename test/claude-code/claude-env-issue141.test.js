// A test that starts the `claude` program must give it a clean environment:
// no ORCA_, CLAUDE or ANTHROPIC_ variable of the caller, a scratch config
// folder and HOME, and no nonessential traffic (no usage data, no update
// check), so that the test's own run neither sends usage data nor uses the
// caller's settings. Every such test starts claude through one shared
// helper, spawnClaude or spawnSyncClaude of test/claude-code/claude-env.js,
// which builds that environment itself, so that the tests cannot drift apart
// and no test can forget to pass it (2026-12-29; on 2026-12-26 one test got a
// clean environment of its own and an older one still passed the caller's
// whole environment, and in a review a launch whose env argument was left out
// still passed a scan of the sources).
//
// Written from the requirement and the helper's public interface, not from
// its code. Nothing here starts the real `claude`: a fake `claude` comes
// first on PATH, notes its arguments and only what the assertions need of its
// environment (which marker names it got, how many other ORCA_, ANTHROPIC_ or
// CLAUDE variables, and the values of the variables the helper sets), and
// exits at once. The caller's environment given to each child is a small
// made-up one, never a copy of this process's. The fake is a shell script, so
// the tests that use it are skipped on Windows; the scan and the test of
// claudeEnv run everywhere.
//
// The scan counts as a start of claude a call whose first argument is the
// text 'claude' (or a path ending in /claude, or a const bound to one of
// those), made to spawn, spawnSync, execFile or execFileSync, to exec or
// execSync with a command line that begins with claude, or to a function of
// the test's own (defined in its file, or imported from a file under the
// repository, followed through re-exports) whose body calls one of those.
// Outside claude-env.js every such start is a fault; inside it, the start
// must pass an env option. It does not see a program name built at run time,
// a call through an object (`helpers.run('claude')`), a wrapper that calls
// another wrapper, or a shell that runs claude (`sh -c 'claude ...'`). What
// actually reaches the child is checked at run time, for the helper and for
// both tests that start claude today.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { scratch, repoRoot } from '../core/helpers/procs.js';

const TEST_DIR = path.join(repoRoot, 'test');
const HELPER = path.join(TEST_DIR, 'claude-code', 'claude-env.js');
const OLDER_TEST = path.join(TEST_DIR, 'claude-code', 'mod-load-issue99.test.js');
const NEWER_TEST = path.join(TEST_DIR, 'claude-code', 'mod-real-engine-issue99.test.js');
const SELF = fileURLToPath(import.meta.url);

const PROCESS_CALLS = new Set(['spawn', 'spawnSync', 'execFile', 'execFileSync', 'exec', 'execSync']);
const SHELL_CALLS = new Set(['exec', 'execSync']);
const KEYWORDS = new Set(['if', 'for', 'while', 'switch', 'catch', 'return', 'typeof', 'void', 'await', 'new', 'delete', 'in', 'of', 'function', 'async', 'super', 'import']);
const REGEX_AFTER_WORDS = new Set(['return', 'typeof', 'void', 'await', 'case', 'do', 'else', 'in', 'of', 'new', 'delete', 'throw', 'yield', 'instanceof']);

// The source twice, at the same offsets: `code` with comments blanked, and
// `shape` with the text of strings, templates and regular expressions blanked
// too (their quotes stay, and so does the code inside a template's ${...}).
// Calls are found in `shape`, so that a call written in a string or a comment
// is no call; the value of an argument is read from `code`.
function prepare(src) {
  const code = src.split('');
  const shape = src.split('');
  const n = src.length;
  const blankBoth = (k) => {
    if (src[k] !== '\n') code[k] = shape[k] = ' ';
  };
  const blankShape = (k) => {
    if (src[k] !== '\n') shape[k] = ' ';
  };
  const templates = [];
  let depth = 0;
  let last = '';
  let i = 0;
  const readTemplate = () => {
    while (i < n) {
      const c = src[i];
      if (c === '\\') {
        blankShape(i);
        if (i + 1 < n) blankShape(i + 1);
        i += 2;
      } else if (c === '`') {
        i += 1;
        last = 'x';
        return;
      } else if (c === '$' && src[i + 1] === '{') {
        i += 2;
        templates.push(depth);
        depth += 1;
        last = '{';
        return;
      } else {
        blankShape(i);
        i += 1;
      }
    }
  };
  while (i < n) {
    const c = src[i];
    const d = src[i + 1];
    if (c === '/' && d === '/') {
      while (i < n && src[i] !== '\n') blankBoth(i++);
    } else if (c === '/' && d === '*') {
      blankBoth(i);
      blankBoth(i + 1);
      i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) blankBoth(i++);
      if (i < n) {
        blankBoth(i);
        blankBoth(i + 1);
        i += 2;
      }
    } else if (c === '"' || c === "'") {
      i += 1;
      while (i < n && src[i] !== c && src[i] !== '\n') {
        if (src[i] === '\\') blankShape(i++);
        if (i < n) blankShape(i++);
      }
      i += 1;
      last = 'x';
    } else if (c === '`') {
      i += 1;
      readTemplate();
    } else if (c === '/' && (last === '' || /[(,=:[!&|?{};+\-*%<>~^]/.test(last) || REGEX_AFTER_WORDS.has(last))) {
      i += 1;
      let inClass = false;
      while (i < n && src[i] !== '\n') {
        const r = src[i];
        if (r === '\\') {
          blankShape(i++);
          if (i < n) blankShape(i++);
          continue;
        }
        if (r === '[') inClass = true;
        else if (r === ']') inClass = false;
        else if (r === '/' && !inClass) break;
        blankShape(i++);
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
  return { code: code.join(''), shape: shape.join('') };
}

const lineOf = (text, index) => text.slice(0, index).split('\n').length;

// The arguments of the call whose `(` stands at `open` in `shape`, as offset
// ranges, and the offset just after its `)`.
function argsAt(shape, open) {
  const ranges = [];
  let depth = 0;
  let start = open + 1;
  for (let i = open; i < shape.length; i += 1) {
    const c = shape[i];
    if (c === '(' || c === '[' || c === '{') depth += 1;
    else if (c === ')' || c === ']' || c === '}') {
      depth -= 1;
      if (depth === 0) {
        if (shape.slice(start, i).trim()) ranges.push([start, i]);
        return { ranges, end: i + 1 };
      }
    } else if (c === ',' && depth === 1) {
      ranges.push([start, i]);
      start = i + 1;
    }
  }
  return { ranges, end: shape.length };
}

// Every call in `shape` from offset `from` to `to`, with its callee and its
// argument ranges, for which `wanted(name, open)` holds. Declarations and
// parameter lists are left out.
function callsIn(shape, from = 0, to = shape.length, wanted = () => true) {
  const found = [];
  const callee = /([A-Za-z_$][\w$]*(?:\s*\.\s*[A-Za-z_$][\w$]*)*)\s*\(/g;
  callee.lastIndex = from;
  let m;
  while ((m = callee.exec(shape)) && m.index < to) {
    const name = m[1].replace(/\s+/g, '');
    if (/[\w$.]/.test(shape[m.index - 1] || '')) continue;
    if (/\bfunction\s*\*?\s*$/.test(shape.slice(Math.max(0, m.index - 20), m.index))) continue;
    if (!name.includes('.') && KEYWORDS.has(name)) continue;
    const open = m.index + m[0].length - 1;
    if (!wanted(name, open)) continue;
    const { ranges, end } = argsAt(shape, open);
    const after = shape.slice(end);
    if (/^\s*=>/.test(after) || /^\s*\{/.test(after)) continue;
    found.push({ name, last: name.split('.').pop(), dotted: name.includes('.'), index: m.index, ranges });
  }
  return found;
}

const argText = (code, call, k) => (call.ranges[k] ? code.slice(call.ranges[k][0], call.ranges[k][1]).trim() : undefined);

// Names bound to the program name, as in `const BIN = 'claude'`.
function claudeNames(code) {
  const names = new Set();
  for (const m of code.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(['"`])([^'"`\n]*)\2/g)) {
    if (m[3] === 'claude' || m[3].endsWith('/claude')) names.add(m[1]);
  }
  return names;
}

function namesClaude(text, names, shellForm) {
  if (text === undefined) return false;
  if (names.has(text)) return true;
  const m = text.match(/^(['"`])([^'"`]*)\1$/);
  if (!m) return false;
  const program = shellForm ? m[2].trim().split(/\s+/)[0] : m[2];
  return program === 'claude' || program.endsWith('/claude');
}

// The options argument of a call of child_process.
function optionsOf(code, shape, call) {
  if (SHELL_CALLS.has(call.last)) return argText(code, call, 1);
  const second = call.ranges[1] ? shape.slice(call.ranges[1][0], call.ranges[1][1]).trim() : '';
  return argText(code, call, second.startsWith('{') ? 1 : 2);
}

// What is wrong with the env that these options give the child, or null.
function envProblem(options) {
  if (!options || !/\benv\b/.test(options)) return "passes no env option, so the child gets the caller's whole environment";
  // process.env as the parent given to claudeEnv is fine; anywhere else in
  // the options it brings the caller's environment back.
  if (/\bprocess\.env\b/.test(options.replace(/\bclaudeEnv\s*\([^()]*\)/g, ''))) return "passes process.env, the caller's environment, in env";
  return null;
}

// The body of the function `name` declared at the top of a file, as offsets.
function definitionIn(shape, name) {
  const esc = name.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
  const fn = new RegExp(`(?:^|[^\\w$.])(?:async\\s+)?function\\s*\\*?\\s*${esc}\\s*\\(`, 'g');
  const bound = new RegExp(`(?:^|[^\\w$.])(?:const|let|var)\\s+${esc}\\s*=`, 'g');
  const f = fn.exec(shape);
  if (f) {
    const params = argsAt(shape, f.index + f[0].length - 1);
    const open = shape.indexOf('{', params.end);
    if (open < 0) return null;
    return { from: f.index, to: argsAt(shape, open).end };
  }
  const b = bound.exec(shape);
  if (!b) return null;
  let depth = 0;
  let lastSeen = '';
  for (let i = b.index + b[0].length; i < shape.length; i += 1) {
    const c = shape[i];
    if (c === '(' || c === '[' || c === '{') depth += 1;
    else if (c === ')' || c === ']' || c === '}') depth -= 1;
    else if (depth === 0 && (c === ';' || (c === '\n' && (lastSeen === ')' || lastSeen === '}')))) return { from: b.index, to: i };
    if (!/\s/.test(c)) lastSeen = c;
  }
  return { from: b.index, to: shape.length };
}

// Where the function `name`, used in `file`, is defined: in the file itself,
// or in a file of the repository that it imports `name` from (followed
// through re-exports). `{ none: true }` for a name imported from a package or
// not imported at all (a global), `{ lost: true }` when a file of the
// repository was named and the definition could not be found.
function findDefinition(name, file, read, depth = 0) {
  const src = read(file);
  if (src === undefined) return { lost: true };
  const { code, shape } = prepare(src);
  const own = definitionIn(shape, name);
  if (own) return { file, code, shape, ...own };
  if (depth > 4) return { lost: true };
  for (const m of code.matchAll(/\b(?:import|export)\s*\{([^}]*)\}\s*from\s*(['"])([^'"\n]+)\2/g)) {
    for (const part of m[1].split(',')) {
      const [orig, local = orig] = part.trim().split(/\s+as\s+/).map((s) => s.trim());
      if (local !== name) continue;
      if (!/^\.{1,2}\//.test(m[3])) return { none: true };
      return findDefinition(orig, path.resolve(path.dirname(file), m[3]), read, depth + 1);
    }
  }
  return { none: true };
}

// Every start of claude in one file, and what is wrong with each, if anything.
// `read(file)` gives a file's text, or undefined when there is none; `helper`
// is the one file that may start claude itself.
function scanFile(file, read, helper = HELPER) {
  const src = read(file);
  // A start needs the text claude, ending a quoted program name or path or
  // opening a command line; a file without it is not read further.
  if (!/claude['"`]|['"`/]claude\s/.test(src)) return { starts: [], problems: [] };
  const { code, shape } = prepare(src);
  const names = claudeNames(code);
  const rel = (f) => path.relative(repoRoot, f) || f;
  const isHelper = (f) => path.resolve(f) === path.resolve(helper);
  const outside = 'outside claude-env.js; a test starts claude only through spawnClaude or spawnSyncClaude, which give it the clean environment';
  const starts = [];
  const problems = [];
  // Only calls whose first argument may name claude are looked at closely.
  const mayNameClaude = (name, open) => {
    const head = code.slice(open + 1, open + 300).trimStart();
    if (/^(['"`])[^'"`\n]*claude/.test(head)) return true;
    const word = head.match(/^[A-Za-z_$][\w$]*/);
    return Boolean(word && names.has(word[0]));
  };
  for (const call of callsIn(shape, 0, shape.length, mayNameClaude)) {
    const where = `${rel(file)}:${lineOf(code, call.index)}`;
    if (PROCESS_CALLS.has(call.last)) {
      if (!namesClaude(argText(code, call, 0), names, SHELL_CALLS.has(call.last))) continue;
      starts.push(where);
      if (!isHelper(file)) {
        problems.push(`${where}: ${call.name}(${argText(code, call, 0)}, ...) starts claude ${outside}`);
        continue;
      }
      const why = envProblem(optionsOf(code, shape, call));
      if (why) problems.push(`${where}: ${call.name}(${argText(code, call, 0)}, ...) ${why}`);
      continue;
    }
    if (call.dotted || !namesClaude(argText(code, call, 0), names, false)) continue;
    const def = findDefinition(call.name, file, read);
    if (def.none) continue;
    if (def.lost) {
      starts.push(where);
      problems.push(`${where}: ${call.name}('claude', ...) may start claude, but the scan cannot find where ${call.name} is defined`);
      continue;
    }
    const inner = callsIn(def.shape, def.from, def.to).filter((c) => PROCESS_CALLS.has(c.last));
    if (!inner.length) continue;
    starts.push(where);
    if (isHelper(file) && isHelper(def.file)) continue;
    problems.push(`${where}: ${call.name}('claude', ...) starts claude with ${inner[0].name} at ${rel(def.file)}:${lineOf(def.code, inner[0].index)}, ${outside}`);
  }
  return { starts, problems: [...new Set(problems)] };
}

// Whether a file imports spawnClaude or spawnSyncClaude from claude-env.js
// and calls it.
const callsHelperStart = (src) => {
  const { code } = prepare(src);
  return /\bimport\s*\{[^}]*\b(?:spawnClaude|spawnSyncClaude)\b[^}]*\}\s*from\s*(['"])[^'"\n]*\bclaude-env\.js\1/.test(code) &&
    /\b(?:spawnClaude|spawnSyncClaude)\s*\(/.test(code);
};

function testFiles(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name.startsWith('.') || e.name === 'node_modules') continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...testFiles(p));
    else if (/\.(?:m|c)?js$/.test(e.name)) out.push(p);
  }
  return out;
}

const readDisk = (file) => {
  for (const f of [file, `${file}.js`]) {
    try {
      return fs.readFileSync(f, 'utf8');
    } catch {}
  }
  return undefined;
};

test('the scan finds each form of a start of claude, and only real starts', () => {
  // Native paths for the keys and the lookups alike, so that this runs with
  // the path rules of any system.
  const D = path.resolve(path.sep, 'repo', 'test', 'x');
  const at = (name) => path.join(D, name);
  const files = {
    [at('bad.test.js')]: [
      "import { spawn, spawnSync, execFile, exec, execSync } from 'node:child_process';",
      "spawn('claude', ['-p'], { stdio: 'ignore' });",
      "spawnSync(\"claude\", ['--version'], { encoding: 'utf8', timeout: 20_000 });",
      "execFile('claude', ['plugin', 'validate', dir], () => {});",
      "exec('claude plugin validate .');",
      "execSync(`/usr/local/bin/claude --version`, { encoding: 'utf8' });",
      "spawnSync('claude', ['--version'], { env: claudeEnv(dir) });",
      'function run(cmd, args, ms) {',
      "  return new Promise((resolve) => { const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], env }); child.on('close', resolve); });",
      '}',
      "run('claude', ['plugin', 'validate', '--json', dir], 60_000);",
      "const BIN = 'claude';",
      'spawn(BIN, []);',
      "spawn('claude', [], { env: process.env });",
      "spawn('claude', args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], detached: true });",
      "import { runIt } from './procs.js';",
      "runIt('claude', ['x']);",
    ].join('\n'),
    [at('procs.js')]: "import { spawn } from 'node:child_process';\nexport function runIt(cmd, args) {\n  return spawn(cmd, args, {});\n}\n",
    [at('text.test.js')]: [
      '// Starts the `claude` program: spawn(\'claude\', args) with a clean env.',
      "/* spawnSync('claude', ['--version']) */",
      "import { spawn, spawnSync } from 'node:child_process';",
      "const agent = { name: 'claude', status: 'idle' };",
      "const said = \"spawn('claude', [])\";",
      "const tpl = `run('claude')`;",
      "const re = /spawn\\('claude'/;",
      "makeHome(s, 'claude', 'claude-code');",
      "spawn('agy', ['plugin', 'validate', dir]);",
      "spawnSync('agy', ['--version'], { encoding: 'utf8' });",
      "spawn(process.execPath, ['--test', 'claude']);",
      "function homeFor(h) { return path.join('/x', h); }",
      "homeFor('claude');",
      "assert.equal('claude', agent.name);",
      "import { other } from 'some-package';",
      "other('claude');",
    ].join('\n'),
    [at('good.test.js')]: [
      "import { spawnClaude, spawnSyncClaude } from './claude-env.js';",
      "const version = spawnSyncClaude(dir, ['--version'], { encoding: 'utf8', timeout: 20_000 });",
      "const child = spawnClaude(dir, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'], detached: true }, { CLAUDE_CODE_ENTRYPOINT: 'claude-desktop' });",
      "assert.deepEqual(Object.keys(env).filter((k) => k.startsWith('ORCA_')), []);",
    ].join('\n'),
    [at('claude-env.js')]: [
      "import { spawn, spawnSync } from 'node:child_process';",
      'export function spawnClaude(dir, args, options = {}, extra = {}) {',
      "  return spawn('claude', args, { ...options, env: build(dir, extra) });",
      '}',
      'export function spawnSyncClaude(dir, args, options = {}, extra = {}) {',
      '  const env = build(dir, extra);',
      "  return spawnSync('claude', args, { ...options, env });",
      '}',
    ].join('\n'),
    [at('bad-helper.js')]: [
      "import { spawn } from 'node:child_process';",
      'export function spawnClaude(dir, args, options = {}) {',
      "  return spawn('claude', args, options);",
      '}',
    ].join('\n'),
  };
  const read = (f) => files[path.resolve(f)] ?? files[path.resolve(`${f}.js`)];

  const bad = scanFile(at('bad.test.js'), read, at('claude-env.js'));
  assert.deepEqual(bad.starts.map((s) => Number(s.split(':').pop())), [2, 3, 4, 5, 6, 7, 11, 13, 14, 15, 17], `starts found in the bad source: ${bad.starts.join(', ')}`);
  assert.equal(bad.problems.length, 11, `each start outside the helper is a problem, with an env or without:\n${bad.problems.join('\n')}`);
  assert.ok(bad.problems.some((p) => /bad\.test\.js:17: runIt.*procs\.js:3/.test(p)), `a start through a wrapper of another file is followed there:\n${bad.problems.join('\n')}`);

  assert.deepEqual(scanFile(at('text.test.js'), read, at('claude-env.js')), { starts: [], problems: [] }, 'text, comments, other programs and functions that start nothing are no start of claude');
  assert.deepEqual(scanFile(at('good.test.js'), read, at('claude-env.js')), { starts: [], problems: [] }, 'starts through spawnClaude and spawnSyncClaude are clean');
  assert.ok(callsHelperStart(files[at('good.test.js')]), 'a test that imports and calls spawnClaude is seen to use the helper');
  assert.ok(!callsHelperStart(files[at('bad.test.js')]), 'a test that starts claude itself is not seen to use the helper');

  const helper = scanFile(at('claude-env.js'), read, at('claude-env.js'));
  assert.equal(helper.starts.length, 2, `the helper's own starts are found: ${helper.starts.join(', ')}`);
  assert.deepEqual(helper.problems, [], 'the helper may start claude itself, with an env');
  const badHelper = scanFile(at('bad-helper.js'), read, at('bad-helper.js'));
  assert.ok(badHelper.problems.some((p) => /passes no env option/.test(p)), `the helper's own start with no env is a problem: ${badHelper.problems.join('\n')}`);
});

test('no test under test/ starts claude except through spawnClaude or spawnSyncClaude of claude-env.js', () => {
  const problems = [];
  for (const file of testFiles(TEST_DIR).filter((f) => f !== SELF)) problems.push(...scanFile(file, readDisk).problems);
  for (const known of [OLDER_TEST, NEWER_TEST]) {
    if (!callsHelperStart(fs.readFileSync(known, 'utf8'))) problems.push(`${path.relative(repoRoot, known)}: starts claude but does not import and call spawnClaude or spawnSyncClaude from claude-env.js`);
  }
  assert.deepEqual(problems, [], `starts of claude under test/ that do not go through the helper:\n- ${problems.join('\n- ')}`);
});

test('claudeEnv drops ORCA_, CLAUDE and ANTHROPIC_ variables, keeps the rest, and sets a scratch config folder and HOME with no nonessential traffic', async (t) => {
  const s = scratch(t, 'issue141-env-');
  const { claudeEnv } = await import(pathToFileURL(HELPER).href);
  assert.equal(typeof claudeEnv, 'function', 'claude-env.js exports claudeEnv');
  const parent = {
    PATH: '/guard/bin:/usr/bin',
    LANG: 'C',
    HEYFLEET_KEEP: 'kept',
    ORCA_SESSION_ID: 'caller',
    ORCA_X: '1',
    CLAUDECODE: '1',
    CLAUDE_CODE_ENTRYPOINT: 'cli',
    CLAUDE_CONFIG_DIR: '/caller/config',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '0',
    ANTHROPIC_API_KEY: 'not-a-key',
    ANTHROPIC_BASE_URL: 'http://127.0.0.1:9',
    HOME: '/caller/home',
  };
  const before = { ...parent };
  const env = claudeEnv(s.dir, parent);
  assert.deepEqual(env, {
    PATH: '/guard/bin:/usr/bin',
    LANG: 'C',
    HEYFLEET_KEEP: 'kept',
    CLAUDE_CONFIG_DIR: path.join(s.dir, 'claude-config'),
    HOME: path.join(s.dir, 'claude-home'),
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  });
  assert.notEqual(env, parent, 'claudeEnv returns a new object');
  assert.deepEqual(parent, before, 'claudeEnv leaves the parent as it was');
  assert.ok(fs.statSync(path.join(s.dir, 'claude-config')).isDirectory(), 'the config folder is created');
  assert.ok(fs.statSync(path.join(s.dir, 'claude-home')).isDirectory(), 'the HOME folder is created');

  const unset = claudeEnv(s.dir, { PATH: '/usr/bin' });
  assert.equal(unset.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, '1', 'no nonessential traffic when the parent has the setting unset');

  const fromProcess = claudeEnv(s.dir);
  assert.equal(fromProcess.PATH, process.env.PATH, 'the default parent is process.env');
  const leaked = Object.keys(fromProcess).filter((k) => /^(ORCA_|ANTHROPIC_)/.test(k) || (k.startsWith('CLAUDE') && k !== 'CLAUDE_CONFIG_DIR' && k !== 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC'));
  assert.deepEqual(leaked, [], 'nothing of the caller with ORCA_, CLAUDE or ANTHROPIC_ reaches the child from process.env');
});

// Windows spells the search path `Path`, and a plain copy of process.env has no
// `PATH` there. Made-up parents show on any system that the helper gives it as
// `PATH` (2027-01-01).
test('claudeEnv gives a search path spelled in another case as PATH, and leaves a parent with PATH or with none as it is', async (t) => {
  const s = scratch(t, 'issue141-env-path-');
  const { claudeEnv } = await import(pathToFileURL(HELPER).href);
  const set = {
    CLAUDE_CONFIG_DIR: path.join(s.dir, 'claude-config'),
    HOME: path.join(s.dir, 'claude-home'),
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  };

  assert.deepEqual(claudeEnv(s.dir, { PATH: '/usr/bin', Path: '/other' }), { PATH: '/usr/bin', Path: '/other', ...set }, 'a parent with PATH is kept as it is');
  assert.deepEqual(claudeEnv(s.dir, { PATHEXT: '.EXE', LANG: 'C' }), { PATHEXT: '.EXE', LANG: 'C', ...set }, 'a parent with no search path gets no PATH');

  for (const spelling of ['Path', 'path']) {
    const parent = { [spelling]: '/guard/bin:/usr/bin', PATHEXT: '.EXE' };
    assert.deepEqual(claudeEnv(s.dir, parent), { PATH: '/guard/bin:/usr/bin', PATHEXT: '.EXE', ...set }, `a parent's ${spelling} is given as PATH, and only as PATH`);
    assert.deepEqual(parent, { [spelling]: '/guard/bin:/usr/bin', PATHEXT: '.EXE' }, 'claudeEnv leaves the parent as it was');
  }
});

const FAKE = { skip: process.platform === 'win32' ? 'the fake claude is a shell script' : false };

// The marker variables of the made-up caller, which must not reach claude,
// and the variables whose values the fake notes.
const MARKERS = ['ORCA_GUARD_MARKER', 'CLAUDE_GUARD_MARKER', 'CLAUDECODE', 'ANTHROPIC_API_KEY'];
const NOTED = ['CLAUDE_CONFIG_DIR', 'HOME', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', 'CLAUDE_CODE_ENTRYPOINT', 'HEYFLEET_GUARD_KEPT', 'HEYFLEET_GUARD_EXTRA'];
const SET_BY_HELPER = ['CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', 'CLAUDE_CODE_ENTRYPOINT'];
const CALLER_ENTRYPOINT = 'guard-caller-entrypoint';

// The fake `claude` first on PATH, and a made-up caller's environment with
// the markers; `notes()` gives what the fake noted, one entry per start. The
// fake answers --version with a version and `plugin validate` with a report
// that names no hooks (so the older test fails there), and exits at once for
// any other call (so the newer test's engine is gone before it is asked
// anything). Only the notes are judged.
function fakeClaude(s) {
  const bin = path.join(s.dir, 'bin');
  const record = path.join(s.dir, 'record');
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(record, { recursive: true });
  const script = path.join(s.dir, 'fake-claude.mjs');
  fs.writeFileSync(
    script,
    `import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
const args = process.argv.slice(2);
const markers = ${JSON.stringify(MARKERS)};
const noted = ${JSON.stringify(NOTED)};
const known = new Set([...markers, ...${JSON.stringify(SET_BY_HELPER)}]);
const note = {
  args,
  markers: markers.filter((k) => k in process.env),
  others: Object.keys(process.env).filter((k) => /^(ORCA_|ANTHROPIC_|CLAUDE)/.test(k) && !known.has(k)).length,
  values: Object.fromEntries(noted.map((k) => [k, process.env[k] ?? null])),
};
fs.writeFileSync(path.join(${JSON.stringify(record)}, randomUUID() + '.json'), JSON.stringify(note));
if (args[0] === '--version') { process.stdout.write('0.0.0 (a fake claude of a test)\\n'); process.exit(0); }
if (args[0] === 'plugin') { process.stdout.write(JSON.stringify({ success: false, contents: [] }) + '\\n'); process.exit(1); }
process.exit(0);
`,
  );
  const shim = path.join(bin, 'claude');
  fs.writeFileSync(shim, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} "$@"\n`);
  fs.chmodSync(shim, 0o755);
  const callerHome = path.join(s.dir, 'caller-home');
  const callerConfig = path.join(s.dir, 'caller-config');
  const caller = {
    PATH: [bin, path.dirname(process.execPath), '/usr/bin', '/bin'].join(path.delimiter),
    HOME: callerHome,
    CLAUDE_CONFIG_DIR: callerConfig,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '0',
    CLAUDE_CODE_ENTRYPOINT: CALLER_ENTRYPOINT,
    CLAUDECODE: '1',
    ORCA_GUARD_MARKER: 'guard-marker',
    CLAUDE_GUARD_MARKER: 'guard-marker',
    ANTHROPIC_API_KEY: 'guard-marker-not-a-key',
    HEYFLEET_GUARD_KEPT: 'kept',
  };
  const notes = () => fs.readdirSync(record).map((f) => JSON.parse(fs.readFileSync(path.join(record, f), 'utf8')));
  return { caller, callerHome, callerConfig, notes };
}

// A short name of one start of claude, for the messages.
const startName = (note) => {
  const all = `claude ${note.args.join(' ')}`;
  return all.length > 80 ? `${all.slice(0, 77)}...` : all;
};

// What is wrong with the environment that one start of claude got.
function wrongEnv(note, fake) {
  const start = startName(note);
  const v = note.values;
  const wrong = note.markers.map((k) => `${start}: got ${k} of the caller`);
  if (note.others) wrong.push(`${start}: got ${note.others} more ORCA_, ANTHROPIC_ or CLAUDE variables of the caller`);
  if (v.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC !== '1') wrong.push(`${start}: CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC is ${v.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC}, not 1`);
  if (v.CLAUDE_CONFIG_DIR === fake.callerConfig || path.basename(v.CLAUDE_CONFIG_DIR ?? '') !== 'claude-config') wrong.push(`${start}: CLAUDE_CONFIG_DIR is ${v.CLAUDE_CONFIG_DIR}, not a scratch claude-config folder`);
  if (v.HOME === fake.callerHome || path.basename(v.HOME ?? '') !== 'claude-home') wrong.push(`${start}: HOME is ${v.HOME}, not a scratch claude-home folder`);
  if (v.CLAUDE_CODE_ENTRYPOINT === CALLER_ENTRYPOINT) wrong.push(`${start}: got CLAUDE_CODE_ENTRYPOINT of the caller`);
  return wrong;
}

// Runs `file` (only the tests that match `pattern`) in a child `node --test`
// with the made-up caller's environment; its own pass or fail is not judged.
function runTestFile(fake, file, pattern) {
  const r = spawnSync(process.execPath, ['--test', `--test-name-pattern=${pattern}`, file], { cwd: repoRoot, env: fake.caller, encoding: 'utf8' });
  const ran = `exit ${r.status}, signal ${r.signal}\nstdout: ${(r.stdout || '').slice(0, 3000)}\nstderr: ${(r.stderr || '').slice(0, 2000)}`;
  assert.equal(r.error, undefined, `${path.relative(repoRoot, file)} could not be run: ${r.error}`);
  assert.equal(r.signal, null, `${path.relative(repoRoot, file)} did not finish: ${ran}`);
  return ran;
}

test('spawnClaude and spawnSyncClaude start claude with the clean environment plus the extra variables, which cannot change the clean part', FAKE, (t) => {
  const s = scratch(t, 'issue141-spawn-');
  const fake = fakeClaude(s);
  const dir = path.join(s.dir, 'child');
  const driver = path.join(s.dir, 'driver.mjs');
  fs.writeFileSync(
    driver,
    `import { spawnClaude, spawnSyncClaude } from ${JSON.stringify(pathToFileURL(HELPER).href)};
const dir = ${JSON.stringify(dir)};
const out = { throws: {} };
const tryIt = (name, fn) => { try { fn(); out.throws[name] = 'no error'; } catch (e) { out.throws[name] = e && e.constructor ? e.constructor.name : String(e); } };
tryIt('spawnSyncClaude with an empty dir', () => spawnSyncClaude('', ['--version', 'bad']));
tryIt('spawnSyncClaude with no dir', () => spawnSyncClaude(undefined, ['--version', 'bad']));
tryIt('spawnSyncClaude with an env option', () => spawnSyncClaude(dir, ['--version', 'bad'], { env: undefined }));
tryIt('spawnClaude with an empty dir', () => spawnClaude('', ['--version', 'bad']));
tryIt('spawnClaude with a dir that is no string', () => spawnClaude(42, ['--version', 'bad']));
tryIt('spawnClaude with an env option', () => spawnClaude(dir, ['--version', 'bad'], { env: {} }));
const extra = { CLAUDE_CODE_ENTRYPOINT: 'claude-desktop', HEYFLEET_GUARD_EXTRA: 'extra', CLAUDE_CONFIG_DIR: '/extra/config', HOME: '/extra/home', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '0' };
const plain = spawnSyncClaude(dir, ['--version', 'plain'], { encoding: 'utf8' });
const sync = spawnSyncClaude(dir, ['--version', 'sync'], { encoding: 'utf8' }, extra);
out.plain = { status: plain.status, stdout: plain.stdout };
out.sync = { status: sync.status, stdout: sync.stdout };
const child = spawnClaude(dir, ['--version', 'async'], { stdio: ['ignore', 'pipe', 'ignore'] }, extra);
out.asyncIsChild = typeof child.pid === 'number' && typeof child.on === 'function';
let text = '';
child.stdout.on('data', (d) => { text += d; });
child.on('close', (code) => { out.async = { code, stdout: text }; process.stdout.write(JSON.stringify(out)); });
`,
  );
  const r = spawnSync(process.execPath, [driver], { cwd: s.dir, env: fake.caller, encoding: 'utf8' });
  assert.equal(r.signal, null, `the driver did not finish: ${r.stderr}`);
  assert.equal(r.status, 0, `the driver of the helper failed: ${(r.stderr || '').slice(0, 2000)}`);
  const out = JSON.parse(r.stdout);
  const version = '0.0.0 (a fake claude of a test)\n';
  assert.deepEqual(out.throws, {
    'spawnSyncClaude with an empty dir': 'TypeError',
    'spawnSyncClaude with no dir': 'TypeError',
    'spawnSyncClaude with an env option': 'TypeError',
    'spawnClaude with an empty dir': 'TypeError',
    'spawnClaude with a dir that is no string': 'TypeError',
    'spawnClaude with an env option': 'TypeError',
  }, 'a dir that is not a non-empty string, or options with an env key, is a TypeError');
  assert.deepEqual(out.plain, { status: 0, stdout: version }, 'spawnSyncClaude returns what spawnSync returns');
  assert.deepEqual(out.sync, { status: 0, stdout: version }, 'spawnSyncClaude with extra variables returns what spawnSync returns');
  assert.equal(out.asyncIsChild, true, 'spawnClaude returns the child process of spawn');
  assert.deepEqual(out.async, { code: 0, stdout: version }, 'the child of spawnClaude runs claude with the options given');

  const notes = fake.notes();
  assert.deepEqual(notes.filter((n) => n.args[1] === 'bad'), [], 'claude is not started when the helper throws');
  const by = (tag) => notes.filter((n) => n.args[1] === tag);
  for (const tag of ['plain', 'sync', 'async']) assert.equal(by(tag).length, 1, `claude was started once for ${tag}`);
  const clean = { CLAUDE_CONFIG_DIR: path.join(dir, 'claude-config'), HOME: path.join(dir, 'claude-home'), CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', HEYFLEET_GUARD_KEPT: 'kept' };
  const want = {
    plain: { ...clean, CLAUDE_CODE_ENTRYPOINT: null, HEYFLEET_GUARD_EXTRA: null },
    sync: { ...clean, CLAUDE_CODE_ENTRYPOINT: 'claude-desktop', HEYFLEET_GUARD_EXTRA: 'extra' },
    async: { ...clean, CLAUDE_CODE_ENTRYPOINT: 'claude-desktop', HEYFLEET_GUARD_EXTRA: 'extra' },
  };
  for (const tag of ['plain', 'sync', 'async']) {
    const [note] = by(tag);
    assert.deepEqual({ markers: note.markers, others: note.others, values: note.values }, { markers: [], others: 0, values: want[tag] }, `the environment of claude started by the helper (${tag})`);
  }
  assert.ok(fs.statSync(path.join(dir, 'claude-config')).isDirectory() && fs.statSync(path.join(dir, 'claude-home')).isDirectory(), 'the helper creates the config folder and HOME');
});

test('the older test that runs claude plugin validate gives claude none of the caller\'s environment', FAKE, (t) => {
  const fake = fakeClaude(scratch(t, 'issue141-older-'));
  const ran = runTestFile(fake, OLDER_TEST, 'claude plugin validate');
  const notes = fake.notes();
  assert.ok(notes.some((n) => n.args[0] === '--version'), `the older test did not start the fake claude for --version; the check proves nothing:\n${ran}`);
  assert.ok(notes.some((n) => n.args[0] === 'plugin' && n.args[1] === 'validate'), `the older test did not start the fake claude for plugin validate; the check proves nothing:\n${ran}`);
  const wrong = notes.flatMap((n) => wrongEnv(n, fake));
  assert.deepEqual(wrong, [], `the older test starts claude with the caller's environment:\n- ${wrong.join('\n- ')}`);
});

test('the newer test of the real engine gives claude none of the caller\'s environment, for its version check and for the engine', FAKE, (t) => {
  const fake = fakeClaude(scratch(t, 'issue141-newer-'));
  const ran = runTestFile(fake, NEWER_TEST, '^the real engine: the mod draws the choice');
  const notes = fake.notes();
  const engine = (n) => n.args.some((a, i) => a === '--input-format' && n.args[i + 1] === 'stream-json');
  assert.ok(notes.some((n) => n.args[0] === '--version'), `the newer test did not start the fake claude for --version; the check proves nothing:\n${ran}`);
  assert.ok(notes.some(engine), `the newer test did not start the fake claude as the engine (--input-format stream-json); the check proves nothing:\n${ran}`);
  const wrong = notes.flatMap((n) => wrongEnv(n, fake));
  for (const n of notes) {
    if (n.values.CLAUDE_CODE_ENTRYPOINT !== 'claude-desktop') wrong.push(`${startName(n)}: CLAUDE_CODE_ENTRYPOINT is ${n.values.CLAUDE_CODE_ENTRYPOINT}, not claude-desktop as the desktop app starts it`);
  }
  assert.deepEqual(wrong, [], `the newer test starts claude with the caller's environment:\n- ${wrong.join('\n- ')}`);
});
