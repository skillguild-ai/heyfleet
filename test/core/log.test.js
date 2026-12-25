// Tests of core/log.js: reading and formatting the message log across all apps
// on this computer (2026-12-24; spec message-delivery "Both sides keep a record";
// design.md sections 5, 6 and 8).
// Written from the requirement and public interface only.

// Fixed +09:00 timezone (no DST) so local day/time differs from UTC.
process.env.TZ = 'Asia/Tokyo';

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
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
import { LACKS, NO_JSON, NO_SETUP } from './helpers/damaged-config.js';
import { identity, hex, MINUTE, HOUR, DAY } from './helpers/messages.js';
import { befriendOn } from './helpers/peers.js';

const T = { timeout: 30_000 };
const APPS = ['claude-code', 'codex', 'orca', 'antigravity', 'copilot'];
const NO_WORD_JOBS = 'no end reported (as far as Heyfleet knows, its version cannot report one)';
const STORE_ERROR = /not a database|sqlite|malformed|disk image|database is locked|SQLITE_BUSY/i;

function removeAs052(db, peerIdText, removedAt) {
  removeAsOlderVersion({ db }, peerIdText, removedAt);
  db.prepare(`UPDATE messages SET state = 'read' WHERE kind = 'notice' AND from_id = ? AND state = 'unread'`)
    .run(peerIdText);
  db.prepare(`DELETE FROM sent WHERE to_id = ?`).run(peerIdText);
}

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
    attempts = [],
    kept = {}, // toAddress and fromAddress, as `send` writes them since 2026-12-25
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
      ...kept,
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
    for (const att of attempts) {
      addAttempt(store, { messageId: id, ...att });
    }
    return id;
  }

  function addAttempt(store, { messageId, channel, count = 1, chatId = '' }) {
    store.db
      .prepare(`INSERT INTO attempts (message_id, chat_id, channel, count) VALUES (?, ?, ?, ?)`)
      .run(messageId, chatId, channel, count);
  }

  return { s, home, appDir, storePath, ownAddr, writeConfig, initApp, addPeer, addReceived, addSent, addAttempt };
}

// What the log says of the reading: the line `read:` of the detail, which the list must say too.
function readingOf(entry) {
  const [, text] = /^read: (.*)$/m.exec(formatEntryDetail(entry));
  const line = formatEntryLine(entry);
  assert.ok(line.includes(entry.fyi ? `|  for information; ${text}  |` : `|  ${text}; `), `the list says "${text}" too: ${line}`);
  return text;
}

// parseDate(...call) for each call, as UTC text or null, in a process of its own that runs in `zone`.
function parsedIn(zone, calls) {
  const code = `const { parseDate } = await import(${JSON.stringify(new URL('../../core/log.js', import.meta.url).href)});
    console.log(JSON.stringify(${JSON.stringify(calls)}.map((call) => parseDate(...call))));`;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', code], {
    env: { ...process.env, TZ: zone }, encoding: 'utf8', stdio: 'pipe', timeout: 20_000,
  });
  return JSON.parse(out).map((ms) => (ms === null ? null : new Date(ms).toISOString()));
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

  test('accepts local YYYY-MM-DD HH:MM and YYYY-MM-DDTHH:MM; start is :00.000 and end is :59.999', T, () => {
    // 2026-12-01 09:30 Asia/Tokyo (+09:00) == 2026-12-01T00:30:00.000Z .. 00:30:59.999Z
    const minuteStart = Date.UTC(2026, 11, 1, 0, 30, 0, 0);
    const minuteEnd = Date.UTC(2026, 11, 1, 0, 30, 59, 999);

    assert.equal(parseDate('2026-12-01 09:30'), minuteStart);
    assert.equal(parseDate('2026-12-01 09:30', 'start'), minuteStart);
    assert.equal(parseDate('2026-12-01T09:30', 'start'), minuteStart);
    assert.equal(parseDate('2026-12-01 09:30', 'end'), minuteEnd);
    assert.equal(parseDate('2026-12-01T09:30', 'end'), minuteEnd);
  });

  test('rejects seconds, milliseconds, time zones, invalid calendar dates, out-of-range times, and malformed strings with null', T, () => {
    for (const bad of [
      '2026-12-01T15:00:00Z',
      '2026-12-01T15:00:00.500Z',
      '2026-12-01T17:00:00+02:00',
      '2026-12-01T10:00:00-05:00',
      '2026-12-01 12:00:00',
      '2026-12-01 14:30:00',
      '2026-12-01T14:30:00',
      '2026-12-01 14:30Z',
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

  // The instants are worked out by hand from the rules of each zone (2026-12-25).
  for (const [zone, why, cases] of [
    ['Africa/Cairo', 'the clock goes from 00:00 to 01:00 on 2026-04-24, and from 24:00 back to 23:00 on 2026-10-29', [
      ['2026-04-24', 'start', '2026-04-23T22:00:00.000Z'], // 01:00 +03:00
      ['2026-04-24', 'end', '2026-04-24T20:59:59.999Z'],
      ['2026-04-23', 'end', '2026-04-23T21:59:59.999Z'], // the next day starts with the gap
      ['2026-10-29', 'end', '2026-10-29T21:59:59.999Z'], // the second 23:59, +02:00
      ['2026-10-30', 'start', '2026-10-29T22:00:00.000Z'],
      ['2026-04-24 01:00', 'start', '2026-04-23T22:00:00.000Z'],
      ['2026-04-24 00:30', 'start', null], // in the gap
      ['2026-04-24 00:30', 'end', null],
    ]],
    ['America/Santiago', 'the clock goes from 00:00 to 01:00 on 2026-09-06, and from 24:00 back to 23:00 on 2026-04-04', [
      ['2026-09-06', 'start', '2026-09-06T04:00:00.000Z'], // 01:00 -03:00
      ['2026-09-05', 'end', '2026-09-06T03:59:59.999Z'],
      ['2026-04-04', 'end', '2026-04-05T03:59:59.999Z'], // the second 23:59, -04:00
    ]],
    ['America/Havana', 'the clock goes from 01:00 back to 00:00 on 2026-11-01', [
      ['2026-11-01', 'start', '2026-11-01T04:00:00.000Z'], // the first 00:00, -04:00
      ['2026-11-01', 'end', '2026-11-02T04:59:59.999Z'],
    ]],
    ['Pacific/Apia', '2011-12-30 was left out', [
      ['2011-12-30', 'start', null],
      ['2011-12-30', 'end', null],
      ['2011-12-29', 'end', '2011-12-30T09:59:59.999Z'], // -10:00
      ['2011-12-31', 'start', '2011-12-30T10:00:00.000Z'], // +14:00
    ]],
  ]) {
    test(`a date is the whole local day in ${zone}, where ${why}`, T, () => {
      const got = parsedIn(zone, cases.map(([text, edge]) => [text, edge]));
      assert.deepEqual(cases.map(([text, edge], i) => [text, edge, got[i]]), cases);
    });
  }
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
    assert.deepEqual(Object.keys(out).sort(), ['entries', 'more', 'problems']);
    assert.deepEqual(out.problems, []);
    assert.equal(out.entries.length, 5);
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
    assert.equal(r49.more, 0);
    const text49 = formatLogList(r49);
    assert.equal(text49.split('\n').length, 49);
    assert.ok(!text49.includes('--since'), 'no footer at 49');

    // Add 50th entry.
    ids.push(h.addReceived(store, { body: 'item 50', created: BASE + 50 * 1000 }));
    const r50 = readLog({ home: h.home });
    assert.equal(r50.entries.length, 50);
    assert.equal(r50.more, 0);
    const text50 = formatLogList(r50);
    assert.equal(text50.split('\n').length, 50);
    assert.ok(!text50.includes('--since'), 'no footer at 50');

    // Add 51st entry (newest).
    ids.push(h.addReceived(store, { body: 'item 51', created: BASE + 51 * 1000 }));
    const r51 = readLog({ home: h.home });
    assert.equal(r51.entries.length, 50);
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

  test('until HH:MM includes its full last minute (09:30:45 included, 09:31:00 excluded)', T, (t) => {
    const h = makeHome(t);
    const store = h.initApp('claude-code');
    h.addPeer(store, PEER_SAM, { address: SAM_ADDR });

    // Local 2026-12-01 09:30:xx Asia/Tokyo == 2026-12-01T00:30:xxZ
    const idBefore = h.addReceived(store, { body: '09:29:59', created: Date.UTC(2026, 11, 1, 0, 29, 59, 999) });
    const idAtSec45 = h.addReceived(store, { body: '09:30:45', created: Date.UTC(2026, 11, 1, 0, 30, 45, 0) });
    const idAtEndMs = h.addReceived(store, { body: '09:30:59.999', created: Date.UTC(2026, 11, 1, 0, 30, 59, 999) });
    const idNextMin = h.addReceived(store, { body: '09:31:00', created: Date.UTC(2026, 11, 1, 0, 31, 0, 0) });

    const since = parseDate('2026-12-01 09:30', 'start');
    const until = parseDate('2026-12-01 09:30', 'end');

    assert.deepEqual(
      readLog({ home: h.home, since, until }).entries.map((e) => e.id),
      [idAtEndMs, idAtSec45],
    );
    assert.deepEqual(
      readLog({ home: h.home, until }).entries.map((e) => e.id),
      [idAtEndMs, idAtSec45, idBefore],
    );
    assert.ok(!readLog({ home: h.home, until }).entries.some((e) => e.id === idNextMin));
  });
});

// ============================================================ the addresses of the time of sending

describe('a sent notice shows the addresses of the time of sending', () => {
  const OWN_ADDR = 'owner/mac/claude-code';
  const kept = { toAddress: SAM_ADDR, fromAddress: OWN_ADDR };

  test('the receiver: also after it got another address, and after it was removed and its card is gone', T, (t) => {
    const h = makeHome(t);
    const store = h.initApp('claude-code');
    h.addPeer(store, PEER_SAM, { address: SAM_ADDR });
    const id = h.addSent(store, { kept, toChat: 'home' });
    const older = h.addSent(store, { created: BASE - MINUTE }); // an older version kept no address
    const found = (to) => readLog({ home: h.home, to }).entries.map((entry) => [entry.id, entry.to]);
    const shown = [id, `${SAM_ADDR}/shop/home`];

    const moved = 'sam/new-mac/codex'; // as a rotate of the friend writes it
    store.db.prepare('UPDATE friends SET address = ? WHERE id = ?').run(moved, idText(PEER_SAM.id));
    assert.deepEqual(found(SAM_ADDR), [shown]);
    assert.deepEqual(found(moved), [[older, `${moved}/shop`]], 'without a kept address: the one of today');

    assert.deepEqual(removeFriend(store, { peerId: PEER_SAM.id, now: BASE + MINUTE }), { outcome: 'removed' });
    store.db.prepare('DELETE FROM cards WHERE id = ?').run(idText(PEER_SAM.id));
    assert.deepEqual(found(SAM_ADDR), [shown]);
    const [entry] = readLog({ home: h.home, id }).entries;
    for (const text of [formatEntryLine(entry), formatEntryDetail(entry)]) {
      assert.ok(text.includes(shown[1]) && !text.includes(idText(PEER_SAM.id)), text);
    }
  });

  test('the sender: also after this computer or person got another name, and with a damaged config.json', T, (t) => {
    const h = makeHome(t);
    const store = h.initApp('claude-code');
    h.addPeer(store, PEER_SAM, { address: SAM_ADDR });
    const id = h.addSent(store, { kept });
    const older = h.addSent(store, { created: BASE - MINUTE });
    const found = (from) => readLog({ home: h.home, from }).entries.map((entry) => [entry.id, entry.from]);
    const shown = [id, `${OWN_ADDR}/web`];

    for (const [change, now] of [[{ machine: 'new-mac' }, 'owner/new-mac/claude-code'], [{ person: 'kim' }, 'kim/mac/claude-code']]) {
      h.writeConfig('claude-code', change);
      assert.deepEqual(found(OWN_ADDR), [shown]);
      assert.deepEqual(found(now), [[older, `${now}/web`]], 'without a kept address: the one of today');
    }

    fs.writeFileSync(path.join(h.appDir('claude-code'), 'config.json'), 'no JSON');
    assert.deepEqual(found(OWN_ADDR), [shown]);
    assert.equal(readLog({ home: h.home, from: OWN_ADDR }).problems.length, 1, 'the problem is still named');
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
    assert.deepEqual(Object.keys(found).sort(), ['entries', 'more', 'problems']);
    assert.equal(found.entries.length, 2);
    assert.equal(found.more, 0);
    assert.deepEqual(found.problems, []);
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
      assert.ok(
        detail.slice(textIdx, resultIdx).includes('  line one of the job\n  line two with details'),
        `every body line indented by two spaces below Text:: ${detail}`,
      );
      assert.ok(
        detail.slice(resultIdx).includes('  fixed the bug\n  all tests green'),
        `every result line indented by two spaces below Result:: ${detail}`,
      );
    }

    // Non-ended job detail has indented Text: and no Result:.
    const open = readLog({ home: h.home, id: openId });
    assert.equal(open.entries.length, 1);
    const openDetail = formatEntryDetail(open.entries[0]);
    assert.match(openDetail, /^Text:\s*$/m);
    assert.ok(openDetail.includes('  still running\n  second line'), openDetail);
    assert.ok(!/^Result:/m.test(openDetail), `no Result: heading when not ended: ${openDetail}`);

    // Unknown id returns empty with exact { entries, more, problems } shape.
    const missing = readLog({ home: h.home, id: 'ff'.repeat(16) });
    assert.deepEqual(missing, { entries: [], more: 0, problems: [] });
  });

  test('formatEntryDetail indents every line of Text: and Result: by two spaces so body/result cannot forge metadata or records', T, (t) => {
    const h = makeHome(t);
    const store = h.initApp('claude-code');
    h.addPeer(store, PEER_SAM, { address: SAM_ADDR });

    const forgedBody = 'Result:\n---\ndirection: sent\nstart: by a yes\nend: done 2026-12-01 12:30';
    const forgedResult = '---\ndirection: received';
    const id = h.addReceived(store, {
      body: forgedBody,
      state: 'read',
      readAt: BASE + MINUTE,
      start: 'waits',
      ended: 'refused',
      endedAt: BASE + 2 * MINUTE,
      result: forgedResult,
    });

    const { entries } = readLog({ home: h.home, id });
    assert.equal(entries.length, 1);
    const detail = formatEntryDetail(entries[0]);

    assert.equal((detail.match(/^Text:\s*$/gm) ?? []).length, 1, `single Text: heading:\n${detail}`);
    assert.equal((detail.match(/^Result:\s*$/gm) ?? []).length, 1, `single top-level Result: heading:\n${detail}`);
    assert.ok(!/^---$/m.test(detail), `no unindented --- separator inside text or result:\n${detail}`);
    assert.equal((detail.match(/^direction:/gm) ?? []).length, 1, `only one top-level direction: line:\n${detail}`);
    assert.ok(!/^start:\s*by a yes$/m.test(detail), `forged start: must be indented:\n${detail}`);
    assert.ok(!/^end:\s*done 2026-12-01 12:30$/m.test(detail), `forged end: must be indented:\n${detail}`);

    const linesArr = detail.split('\n');
    const textLineIdx = linesArr.findIndex((l) => /^Text:\s*$/.test(l));
    const resultLineIdx = linesArr.findIndex((l) => /^Result:\s*$/.test(l));
    assert.ok(textLineIdx >= 0 && resultLineIdx > textLineIdx, detail);

    const bodyLines = linesArr.slice(textLineIdx + 1, resultLineIdx).filter((l) => l !== '');
    assert.deepEqual(bodyLines, [
      '  Result:',
      '  ---',
      '  direction: sent',
      '  start: by a yes',
      '  end: done 2026-12-01 12:30',
    ]);

    const resultLines = linesArr.slice(resultLineIdx + 1).filter((l) => l !== '');
    assert.deepEqual(resultLines, [
      '  ---',
      '  direction: received',
    ]);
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
    const idNotSent = h.addSent(store, {
      created: BASE + 2000,
      outboxResult: { status: 'not-sent', reason: 'refused' },
      attempts: [{ channel: 'publish', count: 1 }, { channel: 'publish-refused', count: 1 }],
      body: 'refused job',
    });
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

    const byId = new Map(readLog({ home: h.home, now: BASE + HOUR }).entries.map((e) => [e.id, e]));
    const show = (id) => ({
      entry: byId.get(id),
      line: formatEntryLine(byId.get(id)),
      detail: formatEntryDetail(byId.get(id)),
    });

    // Pending (0 publish attempts) -> "not sent yet" + "no end reported"
    {
      const { line, detail } = show(idPending);
      assert.match(line, /not sent yet/i, line);
      assert.ok(!/outcome unknown/i.test(line), line);
      assert.ok(line.includes('no end reported'), line);
      assert.match(detail, /not sent yet/i, detail);
      assert.ok(detail.includes('no end reported'), detail);
    }

    // Definitely refused not-sent -> "not sent" (without "yet") + "no end reported"
    {
      const { line, detail } = show(idNotSent);
      assert.match(line, /\bnot sent\b/i, line);
      assert.ok(!/not sent yet/i.test(line), line);
      assert.ok(!/outcome unknown/i.test(line), line);
      assert.ok(line.includes('no end reported'), line);
      assert.match(detail, /\bnot sent\b/i, detail);
      assert.ok(!/not sent yet/i.test(detail), detail);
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
      assert.ok(line.includes(NO_WORD_JOBS), line);
      assert.ok(detail.includes(NO_WORD_JOBS), detail);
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

    // Done with yes -> yes reported by receiving chat + time, done + end time, NOT "allowed in advance" or "no end reported"
    {
      const { line, detail } = show(idDoneYes);
      assert.match(line, /reported.*receiving chat|receiving chat.*reported/i, line);
      assert.match(line, /2026-12-01[ T]12:20/, line);
      assert.match(line, /\bdone\b/i, line);
      assert.ok(!/allowed in advance/i.test(line), line);
      assert.ok(!line.includes('no end reported'), line);
      assert.match(detail, /reported.*receiving chat|receiving chat.*reported/i, detail);
      assert.match(detail, /2026-12-01[ T]12:20/, detail);
      assert.match(detail, /2026-12-01[ T]12:45/, detail);
      assert.ok(!/allowed in advance/i.test(detail), detail);
      assert.ok(detail.includes('  finished ok'), detail);
    }

    // Refused with start = 'waits' -> "no yes recorded", refused, NOT "no end reported"
    {
      const { line, detail } = show(idRefusedNoYes);
      assert.ok(line.includes('no yes recorded'), line);
      assert.match(line, /\brefused\b/i, line);
      assert.ok(!line.includes('no end reported'), line);
      assert.ok(detail.includes('no yes recorded'), detail);
      assert.ok(detail.includes('  user said no'), detail);
    }

    // Failed with start = 'advance' -> "allowed in advance, since" + date/time, failed, NOT "by a yes" or "no end reported"
    {
      const { line, detail } = show(idFailedAdv);
      assert.match(line, /allowed in advance,\s*since/i, line);
      assert.match(line, /2026-12-01/, line);
      assert.match(line, /\bfailed\b/i, line);
      assert.ok(!/by a yes/i.test(line), line);
      assert.ok(!line.includes('no end reported'), line);
      assert.match(detail, /allowed in advance,\s*since/i, detail);
      assert.ok(!/by a yes/i.test(detail), detail);
      assert.ok(detail.includes('  build broke'), detail);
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

  test('sent delivery edge states: not sent yet vs not sent vs outcome unknown (attempts/retries) and reported priority', T, (t) => {
    const h = makeHome(t);
    const store = h.initApp('claude-code');
    h.addPeer(store, PEER_SAM, { address: SAM_ADDR, takes: 'long,jobs' });

    // (a) Pending outbox row, never tried (0 publish attempts, no earlier unknown row).
    const idNeverTried = h.addSent(store, {
      created: BASE + 1000,
      outboxStatus: 'pending',
      outboxResult: null,
      body: 'never tried pending',
    });

    // (b) Pending outbox row AFTER a publish attempt was started (app closed mid-publish).
    const idMidPublish = h.addSent(store, {
      created: BASE + 2000,
      outboxStatus: 'pending',
      outboxResult: null,
      attempts: [{ channel: 'publish', count: 1 }],
      body: 'pending mid publish',
    });

    // (c) Earlier outbox row done/unknown AND newer retry outbox row pending.
    const idUnknownThenPending = h.addSent(store, {
      created: BASE + 3000,
      outboxStatus: 'done',
      outboxResult: { status: 'unknown', reason: 'HTTP 503' },
      extraOutbox: [
        { requestId: 'req-retry-pending', status: 'pending', result: null, created: BASE + 3000 + MINUTE },
      ],
      body: 'unknown then pending retry',
    });

    // (d) Outbox says not-sent, AND attempts has publish = 1, publish-refused = 0 (unrefused attempt may be out).
    const idUnrefusedNotSent = h.addSent(store, {
      created: BASE + 4000,
      outboxStatus: 'done',
      outboxResult: { status: 'not-sent', reason: 'aborted' },
      attempts: [{ channel: 'publish', count: 1 }],
      body: 'not-sent with unrefused publish',
    });

    // (e) Contrast: outbox says not-sent with publish = 1, publish-refused = 1, no earlier unknown.
    const idRefusedNotSent = h.addSent(store, {
      created: BASE + 5000,
      outboxStatus: 'done',
      outboxResult: { status: 'not-sent', reason: 'refused' },
      attempts: [{ channel: 'publish', count: 1 }, { channel: 'publish-refused', count: 1 }],
      body: 'definitely refused not-sent',
    });

    // (f) sent.state = 'reported' even when outbox result is { status: 'unknown' }.
    const idReportedOverUnknown = h.addSent(store, {
      created: BASE + 6000,
      outboxStatus: 'done',
      outboxResult: { status: 'unknown', reason: 'HTTP 503' },
      sentState: 'reported',
      body: 'reported despite unknown publish',
    });

    const byId = new Map(readLog({ home: h.home, now: BASE + HOUR }).entries.map((e) => [e.id, e]));
    const checkBoth = (id, fn) => {
      const entry = byId.get(id);
      assert.ok(entry, `entry ${id} present`);
      fn(formatEntryLine(entry), 'line');
      fn(formatEntryDetail(entry), 'detail');
    };

    // (a) not sent yet
    checkBoth(idNeverTried, (text, kind) => {
      assert.match(text, /not sent yet/i, `(a) ${kind}: ${text}`);
      assert.ok(!/outcome unknown/i.test(text), `(a) ${kind}: ${text}`);
    });

    // (b), (c), (d) outcome unknown, NEVER not sent or not sent yet
    for (const [label, id] of [['(b) mid-publish', idMidPublish], ['(c) unknown+pending', idUnknownThenPending], ['(d) unrefused not-sent', idUnrefusedNotSent]]) {
      checkBoth(id, (text, kind) => {
        assert.match(text, /outcome unknown/i, `${label} ${kind}: ${text}`);
        assert.ok(!/not sent/i.test(text), `${label} ${kind} must never say not sent: ${text}`);
      });
    }

    // (e) contrast: definitely refused -> not sent (without yet, without outcome unknown)
    checkBoth(idRefusedNotSent, (text, kind) => {
      assert.match(text, /\bnot sent\b/i, `(e) ${kind}: ${text}`);
      assert.ok(!/not sent yet/i.test(text), `(e) ${kind}: ${text}`);
      assert.ok(!/outcome unknown/i.test(text), `(e) ${kind}: ${text}`);
    });

    // (f) reported overrides outcome unknown
    checkBoth(idReportedOverUnknown, (text, kind) => {
      assert.ok(text.includes('reported as not read'), `(f) ${kind}: ${text}`);
      assert.ok(!/outcome unknown/i.test(text), `(f) ${kind} must not hide reported behind unknown: ${text}`);
    });
  });

  test('received notice states and exact wordings (unread, waits for a yes once, null start, advance, yes, no read_at, ended with no yes, fyi)', T, (t) => {
    const h = makeHome(t);
    const store = h.initApp('claude-code');
    h.addPeer(store, PEER_SAM, { address: SAM_ADDR });

    const tRead = Date.UTC(2026, 11, 1, 3, 15); // 2026-12-01 12:15 Asia/Tokyo
    const tYes = Date.UTC(2026, 11, 1, 3, 25);  // 2026-12-01 12:25 Asia/Tokyo
    const tAdv = Date.UTC(2026, 11, 1, 1, 5);   // 2026-12-01 10:05 Asia/Tokyo
    const tEnd = Date.UTC(2026, 11, 1, 3, 50);  // 2026-12-01 12:50 Asia/Tokyo

    const idUnread = h.addReceived(store, { created: BASE + 1000, state: 'unread', body: 'unread job' });
    const idWaits = h.addReceived(store, { created: BASE + 2000, state: 'read', readAt: tRead, start: 'waits', body: 'waits job' });
    const idNullStart = h.addReceived(store, { created: BASE + 3000, state: 'read', readAt: tRead, start: null, body: 'read by an older version, with time' });
    const idAdvance = h.addReceived(store, { created: BASE + 4000, state: 'read', readAt: tRead, start: 'advance', startAt: tAdv, body: 'allowed job' });
    const idYes = h.addReceived(store, { created: BASE + 5000, state: 'read', readAt: tRead, start: 'yes', startAt: tYes, body: 'yes job' });
    const idNoTime = h.addReceived(store, { created: BASE + 6000, state: 'read', readAt: null, start: null, body: 'old read job' });
    const idEndedNoYes = h.addReceived(store, {
      created: BASE + 7000, state: 'read', readAt: tRead, start: 'waits', ended: 'done', endedAt: tEnd, result: 'completed', body: 'ended no yes',
    });
    const idFyi = h.addReceived(store, { created: BASE + 8000, fyi: true, state: 'read', readAt: tRead, body: 'fyi info' });
    const idEndedNullStart = h.addReceived(store, {
      created: BASE + 9000, state: 'read', readAt: tRead, start: null, ended: 'done', endedAt: tEnd, result: 'completed', body: 'ended with no start kept',
    });

    const byId = new Map(readLog({ home: h.home }).entries.map((e) => [e.id, e]));
    const line = (id) => formatEntryLine(byId.get(id));
    const detail = (id) => formatEntryDetail(byId.get(id));

    assert.match(line(idUnread), /unread/i);
    assert.ok(line(idUnread).includes('no end reported'));

    // start === 'waits' open job -> "read, waits for a yes", and in detail appears ONCE.
    assert.ok(line(idWaits).includes('read, waits for a yes'), line(idWaits));
    assert.ok(line(idWaits).includes('no end reported'), line(idWaits));
    assert.equal((detail(idWaits).match(/waits for a yes/g) ?? []).length, 1, `waits for a yes must appear once:\n${detail(idWaits)}`);

    // start === null (an older version marked it as read) waits for a yes, as `inbox` says: the spec
    // counts a job with no record so. This test said the opposite until 2026-12-25.
    assert.equal(readingOf(byId.get(idNullStart)), 'read, waits for a yes (2026-12-01 12:15)');
    assert.equal(readingOf(byId.get(idWaits)), 'read, waits for a yes (2026-12-01 12:15)', 'the same words as with a start');
    assert.ok(line(idNullStart).includes('no end reported'), line(idNullStart));

    // start === 'advance' -> "allowed in advance, since", NOT "by a yes".
    assert.match(line(idAdvance), /allowed in advance,\s*since/i, line(idAdvance));
    assert.match(line(idAdvance), /2026-12-01/, line(idAdvance));
    assert.ok(!/by a yes/i.test(line(idAdvance)), line(idAdvance));
    assert.ok(line(idAdvance).includes('no end reported'));
    assert.match(detail(idAdvance), /allowed in advance,\s*since/i, detail(idAdvance));
    assert.ok(!/by a yes/i.test(detail(idAdvance)), detail(idAdvance));

    // start === 'yes' -> reported by receiving chat + time, NOT "allowed in advance".
    assert.match(line(idYes), /reported.*receiving chat|receiving chat.*reported/i, line(idYes));
    assert.match(line(idYes), /2026-12-01[ T]12:25/, line(idYes));
    assert.ok(!/allowed in advance/i.test(line(idYes)), line(idYes));
    assert.ok(line(idYes).includes('no end reported'));
    assert.ok(!/allowed in advance/i.test(detail(idYes)), detail(idYes));

    // start === null without read_at -> the same, and that the time is not kept.
    assert.equal(readingOf(byId.get(idNoTime)), 'read, time not kept; waits for a yes');
    assert.ok(line(idNoTime).includes('no end reported'), line(idNoTime));

    // Allowed, ended or for information: waits for nobody.
    for (const id of [idAdvance, idYes, idEndedNoYes, idEndedNullStart, idFyi]) {
      assert.equal(readingOf(byId.get(id)), 'read 2026-12-01 12:15');
      assert.ok(!detail(id).includes('waits for a yes'), detail(id));
    }

    assert.ok(line(idEndedNoYes).includes('no yes recorded'), line(idEndedNoYes));
    assert.match(line(idEndedNoYes), /\bdone\b/i);
    assert.ok(!line(idEndedNoYes).includes('no end reported'));
    assert.ok(detail(idEndedNoYes).includes('no yes recorded'), detail(idEndedNoYes));

    assert.ok(line(idFyi).includes('for information'), line(idFyi));
    assert.ok(!line(idFyi).includes('no end reported'), line(idFyi));
  });

  test('a sent job that ended with no report of reading says "read" and no time; "time not kept" is for an older version', T, (t) => {
    const h = makeHome(t);
    const store = h.initApp('claude-code');
    h.addPeer(store, PEER_SAM, { address: SAM_ADDR });
    const read = { sentState: 'read', readAt: null };
    const ended = h.addSent(store, { ...read, start: 'waits', ended: 'done', endedAt: BASE + HOUR, result: 'all good' });
    const older = h.addSent(store, read);

    const reading = (id) => readingOf(readLog({ home: h.home, id }).entries[0]);
    assert.equal(reading(ended), 'read');
    assert.equal(reading(older), 'read, time not kept');
  });

  test('no end reported: "as far as Heyfleet knows" when the card of the receiver is missing or lacks the word, and nothing more when it has it', T, (t) => {
    const h = makeHome(t);
    const store = h.initApp('claude-code');
    h.addPeer(store, PEER_SAM, { address: SAM_ADDR, takes: 'long,jobs' });
    h.addPeer(store, PEER_OLD, { address: OLD_ADDR, takes: 'long' });
    h.addPeer(store, PEER_SAM2, { address: SAM2_ADDR, takes: 'long,jobs' });
    store.db.prepare('DELETE FROM cards WHERE id = ?').run(idText(PEER_SAM2.id));

    for (const [what, peer, end] of [
      ['the word is there', PEER_SAM, 'no end reported'],
      ['no such word', PEER_OLD, NO_WORD_JOBS],
      ['no card', PEER_SAM2, NO_WORD_JOBS],
    ]) {
      const [entry] = readLog({ home: h.home, id: h.addSent(store, { peer }) }).entries;
      assert.equal(/^end: (.*)$/m.exec(formatEntryDetail(entry))[1], end, what);
      assert.ok(formatEntryLine(entry).includes(`; ${end}  |`), `${what}: ${formatEntryLine(entry)}`);
    }
  });

  for (const fyi of [false, true]) {
    const what = fyi ? 'notice for information' : 'job';
    const pending = { fyi, outboxStatus: 'pending', outboxResult: null };
    const maybeOut = { ...pending, attempts: [{ channel: 'publish', count: 1 }] };

    test(`a pending ${what} is "not sent yet" until it expires, and "not sent" from then on`, T, (t) => {
      const h = makeHome(t);
      const store = h.initApp('claude-code');
      h.addPeer(store, PEER_SAM, { address: SAM_ADDR });
      const expires = BASE + HOUR;
      const id = h.addSent(store, { ...pending, expires });
      const out = h.addSent(store, { ...maybeOut, expires });
      const reading = (which, now) => readingOf(readLog({ home: h.home, id: which, now }).entries[0]);
      assert.equal(reading(id, expires - 1), 'not sent yet');
      assert.equal(reading(id, expires), 'not sent');
      assert.equal(reading(out, expires), 'outcome unknown', 'an earlier attempt may have reached Google');

      // With no `now` it is the time of the computer.
      const created = Date.now() - HOUR;
      assert.equal(reading(h.addSent(store, { ...pending, created, expires: created + DAY })), 'not sent yet');
      assert.equal(reading(h.addSent(store, { ...pending, created, expires: created + MINUTE })), 'not sent');
    });

    test(`a pending ${what} is "not sent" once its receiver was removed, also after a new add; a later one can go out`, T, (t) => {
      const h = makeHome(t);
      const store = h.initApp('claude-code');
      h.addPeer(store, PEER_SAM, { address: SAM_ADDR });
      const before = h.addSent(store, pending);
      const out = h.addSent(store, maybeOut);
      const reading = (id) => readingOf(readLog({ home: h.home, id, now: BASE + HOUR }).entries[0]);
      assert.equal(reading(before), 'not sent yet');

      assert.deepEqual(removeFriend(store, { peerId: PEER_SAM.id, now: BASE + MINUTE }), { outcome: 'removed' });
      assert.equal(reading(before), 'not sent');
      assert.equal(reading(out), 'outcome unknown', 'an earlier attempt may have reached Google');

      befriendOn(store, OWN, PEER_SAM, { now: BASE + 2 * MINUTE, card: false, keepRows: true }); // the outbox stays
      const after = h.addSent(store, { ...pending, created: BASE + 3 * MINUTE });
      assert.equal(reading(before), 'not sent');
      assert.equal(reading(after), 'not sent yet');
    });
  }

  test('a retry that was queued while the receiver was removed has no mark of its own, and is "not sent" too', T, (t) => {
    const h = makeHome(t);
    const store = h.initApp('claude-code');
    h.addPeer(store, PEER_SAM, { address: SAM_ADDR });
    const id = h.addSent(store, {
      outboxResult: { status: 'not-sent', reason: 'refused' },
      extraOutbox: [{ requestId: 'req-late-retry', status: 'pending', result: null }],
    });
    const reading = () => readingOf(readLog({ home: h.home, id, now: BASE + HOUR }).entries[0]);
    assert.equal(reading(), 'not sent yet');
    store.db.prepare(`UPDATE outbox SET payload = json_set(payload, '$.receiverRemoved', 1) WHERE request_id = ?`).run(`req-${id}`);
    assert.equal(reading(), 'not sent');
  });

  test('damaged rows in the outbox hide no other entry', T, (t) => {
    const h = makeHome(t);
    const store = h.initApp('claude-code');
    h.addPeer(store, PEER_SAM, { address: SAM_ADDR });
    const sent = h.addSent(store, { created: BASE });
    const waiting = h.addSent(store, { created: BASE + 1000, outboxStatus: 'pending', outboxResult: null });
    const insert = store.db.prepare(`INSERT INTO outbox (request_id, kind, payload, status, created) VALUES (?, 'notice', ?, 'pending', ?)`);
    ['{"messageId":"cut o', 'null', '[]', '', null].forEach((payload, i) => insert.run(`damaged-${i}`, payload, BASE));

    const { entries, problems } = readLog({ home: h.home, now: BASE + HOUR });
    assert.deepEqual(problems, []);
    assert.deepEqual(entries.map((entry) => [entry.id, readingOf(entry)]), [[waiting, 'not sent yet'], [sent, 'sent']]);
  });

  test('a damaged row in the outbox does not turn the notice to a removed receiver back into "not sent yet"', T, (t) => {
    const h = makeHome(t);
    const store = h.initApp('claude-code');
    h.addPeer(store, PEER_SAM, { address: SAM_ADDR });
    store.db.prepare(`INSERT INTO outbox (request_id, kind, payload, status, created) VALUES ('damaged', 'notice', '{"messageId":"cut o', 'done', ?)`).run(BASE);
    const id = h.addSent(store, { outboxStatus: 'pending', outboxResult: null });
    store.db.prepare(`UPDATE outbox SET payload = json_set(payload, '$.receiverRemoved', 1) WHERE request_id = ?`).run(`req-${id}`);
    assert.equal(readingOf(readLog({ home: h.home, id, now: BASE + HOUR }).entries[0]), 'not sent');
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
    assert.equal(out.entries.length, 2, 'retried notice must not be duplicated');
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

  test('card takes counts only when its messageId matches the card and the card code matches friends.code', T, (t) => {
    const h = makeHome(t);
    const store = h.initApp('claude-code');

    const peerBadMid = identity(0x06);
    const peerBadCode = identity(0x07);
    const peerBadCodeOtherKeys = { ...identity(0x17), id: peerBadCode.id };

    // 1. Positive contrast: matching messageId and matching code with `jobs`.
    h.addPeer(store, PEER_SAM, { address: SAM_ADDR, takes: 'long,jobs' });

    // 2. Card whose `takes` column names a DIFFERENT messageId.
    h.addPeer(store, peerBadMid, { address: 'mid/mac/codex', takes: 'long,jobs' });
    store.db
      .prepare('UPDATE cards SET takes = ? WHERE id = ?')
      .run(`${'00'.repeat(16)} long,jobs`, idText(peerBadMid.id));

    // 3. Card whose `code` differs from friends.code (even though `takes` matches that card's messageId and has `long,jobs`).
    h.addPeer(store, peerBadCode, { address: 'code/mac/codex', now: BASE - 2 * DAY, takes: null });
    const { card: otherKeyCard } = makeCard({
      identity: peerBadCodeOtherKeys,
      address: 'code/mac/codex',
      account: 'sam@example.com',
      now: BASE - DAY,
      takes: 'long,jobs',
    });
    assert.equal(storeCard(store, otherKeyCard).outcome, 'stored', 'set-up: card with other keys stored');
    const friendRow = store.db.prepare('SELECT code FROM friends WHERE id = ?').get(idText(peerBadCode.id));
    assert.notEqual(friendRow.code, otherKeyCard.code, 'set-up: card code differs from friends.code');

    const idGood = h.addSent(store, { created: BASE + 1000, peer: PEER_SAM, body: 'to matching card' });
    const idBadMid = h.addSent(store, { created: BASE + 2000, peer: peerBadMid, body: 'to mismatched messageId' });
    const idBadCode = h.addSent(store, { created: BASE + 3000, peer: peerBadCode, body: 'to mismatched code' });

    const byId = new Map(readLog({ home: h.home }).entries.map((e) => [e.id, e]));

    // Positive contrast: does NOT say "its version cannot report one".
    assert.ok(!formatEntryLine(byId.get(idGood)).includes('its version cannot report one'));
    assert.ok(!formatEntryDetail(byId.get(idGood)).includes('its version cannot report one'));

    // Mismatched messageId -> MUST say "its version cannot report one".
    assert.ok(formatEntryLine(byId.get(idBadMid)).includes(NO_WORD_JOBS), formatEntryLine(byId.get(idBadMid)));
    assert.ok(formatEntryDetail(byId.get(idBadMid)).includes(NO_WORD_JOBS), formatEntryDetail(byId.get(idBadMid)));

    // Mismatched code -> MUST say "its version cannot report one".
    assert.ok(formatEntryLine(byId.get(idBadCode)).includes(NO_WORD_JOBS), formatEntryLine(byId.get(idBadCode)));
    assert.ok(formatEntryDetail(byId.get(idBadCode)).includes(NO_WORD_JOBS), formatEntryDetail(byId.get(idBadCode)));
  });

  test('removed friend: jobs in both directions stay with preserved addresses; sent open job says "receiver was removed"; unread says "never read, the sender was removed", already-read stays read', T, (t) => {
    const h = makeHome(t);
    const store = h.initApp('claude-code');
    h.addPeer(store, PEER_SAM, { address: SAM_ADDR });
    h.addPeer(store, PEER_SAM2, { address: SAM2_ADDR });

    const tRead = Date.UTC(2026, 11, 1, 3, 15); // 2026-12-01 12:15
    const idSent = h.addSent(store, { created: BASE + 1000, peer: PEER_SAM, toBot: 'shop', body: 'sent before removal' });
    const idSentActive = h.addSent(store, { created: BASE + 1500, peer: PEER_SAM2, toBot: 'shop', body: 'sent to active friend' });
    const idUnreadJob = h.addReceived(store, { created: BASE + 2000, peer: PEER_SAM, fromAddress: `${SAM_ADDR}/shop`, state: 'unread', body: 'unread job before removal' });
    const idUnreadFyi = h.addReceived(store, { created: BASE + 3000, peer: PEER_SAM, fromAddress: `${SAM_ADDR}/shop`, fyi: true, state: 'unread', body: 'unread fyi before removal' });
    const idAlreadyRead = h.addReceived(store, { created: BASE + 4000, peer: PEER_SAM, fromAddress: `${SAM_ADDR}/shop`, state: 'read', readAt: tRead, start: 'waits', body: 'read before removal' });

    assert.deepEqual(removeFriend(store, { peerId: PEER_SAM.id, now: BASE + 10 * MINUTE }), { outcome: 'removed' });

    const out = readLog({ home: h.home });
    assert.equal(out.entries.length, 5);
    const byId = new Map(out.entries.map((e) => [e.id, e]));

    // Receiver address preserved on sent job even after friends.address became NULL.
    assert.equal(byId.get(idSent).to, `${SAM_ADDR}/shop`);
    assert.equal(byId.get(idUnreadJob).from, `${SAM_ADDR}/shop`);
    assert.equal(byId.get(idUnreadFyi).from, `${SAM_ADDR}/shop`);
    assert.equal(byId.get(idAlreadyRead).from, `${SAM_ADDR}/shop`);

    // Sent open job whose receiver was removed explicitly says "receiver was removed" + "no end reported".
    const sentRemovedLine = formatEntryLine(byId.get(idSent));
    const sentRemovedDetail = formatEntryDetail(byId.get(idSent));
    assert.ok(sentRemovedLine.includes('receiver was removed'), sentRemovedLine);
    assert.ok(sentRemovedLine.includes('no end reported'), sentRemovedLine);
    assert.ok(sentRemovedDetail.includes('receiver was removed'), sentRemovedDetail);
    assert.ok(sentRemovedDetail.includes('no end reported'), sentRemovedDetail);

    // Positive contrast: active friend sent open job does NOT say "receiver was removed".
    const sentActiveLine = formatEntryLine(byId.get(idSentActive));
    const sentActiveDetail = formatEntryDetail(byId.get(idSentActive));
    assert.ok(!sentActiveLine.includes('receiver was removed'), sentActiveLine);
    assert.ok(sentActiveLine.includes('no end reported'), sentActiveLine);
    assert.ok(!sentActiveDetail.includes('receiver was removed'), sentActiveDetail);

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

  test('time of removal is honored after a friend is added again (old <= removed_at vs new > removed_at)', T, (t) => {
    const h = makeHome(t);
    const store = h.initApp('claude-code');
    h.addPeer(store, PEER_SAM, { address: SAM_ADDR, now: BASE - DAY, takes: 'long,jobs' });

    const tRemove = BASE + 10 * MINUTE;

    // 0.5.2-style notices created BEFORE removal at tRemove.
    const idOldRecv = h.addReceived(store, {
      created: tRemove - MINUTE,
      peer: PEER_SAM,
      fromAddress: `${SAM_ADDR}/shop`,
      state: 'unread',
      readAt: null,
      removed: null,
      body: 'received before removal',
    });
    const idOldSent = h.addSent(store, {
      created: tRemove - MINUTE,
      peer: PEER_SAM,
      toBot: 'shop',
      body: 'sent before removal',
    });

    // Simulate 0.5.2 removal at tRemove (marks unread received as read, deletes sent rows, sets removed_at).
    removeAs052(store.db, idText(PEER_SAM.id), tRemove);

    // Friend is added again after removal (friends.state = 'friend', keeping removed_at = tRemove).
    h.addPeer(store, PEER_SAM, { address: SAM_ADDR, now: tRemove + 30_000, takes: 'long,jobs' });
    const friendAfterReadd = store.db
      .prepare('SELECT state, removed_at FROM friends WHERE id = ?')
      .get(idText(PEER_SAM.id));
    assert.equal(friendAfterReadd.state, 'friend', 'set-up: friend re-added');
    assert.equal(friendAfterReadd.removed_at, tRemove, 'set-up: removed_at kept after re-add');

    // New notices created AFTER tRemove.
    const idNewRecv = h.addReceived(store, {
      created: tRemove + MINUTE,
      peer: PEER_SAM,
      fromAddress: `${SAM_ADDR}/shop`,
      state: 'read',
      readAt: null,
      removed: null,
      body: 'received after re-add',
    });
    const idNewSent = h.addSent(store, {
      created: tRemove + MINUTE,
      peer: PEER_SAM,
      toBot: 'shop',
      body: 'sent after re-add',
    });

    const byId = new Map(readLog({ home: h.home }).entries.map((e) => [e.id, e]));
    const check = (id) => ({
      line: formatEntryLine(byId.get(id)),
      detail: formatEntryDetail(byId.get(id)),
    });

    // Old received (<= tRemove) STILL says "not known whether it was read; the sender was removed".
    {
      const { line, detail } = check(idOldRecv);
      assert.ok(line.includes('not known whether it was read; the sender was removed'), line);
      assert.ok(!line.includes('read, time not kept'), line);
      assert.ok(!line.includes('never read, the sender was removed'), line);
      assert.ok(detail.includes('not known whether it was read; the sender was removed'), detail);
    }

    // New received (> tRemove) says "read, time not kept", NOT sender removed.
    {
      const { line, detail } = check(idNewRecv);
      assert.ok(line.includes('read, time not kept'), line);
      assert.ok(!line.includes('sender was removed'), line);
      assert.ok(detail.includes('read, time not kept'), detail);
      assert.ok(!detail.includes('sender was removed'), detail);
    }

    // Old sent (<= tRemove) STILL says "receiver was removed".
    {
      const { line, detail } = check(idOldSent);
      assert.ok(line.includes('receiver was removed'), line);
      assert.ok(line.includes('no end reported'), line);
      assert.ok(detail.includes('receiver was removed'), detail);
    }

    // New sent (> tRemove) does NOT say "receiver was removed".
    {
      const { line, detail } = check(idNewSent);
      assert.ok(!line.includes('receiver was removed'), line);
      assert.ok(line.includes('no end reported'), line);
      assert.ok(!detail.includes('receiver was removed'), detail);
    }
  });
});

// ============================================================ 0.5.2 store & read-only/concurrency/errors

describe('0.5.2 stores, read-only guarantee, WAL concurrency, locked and corrupt stores', () => {
  test('0.5.2 store (SCHEMA_0_5_2): read-only with no columns added, handles all 0.5.2 states, 0.5.2 friend removal, and deleted sent rows', T, (t) => {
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
    old.prepare(`INSERT INTO friends (id, code, address, state) VALUES (?, ?, ?, 'friend')`).run(removedId, removedCard.code, OLD_ADDR);
    old.prepare(`INSERT INTO cards (id, created, expires, data) VALUES (?, ?, ?, ?)`).run(activeId, activeCard.created, activeCard.expires, activeCard.data);
    old.prepare(`INSERT INTO cards (id, created, expires, data) VALUES (?, ?, ?, ?)`).run(removedId, removedCard.created, removedCard.expires, removedCard.data);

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
    insOut.run('r-57', payload(idSentDeleted, PEER_OLD, 'text kept in outbox only', BASE + 7000), BASE + 7000);
    insSent.run(idSentDeleted, 'r-57', removedId, BASE + HOUR, 'waiting');

    // Real 0.5.2 removal: marks unread notices from removed friend as state='read' and deletes sent rows.
    removeAs052(old, removedId, BASE + 10 * MINUTE);

    const columnsOf = (db) => ({
      messages: db.prepare('PRAGMA table_info(messages)').all().map((c) => c.name),
      sent: db.prepare('PRAGMA table_info(sent)').all().map((c) => c.name),
      cards: db.prepare('PRAGMA table_info(cards)').all().map((c) => c.name),
    });
    const schemaBefore = columnsOf(old);
    old.close();

    const out = readLog({ home: h.home });
    assert.deepEqual(Object.keys(out).sort(), ['entries', 'more', 'problems']);
    assert.deepEqual(out.problems, []);
    assert.equal(out.entries.length, 7);

    // No columns were added to the 0.5.2 database.
    const check = new DatabaseSync(file, { readOnly: true });
    const schemaAfter = columnsOf(check);
    check.close();
    assert.deepEqual(schemaAfter, schemaBefore, '0.5.2 store schema must not be modified');

    const byId = new Map(out.entries.map((e) => [e.id, e]));
    const line = (id) => formatEntryLine(byId.get(id));
    const detail = (id) => formatEntryDetail(byId.get(id));

    assert.ok(line(idRecvRead).includes('read, time not kept'), line(idRecvRead));
    assert.ok(line(idRecvRead).includes('no end reported'), line(idRecvRead));

    assert.match(line(idRecvUnread), /unread/i);
    assert.ok(line(idRecvUnread).includes('no end reported'));

    // 0.5.2 removal left state='read', read_at=NULL, removed=NULL, created <= removed_at.
    assert.ok(line(idRecvRemoved).includes('not known whether it was read; the sender was removed'), line(idRecvRemoved));
    assert.ok(!line(idRecvRemoved).includes('read, time not kept'), line(idRecvRemoved));
    assert.ok(!line(idRecvRemoved).includes('never read, the sender was removed'), line(idRecvRemoved));
    assert.ok(detail(idRecvRemoved).includes('not known whether it was read; the sender was removed'), detail(idRecvRemoved));
    assert.ok(!detail(idRecvRemoved).includes('read, time not kept'), detail(idRecvRemoved));
    assert.ok(!detail(idRecvRemoved).includes('never read, the sender was removed'), detail(idRecvRemoved));

    assert.ok(line(idSentRead).includes('read, time not kept'), line(idSentRead));
    assert.ok(line(idSentRead).includes('no end reported'), line(idSentRead));
    assert.ok(line(idSentRead).includes(NO_WORD_JOBS), line(idSentRead));

    assert.match(line(idSentWait), /\bsent\b/i);
    assert.ok(line(idSentWait).includes('no end reported'));
    assert.ok(line(idSentWait).includes(NO_WORD_JOBS), line(idSentWait));

    assert.ok(line(idSentReported).includes('reported as not read'), line(idSentReported));
    assert.ok(line(idSentReported).includes('no end reported'), line(idSentReported));

    // Deleted sent row in 0.5.2: still shows text from outbox, says receiver was removed / not known, and "no end reported".
    assert.equal(byId.get(idSentDeleted).body, 'text kept in outbox only');
    assert.equal(byId.get(idSentDeleted).to, `${OLD_ADDR}/shop`);
    const deletedLine = line(idSentDeleted);
    assert.ok(deletedLine.includes('text kept in outbox only'), deletedLine);
    assert.ok(deletedLine.includes('receiver was removed'), deletedLine);
    assert.ok(deletedLine.includes('no end reported'), deletedLine);
  });

  // SQLite writes the log of a store (store.db-wal) into it, and deletes it, when the last connection that
  // may write closes, although that one wrote nothing. So a store whose app stopped without closing it shows
  // how it was opened (2026-12-25).
  test('a store is opened for reading only: one whose app stopped stays as it was, byte for byte', T, (t) => {
    const h = makeHome(t);
    const running = h.initApp('codex');
    h.addPeer(running, PEER_SAM, { address: SAM_ADDR });
    const id = h.addReceived(running);
    h.writeConfig('claude-code');
    const files = ['store.db', 'store.db-wal'];
    for (const name of files) fs.copyFileSync(path.join(h.appDir('codex'), name), path.join(h.appDir('claude-code'), name));
    const content = () => files.map((name) => {
      const file = path.join(h.appDir('claude-code'), name);
      return fs.existsSync(file) ? fs.readFileSync(file).toString('base64') : 'gone';
    });
    const before = content();
    assert.ok(before[1].length > 0, 'set-up: the log holds what the app wrote');

    const { entries, problems } = readLog({ home: h.home });
    assert.deepEqual(problems, []);
    assert.deepEqual(entries.map((entry) => [entry.app, entry.id]), [['claude-code', id], ['codex', id]]);
    content().forEach((now, i) => assert.ok(now === before[i], `${files[i]} changed`));
  });

  test('a damaged or missing config.json beside a store: its entries stay, one problem line names the app, the file and doctor, also when a filter matches nothing', T, (t) => {
    const h = makeHome(t);
    const damaged = h.initApp('claude-code');
    const healthy = h.initApp('codex');
    h.addPeer(damaged, PEER_SAM, { address: SAM_ADDR });
    h.addPeer(healthy, PEER_SAM, { address: SAM_ADDR });
    const own = h.addReceived(damaged, { created: BASE + 1000 });
    const other = h.addReceived(healthy, { created: BASE });
    fs.mkdirSync(h.appDir('orca')); // no store there, so no problem
    fs.writeFileSync(path.join(h.appDir('orca'), 'config.json'), 'no JSON');
    const file = path.join(h.appDir('claude-code'), 'config.json');

    assert.deepEqual(readLog({ home: h.home }).problems, [], 'set-up: all is well before');
    const names = ['an empty object', 'no person', 'person is empty', 'person is no text', 'no machine', 'machine is empty', 'machine is no text'];
    const lacks = Object.fromEntries(names.map((name) => [name, LACKS[name]]));
    for (const [what, text] of Object.entries({ ...NO_JSON, ...NO_SETUP, ...lacks, 'no file': null })) {
      if (text === null) fs.rmSync(file);
      else fs.writeFileSync(file, text('claude-code'));
      for (const [filter, expected] of [[{}, [own, other]], [{ to: h.ownAddr('claude-code') }, []], [{ to: h.ownAddr('codex') }, [other]], [{ id: own }, [own]]]) {
        const at = `${what}, ${JSON.stringify(filter)}`;
        const { entries, problems } = readLog({ home: h.home, ...filter });
        assert.deepEqual(entries.map((entry) => entry.id), expected, at);
        assert.equal(problems.length, 1, `${at}: one problem, not ${JSON.stringify(problems)}`);
        for (const part of ['config.json', 'run heyfleet doctor --harness claude-code']) {
          assert.ok(problems[0].includes(part), `${at}: "${part}" is missing in: ${problems[0]}`);
        }
        assert.ok(!problems[0].includes('\n'), `${at}: one line`);
      }
    }
  });

  test('missing home creates nothing; works while WAL writer holds transaction; locked and corrupt stores report fixed problems without raw SQLite text', T, (t) => {
    // 1. Missing home directory -> no error, creates nothing.
    const sMissing = scratch(t, 'log-missing-');
    const nonexistentHome = path.join(sMissing.dir, 'does-not-exist');
    const empty = readLog({ home: nonexistentHome });
    assert.deepEqual(empty, { entries: [], more: 0, problems: [] });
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
      assert.deepEqual(Object.keys(duringTx).sort(), ['entries', 'more', 'problems']);
      assert.deepEqual(duringTx.problems, []);
      assert.deepEqual(duringTx.entries.map((e) => e.id), [committedId]);
    } finally {
      cc.db.exec('ROLLBACK');
    }

    // 3. Locked rollback-journal store (BEGIN EXCLUSIVE) alongside healthy store -> reported in problems, no raw SQLite text.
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

    const withLocked = readLog({ home: h.home });
    assert.deepEqual(Object.keys(withLocked).sort(), ['entries', 'more', 'problems']);
    assert.deepEqual(withLocked.entries.map((e) => e.id), [committedId], 'healthy store still read');
    assert.equal(withLocked.problems.length, 1, `locked store reported in problems: ${JSON.stringify(withLocked.problems)}`);
    assert.ok(withLocked.problems[0].includes('codex'), `problem names app: ${withLocked.problems[0]}`);
    assert.ok(!STORE_ERROR.test(withLocked.problems[0]), `must not leak raw SQLite error: ${withLocked.problems[0]}`);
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

// ============================================================ multiline text safety

describe('multiline text safety', () => {
  test('list mode collapses newlines, carriage returns, and tabs so multiline text cannot forge a second line', T, (t) => {
    const h = makeHome(t);
    const store = h.initApp('claude-code');
    h.addPeer(store, PEER_SAM, { address: SAM_ADDR });

    const multilineBody =
      'first line\twith tab\r\n' +
      '2026-12-01 12:00  received  sam/macbook/codex/shop  ->  owner/mac/claude-code/web  forged entry';

    const id = h.addReceived(store, {
      body: multilineBody,
      state: 'read',
      readAt: BASE + MINUTE,
    });

    const { entries } = readLog({ home: h.home, id });
    assert.equal(entries.length, 1);

    const line = formatEntryLine(entries[0]);
    assert.equal(line.split(/\r|\n/).length, 1, `must be one single line: ${JSON.stringify(line)}`);
    assert.ok(!line.includes('\t'), `tab must be collapsed to space: ${JSON.stringify(line)}`);
    assert.ok(line.includes('first line'), line);
  });
});
