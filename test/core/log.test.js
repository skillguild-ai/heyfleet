// Tests of core/log.js: reading and formatting the message log across all apps
// on this computer (issue 42; spec message-delivery "Both sides keep a record";
// design.md sections 5, 6 and 8).
// Written from the requirement and public interface only.

// Fixed +09:00 timezone (no DST) so local day/time differs from UTC.
process.env.TZ = 'Asia/Tokyo';

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  DEFAULT_LIMIT,
  parseDate,
  readLog,
  formatEntryLine,
  formatEntryDetail,
  formatLogList,
} from '../../core/log.js';
import { openStore } from '../../core/store.js';
import { makeCard, storeCard } from '../../core/directory.js';
import { idText, removeFriend } from '../../core/friends.js';
import { scratch } from './helpers/procs.js';
import { SCHEMA_0_5_2 } from './helpers/schema-0.5.2.js';
import { removeAsOlderVersion } from './helpers/older-remove.js';
import { identity, hex, MINUTE, HOUR, DAY } from './helpers/messages.js';
import { befriendOn } from './helpers/peers.js';

const T = { timeout: 30_000 };
const APPS = ['claude-code', 'codex', 'orca', 'antigravity', 'copilot'];
const STORE_ERROR = /not a database|sqlite|malformed|disk image/i;
// Any control char (C0, DEL, C1), line/paragraph separator, or BiDi override/isolate.
const ANY_CONTROL = /[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;
// Any control char EXCEPT \n (permitted in detail mode for multiline text/result).
const BAD_DETAIL_CONTROL = /[\x00-\x09\x0b-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;

// 2026-12-01 12:00 Asia/Tokyo == 2026-12-01T03:00:00.000Z
const BASE = Date.UTC(2026, 11, 1, 3, 0, 0, 0);

const OWN = identity(0x01);
const PEER_SAM = identity(0x02);
const PEER_SAM2 = identity(0x03);
const PEER_SAMUEL = identity(0x04);
const PEER_OLD = identity(0x05);

const SAM_ADDR = 'sam/macbook/codex';
const SAM2_ADDR = 'sam/macbook/codex2';
const SAMUEL_ADDR = 'samuel/macbook/codex';
const OLD_ADDR = 'alex/laptop/codex';

let seqId = 1;
const nextId = (prefix = 'aa') => `${prefix}${String(seqId++).padStart(30, '0')}`;

// Creates a temporary home directory with helpers to set up apps, friends,
// cards, received notices, and sent notices in real stores.
function makeHome(t, { person = 'owner', machine = 'mac' } = {}) {
  const s = scratch(t, 'log-');
  const home = s.dir;
  const appDir = (app) => path.join(home, '.heyfleet', app);
  const storePath = (app) => path.join(appDir(app), 'store.db');
  const ownAddr = (app) => `${person}/${machine}/${app}`;

  function writeConfig(app, extra = {}) {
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
        ...extra,
      }, null, 2)}\n`,
    );
  }

  function initApp(app, { now = BASE } = {}) {
    writeConfig(app);
    const store = openStore(storePath(app), { now: () => now });
    s.onCleanup(() => store.close());
    return store;
  }

  function addPeer(store, peer, { address, account = 'sam@example.com', now = BASE - DAY, takes = 'long,jobs' } = {}) {
    befriendOn(store, OWN, peer, { now, address, account, card: false });
    if (takes !== undefined) {
      const { card } = makeCard({ identity: peer, address, account, now, takes });
      assert.equal(storeCard(store, card).outcome, 'stored', 'set-up: card stored');
    }
  }

  function addReceived(store, {
    id = nextId('11'),
    kind = 'notice',
    peer = PEER_SAM,
    fromBot = 'shop',
    fromAddress = `${SAM_ADDR}/${fromBot}`,
    toBot = 'web',
    toChat = '',
    replyTo = `${fromAddress}/home`,
    body = 'please review the changes',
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
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        kind,
        peer ? idText(peer.id) : null,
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

  function addSent(store, {
    id = nextId('22'),
    requestId = `req-${id}`,
    peer = PEER_SAM,
    fromBot = 'web',
    toBot = 'shop',
    toChat = '',
    replyTo = `${ownAddr('claude-code')}/${fromBot}/home`,
    fyi = false,
    body = 'please check the report',
    created = BASE,
    expires = created + DAY,
    outboxStatus = 'done',
    outboxResult = { status: 'published' },
    sentRow = !fyi,
    sentState = 'waiting',
    tellBot = fromBot,
    tellChat = 'home',
    due = null,
    readAt = null,
    start = null,
    startAt = null,
    ended = null,
    endedAt = null,
    result = null,
    removed = null,
    extraOutbox = [],
  } = {}) {
    const payload = {
      messageId: id,
      to: hex(peer.id),
      fromBot,
      toBot,
      toChat,
      replyTo,
      fyi,
      wake: !fyi,
      body,
      created,
      expires,
    };
    const insOutbox = store.db.prepare(
      `INSERT INTO outbox (request_id, kind, payload, status, result, created) VALUES (?, 'notice', ?, ?, ?, ?)`,
    );
    insOutbox.run(
      requestId,
      JSON.stringify(payload),
      outboxStatus,
      outboxResult === null ? null : JSON.stringify(outboxResult),
      created,
    );
    for (const extra of extraOutbox) {
      insOutbox.run(
        extra.requestId,
        JSON.stringify({ ...payload, ...(extra.payload ?? {}) }),
        extra.status ?? 'done',
        extra.result === null ? null : JSON.stringify(extra.result),
        extra.created ?? created + MINUTE,
      );
    }
    if (sentRow) {
      store.db
        .prepare(
          `INSERT INTO sent
            (message_id, request_id, to_id, tell_bot, tell_chat, due, state,
             read_at, start, start_at, ended, ended_at, result, removed)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          requestId,
          idText(peer.id),
          tellBot,
          tellChat,
          due,
          sentState,
          readAt,
          start,
          startAt,
          ended,
          endedAt,
          result,
          removed,
        );
    }
    return id;
  }

  return { s, home, appDir, storePath, ownAddr, writeConfig, initApp, addPeer, addReceived, addSent };
}

// ============================================================ parseDate

describe('parseDate', () => {
  test('date-only YYYY-MM-DD covers the local day (00:00:00.000 start, 23:59:59.999 end)', T, () => {
    // In Asia/Tokyo (+09:00), 2026-12-01 local starts at 2026-11-30T15:00:00.000Z
    // and ends at 2026-12-01T14:59:59.999Z.
    const localStart = Date.UTC(2026, 10, 30, 15, 0, 0, 0);
    const localEnd = Date.UTC(2026, 11, 1, 14, 59, 59, 999);

    assert.equal(parseDate('2026-12-01'), localStart, 'default edge is start');
    assert.equal(parseDate('2026-12-01', 'start'), localStart);
    assert.equal(parseDate('2026-12-01', 'end'), localEnd);
    // Leap day is accepted.
    assert.equal(parseDate('2024-02-29', 'start'), Date.UTC(2024, 1, 28, 15, 0, 0, 0));
  });

  test('accepts local datetime (space and T) and ISO 8601 with Z or timezone offset', T, () => {
    // 2026-12-01 09:30 Asia/Tokyo == 2026-12-01T00:30:00.000Z
    assert.equal(parseDate('2026-12-01 09:30', 'start'), Date.UTC(2026, 11, 1, 0, 30, 0, 0));
    assert.equal(parseDate('2026-12-01T09:30', 'start'), Date.UTC(2026, 11, 1, 0, 30, 0, 0));
    assert.equal(parseDate('2026-12-01T15:00:00Z'), Date.UTC(2026, 11, 1, 15, 0, 0, 0));
    assert.equal(parseDate('2026-12-01T15:00:00.500Z'), Date.UTC(2026, 11, 1, 15, 0, 0, 500));
    assert.equal(parseDate('2026-12-01T17:00:00+02:00'), Date.UTC(2026, 11, 1, 15, 0, 0, 0));
    assert.equal(parseDate('2026-12-01T10:00:00-05:00'), Date.UTC(2026, 11, 1, 15, 0, 0, 0));
  });

  test('rejects invalid calendar dates, out-of-range times, and malformed strings with null', T, () => {
    for (const bad of [
      '2026-02-30',
      '2026-02-29', // non-leap year
      '2026-04-31',
      '2026-13-01',
      '2026-00-10',
      '2026-12-00',
      '2026-12-01 25:00',
      '2026-12-01 12:60',
      'bogus',
      '',
      '   ',
      '12/01/2026',
      null,
      undefined,
    ]) {
      assert.equal(parseDate(bad), null, `expected null for ${JSON.stringify(bad)}`);
      assert.equal(parseDate(bad, 'end'), null, `expected null (end) for ${JSON.stringify(bad)}`);
    }
  });
});

// ============================================================ aggregation, order, limit

describe('readLog aggregation, ordering, and 50-entry limit', () => {
  test('reads all five apps newest first and excludes internal report and end rows', T, (t) => {
    const h = makeHome(t);
    const expectedIds = [];
    APPS.forEach((app, i) => {
      const store = h.initApp(app);
      h.addPeer(store, PEER_SAM, { address: SAM_ADDR });
      const created = BASE + i * MINUTE;
      const id = i % 2 === 0
        ? h.addReceived(store, { fromAddress: `${SAM_ADDR}/shop`, toBot: 'web', body: `msg in ${app}`, created })
        : h.addSent(store, { fromBot: 'web', toBot: 'shop', replyTo: `${h.ownAddr(app)}/web/home`, body: `msg in ${app}`, created });
      expectedIds.push({ id, app, created, direction: i % 2 === 0 ? 'received' : 'sent' });
      // Internal report and end notification rows in messages must NOT show up as log entries.
      h.addReceived(store, {
        id: `report-${id}`,
        kind: 'report',
        peer: null,
        fromBot: null,
        fromAddress: null,
        body: 'nobody read it',
        created: created + 1000,
      });
      h.addReceived(store, {
        id: `end-${id}`,
        kind: 'end',
        body: 'job finished',
        created: created + 2000,
        ended: 'done',
      });
    });

    const out = readLog({ home: h.home });
    assert.deepEqual(out.problems, []);
    assert.deepEqual(out.locked, []);
    assert.equal(out.total, 5);
    assert.equal(out.more, 0);
    assert.deepEqual(
      out.entries.map((e) => ({ id: e.id, app: e.app, direction: e.direction, time: e.time })),
      [...expectedIds].reverse().map(({ id, app, direction, created }) => ({ id, app, direction, time: created })),
    );
    // Check that expected fields exist on each returned entry.
    for (const entry of out.entries) {
      for (const field of [
        'id', 'direction', 'app', 'time', 'from', 'to', 'replyTo', 'fyi', 'body',
        'account', 'accountOutcome', 'delivery', 'readState', 'readAt',
        'start', 'startAt', 'ended', 'endedAt', 'result', 'removed', 'peerTakesJobs',
      ]) {
        assert.ok(Object.hasOwn(entry, field), `entry has field ${field}`);
      }
    }
  });

  test('DEFAULT_LIMIT is 50; handles 0, 49, 50, and 51 entries with footer when >50 match', T, (t) => {
    assert.equal(DEFAULT_LIMIT, 50);
    assert.equal(formatLogList({ entries: [], more: 0 }), 'no messages');

    const h = makeHome(t);
    const store = h.initApp('claude-code');
    h.addPeer(store, PEER_SAM, { address: SAM_ADDR });

    const ids = [];
    for (let i = 1; i <= 49; i += 1) {
      ids.push(h.addReceived(store, { body: `item ${i}`, created: BASE + i * 1000 }));
    }
    const r49 = readLog({ home: h.home });
    assert.equal(r49.entries.length, 49);
    assert.equal(r49.total, 49);
    assert.equal(r49.more, 0);
    const text49 = formatLogList(r49);
    assert.equal(text49.split('\n').length, 49);
    assert.ok(!text49.includes('--since'), 'no footer at 49');

    // Add 50th entry.
    ids.push(h.addReceived(store, { body: 'item 50', created: BASE + 50 * 1000 }));
    const r50 = readLog({ home: h.home });
    assert.equal(r50.entries.length, 50);
    assert.equal(r50.total, 50);
    assert.equal(r50.more, 0);
    const text50 = formatLogList(r50);
    assert.equal(text50.split('\n').length, 50);
    assert.ok(!text50.includes('--since'), 'no footer at 50');

    // Add 51st entry (newest).
    ids.push(h.addReceived(store, { body: 'item 51', created: BASE + 51 * 1000 }));
    const r51 = readLog({ home: h.home });
    assert.equal(r51.entries.length, 50);
    assert.equal(r51.total, 51);
    assert.equal(r51.more, 1);
    assert.equal(r51.entries[0].id, ids[50], 'newest entry is first');
    assert.equal(r51.entries[49].id, ids[1], '50th newest is last');
    assert.ok(!r51.entries.some((e) => e.id === ids[0]), 'oldest entry excluded');

    const lines51 = formatLogList(r51).split('\n');
    assert.equal(lines51.length, 51, '50 entries plus 1 footer line');
    const footer = lines51[50];
    assert.match(footer, /\b1\b/, `footer names count of hidden entries: ${footer}`);
    assert.ok(footer.includes('--since') && footer.includes('--until'), `footer mentions --since and --until: ${footer}`);
  });
});

// ============================================================ filtering

describe('readLog filtering by address and time', () => {
  test('from and to filter on / segment boundaries (right-shortening only)', T, (t) => {
    const h = makeHome(t);
    const store = h.initApp('claude-code');
    h.addPeer(store, PEER_SAM, { address: SAM_ADDR });
    h.addPeer(store, PEER_SAM2, { address: SAM2_ADDR });
    h.addPeer(store, PEER_SAMUEL, { address: SAMUEL_ADDR });

    const idShop = h.addReceived(store, { peer: PEER_SAM, fromBot: 'shop', fromAddress: 'sam/macbook/codex/shop', toBot: 'web', toChat: 'home', created: BASE + 1000 });
    const idOps = h.addReceived(store, { peer: PEER_SAM, fromBot: 'ops', fromAddress: 'sam/macbook/codex/ops', toBot: 'qa', toChat: '', created: BASE + 2000 });
    const idCodex2 = h.addReceived(store, { peer: PEER_SAM2, fromBot: 'shop', fromAddress: 'sam/macbook/codex2/shop', toBot: 'web', created: BASE + 3000 });
    const idSamuel = h.addReceived(store, { peer: PEER_SAMUEL, fromBot: 'shop', fromAddress: 'samuel/macbook/codex/shop', toBot: 'web', created: BASE + 4000 });
    const idSent = h.addSent(store, { peer: PEER_SAM, fromBot: 'web', toBot: 'shop', toChat: 'home', created: BASE + 5000 });
    const idSent2 = h.addSent(store, { peer: PEER_SAM2, fromBot: 'web', toBot: 'shop', created: BASE + 6000 });

    // Segment boundary on --from: sam/macbook/codex matches /shop and /ops, NOT codex2 or samuel.
    assert.deepEqual(
      readLog({ home: h.home, from: 'sam/macbook/codex' }).entries.map((e) => e.id),
      [idOps, idShop],
    );
    // Exact full sender match.
    assert.deepEqual(
      readLog({ home: h.home, from: 'sam/macbook/codex/shop' }).entries.map((e) => e.id),
      [idShop],
    );
    // Single-segment shortening: sam matches sam/... (including codex2), NOT samuel/...
    assert.deepEqual(
      readLog({ home: h.home, from: 'sam' }).entries.map((e) => e.id),
      [idCodex2, idOps, idShop],
    );
    // Segment boundary on --to: sam/macbook/codex matches sent to shop/home, NOT codex2.
    assert.deepEqual(
      readLog({ home: h.home, to: 'sam/macbook/codex' }).entries.map((e) => e.id),
      [idSent],
    );
    // --to matching local receiver with and without chat name.
    assert.deepEqual(
      readLog({ home: h.home, to: 'owner/mac/claude-code/web' }).entries.map((e) => e.id),
      [idSamuel, idCodex2, idShop],
    );
    // Combined --from and --to: intersection only.
    assert.deepEqual(
      readLog({ home: h.home, from: 'sam/macbook/codex', to: 'owner/mac/claude-code/web' }).entries.map((e) => e.id),
      [idShop],
    );
    // Ensure codex2 sent entry is reachable when filtering for codex2 (positive contrast).
    assert.deepEqual(
      readLog({ home: h.home, to: 'sam/macbook/codex2' }).entries.map((e) => e.id),
      [idSent2],
    );
  });

  test('since and until filter inclusively on created time, including local day boundaries', T, (t) => {
    const h = makeHome(t);
    const store = h.initApp('claude-code');
    h.addPeer(store, PEER_SAM, { address: SAM_ADDR });

    const dayStart = parseDate('2026-12-01', 'start');
    const dayEnd = parseDate('2026-12-01', 'end');

    const before = h.addReceived(store, { body: 'before', created: dayStart - 1 });
    const atStart = h.addReceived(store, { body: 'atStart', created: dayStart });
    const middle = h.addReceived(store, { body: 'middle', created: dayStart + 6 * HOUR });
    const atEnd = h.addReceived(store, { body: 'atEnd', created: dayEnd });
    const after = h.addReceived(store, { body: 'after', created: dayEnd + 1 });

    assert.deepEqual(
      readLog({ home: h.home, since: dayStart, until: dayEnd }).entries.map((e) => e.id),
      [atEnd, middle, atStart],
    );
    assert.deepEqual(
      readLog({ home: h.home, since: dayEnd + 1 }).entries.map((e) => e.id),
      [after],
    );
    assert.deepEqual(
      readLog({ home: h.home, until: dayStart - 1 }).entries.map((e) => e.id),
      [before],
    );
  });
});

// ============================================================ detail mode & two local apps

describe('readLog by id and formatEntryDetail', () => {
  test('returns both sent and received records for a local two-app job, formats Text: and Result:, and returns empty for unknown id', T, (t) => {
    const h = makeHome(t);
    const cc = h.initApp('claude-code');
    const cx = h.initApp('codex');
    const cxId = identity(0x20);
    const ccId = identity(0x21);
    h.addPeer(cc, cxId, { address: h.ownAddr('codex') });
    h.addPeer(cx, ccId, { address: h.ownAddr('claude-code') });

    const jobId = nextId('33');
    const body = 'line one of the job\nline two with details';
    const resultText = 'fixed the bug\nall tests green';
    const readAt = BASE + 5 * MINUTE;
    const startAt = BASE + 6 * MINUTE;
    const endedAt = BASE + 20 * MINUTE;

    h.addSent(cc, {
      id: jobId,
      peer: cxId,
      fromBot: 'lead',
      toBot: 'worker',
      replyTo: `${h.ownAddr('claude-code')}/lead/home`,
      body,
      created: BASE,
      sentState: 'read',
      readAt,
      start: 'yes',
      startAt,
      ended: 'done',
      endedAt,
      result: resultText,
    });
    h.addReceived(cx, {
      id: jobId,
      peer: ccId,
      fromBot: 'lead',
      fromAddress: `${h.ownAddr('claude-code')}/lead`,
      toBot: 'worker',
      toChat: 'home',
      replyTo: `${h.ownAddr('claude-code')}/lead/home`,
      body,
      created: BASE,
      state: 'read',
      readAt,
      start: 'yes',
      startAt,
      ended: 'done',
      endedAt,
      result: resultText,
    });

    const openId = h.addReceived(cx, {
      peer: ccId,
      fromBot: 'lead',
      fromAddress: `${h.ownAddr('claude-code')}/lead`,
      toBot: 'worker',
      body: 'still running\nsecond line',
      created: BASE + MINUTE,
      state: 'unread',
    });

    // Lookup by id returns both sides (sent and received).
    const found = readLog({ home: h.home, id: jobId });
    assert.equal(found.total, 2);
    assert.equal(found.more, 0);
    assert.deepEqual(
      found.entries.map((e) => e.direction).sort(),
      ['received', 'sent'],
    );
    for (const entry of found.entries) {
      const detail = formatEntryDetail(entry);
      assert.ok(detail.includes(jobId), `detail includes id: ${detail}`);
      assert.ok(detail.includes(entry.direction), `detail includes direction: ${detail}`);
      assert.ok(detail.includes(entry.from), `detail includes from: ${detail}`);
      assert.ok(detail.includes(entry.to), `detail includes to: ${detail}`);
      assert.match(detail, /^Text:\s*$/m, `plain Text: heading: ${detail}`);
      assert.match(detail, /^Result:\s*$/m, `plain Result: heading: ${detail}`);
      const textIdx = detail.indexOf('Text:');
      const resultIdx = detail.indexOf('Result:');
      assert.ok(textIdx < resultIdx, 'Text: precedes Result:');
      assert.ok(detail.slice(textIdx, resultIdx).includes(body), `full multiline body below Text:: ${detail}`);
      assert.ok(detail.slice(resultIdx).includes(resultText), `full multiline result below Result:: ${detail}`);
    }

    // Non-ended job detail has Text: and no Result:.
    const open = readLog({ home: h.home, id: openId });
    assert.equal(open.entries.length, 1);
    const openDetail = formatEntryDetail(open.entries[0]);
    assert.match(openDetail, /^Text:\s*$/m);
    assert.ok(openDetail.includes('still running\nsecond line'));
    assert.ok(!/^Result:/m.test(openDetail), `no Result: heading when not ended: ${openDetail}`);

    // Unknown id returns empty.
    const missing = readLog({ home: h.home, id: 'ff'.repeat(16) });
    assert.deepEqual(missing, { entries: [], total: 0, more: 0, locked: [], problems: [] });
  });
});

// ============================================================ all states & exact wordings

describe('status wordings for sent jobs, received notices, fyi, retries, and removed friends', () => {
  test('sent job states and exact wordings (pending, not-sent, unknown, sent, old peer, read, reported, ended, fyi)', T, (t) => {
    const h = makeHome(t);
    const store = h.initApp('claude-code');
    h.addPeer(store, PEER_SAM, { address: SAM_ADDR, takes: 'long,jobs' });
    h.addPeer(store, PEER_OLD, { address: OLD_ADDR, takes: 'long' }); // no `jobs`

    const tRead = Date.UTC(2026, 11, 1, 3, 15); // 2026-12-01 12:15 Asia/Tokyo
    const tYes = Date.UTC(2026, 11, 1, 3, 20);  // 2026-12-01 12:20 Asia/Tokyo
    const tAdv = Date.UTC(2026, 11, 1, 1, 5);   // 2026-12-01 10:05 Asia/Tokyo
    const tEnd = Date.UTC(2026, 11, 1, 3, 45);  // 2026-12-01 12:45 Asia/Tokyo

    const idPending = h.addSent(store, { created: BASE + 1000, outboxStatus: 'pending', outboxResult: null, body: 'pending job' });
    const idNotSent = h.addSent(store, { created: BASE + 2000, outboxResult: { status: 'not-sent', reason: 'refused' }, body: 'refused job' });
    const idUnknown = h.addSent(store, { created: BASE + 3000, outboxResult: { status: 'unknown', reason: 'HTTP 503' }, body: 'unknown job' });
    const idSentNew = h.addSent(store, { created: BASE + 4000, peer: PEER_SAM, body: 'sent to new peer' });
    const idSentOld = h.addSent(store, { created: BASE + 5000, peer: PEER_OLD, body: 'sent to old peer' });
    const idRead = h.addSent(store, { created: BASE + 6000, sentState: 'read', readAt: tRead, body: 'read job' });
    const idReadNoTime = h.addSent(store, { created: BASE + 7000, sentState: 'read', readAt: null, body: 'read no time' });
    const idReported = h.addSent(store, { created: BASE + 8000, sentState: 'reported', body: 'unanswered job' });
    const idDoneYes = h.addSent(store, {
      created: BASE + 9000, sentState: 'read', readAt: tRead, start: 'yes', startAt: tYes,
      ended: 'done', endedAt: tEnd, result: 'finished ok', body: 'done with yes',
    });
    const idRefusedNoYes = h.addSent(store, {
      created: BASE + 10_000, sentState: 'read', readAt: tRead, start: 'waits', startAt: null,
      ended: 'refused', endedAt: tEnd, result: 'user said no', body: 'refused job',
    });
    const idFailedAdv = h.addSent(store, {
      created: BASE + 11_000, sentState: 'read', readAt: tRead, start: 'advance', startAt: tAdv,
      ended: 'failed', endedAt: tEnd, result: 'build broke', body: 'failed job',
    });
    const idFyi = h.addSent(store, { created: BASE + 12_000, peer: PEER_OLD, fyi: true, body: 'heads up only' });

    const byId = new Map(readLog({ home: h.home }).entries.map((e) => [e.id, e]));
    const show = (id) => ({
      entry: byId.get(id),
      line: formatEntryLine(byId.get(id)),
      detail: formatEntryDetail(byId.get(id)),
    });

    // Pending -> not sent + no end reported
    for (const id of [idPending, idNotSent]) {
      const { line, detail } = show(id);
      assert.match(line, /not sent/i, line);
      assert.ok(line.includes('no end reported'), line);
      assert.match(detail, /not sent/i, detail);
      assert.ok(detail.includes('no end reported'), detail);
    }

    // Outcome unknown -> outcome unknown + no end reported
    {
      const { line, detail } = show(idUnknown);
      assert.match(line, /outcome unknown/i, line);
      assert.ok(line.includes('no end reported'), line);
      assert.match(detail, /outcome unknown/i, detail);
      assert.ok(detail.includes('no end reported'), detail);
    }

    // Sent to peer that takes jobs -> sent + no end reported, NOT "its version cannot report one"
    {
      const { entry, line, detail } = show(idSentNew);
      assert.equal(entry.peerTakesJobs, true);
      assert.match(line, /\bsent\b/i, line);
      assert.ok(line.includes('no end reported'), line);
      assert.ok(!line.includes('its version cannot report one'), line);
      assert.ok(!detail.includes('its version cannot report one'), detail);
    }

    // Sent to peer whose card lacks `jobs` -> "its version cannot report one" + "no end reported"
    {
      const { entry, line, detail } = show(idSentOld);
      assert.equal(entry.peerTakesJobs, false);
      assert.ok(line.includes('no end reported'), line);
      assert.ok(line.includes('its version cannot report one'), line);
      assert.ok(detail.includes('its version cannot report one'), detail);
    }

    // Read with time -> read <local time> + no end reported
    {
      const { line, detail } = show(idRead);
      assert.match(line, /read\b.*2026-12-01[ T]12:15/, line);
      assert.ok(line.includes('no end reported'), line);
      assert.match(detail, /read\b.*2026-12-01[ T]12:15/, detail);
      assert.ok(detail.includes('no end reported'), detail);
    }

    // Read without read_at -> "read, time not kept"
    {
      const { line, detail } = show(idReadNoTime);
      assert.ok(line.includes('read, time not kept'), line);
      assert.ok(line.includes('no end reported'), line);
      assert.ok(detail.includes('read, time not kept'), detail);
    }

    // Reported as not read -> "reported as not read" + "no end reported"
    {
      const { line, detail } = show(idReported);
      assert.ok(line.includes('reported as not read'), line);
      assert.ok(line.includes('no end reported'), line);
      assert.ok(detail.includes('reported as not read'), detail);
    }

    // Done with yes -> yes reported by receiving chat + time, done + end time, NOT "no end reported"
    {
      const { line, detail } = show(idDoneYes);
      assert.match(line, /reported.*receiving chat|receiving chat.*reported/i, line);
      assert.match(line, /2026-12-01[ T]12:20/, line);
      assert.match(line, /\bdone\b/i, line);
      assert.ok(!line.includes('no end reported'), line);
      assert.match(detail, /reported.*receiving chat|receiving chat.*reported/i, detail);
      assert.match(detail, /2026-12-01[ T]12:20/, detail);
      assert.match(detail, /2026-12-01[ T]12:45/, detail);
      assert.ok(detail.includes('finished ok'), detail);
    }

    // Refused with start = 'waits' -> "no yes recorded", refused, NOT "no end reported"
    {
      const { line, detail } = show(idRefusedNoYes);
      assert.ok(line.includes('no yes recorded'), line);
      assert.match(line, /\brefused\b/i, line);
      assert.ok(!line.includes('no end reported'), line);
      assert.ok(detail.includes('no yes recorded'), detail);
      assert.ok(detail.includes('user said no'), detail);
    }

    // Failed with start = 'advance' -> allowed in advance + date/time, failed, NOT "no end reported"
    {
      const { line, detail } = show(idFailedAdv);
      assert.match(line, /allowed in advance/i, line);
      assert.match(line, /2026-12-01/, line);
      assert.match(line, /\bfailed\b/i, line);
      assert.ok(!line.includes('no end reported'), line);
      assert.match(detail, /allowed in advance/i, detail);
      assert.ok(detail.includes('build broke'), detail);
    }

    // FYI notice -> "for information", NOT "no end reported" or "its version cannot report one"
    {
      const { entry, line, detail } = show(idFyi);
      assert.equal(entry.fyi, true);
      assert.ok(line.includes('for information'), line);
      assert.ok(!line.includes('no end reported'), line);
      assert.ok(!line.includes('its version cannot report one'), line);
      assert.ok(detail.includes('for information'), detail);
      assert.ok(!detail.includes('no end reported'), detail);
    }
  });

  test('received notice states and exact wordings (unread, waits for a yes, advance, yes, no read_at, ended with no yes, fyi)', T, (t) => {
    const h = makeHome(t);
    const store = h.initApp('claude-code');
    h.addPeer(store, PEER_SAM, { address: SAM_ADDR });

    const tRead = Date.UTC(2026, 11, 1, 3, 15); // 2026-12-01 12:15 Asia/Tokyo
    const tYes = Date.UTC(2026, 11, 1, 3, 25);  // 2026-12-01 12:25 Asia/Tokyo
    const tAdv = Date.UTC(2026, 11, 1, 1, 5);   // 2026-12-01 10:05 Asia/Tokyo
    const tEnd = Date.UTC(2026, 11, 1, 3, 50);  // 2026-12-01 12:50 Asia/Tokyo

    const idUnread = h.addReceived(store, { created: BASE + 1000, state: 'unread', body: 'unread job' });
    const idWaits = h.addReceived(store, { created: BASE + 2000, state: 'read', readAt: tRead, start: 'waits', body: 'waits job' });
    const idWaitsNull = h.addReceived(store, { created: BASE + 3000, state: 'read', readAt: tRead, start: null, body: 'waits null start' });
    const idAdvance = h.addReceived(store, { created: BASE + 4000, state: 'read', readAt: tRead, start: 'advance', startAt: tAdv, body: 'allowed job' });
    const idYes = h.addReceived(store, { created: BASE + 5000, state: 'read', readAt: tRead, start: 'yes', startAt: tYes, body: 'yes job' });
    const idNoTime = h.addReceived(store, { created: BASE + 6000, state: 'read', readAt: null, start: null, body: 'old read job' });
    const idEndedNoYes = h.addReceived(store, {
      created: BASE + 7000, state: 'read', readAt: tRead, start: 'waits', ended: 'done', endedAt: tEnd, result: 'completed', body: 'ended no yes',
    });
    const idFyi = h.addReceived(store, { created: BASE + 8000, fyi: true, state: 'read', readAt: tRead, body: 'fyi info' });

    const byId = new Map(readLog({ home: h.home }).entries.map((e) => [e.id, e]));
    const line = (id) => formatEntryLine(byId.get(id));
    const detail = (id) => formatEntryDetail(byId.get(id));

    assert.match(line(idUnread), /unread/i);
    assert.ok(line(idUnread).includes('no end reported'));

    for (const id of [idWaits, idWaitsNull]) {
      assert.ok(line(id).includes('read, waits for a yes'), line(id));
      assert.ok(line(id).includes('no end reported'), line(id));
      assert.ok(detail(id).includes('read, waits for a yes'), detail(id));
    }

    assert.match(line(idAdvance), /allowed in advance/i);
    assert.match(line(idAdvance), /2026-12-01/);
    assert.ok(line(idAdvance).includes('no end reported'));

    assert.match(line(idYes), /reported.*receiving chat|receiving chat.*reported/i);
    assert.match(line(idYes), /2026-12-01[ T]12:25/);
    assert.ok(line(idYes).includes('no end reported'));

    assert.ok(line(idNoTime).includes('read, time not kept'), line(idNoTime));
    assert.ok(line(idNoTime).includes('no end reported'), line(idNoTime));

    assert.ok(line(idEndedNoYes).includes('no yes recorded'), line(idEndedNoYes));
    assert.match(line(idEndedNoYes), /\bdone\b/i);
    assert.ok(!line(idEndedNoYes).includes('no end reported'));
    assert.ok(detail(idEndedNoYes).includes('no yes recorded'), detail(idEndedNoYes));

    assert.ok(line(idFyi).includes('for information'), line(idFyi));
    assert.ok(!line(idFyi).includes('no end reported'), line(idFyi));
    assert.ok(!line(idFyi).includes('read, waits for a yes'), line(idFyi));
  });

  test('retried sent notice appears once with the latest status', T, (t) => {
    const h = makeHome(t);
    const store = h.initApp('claude-code');
    h.addPeer(store, PEER_SAM, { address: SAM_ADDR });

    const idRetried = h.addSent(store, {
      created: BASE,
      outboxStatus: 'done',
      outboxResult: { status: 'unknown', reason: 'HTTP 503' },
      body: 'retried once',
      extraOutbox: [
        { requestId: 'req-retry-2', status: 'done', result: { status: 'published' }, created: BASE + MINUTE },
      ],
    });
    const tRead = Date.UTC(2026, 11, 1, 3, 15);
    const idUnknownThenRead = h.addSent(store, {
      created: BASE + 2 * MINUTE,
      outboxStatus: 'done',
      outboxResult: { status: 'unknown', reason: 'HTTP 503' },
      sentState: 'read',
      readAt: tRead,
      body: 'read despite unknown publish',
    });

    const out = readLog({ home: h.home });
    assert.equal(out.total, 2, 'retried notice must not be duplicated');
    const retriedEntry = out.entries.find((e) => e.id === idRetried);
    const readEntry = out.entries.find((e) => e.id === idUnknownThenRead);
    assert.ok(retriedEntry && readEntry);

    const retriedLine = formatEntryLine(retriedEntry);
    assert.match(retriedLine, /\bsent\b/i, `latest attempt published: ${retriedLine}`);
    assert.ok(!/outcome unknown/i.test(retriedLine), `stale unknown status must not show: ${retriedLine}`);

    const readLine = formatEntryLine(readEntry);
    assert.match(readLine, /read\b.*2026-12-01[ T]12:15/, `read overrides unknown delivery: ${readLine}`);
    assert.ok(!/outcome unknown/i.test(readLine), readLine);
  });

  test('removed friend: jobs in both directions stay with preserved addresses; unread says "never read, the sender was removed", already-read stays read', T, (t) => {
    const h = makeHome(t);
    const store = h.initApp('claude-code');
    h.addPeer(store, PEER_SAM, { address: SAM_ADDR });

    const tRead = Date.UTC(2026, 11, 1, 3, 15); // 2026-12-01 12:15
    const idSent = h.addSent(store, { created: BASE + 1000, peer: PEER_SAM, toBot: 'shop', body: 'sent before removal' });
    const idUnreadJob = h.addReceived(store, { created: BASE + 2000, peer: PEER_SAM, fromAddress: `${SAM_ADDR}/shop`, state: 'unread', body: 'unread job before removal' });
    const idUnreadFyi = h.addReceived(store, { created: BASE + 3000, peer: PEER_SAM, fromAddress: `${SAM_ADDR}/shop`, fyi: true, state: 'unread', body: 'unread fyi before removal' });
    const idAlreadyRead = h.addReceived(store, { created: BASE + 4000, peer: PEER_SAM, fromAddress: `${SAM_ADDR}/shop`, state: 'read', readAt: tRead, start: 'waits', body: 'read before removal' });

    assert.deepEqual(removeFriend(store, { peerId: PEER_SAM.id, now: BASE + 10 * MINUTE }), { outcome: 'removed' });

    const out = readLog({ home: h.home });
    assert.equal(out.total, 4);
    const byId = new Map(out.entries.map((e) => [e.id, e]));

    // Receiver address preserved on sent job even after friends.address became NULL.
    assert.equal(byId.get(idSent).to, `${SAM_ADDR}/shop`);
    assert.equal(byId.get(idUnreadJob).from, `${SAM_ADDR}/shop`);
    assert.equal(byId.get(idUnreadFyi).from, `${SAM_ADDR}/shop`);
    assert.equal(byId.get(idAlreadyRead).from, `${SAM_ADDR}/shop`);

    // Unread received notices show "never read, the sender was removed".
    const unreadJobLine = formatEntryLine(byId.get(idUnreadJob));
    assert.ok(unreadJobLine.includes('never read, the sender was removed'), unreadJobLine);
    assert.ok(unreadJobLine.includes('no end reported'), unreadJobLine);
    assert.ok(formatEntryDetail(byId.get(idUnreadJob)).includes('never read, the sender was removed'));

    const unreadFyiLine = formatEntryLine(byId.get(idUnreadFyi));
    assert.ok(unreadFyiLine.includes('never read, the sender was removed'), unreadFyiLine);
    assert.ok(unreadFyiLine.includes('for information'), unreadFyiLine);

    // Already-read notice stays read at its read_at time (contrast).
    const readLine = formatEntryLine(byId.get(idAlreadyRead));
    assert.ok(!readLine.includes('never read, the sender was removed'), readLine);
    assert.ok(readLine.includes('read, waits for a yes'), readLine);
  });
});

// ============================================================ 0.5.2 store & read-only/concurrency/errors

describe('0.5.2 stores, read-only guarantee, WAL concurrency, locked and corrupt stores', () => {
  test('0.5.2 store (SCHEMA_0_5_2): read-only with no columns added, handles all 0.5.2 states and deleted sent rows', T, (t) => {
    const h = makeHome(t);
    h.writeConfig('claude-code');
    const file = h.storePath('claude-code');
    const old = new DatabaseSync(file);
    old.exec('PRAGMA journal_mode = WAL');
    old.exec(SCHEMA_0_5_2);

    const activeId = idText(PEER_SAM.id);
    const removedId = idText(PEER_OLD.id);
    const { card: activeCard } = makeCard({ identity: PEER_SAM, address: SAM_ADDR, account: 'sam@example.com', now: BASE - DAY, takes: null });
    const { card: removedCard } = makeCard({ identity: PEER_OLD, address: OLD_ADDR, account: 'alex@example.com', now: BASE - DAY, takes: null });

    old.prepare(`INSERT INTO friends (id, code, address, state) VALUES (?, ?, ?, 'friend')`).run(activeId, activeCard.code, SAM_ADDR);
    old.prepare(`INSERT INTO cards (id, created, expires, data) VALUES (?, ?, ?, ?)`).run(activeId, activeCard.created, activeCard.expires, activeCard.data);
    old.prepare(`INSERT INTO cards (id, created, expires, data) VALUES (?, ?, ?, ?)`).run(removedId, removedCard.created, removedCard.expires, removedCard.data);
    // Removed sender in 0.5.2 style (leaves unread message in messages table).
    removeAsOlderVersion({ db: old }, removedId, BASE + 10 * MINUTE);

    const insMsg = old.prepare(
      `INSERT INTO messages
        (message_id, kind, from_id, from_bot, from_address, to_bot, to_chat, reply_to,
         body, created, expires, account, outcome, wake, state)
       VALUES (?, 'notice', ?, 'shop', ?, 'web', '', ?, ?, ?, ?, 'sam@example.com', 'verified', 1, ?)`,
    );
    const idRecvRead = nextId('51');
    const idRecvUnread = nextId('52');
    const idRecvRemoved = nextId('53');
    insMsg.run(idRecvRead, activeId, `${SAM_ADDR}/shop`, `${SAM_ADDR}/shop/home`, 'old read received', BASE + 1000, BASE + DAY, 'read');
    insMsg.run(idRecvUnread, activeId, `${SAM_ADDR}/shop`, `${SAM_ADDR}/shop/home`, 'old unread received', BASE + 2000, BASE + DAY, 'unread');
    insMsg.run(idRecvRemoved, removedId, `${OLD_ADDR}/shop`, `${OLD_ADDR}/shop/home`, 'old unread removed', BASE + 3000, BASE + DAY, 'unread');

    const insOut = old.prepare(`INSERT INTO outbox (request_id, kind, payload, status, result, created) VALUES (?, 'notice', ?, 'done', '{"status":"published"}', ?)`);
    const insSent = old.prepare(`INSERT INTO sent (message_id, request_id, to_id, tell_bot, tell_chat, due, state) VALUES (?, ?, ?, 'web', 'home', ?, ?)`);
    const payload = (id, peer, body, created) => JSON.stringify({
      messageId: id, to: hex(peer.id), fromBot: 'web', toBot: 'shop', toChat: '',
      replyTo: `${h.ownAddr('claude-code')}/web/home`, fyi: false, wake: true, body, created, expires: created + DAY,
    });

    const idSentRead = nextId('54');
    const idSentWait = nextId('55');
    const idSentReported = nextId('56');
    const idSentDeleted = nextId('57');
    insOut.run('r-54', payload(idSentRead, PEER_SAM, 'old sent read', BASE + 4000), BASE + 4000);
    insSent.run(idSentRead, 'r-54', activeId, BASE + HOUR, 'read');
    insOut.run('r-55', payload(idSentWait, PEER_SAM, 'old sent waiting', BASE + 5000), BASE + 5000);
    insSent.run(idSentWait, 'r-55', activeId, BASE + HOUR, 'waiting');
    insOut.run('r-56', payload(idSentReported, PEER_SAM, 'old sent reported', BASE + 6000), BASE + 6000);
    insSent.run(idSentReported, 'r-56', activeId, BASE + HOUR, 'reported');
    // 0.5.2 deleted `sent` row when friend was removed; only `outbox` row remains.
    insOut.run('r-57', payload(idSentDeleted, PEER_OLD, 'text kept in outbox only', BASE + 7000), BASE + 7000);

    const columnsOf = (db) => ({
      messages: db.prepare('PRAGMA table_info(messages)').all().map((c) => c.name),
      sent: db.prepare('PRAGMA table_info(sent)').all().map((c) => c.name),
      cards: db.prepare('PRAGMA table_info(cards)').all().map((c) => c.name),
    });
    const schemaBefore = columnsOf(old);
    old.close();

    const out = readLog({ home: h.home });
    assert.deepEqual(out.problems, []);
    assert.deepEqual(out.locked, []);
    assert.equal(out.total, 7);

    // Strictly read-only: NO columns were added to the 0.5.2 database.
    const check = new DatabaseSync(file, { readOnly: true });
    const schemaAfter = columnsOf(check);
    check.close();
    assert.deepEqual(schemaAfter, schemaBefore, '0.5.2 store schema must not be modified');

    const byId = new Map(out.entries.map((e) => [e.id, e]));
    const line = (id) => formatEntryLine(byId.get(id));

    assert.ok(line(idRecvRead).includes('read, time not kept'), line(idRecvRead));
    assert.ok(line(idRecvRead).includes('no end reported'), line(idRecvRead));

    assert.match(line(idRecvUnread), /unread/i);
    assert.ok(line(idRecvUnread).includes('no end reported'));

    assert.ok(line(idRecvRemoved).includes('never read, the sender was removed'), line(idRecvRemoved));

    assert.ok(line(idSentRead).includes('read, time not kept'), line(idSentRead));
    assert.ok(line(idSentRead).includes('no end reported'), line(idSentRead));
    assert.ok(line(idSentRead).includes('its version cannot report one'), line(idSentRead));

    assert.match(line(idSentWait), /\bsent\b/i);
    assert.ok(line(idSentWait).includes('no end reported'));
    assert.ok(line(idSentWait).includes('its version cannot report one'), line(idSentWait));

    assert.ok(line(idSentReported).includes('reported as not read'), line(idSentReported));
    assert.ok(line(idSentReported).includes('no end reported'), line(idSentReported));

    // Deleted sent row in 0.5.2: still shows text from outbox, says reading/end not known, and "no end reported".
    assert.equal(byId.get(idSentDeleted).body, 'text kept in outbox only');
    assert.equal(byId.get(idSentDeleted).to, `${OLD_ADDR}/shop`);
    const deletedLine = line(idSentDeleted);
    assert.ok(deletedLine.includes('text kept in outbox only'), deletedLine);
    assert.match(deletedLine, /not known|unknown/i, deletedLine);
    assert.ok(deletedLine.includes('no end reported'), deletedLine);
  });

  test('missing home creates nothing; works while WAL writer holds transaction; locked rollback store is not an error; corrupt store reports problem without raw SQLite text', T, (t) => {
    // 1. Missing home directory -> no error, creates nothing.
    const sMissing = scratch(t, 'log-missing-');
    const nonexistentHome = path.join(sMissing.dir, 'does-not-exist');
    const empty = readLog({ home: nonexistentHome });
    assert.deepEqual(empty, { entries: [], total: 0, more: 0, locked: [], problems: [] });
    assert.equal(fs.existsSync(nonexistentHome), false, 'missing home must not be created');

    // 2. Healthy WAL store with active uncommitted writer transaction.
    const h = makeHome(t);
    const cc = h.initApp('claude-code');
    h.addPeer(cc, PEER_SAM, { address: SAM_ADDR });
    const committedId = h.addReceived(cc, { body: 'committed before writer tx', created: BASE });

    cc.db.exec('BEGIN IMMEDIATE');
    try {
      h.addReceived(cc, { body: 'uncommitted in writer tx', created: BASE + MINUTE });
      const duringTx = readLog({ home: h.home });
      assert.deepEqual(duringTx.problems, []);
      assert.deepEqual(duringTx.locked, []);
      assert.deepEqual(duringTx.entries.map((e) => e.id), [committedId]);
    } finally {
      cc.db.exec('ROLLBACK');
    }

    // 3. Locked rollback-journal store (BEGIN EXCLUSIVE) alongside healthy store.
    h.writeConfig('codex');
    const lockedFile = h.storePath('codex');
    const locker = new DatabaseSync(lockedFile);
    h.s.onCleanup(() => {
      try { if (locker.isTransaction) locker.exec('ROLLBACK'); } catch { /* ignore */ }
      try { locker.close(); } catch { /* ignore */ }
    });
    locker.exec('PRAGMA journal_mode = DELETE');
    locker.exec(SCHEMA_0_5_2);
    locker.exec('BEGIN EXCLUSIVE');
    locker.prepare(`INSERT INTO state (key, value) VALUES ('k', 'v')`).run();

    const withLocked = readLog({ home: h.home, busyTimeoutMs: 50 });
    assert.deepEqual(withLocked.problems, [], 'a locked store is not a problem');
    assert.deepEqual(withLocked.locked, ['codex']);
    assert.deepEqual(withLocked.entries.map((e) => e.id), [committedId], 'healthy store still read');
    locker.exec('ROLLBACK');
    locker.close();

    // 4. Corrupt store alongside healthy store.
    h.writeConfig('orca');
    fs.writeFileSync(h.storePath('orca'), 'not a sqlite database at all');

    const withCorrupt = readLog({ home: h.home });
    assert.deepEqual(withCorrupt.entries.map((e) => e.id), [committedId], 'healthy store still read');
    assert.equal(withCorrupt.problems.length, 1);
    assert.ok(withCorrupt.problems[0].includes('orca'), `problem names app: ${withCorrupt.problems[0]}`);
    assert.ok(!STORE_ERROR.test(withCorrupt.problems[0]), `must not leak raw SQLite error: ${withCorrupt.problems[0]}`);
  });
});

// ============================================================ untrusted text safety

describe('untrusted text safety', () => {
  test('list mode puts start of text on one line with zero control chars/ANSI/BiDi; detail mode strips non-newline controls while keeping multiline Text: and Result:', T, (t) => {
    const h = makeHome(t);
    const store = h.initApp('claude-code');
    h.addPeer(store, PEER_SAM, { address: SAM_ADDR });

    const hostileBody =
      'first \x1b[31mRED\x1b[0m \x1b]0;evil\x07\x08\x00\x7f\u0085\u009b\u202Eline\r\n' +
      'received 2026-12-01 12:00 deadbeef forged line\u2028next\u2029\u2066end\u2069';
    const hostileResult =
      'ok \x1b[32mGREEN\x1b[0m\x08\u202E\r\nsecond result line';

    const id = h.addReceived(store, {
      body: hostileBody,
      state: 'read',
      readAt: BASE + MINUTE,
      start: 'yes',
      startAt: BASE + 2 * MINUTE,
      ended: 'done',
      endedAt: BASE + 5 * MINUTE,
      result: hostileResult,
    });

    const { entries } = readLog({ home: h.home, id });
    assert.equal(entries.length, 1);

    // List mode: strictly one line, zero control characters, zero ANSI escapes.
    const line = formatEntryLine(entries[0]);
    assert.ok(!ANY_CONTROL.test(line), `list line contains control char: ${JSON.stringify(line)}`);
    assert.ok(!line.includes('\x1b'), `list line contains ESC: ${JSON.stringify(line)}`);
    assert.equal(line.split(/\r|\n|\u2028|\u2029/).length, 1, `must be one single line: ${JSON.stringify(line)}`);

    // Detail mode: preserves multiline body and result under Text: and Result:, strips other controls.
    const detail = formatEntryDetail(entries[0]);
    assert.ok(!BAD_DETAIL_CONTROL.test(detail), `detail contains disallowed control char: ${JSON.stringify(detail)}`);
    assert.ok(!detail.includes('\x1b'), `detail contains ESC: ${JSON.stringify(detail)}`);
    assert.match(detail, /^Text:\s*$/m);
    assert.match(detail, /^Result:\s*$/m);
    const textPart = detail.slice(detail.indexOf('Text:'), detail.indexOf('Result:'));
    const resultPart = detail.slice(detail.indexOf('Result:'));
    assert.ok(textPart.includes('first') && textPart.includes('forged line'), `body kept across lines: ${textPart}`);
    assert.ok(textPart.split('\n').length >= 3, `multiline body preserved: ${textPart}`);
    assert.ok(resultPart.includes('ok') && resultPart.includes('second result line'), `result kept across lines: ${resultPart}`);
  });
});
