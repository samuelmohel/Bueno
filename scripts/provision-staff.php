<?php
/**
 * Bueno Freight OS — provision or re-credential the staff accounts
 *
 *   php scripts/provision-staff.php --list
 *   php scripts/provision-staff.php --domain=bueno.ng
 *   php scripts/provision-staff.php --domain=bueno.ng --rotate
 *   php scripts/provision-staff.php --rotate --only=ADMIN,CEO
 *
 * Creates one account per internal role, or issues a fresh credential to the
 * accounts already there, and prints each password exactly once.
 *
 * Why this exists rather than a list of fixed credentials in a document:
 *
 *   - A password written into a repository, a handover note or a chat message
 *     is a password that outlives the person it was issued to. These are
 *     generated at run time, shown once, and stored only as a bcrypt hash.
 *   - Rotating a credential has to end the sessions it opened. Changing the
 *     password alone leaves anyone already signed in signed in, which is the
 *     opposite of what rotating it is for, so --rotate revokes every session
 *     belonging to the account.
 *   - Every new credential is marked must-change, so the person who receives
 *     it sets their own and the operator who ran this never knows it.
 *
 * The roster and the rules live in _lib/provision.php, shared with the browser
 * setup page — on hosting with no terminal this script cannot be run at all,
 * and that is exactly the deployment that needs it.
 *
 * CLI only, and it prints secrets to stdout. Run it where you can see the
 * screen, not into a log file.
 */

declare(strict_types=1);

if (PHP_SAPI !== 'cli') {
    http_response_code(403);
    exit("This script is command-line only.\n");
}

require_once __DIR__ . '/../apps/web/public/api/_lib/config.php';
require_once __DIR__ . '/../apps/web/public/api/_lib/db.php';
require_once __DIR__ . '/../apps/web/public/api/_lib/capabilities.php';
require_once __DIR__ . '/../apps/web/public/api/_lib/audit.php';
require_once __DIR__ . '/../apps/web/public/api/_lib/provision.php';

// ── Arguments ───────────────────────────────────────────────────────────────

$args = [];
foreach (array_slice($argv, 1) as $a) {
    if (preg_match('/^--([a-z-]+)(?:=(.*))?$/', $a, $m) === 1) {
        $args[$m[1]] = $m[2] ?? true;
    }
}

$domain  = is_string($args['domain'] ?? null) ? strtolower(trim($args['domain'])) : 'bueno.ng';
$rotate  = isset($args['rotate']);
$listing = isset($args['list']);
$only    = is_string($args['only'] ?? null)
    ? array_values(array_filter(array_map('strtoupper', array_map('trim', explode(',', $args['only'])))))
    : null;

// ── Where are we writing? ───────────────────────────────────────────────────

$pdo = Db::conn();

$driver = $pdo->getAttribute(PDO::ATTR_DRIVER_NAME);
$target = $driver === 'mysql'
    ? sprintf('MySQL %s on %s', Config::get('DB_NAME') ?? '?', Config::get('DB_HOST', 'localhost'))
    : sprintf('SQLite %s', realpath(Config::get('SQLITE_PATH', '')) ?: Config::get('SQLITE_PATH', '(default)'));

fwrite(STDERR, PHP_EOL . "Target database: {$target}" . PHP_EOL);

if (!Provision::ready($pdo)) {
    fwrite(STDERR,
        "ERROR: that database has no bueno_users table.\n"
      . "       Run the migrations first:  php apps/web/public/api/_lib/migrate.php up\n"
    );
    exit(1);
}

// ── --list: show what is there, and change nothing ──────────────────────────

if ($listing) {
    $rows = Provision::listStaff($pdo);

    echo PHP_EOL . 'Internal accounts' . PHP_EOL . str_repeat('-', 94) . PHP_EOL;
    printf("  %-22s %-30s %-10s %-8s %s\n", 'ROLE', 'SIGN IN', 'STATUS', 'STATION', 'CREDENTIAL');
    foreach ($rows as $r) {
        printf(
            "  %-22s %-30s %-10s %-8s %s\n",
            $r['role'],
            $r['email'] ?? '(none)',
            $r['status'],
            $r['assignedStation'] ?? '-',
            ((int) $r['hasSecret'] === 0)
                ? 'NONE - cannot sign in'
                : ((int) $r['must_change_credentials'] === 1 ? 'must be changed' : 'set')
        );
    }
    echo str_repeat('-', 94) . PHP_EOL;
    echo count($rows) . ' internal account(s). No changes made.' . PHP_EOL . PHP_EOL;
    exit(0);
}

// ── Issue ───────────────────────────────────────────────────────────────────

$result  = Provision::run($pdo, [
    'domain' => $domain,
    'rotate' => $rotate,
    'only'   => $only,
    'origin' => 'provision-staff.php',
]);
$issued  = $result['issued'];
$skipped = $result['skipped'];

// ── Report ──────────────────────────────────────────────────────────────────

if ($issued === []) {
    echo PHP_EOL . 'Nothing to do.' . PHP_EOL;
    if ($skipped !== []) {
        echo PHP_EOL . 'These accounts already exist and were left alone:' . PHP_EOL;
        foreach ($skipped as $s) {
            printf("  %-22s %s\n", $s['role'], $s['email']);
        }
        echo PHP_EOL . 'To issue them fresh credentials, re-run with --rotate.' . PHP_EOL;
    }
    echo PHP_EOL;
    exit(0);
}

echo PHP_EOL;
echo str_repeat('=', 94) . PHP_EOL;
echo '  STAFF SIGN-IN DETAILS — shown once, not recoverable' . PHP_EOL;
echo str_repeat('=', 94) . PHP_EOL . PHP_EOL;

printf("  %-22s %-28s %-19s %s\n", 'ROLE', 'SIGN IN', 'PASSWORD', 'STATION');
echo '  ' . str_repeat('-', 90) . PHP_EOL;

foreach ($issued as $row) {
    printf("  %-22s %-28s %-19s %s\n", $row['role'], $row['email'], $row['secret'], $row['station'] ?? '-');
}

echo PHP_EOL;
echo '  Each account must set its own password at first sign-in; after that' . PHP_EOL;
echo '  nobody — including whoever ran this — knows it.' . PHP_EOL . PHP_EOL;

if ($rotate) {
    echo '  Every existing session for the rotated accounts has been revoked.' . PHP_EOL;
    echo '  Anyone signed in on one of them is now signed out.' . PHP_EOL . PHP_EOL;
}

if ($skipped !== []) {
    echo '  Left alone (already existed; use --rotate to re-credential):' . PHP_EOL;
    foreach ($skipped as $s) {
        printf("    %-22s %s\n", $s['role'], $s['email']);
    }
    echo PHP_EOL;
}

echo '  Hand each person their own line and nothing else. Do not paste this' . PHP_EOL;
echo '  table into a chat, a document or a ticket: these are live credentials' . PHP_EOL;
echo '  until each person changes them.' . PHP_EOL . PHP_EOL;
