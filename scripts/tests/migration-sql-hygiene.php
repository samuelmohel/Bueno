<?php
/**
 * Migration SQL hygiene — every table declares the same collation
 *
 * This exists because of a specific production failure.
 *
 * 010 created bueno_companies with `ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`
 * and no COLLATE clause, while every table from 001 onwards declared
 * utf8mb4_unicode_ci. MySQL filled the gap with the server's default, which
 * on MariaDB is utf8mb4_general_ci. The columns 010 added by ALTER inherited
 * unicode_ci from their own tables.
 *
 * Nothing complained until 011 joined the two:
 *
 *     1267 Illegal mix of collations
 *     (utf8mb4_unicode_ci,IMPLICIT) and (utf8mb4_general_ci,IMPLICIT)
 *
 * Development runs on SQLite, which has no collations of this kind, so no
 * test could have caught it at run time — the schema was only wrong on the
 * engine nobody could test against. It cost roughly three months of deploys
 * that published files and then died silently at the migration step.
 *
 * So this checks the text of the migrations rather than their behaviour. It
 * is the one check that would have caught it.
 *
 * Usage:
 *   php scripts/tests/migration-sql-hygiene.php
 */

declare(strict_types=1);

if (PHP_SAPI !== 'cli') {
    exit("CLI only.\n");
}

$dir = __DIR__ . '/../../apps/web/public/api/migrations';

$pass = 0;
$fail = 0;

function t(string $name, bool $cond, string $detail = ''): void
{
    global $pass, $fail;
    if ($cond) {
        $pass++;
        echo "  [PASS] {$name}" . PHP_EOL;
    } else {
        $fail++;
        echo "  [FAIL] {$name}" . ($detail !== '' ? " ({$detail})" : '') . PHP_EOL;
    }
}

$files = glob($dir . '/*.sql') ?: [];
sort($files, SORT_STRING);

echo PHP_EOL . '=== Every CREATE TABLE declares its engine and collation ===' . PHP_EOL;

t('there are migration files to check', $files !== [], 'none found in ' . $dir);

$collations   = [];
$missingClose = [];
$noCollate    = [];

foreach ($files as $path) {
    $name = basename($path);
    $sql  = (string) file_get_contents($path);

    // Strip comments so a commented-out example cannot fail the check.
    $body = (string) preg_replace('/^\s*--.*$/m', '', $sql);

    $creates = preg_match_all('/CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?`?(\w+)`?/i', $body, $cm);
    $engines = preg_match_all('/\)\s*ENGINE\s*=\s*\w+([^;]*);/i', $body, $em);

    if ($creates === 0) {
        continue;
    }

    if ($engines !== $creates) {
        $missingClose[] = sprintf('%s (%d tables, %d engine clauses)', $name, $creates, $engines);
    }

    foreach ($em[1] as $tail) {
        if (preg_match('/COLLATE\s*=\s*(\w+)/i', $tail, $m) !== 1) {
            $noCollate[] = $name;
            continue;
        }
        $collations[strtolower($m[1])][] = $name;
    }
}

t('every CREATE TABLE carries an ENGINE clause', $missingClose === [],
    implode('; ', $missingClose));

t('every table declares a COLLATE', $noCollate === [],
    'missing in: ' . implode(', ', array_unique($noCollate)));

echo PHP_EOL . '=== One collation across the whole schema ===' . PHP_EOL;

/*
 * The value matters less than the agreement. Two tables with different
 * collations cannot be joined on a text column at all, and the failure
 * surfaces only on MySQL, only once something joins them — which may be
 * several migrations later.
 */
$used = array_keys($collations);
sort($used);

t('all tables use the same collation', count($used) <= 1,
    'found ' . implode(' and ', array_map(
        static fn ($c) => $c . ' (' . implode(', ', array_unique($collations[$c])) . ')',
        $used
    )));

t('and that collation is utf8mb4_unicode_ci',
    $used === [] || $used === ['utf8mb4_unicode_ci'],
    implode(', ', $used));

echo PHP_EOL;
if ($fail === 0) {
    echo "All {$pass} schema hygiene assertions passed." . PHP_EOL . PHP_EOL;
    exit(0);
}
echo "{$fail} of " . ($pass + $fail) . " assertions FAILED." . PHP_EOL . PHP_EOL;
exit(1);
