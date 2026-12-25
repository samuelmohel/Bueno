/**
 * Bueno Freight OS — stalled consignment detection
 *
 * A wagon's status is not stored anywhere. It is derived at read time from the
 * trips that are still open: StateEngine.getDynamicWagonFleet treats every
 * trip that is neither COMPLETED nor CANCELLED as holding its wagons, and
 * counts them out of the available fleet.
 *
 * That is the correct rule while a train is running. It becomes a quiet
 * accounting fault the moment a consignment is abandoned rather than closed —
 * a trip opened at a siding and never finished keeps its rake out of the
 * fleet for ever, and nothing anywhere says so. The wagons simply stop being
 * offered for loading. Somebody notices at stocktake, months later, that the
 * registry says 46 hoppers and the yard has 46 hoppers but the system will
 * only allocate 31 of them.
 *
 * This module finds those consignments so they can be closed or cancelled.
 *
 * WHAT "STALLED" MEANS HERE
 *
 * Not "late". We do not have real timetables, and a train held for a path at
 * Kajola is not a data problem. The thresholds below are deliberately
 * generous — well past any plausible run on the corridor — because the thing
 * being detected is abandonment, and a panel that cries wolf about ordinary
 * delays is a panel people stop reading.
 *
 * WHAT WE MEASURE AGAINST
 *
 * bueno_trips carries `updated_at`, written by Collection::write on every
 * save. There is no per-status timestamp, so we cannot say when a consignment
 * entered the state it is in. What we can say — and what actually matters —
 * is that nobody has touched the record at all. A consignment moving through
 * its stages gets written at every stage; one that has had no write in four
 * days has been forgotten, whatever status it carries.
 *
 * So the figure reported is "no update for X", never "late by X". The wording
 * in the panel matches.
 */

/** Statuses in which a consignment still holds its wagons out of the fleet. */
export const ACTIVE_STATUSES = [
  'LOADING',
  'PENDING_DISPATCH',
  'IN_TRANSIT',
  'ARRIVED',
  'UNLOADING',
  'RETURNING_EMPTY',
] as const;

export type ActiveStatus = (typeof ACTIVE_STATUSES)[number];

/**
 * Hours of silence before a consignment in each status is worth a look.
 *
 * Reasoning, so these can be argued with rather than guessed at again:
 *
 *   LOADING           24   A rake loads in hours. A full day of silence at a
 *                          siding means loading stopped and nobody said so.
 *   PENDING_DISPATCH  24   Waiting on a path is normal; waiting a day with no
 *                          note on the record is not.
 *   IN_TRANSIT        72   The longest run on the terminal registry is
 *                          Lagos–Kaduna. Three days covers it with room for a
 *                          crew change and a held path.
 *   ARRIVED           24   The train is at the yard. Somebody should have
 *                          started the discharge tally.
 *   UNLOADING         24   Same reasoning as loading, with the tally open.
 *   RETURNING_EMPTY  120   The empty return is the lowest priority movement on
 *                          the network and genuinely does sit for days.
 *
 * Raise or lower them here; the panel and its test both read this table.
 */
export const STALL_HOURS: Readonly<Record<string, number>> = {
  LOADING: 24,
  PENDING_DISPATCH: 24,
  IN_TRANSIT: 72,
  ARRIVED: 24,
  UNLOADING: 24,
  RETURNING_EMPTY: 120,
};

/**
 * Past this multiple of its threshold a consignment is not late, it is lost.
 * Separated out because the two want different handling: an overdue trip
 * wants a phone call to the siding, an abandoned one wants closing.
 */
export const ABANDONED_MULTIPLIER = 3;

export type StallSeverity = 'OVERDUE' | 'ABANDONED';

export interface StalledConsignment {
  /** The business identifier a siding actually uses. */
  tripId: string;
  /** Surrogate id, for writing back. */
  id: string;
  company: string;
  origin: string;
  destination: string;
  status: string;
  /** Hours since the record was last written, or null if it carries no date. */
  hoursSilent: number | null;
  /** The threshold it passed, for showing the reader what the bar was. */
  thresholdHours: number;
  severity: StallSeverity;
  /** Which field the date came from, so a reader can judge it. */
  dateSource: string;
  wagonIds: string[];
  wagonsHeld: number;
  /** Whoever last has their name on it, for the phone call. */
  lastOfficer: string;
  /** One sentence, plain English, ready to render. */
  reason: string;
  /** Set by listWagonHolders: this trip is holding wagons right now. */
  holding?: boolean;
  /** Set by listWagonHolders: true if it is also past its threshold. */
  stalled?: boolean;
}

export interface StallSummary {
  overdue: number;
  abandoned: number;
  total: number;
  /** Wagons held out of the fleet by stalled consignments specifically. */
  wagonsHeld: number;
}

/** Parse any of the date shapes the trip record uses. Returns epoch ms. */
function parseWhen(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number' && Number.isFinite(value)) return value;

  const raw = String(value).trim();
  if (raw === '') return null;

  const ms = Date.parse(raw);
  if (Number.isFinite(ms)) return ms;

  // "2026-03-14 08:21:00" — valid in MySQL, not in every JS engine.
  const sqlish = Date.parse(raw.replace(' ', 'T') + (/[Zz+]|\d{2}:\d{2}$/.test(raw) ? '' : 'Z'));
  return Number.isFinite(sqlish) ? sqlish : null;
}

/**
 * When was this record last touched?
 *
 * updated_at is the honest answer. The rest are fallbacks for records written
 * before migration 004 added the column, in rough order of how recent they
 * are likely to be.
 */
function lastTouched(trip: any): { at: number | null; source: string } {
  const candidates: Array<[string, unknown]> = [
    ['updated_at', trip?.updated_at],
    ['updatedAt', trip?.updatedAt],
    ['completedAt', trip?.completedAt],
    ['departedAt', trip?.departedAt],
    ['dispatchTime', trip?.dispatchTime],
    ['createdAt', trip?.createdAt],
  ];

  for (const [source, value] of candidates) {
    const at = parseWhen(value);
    if (at !== null) return { at, source };
  }
  return { at: null, source: 'none' };
}

/**
 * The wagons a trip is holding.
 *
 * Deliberately the same normalisation as StateEngine.getDynamicWagonFleet —
 * if the two disagree, the panel reports a different number of wagons than
 * the fleet page withholds, which is worse than not reporting at all.
 */
export function wagonIdsOf(trip: any): string[] {
  const logs = Array.isArray(trip?.wagonLogs) ? trip.wagonLogs : [];
  const seen = new Set<string>();

  for (const log of logs) {
    const id = String(log?.wagonId ?? log?.id ?? '').trim().toUpperCase();
    if (id !== '') seen.add(id);
  }
  return [...seen];
}

function plural(n: number, one: string, many: string): string {
  return n === 1 ? one : many;
}

/** "3 days 4 hrs", "19 hrs", "just now" — for a reader, not a log. */
export function describeSilence(hours: number | null): string {
  if (hours === null) return 'no date on the record';
  if (hours < 1) return 'under an hour';
  if (hours < 48) return `${Math.floor(hours)} ${plural(Math.floor(hours), 'hr', 'hrs')}`;

  const days = Math.floor(hours / 24);
  const rem = Math.floor(hours % 24);
  return rem === 0
    ? `${days} ${plural(days, 'day', 'days')}`
    : `${days} ${plural(days, 'day', 'days')} ${rem} ${plural(rem, 'hr', 'hrs')}`;
}

export interface FindOptions {
  /** Defaults to now. Injected so the test is not a clock race. */
  now?: number;
  /** Override the table above, e.g. from system settings later. */
  thresholds?: Readonly<Record<string, number>>;
}

/**
 * EVERY open consignment holding wagons, stalled or not, worst first.
 *
 * Separate from findStalledConsignments on purpose. That one answers "what
 * has gone wrong"; this answers "why is this wagon not available", which is
 * a different and more common question — and one the fleet page could not
 * answer. A wagon dispatched an hour ago is correctly unavailable and
 * correctly absent from the exception list, so somebody looking at the fleet
 * register saw IN_TRANSIT with no way to find out which train.
 *
 * The trip reference was in fact on the page, inside a nine-pixel uppercase
 * badge appended to the status. Present and unreadable is not the same as
 * shown.
 */
export function listWagonHolders(
  trips: any[] | null | undefined,
  options: FindOptions = {}
): StalledConsignment[] {
  const now = options.now ?? Date.now();
  const thresholds = options.thresholds ?? STALL_HOURS;

  // Reuse the same row builder by asking for a zero threshold on every
  // status, so one consignment cannot be described two different ways on two
  // different pages.
  const everything: Record<string, number> = {};
  for (const status of ACTIVE_STATUSES) everything[status] = 0;

  return findStalledConsignments(trips, { now, thresholds: everything }).map((row) => {
    const real = thresholds[row.status];
    const stalled =
      row.hoursSilent === null || (typeof real === 'number' && row.hoursSilent >= real);

    return {
      ...row,
      thresholdHours: typeof real === 'number' ? real : row.thresholdHours,
      // A trip inside its window is simply working, not overdue.
      severity: stalled ? row.severity : ('OVERDUE' as StallSeverity),
      holding: true,
      stalled,
    };
  });
}

/**
 * Every open consignment that has gone quiet for longer than its status
 * allows, worst first.
 *
 * A record with no usable date at all is included rather than skipped: an
 * active trip that carries no date is itself a fault, and it is holding
 * wagons either way.
 */
export function findStalledConsignments(
  trips: any[] | null | undefined,
  options: FindOptions = {}
): StalledConsignment[] {
  const now = options.now ?? Date.now();
  const thresholds = options.thresholds ?? STALL_HOURS;
  const rows: StalledConsignment[] = [];

  for (const trip of Array.isArray(trips) ? trips : []) {
    const status = String(trip?.status ?? '').trim().toUpperCase();

    // COMPLETED and CANCELLED have released their wagons; anything unknown is
    // left alone rather than guessed at, since a status this module has never
    // heard of has no threshold to judge it by.
    if (!(ACTIVE_STATUSES as readonly string[]).includes(status)) continue;

    const thresholdHours = thresholds[status];
    if (typeof thresholdHours !== 'number') continue;

    const { at, source } = lastTouched(trip);
    const hoursSilent = at === null ? null : Math.max(0, (now - at) / 3_600_000);

    if (hoursSilent !== null && hoursSilent < thresholdHours) continue;

    const wagonIds = wagonIdsOf(trip);
    const tripId = String(trip?.tripId ?? trip?.id ?? '').trim();
    const severity: StallSeverity =
      hoursSilent === null || hoursSilent >= thresholdHours * ABANDONED_MULTIPLIER
        ? 'ABANDONED'
        : 'OVERDUE';

    const held =
      wagonIds.length === 0
        ? 'It is holding no wagons.'
        : `It is holding ${wagonIds.length} ${plural(wagonIds.length, 'wagon', 'wagons')} out of the fleet.`;

    const reason =
      hoursSilent === null
        ? `This consignment is ${status} but carries no date, so there is no way to tell how long it has been open. ${held}`
        : `This consignment has been ${status} with no update for ${describeSilence(hoursSilent)}. ${held}`;

    rows.push({
      tripId,
      id: String(trip?.id ?? '').trim(),
      company: String(trip?.company ?? '').trim() || 'Unnamed client',
      origin: String(trip?.origin ?? '').trim(),
      destination: String(trip?.destination ?? '').trim(),
      status,
      hoursSilent,
      thresholdHours,
      severity,
      dateSource: source,
      wagonIds,
      wagonsHeld: wagonIds.length,
      lastOfficer:
        String(trip?.escortOfficerName ?? '').trim() ||
        String(trip?.cargoOfficerName ?? '').trim() ||
        String(trip?.unloadingOfficerName ?? '').trim() ||
        '',
      reason,
    });
  }

  // Worst first: undated, then longest silent. Wagons held breaks a tie, so
  // the consignment costing the most rolling stock sorts above an empty one.
  rows.sort((a, b) => {
    if (a.hoursSilent === null && b.hoursSilent !== null) return -1;
    if (b.hoursSilent === null && a.hoursSilent !== null) return 1;
    const diff = (b.hoursSilent ?? 0) - (a.hoursSilent ?? 0);
    return diff !== 0 ? diff : b.wagonsHeld - a.wagonsHeld;
  });

  return rows;
}

/** Headline figures for the panel. Wagons are counted once across trips. */
export function summariseStalls(rows: StalledConsignment[]): StallSummary {
  const wagons = new Set<string>();
  let overdue = 0;
  let abandoned = 0;

  for (const row of rows) {
    if (row.severity === 'ABANDONED') abandoned++;
    else overdue++;
    for (const id of row.wagonIds) wagons.add(id);
  }

  return { overdue, abandoned, total: rows.length, wagonsHeld: wagons.size };
}
