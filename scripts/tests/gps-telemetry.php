<?php
/**
 * Bueno Freight OS — corridor telemetry
 *
 * Position reporting is the one part of the system that runs on somebody
 * else's hardware, over a connection that fails, at the far end of a corridor
 * nobody is watching. Everything here is about what happens when that goes
 * wrong rather than when it goes right.
 *
 * The faults these pin down were all real:
 *
 *   - the browser posted every fix with no credentials, so the server
 *     answered 401 and threw them away while the officer's map kept moving
 *   - a fix taken where there was no signal was simply lost
 *   - buffered fixes replayed on reconnect all carried their ARRIVAL time, so
 *     the trail showed a train standing still for an hour and then crossing
 *     the corridor instantly
 *   - a retried flush wrote everything twice
 *
 * Usage:
 *   BUENO_E2E_URL=http://127.0.0.1:8799 \
 *   BUENO_E2E_ADMIN=admin@example.com BUENO_E2E_PASS=secret \
 *   php scripts/tests/gps-telemetry.php
 */

declare(strict_types=1);

if (PHP_SAPI !== 'cli') {
    exit("CLI only.\n");
}

$BASE  = rtrim(getenv('BUENO_E2E_URL') ?: 'http://127.0.0.1:8799', '/');
$ADMIN = getenv('BUENO_E2E_ADMIN') ?: 'admin@e2e.local';
$PASS  = getenv('BUENO_E2E_PASS') ?: '';

if ($PASS === '') {
    fwrite(STDERR, "Set BUENO_E2E_PASS.\n");
    exit(2);
}

$pass = 0;
$fail = 0;

function ok(string $name): void
{
    global $pass;
    $pass++;
    echo "  \033[32mPASS\033[0m  {$name}" . PHP_EOL;
}

function bad(string $name, string $detail): void
{
    global $fail;
    $fail++;
    echo "  \033[31mFAIL\033[0m  {$name}" . PHP_EOL;
    echo "        \033[31m{$detail}\033[0m" . PHP_EOL;
}

function check(string $name, bool $cond, string $detail = ''): bool
{
    $cond ? ok($name) : bad($name, $detail);
    return $cond;
}

function http(string $method, string $path, ?array $body = null, ?string $token = null): array
{
    global $BASE;
    $ch = curl_init($BASE . $path);
    $headers = ['Accept: application/json'];
    if ($body !== null) $headers[] = 'Content-Type: application/json';
    if ($token !== null) $headers[] = 'Authorization: Bearer ' . $token;

    curl_setopt_array($ch, [
        CURLOPT_RETURNTRANSFER => true,
        CURLOPT_CUSTOMREQUEST  => $method,
        CURLOPT_HTTPHEADER     => $headers,
        CURLOPT_TIMEOUT        => 20,
    ]);
    if ($body !== null) curl_setopt($ch, CURLOPT_POSTFIELDS, json_encode($body));

    $raw    = (string) curl_exec($ch);
    $status = (int) curl_getinfo($ch, CURLINFO_HTTP_CODE);
    curl_close($ch);
    $json = json_decode($raw, true);

    return ['status' => $status, 'json' => is_array($json) ? $json : [], 'raw' => $raw];
}

function login(string $id, string $secret): ?string
{
    $r = http('POST', '/api/auth.php', ['action' => 'login', 'identifier' => $id, 'secret' => $secret]);
    return $r['json']['token'] ?? null;
}

/** ISO 8601 UTC, `$secondsAgo` in the past. */
function ago(int $secondsAgo): string
{
    return gmdate('Y-m-d\TH:i:s\Z', time() - $secondsAgo);
}

echo PHP_EOL . "\033[1mCorridor telemetry\033[0m" . PHP_EOL;

$admin = login($ADMIN, $PASS);
if ($admin === null) {
    bad('administrator can sign in', 'no token');
    exit(1);
}

$run    = strtoupper(substr(bin2hex(random_bytes(3)), 0, 5));
$tripId = "TRIP-GPS-$run";

// A consignment to report against.
$made = http('POST', '/api/trips.php', [
    'action' => 'upsert',
    'record' => [
        'tripId'       => $tripId,
        'company'      => "Telemetry Test $run",
        'origin'       => 'PAPA',
        'destination'  => 'MNY',
        'status'       => 'LOADING',
        'locomotiveId' => 'L2205',
    ],
], $admin);

if (!in_array($made['status'], [200, 201], true)) {
    bad('a consignment can be created to report against', $made['raw']);
    exit(1);
}
ok('a consignment can be created to report against');

// ── It must be a signed-in caller ───────────────────────────────────────────

echo PHP_EOL . "\033[1;36m── Only a signed-in officer may report\033[0m" . PHP_EOL;

/*
 * The bug: the browser posted with no Authorization header at all. Because
 * fetch does not reject on an HTTP error status, the 401 was invisible --
 * the map moved and the server recorded nothing.
 */
$anon = http('POST', '/api/gps.php', ['tripId' => $tripId, 'lat' => 7.0, 'lng' => 3.3]);
check('an unauthenticated position is refused', $anon['status'] === 401, "got {$anon['status']}");

$anonRead = http('GET', "/api/gps.php?tripId=$tripId");
check('an unauthenticated read is refused', $anonRead['status'] === 401, "got {$anonRead['status']}");

// ── A single live fix ───────────────────────────────────────────────────────

echo PHP_EOL . "\033[1;36m── Reporting live\033[0m" . PHP_EOL;

/*
 * Captured once, at send time, and compared against later.
 *
 * Recomputing ago(600) at the assertion made the test depend on the request
 * and the comparison landing inside the same second -- which they did not,
 * so it failed on its own clock rather than on anything the server did.
 */
$firstFixAt = ago(600);

$one = http('POST', '/api/gps.php', [
    'tripId'     => $tripId,
    'lat'        => 6.9000,
    'lng'        => 3.2200,
    'speed'      => 42,
    'recordedAt' => $firstFixAt,
], $admin);
check('a single fix is accepted', in_array($one['status'], [200, 201], true), $one['raw']);
check('and reports one row written', ($one['json']['written'] ?? 0) === 1, $one['raw']);

$bad = http('POST', '/api/gps.php', ['tripId' => $tripId, 'lat' => 999, 'lng' => 3.3], $admin);
check('an out-of-range coordinate is refused', $bad['status'] === 422, "got {$bad['status']}");

$ghost = http('POST', '/api/gps.php', ['tripId' => 'TRIP-NO-SUCH-THING', 'lat' => 7.0, 'lng' => 3.3], $admin);
check('a fix for an unknown consignment is refused', $ghost['status'] === 404, "got {$ghost['status']}");


// ── A backlog from a coverage gap ───────────────────────────────────────────

echo PHP_EOL . "\033[1;36m── A handset that was out of coverage\033[0m" . PHP_EOL;

/*
 * Five fixes taken over eight minutes while the phone had no signal, all
 * arriving together now. Sent newest first on purpose: the server must put
 * the trail back in the order the train travelled, not the order the client
 * happened to queue them.
 */
$backlog    = [];
$backlogAt  = [];
foreach ([120, 240, 360, 480, 540] as $i => $secs) {
    $backlogAt[$secs] = ago($secs);
    $backlog[] = [
        'tripId'     => $tripId,
        'lat'        => 7.0 + ($i * 0.05),
        'lng'        => 3.3 + ($i * 0.05),
        'speed'      => 50 + $i,
        'recordedAt' => $backlogAt[$secs],
    ];
}

$flush = http('POST', '/api/gps.php', ['fixes' => $backlog], $admin);
check('a buffered backlog is accepted in one request', in_array($flush['status'], [200, 201], true), $flush['raw']);
check('every buffered fix is stored', ($flush['json']['written'] ?? 0) === 5, $flush['raw']);

// ── Replaying it must not duplicate ─────────────────────────────────────────

echo PHP_EOL . "\033[1;36m── A flush that is retried\033[0m" . PHP_EOL;

/*
 * The handset keeps what it has not had confirmed, so a request that fails
 * after the server committed is sent again. Without the duplicate check the
 * trail doubles back on itself.
 */
$again = http('POST', '/api/gps.php', ['fixes' => $backlog], $admin);
check('a repeated flush is accepted', in_array($again['status'], [200, 201], true), $again['raw']);
check('but writes nothing the second time', ($again['json']['written'] ?? -1) === 0, $again['raw']);
check('and says they were already held', ($again['json']['duplicates'] ?? 0) === 5, $again['raw']);

// ── The trail reads in travelled order ──────────────────────────────────────

echo PHP_EOL . "\033[1;36m── The trail is in the order the train ran\033[0m" . PHP_EOL;

$trail = http('GET', "/api/gps.php?tripId=$tripId&limit=50", null, $admin);
check('the trail can be read back', $trail['status'] === 200, $trail['raw']);

$crumbs = $trail['json']['breadcrumbs'] ?? [];
check('every fix is present', count($crumbs) === 6, 'got ' . count($crumbs));

/*
 * breadcrumbs comes back oldest first. Sorted by arrival time these would be
 * in the order the requests landed -- the backlog bunched at the end, newest
 * first inside it. Sorted by when each was taken they describe the journey.
 */
$times = array_map(static fn($c) => (string) ($c['recordedAt'] ?? ''), $crumbs);
$sorted = $times;
sort($sorted);
check(
    'the trail is ordered by when each fix was taken',
    $times === $sorted,
    implode(' | ', $times)
);

check(
    'the oldest fix is the one taken first, not the one sent first',
    ($times[0] ?? '') === $firstFixAt,
    ($times[0] ?? 'nothing') . ' vs ' . $firstFixAt
);

$latest = $trail['json']['latest'] ?? [];
check(
    'the latest position is the most recent measurement',
    (string) ($latest['recordedAt'] ?? '') === $backlogAt[120],
    (string) ($latest['recordedAt'] ?? 'nothing')
);

// ── Live fixes must not be mistaken for repeats ─────────────────────────────

echo PHP_EOL . "\033[1;36m── Several live fixes in one second\033[0m" . PHP_EOL;

/*
 * The duplicate suppression that makes a replayed buffer idempotent must not
 * reach live reporting.
 *
 * When it did, every live fix after the first within any given second was
 * silently discarded — on a fast-reporting run, most of the trail — and the
 * server still answered 200 each time. Caught by the end-to-end suite, which
 * posts a corridor of positions in a tight loop and found only one of them
 * had been kept.
 */
$countBefore = (int) (http('GET', "/api/gps.php?tripId=$tripId&limit=500", null, $admin)['json']['count'] ?? 0);

$rapidOk = 0;
for ($i = 0; $i < 3; $i++) {
    $r = http('POST', '/api/gps.php', [
        'tripId' => $tripId,
        'lat'    => 6.91 + ($i * 0.001),
        'lng'    => 3.23,
        'speed'  => 40 + $i,
    ], $admin);
    if (($r['json']['written'] ?? 0) === 1) {
        $rapidOk++;
    }
}
check('three live fixes in quick succession are three positions', $rapidOk === 3, "only {$rapidOk} written");

$afterRapid = (int) (http('GET', "/api/gps.php?tripId=$tripId&limit=500", null, $admin)['json']['count'] ?? 0);
check(
    'and all three reach the trail',
    $afterRapid === $countBefore + 3,
    "trail went from {$countBefore} to {$afterRapid}"
);

// ── Clock and payload defences ──────────────────────────────────────────────

echo PHP_EOL . "\033[1;36m── Bad clocks and bad payloads\033[0m" . PHP_EOL;

/*
 * A handset whose clock is days fast would otherwise sort ahead of every
 * real fix for ever, permanently pinning the train's "latest" position.
 */
$future = http('POST', '/api/gps.php', [
    'tripId'     => $tripId,
    'lat'        => 7.30,
    'lng'        => 3.80,
    'recordedAt' => gmdate('Y-m-d\TH:i:s\Z', time() + 86400),
], $admin);
check('a fix from the future is accepted', in_array($future['status'], [200, 201], true), $future['raw']);

$after = http('GET', "/api/gps.php?tripId=$tripId&limit=50", null, $admin);
$newest = (string) ($after['json']['latest']['recordedAt'] ?? '');
check(
    'but its clock is not trusted to pin the latest position',
    $newest <= gmdate('Y-m-d\TH:i:s\Z', time() + 300),
    "latest is now $newest"
);

$mixed = http('POST', '/api/gps.php', [
    'fixes' => [
        ['tripId' => $tripId, 'lat' => 7.0, 'lng' => 3.3],
        ['tripId' => 'TRIP-SOMEONE-ELSE', 'lat' => 7.1, 'lng' => 3.4],
    ],
], $admin);
check(
    'a batch spanning two consignments is refused',
    $mixed['status'] === 422,
    "got {$mixed['status']}"
);

$empty = http('POST', '/api/gps.php', ['fixes' => []], $admin);
check('an empty batch is refused', $empty['status'] === 422, "got {$empty['status']}");

$huge = ['fixes' => array_fill(0, 500, ['tripId' => $tripId, 'lat' => 7.0, 'lng' => 3.3])];
$tooMany = http('POST', '/api/gps.php', $huge, $admin);
check('an oversized batch is refused', $tooMany['status'] === 422, "got {$tooMany['status']}");

// ── Tidy up ─────────────────────────────────────────────────────────────────

http('POST', '/api/trips.php', ['action' => 'delete', 'id' => $tripId], $admin);

echo PHP_EOL;
if ($fail === 0) {
    echo "\033[32mAll {$pass} telemetry assertions passed.\033[0m" . PHP_EOL;
    exit(0);
}
echo "\033[31m{$fail} of " . ($pass + $fail) . " telemetry assertions failed.\033[0m" . PHP_EOL;
exit(1);
