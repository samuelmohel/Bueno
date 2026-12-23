<?php
/**
 * Make the business identifiers unique.
 *
 * A consignment is identified in the yard by its tripId, a contract by its
 * dealNumber and a bill by its invoiceNumber. Every one of those was free to
 * repeat: the only unique column was the generated surrogate in `id`.
 *
 * That mattered because the collection upsert resolved a record by surrogate
 * alone. A write naming the consignment but not its id — which is what the
 * API contract invites, and what gps.php and record_payment both already
 * accept — found nothing to update and inserted instead. The result was two
 * rows carrying one tripId, where every lookup elsewhere is a LIMIT 1 on that
 * key, so the duplicate shadowed the real record. It also meant the status
 * transition rules never fired, because they compare against the previous
 * status and there was no previous row.
 *
 * Collection::handle now resolves by business key first. This migration makes
 * the database enforce what the code assumes.
 *
 * Existing duplicates are reported, not deleted. Which of two consignments
 * carrying one number is the real one is a question about freight that moved,
 * and the answer is not in this table. Where duplicates exist the unique index
 * is skipped and an ordinary index added instead, so the deploy still
 * completes and the decision stays with someone who can make it.
 */

declare(strict_types=1);

return static function (PDO $pdo): void {
    $isMysql = $pdo->getAttribute(PDO::ATTR_DRIVER_NAME) === 'mysql';

    $targets = [
        ['table' => 'bueno_trips',    'column' => 'tripId',        'index' => 'uniq_trips_tripid'],
        ['table' => 'bueno_deals',    'column' => 'dealNumber',    'index' => 'uniq_deals_dealnumber'],
        ['table' => 'bueno_invoices', 'column' => 'invoiceNumber', 'index' => 'uniq_invoices_invoicenumber'],
    ];

    foreach ($targets as $t) {
        $table  = $t['table'];
        $column = $t['column'];
        $index  = $t['index'];

        // The table or column may not exist on an installation that has not
        // reached this point; skip rather than fail the deploy.
        if (!table_exists($pdo, $table, $isMysql) || !column_exists($pdo, $table, $column, $isMysql)) {
            echo sprintf("         %-16s skipped (no such table or column)\n", $table);
            flush();
            continue;
        }

        if (index_exists($pdo, $table, $index, $isMysql)) {
            echo sprintf("         %-16s %s already indexed\n", $table, $column);
            flush();
            continue;
        }

        // Count the duplicates before deciding what kind of index to add.
        $dupStmt = $pdo->query(
            "SELECT `$column` AS k, COUNT(*) AS n
               FROM `$table`
              WHERE `$column` IS NOT NULL AND `$column` <> ''
              GROUP BY `$column`
             HAVING COUNT(*) > 1"
        );
        $duplicates = $dupStmt === false ? [] : $dupStmt->fetchAll(PDO::FETCH_ASSOC);

        if ($duplicates === []) {
            try {
                if ($isMysql) {
                    $pdo->exec("ALTER TABLE `$table` ADD UNIQUE INDEX `$index` (`$column`)");
                } else {
                    $pdo->exec("CREATE UNIQUE INDEX IF NOT EXISTS `$index` ON `$table` (`$column`)");
                }
                echo sprintf("         %-16s %s is now unique\n", $table, $column);
            } catch (Throwable $e) {
                echo sprintf("         %-16s could not add unique index: %s\n", $table, $e->getMessage());
            }
            flush();
            continue;
        }

        // Duplicates present: add a plain index so lookups stay fast, and say
        // plainly what needs deciding.
        try {
            if ($isMysql) {
                $pdo->exec("ALTER TABLE `$table` ADD INDEX `{$index}_nonunique` (`$column`)");
            } else {
                $pdo->exec("CREATE INDEX IF NOT EXISTS `{$index}_nonunique` ON `$table` (`$column`)");
            }
        } catch (Throwable $e) {
            // An index that already exists is not a problem worth stopping for.
        }

        $total = 0;
        foreach ($duplicates as $d) {
            $total += (int) $d['n'];
        }

        echo sprintf(
            "         %-16s NOT made unique: %d value(s) repeat across %d rows\n",
            $table,
            count($duplicates),
            $total
        );
        foreach (array_slice($duplicates, 0, 10) as $d) {
            echo sprintf("           %s appears %d times\n", (string) $d['k'], (int) $d['n']);
        }
        if (count($duplicates) > 10) {
            echo sprintf("           ... and %d more\n", count($duplicates) - 10);
        }
        echo "           Resolve these, then re-run this migration to add the constraint.\n";
        flush();
    }
};

function table_exists(PDO $pdo, string $table, bool $isMysql): bool
{
    try {
        if ($isMysql) {
            $s = $pdo->prepare(
                'SELECT 1 FROM information_schema.TABLES
                  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? LIMIT 1'
            );
            $s->execute([$table]);
            return $s->fetchColumn() !== false;
        }
        $s = $pdo->prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1");
        $s->execute([$table]);
        return $s->fetchColumn() !== false;
    } catch (Throwable $e) {
        return false;
    }
}

function column_exists(PDO $pdo, string $table, string $column, bool $isMysql): bool
{
    try {
        if ($isMysql) {
            $s = $pdo->prepare(
                'SELECT 1 FROM information_schema.COLUMNS
                  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ? LIMIT 1'
            );
            $s->execute([$table, $column]);
            return $s->fetchColumn() !== false;
        }
        foreach ($pdo->query("PRAGMA table_info(`$table`)")->fetchAll(PDO::FETCH_ASSOC) as $row) {
            if ((string) $row['name'] === $column) {
                return true;
            }
        }
        return false;
    } catch (Throwable $e) {
        return false;
    }
}

function index_exists(PDO $pdo, string $table, string $index, bool $isMysql): bool
{
    try {
        if ($isMysql) {
            $s = $pdo->prepare(
                'SELECT 1 FROM information_schema.STATISTICS
                  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ? LIMIT 1'
            );
            $s->execute([$table, $index]);
            return $s->fetchColumn() !== false;
        }
        $s = $pdo->prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ? LIMIT 1");
        $s->execute([$index]);
        return $s->fetchColumn() !== false;
    } catch (Throwable $e) {
        return false;
    }
}
