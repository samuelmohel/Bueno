/**
 * Stalled consignment detection.
 *
 * The bug this guards against is silent by construction: a wagon's status is
 * derived from the open trips, so an abandoned trip withholds its rake from
 * the fleet for ever and reports nothing. Every assertion below is about
 * either finding that case or — just as important — not inventing it where
 * freight is simply in motion.
 *
 *   npx tsx --test scripts/tests/stalled.test.ts
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  ACTIVE_STATUSES,
  STALL_HOURS,
  ABANDONED_MULTIPLIER,
  findStalledConsignments,
  listWagonHolders,
  summariseStalls,
  wagonIdsOf,
  describeSilence,
} from '../../apps/web/src/lib/stalled';

const NOW = Date.parse('2026-06-01T12:00:00Z');

/** A trip last written `hours` ago. */
function trip(over: Record<string, any> = {}, hoursAgo = 0): any {
  return {
    id: 'trp_1',
    tripId: 'TRIP-001',
    company: 'Dangote Cement Plc',
    origin: 'PAPA',
    destination: 'MNY',
    status: 'IN_TRANSIT',
    updated_at: new Date(NOW - hoursAgo * 3_600_000).toISOString(),
    wagonLogs: [{ wagonId: 'PXG-001' }, { wagonId: 'PXG-002' }],
    ...over,
  };
}

// ── the quiet fault itself ──────────────────────────────────────────────────

test('a consignment left open past its threshold is reported', () => {
  const rows = findStalledConsignments([trip({}, 100)], { now: NOW });

  assert.equal(rows.length, 1);
  assert.equal(rows[0].tripId, 'TRIP-001');
  assert.equal(rows[0].status, 'IN_TRANSIT');
  assert.equal(rows[0].wagonsHeld, 2);
});

test('a consignment still within its threshold is left alone', () => {
  // 70 hours in transit, against a 72 hour bar. A held path, not a fault.
  assert.deepEqual(findStalledConsignments([trip({}, 70)], { now: NOW }), []);
});

test('every active status has a threshold, or it can never be reported', () => {
  for (const status of ACTIVE_STATUSES) {
    assert.equal(
      typeof STALL_HOURS[status],
      'number',
      `${status} holds wagons but has no threshold, so a trip stuck in it is invisible`
    );
  }
});

test('each active status is actually detected at its own threshold', () => {
  for (const status of ACTIVE_STATUSES) {
    const bar = STALL_HOURS[status];

    assert.equal(
      findStalledConsignments([trip({ status }, bar - 1)], { now: NOW }).length,
      0,
      `${status} reported an hour before its ${bar}h threshold`
    );
    assert.equal(
      findStalledConsignments([trip({ status }, bar + 1)], { now: NOW }).length,
      1,
      `${status} not reported an hour after its ${bar}h threshold`
    );
  }
});

// ── what must never be reported ─────────────────────────────────────────────

test('a closed consignment is never stalled, however old', () => {
  const ancient = [
    trip({ status: 'COMPLETED' }, 10_000),
    trip({ status: 'CANCELLED' }, 10_000),
  ];
  assert.deepEqual(findStalledConsignments(ancient, { now: NOW }), []);
});

test('an unrecognised status is left alone rather than guessed at', () => {
  const rows = findStalledConsignments([trip({ status: 'SOMETHING_NEW' }, 10_000)], { now: NOW });
  assert.deepEqual(rows, []);
});

test('empty and malformed input produce no rows and no throw', () => {
  assert.deepEqual(findStalledConsignments([], { now: NOW }), []);
  assert.deepEqual(findStalledConsignments(null, { now: NOW }), []);
  assert.deepEqual(findStalledConsignments(undefined, { now: NOW }), []);
  assert.deepEqual(findStalledConsignments([null, undefined, {}] as any, { now: NOW }), []);
});

// ── severity ────────────────────────────────────────────────────────────────

test('past the threshold is overdue; far past it is abandoned', () => {
  const bar = STALL_HOURS.IN_TRANSIT;

  const overdue = findStalledConsignments([trip({}, bar + 1)], { now: NOW });
  assert.equal(overdue[0].severity, 'OVERDUE');

  const abandoned = findStalledConsignments([trip({}, bar * ABANDONED_MULTIPLIER + 1)], { now: NOW });
  assert.equal(abandoned[0].severity, 'ABANDONED');
});

test('an active trip carrying no date at all is reported, not skipped', () => {
  const undated = {
    id: 'trp_x',
    tripId: 'TRIP-NO-DATE',
    status: 'LOADING',
    wagonLogs: [{ wagonId: 'PXG-009' }],
  };

  const rows = findStalledConsignments([undated], { now: NOW });
  assert.equal(rows.length, 1, 'an undated open trip holds wagons and must still be surfaced');
  assert.equal(rows[0].severity, 'ABANDONED');
  assert.equal(rows[0].hoursSilent, null);
  assert.equal(rows[0].dateSource, 'none');
  assert.match(rows[0].reason, /no date/i);
});

// ── date handling ───────────────────────────────────────────────────────────

test('falls back through the older date fields when updated_at is absent', () => {
  const old = new Date(NOW - 500 * 3_600_000).toISOString();

  const viaDeparted = findStalledConsignments(
    [trip({ updated_at: undefined, departedAt: old }, 0)],
    { now: NOW }
  );
  assert.equal(viaDeparted[0].dateSource, 'departedAt');

  const viaCreated = findStalledConsignments(
    [trip({ updated_at: undefined, departedAt: undefined, dispatchTime: undefined, createdAt: old }, 0)],
    { now: NOW }
  );
  assert.equal(viaCreated[0].dateSource, 'createdAt');
});

test('a MySQL-style datetime is understood', () => {
  const rows = findStalledConsignments(
    [trip({ updated_at: '2026-05-01 06:00:00' })],
    { now: NOW }
  );
  assert.equal(rows.length, 1);
  assert.ok(rows[0].hoursSilent !== null && rows[0].hoursSilent > 700);
});

test('an unparseable date is treated as no date, not as the epoch', () => {
  const rows = findStalledConsignments([trip({ updated_at: 'not a date' })], { now: NOW });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].hoursSilent, null);
});

test('a future date does not produce a negative silence', () => {
  const rows = findStalledConsignments([trip({ status: 'LOADING' }, -48)], { now: NOW });
  // Clock skew should not read as "stalled for minus two days".
  for (const row of rows) assert.ok((row.hoursSilent ?? 0) >= 0);
});

// ── wagons ──────────────────────────────────────────────────────────────────

test('wagon ids are normalised the same way the fleet page normalises them', () => {
  // If these two disagree, the panel reports a different number of wagons
  // than the fleet page is actually withholding.
  const ids = wagonIdsOf({
    wagonLogs: [
      { wagonId: ' pxg-001 ' },
      { id: 'PXG-002' },
      { wagonId: 'PXG-001' }, // the same wagon, already counted
      { wagonId: '' },
      {},
    ],
  });

  assert.deepEqual(ids.sort(), ['PXG-001', 'PXG-002']);
});

test('the fleet page and this module agree on how a wagon id is read', () => {
  const src = readFileSync(
    join(__dirname, '..', '..', 'apps', 'web', 'src', 'lib', 'services', 'StateEngine.ts'),
    'utf8'
  );
  assert.ok(
    src.includes("(log.wagonId || log.id || '').trim().toUpperCase()"),
    'StateEngine changed how it reads a wagon id; wagonIdsOf in lib/stalled.ts must follow'
  );
});

test('a trip with no wagon log is still reported, and says it holds none', () => {
  const rows = findStalledConsignments([trip({ wagonLogs: [] }, 500)], { now: NOW });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].wagonsHeld, 0);
  assert.match(rows[0].reason, /holding no wagons/i);
});

// ── ordering and summary ────────────────────────────────────────────────────

test('the worst consignment sorts to the top', () => {
  const rows = findStalledConsignments(
    [
      trip({ id: 'a', tripId: 'TRIP-A' }, 100),
      trip({ id: 'c', tripId: 'TRIP-C', updated_at: undefined }),
      trip({ id: 'b', tripId: 'TRIP-B' }, 900),
    ],
    { now: NOW }
  );

  assert.deepEqual(
    rows.map((r) => r.tripId),
    ['TRIP-C', 'TRIP-B', 'TRIP-A'],
    'undated first, then longest silent'
  );
});

test('the summary counts each wagon once across consignments', () => {
  const rows = findStalledConsignments(
    [
      trip({ id: 'a', tripId: 'TRIP-A', wagonLogs: [{ wagonId: 'PXG-001' }, { wagonId: 'PXG-002' }] }, 900),
      // Shares PXG-002 — a double count here would overstate the loss.
      trip({ id: 'b', tripId: 'TRIP-B', wagonLogs: [{ wagonId: 'PXG-002' }, { wagonId: 'PXG-003' }] }, 100),
    ],
    { now: NOW }
  );

  const summary = summariseStalls(rows);
  assert.equal(summary.total, 2);
  assert.equal(summary.abandoned, 1);
  assert.equal(summary.overdue, 1);
  assert.equal(summary.wagonsHeld, 3);
});

test('an empty summary is zeroed, not undefined', () => {
  assert.deepEqual(summariseStalls([]), { overdue: 0, abandoned: 0, total: 0, wagonsHeld: 0 });
});

// ── which consignment is holding a wagon ────────────────────────────────────
//
// A different question from "what has gone wrong". The fleet register shows a
// wagon as IN_TRANSIT and somebody standing in the yard looking at that same
// wagon needs to know which train claims it — including when the train is
// perfectly on time and so is absent from the exception list.

test('a consignment well inside its window still counts as holding its wagons', () => {
  const fresh = trip({ status: 'IN_TRANSIT' }, 1);

  assert.deepEqual(findStalledConsignments([fresh], { now: NOW }), [], 'not an exception');

  const holders = listWagonHolders([fresh], { now: NOW });
  assert.equal(holders.length, 1, 'but it is certainly holding wagons');
  assert.equal(holders[0].wagonsHeld, 2);
  assert.equal(holders[0].stalled, false);
  assert.equal(holders[0].holding, true);
});

test('a closed consignment holds nothing', () => {
  const closed = [trip({ status: 'COMPLETED' }, 1), trip({ status: 'CANCELLED' }, 1)];
  assert.deepEqual(listWagonHolders(closed, { now: NOW }), []);
});

test('an overdue consignment appears in both lists, and agrees with itself', () => {
  const late = trip({ status: 'IN_TRANSIT' }, STALL_HOURS.IN_TRANSIT * 4);

  const exception = findStalledConsignments([late], { now: NOW })[0];
  const holder = listWagonHolders([late], { now: NOW })[0];

  assert.ok(exception && holder);
  assert.equal(holder.stalled, true);
  assert.equal(holder.tripId, exception.tripId);
  assert.equal(holder.wagonsHeld, exception.wagonsHeld);
  assert.equal(holder.severity, exception.severity);
  assert.equal(
    holder.thresholdHours,
    exception.thresholdHours,
    'the two pages must quote the same bar for the same trip'
  );
});

test('holders are listed worst first, so the oldest claim is at the top', () => {
  const rows = listWagonHolders(
    [
      trip({ id: 'a', tripId: 'TRIP-A', status: 'IN_TRANSIT' }, 2),
      trip({ id: 'b', tripId: 'TRIP-B', status: 'IN_TRANSIT' }, 400),
      trip({ id: 'c', tripId: 'TRIP-C', status: 'IN_TRANSIT' }, 40),
    ],
    { now: NOW }
  );

  assert.deepEqual(rows.map((r) => r.tripId), ['TRIP-B', 'TRIP-C', 'TRIP-A']);
});

test('every wagon the fleet page withholds is explained by exactly one holder', () => {
  /*
   * The guarantee the fleet page depends on: if a wagon is unavailable, some
   * row on that page says which consignment has it. A wagon counted in use
   * but absent from every holder row is the original bug all over again --
   * unavailable, with nothing on screen saying why.
   */
  const fleetTrips = [
    trip({ id: 'a', tripId: 'TRIP-A', status: 'IN_TRANSIT', wagonLogs: [{ wagonId: 'PXG-001' }] }, 1),
    trip({ id: 'b', tripId: 'TRIP-B', status: 'LOADING', wagonLogs: [{ wagonId: 'PXG-002' }, { wagonId: 'PXG-003' }] }, 300),
    trip({ id: 'c', tripId: 'TRIP-C', status: 'COMPLETED', wagonLogs: [{ wagonId: 'PXG-004' }] }, 5),
  ];

  // What getDynamicWagonFleet would withhold: wagons on any non-final trip.
  const withheld = new Set<string>();
  for (const t of fleetTrips) {
    if (t.status === 'COMPLETED' || t.status === 'CANCELLED') continue;
    for (const log of t.wagonLogs) withheld.add(log.wagonId);
  }

  const explained = new Set<string>();
  for (const row of listWagonHolders(fleetTrips, { now: NOW })) {
    for (const id of row.wagonIds) explained.add(id);
  }

  assert.deepEqual(
    [...withheld].sort(),
    [...explained].sort(),
    'a wagon is unavailable with nothing on the page accounting for it'
  );
});

// ── wording ─────────────────────────────────────────────────────────────────

test('silence is described in units a person reads', () => {
  assert.equal(describeSilence(null), 'no date on the record');
  assert.equal(describeSilence(0.5), 'under an hour');
  assert.equal(describeSilence(1), '1 hr');
  assert.equal(describeSilence(19), '19 hrs');
  assert.equal(describeSilence(48), '2 days');
  assert.equal(describeSilence(76), '3 days 4 hrs');
  assert.equal(describeSilence(25 * 24 + 1), '25 days 1 hr');
});
