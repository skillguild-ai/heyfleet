// Tests for the shared process-list preflight and pgrep helpers in
// test/core/helpers/procs.js: when the environment refuses to list processes
// (EPERM, ENOENT, missing sysmond, non-zero exit, or missing self-pid), tests
// that depend on real /bin/ps or /usr/bin/pgrep must stop immediately with a
// clear "no result" error rather than silently passing or failing with an
// unrelated assertion error (2026-12-31).

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { requireProcessList, pgrepPids } from './helpers/procs.js';

const errWith = (code, message) => Object.assign(new Error(message), { code });

describe('requireProcessList (tool: ps)', () => {
  test('succeeds when /bin/ps lists every requested pid with exact arguments', () => {
    const calls = [];
    const run = (cmd, args, opts) => {
      calls.push({ cmd, args, opts });
      return { status: 0, signal: null, stdout: `  ${args[3]}\n`, stderr: '' };
    };
    assert.doesNotThrow(() => requireProcessList({ tool: 'ps', pids: [101, 202], run }));
    assert.deepEqual(calls, [
      { cmd: '/bin/ps', args: ['-o', 'pid=', '-p', '101'], opts: { encoding: 'utf8' } },
      { cmd: '/bin/ps', args: ['-o', 'pid=', '-p', '202'], opts: { encoding: 'utf8' } },
    ]);
  });

  test('defaults to probing [pid]', () => {
    const seen = [];
    const run = (cmd, args) => {
      seen.push([cmd, args]);
      return { status: 0, signal: null, stdout: '777\n', stderr: '' };
    };
    assert.doesNotThrow(() => requireProcessList({ pid: 777, run }));
    assert.deepEqual(seen, [['/bin/ps', ['-o', 'pid=', '-p', '777']]]);
  });

  test('throws clear "no result" error on EPERM, ENOENT, non-zero exit, sysmond stderr, empty stdout, or wrong pid', () => {
    const cases = [
      ['EPERM', { error: errWith('EPERM', 'spawnSync /bin/ps EPERM'), status: null, stdout: null, stderr: null }, /EPERM/],
      ['ENOENT', { error: errWith('ENOENT', 'spawnSync /bin/ps ENOENT'), status: null, stdout: null, stderr: null }, /ENOENT/],
      ['exit 1 with sysmond stderr', { status: 1, signal: null, stdout: '', stderr: 'ps: sysmond service not found\n' }, /sysmond service not found/],
      ['exit 2', { status: 2, signal: null, stdout: '', stderr: '' }, /status=2/],
      ['killed by signal', { status: null, signal: 'SIGSYS', stdout: '', stderr: '' }, /signal=SIGSYS/],
      ['empty stdout on exit 0', { status: 0, signal: null, stdout: '   \n', stderr: '' }, /status=0/],
      ['wrong pid on exit 0', { status: 0, signal: null, stdout: '9999\n', stderr: '' }, /9999/],
    ];
    for (const [label, reply, detailRe] of cases) {
      assert.throws(
        () => requireProcessList({ tool: 'ps', pids: [4242], run: () => reply }),
        (err) => {
          assert.match(err.message, /no result/i, `${label}: mentions no result`);
          assert.match(err.message, /cannot list processes/i, `${label}: mentions cannot list processes`);
          assert.match(err.message, /\/bin\/ps/, `${label}: names /bin/ps`);
          assert.match(err.message, /pid=4242/, `${label}: names target pid`);
          assert.match(err.message, detailRe, `${label}: includes failure detail`);
          return true;
        },
        label,
      );
    }
  });

  test('fails on the second pid when only the first pid succeeds', () => {
    const run = (_cmd, args) => {
      if (args[3] === '100') return { status: 0, signal: null, stdout: '100\n', stderr: '' };
      return { status: 1, signal: null, stdout: '', stderr: 'ps: operation not permitted\n' };
    };
    assert.throws(
      () => requireProcessList({ tool: 'ps', pids: [100, 200], run }),
      /no result.*cannot list processes.*\/bin\/ps.*pid=200.*operation not permitted/i,
    );
  });
});

describe('requireProcessList (tool: pgrep)', () => {
  test('succeeds on both macOS plain-pid output and Linux "<pid> <cmdline>" output', () => {
    for (const [label, stdout] of [
      ['macOS BSD pgrep -a -P', '100\n1234\n5678\n'],
      ['Linux procps-ng pgrep -a -P', '100 /bin/sh\n1234 /usr/bin/node test.js\n'],
    ]) {
      const calls = [];
      const run = (cmd, args, opts) => {
        calls.push({ cmd, args, opts });
        return { status: 0, signal: null, stdout, stderr: '' };
      };
      assert.doesNotThrow(() => requireProcessList({ tool: 'pgrep', pid: 1234, ppid: 99, run }), label);
      assert.deepEqual(calls, [{ cmd: '/usr/bin/pgrep', args: ['-a', '-P', '99'], opts: { encoding: 'utf8' } }], label);
    }
  });

  test('throws clear "no result" error on EPERM, ENOENT, exit 1, exit 2, empty stdout, or missing self-pid (including prefix-only pid)', () => {
    const cases = [
      ['EPERM', { error: errWith('EPERM', 'spawnSync /usr/bin/pgrep EPERM'), status: null, stdout: null, stderr: null }, /EPERM/],
      ['ENOENT', { error: errWith('ENOENT', 'spawnSync /usr/bin/pgrep ENOENT'), status: null, stdout: null, stderr: null }, /ENOENT/],
      ['exit 1 with sysmond stderr', { status: 1, signal: null, stdout: '', stderr: 'pgrep: sysmond service not found\n' }, /sysmond service not found/],
      ['exit 1 empty stderr', { status: 1, signal: null, stdout: '', stderr: '' }, /status=1/],
      ['exit 2', { status: 2, signal: null, stdout: '', stderr: 'pgrep: invalid option\n' }, /status=2/],
      ['empty stdout on exit 0', { status: 0, signal: null, stdout: '', stderr: '' }, /status=0/],
      ['only other pids including prefix 12345', { status: 0, signal: null, stdout: '12345 /usr/bin/node\n9999\n', stderr: '' }, /pid=1234/],
    ];
    for (const [label, reply, detailRe] of cases) {
      assert.throws(
        () => requireProcessList({ tool: 'pgrep', pid: 1234, ppid: 99, run: () => reply }),
        (err) => {
          assert.match(err.message, /no result/i, `${label}: mentions no result`);
          assert.match(err.message, /cannot list processes/i, `${label}: mentions cannot list processes`);
          assert.match(err.message, /\/usr\/bin\/pgrep/, `${label}: names /usr/bin/pgrep`);
          assert.match(err.message, detailRe, `${label}: includes failure detail`);
          return true;
        },
        label,
      );
    }
  });

  test('rejects unknown tool names', () => {
    assert.throws(() => requireProcessList({ tool: 'lsof' }), RangeError);
  });
});

describe('pgrepPids', () => {
  test('returns numeric PIDs on exit 0 and empty array on exit 1 with empty stderr', () => {
    const calls = [];
    const run = (cmd, args, opts) => {
      calls.push({ cmd, args, opts });
      if (args[1] === 'match-me') return { status: 0, signal: null, stdout: '101\n 202 \n', stderr: '' };
      return { status: 1, signal: null, stdout: '', stderr: '  \n' };
    };
    assert.deepEqual(pgrepPids('match-me', { run }), [101, 202]);
    assert.deepEqual(pgrepPids('no-match', { run }), []);
    assert.deepEqual(calls, [
      { cmd: '/usr/bin/pgrep', args: ['-f', 'match-me'], opts: { encoding: 'utf8' } },
      { cmd: '/usr/bin/pgrep', args: ['-f', 'no-match'], opts: { encoding: 'utf8' } },
    ]);
  });

  test('never swallows EPERM, ENOENT, exit 1 with stderr, exit 2, or signal as empty matches', () => {
    const cases = [
      ['EPERM', { error: errWith('EPERM', 'spawnSync /usr/bin/pgrep EPERM'), status: null, stdout: null, stderr: null }, /EPERM/],
      ['ENOENT', { error: errWith('ENOENT', 'spawnSync /usr/bin/pgrep ENOENT'), status: null, stdout: null, stderr: null }, /ENOENT/],
      ['exit 1 with sysmond stderr', { status: 1, signal: null, stdout: '', stderr: 'pgrep: sysmond service not found\n' }, /sysmond service not found/],
      ['exit 2', { status: 2, signal: null, stdout: '', stderr: 'pgrep: syntax error\n' }, /status=2/],
      ['exit 2 empty stderr', { status: 2, signal: null, stdout: '', stderr: '' }, /status=2/],
      ['signal termination', { status: null, signal: 'SIGKILL', stdout: '', stderr: '' }, /signal=SIGKILL/],
    ];
    for (const [label, reply, detailRe] of cases) {
      assert.throws(
        () => pgrepPids('sleep 41.1', { run: () => reply }),
        (err) => {
          assert.match(err.message, /no result/i, `${label}: mentions no result`);
          assert.match(err.message, /cannot list processes/i, `${label}: mentions cannot list processes`);
          assert.match(err.message, /\/usr\/bin\/pgrep/, `${label}: names /usr/bin/pgrep`);
          assert.match(err.message, detailRe, `${label}: includes failure detail`);
          return true;
        },
        label,
      );
    }
  });
});

describe('real-environment smoke check', { skip: process.platform === 'win32' }, () => {
  test('requireProcessList and pgrepPids work against real /bin/ps and /usr/bin/pgrep on POSIX', () => {
    requireProcessList({ tool: 'ps', pids: [process.pid, process.ppid] });
    requireProcessList({ tool: 'pgrep' });
    assert.deepEqual(pgrepPids(`heyfleet-no-such-proc-${process.pid}-999999`), []);
  });
});
