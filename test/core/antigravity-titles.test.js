// Tests of core/antigravity-titles.js: TITLE_MAX, antigravityTitlesFile(home),
// readAntigravityTitles(file, chatIds) and antigravityChatTitles({ home }).
// Written from the requirement and the public interface, not from the code
// (2026-12-28): spec chat-views "The panel of an app" (Antigravity's panel
// shows the title under which the app lists a held chat, read from the app's
// own file each time the panel is drawn; only the titles of the chats that
// hold a name and nothing else of that file; opened so that it cannot change
// it; nothing of it kept, logged or sent; where the title cannot be found the
// row says so) and its scenarios "Antigravity shows the title" and
// "Antigravity has no title for the chat"; design.md of the change
// antigravity-rows-show-the-chat-title, "How it works" (the file, the read,
// a title that cannot be found, a title as shown) and decision 3 (read-only,
// no wait for a lock, once per read).
//
// The fixtures are real SQLite files made with node:sqlite under <repo>/.tmp
// (test/core/helpers/procs.js scratch). The other columns of the fixture hold
// a marker, so that a read of anything but the title shows in the result.
// No test here waits on a timer (owner's rule of 2026-12-28): the lock case
// holds the lock in this same thread, so a reader that waited could never get
// it, and the result is read when the call returns.
// core/antigravity-titles.js is loaded in each test, so that a missing module
// fails each test by name.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync, constants } from 'node:sqlite';
import { scratch } from './helpers/procs.js';

const load = () => import('../../core/antigravity-titles.js');

// Made-up chat ids, as Antigravity gives them (UUIDs).
const C1 = '5b1e0c2a-1111-4a2b-9c3d-00000000a001';
const C2 = '5b1e0c2a-1111-4a2b-9c3d-00000000a002';
const C3 = '5b1e0c2a-1111-4a2b-9c3d-00000000a003';
const MARKER = 'MARKER-not-a-title-7f3a';
const ELLIPSIS = '\u2026';
const cps = (s) => [...s].length;

// The table as design.md "How it works" describes it: conversation_id and
// title among other columns. title has no declared type, so that a fixture
// can hold NULL, a number or a blob in it, as SQLite allows.
const SCHEMA = `CREATE TABLE conversation_summaries (
  conversation_id TEXT PRIMARY KEY,
  title,
  summary TEXT,
  workspace TEXT,
  updated INTEGER
)`;

// A titles file at `file` in rollback-journal mode (DELETE), so that a reader
// leaves no -wal or -shm beside it. rows: [id, title] pairs; the other columns
// hold MARKER.
function makeDb(file, rows = [], { schema = SCHEMA, journal = 'DELETE', insert } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  try {
    db.exec(`PRAGMA journal_mode = ${journal}`);
    db.exec(schema);
    const put = db.prepare(
      insert ?? 'INSERT INTO conversation_summaries (conversation_id, title, summary, workspace, updated) VALUES (?, ?, ?, ?, 7)',
    );
    for (const [id, title] of rows) {
      if (insert) put.run(id, title);
      else put.run(id, title, `${MARKER} summary`, `${MARKER} workspace`);
    }
  } finally {
    db.close();
  }
  return file;
}

function fixture(t, prefix, rows, options) {
  const s = scratch(t, prefix);
  const file = path.join(s.dir, 'conversation_summaries.db');
  makeDb(file, rows, options);
  return { s, file };
}

// The bytes, the time of the last change and the files beside it.
function snapshot(file) {
  const st = fs.statSync(file);
  return {
    bytes: fs.readFileSync(file).toString('base64'),
    mtimeMs: st.mtimeMs,
    size: st.size,
    folder: fs.readdirSync(path.dirname(file)).sort(),
  };
}

const entries = (map) => [...map.entries()];

function assertMap(map, expected, what = '') {
  assert.ok(map instanceof Map, `a Map is returned${what ? ` (${what})` : ''}: ${map}`);
  assert.deepEqual(entries(map), expected, what);
}

// ============================================================ the constants

test('TITLE_MAX is 200', async () => {
  const { TITLE_MAX } = await load();
  assert.equal(TITLE_MAX, 200);
});

test('antigravityTitlesFile(home) is <home>/.gemini/antigravity/conversation_summaries.db', async () => {
  const { antigravityTitlesFile } = await load();
  const home = path.join(path.sep, 'Users', 'someone');
  assert.equal(antigravityTitlesFile(home), path.join(home, '.gemini', 'antigravity', 'conversation_summaries.db'));
});

// ============================================================ titles found

test('readAntigravityTitles: the title of a chat', async (t) => {
  const { readAntigravityTitles } = await load();
  const { file } = fixture(t, 'agy-titles-one-', [[C1, 'Release notes']]);
  assertMap(readAntigravityTitles(file, [C1]), [[C1, 'Release notes']]);
});

test('readAntigravityTitles: several ids, one without a row, gives null for that one', async (t) => {
  const { readAntigravityTitles } = await load();
  const { file } = fixture(t, 'agy-titles-several-', [[C1, 'Release notes'], [C3, 'Plan the trip']]);
  const map = readAntigravityTitles(file, [C1, C2, C3]);
  assert.ok(map instanceof Map);
  assert.equal(map.size, 3);
  assert.equal(map.get(C1), 'Release notes');
  assert.equal(map.get(C2), null);
  assert.equal(map.get(C3), 'Plan the trip');
});

test('readAntigravityTitles: one entry for each distinct string id; duplicates once; ids that are not strings are skipped', async (t) => {
  const { readAntigravityTitles } = await load();
  const { file } = fixture(t, 'agy-titles-ids-', [[C1, 'Release notes']]);
  const map = readAntigravityTitles(file, [C1, C1, 42, null, undefined, { id: C1 }, [C1], C2, C2]);
  assert.ok(map instanceof Map);
  assert.deepEqual([...map.keys()].sort(), [C1, C2].sort(), 'only the distinct strings are keys');
  assert.equal(map.get(C1), 'Release notes');
  assert.equal(map.get(C2), null);
});

test('readAntigravityTitles: only the title is read; the marker of the other columns is nowhere in the result', async (t) => {
  const { readAntigravityTitles } = await load();
  const { file } = fixture(t, 'agy-titles-only-title-', [[C1, 'Release notes'], [C2, 'Plan the trip']]);
  const map = readAntigravityTitles(file, [C1, C2, C3]);
  const all = JSON.stringify(entries(map));
  assert.ok(!all.includes(MARKER), `no other column in the result: ${all}`);
  assert.deepEqual(entries(map).map(([, v]) => v), ['Release notes', 'Plan the trip', null]);
});

test('antigravityChatTitles({ home }) is a function that reads <home>/.gemini/antigravity/conversation_summaries.db', async (t) => {
  const { antigravityChatTitles, antigravityTitlesFile, readAntigravityTitles } = await load();
  const s = scratch(t, 'agy-titles-home-');
  const home = path.join(s.dir, 'home');
  makeDb(antigravityTitlesFile(home), [[C1, 'Release notes']]);
  const titles = antigravityChatTitles({ home });
  assert.equal(typeof titles, 'function');
  const map = titles([C1, C2]);
  assertMap(map, entries(readAntigravityTitles(antigravityTitlesFile(home), [C1, C2])), 'the same as readAntigravityTitles on that file');
  assert.equal(map.get(C1), 'Release notes');
  assert.equal(map.get(C2), null);
});

test('antigravityChatTitles({ home }) with no file in that home gives null for each id', async (t) => {
  const { antigravityChatTitles } = await load();
  const s = scratch(t, 'agy-titles-home-none-');
  assertMap(antigravityChatTitles({ home: path.join(s.dir, 'home') })([C1, C2]), [[C1, null], [C2, null]]);
});

// ============================================================ the file is not changed

test('readAntigravityTitles leaves the file as it was: the same bytes, the same time of change, no file beside it (rollback-journal mode)', async (t) => {
  const { readAntigravityTitles } = await load();
  const { file } = fixture(t, 'agy-titles-unchanged-', [[C1, 'Release notes'], [C2, 'Plan the trip']]);
  const before = snapshot(file);
  assert.deepEqual(before.folder, ['conversation_summaries.db'], 'set-up: a file in rollback-journal mode, alone in its folder');
  for (let i = 0; i < 3; i += 1) readAntigravityTitles(file, [C1, C2, C3]);
  assert.deepEqual(snapshot(file), before);
});

test('readAntigravityTitles on a file that is not SQLite: null for each id, and the file stays the same', async (t) => {
  const { readAntigravityTitles } = await load();
  const s = scratch(t, 'agy-titles-not-sqlite-');
  const file = path.join(s.dir, 'conversation_summaries.db');
  fs.writeFileSync(file, 'this is no database, only some text\n'.repeat(40));
  const before = snapshot(file);
  assertMap(readAntigravityTitles(file, [C1, C2]), [[C1, null], [C2, null]]);
  assert.deepEqual(snapshot(file), before);
});

// ============================================================ a file that cannot be read

test('readAntigravityTitles on a missing file: null for each id, it does not throw, and it makes no file', async (t) => {
  const { readAntigravityTitles } = await load();
  const s = scratch(t, 'agy-titles-missing-');
  const file = path.join(s.dir, 'conversation_summaries.db');
  assertMap(readAntigravityTitles(file, [C1, C2]), [[C1, null], [C2, null]]);
  assert.deepEqual(fs.readdirSync(s.dir), [], 'no file was made');
});

test('readAntigravityTitles on a missing folder: null for each id, it does not throw, and it makes no folder', async (t) => {
  const { readAntigravityTitles } = await load();
  const s = scratch(t, 'agy-titles-missing-folder-');
  const file = path.join(s.dir, 'no-such', 'folder', 'conversation_summaries.db');
  assertMap(readAntigravityTitles(file, [C1]), [[C1, null]]);
  assert.deepEqual(fs.readdirSync(s.dir), [], 'no folder was made');
});

const OTHER_SHAPES = [
  ['no table conversation_summaries', 'CREATE TABLE conversations (conversation_id TEXT PRIMARY KEY, title)', 'INSERT INTO conversations (conversation_id, title) VALUES (?, ?)'],
  ['no column title', 'CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, name)', 'INSERT INTO conversation_summaries (conversation_id, name) VALUES (?, ?)'],
  ['no column conversation_id', 'CREATE TABLE conversation_summaries (id TEXT PRIMARY KEY, title)', 'INSERT INTO conversation_summaries (id, title) VALUES (?, ?)'],
];
for (const [what, schema, insert] of OTHER_SHAPES) {
  test(`readAntigravityTitles on a file of another shape (${what}): null for each id, and the file stays the same`, async (t) => {
    const { readAntigravityTitles } = await load();
    const { file } = fixture(t, 'agy-titles-shape-', [[C1, 'Release notes']], { schema, insert });
    const before = snapshot(file);
    assertMap(readAntigravityTitles(file, [C1, C2]), [[C1, null], [C2, null]]);
    assert.deepEqual(snapshot(file), before);
  });
}

test('readAntigravityTitles on a file that another connection holds locked against readers: null for each id when the call returns, and the data stays the same', async (t) => {
  const { readAntigravityTitles } = await load();
  const { s, file } = fixture(t, 'agy-titles-locked-', [[C1, 'Release notes']]);
  // Another connection of this thread holds an exclusive lock in
  // rollback-journal mode, with a write that is not committed: no reader gets
  // in until it ends. Since it is this thread, a reader that waited for the
  // lock could never get it.
  const holder = new DatabaseSync(file);
  s.onCleanup(() => holder.close());
  holder.exec('BEGIN EXCLUSIVE');
  holder.prepare("UPDATE conversation_summaries SET title = 'Changed by the app' WHERE conversation_id = ?").run(C1);
  // set-up: a plain reader is refused at once.
  const probe = new DatabaseSync(file, { readOnly: true });
  assert.throws(() => probe.prepare('SELECT 1 FROM conversation_summaries').get(), /locked|busy/i, 'set-up: the file is locked against readers');
  probe.close();

  assertMap(readAntigravityTitles(file, [C1, C2]), [[C1, null], [C2, null]]);

  holder.exec('ROLLBACK');
  // Once the lock is gone, the title is read again, as it was.
  assertMap(readAntigravityTitles(file, [C1]), [[C1, 'Release notes']]);
});

// ============================================================ the file is closed again

// The open file handles of this process, as /dev/fd lists them (macOS and
// Linux). A reader that does not close the file leaves one handle more after
// each read; node:sqlite closes it only at close() or, some time later, at
// garbage collection. Probed 2026-12-28 with Node 26: 50 reads that do not
// close leave 50 handles more, also when the open succeeds and the read then
// fails (not SQLite, no table); 50 that close leave none.
const openHandles = () => fs.readdirSync('/dev/fd').length;
const HANDLES = { skip: fs.existsSync('/dev/fd') ? false : 'no /dev/fd on this system' };

const CLOSED_AFTER = [
  ['a titles file', (file) => makeDb(file, [[C1, 'Release notes']]), 'Release notes'],
  ['a file that is not SQLite', (file) => fs.writeFileSync(file, 'this is no database, only some text\n'.repeat(40)), null],
  [
    'a file with no table conversation_summaries',
    (file) => makeDb(file, [[C1, 'Release notes']], {
      schema: 'CREATE TABLE conversations (conversation_id TEXT PRIMARY KEY, title)',
      insert: 'INSERT INTO conversations (conversation_id, title) VALUES (?, ?)',
    }),
    null,
  ],
];
for (const [what, make, expected] of CLOSED_AFTER) {
  test(`readAntigravityTitles closes the file after each read (${what}): 50 reads leave no open handle more`, HANDLES, async (t) => {
    const { readAntigravityTitles } = await load();
    const s = scratch(t, 'agy-titles-closed-');
    const file = path.join(s.dir, 'conversation_summaries.db');
    make(file);
    // One read first, so that whatever the module opens once for good is open
    // before the count.
    assert.equal(readAntigravityTitles(file, [C1]).get(C1), expected);
    const before = openHandles();
    for (let i = 0; i < 50; i += 1) assert.equal(readAntigravityTitles(file, [C1]).get(C1), expected);
    assert.equal(openHandles(), before, 'as many open handles as before the 50 reads');
  });
}

// ============================================================ the title as found

const NOT_STRINGS = [
  ['NULL', null],
  ['an integer', 42],
  ['a real number', 4.5],
  ['a blob', new Uint8Array([0x68, 0x69])],
];
for (const [what, value] of NOT_STRINGS) {
  test(`readAntigravityTitles: a title that is not text (${what}) gives null`, async (t) => {
    const { readAntigravityTitles } = await load();
    const { file } = fixture(t, 'agy-titles-not-text-', [[C1, value], [C2, 'Plan the trip']]);
    assertMap(readAntigravityTitles(file, [C1, C2]), [[C1, null], [C2, 'Plan the trip']]);
  });
}

const EMPTY_AFTER_SHAPING = [
  ['an empty text', ''],
  ['only spaces', '    '],
  ['only line breaks', '\n\r\n\r'],
  ['only hidden characters', '\u200b\u2060\ufeff\u202e'],
  ['hidden characters, spaces and a line break', ' \u200b \n \u2066 '],
];
for (const [what, title] of EMPTY_AFTER_SHAPING) {
  test(`readAntigravityTitles: a title that is empty after shaping (${what}) gives null`, async (t) => {
    const { readAntigravityTitles } = await load();
    const { file } = fixture(t, 'agy-titles-empty-', [[C1, title]]);
    assertMap(readAntigravityTitles(file, [C1]), [[C1, null]]);
  });
}

// ============================================================ shaping a title

const SHAPED = [
  ['the ends are trimmed', '   Release notes  ', 'Release notes'],
  ['a zero-width space is removed', 'Release\u200b notes', 'Release notes'],
  ['a direction override is removed', '\u202eRelease notes', 'Release notes'],
  ['a byte-order mark and a word joiner are removed', '\ufeffRelease\u2060 notes', 'Release notes'],
  ['a control character is removed', 'Release\u0007 notes\u001b', 'Release notes'],
  ['a tag character is removed', 'Release notes\u{e0041}', 'Release notes'],
  ['\\n becomes one space', 'Release\nnotes', 'Release notes'],
  ['\\r\\n becomes one space', 'Release\r\nnotes', 'Release notes'],
  ['\\r becomes one space', 'Release\rnotes', 'Release notes'],
  ['each line break becomes one space', 'one\n\ntwo\r\n\r\nthree', 'one  two  three'],
  ['a line break at the ends is trimmed away', '\nRelease notes\r\n', 'Release notes'],
  ['other text stays as it is', '发布说明 — v2 «draft» <b>x</b> & 😀', '发布说明 — v2 «draft» <b>x</b> & 😀'],
];
for (const [what, stored, shown] of SHAPED) {
  test(`readAntigravityTitles shapes a title: ${what}`, async (t) => {
    const { readAntigravityTitles } = await load();
    const { file } = fixture(t, 'agy-titles-shape-text-', [[C1, stored]]);
    assertMap(readAntigravityTitles(file, [C1]), [[C1, shown]]);
  });
}

test('readAntigravityTitles: a title of exactly TITLE_MAX code points stays whole', async (t) => {
  const { readAntigravityTitles, TITLE_MAX } = await load();
  const title = 'a😀'.repeat(TITLE_MAX / 2); // 200 code points, 300 UTF-16 units
  assert.equal(cps(title), TITLE_MAX);
  const { file } = fixture(t, 'agy-titles-max-', [[C1, title]]);
  assert.equal(readAntigravityTitles(file, [C1]).get(C1), title);
});

test('readAntigravityTitles: a title longer than TITLE_MAX code points is cut to its first TITLE_MAX - 1 code points and "…", counted in code points', async (t) => {
  const { readAntigravityTitles, TITLE_MAX } = await load();
  const long = '😀b'.repeat(TITLE_MAX); // 400 code points, characters outside the BMP among them
  const ascii = 'x'.repeat(TITLE_MAX + 1); // one over
  const { file } = fixture(t, 'agy-titles-cut-', [[C1, long], [C2, ascii]]);
  const map = readAntigravityTitles(file, [C1, C2]);
  const cut = map.get(C1);
  assert.equal(typeof cut, 'string');
  assert.equal(cps(cut), TITLE_MAX, `TITLE_MAX code points in all: ${cps(cut)}`);
  assert.equal(cut, [...long].slice(0, TITLE_MAX - 1).join('') + ELLIPSIS);
  assert.ok(cut.isWellFormed(), 'no pair of a character outside the BMP is split');
  assert.equal(map.get(C2), 'x'.repeat(TITLE_MAX - 1) + ELLIPSIS);
});

test('readAntigravityTitles: the length is counted after the hidden characters are removed and the line breaks are spaces', async (t) => {
  const { readAntigravityTitles, TITLE_MAX } = await load();
  // TITLE_MAX visible code points, with hidden characters between them and
  // trimmed spaces around them: whole once they are gone.
  const visible = 'y'.repeat(TITLE_MAX);
  const stored = `  ${'\u200b'.repeat(20)}${visible.slice(0, 100)}${'\u2060'.repeat(20)}${visible.slice(100)}\n`;
  const { file } = fixture(t, 'agy-titles-cut-after-', [[C1, stored]]);
  assert.equal(readAntigravityTitles(file, [C1]).get(C1), visible);
});

// Not well-formed UTF-16 (a lone surrogate) gives null by the interface. It is
// not tested here: node:sqlite cannot store such a string or read one back
// (probed 2026-12-28 with Node 26: a lone surrogate bound as a parameter, or
// cast from bytes in a UTF-8 or a UTF-16 file, comes back well formed, as
// U+FFFD or paired), so no fixture can give the reader one.

// ============================================================ an empty list

test('readAntigravityTitles with an empty list: an empty Map, and it does not throw, also for a path in a folder that does not exist', async (t) => {
  const { readAntigravityTitles } = await load();
  const s = scratch(t, 'agy-titles-empty-list-');
  const map = readAntigravityTitles(path.join(s.dir, 'no-such', 'conversation_summaries.db'), []);
  assertMap(map, []);
  assert.deepEqual(fs.readdirSync(s.dir), []);
});

test('readAntigravityTitles with an empty list does not open the file: a file in WAL mode gets no -wal or -shm beside it, which a read with an id does make', async (t) => {
  const { readAntigravityTitles } = await load();
  // A file in WAL mode, closed, alone in its folder. node:sqlite makes the
  // -wal and -shm beside such a file at the first read of a connection, also of
  // a read-only one (probed 2026-12-28 with Node 26); so a folder that stays
  // as it was shows that nothing read it.
  const { file } = fixture(t, 'agy-titles-not-opened-', [[C1, 'Release notes']], { journal: 'WAL' });
  const folder = () => fs.readdirSync(path.dirname(file)).sort();
  assert.deepEqual(folder(), ['conversation_summaries.db'], 'set-up: the file alone');
  const before = snapshot(file);

  assertMap(readAntigravityTitles(file, []), []);
  assert.deepEqual(folder(), ['conversation_summaries.db'], 'nothing read the file');
  assert.deepEqual(snapshot(file), before);

  // The check can see a read: with an id, the title is read, and SQLite's
  // own -wal and -shm appear (design.md decision 3: a reader may update the
  // shared-memory index; the data is not touched).
  assertMap(readAntigravityTitles(file, [C1]), [[C1, 'Release notes']]);
  assert.ok(folder().length > 1, `set-up check: a read leaves the -wal and -shm: ${folder()}`);
});

// ============================================================ after the review of 2026-12-28

// Written from the review of 2026-12-28 (findings 1 and 2, and the wait that
// survived the mutation check) and the part "Additions after the review of
// 2026-12-28" of the public interface: only an ordinary table with ordinary
// stored columns conversation_id and title is read; only those two columns
// and SQLite's own schema data are read; one row's value affects only that
// row; the connection that reads has busy_timeout 0.

const SUMMARY_MARKER = 'SUMMARY-MARKER of the chat text';
const idOf = (n) => `5b1e0c2a-3333-4a2b-9c3d-${String(n).padStart(12, '0')}`;

// A file made by the SQL `sql`, in rollback-journal mode.
function sqlFixture(t, prefix, sql) {
  const s = scratch(t, prefix);
  const file = path.join(s.dir, 'conversation_summaries.db');
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA journal_mode = DELETE');
    db.exec(sql);
  } finally {
    db.close();
  }
  return { s, file };
}

// What the reader reads, seen through SQLite's authorizer, and every SQL text
// it prepares or runs. DatabaseSync.prototype.prepare, exec and setAuthorizer
// are wrapped until the test ends: each connection gets an authorizer that
// records each read of a column (SQLITE_READ: table, column) and then answers
// as the reader's own authorizer does, or SQLITE_OK when the reader set none;
// so the answers stay the same. Install it after the fixture is made, so that
// only the reader's connections are seen.
function watchReads(t) {
  const proto = DatabaseSync.prototype;
  const original = { prepare: proto.prepare, exec: proto.exec, setAuthorizer: proto.setAuthorizer };
  const theirs = new WeakMap();
  const watched = new WeakSet();
  const reads = [];
  const sqls = [];
  const recorder = (db) => (...args) => {
    const [action, table, column] = args;
    if (action === constants.SQLITE_READ) reads.push([table, column]);
    const cb = theirs.get(db);
    return typeof cb === 'function' ? cb(...args) : constants.SQLITE_OK;
  };
  const watch = (db) => {
    if (watched.has(db)) return;
    watched.add(db);
    original.setAuthorizer.call(db, recorder(db));
  };
  proto.setAuthorizer = function setAuthorizer(cb) {
    theirs.set(this, typeof cb === 'function' ? cb : null);
    watched.add(this);
    return original.setAuthorizer.call(this, recorder(this));
  };
  proto.prepare = function prepare(sql, ...rest) {
    sqls.push(String(sql));
    watch(this);
    return original.prepare.call(this, sql, ...rest);
  };
  proto.exec = function exec(sql, ...rest) {
    sqls.push(String(sql));
    watch(this);
    return original.exec.call(this, sql, ...rest);
  };
  const restore = () => Object.assign(proto, original);
  t.after(restore);
  return { reads, sqls, restore };
}

// SQLite's own schema data: the schema table, and the pragmas as table-valued
// functions.
const SCHEMA_TABLE = /^(sqlite_master|sqlite_schema|sqlite_temp_master|sqlite_temp_schema|pragma_\w+)$/;
// SQLite names a column as it was declared; names match without regard to
// case, as in SQLite itself (2026-12-28).
const ALLOWED_COLUMNS = new Set(['conversation_id', 'title']);
function assertOnlyAllowedReads(reads, what) {
  const other = reads.filter(([table, column]) => !(SCHEMA_TABLE.test(table ?? '') || (String(table).toLowerCase() === 'conversation_summaries' && ALLOWED_COLUMNS.has(String(column).toLowerCase()))));
  assert.deepEqual(other, [], `${what}: only conversation_id and title of conversation_summaries, and schema data, are read: ${JSON.stringify(reads)}`);
}

// ------------------------------------------------------------ finding 1: only an ordinary table

const NOT_ORDINARY = [
  [
    'a view of that name that gives summary AS title',
    `CREATE TABLE chats_raw (conversation_id TEXT PRIMARY KEY, title TEXT, summary TEXT);
     INSERT INTO chats_raw VALUES ('${idOf(1)}', 'Release notes', '${SUMMARY_MARKER} 1');
     INSERT INTO chats_raw VALUES ('${idOf(2)}', 'Plan the trip', '${SUMMARY_MARKER} 2');
     CREATE VIEW conversation_summaries AS SELECT conversation_id, summary AS title FROM chats_raw;`,
  ],
  [
    'a table whose title is generated VIRTUAL from summary',
    `CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, summary TEXT, title TEXT GENERATED ALWAYS AS (summary) VIRTUAL);
     INSERT INTO conversation_summaries (conversation_id, summary) VALUES ('${idOf(1)}', '${SUMMARY_MARKER} 1');
     INSERT INTO conversation_summaries (conversation_id, summary) VALUES ('${idOf(2)}', '${SUMMARY_MARKER} 2');`,
  ],
  [
    'a table whose title is generated STORED from summary',
    `CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, summary TEXT, title TEXT GENERATED ALWAYS AS (summary) STORED);
     INSERT INTO conversation_summaries (conversation_id, summary) VALUES ('${idOf(1)}', '${SUMMARY_MARKER} 1');
     INSERT INTO conversation_summaries (conversation_id, summary) VALUES ('${idOf(2)}', '${SUMMARY_MARKER} 2');`,
  ],
  [
    'a table whose conversation_id is generated',
    `CREATE TABLE conversation_summaries (cid TEXT PRIMARY KEY, title TEXT, summary TEXT, conversation_id TEXT GENERATED ALWAYS AS (cid) VIRTUAL);
     INSERT INTO conversation_summaries (cid, title, summary) VALUES ('${idOf(1)}', '${SUMMARY_MARKER} as a title 1', '${SUMMARY_MARKER} 1');
     INSERT INTO conversation_summaries (cid, title, summary) VALUES ('${idOf(2)}', '${SUMMARY_MARKER} as a title 2', '${SUMMARY_MARKER} 2');`,
  ],
];

// FTS5 is in the SQLite of node:sqlite on Node 26 (probed 2026-12-28); the
// case is skipped where it is not.
const HAS_FTS5 = (() => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('CREATE VIRTUAL TABLE probe USING fts5(x)');
    return true;
  } catch {
    return false;
  } finally {
    db.close();
  }
})();
NOT_ORDINARY.push([
  'a virtual table (FTS5) of that name',
  `CREATE VIRTUAL TABLE conversation_summaries USING fts5(conversation_id, title, summary);
   INSERT INTO conversation_summaries VALUES ('${idOf(1)}', '${SUMMARY_MARKER} as a title 1', '${SUMMARY_MARKER} 1');
   INSERT INTO conversation_summaries VALUES ('${idOf(2)}', '${SUMMARY_MARKER} as a title 2', '${SUMMARY_MARKER} 2');`,
  HAS_FTS5 ? {} : { skip: 'this SQLite has no FTS5' },
]);

for (const [what, sql, options = {}] of NOT_ORDINARY) {
  test(`readAntigravityTitles on ${what}: null for every id, the summary nowhere in the answer, and nothing but schema data, conversation_id and title read`, options, async (t) => {
    const { readAntigravityTitles } = await load();
    const { file } = sqlFixture(t, 'agy-titles-not-ordinary-', sql);
    // set-up: plain SQL on this fixture does give text as a title.
    const probe = new DatabaseSync(file, { readOnly: true });
    const would = probe.prepare('SELECT title FROM conversation_summaries WHERE conversation_id = ?').get(idOf(1))?.title;
    probe.close();
    assert.equal(typeof would, 'string', `set-up: the fixture would give text as a title: ${would}`);
    assert.ok(would.includes(SUMMARY_MARKER), `set-up: that text is the marker: ${would}`);

    const before = snapshot(file);
    const seen = watchReads(t);
    const map = readAntigravityTitles(file, [idOf(1), idOf(2), idOf(3)]);
    seen.restore();
    assertMap(map, [[idOf(1), null], [idOf(2), null], [idOf(3), null]]);
    assert.ok(!JSON.stringify(entries(map)).includes('SUMMARY-MARKER'), 'the marker is nowhere in the answer');
    assertOnlyAllowedReads(seen.reads, what);
    assert.deepEqual(snapshot(file), before, 'the file stays the same');
  });
}

const ORDINARY = [
  [
    'a table WITHOUT ROWID',
    `CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, summary TEXT) WITHOUT ROWID;
     INSERT INTO conversation_summaries VALUES ('${idOf(1)}', 'Release notes', '${SUMMARY_MARKER} 1');
     INSERT INTO conversation_summaries VALUES ('${idOf(2)}', 'Plan the trip', '${SUMMARY_MARKER} 2');`,
  ],
  [
    'a table with other columns before, between and after, and an index',
    `CREATE TABLE conversation_summaries (created INTEGER, title TEXT NOT NULL DEFAULT '', summary TEXT, conversation_id TEXT UNIQUE, workspace TEXT, step_count INTEGER);
     CREATE INDEX by_created ON conversation_summaries (created);
     INSERT INTO conversation_summaries VALUES (1, 'Release notes', '${SUMMARY_MARKER} 1', '${idOf(1)}', '${SUMMARY_MARKER} ws', 3);
     INSERT INTO conversation_summaries VALUES (2, 'Plan the trip', '${SUMMARY_MARKER} 2', '${idOf(2)}', '${SUMMARY_MARKER} ws', 4);`,
  ],
];
for (const [what, sql] of ORDINARY) {
  test(`readAntigravityTitles on ${what}: still an ordinary table, its titles are read`, async (t) => {
    const { readAntigravityTitles } = await load();
    const { file } = sqlFixture(t, 'agy-titles-ordinary-', sql);
    const seen = watchReads(t);
    const map = readAntigravityTitles(file, [idOf(1), idOf(2), idOf(3)]);
    seen.restore();
    assertMap(map, [[idOf(1), 'Release notes'], [idOf(2), 'Plan the trip'], [idOf(3), null]]);
    assert.ok(!JSON.stringify(entries(map)).includes('SUMMARY-MARKER'));
    assertOnlyAllowedReads(seen.reads, what);
  });
}

// ------------------------------------------------------------ what is read

test('readAntigravityTitles reads only conversation_id and title of conversation_summaries, and schema data: seen by SQLite\'s authorizer and in the SQL it prepares', async (t) => {
  const { readAntigravityTitles } = await load();
  const { file } = sqlFixture(
    t,
    'agy-titles-what-is-read-',
    `CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, summary TEXT, workspace TEXT, updated INTEGER);
     INSERT INTO conversation_summaries VALUES ('${idOf(1)}', 'Release notes', '${SUMMARY_MARKER} 1', 'ws-marker', 7);
     INSERT INTO conversation_summaries VALUES ('${idOf(2)}', 'Plan the trip', '${SUMMARY_MARKER} 2', 'ws-marker', 8);
     CREATE TABLE trajectory_notes (conversation_id TEXT, note TEXT);
     INSERT INTO trajectory_notes VALUES ('${idOf(1)}', 'note-marker');`,
  );
  const seen = watchReads(t);
  const map = readAntigravityTitles(file, [idOf(1), idOf(2), idOf(3)]);
  seen.restore();
  assertMap(map, [[idOf(1), 'Release notes'], [idOf(2), 'Plan the trip'], [idOf(3), null]]);

  // The check sees the read of the titles: the authorizer was asked for it.
  assert.ok(
    seen.reads.some(([table, column]) => table === 'conversation_summaries' && column === 'title'),
    `the title column is read, and the check sees it: ${JSON.stringify(seen.reads)}`,
  );
  assertOnlyAllowedReads(seen.reads, 'an ordinary table with a summary');
  // No SQL that it prepares or runs names another column or table of the app.
  for (const sql of seen.sqls) {
    assert.doesNotMatch(sql, /\b(summary|workspace|updated|trajectory_notes|note)\b/i, `SQL of the reader: ${sql}`);
  }
  assert.ok(seen.sqls.some((sql) => /\btitle\b/i.test(sql) && /conversation_summaries/i.test(sql)), `the title query is among them: ${JSON.stringify(seen.sqls)}`);
});

// ------------------------------------------------------------ finding 2: one row, one value

const BEYOND_SAFE = 9223372036854775807n; // the largest SQLite integer

for (const [what, order] of [
  ['between two titles', ['good1', 'bad', 'good2']],
  ['first, before two titles', ['bad', 'good1', 'good2']],
  ['last, after two titles', ['good1', 'good2', 'bad']],
]) {
  test(`readAntigravityTitles: the integer 9223372036854775807 as a title, ${what}, gives null for that id only`, async (t) => {
    const { readAntigravityTitles } = await load();
    const ids = { good1: idOf(11), bad: idOf(12), good2: idOf(13) };
    const values = { good1: 'Release notes', bad: BEYOND_SAFE, good2: 'Plan the trip' };
    const { file } = fixture(t, 'agy-titles-big-int-', order.map((k) => [ids[k], values[k]]));
    // set-up: plain node:sqlite cannot turn that value into a number.
    const probe = new DatabaseSync(file, { readOnly: true });
    assert.throws(() => probe.prepare('SELECT title FROM conversation_summaries WHERE conversation_id = ?').get(ids.bad), { code: 'ERR_OUT_OF_RANGE' });
    probe.close();
    const map = readAntigravityTitles(file, order.map((k) => ids[k]));
    assert.equal(map.size, 3);
    assert.equal(map.get(ids.good1), 'Release notes');
    assert.equal(map.get(ids.good2), 'Plan the trip');
    assert.equal(map.get(ids.bad), null);
  });
}

test('readAntigravityTitles: a real, a blob, NULL, an integer and the largest integer, each on its own row among titles, give null for their own ids only', async (t) => {
  const { readAntigravityTitles } = await load();
  const rows = [
    [idOf(21), 'One'],
    [idOf(22), 4.5],
    [idOf(23), 'Two'],
    [idOf(24), new Uint8Array([0x68, 0x69])],
    [idOf(25), 'Three'],
    [idOf(26), null],
    [idOf(27), 42],
    [idOf(28), 'Four'],
    [idOf(29), BEYOND_SAFE],
    [idOf(30), 'Five'],
  ];
  const { file } = fixture(t, 'agy-titles-mixed-', rows);
  const map = readAntigravityTitles(file, rows.map(([id]) => id));
  assertMap(map, rows.map(([id, v]) => [id, typeof v === 'string' ? v : null]));
});

// ------------------------------------------------------------ no busy wait

test('readAntigravityTitles reads on a connection whose PRAGMA busy_timeout is 0', async (t) => {
  const { readAntigravityTitles } = await load();
  const { file } = fixture(t, 'agy-titles-busy-', [[C1, 'Release notes']]);
  // Each time the reader prepares a statement, the busy timeout of that same
  // connection is read with the original prepare; the reader's own
  // authorizer, when it has set one, is taken off for that one read and put
  // back, so that it neither refuses the pragma nor sees it.
  const proto = DatabaseSync.prototype;
  const original = { prepare: proto.prepare, setAuthorizer: proto.setAuthorizer };
  const theirs = new WeakMap();
  const timeouts = [];
  const sqls = [];
  proto.setAuthorizer = function setAuthorizer(cb) {
    theirs.set(this, typeof cb === 'function' ? cb : null);
    return original.setAuthorizer.call(this, cb);
  };
  proto.prepare = function prepare(sql, ...rest) {
    sqls.push(String(sql));
    const cb = theirs.get(this) ?? null;
    if (cb) original.setAuthorizer.call(this, null);
    try {
      const row = original.prepare.call(this, 'PRAGMA busy_timeout').get();
      timeouts.push(Object.values(row ?? {})[0]);
    } finally {
      if (cb) original.setAuthorizer.call(this, cb);
    }
    return original.prepare.call(this, sql, ...rest);
  };
  const restore = () => Object.assign(proto, original);
  t.after(restore);
  const map = readAntigravityTitles(file, [C1]);
  restore();
  assertMap(map, [[C1, 'Release notes']]);
  assert.ok(sqls.some((sql) => /\btitle\b/i.test(sql)), `the title query was prepared: ${JSON.stringify(sqls)}`);
  assert.ok(timeouts.length > 0, 'the busy timeout was read');
  assert.deepEqual([...new Set(timeouts)], [0], `busy_timeout of the reading connection: ${JSON.stringify(timeouts)}`);
});

// ------------------------------------------------------------ one read transaction

// Written from the bullet "One read transaction" of the public interface
// (2026-12-28). In WAL mode another connection can change the file while a
// reader holds a read transaction, which keeps seeing the state at its start.
// Driven by events, with no timer: when the reader prepares its title query,
// a second connection of the test first replaces the table by a view of the
// same name that gives the marker as title, and commits; then the reader's
// prepare goes on.
test('readAntigravityTitles checks the table and reads the titles in one read transaction: a table replaced by a view in between does not hand the view\'s text to the reader', async (t) => {
  const { readAntigravityTitles } = await load();
  const { s, file } = fixture(t, 'agy-titles-one-transaction-', [[C1, 'Release notes']], { journal: 'WAL' });
  const writer = new DatabaseSync(file);
  s.onCleanup(() => writer.close());
  const swap = () =>
    writer.exec(`BEGIN IMMEDIATE;
      DROP TABLE conversation_summaries;
      CREATE TABLE chats_raw (conversation_id TEXT PRIMARY KEY, summary TEXT);
      INSERT INTO chats_raw VALUES ('${C1}', '${SUMMARY_MARKER} 1');
      CREATE VIEW conversation_summaries AS SELECT conversation_id, summary AS title FROM chats_raw;
      COMMIT;`);

  const proto = DatabaseSync.prototype;
  const original = { prepare: proto.prepare };
  let swapped = 0;
  proto.prepare = function prepare(sql, ...rest) {
    // The title query, in any spelling: `title` before FROM, from
    // conversation_summaries (for example SELECT title AS title FROM
    // main.conversation_summaries ...).
    if (swapped === 0 && /\bSELECT\b[^;]*\btitle\b[^;]*\bFROM\s+(main\.)?["`[]?conversation_summaries\b/i.test(String(sql))) {
      swapped += 1;
      swap();
    }
    return original.prepare.call(this, sql, ...rest);
  };
  const restore = () => Object.assign(proto, original);
  t.after(restore);
  const map = readAntigravityTitles(file, [C1]);
  restore();

  assert.equal(swapped, 1, 'set-up: the table was replaced when the reader prepared its title query');
  // set-up: a new read of the file now gets the marker from the view.
  const after = new DatabaseSync(file, { readOnly: true });
  const now = after.prepare('SELECT title FROM conversation_summaries WHERE conversation_id = ?').get(C1)?.title;
  const kind = after.prepare("SELECT type FROM sqlite_schema WHERE name = 'conversation_summaries'").get()?.type;
  after.close();
  assert.equal(kind, 'view', 'set-up: conversation_summaries is a view now');
  assert.ok(String(now).includes(SUMMARY_MARKER), `set-up: the view gives the marker: ${now}`);

  assert.ok(map instanceof Map);
  assert.ok([...map.keys()].length === 1 && map.has(C1), JSON.stringify(entries(map)));
  assert.ok(['Release notes', null].includes(map.get(C1)), `the title of the table it checked, or null; never the view's text: ${JSON.stringify(map.get(C1))}`);
  assert.ok(!JSON.stringify(entries(map)).includes('SUMMARY-MARKER'), 'the marker is nowhere in the answer');
});

// ------------------------------------------------------------ the spelling of the columns

// Written from the review of 2026-12-28 (second look, "Column spelling"):
// SQLite matches column names without regard to case, so a table whose
// columns are declared Title, TITLE or Conversation_Id is the same ordinary
// table, and its titles are found. node:sqlite gives a row's keys in the
// declared spelling, which a reader has to allow for.
const SPELLINGS = [
  ['title declared as Title', 'conversation_id', 'Title'],
  ['title declared as TITLE', 'conversation_id', 'TITLE'],
  ['conversation_id declared as Conversation_Id and title as Title', 'Conversation_Id', 'Title'],
];
for (const [what, idColumn, titleColumn] of SPELLINGS) {
  test(`readAntigravityTitles on an ordinary table with ${what}: its titles are found`, async (t) => {
    const { readAntigravityTitles } = await load();
    const { file } = sqlFixture(
      t,
      'agy-titles-spelling-',
      `CREATE TABLE conversation_summaries (${idColumn} TEXT PRIMARY KEY, ${titleColumn} TEXT, summary TEXT);
       INSERT INTO conversation_summaries VALUES ('${idOf(41)}', 'Release notes', '${SUMMARY_MARKER} 1');
       INSERT INTO conversation_summaries VALUES ('${idOf(42)}', 'Plan the trip', '${SUMMARY_MARKER} 2');`,
    );
    // set-up: node:sqlite gives the declared spelling as the key.
    const probe = new DatabaseSync(file, { readOnly: true });
    const row = probe.prepare('SELECT title FROM conversation_summaries WHERE conversation_id = ?').get(idOf(41));
    probe.close();
    assert.deepEqual(Object.keys(row ?? {}), [titleColumn], 'set-up: the key is the declared spelling');

    const seen = watchReads(t);
    const map = readAntigravityTitles(file, [idOf(41), idOf(42), idOf(43)]);
    seen.restore();
    assertMap(map, [[idOf(41), 'Release notes'], [idOf(42), 'Plan the trip'], [idOf(43), null]]);
    assert.ok(!JSON.stringify(entries(map)).includes('SUMMARY-MARKER'));
    assertOnlyAllowedReads(seen.reads, what);
  });
}
