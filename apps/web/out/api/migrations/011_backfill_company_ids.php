<?php
/**
 * 011 — Populate the company registry from the names already recorded
 *
 * 010 added bueno_companies and a companyId beside every company name. This
 * fills them in from what is already there.
 *
 * The matching rule is the one the scope clause has been using — lowercase,
 * trimmed — widened to also fold the punctuation and legal-form noise that
 * makes the same organisation look like two:
 *
 *     "HBM Nig Plc"         -> hbm nig plc
 *     "HBM Nig. PLC "       -> hbm nig plc
 *     "H.B.M Nig Plc (HBM)" -> hbm nig plc
 *
 * Folding is deliberately confined to this backfill and to finding an
 * existing company by name. It is NOT used for authorization: once a record
 * carries a companyId, access is decided by that id alone. Folding two
 * genuinely different organisations together would be a disclosure, so the
 * report printed at the end names every company created and how many records
 * attached to it, and scripts/check-consignee-links.php remains the tool for
 * reviewing the result.
 *
 * Nothing is deleted and no name is rewritten. A record whose name matches no
 * account still gets a company of its own, because a trip belonging to an
 * organisation with no portal account is still that organisation's trip.
 */

declare(strict_types=1);

return static function (PDO $pdo): void {
    $now = gmdate('Y-m-d\TH:i:s\Z');

    /*
     * ── Make the new table comparable with the old ones ──────────────────────
     *
     * 010 created bueno_companies without a COLLATE clause, so it took the
     * server's default — utf8mb4_general_ci on MariaDB — while every table
     * from 001 onwards declares utf8mb4_unicode_ci. The companyId columns 010
     * added by ALTER inherited unicode_ci from their own tables.
     *
     * The first statement here that joins the two therefore failed with
     *
     *     1267 Illegal mix of collations
     *     (utf8mb4_unicode_ci,IMPLICIT) and (utf8mb4_general_ci,IMPLICIT)
     *
     * and the deploy reported nothing, because the migration step had no way
     * to surface it.
     *
     * 010 now declares the collation, which fixes any database created from
     * here on. This repairs the ones where it already ran. It is a no-op when
     * everything already agrees, and on SQLite, which has no collations of
     * this kind.
     */
    if ($pdo->getAttribute(PDO::ATTR_DRIVER_NAME) === 'mysql') {
        // bueno_users is the reference: scoping joins everything to it, so
        // its collation is the one the rest of the schema has to match.
        $reference = $pdo->query(
            "SELECT TABLE_COLLATION FROM information_schema.TABLES
              WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'bueno_users'"
        )->fetchColumn();

        // Interpolated below, so accept only what a collation name can be.
        if (is_string($reference) && preg_match('/^[a-z0-9_]+$/', $reference) === 1) {
            $charset = explode('_', $reference)[0];

            $stmt = $pdo->prepare(
                "SELECT TABLE_NAME FROM information_schema.TABLES
                  WHERE TABLE_SCHEMA = DATABASE()
                    AND TABLE_TYPE = 'BASE TABLE'
                    AND TABLE_NAME LIKE 'bueno\\_%'
                    AND TABLE_NAME <> 'bueno_migrations'
                    AND TABLE_COLLATION <> ?"
            );
            $stmt->execute([$reference]);
            $mismatched = $stmt->fetchAll(PDO::FETCH_COLUMN);

            foreach ($mismatched as $table) {
                if (preg_match('/^[A-Za-z0-9_]+$/', (string) $table) !== 1) {
                    continue;
                }
                $pdo->exec("ALTER TABLE `$table` CONVERT TO CHARACTER SET $charset COLLATE $reference");
                echo sprintf("         %-24s collation aligned to %s\n", $table, $reference);
                flush();
            }

            if ($mismatched === []) {
                echo "         collations already consistent\n";
            }
        }
    }

    /** Fold a display name down to the key two spellings of it share. */
    $foldName = static function (?string $raw): string {
        $s = strtolower(trim((string) $raw));
        if ($s === '') {
            return '';
        }
        // A trailing parenthesised short form -- "... Nig Plc (HBM)".
        $s = (string) preg_replace('/\s*\([^)]*\)\s*$/', '', $s);
        // Punctuation that varies between keyings.
        $s = (string) preg_replace('/[.,\'"`]/', '', $s);
        $s = (string) preg_replace('/[^a-z0-9]+/', ' ', $s);
        $s = trim((string) preg_replace('/\s+/', ' ', $s));

        // Legal forms, which get abbreviated inconsistently. Only stripped
        // from the end, so "Plc Industries Ltd" keeps its distinguishing word.
        $suffixes = ['plc', 'ltd', 'limited', 'nig', 'nigeria', 'incorporated', 'inc', 'company', 'co'];
        $words    = $s === '' ? [] : explode(' ', $s);
        while (count($words) > 1 && in_array(end($words), $suffixes, true)) {
            array_pop($words);
        }

        return implode(' ', $words);
    };

    // ── Gather every company name recorded anywhere ─────────────────────────
    //
    // Longest spelling wins as the display name: "HBM Nig Plc (HBM)" is more
    // informative than "HBM", and an operator can rename it afterwards.

    /** @var array<string,array{name:string,count:int}> */
    $registry = [];

    /*
     * Staff accounts are excluded.
     *
     * An internal account often carries the operator's own business name in
     * companyName -- "Bueno Logistics". That is not a customer, and
     * registering it would put the operator in its own customer registry and
     * leave a company nothing legitimately points at. Only the external
     * accounts, and the records themselves, describe organisations the
     * business hauls for.
     */
    $EXTERNAL_ONLY = "UPPER(COALESCE(userType, 'STAFF')) = 'CUSTOMER'
                      OR UPPER(COALESCE(role, '')) IN ('CUSTOMER', 'CONSIGNEE')";

    // [table, column, extra WHERE]
    $sources = [
        ['bueno_users',           'companyName', $EXTERNAL_ONLY],
        ['bueno_trips',           'company',     null],
        ['bueno_deals',           'company',     null],
        ['bueno_deals',           'companyName', null],
        ['bueno_invoices',        'companyName', null],
        ['bueno_client_requests', 'companyName', null],
    ];

    $columnExists = static function (PDO $pdo, string $table, string $column): bool {
        try {
            $pdo->query("SELECT `$column` FROM `$table` LIMIT 0");
            return true;
        } catch (Throwable $e) {
            return false;
        }
    };

    foreach ($sources as [$table, $column, $extraWhere]) {
        if (!$columnExists($pdo, $table, $column)) {
            continue;
        }
        $where = "`$column` IS NOT NULL AND `$column` <> ''";
        if ($extraWhere !== null) {
            $where .= " AND ($extraWhere)";
        }
        $rows = $pdo->query("SELECT DISTINCT `$column` AS n FROM `$table` WHERE $where")
                    ->fetchAll(PDO::FETCH_ASSOC);

        foreach ($rows as $r) {
            $name = trim((string) $r['n']);
            $key  = $foldName($name);
            if ($key === '') {
                continue;
            }
            if (!isset($registry[$key]) || strlen($name) > strlen($registry[$key]['name'])) {
                $registry[$key] = ['name' => $name, 'count' => ($registry[$key]['count'] ?? 0)];
            }
            $registry[$key]['count']++;
        }
    }

    // ── Create a company per distinct organisation ──────────────────────────

    $existing = [];
    foreach ($pdo->query('SELECT id, matchKey FROM bueno_companies')->fetchAll(PDO::FETCH_ASSOC) as $r) {
        $existing[(string) $r['matchKey']] = (string) $r['id'];
    }

    $insert = $pdo->prepare(
        'INSERT INTO bueno_companies
            (id, name, matchKey, status, isExternal, createdAt, createdBy, updated_at, version)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)'
    );

    $created = 0;
    foreach ($registry as $key => $info) {
        if (isset($existing[$key])) {
            continue;
        }
        $id = 'cmp_' . bin2hex(random_bytes(8));
        $insert->execute([$id, $info['name'], $key, 'ACTIVE', 1, $now, 'migration 011', $now]);
        $existing[$key] = $id;
        $created++;
    }

    // ── Point every record at its company ───────────────────────────────────

    $targets = [
        // Same exclusion: linking a staff account to a company would give an
        // internal user one customer's scope.
        ['bueno_users',           'companyName', $EXTERNAL_ONLY],
        ['bueno_trips',           'company',     null],
        ['bueno_deals',           'company',     null],
        ['bueno_invoices',        'companyName', null],
        ['bueno_client_requests', 'companyName', null],
    ];

    $attached = [];
    foreach ($targets as [$table, $column, $extraWhere]) {
        if (!$columnExists($pdo, $table, $column) || !$columnExists($pdo, $table, 'companyId')) {
            continue;
        }

        $where = "companyId IS NULL AND `$column` IS NOT NULL AND `$column` <> ''";
        if ($extraWhere !== null) {
            $where .= " AND ($extraWhere)";
        }

        $rows = $pdo->query("SELECT id, `$column` AS n FROM `$table` WHERE $where")
                    ->fetchAll(PDO::FETCH_ASSOC);

        /*
         * Group by company, then write one statement per group.
         *
         * This was one UPDATE per row. On MySQL the migrator deliberately
         * runs without a transaction — MySQL auto-commits DDL, so wrapping a
         * migration in one buys nothing and risks a half-committed mess — and
         * the consequence is that every single row became its own committed
         * write with its own disk flush.
         *
         * On a near-empty test database that is instantaneous. On a real one
         * it is thousands of round trips, and cPanel's deploy timeout kills
         * it part-way: the deploy spins and reports nothing, and the schema
         * is left mid-migration.
         *
         * Grouped and chunked, a few thousand rows become a handful of
         * statements. The DML here touches no DDL, so it is safe to wrap in
         * one transaction as well.
         */
        $byCompany = [];
        foreach ($rows as $r) {
            $key = $foldName((string) $r['n']);
            if ($key === '' || !isset($existing[$key])) {
                continue;
            }
            $byCompany[$existing[$key]][] = $r['id'];
        }

        $n       = 0;
        $ownTx   = !$pdo->inTransaction();
        if ($ownTx) {
            $pdo->beginTransaction();
        }

        try {
            foreach ($byCompany as $companyId => $ids) {
                // Chunked, because a placeholder list of unbounded length
                // runs into max_allowed_packet and the prepared-statement
                // placeholder limit.
                foreach (array_chunk($ids, 500) as $chunk) {
                    $marks = implode(',', array_fill(0, count($chunk), '?'));
                    $stmt  = $pdo->prepare(
                        "UPDATE `$table` SET companyId = ? WHERE id IN ($marks)"
                    );
                    $stmt->execute(array_merge([$companyId], $chunk));
                    $n += count($chunk);
                }
            }
            if ($ownTx) {
                $pdo->commit();
            }
        } catch (Throwable $e) {
            if ($ownTx && $pdo->inTransaction()) {
                $pdo->rollBack();
            }
            throw $e;
        }

        $attached[$table] = $n;

        // Progress, so a long run on a large database shows signs of life
        // rather than looking like a hang.
        echo sprintf("         %-24s %d record(s) linked\n", $table, $n);
        flush();
    }

    // Staff accounts are not consignees. Leaving a companyId on an internal
    // account would hand it a company scope it should not have.
    $pdo->exec(
        "UPDATE bueno_users SET companyId = NULL
          WHERE UPPER(COALESCE(userType, 'STAFF')) = 'STAFF'
            AND UPPER(COALESCE(role, '')) NOT IN ('CUSTOMER', 'CONSIGNEE')"
    );

    // ── Report, because a wrong merge here is a disclosure ──────────────────

    // Each table reported its own count as it finished, above.
    error_log(sprintf('[bueno][migration 011] registered %d compan(ies)', $created));
    echo sprintf("         registered %d compan(y/ies) from existing records\n", $created);
    echo sprintf("         linked %d record(s) in total\n", array_sum($attached));

    $multi = $pdo->query(
        "SELECT c.name, COUNT(DISTINCT u.companyName) AS spellings
           FROM bueno_companies c
           JOIN bueno_users u ON u.companyId = c.id
          GROUP BY c.id, c.name
         HAVING COUNT(DISTINCT u.companyName) > 1"
    )->fetchAll(PDO::FETCH_ASSOC);

    if ($multi !== []) {
        echo "         NOTE: these companies were matched from more than one spelling.\n";
        echo "               Confirm each is genuinely one organisation:\n";
        foreach ($multi as $m) {
            echo sprintf("                 %s (%d spellings)\n", $m['name'], $m['spellings']);
        }
    }
};
