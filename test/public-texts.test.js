// This repo is public. This test fails when a tracked file holds one of two
// private things: a home folder with a real user name, or a real mail address.
// It looks at the whole text of each file, code and prose alike, itself included.
// It knows no names, only a few plain examples that may stand in such a place.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { repoRoot } from './core/helpers/procs.js';

// Not read: records of past work, and the copies of core/ (another test keeps them equal to it).
const isRead = (file) => !/^(?:openspec\/changes\/archive|spikes|plugins\/[^/]+\/core)\//.test(file);

function trackedFiles() {
  const res = spawnSync('git', ['ls-files', '-z'], { cwd: repoRoot, encoding: 'utf8', maxBuffer: 1 << 26 });
  assert.equal(res.status, 0, `git ls-files: ${res.error ?? res.stderr}`);
  return res.stdout.split('\0').filter((file) => file && isRead(file));
}

// What git holds for a link is the path it points to. A deleted file has no text.
function textOf(file) {
  const full = path.join(repoRoot, file);
  let stat;
  try { stat = fs.lstatSync(full); } catch (err) { if (!['ENOENT', 'ENOTDIR'].includes(err.code)) throw err; }
  if (stat?.isSymbolicLink()) return fs.readlinkSync(full);
  return stat?.isFile() ? fs.readFileSync(full, 'utf8') : '';
}

// Slashes also escaped or URL-encoded, and a path spelled with dashes as one folder name.
// "home" counts only in a path that starts with a slash: in kb/home/x and <id>/home/x it is no home folder.
const SLASH = String.raw`(?:[\\/]|%2F)+`;
const HOME = new RegExp(String.raw`(?:${SLASH}Users${SLASH}|(?<!\w)-Users-(?=([^-\s]+))|`
  + String.raw`(?<=^|\\[nrt]|[^\w>\\/])(?:${SLASH}[\w.-]+)*?${SLASH}home${SLASH})([\p{L}\p{N}._-]+)`, 'gimu');
const EXAMPLE_USERS = ['someone', 'x'];

const MAIL = /(?<![\p{L}\p{N}._%+-])[\p{L}\p{N}._%+-]+(?:@|%40)((?:[\p{L}\p{N}-]+\.)+\p{L}{2,})(?![\p{L}\p{N}])/giu;
const EXAMPLE_HOST = /^(?:example\.com|example\.iam|(?:example|example-project|my-gcp-project|my-live-proj|old-proj|proj|p)\.iam\.gserviceaccount\.com)$/i;

function scan(file, text) {
  const found = [];
  const add = (shape, m) => found.push(`${file}:${text.slice(0, m.index).split('\n').length}: ${shape}: ${m[0]}`);
  for (const m of text.matchAll(HOME)) {
    const user = (m[1] ?? m[2]).replace(/\.+$/, '').toLowerCase(); // "..." is no name
    if (user && !EXAMPLE_USERS.includes(user)) add('home folder', m);
  }
  for (const m of text.matchAll(MAIL)) if (!EXAMPLE_HOST.test(m[1])) add('mail address', m);
  return found;
}

test('no tracked file holds a real home folder or a real mail address', () => {
  const found = trackedFiles().flatMap((file) => scan(file, textOf(file)));
  assert.equal(found.length, 0, `${found.length} found:\n${found.join('\n')}\n`);
});

test('the scan reads the files that matter', () => {
  const files = trackedFiles();
  for (const file of ['README.md', 'docs/design.md', 'core/cli.js', 'package-lock.json', '.github/workflows/test.yml',
    'plugins/codex/README.md', 'test/core/cli.test.js', 'test/public-texts.test.js']) {
    assert.ok(files.includes(file), `${file} is listed`);
    assert.ok(textOf(file).length > 0, `${file} has a text`);
  }
  assert.ok(isRead('openspec/changes/some-change/proposal.md'), 'an open change is read');
  for (const file of ['openspec/changes/archive/some-change/proposal.md', 'spikes/a.md', 'plugins/orca/core/a.js']) {
    assert.ok(!isRead(file), `${file} is not read`);
  }
});

// The samples are joined from pieces, because this file is scanned too.
const joined = (sep, ...parts) => parts.join(sep);
const home = (user) => [
  ...['/', '\\', '\\\\', '\\/', '%2F', '%2f'].flatMap((slash) => ['Users', 'users', 'home', 'HOME']
    .map((folder) => joined(slash, '', folder, user, 'work'))),
  joined('/', 'file://', 'Users', user), joined('/', 'file://', 'home', user), joined('%2f', 'file://', 'Users', user),
  joined('\\', 'C:', 'users', user), joined('/', '', 'mnt', 'home', user), joined('/', 'x\\n', 'home', user),
  joined('-', '', 'Users', user, 'work'),
];
const mail = (host) => [joined('@', 'al', host), joined('@', 'al.b+c', host), joined('%40', 'al', host)];

const check = (samples, count) => {
  for (const s of samples) assert.equal(scan('a.md', `One.\n"${s}" two.`).length, count, JSON.stringify(s));
};

test('a real user name or mail host is caught', () => {
  check([...home('al'), ...home('al-b.c'), ...home('user1')], 1);
  check(['gmail.com', 'mail.company.co.uk', 'notexample.com', 'example.com.company.io', 'GMAIL.COM',
    'real-1234.iam.gserviceaccount.com'].flatMap(mail), 1);
  const [sample] = home('al');
  assert.deepEqual(scan('a.md', `One.\n${sample}`), [`a.md:2: home folder: ${sample.replace('/work', '')}`]);
});

test('an example, a placeholder and what only looks alike pass', () => {
  check(['someone', 'x', '<name>', '$USER', '...'].flatMap(home), 0);
  check(['example.com', 'my-gcp-project.iam.gserviceaccount.com'].flatMap(mail), 0);
  check([joined('/', 'owner', 'kb', 'home', 'extra'), joined('/', '<id>', 'home', 'settings.json'),
    joined('@', 'actions/checkout', 'v7.0.1'), joined('@', '', 'scope/name', '1.2.3'), joined('@', 'heyfleet', 'heyfleet')], 0);
});
