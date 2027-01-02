// Tests of the terminals() helper of the Orca plugin tests (helpers.js), the
// stand-in for the terminals that the worker opens for deliverMail
// (plugins/orca/lib/deliver.js). Written from the requirement and the public
// interface of the helper (2027-01-02):
// - openTerminal runs only the one send line that deliverMail builds: the
//   quoted orca executable, `orchestration send --to bot:<uuid>`, an optional
//   `--chat <uuid>`, the fixed words, the body file, and the standard output,
//   standard error and exit code written to three files of one folder, the
//   exit code through a .tmp file that is then renamed. That line runs as
//   before: the fake orca gets the same argv, and the three files are written.
// - Anything else is refused: openTerminal rejects with an error that says so,
//   records no terminal and runs nothing, so extra shell text in the line
//   (a `;`, `$(...)`, backticks, a newline, a quote inside a path, a flag of
//   its own) never runs.
// The helper is POSIX-only, as the fake orca is a shell script. Each wait for
// the line's result is for the end of its shell (exited), an event: no bound
// but the test's own.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { scratch } from '../../core/helpers/procs.js';
import { fakeOrcaBin, terminals, KQ_ID, HOME_S } from './helpers.js';

const posixOnly = { skip: process.platform === 'win32' ? 'the fake orca is a shell script' : false, timeout: 30_000 };

const q = (p) => `'${p}'`;

// The send line as deliverMail builds it, for the run folder `run`.
function sendLine({ orca, bot = KQ_ID, chat = null, run }) {
  const file = (name) => path.join(run, name);
  const withChat = chat ? ` --chat ${chat}` : '';
  return (
    `${q(orca)} orchestration send --to bot:${bot}${withChat} --from 'Heyfleet' --type handoff --subject 'Heyfleet notice' ` +
    `--body-file ${q(file('mail.body'))} --json > ${q(file('mail.out'))} 2> ${q(file('mail.err'))}; ` +
    `echo $? > ${q(`${file('mail.exit')}.tmp`)}; mv ${q(`${file('mail.exit')}.tmp`)} ${q(file('mail.exit'))}`
  );
}

function world(t, orcaOptions = {}, termOptions = {}) {
  const s = scratch(t, 'orca-terminals-');
  const term = terminals(s, termOptions);
  const where = path.join(s.dir, 'bots', 'kq');
  fs.mkdirSync(where, { recursive: true });
  const run = path.join(s.dir, 'mail', '0123456789abcdef');
  fs.mkdirSync(run, { recursive: true });
  fs.writeFileSync(path.join(run, 'mail.body'), 'the body of the mail');
  const fake = fakeOrcaBin(path.join(s.dir, 'fake-orca'), orcaOptions);
  const read = (name) => (fs.existsSync(path.join(run, name)) ? fs.readFileSync(path.join(run, name), 'utf8') : null);
  // The shell of the last terminal opened has ended: the files are final.
  const ended = async () => assert.equal(await term.exited(term.opened.at(-1).terminalId), 0, 'the shell of the line ended with 0');
  return { s, term, where, run, fake, read, ended };
}

const ARGV = (run, chat = []) => [
  'orchestration', 'send', '--to', `bot:${KQ_ID}`, ...chat, '--from', 'Heyfleet', '--type', 'handoff',
  '--subject', 'Heyfleet notice', '--body-file', path.join(run, 'mail.body'), '--json',
];

test('the send line without --chat runs the fake orca with its argv and writes standard output, standard error and the exit code', posixOnly, async (t) => {
  const w = world(t, { stdout: '{"ok":false}\n', stderr: 'error: refused\n', code: 3 });
  const command = sendLine({ orca: w.fake.bin, run: w.run });
  const opened = await w.term.openTerminal({ path: w.where, title: 'Heyfleet', command });
  assert.deepEqual(opened, { terminalId: 'term-1' });
  assert.deepEqual(w.term.opened, [{ terminalId: 'term-1', path: w.where, title: 'Heyfleet', command }], 'the call is recorded with the line as given');
  await w.ended();
  assert.deepEqual(w.fake.argv(), ARGV(w.run));
  assert.equal(w.fake.body(), 'the body of the mail');
  assert.equal(w.read('mail.out'), '{"ok":false}\n');
  assert.equal(w.read('mail.err'), 'error: refused\n');
  assert.equal(w.read('mail.exit'), '3\n');
  assert.equal(w.read('mail.exit.tmp'), null, 'the exit code file was renamed into place');
});

test('the send line with --chat runs the fake orca with its argv and writes the three files; with noId it still runs', posixOnly, async (t) => {
  for (const [noId, answer] of [[false, { terminalId: 'term-1' }], [true, { terminalId: null }], ['missing', {}]]) {
    await t.test(`noId ${noId}`, async (sub) => {
      const w = world(sub, { stdout: '{"ok":true,"result":{"messageId":"mail-1"}}\n', code: 0 }, { noId });
      const command = sendLine({ orca: w.fake.bin, chat: HOME_S, run: w.run });
      assert.deepEqual(await w.term.openTerminal({ path: w.where, title: 'Heyfleet', command }), answer);
      await w.ended();
      assert.deepEqual(w.fake.argv(), ARGV(w.run, ['--chat', HOME_S]));
      assert.equal(w.read('mail.out'), '{"ok":true,"result":{"messageId":"mail-1"}}\n');
      assert.equal(w.read('mail.err'), '');
      assert.equal(w.read('mail.exit'), '0\n');
    });
  }
});

test('any other command line is refused: openTerminal rejects, records nothing and runs nothing', posixOnly, async (t) => {
  const w = world(t);
  const marker = path.join(w.s.dir, 'marker');
  const touch = `touch ${q(marker)}`;
  const bare = `touch ${marker}`; // unquoted, for inside $(...) and backticks
  const good = sendLine({ orca: w.fake.bin, chat: HOME_S, run: w.run });
  const other = path.join(w.s.dir, 'elsewhere');
  const lines = [
    ['extra shell after the line', `${good}; ${touch}`],
    ['extra shell after a newline', `${good}\n${touch}`],
    ['a command substitution in the bot id', good.replace(`bot:${KQ_ID}`, `bot:$(${bare})`)],
    ['a command substitution inside a quoted path', sendLine({ orca: w.fake.bin, run: path.join(w.run, `$(${bare})`) })],
    ['backticks in the chat id', good.replace(`--chat ${HOME_S}`, `--chat \`${bare}\``)],
    ['a quote inside the orca path', sendLine({ orca: `${w.fake.bin}'; ${touch}; '`, run: w.run })],
    ['a flag of its own', good.replace(' --json', ' --json --everyone')],
    ['a chat id that is no id', good.replace(HOME_S, 'home')],
    ['the exit code written to another folder', good.replace(`mv ${q(`${path.join(w.run, 'mail.exit')}.tmp`)} ${q(path.join(w.run, 'mail.exit'))}`, `mv ${q(`${path.join(w.run, 'mail.exit')}.tmp`)} ${q(path.join(other, 'mail.exit'))}`)],
    ['a plain command', touch],
    ['no command', undefined],
  ];
  for (const [what, command] of lines) {
    if (command !== undefined) assert.notEqual(command, good, `set-up: ${what} is another line`);
    await assert.rejects(
      w.term.openTerminal({ path: w.where, title: 'Heyfleet', command }),
      /openTerminal refuses/,
      `${what}: refused`,
    );
    assert.equal(fs.existsSync(marker), false, `${what}: nothing ran`);
  }
  assert.deepEqual(w.term.opened, [], 'no refused line is recorded as a terminal');
  assert.equal(w.fake.ran(), false, 'the fake orca never ran');

  // The same helper still runs the line itself afterwards.
  assert.deepEqual(await w.term.openTerminal({ path: w.where, title: 'Heyfleet', command: good }), { terminalId: 'term-1' });
  await w.ended();
  assert.deepEqual(w.fake.argv(), ARGV(w.run, ['--chat', HOME_S]));
  assert.equal(fs.existsSync(marker), false, 'nothing of a refused line ran later');
});
