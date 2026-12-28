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
import { DatabaseSync } from 'node:sqlite';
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
