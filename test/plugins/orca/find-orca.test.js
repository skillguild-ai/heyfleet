// Tests for how the Orca plugin finds Orca's own command:
// plugins/orca/lib/orca-cli.js findOrca({ env, home, platform, screenReader }).
// Requirement (2026-12-22): on a Linux desktop /usr/bin/orca is the GNOME screen
// reader and Orca's own command is orca-ide; on a headless Linux server
// `orca-ide serve` writes an orca into ~/.local/bin.
//   - Linux: orca-ide in the first absolute PATH folder that has it, else
//     ~/.local/bin/orca-ide, else ~/.local/bin/orca, else null. A plain orca in
//     another PATH folder is never taken, nor the macOS app. A candidate that is
//     a link ending at the screen reader, or at nothing, is passed over.
//   - Every other platform: orca in the first absolute PATH folder that has it,
//     else ~/.local/bin/orca, else the macOS app's own, else null. orca-ide is
//     never looked at, and a link to the screen reader's path is taken.
//   - Without home the ~/.local/bin places are left out.
//
// Every program here is an empty file or a small script in the scratch folder.
// The app and /usr/bin/orca may or may not exist on the machine that runs this,
// so where they matter fs answers for them with stand-ins from the scratch folder.

process.env.TZ = 'UTC';

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { findOrca } from '../../../plugins/orca/lib/orca-cli.js';
import { startOrcaToolServer } from '../../../plugins/orca/bin/server.js';
import { scratch } from '../../core/helpers/procs.js';
import { MINUTE } from '../../core/helpers/messages.js';
import { mcpStreams, mcpClient } from '../../core/helpers/mcp-client.js';
import { HOME_S, orcaStore, within } from './helpers.js';

const APP = '/Applications/Orca.app/Contents/Resources/bin/orca';
const SCREEN_READER = '/usr/bin/orca';
const READER = 'usr/orca'; // the made-up screen reader, in the scratch folder
const LOCAL = 'home/.local/bin';
const linksOnly = { skip: process.platform === 'win32' ? 'making a link needs a special right there' : false };
const posixOnly = { skip: process.platform === 'win32' ? 'the fake commands are shell scripts' : false, timeout: 30_000 };

// Makes fs answer for each system path of `places` with its stand-in, and name
// the stand-in by the system path in what it returns. It covers each call that
// can follow a link, so a test does not depend on which one the code uses.
function standIns(t, places) {
  const inward = (file) => places[file] ?? file;
  const outward = (value) => Object.keys(places).find((name) => places[name] === value) ?? value;
  const answer = (owner, name) => {
    const real = owner[name];
    t.mock.method(owner, name, (file, ...rest) => outward(real(inward(file), ...rest)));
  };
  answer(fs.realpathSync, 'native');
  for (const name of ['existsSync', 'accessSync', 'statSync', 'lstatSync', 'readlinkSync', 'realpathSync']) answer(fs, name);
}

// A scratch folder with the screen reader, the files and the links of one case.
// A link's target is a path in the scratch folder; one that starts with a dot is
// written as it is, as a relative link. The app is app/orca; with `realReader`,
// the made-up screen reader is /usr/bin/orca itself.
function world(t, { files = [], links = {}, realReader = false } = {}) {
  const root = fs.realpathSync(scratch(t, 'find-orca-').dir);
  const at = (name) => path.join(root, name);
  const place = (name) => {
    fs.mkdirSync(path.dirname(at(name)), { recursive: true });
    return at(name);
  };
  for (const name of [READER, ...files]) fs.writeFileSync(place(name), '', { mode: 0o755 });
  for (const [name, target] of Object.entries(links)) fs.symlinkSync(target.startsWith('.') ? target : at(target), place(name));
  standIns(t, { [APP]: at('app/orca'), ...(realReader && { [SCREEN_READER]: at(READER) }) });
  return { root, at };
}

// Runs findOrca from the scratch folder, so that a relative PATH entry (one that
// is empty or starts with a dot) would find something there.
function find(w, { dirs = [], home = true, ...options }) {
  const PATH = dirs.map((dir) => (dir === '' || dir.startsWith('.') ? dir : w.at(dir))).join(path.delimiter);
  const old = process.cwd();
  process.chdir(w.root);
  try {
    return findOrca({ env: { PATH, HOME: w.at('home') }, home: home ? w.at('home') : undefined, ...options });
  } finally {
    process.chdir(old);
  }
}

function check(platform, cases) {
  for (const { name, files, links, want, ...options } of cases) {
    test(name, links ? linksOnly : {}, (t) => {
      const w = world(t, { files, links });
      const expected = want === null || want === APP ? want : w.at(want);
      assert.equal(find(w, { platform, screenReader: w.at(READER), ...options }), expected);
    });
  }
}

// Runs fn while process.platform says `platform`.
async function onPlatform(platform, fn) {
  const own = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { ...own, value: platform });
  try {
    return await fn();
  } finally {
    Object.defineProperty(process, 'platform', own);
  }
}

describe('Linux', () => {
  check('linux', [
    { name: 'orca-ide in the first PATH folder that has it', files: ['two/orca-ide', 'three/orca-ide', `${LOCAL}/orca-ide`], dirs: ['one', 'two', 'three'], want: 'two/orca-ide' },
    { name: 'orca-ide behind a plain orca on PATH', files: ['one/orca', 'two/orca-ide'], dirs: ['usr', 'one', 'two'], want: 'two/orca-ide' },
    { name: 'an empty and a relative PATH entry are passed over', files: ['orca-ide', 'one/orca-ide', 'two/orca-ide'], dirs: ['', './one', 'two'], want: 'two/orca-ide' },
    { name: '~/.local/bin/orca-ide before ~/.local/bin/orca', files: [`${LOCAL}/orca-ide`, `${LOCAL}/orca`], dirs: ['usr'], want: `${LOCAL}/orca-ide` },
    { name: '~/.local/bin/orca, not the plain orca on PATH', files: ['one/orca', `${LOCAL}/orca`], dirs: ['usr', 'one'], want: `${LOCAL}/orca` },
    { name: 'orca-ide on PATH before the orca of a ~/.local/bin that comes first on PATH', files: [`${LOCAL}/orca`, 'one/orca-ide'], dirs: [LOCAL, 'one'], want: 'one/orca-ide' },
    { name: 'only a plain orca on PATH, and the macOS app: null', files: ['one/orca', 'app/orca'], dirs: ['usr', 'one'], want: null },
    { name: 'without home: ~/.local/bin is left out', files: [`${LOCAL}/orca-ide`, `${LOCAL}/orca`, '.local/bin/orca-ide', '.local/bin/orca'], dirs: ['one'], home: false, want: null },
    { name: 'without home: orca-ide on PATH', files: ['one/orca-ide'], dirs: ['one'], home: false, want: 'one/orca-ide' },
    { name: 'a link to another program is taken, as found', files: ['opt/orca-ide'], links: { 'one/orca-ide': 'opt/orca-ide' }, dirs: ['one'], want: 'one/orca-ide' },
    { name: 'a link to the screen reader on PATH: the next PATH folder', files: ['two/orca-ide'], links: { 'one/orca-ide': READER }, dirs: ['one', 'two'], want: 'two/orca-ide' },
    { name: 'a relative link to the screen reader on PATH: ~/.local/bin/orca-ide', files: [`${LOCAL}/orca-ide`], links: { 'one/orca-ide': '../usr/orca' }, dirs: ['one'], want: `${LOCAL}/orca-ide` },
    { name: '~/.local/bin/orca-ide leads to the screen reader through several links: ~/.local/bin/orca', files: [`${LOCAL}/orca`], links: { [`${LOCAL}/orca-ide`]: 'hop/a', 'hop/a': './b', 'hop/b': READER }, want: `${LOCAL}/orca` },
    // /bin is a link to /usr/bin on today's Linux systems, so /bin/orca is the screen reader too.
    { name: '~/.local/bin/orca leads to the screen reader through a linked folder: null', links: { bin: 'usr', [`${LOCAL}/orca`]: 'bin/orca' }, want: null },
    { name: 'a link to nothing is passed over in each place', files: [`${LOCAL}/orca`], links: { 'one/orca-ide': 'gone', [`${LOCAL}/orca-ide`]: 'gone' }, dirs: ['one'], want: `${LOCAL}/orca` },
    { name: 'links to nothing only: null', links: { 'one/orca-ide': 'gone', [`${LOCAL}/orca-ide`]: 'gone', [`${LOCAL}/orca`]: 'gone' }, dirs: ['one'], want: null },
  ]);

  test('the screen reader is /usr/bin/orca when none is given', linksOnly, (t) => {
    const w = world(t, { links: { 'one/orca-ide': READER }, realReader: true });
    const options = { platform: 'linux', dirs: ['one'] };
    assert.equal(find(w, { ...options, screenReader: w.at('elsewhere') }), w.at('one/orca-ide'), 'set-up: the link is good, and only where it ends counts');
    assert.equal(find(w, options), null);
  });
});

for (const platform of ['darwin', 'win32']) {
  describe(`${platform}: as before`, () => {
    check(platform, [
      { name: 'orca in the first PATH folder that has it, never orca-ide', files: ['one/orca-ide', 'two/orca', 'three/orca', `${LOCAL}/orca`, 'app/orca'], dirs: ['one', 'two', 'three'], want: 'two/orca' },
      { name: 'an empty and a relative PATH entry are passed over', files: ['orca', 'one/orca', 'two/orca'], dirs: ['', './one', 'two'], want: 'two/orca' },
      { name: '~/.local/bin/orca, never orca-ide', files: ['one/orca-ide', `${LOCAL}/orca-ide`, `${LOCAL}/orca`, 'app/orca'], dirs: ['one'], want: `${LOCAL}/orca` },
      { name: "the app's own, with home", files: [`${LOCAL}/orca-ide`, 'app/orca'], dirs: ['one'], want: APP },
      { name: "the app's own, without home", files: [`${LOCAL}/orca`, 'app/orca'], dirs: ['one'], home: false, want: APP },
      { name: 'orca-ide only: null', files: ['one/orca-ide', `${LOCAL}/orca-ide`], dirs: ['one'], want: null },
      { name: 'a link to the path of the screen reader on PATH is taken', files: [`${LOCAL}/orca`], links: { 'one/orca': READER }, dirs: ['one'], want: 'one/orca' },
      { name: 'a link to the path of the screen reader in ~/.local/bin is taken', files: ['app/orca'], links: { [`${LOCAL}/orca`]: READER }, dirs: ['one'], want: `${LOCAL}/orca` },
      { name: 'a link to nothing is passed over', files: [`${LOCAL}/orca`], links: { 'one/orca': 'gone' }, dirs: ['one'], want: `${LOCAL}/orca` },
    ]);
  });
}

const OWN_NAME = [['linux', 'orca-ide'], ['darwin', 'orca']];

for (const [platform, name] of OWN_NAME) {
  test(`the platform is the running one when none is given: ${name} on ${platform}`, async (t) => {
    const w = world(t, { files: ['one/orca', 'one/orca-ide'] });
    assert.equal(await onPlatform(platform, () => find(w, { dirs: ['one'] })), w.at(`one/${name}`));
  });

  test(`the tool server asks ${name} on ${platform}, with both commands on PATH`, posixOnly, async (t) => {
    const s = scratch(t, 'find-orca-');
    const home = path.join(s.dir, 'home');
    orcaStore(s, home, { base: Date.now() - MINUTE, identity: true }).lease.release();
    const bin = path.join(s.dir, 'bin');
    const ran = path.join(s.dir, 'ran');
    fs.mkdirSync(bin);
    for (const command of ['orca', 'orca-ide']) {
      fs.writeFileSync(path.join(bin, command), `#!/bin/sh\necho ${command} >> '${ran}'\necho '{"ok":false}'\n`, { mode: 0o755 });
    }
    const { input, output } = mcpStreams();
    const client = mcpClient(input, output, { timeoutMs: 15_000 });
    const env = { PATH: bin, ORCA_AGENT_SESSION_ID: HOME_S };
    const server = await onPlatform(platform, () => startOrcaToolServer({ home, env, input, output, submitTimeoutMs: 300 }));
    try {
      await client.initialize();
      await client.call('whoami', {});
    } finally {
      client.end();
      await within(server.closed, 5000, 'the tool server to close');
    }
    assert.deepEqual(fs.readFileSync(ran, 'utf8').split('\n').filter(Boolean), [name]);
  });
}
