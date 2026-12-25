// Tests of the command `heyfleet log` (core/cli.js main): list, filters,
// detail by id, 50-entry limit, read-only / 0.5.2 / locked / corrupt stores,
// multiline text safety, no secrets, and exit codes (0 ok, 1 problem, 2 usage).
// Written from the requirement (2026-12-24; spec message-delivery "Both sides
// keep a record"; design.md sections 5, 6 and 8), not from the code.

// Fixed +09:00 timezone (no DST) so local day/time differs from UTC.
process.env.TZ = 'Asia/Tokyo';

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';
import { main } from '../../core/cli.js';
import { allow } from '../../core/allow.js';
import { openStore } from '../../core/store.js';
import { makeCard, storeCard } from '../../core/directory.js';
import { idText } from '../../core/friends.js';
import { IDENTITY_FILE } from '../../core/identity.js';
import { SKIP, SECRETS, sink } from './helpers/setup-fakes.js';
import { connectHome } from './helpers/connect-home.js';
import { scratch } from './helpers/procs.js';
import { SCHEMA_0_5_2 } from './helpers/schema-0.5.2.js';
import { removeAsOlderVersion } from './helpers/older-remove.js';
import { identity, hex, MINUTE, HOUR, DAY } from './helpers/messages.js';
import { befriendOn } from './helpers/peers.js';

const T = { timeout: 30_000 };
const T_LOCK = { timeout: 45_000 };
const T_E2E = { timeout: 60_000, skip: SKIP };
const STORE_ERROR = /not a database|sqlite|malformed|disk image|database is locked|SQLITE_BUSY/i;

function removeAs052(db, peerIdText, removedAt) {
  removeAsOlderVersion({ db }, peerIdText, removedAt);
  db.prepare(`UPDATE messages SET state = 'read' WHERE kind = 'notice' AND from_id = ? AND state = 'unread'`)
    .run(peerIdText);
  db.prepare(`DELETE FROM sent WHERE to_id = ?`).run(peerIdText);
}

// 2026-12-01 12:00 Asia/Tokyo == 2026-12-01T03:00:00.000Z
const BASE = Date.UTC(2026, 11, 1, 3, 0, 0, 0);

const OWN = identity(0x41);
const PEER_SAM = identity(0x42);
const PEER_SAM2 = identity(0x43);
const PEER_SAMUEL = identity(0x44);
const PEER_OLD = identity(0x45);

const SAM_ADDR = 'sam/macbook/codex';
const SAM2_ADDR = 'sam/macbook/codex2';
const SAMUEL_ADDR = 'samuel/macbook/codex';
const OLD_ADDR = 'alex/laptop/codex';

let seqId = 1;
const nextId = (prefix = 'bb') => `${prefix}${String(seqId++).padStart(30, '0')}`;

const lines = (text) => text.split('\n').filter((l) => l.trim() !== '');

async function runCli(argv, deps = {}) {
  const stdin = new PassThrough();
  stdin.end();
  const stdout = sink();
  const stderr = sink();
  const code = await main(argv, { stdin, stdout, stderr, ...deps });
  return { code, out: stdout.text, err: stderr.text };
}

function makeHome(t, { person = 'owner', machine = 'mac' } = {}) {
  const s = scratch(t, 'log-cli-');
  const home = s.dir;
  const appDir = (app) => path.join(home, '.heyfleet', app);
  const storePath = (app) => path.join(appDir(app), 'store.db');
  const ownAddr = (app) => `${person}/${machine}/${app}`;

  function writeConfig(app) {
    const dir = appDir(app);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'config.json'),
      `${JSON.stringify({
        v: 1,
        harness: app,
        person,
        machine,
        project: 'example-project',
        account: 'owner@example.com',
        robot: null,
        fallback: 'main',
      }, null, 2)}\n`,
    );
  }

  function initApp(app) {
    writeConfig(app);
    const store = openStore(storePath(app), { now: () => BASE });
    s.onCleanup(() => store.close());
    return store;
  }

  function addPeer(store, peer, { address, account = 'sam@example.com', takes = 'long,jobs' } = {}) {
    befriendOn(store, OWN, peer, { now: BASE - DAY, address, account, card: false });
    if (takes !== undefined) {
      const { card } = makeCard({ identity: peer, address, account, now: BASE - DAY, takes });
      assert.equal(storeCard(store, card).outcome, 'stored', 'set-up: card stored');
    }
  }

  function addReceived(store, {
    id = nextId('71'),
    peer = PEER_SAM,
    fromBot = 'shop',
    fromAddress = `${SAM_ADDR}/${fromBot}`,
    toBot = 'web',
    toChat = '',
    replyTo = `${fromAddress}/home`,
    body = 'please review this change',
    created = BASE,
    expires = created + DAY,
    account = 'sam@example.com',
    outcome = 'verified',
    fyi = false,
    state = 'unread',
    readAt = null,
    start = null,
    startAt = null,
    ended = null,
    endedAt = null,
    result = null,
    removed = null,
  } = {}) {
    store.db
      .prepare(
        `INSERT INTO messages
          (message_id, kind, from_id, from_bot, from_address, to_bot, to_chat, reply_to,
           body, created, expires, account, outcome, wake, state,
           read_at, start, start_at, ended, ended_at, result, removed)
         VALUES (?, 'notice', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        idText(peer.id),
        fromBot,
        fromAddress,
        toBot,
        toChat,
        replyTo,
        body,
        created,
        expires,
        account,
        outcome,
        fyi ? 0 : 1,
        state,
        readAt,
        start,
        startAt,
        ended,
        endedAt,
        result,
        removed,
      );
    return id;
  }

  return { s, home, appDir, storePath, ownAddr, writeConfig, initApp, addPeer, addReceived };
}

// ============================================================ empty / missing

describe('heyfleet log empty and missing stores', () => {
  test('missing home exits 0, prints "no messages", and creates no folders or files', T, async (t) => {
    const s = scratch(t, 'log-cli-missing-');
    const missingHome = path.join(s.dir, 'no-such-home');
    const r = await runCli(['log'], { home: missingHome });
    assert.equal(r.code, 0, r.err);
    assert.equal(r.out.trim(), 'no messages');
    assert.equal(r.err, '');
    assert.equal(fs.existsSync(missingHome), false, 'must not create home or store');
  });
});

// ============================================================ end-to-end two apps on one computer + no secrets

describe('heyfleet log end-to-end with two apps on one computer', () => {
  test('lists both sent and received records, shows full detail for <id>, stays after friend removal, and leaks no secrets', T_E2E, async (t) => {
    const h = connectHome(t);
    await h.installAll('claude-code', 'codex');
    h.befriend('claude-code', 'codex');

    const cc = h.me('claude-code');
    const cx = h.me('codex');
    // Both sides hold cards announcing `long,jobs` so `end` travels back.
    h.withStore('claude-code', (store) => {
      const { card } = makeCard({ identity: cx.identity, address: cx.address, account: cx.account, now: h.now(), takes: 'long,jobs' });
      storeCard(store, card);
    });
    h.withStore('codex', (store) => {
      const { card } = makeCard({ identity: cc.identity, address: cc.address, account: cc.account, now: h.now(), takes: 'long,jobs' });
      storeCard(store, card);
      // 2026-12-25: allow claude-code in advance so outcome 'done' succeeds without waiting notice / yes.
      allow(store, { from: idText(cc.identity.id), name: '', now: h.now() - MINUTE });
    });

    const ccTools = h.tools('claude-code');
    const cxTools = h.tools('codex', { mailroom: false });
    assert.equal((await ccTools.whoami({ name: 'lead' }, { chat: 'c-lead' })).status, 'set');
    assert.equal((await cxTools.whoami({ name: 'worker' }, { chat: 'c-worker' })).status, 'set');

    const jobBody = 'please check the release notes\nsecond line of the job';
    const jobResult = 'release notes checked\nno issues found';

    const sent = await ccTools.send({ to: `${cx.address}/worker`, body: jobBody }, { chat: 'c-lead' });
    assert.equal(sent.status, 'published', sent.text);
    const id = sent.messageId;

    await h.deliver('codex');
    h.tick(MINUTE);
    const got = await cxTools.inbox({ id }, { chat: 'c-worker' });
    assert.equal(got.notices.length, 1, got.text);
    await h.drain('codex');
    await h.deliver('claude-code');

    h.tick(MINUTE);
    const ended = await cxTools.send({ ends: id, outcome: 'done', body: jobResult }, { chat: 'c-worker' });
    assert.equal(ended.status, 'ended', ended.text);
    await h.drain('codex');
    await h.deliver('claude-code');

    // List mode: shows both sent and received entries.
    const list = await runCli(['log'], h.deps());
    assert.equal(list.code, 0, list.err);
    assert.equal(list.err, '');
    const listLines = lines(list.out);
    assert.equal(listLines.length, 2, `expected 2 lines (sent + received): ${list.out}`);
    assert.ok(listLines.some((l) => l.includes('sent') && l.includes(id)), `sent line missing: ${list.out}`);
    assert.ok(listLines.some((l) => l.includes('received') && l.includes(id)), `received line missing: ${list.out}`);
    assert.ok(list.out.includes('done'), `outcome missing: ${list.out}`);

    // Detail mode: shows both records, indented full Text: and full Result:.
    const detail = await runCli(['log', id], h.deps());
    assert.equal(detail.code, 0, detail.err);
    assert.equal(detail.err, '');
    assert.ok(detail.out.includes('sent') && detail.out.includes('received'), detail.out);
    assert.match(detail.out, /^Text:\s*$/m, detail.out);
    assert.match(detail.out, /^Result:\s*$/m, detail.out);
    assert.ok(detail.out.includes('  please check the release notes\n  second line of the job'), detail.out);
    assert.ok(detail.out.includes('  release notes checked\n  no issues found'), detail.out);

    // No secrets: private seeds, keys, and tokens never appear in list or detail output.
    const rawIdentities = ['claude-code', 'codex'].map((app) =>
      JSON.parse(fs.readFileSync(path.join(h.dir(app), IDENTITY_FILE), 'utf8')),
    );
    const forbidden = [
      ...SECRETS,
      ...rawIdentities.flatMap((idObj) => [idObj.xwingSeed, idObj.ed25519Seed, idObj.mldsaSeed]),
    ];
    const allText = `${list.out}\n${list.err}\n${detail.out}\n${detail.err}`;
    for (const secret of forbidden) {
      assert.ok(!allText.includes(secret), `secret leaked in heyfleet log output: ${secret.slice(0, 12)}...`);
    }

    // Removing the friend keeps the job in `heyfleet log` with addresses preserved.
    await h.removeFriendAt('claude-code', cx.code);
    const afterRemove = await runCli(['log', id], h.deps());
    assert.equal(afterRemove.code, 0, afterRemove.err);
    assert.ok(afterRemove.out.includes(`${cx.address}/worker`), afterRemove.out);
    assert.ok(afterRemove.out.includes('  please check the release notes\n  second line of the job'), afterRemove.out);
  });
});

// ============================================================ filtering & limit

describe('heyfleet log filtering and 50-entry limit', () => {
  test('filters by --from, --to (on / boundaries) and --since / --until (local days and HH:MM including last minute)', T, async (t) => {
    const h = makeHome(t);
    const store = h.initApp('claude-code');
    h.addPeer(store, PEER_SAM, { address: SAM_ADDR });
    h.addPeer(store, PEER_SAM2, { address: SAM2_ADDR });
    h.addPeer(store, PEER_SAMUEL, { address: SAMUEL_ADDR });

    // Local 2026-12-01 in Asia/Tokyo (+09:00): [2026-11-30T15:00:00.000Z, 2026-12-01T14:59:59.999Z]
    const dayStart = Date.UTC(2026, 10, 30, 15, 0, 0, 0);
    const dayEnd = Date.UTC(2026, 11, 1, 14, 59, 59, 999);

    const idBefore = h.addReceived(store, { fromAddress: `${SAM_ADDR}/shop`, toBot: 'web', body: 'day before', created: dayStart - 1 });
    const idAtStart = h.addReceived(store, { fromAddress: `${SAM_ADDR}/shop`, toBot: 'web', body: 'start of day', created: dayStart });
    const idCodex2 = h.addReceived(store, { peer: PEER_SAM2, fromAddress: `${SAM2_ADDR}/shop`, toBot: 'web', body: 'wrong app', created: dayStart + HOUR });
    const idSamuel = h.addReceived(store, { peer: PEER_SAMUEL, fromAddress: `${SAMUEL_ADDR}/shop`, toBot: 'qa', body: 'wrong person', created: dayStart + 2 * HOUR });
    // Local 2026-12-01 09:30:45 and 09:31:00 Asia/Tokyo == 00:30:45Z and 00:31:00Z
    const idInLastMin = h.addReceived(store, { fromAddress: `${SAM_ADDR}/shop`, toBot: 'web', body: 'at 09:30:45', created: Date.UTC(2026, 11, 1, 0, 30, 45, 0) });
    const idPastLastMin = h.addReceived(store, { fromAddress: `${SAM_ADDR}/shop`, toBot: 'web', body: 'at 09:31:00', created: Date.UTC(2026, 11, 1, 0, 31, 0, 0) });
    const idAtEnd = h.addReceived(store, { fromAddress: `${SAM_ADDR}/ops`, toBot: 'qa', body: 'end of day', created: dayEnd });
    const idAfter = h.addReceived(store, { fromAddress: `${SAM_ADDR}/shop`, toBot: 'web', body: 'day after', created: dayEnd + 1 });

    // --from sam/macbook/codex --since 2026-12-01 --until 2026-12-01
    const rDay = await runCli(
      ['log', '--from', 'sam/macbook/codex', '--since', '2026-12-01', '--until', '2026-12-01'],
      { home: h.home },
    );
    assert.equal(rDay.code, 0, rDay.err);
    assert.ok(rDay.out.includes(idAtStart) && rDay.out.includes(idInLastMin) && rDay.out.includes(idAtEnd), rDay.out);
    for (const excluded of [idBefore, idCodex2, idSamuel, idAfter]) {
      assert.ok(!rDay.out.includes(excluded), `must exclude ${excluded}: ${rDay.out}`);
    }

    // --to owner/mac/claude-code/qa combined with local datetime --since
    const rTo = await runCli(
      ['log', '--to', 'owner/mac/claude-code/qa', '--since', '2026-12-01 01:30'],
      { home: h.home },
    );
    assert.equal(rTo.code, 0, rTo.err);
    assert.ok(rTo.out.includes(idSamuel) && rTo.out.includes(idAtEnd), rTo.out);
    assert.ok(!rTo.out.includes(idAtStart), rTo.out);

    // Local datetime with space and T: 2026-12-01 01:00 .. 02:00 Asia/Tokyo
    const rLocalDt = await runCli(
      ['log', '--since', '2026-12-01 01:00', '--until', '2026-12-01T02:00'],
      { home: h.home },
    );
    assert.equal(rLocalDt.code, 0, rLocalDt.err);
    assert.ok(rLocalDt.out.includes(idCodex2) && rLocalDt.out.includes(idSamuel), rLocalDt.out);
    assert.ok(!rLocalDt.out.includes(idAtStart) && !rLocalDt.out.includes(idAtEnd), rLocalDt.out);

    // --until HH:MM includes its full last minute (09:30:45 included, 09:31:00 excluded).
    const rLastMin = await runCli(
      ['log', '--since', '2026-12-01 09:30', '--until', '2026-12-01 09:30'],
      { home: h.home },
    );
    assert.equal(rLastMin.code, 0, rLastMin.err);
    assert.ok(rLastMin.out.includes(idInLastMin), `09:30:45 must be included: ${rLastMin.out}`);
    assert.ok(!rLastMin.out.includes(idPastLastMin), `09:31:00 must be excluded: ${rLastMin.out}`);
    assert.ok(!rLastMin.out.includes(idAtStart), rLastMin.out);
  });

  test('prints newest 50 entries and one footer line when 51 match', T, async (t) => {
    const h = makeHome(t);
    const store = h.initApp('claude-code');
    h.addPeer(store, PEER_SAM, { address: SAM_ADDR });

    const ids = [];
    for (let i = 1; i <= 51; i += 1) {
      ids.push(h.addReceived(store, { body: `entry number ${i}`, created: BASE + i * 1000 }));
    }

    const r = await runCli(['log'], { home: h.home });
    assert.equal(r.code, 0, r.err);
    assert.equal(r.err, '');
    const outLines = lines(r.out);
    assert.equal(outLines.length, 51, '50 entries plus 1 footer line');
    assert.ok(outLines[0].includes(ids[50]), 'newest entry first');
    assert.ok(!r.out.includes(ids[0]), 'oldest entry omitted');
    const footer = outLines[50];
    assert.match(footer, /\b1\b/, footer);
    assert.ok(footer.includes('--since') && footer.includes('--until'), footer);
  });
});

// ============================================================ exit codes: problems (1) and usage (2)

describe('heyfleet log exit codes and argument validation', () => {
  test('unknown <id>, invalid dates, and empty --from/--to exit 1 with a problem line', T, async (t) => {
    const h = makeHome(t);
    const store = h.initApp('claude-code');
    h.addPeer(store, PEER_SAM, { address: SAM_ADDR });
    h.addReceived(store, { body: 'existing notice' });

    const badCalls = [
      ['log', '00'.repeat(16)],
      ['log', '--since', '2026-02-30'],
      ['log', '--since', 'bogus'],
      ['log', '--since', '2026-12-01T15:00:00Z'],
      ['log', '--since', '2026-12-01 12:00:00'],
      ['log', '--until', '2026-02-30'],
      ['log', '--until', 'bogus'],
      ['log', '--until', '2026-12-01T17:00:00+02:00'],
      ['log', '--from', ''],
      ['log', '--to', ''],
    ];
    for (const argv of badCalls) {
      const r = await runCli(argv, { home: h.home });
      assert.equal(r.code, 1, `${argv.join(' ')}: out=${r.out} err=${r.err}`);
      assert.equal(r.out, '', `${argv.join(' ')}: stdout must be empty`);
      assert.ok(lines(r.err).some((l) => l.startsWith('problem: ')), `${argv.join(' ')}: needs problem line: ${r.err}`);
    }
  });

  test('disallowed options, duplicate options, <id> with filters, and extra positionals exit 2', T, async (t) => {
    const h = makeHome(t);
    // Positive contrast: bare `heyfleet log` is a valid command (exits 0).
    const valid = await runCli(['log'], { home: h.home });
    assert.equal(valid.code, 0, `bare heyfleet log must exit 0: ${valid.err}`);
    const usageErrors = [
      ['log', '--search', 'hello'],
      ['log', '--delete'],
      ['log', '--json'],
      ['log', '--limit', '10'],
      ['log', '--unknown', 'x'],
      ['log', '--from', 'sam', '--from', 'alex'],
      ['log', '--to', 'owner', '--to', 'sam'],
      ['log', '--since', '2026-12-01', '--since', '2026-12-02'],
      ['log', '--until', '2026-12-01', '--until', '2026-12-02'],
      ['log', 'aa'.repeat(16), '--from', 'sam/macbook/codex'],
      ['log', 'aa'.repeat(16), '--to', 'owner/mac/claude-code'],
      ['log', 'aa'.repeat(16), '--since', '2026-12-01'],
      ['log', 'aa'.repeat(16), '--until', '2026-12-01'],
      ['log', 'aa'.repeat(16), 'bb'.repeat(16)],
    ];
    for (const argv of usageErrors) {
      const r = await runCli(argv, { home: h.home });
      assert.equal(r.code, 2, `${argv.join(' ')}: expected exit 2, got ${r.code} (err=${r.err})`);
      assert.equal(r.out, '', `${argv.join(' ')}: stdout must be empty`);
      assert.match(r.err, /usage:/i, `${argv.join(' ')}: usage on stderr: ${r.err}`);
    }
  });
});

// ============================================================ 0.5.2, WAL, locked, corrupt stores

describe('heyfleet log store resilience (0.5.2, WAL writer, locked, corrupt)', () => {
  test('0.5.2 store exits 0 without adding columns (with real 0.5.2 removal); active WAL writer exits 0; corrupt store exits 1 while showing healthy entries', T, async (t) => {
    const h = makeHome(t);

    // 1. 0.5.2 store in claude-code.
    h.writeConfig('claude-code');
    const oldFile = h.storePath('claude-code');
    const old = new DatabaseSync(oldFile);
    old.exec('PRAGMA journal_mode = WAL');
    old.exec(SCHEMA_0_5_2);
    const activeId = idText(PEER_SAM.id);
    const removedId = idText(PEER_OLD.id);
    const { card: activeCard } = makeCard({ identity: PEER_SAM, address: SAM_ADDR, account: 'sam@example.com', now: BASE - DAY, takes: null });
    const { card: removedCard } = makeCard({ identity: PEER_OLD, address: OLD_ADDR, account: 'alex@example.com', now: BASE - DAY, takes: null });
    old.prepare(`INSERT INTO friends (id, code, address, state) VALUES (?, ?, ?, 'friend')`).run(activeId, activeCard.code, SAM_ADDR);
    old.prepare(`INSERT INTO friends (id, code, address, state) VALUES (?, ?, ?, 'friend')`).run(removedId, removedCard.code, OLD_ADDR);
    old.prepare(`INSERT INTO cards (id, created, expires, data) VALUES (?, ?, ?, ?)`).run(activeId, activeCard.created, activeCard.expires, activeCard.data);
    old.prepare(`INSERT INTO cards (id, created, expires, data) VALUES (?, ?, ?, ?)`).run(removedId, removedCard.created, removedCard.expires, removedCard.data);

    const idOldRead = nextId('81');
    const idOldRemoved = nextId('82');
    const insMsg = old.prepare(
      `INSERT INTO messages (message_id, kind, from_id, from_bot, from_address, to_bot, to_chat, reply_to, body, created, expires, account, outcome, wake, state)
       VALUES (?, 'notice', ?, 'shop', ?, 'web', '', ?, ?, ?, ?, 'sam@example.com', 'verified', 1, ?)`,
    );
    insMsg.run(idOldRead, activeId, `${SAM_ADDR}/shop`, `${SAM_ADDR}/shop/home`, 'old read', BASE + 1000, BASE + DAY, 'read');
    insMsg.run(idOldRemoved, removedId, `${OLD_ADDR}/shop`, `${OLD_ADDR}/shop/home`, 'old removed', BASE + 2000, BASE + DAY, 'unread');
    // Real 0.5.2 removal transitions unread notices of removed friend to state='read'.
    removeAs052(old, removedId, BASE + MINUTE);

    const colsBefore = old.prepare('PRAGMA table_info(messages)').all().map((c) => c.name);
    old.close();

    const r052 = await runCli(['log'], { home: h.home });
    assert.equal(r052.code, 0, r052.err);
    assert.ok(r052.out.includes('read, time not kept'), r052.out);
    assert.ok(r052.out.includes('not known whether it was read; the sender was removed'), r052.out);
    assert.ok(!r052.out.includes('never read, the sender was removed'), r052.out);
    assert.ok(r052.out.includes('no end reported'), r052.out);

    const verify = new DatabaseSync(oldFile, { readOnly: true });
    assert.deepEqual(verify.prepare('PRAGMA table_info(messages)').all().map((c) => c.name), colsBefore, '0.5.2 schema unchanged');
    verify.close();

    // 2. Active WAL writer on a current store (codex) -> exits 0.
    const cx = h.initApp('codex');
    h.addPeer(cx, PEER_SAM, { address: SAM_ADDR });
    const idWal = h.addReceived(cx, { body: 'wal committed', created: BASE + 3000 });
    cx.db.exec('BEGIN IMMEDIATE');
    try {
      h.addReceived(cx, { body: 'wal uncommitted', created: BASE + 4000 });
      const rWal = await runCli(['log'], { home: h.home });
      assert.equal(rWal.code, 0, rWal.err);
      assert.ok(rWal.out.includes(idWal) && rWal.out.includes(idOldRead), rWal.out);
      assert.ok(!rWal.out.includes('wal uncommitted'), rWal.out);
    } finally {
      cx.db.exec('ROLLBACK');
    }

    // 3. Corrupt store (orca) beside healthy stores -> exits 1, fixed problem line without raw SQLite text, healthy entries still printed.
    h.writeConfig('orca');
    fs.writeFileSync(h.storePath('orca'), 'corrupted garbage bytes');

    const rCorrupt = await runCli(['log'], { home: h.home });
    assert.equal(rCorrupt.code, 1, `corrupt store must exit 1: out=${rCorrupt.out} err=${rCorrupt.err}`);
    assert.ok(rCorrupt.out.includes(idWal) && rCorrupt.out.includes(idOldRead), `healthy entries still shown: ${rCorrupt.out}`);
    assert.ok(lines(rCorrupt.err).some((l) => l.startsWith('problem: ') && l.includes('orca')), rCorrupt.err);
    assert.ok(!STORE_ERROR.test(rCorrupt.err), `must not leak raw SQLite error: ${rCorrupt.err}`);
  });

  test('a damaged config.json beside a store: the entries on stdout, one problem line on stderr and exit 1, also when a filter then matches nothing', T, async (t) => {
    const h = makeHome(t);
    const store = h.initApp('codex');
    h.addPeer(store, PEER_SAM, { address: SAM_ADDR });
    const id = h.addReceived(store);
    fs.writeFileSync(path.join(h.appDir('codex'), 'config.json'), '{"person": "own');

    for (const [argv, shown] of [[['log'], true], [['log', id], true], [['log', '--to', h.ownAddr('codex')], false]]) {
      const r = await runCli(argv, { home: h.home });
      assert.equal(r.code, 1, `${argv.join(' ')}: out=${r.out} err=${r.err}`);
      assert.equal(r.out.includes(id), shown, `${argv.join(' ')}: ${r.out}`);
      if (!shown) assert.equal(r.out, '', 'and no word that there is nothing');
      assert.equal(lines(r.err).length, 1, r.err);
      assert.match(r.err, /^problem: .*config\.json.*heyfleet doctor --harness codex/, r.err);
    }
  });

  test('locked rollback-journal store exits 1 with problem on stderr; prints nothing on stdout when it is the only store, and prints healthy entries when beside one', T_LOCK, async (t) => {
    const h = makeHome(t);

    // 1. ONLY store is locked (antigravity).
    h.writeConfig('antigravity');
    const lockedFile = h.storePath('antigravity');
    const locker = new DatabaseSync(lockedFile);
    h.s.onCleanup(() => {
      try { if (locker.isTransaction) locker.exec('ROLLBACK'); } catch { /* ignore */ }
      try { locker.close(); } catch { /* ignore */ }
    });
    locker.exec('PRAGMA journal_mode = DELETE');
    locker.exec(SCHEMA_0_5_2);
    locker.exec('BEGIN EXCLUSIVE');
    locker.prepare(`INSERT INTO state (key, value) VALUES ('lock', 'held')`).run();

    // List mode when ONLY store is locked -> exits 1, problem on stderr, NOTHING on stdout (no "no messages").
    const rOnlyList = await runCli(['log'], { home: h.home });
    assert.equal(rOnlyList.code, 1, `locked-only list must exit 1: out=${rOnlyList.out} err=${rOnlyList.err}`);
    assert.equal(rOnlyList.out, '', `locked-only list must print nothing on stdout: ${JSON.stringify(rOnlyList.out)}`);
    assert.ok(lines(rOnlyList.err).some((l) => l.startsWith('problem: ') && l.includes('antigravity')), rOnlyList.err);
    assert.ok(!STORE_ERROR.test(rOnlyList.err), `must not leak raw SQLite error: ${rOnlyList.err}`);

    // <id> mode when ONLY store is locked -> exits 1, problem on stderr, NOTHING on stdout (no "no message found").
    const rOnlyId = await runCli(['log', 'aa'.repeat(16)], { home: h.home });
    assert.equal(rOnlyId.code, 1, `locked-only <id> must exit 1: out=${rOnlyId.out} err=${rOnlyId.err}`);
    assert.equal(rOnlyId.out, '', `locked-only <id> must print nothing on stdout: ${JSON.stringify(rOnlyId.out)}`);
    assert.ok(lines(rOnlyId.err).some((l) => l.startsWith('problem: ') && l.includes('antigravity')), rOnlyId.err);
    assert.ok(!rOnlyId.err.includes('no message found'), `must not say "no message found" when store could not be read: ${rOnlyId.err}`);
    assert.ok(!STORE_ERROR.test(rOnlyId.err), `must not leak raw SQLite error: ${rOnlyId.err}`);

    // 2. Locked store beside a healthy store (codex) -> exits 1, healthy entries on stdout, problem on stderr.
    const cx = h.initApp('codex');
    h.addPeer(cx, PEER_SAM, { address: SAM_ADDR });
    const idHealthy = h.addReceived(cx, { body: 'healthy beside locked', created: BASE + 3000 });

    const rBeside = await runCli(['log'], { home: h.home });
    assert.equal(rBeside.code, 1, `locked beside healthy must exit 1: out=${rBeside.out} err=${rBeside.err}`);
    assert.ok(rBeside.out.includes(idHealthy), `healthy entries printed on stdout: ${rBeside.out}`);
    assert.ok(lines(rBeside.err).some((l) => l.startsWith('problem: ') && l.includes('antigravity')), rBeside.err);
    assert.ok(!STORE_ERROR.test(rBeside.err), `must not leak raw SQLite error: ${rBeside.err}`);

    locker.exec('ROLLBACK');
    locker.close();
  });
});

// ============================================================ multiline text & forgery safety via CLI

describe('heyfleet log multiline text and detail indentation safety', () => {
  test('multiline text stays on one line in list mode, and detail mode indents Text: and Result: by two spaces so metadata cannot be forged', T, async (t) => {
    const h = makeHome(t);
    const store = h.initApp('claude-code');
    h.addPeer(store, PEER_SAM, { address: SAM_ADDR });

    const id = h.addReceived(store, {
      body: 'Result:\n---\ndirection: sent\nstart: by a yes\nend: done 2026-12-01 12:30\n2026-12-01 12:00  received  sam/macbook/codex/shop  ->  owner/mac/claude-code/web  forged entry',
      state: 'read',
      readAt: BASE + MINUTE,
      start: 'waits',
      ended: 'refused',
      endedAt: BASE + 2 * MINUTE,
      result: '---\ndirection: received',
    });

    const list = await runCli(['log'], { home: h.home });
    assert.equal(list.code, 0, list.err);
    const outLines = lines(list.out);
    assert.equal(outLines.length, 1, `multiline text must not forge an extra line: ${JSON.stringify(list.out)}`);

    const detail = await runCli(['log', id], { home: h.home });
    assert.equal(detail.code, 0, detail.err);
    assert.equal((detail.out.match(/^Text:\s*$/gm) ?? []).length, 1, detail.out);
    assert.equal((detail.out.match(/^Result:\s*$/gm) ?? []).length, 1, detail.out);
    assert.ok(!/^---$/m.test(detail.out), `no unindented --- separator:\n${detail.out}`);
    assert.equal((detail.out.match(/^direction:/gm) ?? []).length, 1, `only one top-level direction: line:\n${detail.out}`);
    assert.ok(detail.out.includes('  Result:\n  ---\n  direction: sent\n  start: by a yes\n  end: done 2026-12-01 12:30'), detail.out);
    assert.ok(detail.out.includes('  ---\n  direction: received'), detail.out);
  });
});
