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
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { scratch } from '../../core/helpers/procs.js';
import { fakeOrcaBin, sendLineArgs, terminals, KQ_ID, HOME_S } from './helpers.js';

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

function runSendLineArgs(command, cwd) {
  const args = sendLineArgs(command);
  return new Promise((resolve, reject) => {
    const proc = spawn('/bin/sh', args, {
      cwd,
      env: { PATH: '/usr/bin:/bin', HOME: cwd },
      stdio: 'ignore',
    });
    proc.once('error', reject);
    proc.once('exit', (code, signal) => resolve({ code, signal }));
  });
}

test('terminals and sendLineArgs accept paths with non-ASCII Unicode letters, combining marks and parentheses', posixOnly, async (t) => {
  const prefixes = [
    ['non-ASCII Unicode folder', '项目'],
    ['decomposed accented folder (NFD)', 'Cafe\u0301'],
    ['Devanagari combining vowel signs folder', 'परियोजना'],
    ['parentheses and space folder', 'workspace (1)'],
    ['Unicode and parentheses folders', path.join('项目', 'workspace (1)')],
  ];

  for (const [label, prefix] of prefixes) {
    await t.test(label, async (sub) => {
      const s = scratch(sub, 'orca-terminals-path-');
      const base = path.join(s.dir, prefix);
      const where = path.join(base, 'bots', 'kq');
      fs.mkdirSync(where, { recursive: true });

      // Through terminals():
      const termRun = path.join(base, 'mail', 'term-run');
      fs.mkdirSync(termRun, { recursive: true });
      fs.writeFileSync(path.join(termRun, 'mail.body'), 'body via terminals');
      const termFake = fakeOrcaBin(path.join(base, 'fake-orca-term'), {
        stdout: '{"ok":true,"result":{"messageId":"mail-term"}}\n',
        stderr: 'term stderr\n',
        code: 0,
      });
      const term = terminals(s);
      const termCmd = sendLine({ orca: termFake.bin, chat: HOME_S, run: termRun });
      assert.deepEqual(await term.openTerminal({ path: where, title: 'Heyfleet', command: termCmd }), { terminalId: 'term-1' });
      assert.equal(await term.exited('term-1'), 0, `${label}: terminals shell exited 0`);
      const termArgv = termFake.argv();
      assert.deepEqual(termArgv, ARGV(termRun, ['--chat', HOME_S]));
      assert.equal(termFake.body(), 'body via terminals');
      assert.equal(fs.readFileSync(path.join(termRun, 'mail.out'), 'utf8'), '{"ok":true,"result":{"messageId":"mail-term"}}\n');
      assert.equal(fs.readFileSync(path.join(termRun, 'mail.err'), 'utf8'), 'term stderr\n');
      assert.equal(fs.readFileSync(path.join(termRun, 'mail.exit'), 'utf8'), '0\n');
      assert.equal(fs.existsSync(path.join(termRun, 'mail.exit.tmp')), false);

      // Through sendLineArgs():
      const argsRun = path.join(base, 'mail', 'args-run');
      fs.mkdirSync(argsRun, { recursive: true });
      fs.writeFileSync(path.join(argsRun, 'mail.body'), 'body via sendLineArgs');
      const argsFake = fakeOrcaBin(path.join(base, 'fake-orca-args'), {
        stdout: '{"ok":false}\n',
        stderr: 'args stderr\n',
        code: 4,
      });
      const argsCmd = sendLine({ orca: argsFake.bin, run: argsRun });
      const parsedArgs = sendLineArgs(argsCmd);
      assert.equal(parsedArgs[3], argsFake.bin, `${label}: sendLineArgs preserves exact orca path`);
      assert.equal(parsedArgs[6], argsRun, `${label}: sendLineArgs preserves exact run path`);
      assert.deepEqual(Buffer.from(parsedArgs[3], 'utf8'), Buffer.from(argsFake.bin, 'utf8'), `${label}: orca path UTF-8 bytes preserved`);
      assert.deepEqual(Buffer.from(parsedArgs[6], 'utf8'), Buffer.from(argsRun, 'utf8'), `${label}: run path UTF-8 bytes preserved`);
      const res = await runSendLineArgs(argsCmd, where);
      assert.deepEqual(res, { code: 0, signal: null }, `${label}: sendLineArgs shell exited 0`);
      const argsArgv = argsFake.argv();
      assert.deepEqual(argsArgv, ARGV(argsRun));
      assert.equal(argsFake.body(), 'body via sendLineArgs');
      assert.equal(fs.readFileSync(path.join(argsRun, 'mail.out'), 'utf8'), '{"ok":false}\n');
      assert.equal(fs.readFileSync(path.join(argsRun, 'mail.err'), 'utf8'), 'args stderr\n');
      assert.equal(fs.readFileSync(path.join(argsRun, 'mail.exit'), 'utf8'), '4\n');
      assert.equal(fs.existsSync(path.join(argsRun, 'mail.exit.tmp')), false);

      if (prefix === 'Cafe\u0301') {
        // Verify exact NFD code points (U+0065 U+0301) are preserved without NFC normalization.
        const termBodyFile = termArgv[termArgv.indexOf('--body-file') + 1];
        const argsBodyFile = argsArgv[argsArgv.indexOf('--body-file') + 1];
        for (const [whereLabel, value] of [
          ['terminals --body-file argv', termBodyFile],
          ['sendLineArgs orca positional arg', parsedArgs[3]],
          ['sendLineArgs run positional arg', parsedArgs[6]],
          ['sendLineArgs --body-file argv', argsBodyFile],
        ]) {
          assert.equal(value.includes('Cafe\u0301'), true, `${whereLabel} preserves decomposed Cafe\\u0301`);
          assert.equal(value.includes('Caf\u00e9'), false, `${whereLabel} is not normalized to composed Caf\\u00e9`);
        }
      }
    });
  }
});

test('sendLineArgs refuses malformed or injected command lines with ERR_ASSERTION, including under Unicode, combining-mark and parentheses prefixes', posixOnly, (t) => {
  const s = scratch(t, 'orca-sendlineargs-');
  const prefixes = [
    ['plain scratch prefix', ''],
    ['Unicode and parentheses prefix', path.join('项目', 'workspace (1)')],
    ['decomposed NFD combining-mark prefix', 'Cafe\u0301'],
    ['Devanagari combining-mark prefix', 'परियोजना'],
  ];

  for (const [label, prefix] of prefixes) {
    const base = prefix ? path.join(s.dir, prefix) : s.dir;
    const orca = path.join(base, 'fake-orca', 'orca');
    const run = path.join(base, 'mail', '0123456789abcdef');
    const other = path.join(base, 'elsewhere');
    const marker = path.join(base, 'marker');
    const touch = `touch ${q(marker)}`;
    const bare = `touch ${marker}`;
    const good = sendLine({ orca, chat: HOME_S, run });

    // Contrast: the valid send line is accepted with exact bytes preserved.
    const validArgs = sendLineArgs(good);
    assert.equal(validArgs[0], '-c', `${label}: valid send line accepted`);
    assert.equal(validArgs[3], orca, `${label}: orca passed as positional arg`);
    assert.equal(validArgs[6], run, `${label}: run passed as positional arg`);
    assert.deepEqual(Buffer.from(validArgs[3], 'utf8'), Buffer.from(orca, 'utf8'), `${label}: orca UTF-8 bytes preserved`);
    assert.deepEqual(Buffer.from(validArgs[6], 'utf8'), Buffer.from(run, 'utf8'), `${label}: run UTF-8 bytes preserved`);
    if (prefix === 'Cafe\u0301') {
      assert.equal(validArgs[3].includes('Cafe\u0301'), true, `${label}: orca preserves NFD Cafe\\u0301`);
      assert.equal(validArgs[3].includes('Caf\u00e9'), false, `${label}: orca is not normalized to NFC`);
      assert.equal(validArgs[6].includes('Cafe\u0301'), true, `${label}: run preserves NFD Cafe\\u0301`);
      assert.equal(validArgs[6].includes('Caf\u00e9'), false, `${label}: run is not normalized to NFC`);
    }

    const badLines = [
      ['command substitution inside quoted run path', sendLine({ orca, chat: HOME_S, run: path.join(run, `$(${bare})`) })],
      ['command substitution inside quoted orca path', sendLine({ orca: path.join(base, `$(${bare})`, 'orca'), chat: HOME_S, run })],
      ['backticks inside quoted run path', sendLine({ orca, chat: HOME_S, run: path.join(run, `\`${bare}\``) })],
      ['backticks in chat id', good.replace(`--chat ${HOME_S}`, `--chat \`${bare}\``)],
      ['single quote inside orca path', sendLine({ orca: `${orca}'; ${touch}; '`, chat: HOME_S, run })],
      ['single quote inside run path', sendLine({ orca, chat: HOME_S, run: `${run}'; ${touch}; '` })],
      ['extra shell after semicolon', `${good}; ${touch}`],
      ['extra shell after newline', `${good}\n${touch}`],
      ['extra flag', good.replace(' --json', ' --json --everyone')],
      ['wrong --type', good.replace(' --type handoff ', ' --type prompt ')],
      ['mismatched exit folder', good.replace(`mv ${q(`${path.join(run, 'mail.exit')}.tmp`)} ${q(path.join(run, 'mail.exit'))}`, `mv ${q(`${path.join(run, 'mail.exit')}.tmp`)} ${q(path.join(other, 'mail.exit'))}`)],
      ['non-UUID bot id', good.replace(`bot:${KQ_ID}`, 'bot:not-a-uuid')],
      ['non-UUID chat id', good.replace(HOME_S, 'not-a-uuid')],
      ['plain command', touch],
      ['undefined command', undefined],
    ];

    for (const [what, command] of badLines) {
      if (command !== undefined) assert.notEqual(command, good, `${label}: set-up ${what} differs from good`);
      assert.throws(
        () => sendLineArgs(command),
        { code: 'ERR_ASSERTION', message: /sendLineArgs refuses/ },
        `${label}: ${what} refused with ERR_ASSERTION`,
      );
    }
  }
});
