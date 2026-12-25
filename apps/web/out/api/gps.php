<?php
/**
 * Bueno Freight OS — Corridor GPS telemetry
 *
 *   GET  /api/gps.php?tripId=…        latest fix + breadcrumb trail
 *   GET  /api/gps.php?locomotiveId=…  same, by locomotive
 *   POST /api/gps.php {tripId, lat, lng, …}   record a position
 *
 * Append-only, so it does not use the generic collection handler.
 *
 * Position reports come from an escort officer's phone in the field, over a
 * mobile connection, every few seconds. That shapes two decisions: the write
 * is rate limited per trip rather than rejected outright when it arrives
 * faster than expected, and a consignee can read the trail for their own
 * consignment but not anyone else's.
 */

declare(strict_types=1);

require_once __DIR__ . '/_lib/bootstrap.php';

/**
 * Most positions one request may carry.
 *
 * At the client's one-fix-a-minute rate this is four hours of buffering,
 * which comfortably covers the worst coverage gap on the corridor. A handset
 * holding more than this sends the oldest first and comes back for the rest.
 */
const GPS_MAX_BATCH = 240;

/** How stale a buffered fix may be before it is no longer worth plotting. */
const GPS_MAX_AGE_HOURS = 72;

/**
 * Normalise the time a fix was taken.
 *
 * Absent, unparseable or implausible, the server clock stands in — a fix with
 * a position is still worth keeping, and refusing the whole batch over one
 * bad clock would lose the good ones with it.
 *
 * Two values are rejected rather than trusted:
 *
 *   - anything in the future. Phone clocks are wrong in both directions, and
 *     a future stamp sorts ahead of every real fix for ever, so one bad
 *     handset would permanently pin the "latest position" of the train.
 *   - anything older than GPS_MAX_AGE_HOURS, which is a stale buffer being
 *     flushed days later, not a position anybody should see drawn on a map.
 *
 * Small negative skew is tolerated: handset clocks drift by seconds and
 * clamping those to the server's time would be a lie about when the train
 * was measured.
 */
function gps_recorded_at(?string $sent, int $index): string
{
    $now = time();

    if ($sent === null || trim($sent) === '') {
        // Live reporting: the fix was taken a moment ago. The index keeps a
        // batch that carried no times at all in the order it was sent rather
        // than collapsing it onto one instant, where the duplicate check
        // would discard all but the first.
        return gmdate('Y-m-d\TH:i:s\Z', $now + $index);
    }

    $parsed = strtotime(trim($sent));
    if ($parsed === false) {
        return gmdate('Y-m-d\TH:i:s\Z', $now + $index);
    }

    // 120s of tolerance for ordinary handset clock drift.
    if ($parsed > $now + 120) {
        return gmdate('Y-m-d\TH:i:s\Z', $now + $index);
    }

    if ($parsed < $now - (GPS_MAX_AGE_HOURS * 3600)) {
        return gmdate('Y-m-d\TH:i:s\Z', $now + $index);
    }

    return gmdate('Y-m-d\TH:i:s\Z', $parsed);
}

$method = Http::method();

// ── Read ────────────────────────────────────────────────────────────────────
if ($method === 'GET') {
    $user = Rbac::require('ops.gps_telemetry');

    $tripId = (string) ($_GET['tripId'] ?? '');
    $locoId = (string) ($_GET['locomotiveId'] ?? $_GET['locoId'] ?? '');

    // Knowing where a train is reveals whose cargo is where, so a caller who
    // is scoped at all is confined to trips they can already reach.
    //
    // This previously applied to consignees only, and compared the company
    // name byte-for-byte. Two consequences: a cargo officer could watch every
    // train on the network regardless of posting, and a consignee whose
    // record carried a trailing space or different capitalisation could see
    // the consignment in their portal but never track it — the list query
    // compares case- and whitespace-insensitively, this did not.
    $scope = Rbac::scopeFor($user);
    if ($scope['scope'] !== 'all') {
        if ($tripId === '') {
            Response::error('Specify the trip you want to track.', 422);
        }
        $check = Db::conn()->prepare(
            'SELECT id, company, origin, destination FROM bueno_trips
              WHERE id = ? OR tripId = ? LIMIT 1'
        );
        $check->execute([$tripId, $tripId]);
        $trip = $check->fetch();

        if ($trip === false || !Rbac::canReachTrip($user, $trip)) {
            // Same answer whether the trip is someone else's or does not
            // exist, so this cannot be used to enumerate trips.
            Response::error('Trip not found.', 404);
        }
    }

    $limit = min(max((int) ($_GET['limit'] ?? 50), 1), 500);

    /*
     * Ordered by when the fix was TAKEN, not when it arrived.
     *
     * These differ only for positions buffered through a coverage gap, which
     * is exactly the case that matters: sorted by arrival, an hour of
     * backlog lands at the end of the trail and the train appears to jump
     * back to where it was an hour ago. COALESCE covers rows written before
     * migration 017 added the column.
     */
    $order = 'ORDER BY COALESCE(recordedAt, timestamp) DESC';

    if ($tripId !== '') {
        $stmt = Db::conn()->prepare(
            "SELECT * FROM bueno_gps_logs WHERE tripId = ? $order LIMIT $limit"
        );
        $stmt->execute([$tripId]);
    } elseif ($locoId !== '') {
        $stmt = Db::conn()->prepare(
            "SELECT * FROM bueno_gps_logs WHERE locomotiveId = ? $order LIMIT $limit"
        );
        $stmt->execute([$locoId]);
    } else {
        $stmt = Db::conn()->query("SELECT * FROM bueno_gps_logs $order LIMIT $limit");
    }

    $logs = $stmt->fetchAll();

    Response::json([
        'status'      => 'success',
        'latest'      => $logs[0] ?? null,
        'breadcrumbs' => array_reverse($logs),
        'count'       => count($logs),
        'serverTime'  => gmdate('Y-m-d\TH:i:s\Z'),
    ], 200);
}

if ($method !== 'POST') {
    Response::error('Method not allowed.', 405);
}

// ── Record a position ───────────────────────────────────────────────────────
$actor = Rbac::require('ops.loading_update');
$body  = Http::jsonBody();

/*
 * Two shapes, one handler.
 *
 *   {tripId, lat, lng, …}            one fix, reported live
 *   {fixes: [{…}, {…}, …]}           what a handset buffered while out of
 *                                    coverage, sent when it came back
 *
 * The second exists because the corridor loses signal and a fix that cannot
 * be sent is otherwise simply lost. Sending them one at a time on reconnect
 * would trip the rate limiter below and throw away most of the backlog, so
 * the backlog arrives as one request.
 */
$isBatch  = isset($body['fixes']) && is_array($body['fixes']);
$rawFixes = $isBatch ? array_values($body['fixes']) : [$body];

if ($rawFixes === []) {
    Response::error('No positions were sent.', 422);
}

if (count($rawFixes) > GPS_MAX_BATCH) {
    Response::error(
        sprintf(
            'Too many positions in one request: %d sent, %d is the maximum. '
            . 'Send the oldest %d first.',
            count($rawFixes),
            GPS_MAX_BATCH,
            GPS_MAX_BATCH
        ),
        422
    );
}

$fixes = [];
foreach ($rawFixes as $i => $raw) {
    if (!is_array($raw)) {
        Response::error(sprintf('Position %d is not a record.', $i + 1), 422);
    }

    $clean = Validator::for($raw)
        ->identifier('tripId', true, 100)
        ->identifier('locomotiveId', false, 100)
        ->number('lat', true, -90, 90)
        ->number('lng', true, -180, 180)
        ->integer('speed', false, 0, 400)
        ->number('heading', false, 0, 360)
        ->number('accuracy', false, 0, 10000)
        ->integer('batteryLevel', false, 0, 100)
        ->string('officerPhone', false, 32)
        ->string('signalQuality', false, 50)
        // When the handset took the fix, as opposed to when we received it.
        ->string('recordedAt', false, 64)
        ->validated();

    $clean['recordedAt'] = gps_recorded_at($clean['recordedAt'] ?? null, $i);
    $fixes[] = $clean;
}

/*
 * One consignment per request.
 *
 * The scope check below is per trip, so a mixed batch would need it per row —
 * and a batch that is half someone else's train is not a thing an honest
 * client sends. Rejecting it outright is clearer than partially accepting it.
 */
$tripIds = array_unique(array_column($fixes, 'tripId'));
if (count($tripIds) > 1) {
    Response::error('Every position in one request must belong to the same consignment.', 422);
}

// Oldest first, so the trail is written in the order the train travelled
// however the client happened to queue them.
usort($fixes, static fn(array $a, array $b): int => strcmp($a['recordedAt'], $b['recordedAt']));

$data = $fixes[0];

/*
 * The trip has to exist, and the reporter has to be connected to it.
 *
 * Neither was checked. The capability alone let any account holding
 * ops.loading_update write a position for any tripId at all — including one
 * that does not exist, which silently filled the telemetry table with
 * breadcrumbs belonging to nothing, and including another terminal's train,
 * which moved it on the live map for every viewer.
 */
$tripStmt = Db::conn()->prepare(
    'SELECT id, tripId, company, origin, destination, status
       FROM bueno_trips WHERE id = ? OR tripId = ? LIMIT 1'
);
$tripStmt->execute([$data['tripId'], $data['tripId']]);
$trip = $tripStmt->fetch();

if ($trip === false) {
    Response::error('No such consignment.', 404);
}

if (!Rbac::canReachTrip($actor, $trip)) {
    Audit::record('gps.scope_denied', 'trip', (string) $data['tripId'], Audit::DENIED, [
        'origin'      => $trip['origin'] ?? null,
        'destination' => $trip['destination'] ?? null,
    ], $actor);
    Response::error('You do not have permission to report positions for this consignment.', 403);
}

/*
 * Bounds how fast the table can grow if a handset gets stuck in a retry loop.
 *
 * A reconnecting phone gets its own, much tighter, request budget: one
 * request may carry a great many rows, so limiting requests at the live rate
 * would let a loop write them without limit.
 */
if ($isBatch) {
    RateLimit::enforce('gps_batch:' . $data['tripId'], Config::int('GPS_BATCH_RATE', 6), 60);
} else {
    RateLimit::enforce('gps:' . $data['tripId'], Config::int('GPS_RATE', 60), 60);
}

$written = 0;
$skipped = 0;

Db::transaction(static function (PDO $pdo) use ($fixes, $isBatch, &$written, &$skipped): void {
    $now = gmdate('Y-m-d\TH:i:s\Z');

    /*
     * Suppress repeats, but only for a replayed buffer.
     *
     * A flush that fails halfway is retried by the handset, which still holds
     * everything it has not had confirmed. Without this the retry writes the
     * confirmed part a second time and the trail doubles back on itself.
     * tripId + recordedAt identifies a fix there: the client throttles to one
     * a minute, so two fixes in one second are the same fix twice.
     *
     * A LIVE fix is never suppressed. Those arrive one request at a time,
     * carry no client timestamp of their own, and are stamped from the server
     * clock — so several inside one second are several genuine positions, not
     * a repeat. Applying the check to them silently discarded every fix after
     * the first in any given second, which is most of a fast-reporting run.
     */
    $dupe = $isBatch
        ? $pdo->prepare('SELECT 1 FROM bueno_gps_logs WHERE tripId = ? AND recordedAt = ? LIMIT 1')
        : null;

    $insert = $pdo->prepare(
        'INSERT INTO bueno_gps_logs
            (id, tripId, locomotiveId, lat, lng, speed, heading, accuracy,
             batteryLevel, officerPhone, signalQuality, timestamp, recordedAt)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    );

    $last = null;

    foreach ($fixes as $fix) {
        if ($dupe !== null) {
            $dupe->execute([$fix['tripId'], $fix['recordedAt']]);
            if ($dupe->fetchColumn() !== false) {
                $skipped++;
                continue;
            }
        }

        $insert->execute([
            'gps_' . bin2hex(random_bytes(10)),
            $fix['tripId'],
            $fix['locomotiveId'],
            $fix['lat'],
            $fix['lng'],
            $fix['speed'] ?? 0,
            $fix['heading'] ?? 0,
            $fix['accuracy'] ?? 3,
            $fix['batteryLevel'] ?? 100,
            $fix['officerPhone'],
            $fix['signalQuality'] ?? 'MOBILE_PHONE_GPS_LIVE',
            $now,
            $fix['recordedAt'],
        ]);

        $written++;
        $last = $fix;
    }

    // Keep the trip's own last-known position in step, so the tracking list
    // does not need a correlated subquery per row. The fixes are sorted
    // oldest first, so this is the most recent one actually written -- a
    // backlog must not rewind the train to where it was an hour ago.
    if ($last !== null) {
        $pdo->prepare(
            'UPDATE bueno_trips SET curLat = ?, curLng = ?, speed = ?, updated_at = ?
              WHERE id = ? OR tripId = ?'
        )->execute([
            $last['lat'],
            $last['lng'],
            $last['speed'] ?? 0,
            $now,
            $last['tripId'],
            $last['tripId'],
        ]);
    }
});

// Deliberately not audited: a position report every few seconds would drown
// the audit log without telling anyone anything they cannot read from the
// breadcrumb trail itself.
Response::ok([
    'recorded'   => $written > 0,
    'written'    => $written,
    // The handset clears its buffer on this, so it has to know that a fix it
    // sent twice was genuinely stored the first time, not silently lost.
    'duplicates' => $skipped,
    'serverTime' => gmdate('Y-m-d\TH:i:s\Z'),
]);
