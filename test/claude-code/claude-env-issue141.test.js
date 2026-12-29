// A test that starts the `claude` program must give it a clean environment:
// no ORCA_, CLAUDE or ANTHROPIC_ variable of the caller, a scratch config
// folder and HOME, and no nonessential traffic (no usage data, no update
// check), so that the test's own run neither sends usage data nor uses the
// caller's settings. Every such test gets that environment from one shared
// helper, claudeEnv of test/claude-code/claude-env.js, so that the tests
// cannot drift apart (2026-12-29; on 2026-12-26 one test got a clean
// environment of its own and an older one still passed the caller's whole
// environment).
//
// Written from the requirement and the helper's public interface, not from
// its code. Nothing here starts the real `claude`: test 2 reads the test
// sources, test 3 calls the helper, and test 4 runs the older test that
// starts claude with a fake `claude` first on PATH, which notes the
// environment it was given.
//
// The scan (tests 1 and 2) counts as a start of claude a call whose first
// argument is the text 'claude' (or a path ending in /claude, or a const
// bound to one of those), made to spawn, spawnSync, execFile or
// execFileSync, to exec or execSync with a command line that begins with
// claude, or to a function of the test's own (defined in its file, or
// imported from a file under the repository, followed through re-exports)
// whose body calls one of those. Such a start is clean when its options name
// env with no process.env outside a call of claudeEnv, its file imports and
// calls claudeEnv, and the file keeps no filter of its own on those prefixes.
// The scan does not follow which value reaches env; test 4 checks that at
// run time, for the older test. It does not see a program name built at run
// time, a call through an object (`helpers.run('claude')`), a wrapper that
// calls another wrapper, or a shell that runs claude (`sh -c 'claude ...'`).
// An options object passed whole as a variable, without the word env, counts
// as a start with no env: it fails the scan, never passes it.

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

const importsClaudeEnv = (code) =>
  /\bimport\s*\{[^}]*\bclaudeEnv\b[^}]*\}\s*from\s*(['"])[^'"\n]*\bclaude-env\.js\1/.test(code) && /\bclaudeEnv\s*\(/.test(code);
// A copy of the clean environment of its own: a startsWith filter on ORCA_,
// CLAUDE or ANTHROPIC_ that keeps what does not match (`!k.startsWith(...)`)
// or skips or deletes what does (`if (k.startsWith(...)) continue`). A filter
// that collects the matching names, as an assertion does, is no copy.
const PREFIX = String.raw`\.startsWith\(\s*(['"\`])(?:ORCA_|CLAUDE|ANTHROPIC_)\1\s*\)`;
const KEEPS = new RegExp(String.raw`!\s*[\w$.]+` + PREFIX);
const SKIPS = new RegExp(PREFIX + String.raw`[^;{}\n]*\)\s*(?:continue\b|delete\b)`);
const ownFilter = (code) => KEEPS.test(code) || SKIPS.test(code);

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
// `read(file)` gives a file's text, or undefined when there is none.
function scanFile(file, read) {
  const src = read(file);
  // A start needs the text claude, ending a quoted program name or path or
  // opening a command line; a file without it is not read further.
  if (!/claude['"`]|['"`/]claude\s/.test(src)) return { starts: [], problems: [] };
  const { code, shape } = prepare(src);
  const names = claudeNames(code);
  const rel = (f) => path.relative(repoRoot, f) || f;
  const starts = [];
  const problems = [];
  let wrappersWithHelper = true;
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
      wrappersWithHelper = false;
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
    const siteArgs = call.ranges.slice(1).map((r) => code.slice(r[0], r[1])).join(',');
    const siteGivesEnv = /\benv\b|\bclaudeEnv\s*\(/.test(siteArgs) && !/\bprocess\.env\b/.test(siteArgs);
    for (const c of inner) {
      const why = envProblem(optionsOf(def.code, def.shape, c));
      if (why && !siteGivesEnv) problems.push(`${where}: ${call.name}('claude', ...) starts claude with ${c.name} at ${rel(def.file)}:${lineOf(def.code, c.index)}, which ${why}`);
    }
    if (def.file !== file) {
      if (path.resolve(def.file) !== HELPER && !importsClaudeEnv(def.code)) wrappersWithHelper = false;
      if (path.resolve(def.file) !== HELPER && ownFilter(def.code)) problems.push(`${rel(def.file)}: keeps its own copy of the clean environment (a startsWith filter on ORCA_, CLAUDE or ANTHROPIC_) instead of using claudeEnv`);
    } else wrappersWithHelper = false;
  }
  if (starts.length && path.resolve(file) !== HELPER) {
    if (!importsClaudeEnv(code) && !wrappersWithHelper) problems.push(`${rel(file)}: starts claude (${starts.join(', ')}) but does not import and call claudeEnv from claude-env.js`);
    if (ownFilter(code)) problems.push(`${rel(file)}: keeps its own copy of the clean environment (a startsWith filter on ORCA_, CLAUDE or ANTHROPIC_) instead of using claudeEnv`);
  }
  return { starts, problems: [...new Set(problems)] };
}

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
  const D = '/repo/test/x';
  const files = {
    [`${D}/bad.test.js`]: [
      "import { spawn, spawnSync, execFile, exec, execSync } from 'node:child_process';",
      "spawn('claude', ['-p'], { stdio: 'ignore' });",
      "spawnSync(\"claude\", ['--version'], { encoding: 'utf8', timeout: 20_000 });",
      "execFile('claude', ['plugin', 'validate', dir], () => {});",
      "exec('claude plugin validate .');",
      "execSync(`/usr/local/bin/claude --version`, { encoding: 'utf8' });",
      "spawnSync('claude', ['--version']);",
      'function run(cmd, args, ms) {',
      "  return new Promise((resolve) => { const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] }); child.on('close', resolve); });",
      '}',
      "run('claude', ['plugin', 'validate', '--json', dir], 60_000);",
      "const BIN = 'claude';",
      'spawn(BIN, []);',
      "spawn('claude', [], { env: process.env });",
      "spawn('claude', [], { env: { ...process.env, ...claudeEnv(dir) } });",
      "import { runIt } from './procs.js';",
      "runIt('claude', ['x']);",
    ].join('\n'),
    [`${D}/procs.js`]: "import { spawn } from 'node:child_process';\nexport function runIt(cmd, args) {\n  return spawn(cmd, args, {});\n}\n",
    [`${D}/text.test.js`]: [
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
    [`${D}/good.test.js`]: [
      "import { spawn, spawnSync } from 'node:child_process';",
      "import { claudeEnv } from './claude-env.js';",
      "const env = { ...claudeEnv(dir), CLAUDE_CODE_ENTRYPOINT: 'claude-desktop' };",
      "spawnSync('claude', ['--version'], { encoding: 'utf8', env });",
      "spawn('claude', args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], detached: true });",
      "spawnSync('claude', ['--version'], { env: claudeEnv(dir, process.env) });",
      'function run(cmd, args, env) {',
      "  return spawn(cmd, args, { stdio: 'pipe', env });",
      '}',
      "run('claude', ['plugin', 'validate'], env);",
      "assert.deepEqual(Object.keys(env).filter((k) => k.startsWith('ORCA_') || k.startsWith('ANTHROPIC_')), []);",
    ].join('\n'),
    [`${D}/own-copy.test.js`]: [
      "import { spawn } from 'node:child_process';",
      "import { claudeEnv } from './claude-env.js';",
      'const env = {};',
      "for (const [k, v] of Object.entries(process.env)) if (!k.startsWith('ORCA_')) env[k] = v;",
      "spawn('claude', [], { env });",
      'claudeEnv(dir);',
    ].join('\n'),
    [`${D}/skip-copy.test.js`]: [
      "import { spawn } from 'node:child_process';",
      "import { claudeEnv } from './claude-env.js';",
      'const env = {};',
      "for (const [k, v] of Object.entries(process.env)) {",
      "  if (k.startsWith('ORCA_') || k.startsWith('CLAUDE') || k.startsWith('ANTHROPIC_')) continue;",
      '  env[k] = v;',
      '}',
      "spawn('claude', [], { env });",
      'claudeEnv(dir);',
    ].join('\n'),
    [`${D}/no-helper.test.js`]: "import { spawn } from 'node:child_process';\nspawn('claude', [], { env: { PATH: '/bin' } });\n",
  };
  const read = (f) => files[f] ?? files[`${f}.js`];

  const bad = scanFile(`${D}/bad.test.js`, read);
  assert.deepEqual(bad.starts.map((s) => Number(s.split(':').pop())), [2, 3, 4, 5, 6, 7, 11, 13, 14, 15, 17], `starts found in the bad source: ${bad.starts.join(', ')}`);
  assert.equal(bad.problems.filter((p) => /:\d+: /.test(p)).length, 11, `each bad start is a problem:\n${bad.problems.join('\n')}`);
  assert.ok(bad.problems.some((p) => /does not import and call claudeEnv/.test(p)), 'a file that starts claude without claudeEnv is a problem');
  assert.ok(bad.problems.some((p) => /bad\.test\.js:17: runIt.*procs\.js:3/.test(p)), `a start through a wrapper of another file is followed there:\n${bad.problems.join('\n')}`);

  const text = scanFile(`${D}/text.test.js`, read);
  assert.deepEqual(text, { starts: [], problems: [] }, 'text, comments, other programs and functions that start nothing are no start of claude');

  const good = scanFile(`${D}/good.test.js`, read);
  assert.equal(good.starts.length, 4, `starts found in the good source: ${good.starts.join(', ')}`);
  assert.deepEqual(good.problems, [], 'starts with an env from claudeEnv are clean');

  assert.ok(scanFile(`${D}/own-copy.test.js`, read).problems.some((p) => /own copy/.test(p)), 'a test that keeps what a filter of its own does not match is a problem');
  assert.ok(scanFile(`${D}/skip-copy.test.js`, read).problems.some((p) => /own copy/.test(p)), 'a test that skips what a filter of its own matches is a problem');
  assert.ok(scanFile(`${D}/no-helper.test.js`, read).problems.some((p) => /does not import and call claudeEnv/.test(p)), 'an env not from claudeEnv is a problem');
});

test('every test under test/ that starts claude gives it an environment from claudeEnv of claude-env.js', () => {
  const all = testFiles(TEST_DIR).filter((f) => f !== SELF);
  const starts = [];
  const problems = [];
  const startFiles = new Set();
  for (const file of all) {
    const r = scanFile(file, readDisk);
    if (r.starts.length) startFiles.add(file);
    starts.push(...r.starts);
    problems.push(...r.problems);
  }
  for (const known of [OLDER_TEST, NEWER_TEST]) {
    assert.ok(startFiles.has(known), `the scan found no start of claude in ${path.relative(repoRoot, known)}, which starts it; the scan is broken`);
  }
  assert.deepEqual(problems, [], `starts of claude under test/ that do not get the clean environment of claudeEnv:\n- ${problems.join('\n- ')}`);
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

// The fake `claude`: notes its arguments and environment in `record`, then
// answers --version and `plugin validate --json` at once. It answers validate
// with a report that names no hooks, so the older test fails there; only the
// notes are judged here.
function fakeClaude(dir, record) {
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(record, { recursive: true });
  const script = path.join(dir, 'fake-claude.mjs');
  fs.writeFileSync(
    script,
    `import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
const args = process.argv.slice(2);
fs.writeFileSync(path.join(${JSON.stringify(record)}, randomUUID() + '.json'), JSON.stringify({ args, env: process.env }));
if (args[0] === '--version') { process.stdout.write('0.0.0 (a fake claude of a test)\\n'); process.exit(0); }
if (args[0] === 'plugin') { process.stdout.write(JSON.stringify({ success: false, contents: [] }) + '\\n'); process.exit(1); }
process.exit(2);
`,
  );
  const shim = path.join(bin, 'claude');
  fs.writeFileSync(shim, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} "$@"\n`);
  fs.chmodSync(shim, 0o755);
  return bin;
}

test('the older test that runs claude plugin validate gives claude none of the caller\'s environment', (t) => {
  const s = scratch(t, 'issue141-fake-');
  const record = path.join(s.dir, 'record');
  const bin = fakeClaude(s.dir, record);
  const callerConfig = path.join(s.dir, 'caller-config');
  const callerHome = path.join(s.dir, 'caller-home');
  const caller = { ...process.env };
  delete caller.NODE_TEST_CONTEXT;
  Object.assign(caller, {
    PATH: `${bin}${path.delimiter}${process.env.PATH ?? ''}`,
    ORCA_GUARD_MARKER: 'from-the-caller',
    CLAUDE_GUARD_MARKER: 'from-the-caller',
    CLAUDECODE: '1',
    ANTHROPIC_API_KEY: 'from-the-caller-not-a-key',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '0',
    CLAUDE_CONFIG_DIR: callerConfig,
    HOME: callerHome,
  });
  const r = spawnSync(process.execPath, ['--test', '--test-name-pattern=claude plugin validate', OLDER_TEST], { cwd: repoRoot, env: caller, encoding: 'utf8' });
  const ran = `exit ${r.status}, signal ${r.signal}\nstdout: ${(r.stdout || '').slice(0, 3000)}\nstderr: ${(r.stderr || '').slice(0, 2000)}`;
  assert.equal(r.error, undefined, `the older test could not be run: ${r.error}`);
  assert.equal(r.signal, null, `the older test did not finish: ${ran}`);

  const notes = fs.existsSync(record) ? fs.readdirSync(record).map((f) => JSON.parse(fs.readFileSync(path.join(record, f), 'utf8'))) : [];
  assert.ok(notes.some((n) => n.args[0] === '--version'), `the older test did not start the fake claude for --version; the check proves nothing:\n${ran}`);
  assert.ok(notes.some((n) => n.args[0] === 'plugin' && n.args[1] === 'validate'), `the older test did not start the fake claude for plugin validate; the check proves nothing:\n${ran}`);

  const wrong = [];
  for (const { args, env } of notes) {
    const start = `claude ${args.join(' ')}`;
    for (const k of ['ORCA_GUARD_MARKER', 'CLAUDE_GUARD_MARKER', 'CLAUDECODE', 'ANTHROPIC_API_KEY']) if (k in env) wrong.push(`${start}: got ${k} of the caller`);
    const others = Object.keys(env).filter((k) => /^(ORCA_|ANTHROPIC_)/.test(k) && k !== 'ORCA_GUARD_MARKER' && k !== 'ANTHROPIC_API_KEY');
    if (others.length) wrong.push(`${start}: got ${others.length} more ORCA_ or ANTHROPIC_ variables of the caller`);
    if (env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC !== '1') wrong.push(`${start}: CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC is ${env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC}, not 1`);
    if (env.CLAUDE_CONFIG_DIR === callerConfig || path.basename(env.CLAUDE_CONFIG_DIR ?? '') !== 'claude-config') wrong.push(`${start}: CLAUDE_CONFIG_DIR is ${env.CLAUDE_CONFIG_DIR}, not a scratch claude-config folder`);
    if (env.HOME === callerHome || path.basename(env.HOME ?? '') !== 'claude-home') wrong.push(`${start}: HOME is ${env.HOME}, not a scratch claude-home folder`);
  }
  assert.deepEqual(wrong, [], `the older test starts claude with the caller's environment:\n- ${wrong.join('\n- ')}`);
});
