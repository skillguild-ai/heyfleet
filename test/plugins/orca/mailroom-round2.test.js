// Tests for the Orca mailroom when no terminal id comes back:
// plugins/orca/bin/mailroom.js, in process (startOrcaMailroom) and
// as the child process the worker starts.
// Requirement:
//   in the mailroom child, the worker's answer { ok: true } with no
//      terminalId makes openTerminal resolve { terminalId: null } (and
//      { ok: false } makes it reject); deliverMail then still judges the
//      result files, and calls closeTerminal never. Through wakeDue, a send
//      whose terminal id was lost but whose result says delivered marks the
//      notice read.
//   (Child protocol: one JSON request per line on the child's
//   stdout, one JSON answer per line on its stdin with the same id.)
// Spec: openspec/specs/harness-plugins/spec.md "Orca plugin is Orca's mailroom".
//
// The in-process test uses the fake Google of test/core/helpers/google.js.
// The child test runs `node plugins/orca/bin/mailroom.js` with HOME set to a
// scratch home and PATH holding a fake `orca` (worktree ps and orchestration
// send) and a fake `gcloud` that fails, so it never reaches Google; the
// notice is already in its store. The test plays the worker: it answers the
// open request with { ok: true } and no terminalId, and then runs the
// request's command itself with /bin/sh -c, as a terminal would.

process.env.TZ = 'UTC';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { startOrcaMailroom } from '../../../plugins/orca/bin/mailroom.js';
import { openStore } from '../../../core/store.js';
import { idText } from '../../../core/friends.js';
import { scratch, waitFor } from '../../core/helpers/procs.js';
import { LAST_MAIL, split } from '../../core/helpers/answers.js';
import { certs, MINUTE } from '../../core/helpers/messages.js';
import { fakeGoogle } from '../../core/helpers/google.js';
import {
  A, HOUR, notice, KB_ID, HOME_S, FAST, TOKENS, WRAP, pluginDir,
  makeBotFolder, psOf, botHome, ownChat, fakeOrca, fakeOrcaBin, terminals, orcaStore,
  messageState, within, ORCA_COMMAND,
} from './helpers.js';

const posixOnly = { skip: process.platform === 'win32' ? 'the fake orca is a shell script' : false, timeout: 60_000 };

test('in process: openTerminal gives no terminal id, the send says delivered: the notice reads as read, and no terminal is closed', posixOnly, async (t) => {
  const s = scratch(t, 'orca-mailroom2-');
  const home = path.join(s.dir, 'home');
  const base = Date.now() - MINUTE;
  const ctx = orcaStore(s, home, { base, identity: true });
  ctx.lease.release();
  const kb = makeBotFolder(home, 'kb', KB_ID);
  const fake = fakeOrca({ ps: psOf([botHome(kb.path, 'kb', [ownChat(HOME_S)])]) });
  const orcaBin = fakeOrcaBin(path.join(s.dir, 'fake-orca'), { stdout: JSON.stringify({ ok: true, result: { messageId: 'orca-mail-1' } }) + '\n' });
  const term = terminals(t, { noId: true });
  const google = fakeGoogle({ emptyWaitMs: 20 });
  google.addSubscription(`inbox-${idText(A.id)}`);
  google.addSubscription(`dir-${idText(A.id)}`);
  const running = await startOrcaMailroom({
    home, orcaBin: orcaBin.bin, orca: fake.orca, openTerminal: term.openTerminal, closeTerminal: term.closeTerminal,
    pubsub: google.client('orca'), tokens: TOKENS, certs, mailroom: FAST, wakeEveryMs: 20, botsEveryMs: 50, log: () => {},
  });
  t.after(() => running.stop());
  const check = openStore(ctx.file);
  s.onCleanup(() => check.close());

  const now = Date.now();
  const m = notice({ n: 1, toBot: 'kb', wake: true, body: 'tests pass', created: now - 1000, expires: now + HOUR });
  await google.client('sender').publish('messages', [{ data: m.pulled.data, attributes: m.pulled.attributes }]);
  await waitFor(() => term.opened.length >= 1, { timeoutMs: 15_000, what: 'a terminal to be opened' });
  await waitFor(() => messageState(check, m.idHex) === 'read', { timeoutMs: 10_000, what: 'the notice to read as read' });
  // 2026-12-25: closing line of Heyfleet stands below the sender's text.
  assert.equal(split(orcaBin.body(), LAST_MAIL).text, 'tests pass');
  assert.equal(term.opened.length, 1);
  assert.deepEqual(term.closed, [], 'closeTerminal never called without an id');
});

// ------------------------------------------------------------ the child process

// A fake orca for the child: `worktree ps` prints the listing; `orchestration
// send` records its body file and prints a success.
function fakeOrcaForChild(dir, ps) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'ps.json'), JSON.stringify(ps));
  fs.writeFileSync(path.join(dir, 'ok.json'), JSON.stringify({ ok: true, result: { messageId: 'orca-child-1' } }) + '\n');
  const bin = path.join(dir, ORCA_COMMAND);
  fs.writeFileSync(
    bin,
    [
      '#!/bin/sh',
      `d='${dir}'`,
      'case "$1" in',
      '  worktree) cat "$d/ps.json"; exit 0 ;;',
      '  orchestration)',
      '    prev=""',
      '    for a in "$@"; do if [ "$prev" = "--body-file" ]; then cat "$a" > "$d/body"; fi; prev="$a"; done',
      '    printf \'%s\\n\' "$@" > "$d/argv"',
      '    cat "$d/ok.json"; exit 0 ;;',
      '  *) echo \'{"ok":false,"error":{"code":"unknown"}}\'; exit 1 ;;',
      'esac',
      '',
    ].join('\n'),
  );
  fs.chmodSync(bin, 0o755);
  fs.writeFileSync(path.join(dir, 'gcloud'), '#!/bin/sh\necho "gcloud: not in this test" >&2\nexit 1\n');
  fs.chmodSync(path.join(dir, 'gcloud'), 0o755);
  return { bin, dir, body: () => (fs.existsSync(path.join(dir, 'body')) ? fs.readFileSync(path.join(dir, 'body'), 'utf8') : null) };
}

test('the mailroom child: the worker answers open with ok true and no terminalId; once the command has run, the notice reads as read and no close request comes', posixOnly, async (t) => {
  const s = scratch(t, 'orca-child2-');
  const home = path.join(s.dir, 'home');
  const base = Date.now() - MINUTE;
  const ctx = orcaStore(s, home, { base, identity: true });
  const kb = makeBotFolder(home, 'kb', KB_ID);
  const [made] = await ctx.seed([{ n: 1, toBot: 'kb', wake: true, body: 'from the child test' }], { now: Date.now() });
  ctx.lease.release();
  const fake = fakeOrcaForChild(path.join(s.dir, 'bin'), psOf([botHome(kb.path, 'kb', [ownChat(HOME_S)])]));

  const child = spawn(process.execPath, [path.join(pluginDir, 'bin', 'mailroom.js')], {
    cwd: s.dir,
    env: { HOME: home, PATH: `${fake.dir}:/usr/bin:/bin` },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (d) => { stderr += d; });
  const exited = new Promise((resolve) => child.once('exit', resolve));
  const shells = [];
  t.after(async () => {
    for (const sh of shells) if (sh.exitCode === null) sh.kill('SIGKILL');
    if (child.exitCode === null && child.signalCode === null) {
      child.stdin.end();
      child.kill('SIGTERM');
      const quit = await Promise.race([exited.then(() => true), new Promise((r) => setTimeout(() => r(false), 3000))]);
      if (!quit) child.kill('SIGKILL');
      await exited;
    }
  });
  const requests = [];
  readline.createInterface({ input: child.stdout }).on('line', (line) => {
    try {
      requests.push(JSON.parse(line));
    } catch {
      requests.push({ unreadable: line });
    }
  });

  const open = await waitFor(() => requests.find((r) => r.op === 'open'), { timeoutMs: 20_000, what: `an open request from the child (stderr: ${stderr.slice(0, 500)})` }).catch((e) => {
    e.message += `\nstderr: ${stderr.slice(0, 2000)}`;
    throw e;
  });
  assert.equal(open.path, kb.path, 'the terminal is for kb\'s folder');
  // The worker: the command was handed to a terminal, but no id came back.
  child.stdin.write(JSON.stringify({ id: open.id, ok: true }) + '\n');
  // The terminal runs the command.
  const sh = spawn('/bin/sh', ['-c', open.command], { cwd: open.path, env: { PATH: `${fake.dir}:/usr/bin:/bin`, HOME: home }, stdio: 'ignore' });
  shells.push(sh);
  await within(new Promise((r) => sh.once('exit', r)), 10_000, 'the command to finish');

  const check = openStore(ctx.file);
  s.onCleanup(() => check.close());
  await waitFor(() => messageState(check, made.id) === 'read', { timeoutMs: 10_000, what: `the notice to read as read (stderr: ${stderr.slice(0, 500)})` });
  const text = fake.body();
  // 2026-12-25: closing line of Heyfleet stands below the sender's text.
  assert.ok(text?.startsWith(`[heyfleet notice — job ${made.id}, `) && split(text, LAST_MAIL).text === 'from the child test', `the mail text: ${text}`);
  assert.deepEqual(requests.filter((r) => r.op === 'close'), [], 'no close request: there is no terminal id');
});
