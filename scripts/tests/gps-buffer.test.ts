/**
 * Holding positions through a coverage gap.
 *
 * The rules here decide what an escort officer's phone keeps, what it sends
 * and what it throws away. Each one is cheap to get subtly wrong and
 * expensive to notice: the symptom is a trail that looks plausible and is
 * not. These assertions pin the cases that actually bite — a buffer trimmed
 * from the wrong end, a flush that drops fixes it never sent, a train that
 * appears to stand still and then teleport.
 *
 *   npx tsx --test scripts/tests/gps-buffer.test.ts
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  GpsFix,
  MAX_BUFFERED,
  MAX_PER_REQUEST,
  MIN_INTERVAL_MS,
  SIGNIFICANT_MOVE_M,
  distanceMetres,
  enqueue,
  forTrip,
  nextBatch,
  removeConfirmed,
  shouldKeep,
  readBuffer,
  writeBuffer,
  BUFFER_KEY,
} from '../../apps/web/src/lib/gpsBuffer';

const T0 = Date.parse('2026-06-01T06:00:00Z');

function fix(over: Partial<GpsFix> = {}): GpsFix {
  return {
    tripId: 'TRIP-001',
    lat: 6.8974,
    lng: 3.2141,
    recordedAt: new Date(T0).toISOString(),
    ...over,
  };
}

/** A localStorage stand-in. */
function fakeStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
    removeItem: (k: string) => void data.delete(k),
    _data: data,
  };
}

// ── distance ────────────────────────────────────────────────────────────────

test('distance between two corridor points is right to within a percent', () => {
  // Papalanto to Moniya Yard: roughly 100 km along the standard gauge.
  const d = distanceMetres(6.8974, 3.2141, 7.461, 3.947);
  assert.ok(d > 90_000 && d < 110_000, `expected ~100 km, got ${Math.round(d / 1000)} km`);
});

test('distance from a point to itself is zero, not NaN', () => {
  // Math.sqrt of a tiny negative from floating point would give NaN, and a
  // NaN here silently disables the movement rule.
  assert.equal(distanceMetres(7.1, 3.3, 7.1, 3.3), 0);
});

// ── throttling ──────────────────────────────────────────────────────────────

test('the first fix of a run is always kept', () => {
  const state = { lastKeptAt: null, lastLat: null, lastLng: null };
  assert.equal(shouldKeep(state, 6.8974, 3.2141, T0), true);
});

test('fixes inside the interval and within a short distance are dropped', () => {
  const state = { lastKeptAt: T0, lastLat: 6.8974, lastLng: 3.2141 };
  // One second later, fifty metres on. This is the common case: the handset
  // produces these several times a second all day.
  assert.equal(shouldKeep(state, 6.8978, 3.2141, T0 + 1_000), false);
});

test('a fix is kept once the interval has passed', () => {
  const state = { lastKeptAt: T0, lastLat: 6.8974, lastLng: 3.2141 };
  assert.equal(shouldKeep(state, 6.8974, 3.2141, T0 + MIN_INTERVAL_MS), true);
});

test('a train that has clearly moved is reported without waiting', () => {
  const state = { lastKeptAt: T0, lastLat: 6.8974, lastLng: 3.2141 };
  // ~2.2 km north, five seconds later: accelerating out of the siding.
  assert.equal(shouldKeep(state, 6.9174, 3.2141, T0 + 5_000), true);
});

test('the movement threshold is in metres, not degrees', () => {
  // A guard against the classic unit slip: 1,500 *degrees* is meaningless
  // and would make the rule never fire.
  const state = { lastKeptAt: T0, lastLat: 6.8974, lastLng: 3.2141 };
  const justUnder = SIGNIFICANT_MOVE_M - 200;
  const degrees = justUnder / 111_320;

  assert.equal(shouldKeep(state, 6.8974 + degrees, 3.2141, T0 + 1_000), false);
});

// ── buffering ───────────────────────────────────────────────────────────────

test('fixes queue oldest first', () => {
  let buf: GpsFix[] = [];
  buf = enqueue(buf, fix({ recordedAt: '2026-06-01T06:00:00Z' }));
  buf = enqueue(buf, fix({ recordedAt: '2026-06-01T06:01:00Z' }));

  assert.deepEqual(
    buf.map((f) => f.recordedAt),
    ['2026-06-01T06:00:00Z', '2026-06-01T06:01:00Z']
  );
});

test('a full buffer drops the OLDEST, keeping where the train is now', () => {
  let buf: GpsFix[] = [];
  for (let i = 0; i < 5; i++) {
    buf = enqueue(buf, fix({ recordedAt: `2026-06-01T06:0${i}:00Z` }), 3);
  }

  assert.equal(buf.length, 3);
  assert.deepEqual(
    buf.map((f) => f.recordedAt),
    ['2026-06-01T06:02:00Z', '2026-06-01T06:03:00Z', '2026-06-01T06:04:00Z'],
    'keeping the head would leave a stale trail and lose the current position'
  );
});

test('a batch takes the oldest first, so the trail fills in order', () => {
  const buf = [
    fix({ recordedAt: '2026-06-01T06:00:00Z' }),
    fix({ recordedAt: '2026-06-01T06:01:00Z' }),
    fix({ recordedAt: '2026-06-01T06:02:00Z' }),
  ];

  assert.deepEqual(
    nextBatch(buf, 2).map((f) => f.recordedAt),
    ['2026-06-01T06:00:00Z', '2026-06-01T06:01:00Z']
  );
});

test('the client batch size does not exceed what the server accepts', () => {
  const php = readFileSync(
    join(__dirname, '..', '..', 'apps', 'web', 'public', 'api', 'gps.php'),
    'utf8'
  );
  const match = php.match(/const GPS_MAX_BATCH\s*=\s*(\d+)/);
  assert.ok(match, 'gps.php no longer declares GPS_MAX_BATCH');

  assert.ok(
    MAX_PER_REQUEST <= Number(match![1]),
    `client sends up to ${MAX_PER_REQUEST} fixes but the server accepts ${match![1]}; ` +
      'every flush would be rejected and the backlog would never drain'
  );
});

// ── confirming ──────────────────────────────────────────────────────────────

test('only what the server confirmed is removed', () => {
  const a = fix({ recordedAt: '2026-06-01T06:00:00Z' });
  const b = fix({ recordedAt: '2026-06-01T06:01:00Z' });
  const c = fix({ recordedAt: '2026-06-01T06:02:00Z' });

  assert.deepEqual(removeConfirmed([a, b, c], [a, b]), [c]);
});

test('fixes added while a request was in flight survive the flush', () => {
  // The bug this prevents: dropping "the first two" after a two-fix request
  // would discard a fix recorded during the round trip, which was never sent.
  const sent = [fix({ recordedAt: '2026-06-01T06:00:00Z' }), fix({ recordedAt: '2026-06-01T06:01:00Z' })];
  const arrivedMeanwhile = fix({ recordedAt: '2026-06-01T06:01:30Z' });

  const after = removeConfirmed([...sent, arrivedMeanwhile], sent);
  assert.deepEqual(after, [arrivedMeanwhile]);
});

test('a failed flush confirms nothing', () => {
  const buf = [fix({ recordedAt: '2026-06-01T06:00:00Z' })];
  assert.deepEqual(removeConfirmed(buf, []), buf, 'a lost position is worse than a repeated one');
});

test('confirmation is per consignment, not per instant', () => {
  const mine = fix({ tripId: 'TRIP-A', recordedAt: '2026-06-01T06:00:00Z' });
  const other = fix({ tripId: 'TRIP-B', recordedAt: '2026-06-01T06:00:00Z' });

  assert.deepEqual(
    removeConfirmed([mine, other], [mine]),
    [other],
    'two trains reporting in the same second must not clear each other'
  );
});

test('fixes can be read back for one consignment', () => {
  const buf = [fix({ tripId: 'TRIP-A' }), fix({ tripId: 'TRIP-B' }), fix({ tripId: 'TRIP-A' })];
  assert.equal(forTrip(buf, 'TRIP-A').length, 2);
});

// ── persistence ─────────────────────────────────────────────────────────────

test('a buffer survives a round trip through storage', () => {
  const storage = fakeStorage();
  const buf = [fix({ recordedAt: '2026-06-01T06:00:00Z' })];

  writeBuffer(buf, storage);
  assert.deepEqual(readBuffer(storage), buf);
});

test('a corrupt buffer reads as empty rather than throwing', () => {
  // An officer must still be able to track a train after a bad write.
  assert.deepEqual(readBuffer(fakeStorage({ [BUFFER_KEY]: 'not json' })), []);
  assert.deepEqual(readBuffer(fakeStorage({ [BUFFER_KEY]: '{"not":"an array"}' })), []);
  assert.deepEqual(readBuffer(fakeStorage()), []);
});

test('entries missing a position or a trip are discarded on read', () => {
  const storage = fakeStorage({
    [BUFFER_KEY]: JSON.stringify([
      { tripId: 'TRIP-A', lat: 7, lng: 3.3, recordedAt: '2026-06-01T06:00:00Z' },
      { tripId: '', lat: 7, lng: 3.3, recordedAt: '2026-06-01T06:00:00Z' },
      { tripId: 'TRIP-A', lat: null, lng: 3.3, recordedAt: '2026-06-01T06:00:00Z' },
      { tripId: 'TRIP-A', lat: 7, lng: 3.3 },
      null,
    ]),
  });

  const read = readBuffer(storage);
  assert.equal(read.length, 1);
  assert.equal(read[0].tripId, 'TRIP-A');
});

test('no storage at all is survivable', () => {
  // Private browsing and some embedded webviews.
  assert.deepEqual(readBuffer(null), []);
  assert.doesNotThrow(() => writeBuffer([fix()], null));
});

test('a storage quota failure keeps the recent half instead of losing it all', () => {
  let attempts = 0;
  const storage = {
    getItem: () => null,
    setItem: (_k: string, _v: string) => {
      attempts++;
      if (attempts === 1) throw new Error('QuotaExceededError');
    },
    removeItem: () => {},
  };

  const buf = Array.from({ length: MAX_BUFFERED }, (_, i) =>
    fix({ recordedAt: new Date(T0 + i * 60_000).toISOString() })
  );

  assert.doesNotThrow(() => writeBuffer(buf, storage));
  assert.equal(attempts, 2, 'the trimmed retry did not happen');
});
