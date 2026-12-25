<?php
/**
 * Record when a position was TAKEN, not just when it arrived.
 *
 * bueno_gps_logs has one time column, `timestamp`, and gps.php sets it from
 * the server clock at the moment the row is written. While an escort officer
 * has a live connection those two times are the same thing, so nothing was
 * ever wrong.
 *
 * They stop being the same thing the moment the corridor loses signal, which
 * it does: a phone that cannot reach the server has to hold its fixes and
 * send them when coverage returns. Replayed through a single arrival-stamped
 * column, an hour of buffered positions all land within a second of each
 * other, and the trail shows a train standing still for an hour and then
 * crossing sixty kilometres instantly. The map would be worse than useless —
 * it would be confidently wrong, and the derived speed absurd.
 *
 * So: `recordedAt` is when the handset took the fix, `timestamp` stays as
 * when the server received it. Keeping both is deliberate. The gap between
 * them is itself worth having — it shows where along the corridor coverage
 * fails, which is operational knowledge nobody currently has.
 *
 * Existing rows are backfilled from `timestamp`. For a fix that was reported
 * live, that IS when it was taken, so the backfill is accurate rather than a
 * placeholder.
 */

declare(strict_types=1);

return static function (PDO $pdo): void {
    $isMysql = $pdo->getAttribute(PDO::ATTR_DRIVER_NAME) === 'mysql';

    if (!gps_table_exists($pdo, 'bueno_gps_logs', $isMysql)) {
        echo "         bueno_gps_logs does not exist yet; nothing to migrate\n";
        flush();
        return;
    }

    if (gps_column_exists($pdo, 'bueno_gps_logs', 'recordedAt', $isMysql)) {
        echo "         bueno_gps_logs.recordedAt already present\n";
        flush();
        return;
    }

    $pdo->exec('ALTER TABLE bueno_gps_logs ADD COLUMN recordedAt VARCHAR(100) DEFAULT NULL');
    echo "         bueno_gps_logs.recordedAt added\n";
    flush();

    // Every fix recorded so far was reported live, so its arrival time is its
    // measurement time. This is a true value, not a filler.
    $filled = $pdo->exec(
        "UPDATE bueno_gps_logs SET recordedAt = timestamp
          WHERE recordedAt IS NULL AND timestamp IS NOT NULL AND timestamp <> ''"
    );
    echo sprintf("         backfilled %d existing fix(es) from timestamp\n", (int) $filled);
    flush();

    /*
     * The trail is read as "this trip, newest first". Ordering by the time
     * the fix was taken is the whole point of the column, so the index has to
     * cover that ordering or every map redraw sorts the trip's history by
     * hand.
     */
    try {
        if ($isMysql) {
            $pdo->exec('ALTER TABLE bueno_gps_logs ADD INDEX idx_gps_trip_recorded (tripId, recordedAt)');
        } else {
            $pdo->exec('CREATE INDEX IF NOT EXISTS idx_gps_trip_recorded ON bueno_gps_logs (tripId, recordedAt)');
        }
        echo "         indexed (tripId, recordedAt)\n";
    } catch (Throwable $e) {
        echo sprintf("         index not added: %s\n", $e->getMessage());
    }
    flush();
};

/*
 * Named apart from the helpers in 015. Migrations run in one process, so two
 * files declaring table_exists() would fatal on redeclaration — and a fatal
 * inside the migration runner is exactly the silent half-finished deploy this
 * project has already had once.
 */
/*
 * Declared unconditionally at the top level, as 015 does.
 *
 * PHP hoists a top-level function declaration at compile time, which is why
 * these are callable from the closure above even though they are written
 * after the `return`. Wrapping them in `if (!function_exists(...))` would
 * NOT be hoisted — a conditional declaration only takes effect when that
 * statement runs, and nothing below the return ever runs. The migration then
 * fails with "call to undefined function" at exactly the moment a deploy is
 * least able to cope with it.
 */
function gps_table_exists(PDO $pdo, string $table, bool $isMysql): bool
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

function gps_column_exists(PDO $pdo, string $table, string $column, bool $isMysql): bool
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
            if (($row['name'] ?? '') === $column) {
                return true;
            }
        }
        return false;
    } catch (Throwable $e) {
        return false;
    }
}
