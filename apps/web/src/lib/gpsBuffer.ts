/**
 * Bueno Freight OS — holding positions through a coverage gap
 *
 * An escort officer reports from a phone, over a mobile connection, along a
 * corridor that does not have continuous coverage. Before this, a fix taken
 * where there was no signal was simply lost: the POST failed and nothing
 * kept it. The trail then showed a straight line across the gap, as though
 * the train had gone somewhere it may not have gone.
 *
 * So fixes are written to the handset first and sent afterwards. What is on
 * the phone is the record; the server copy is a sync of it.
 *
 * TWO DECISIONS WORTH KNOWING ABOUT
 *
 * `recordedAt` is stamped here, on the handset, when the fix is taken — not
 * on the server when it arrives. That is the entire point. A backlog
 * flushed on reconnect would otherwise land within a second of itself and
 * the map would show the train standing still for an hour and then crossing
 * sixty kilometres instantly.
 *
 * Nothing is dropped from the buffer until the server confirms it. A flush
 * that fails halfway is retried whole, and the server discards what it
 * already holds (tripId + recordedAt identifies a fix). Losing a position
 * is worse than sending it twice.
 */

export interface GpsFix {
  tripId: string;
  lat: number;
  lng: number;
  speed?: number;
  heading?: number;
  accuracy?: number;
  batteryLevel?: number;
  officerPhone?: string;
  signalQuality?: string;
  /** ISO 8601, stamped on the handset when the fix was taken. */
  recordedAt: string;
}

export const BUFFER_KEY = 'bueno_gps_buffer';

/**
 * One fix a minute.
 *
 * A freight train at 60 km/h covers a kilometre in a minute, which is finer
 * than the map is read at. The previous behaviour reported as fast as the
 * handset would produce a fix — several a second — which on an eight-hour
 * run to Moniya is a flat battery, a large mobile bill and tens of thousands
 * of rows describing a journey that forty would have described adequately.
 */
export const MIN_INTERVAL_MS = 60_000;

/**
 * Report sooner than the interval if the train has clearly moved.
 *
 * Covers the case the time rule handles badly: a train accelerating out of a
 * siding, where a minute is several kilometres and the first part of the
 * journey would otherwise be a straight line drawn from the siding.
 */
export const SIGNIFICANT_MOVE_M = 1_500;

/** Most fixes the handset will hold. Beyond this the oldest are dropped. */
export const MAX_BUFFERED = 720;

/** Most fixes to put in one request. Must not exceed the server's limit. */
export const MAX_PER_REQUEST = 240;

/** Metres between two positions. */
export function distanceMetres(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number
): number {
  const R = 6_371_000;
  const toRad = (d: number) => (d * Math.PI) / 180;

  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;

  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}

export interface ThrottleState {
  /** When the last fix was kept, in epoch ms. Null before the first. */
  lastKeptAt: number | null;
  lastLat: number | null;
  lastLng: number | null;
}

/**
 * Should this fix be kept, or is it one of the many the handset produces
 * between the ones worth recording?
 *
 * The first fix of a run is always kept: an officer who has just started
 * tracking needs to see something reach the control room, and a train at a
 * siding may not move enough to trip the distance rule for some time.
 */
export function shouldKeep(
  state: ThrottleState,
  lat: number,
  lng: number,
  now: number,
  intervalMs: number = MIN_INTERVAL_MS,
  moveMetres: number = SIGNIFICANT_MOVE_M
): boolean {
  if (state.lastKeptAt === null) return true;
  if (now - state.lastKeptAt >= intervalMs) return true;

  if (state.lastLat !== null && state.lastLng !== null) {
    return distanceMetres(state.lastLat, state.lastLng, lat, lng) >= moveMetres;
  }
  return false;
}

/** Add a fix, oldest first, dropping the oldest once the cap is reached. */
export function enqueue(buffer: GpsFix[], fix: GpsFix, max: number = MAX_BUFFERED): GpsFix[] {
  const next = [...buffer, fix];
  /*
   * When the cap is hit the OLDEST go.
   *
   * A full buffer means a very long outage, and in that case the recent part
   * of the journey is what anybody will act on. Dropping the newest instead
   * would keep a stale head and lose the train's actual position.
   */
  return next.length <= max ? next : next.slice(next.length - max);
}

/** The oldest fixes, to send first, so the trail fills in order. */
export function nextBatch(buffer: GpsFix[], size: number = MAX_PER_REQUEST): GpsFix[] {
  return buffer.slice(0, Math.max(0, size));
}

/**
 * Remove what the server confirmed, by identity rather than by count.
 *
 * Counting would be wrong: fixes can be added to the buffer while a request
 * is in flight, and dropping "the first n" would then discard positions that
 * were never sent.
 */
export function removeConfirmed(buffer: GpsFix[], confirmed: GpsFix[]): GpsFix[] {
  const sent = new Set(confirmed.map((f) => `${f.tripId}|${f.recordedAt}`));
  return buffer.filter((f) => !sent.has(`${f.tripId}|${f.recordedAt}`));
}

/** Everything buffered for one consignment. */
export function forTrip(buffer: GpsFix[], tripId: string): GpsFix[] {
  return buffer.filter((f) => f.tripId === tripId);
}

// ── Persistence ─────────────────────────────────────────────────────────────
//
// Thin, and separate from the logic above, so the rules can be tested without
// a browser. Every read is defensive: a corrupt buffer must not stop an
// officer tracking a train.

type Storage = Pick<globalThis.Storage, 'getItem' | 'setItem' | 'removeItem'>;

function store(): Storage | null {
  try {
    return typeof window !== 'undefined' && window.localStorage ? window.localStorage : null;
  } catch {
    // Private browsing and some embedded webviews throw on access.
    return null;
  }
}

export function readBuffer(storage: Storage | null = store()): GpsFix[] {
  if (!storage) return [];
  try {
    const raw = storage.getItem(BUFFER_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];

    return parsed.filter(
      (f: any) =>
        f &&
        typeof f.tripId === 'string' &&
        f.tripId !== '' &&
        Number.isFinite(f.lat) &&
        Number.isFinite(f.lng) &&
        typeof f.recordedAt === 'string'
    );
  } catch {
    return [];
  }
}

export function writeBuffer(buffer: GpsFix[], storage: Storage | null = store()): void {
  if (!storage) return;
  try {
    storage.setItem(BUFFER_KEY, JSON.stringify(buffer));
  } catch {
    /*
     * Out of quota. Keep the most recent half rather than losing the lot:
     * a trimmed trail is still a trail.
     */
    try {
      storage.setItem(BUFFER_KEY, JSON.stringify(buffer.slice(-Math.floor(MAX_BUFFERED / 2))));
    } catch {
      // Nothing more to be done; the fix in hand is still posted directly.
    }
  }
}
