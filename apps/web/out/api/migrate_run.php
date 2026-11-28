<?php
/**
 * Bueno Freight OS — apply migrations from the browser
 *
 *   GET  /api/migrate_run.php            what is applied, what is pending
 *   POST /api/migrate_run.php {action:"up"}   apply everything outstanding
 *
 * cPanel's git deploy applies migrations itself, but when that deploy is
 * killed part-way — a timeout, a disk quota, a worker reaped — it reports
 * nothing at all, and the schema is left stopped between two migrations with
 * no way to find out why. Shared hosting frequently has Terminal disabled and
 * SSH blocked, so there is no shell to investigate from.
 *
 * setup.php already covers that case, but it is gated on a SETUP_TOKEN in
 * .env, which assumes the operator can find and edit a dotfile outside the
 * document root. This is gated on being signed in as an administrator
 * instead, which they can already do.
 *
 * It applies migrations and nothing else: no imports, no resets, no data
 * entry. Each one is recorded in the ledger, so re-running is a no-op once
 * everything is current.
 */

declare(strict_types=1);

require_once __DIR__ . '/_lib/bootstrap.php';
require_once __DIR__ . '/_lib/migrate.php';

/*
 * Changing the schema is the most consequential thing anyone can do from a
 * browser here, so it needs the capability that already governs the
 * destructive operations rather than an ordinary administrative one.
 */
$actor = Rbac::require('system.purge_data');

$method = Http::method();

/**
 * Other database connections that could be blocking a migration.
 *
 * A migration that applies DDL needs a metadata lock on the table, and it
 * cannot get one while another connection holds the table open — including a
 * connection that is merely idle inside an unfinished transaction. Waiting for
 * that lock is the one failure here that produces no error and no log entry,
 * because from the server's point of view nothing has gone wrong yet.
 *
 * Without the PROCESS privilege — which shared hosting does not grant — this
 * lists only connections belonging to the same database user. That is exactly
 * what is wanted: the ones piled up by earlier deploys are all this account's.
 *
 * @return array{supported:bool, self:?int, rows:array<int,array<string,mixed>>, error:?string}
 */
function migrate_connections(PDO $pdo): array
{
    if (!Db::isMysql()) {
        return ['supported' => false, 'self' => null, 'rows' => [], 'error' => null];
    }

    try {
        $self = (int) $pdo->query('SELECT CONNECTION_ID()')->fetchColumn();
        $all  = $pdo->query('SHOW FULL PROCESSLIST')->fetchAll(PDO::FETCH_ASSOC);
    } catch (Throwable $e) {
        return ['supported' => false, 'self' => null, 'rows' => [], 'error' => $e->getMessage()];
    }

    $rows = [];
    foreach ($all as $r) {
        // Column case varies between MySQL and MariaDB.
        $get = static function (string $key) use ($r) {
            foreach ($r as $k => $v) {
                if (strcasecmp((string) $k, $key) === 0) {
                    return $v;
                }
            }
            return null;
        };

        $id = (int) $get('Id');
        if ($id === $self) {
            continue;
        }

        $command = (string) ($get('Command') ?? '');
        $seconds = (int) ($get('Time') ?? 0);
        $state   = (string) ($get('State') ?? '');

        // Idle inside a transaction is the dangerous one: it holds locks
        // indefinitely while looking like it is doing nothing.
        $idleHolding = strcasecmp($command, 'Sleep') === 0 && $seconds >= 60;
        $longRunning = $seconds >= 120;

        $rows[] = [
            'id'        => $id,
            'command'   => $command,
            'seconds'   => $seconds,
            'state'     => $state,
            'query'     => $get('Info') === null ? null : substr((string) $get('Info'), 0, 400),
            'suspect'   => $idleHolding || $longRunning,
        ];
    }

    return ['supported' => true, 'self' => $self, 'rows' => $rows, 'error' => null];
}

// ── What is outstanding ─────────────────────────────────────────────────────
if ($method === 'GET') {
    $status      = Migrator::make()->status();
    $connections = migrate_connections(Db::conn());

    Response::json([
        'status'      => 'success',
        'driver'      => $status['driver'],
        'applied'     => $status['applied'],
        'pending'     => $status['pending'],
        'upToDate'    => $status['pending'] === [],
        'connections' => $connections,
        'blocking'    => count(array_filter($connections['rows'], static fn ($r) => $r['suspect'])),
        'serverTime'  => gmdate('Y-m-d\TH:i:s\Z'),
    ], 200);
}

if ($method !== 'POST') {
    Response::error('Method not allowed.', 405);
}

$body   = Http::jsonBody();
$action = strtoupper((string) ($body['action'] ?? ''));

// ── Close connections that are holding the tables ───────────────────────────
//
// Needed because the usual remedy — restart the process, or kill it from a
// shell — is unavailable on hosting with no terminal. A deploy killed by the
// browser leaves its database connection behind, still inside a transaction,
// still holding locks, with nothing left to finish it.
if ($action === 'RELEASE') {
    $conns = migrate_connections(Db::conn());

    if (!$conns['supported']) {
        Response::error(
            $conns['error'] ?? 'This database does not report its connections.',
            409
        );
    }

    $killed  = [];
    $failed  = [];
    $skipped = [];

    foreach ($conns['rows'] as $row) {
        // Only the ones old enough to be leftovers. A connection that is
        // seconds old is somebody using the site right now.
        if (!$row['suspect']) {
            $skipped[] = $row['id'];
            continue;
        }
        try {
            Db::conn()->exec('KILL ' . (int) $row['id']);
            $killed[] = $row['id'];
        } catch (Throwable $e) {
            // Already gone, or owned by another account.
            $failed[] = ['id' => $row['id'], 'error' => $e->getMessage()];
        }
    }

    Audit::record('system.migrate', 'connections', null, Audit::SUCCESS, [
        'killed'  => $killed,
        'failed'  => count($failed),
    ], $actor);

    Response::ok([
        'killed'  => $killed,
        'failed'  => $failed,
        'skipped' => $skipped,
        'message' => count($killed) . ' stale connection(s) closed, '
                   . count($skipped) . ' left alone as too recent to be leftovers.',
    ]);
}

if ($action !== 'UP') {
    Response::error('Send {"action":"up"} to apply outstanding migrations, or {"action":"release"} to close stale connections.', 422);
}

// A migration can take a while on a large table, and the default execution
// limit on shared hosting is routinely 30 seconds — which is the other way a
// deploy dies silently.
@set_time_limit(600);
@ini_set('memory_limit', '512M');

$before = Migrator::make()->status();

if ($before['pending'] === []) {
    Response::ok([
        'applied'  => [],
        'message'  => 'The schema is already up to date.',
        'upToDate' => true,
    ]);
}

Audit::record('system.migrate', 'schema', null, Audit::SUCCESS, [
    'pending' => $before['pending'],
], $actor);

/*
 * Capture whatever the migrations print.
 *
 * Several report progress and findings to stdout — 011 names every company it
 * matched from more than one spelling, which is the one thing a human has to
 * read before trusting the result. Over HTTP that output would otherwise be
 * interleaved into the JSON body and lost.
 */
ob_start();
$failure = null;
$applied = [];

try {
    $applied = Migrator::make()->up();
} catch (Throwable $e) {
    $failure = $e->getMessage();
}

$output = ob_get_clean();
$after  = Migrator::make()->status();

if ($failure !== null) {
    Audit::record('system.migrate', 'schema', null, Audit::FAILURE, [
        'error'   => $failure,
        'applied' => $applied,
    ], $actor);

    Response::json([
        'status'   => 'error',
        'message'  => 'A migration failed. The ones before it are applied and recorded; '
                    . 'fixing the cause and running this again resumes from here.',
        'error'    => $failure,
        'applied'  => $applied,
        'pending'  => $after['pending'],
        'output'   => $output,
    ], 500);
}

Response::ok([
    'applied'  => $applied,
    'pending'  => $after['pending'],
    'upToDate' => $after['pending'] === [],
    // Read this. 011 reports every company matched from more than one
    // spelling, and confirming those are genuinely one organisation is a
    // judgement nobody but the operator can make.
    'output'   => $output,
    'message'  => count($applied) . ' migration(s) applied.',
]);
