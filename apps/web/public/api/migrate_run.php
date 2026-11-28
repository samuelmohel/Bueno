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

// ── What is outstanding ─────────────────────────────────────────────────────
if ($method === 'GET') {
    $status = Migrator::make()->status();

    Response::json([
        'status'     => 'success',
        'driver'     => $status['driver'],
        'applied'    => $status['applied'],
        'pending'    => $status['pending'],
        'upToDate'   => $status['pending'] === [],
        'serverTime' => gmdate('Y-m-d\TH:i:s\Z'),
    ], 200);
}

if ($method !== 'POST') {
    Response::error('Method not allowed.', 405);
}

$body   = Http::jsonBody();
$action = strtoupper((string) ($body['action'] ?? ''));

if ($action !== 'UP') {
    Response::error('Send {"action":"up"} to apply outstanding migrations.', 422);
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
