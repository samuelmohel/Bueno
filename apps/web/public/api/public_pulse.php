<?php
/**
 * Bueno Freight OS — Public corridor activity
 *
 *   GET /api/public_pulse.php
 *
 * Feeds the strip on the landing page that shows the operation is running.
 * That strip used to be fabricated: an invented consignment number, an
 * invented officer, a progress bar at a fixed 58%, and a speed produced by
 * `70 + Math.random() * 10`. It also carried a real customer's name attached
 * to a shipment that did not exist. A visitor reads a panel like that as
 * evidence; it was not evidence of anything.
 *
 * This returns counts, and only counts.
 *
 * What is deliberately NOT here, and why:
 *
 *   - No staff names and no on-duty state. The page is public. A strip that
 *     says which officer is at which siding also says, every minute of every
 *     night, which sidings have nobody on them.
 *   - No customer names. Who ships with us, and how often, is commercially
 *     theirs, not ours to publish.
 *   - No consignment references. They are the key to public_track.php, so
 *     listing them would hand over every consignment on the corridor.
 *   - No positions. A live map of where loaded trains are is a shopping list.
 *
 * What remains is the shape of the day's work: how many trains are moving,
 * how many wagons were loaded, when the last train left and from where. All
 * of it true, none of it attributable.
 */

declare(strict_types=1);

require_once __DIR__ . '/_lib/bootstrap.php';

if (Http::method() !== 'GET') {
    Response::error('Method not allowed.', 405);
}

// Cheap query, public endpoint, so the limit is about keeping it from being
// used as a free heartbeat by someone else's monitoring.
RateLimit::enforce('pulse:' . Http::clientIp(), Config::int('PULSE_RATE', 120), 300);

/** Statuses that mean a train is on the corridor right now. */
const PULSE_MOVING = ['IN_TRANSIT', 'ARRIVED', 'RETURNING_EMPTY'];

/** Statuses that mean work is happening at a siding right now. */
const PULSE_AT_SIDING = ['LOADING', 'PENDING_DISPATCH', 'UNLOADING'];

/** Terminal codes to names. Mirrors public_track.php. */
const PULSE_TERMINALS = [
    'EWK'  => 'Ewekoro',
    'PAPA' => 'Papalanto',
    'ITO'  => 'Itori',
    'MNY'  => 'Moniya',
    'MONI' => 'Moniya',
    'ILR'  => 'Ilorin',
    'APT'  => 'Apapa',
    'IDD'  => 'Iddo',
    'DGB'  => 'Ibadan',
    'ENL'  => 'ENL Terminal',
];

/**
 * Count trips whose status is in the given set.
 *
 * Built with placeholders rather than interpolation even though the values
 * are constants in this file: a list that is safe today is one edit away
 * from taking a request parameter.
 */
function pulse_count_by_status(array $statuses): int
{
    if ($statuses === []) {
        return 0;
    }
    $marks = implode(',', array_fill(0, count($statuses), '?'));
    $stmt  = Db::conn()->prepare(
        "SELECT COUNT(*) FROM bueno_trips WHERE status IN ($marks)"
    );
    $stmt->execute(array_values($statuses));
    return (int) $stmt->fetchColumn();
}

$movingNow   = 0;
$atSiding    = 0;
$wagonsToday = 0;
$lastDispatch = null;
$lastSiding   = null;
$degraded     = false;

try {
    $movingNow = pulse_count_by_status(PULSE_MOVING);
    $atSiding  = pulse_count_by_status(PULSE_AT_SIDING);

    // Wagons loaded today. Counted from the wagon logs of trips that left
    // today rather than from the fleet table, because a wagon's status is
    // derived and says nothing about when it was worked.
    $since = gmdate('Y-m-d') . 'T00:00:00Z';
    $stmt  = Db::conn()->prepare(
        'SELECT wagonLogsText
           FROM bueno_trips
          WHERE COALESCE(departedAt, dispatchTime, createdAt) >= ?'
    );
    $stmt->execute([$since]);

    foreach ($stmt->fetchAll() as $row) {
        $raw = $row['wagonLogsText'] ?? null;
        if ($raw === null || $raw === '') {
            continue;
        }
        $decoded = json_decode((string) $raw, true);
        if (is_array($decoded)) {
            $wagonsToday += count($decoded);
        }
    }

    // The most recent departure, to the hour and the siding — not the trip.
    $stmt = Db::conn()->prepare(
        'SELECT origin, COALESCE(departedAt, dispatchTime) AS leftAt
           FROM bueno_trips
          WHERE COALESCE(departedAt, dispatchTime) IS NOT NULL
            AND COALESCE(departedAt, dispatchTime) <> \'\'
          ORDER BY COALESCE(departedAt, dispatchTime) DESC
          LIMIT 1'
    );
    $stmt->execute();
    $last = $stmt->fetch();

    if ($last !== false) {
        $ts = strtotime((string) $last['leftAt']);
        if ($ts !== false) {
            // Hour and minute only. The full timestamp, repeated daily, is a
            // timetable of when loaded trains leave an unmanned siding.
            $lastDispatch = gmdate('H:i', $ts);
        }
        $code       = (string) ($last['origin'] ?? '');
        $lastSiding = PULSE_TERMINALS[$code] ?? ($code !== '' ? $code : null);
    }
} catch (Throwable $e) {
    // A marketing strip must never be the reason the page fails. Log it, and
    // answer with what we have; the client hides any figure that is null.
    error_log('[bueno][pulse] ' . $e->getMessage());
    $degraded = true;
}

Response::json([
    'status' => 'success',
    'data'   => [
        'movingNow'    => $movingNow,
        'atSiding'     => $atSiding,
        'wagonsToday'  => $wagonsToday,
        'lastDispatch' => $lastDispatch,
        'lastSiding'   => $lastSiding,
        'degraded'     => $degraded,
    ],
    'serverTime' => gmdate('Y-m-d\TH:i:s\Z'),
], 200);
