<?php
/**
 * Bueno Freight OS — Generic collection endpoint
 *
 * Most endpoints are the same shape: list rows the caller may see, upsert one
 * row, delete one, occasionally purge. Previously each was a hand-written copy
 * of the same file, which is how they ended up with divergent bugs — trips.php
 * referenced an out-of-scope variable in its list mapper, users.php applied a
 * contradictory rebranding rule, several returned 200 on failure.
 *
 * Declaring the differences and sharing the behaviour means a fix lands
 * everywhere at once.
 *
 * Writes are per-record. The old contract had the client POST the entire
 * collection on every change, so two people editing different records would
 * clobber each other; the last writer's stale snapshot won silently.
 */

declare(strict_types=1);

// DIRECT ACCESS GUARD
if (isset($_SERVER['SCRIPT_FILENAME']) && realpath($_SERVER['SCRIPT_FILENAME']) === realpath(__FILE__)) {
    http_response_code(403);
    exit;
}

require_once __DIR__ . '/bootstrap.php';

final class Collection
{
    /**
     * @param array{
     *   table: string,
     *   entity: string,
     *   capabilities: array{read:string,write?:string,create?:string|string[],delete?:string,purge?:string},
     *   scope?: array{company?:string,station?:string[]},
     *   idColumn?: string,
     *   naturalKey?: string,
     *   orderBy?: string,
     *   jsonColumns?: array<string,string>,
     *   versioned?: bool,
     *   validate: callable(array<string,mixed>, array<string,mixed>):array<string,mixed>,
     *   onWrite?: callable(PDO, array<string,mixed>, array<string,mixed>):void
     * } $spec
     */
    public static function handle(array $spec): never
    {
        $method = Http::method();

        if ($method === 'GET') {
            self::list($spec);
        }
        if ($method === 'POST') {
            self::write($spec);
        }
        Response::error('Method not allowed.', 405);
    }

    /**
     * Resolve a capability slot that may name one capability or several
     * alternatives.
     *
     * Reads in particular often have two legitimate routes: staff reach
     * invoices through the `billing` screen, while a consignee reaches their
     * own through `finance.invoices_view_own`. Requiring a single key forced
     * one of those two groups out.
     *
     * @param  array<string,mixed> $capabilities
     * @return array<string,mixed> the authenticated user
     */
    private static function requireCapability(array $capabilities, string $slot, ?string $fallbackSlot = null): array
    {
        $required = $capabilities[$slot]
            ?? ($fallbackSlot !== null ? ($capabilities[$fallbackSlot] ?? null) : null)
            ?? $capabilities['read'];

        return is_array($required)
            ? Rbac::requireAny(...$required)
            : Rbac::require($required);
    }

    /** @param array<string,mixed> $spec */
    private static function list(array $spec): never
    {
        $user = self::requireCapability($spec['capabilities'], 'read');

        /*
         * A last gate for collections where a capability grant is not the
         * whole story.
         *
         * The company registry is the case this exists for: it is readable by
         * staff, and must stay unreadable by customers however the permissions
         * matrix is later edited. A capability list alone cannot express that,
         * because an administrator can grant any capability to any role.
         */
        if (isset($spec['beforeRead']) && is_callable($spec['beforeRead'])) {
            $spec['beforeRead']($user);
        }

        $table    = $spec['table'];
        $idColumn = $spec['idColumn'] ?? 'id';

        $sql    = "SELECT * FROM `$table` WHERE 1 = 1";
        $params = [];

        // Single record by id.
        $requestedId = $_GET['id'] ?? null;
        if (is_string($requestedId) && $requestedId !== '') {
            $sql     .= " AND `$idColumn` = ?";
            $params[] = $requestedId;
        }

        // Row-level scope: a consignee sees their own company's records, a
        // cargo officer sees their station's. Applied in SQL, so out-of-scope
        // rows never leave the database — the portals used to filter in the
        // browser, which meant every record was already on the client.
        if (isset($spec['scope'])) {
            $scope  = Rbac::scopeClause($user, $spec['scope']);
            $sql   .= $scope['sql'];
            $params = array_merge($params, $scope['params']);
        }

        // Delta sync: ?since=<iso8601> returns only what changed.
        $since = $_GET['since'] ?? null;
        if (is_string($since) && $since !== '' && self::hasColumn($table, 'updated_at')) {
            $sql     .= ' AND `updated_at` > ?';
            $params[] = $since;
        }

        $sql .= ' ORDER BY ' . ($spec['orderBy'] ?? '`' . $idColumn . '` DESC');

        $limit  = min(max((int) ($_GET['limit'] ?? 1000), 1), 5000);
        $offset = max((int) ($_GET['offset'] ?? 0), 0);
        $sql   .= " LIMIT $limit OFFSET $offset";

        $stmt = Db::conn()->prepare($sql);
        $stmt->execute($params);
        $rows = $stmt->fetchAll();

        // Expand the *Text columns that hold JSON back into real structures.
        $jsonColumns = $spec['jsonColumns'] ?? [];
        $rows = array_map(static function (array $row) use ($jsonColumns): array {
            foreach ($jsonColumns as $field => $column) {
                $raw          = $row[$column] ?? null;
                $decoded      = $raw !== null && $raw !== '' ? json_decode((string) $raw, true) : null;
                $row[$field]  = is_array($decoded) ? $decoded : [];
                unset($row[$column]);
            }
            return $row;
        }, $rows);

        // ETag lets an unchanged poll answer 304 with no body. With the client
        // polling every 5s per tab, most responses are byte-identical.
        $etag = '"' . substr(hash('sha256', json_encode($rows) ?: ''), 0, 32) . '"';
        header('ETag: ' . $etag);
        if (($_SERVER['HTTP_IF_NONE_MATCH'] ?? '') === $etag) {
            http_response_code(304);
            exit;
        }

        Response::data($rows);
    }

    /** @param array<string,mixed> $spec */
    private static function write(array $spec): never
    {
        $body   = Http::jsonBody();
        $action = strtoupper((string) ($body['action'] ?? 'UPSERT'));

        $table    = $spec['table'];
        $entity   = $spec['entity'];
        $idColumn = $spec['idColumn'] ?? 'id';

        // ── Purge ───────────────────────────────────────────────────────────
        //
        // This used to be an unauthenticated POST that emptied the table.
        if ($action === 'PURGE_ALL') {
            $actor = self::requireCapability($spec['capabilities'], 'purge');

            // Destroying operational records should not be a single
            // mistyped request, so it takes an explicit confirmation.
            if (($body['confirm'] ?? null) !== $table) {
                Response::error(
                    'Purging is irreversible. Repeat the request with {"confirm":"' . $table . '"} to proceed.',
                    422
                );
            }

            $count = (int) Db::conn()->query("SELECT COUNT(*) FROM `$table`")->fetchColumn();
            Db::conn()->exec("DELETE FROM `$table`");

            Audit::record('collection.purge', $entity, null, Audit::SUCCESS, [
                'table'        => $table,
                'rowsDeleted'  => $count,
            ], $actor);

            Response::ok(['message' => "Purged $count record(s).", 'deleted' => $count]);
        }

        // ── Delete ──────────────────────────────────────────────────────────
        if ($action === 'DELETE') {
            $actor = self::requireCapability($spec['capabilities'], 'delete', 'write');

            $id = (string) ($body['id'] ?? '');
            if ($id === '') {
                Response::error('An id is required.', 422);
            }

            $existing = self::fetchRow($table, $idColumn, $id);
            if ($existing === null) {
                Response::error(ucfirst($entity) . ' not found.', 404);
            }
            if (isset($spec['scope']['company'])) {
                Rbac::assertCanTouchRow($actor, $existing, $spec['scope']['company']);
            }

            Db::conn()->prepare("DELETE FROM `$table` WHERE `$idColumn` = ?")->execute([$id]);

            Audit::record('collection.delete', $entity, $id, Audit::SUCCESS, null, $actor);
            Response::ok(['message' => ucfirst($entity) . ' deleted.']);
        }

        // ── Upsert ──────────────────────────────────────────────────────────
        if ($action !== 'UPSERT') {
            Response::error('Unknown action.', 400);
        }

        $actor = self::requireCapability($spec['capabilities'], 'write');

        // A single record, not the whole collection.
        $payload = $body['record'] ?? $body[$entity] ?? null;
        if (!is_array($payload)) {
            Response::error(
                'Send one record as {"action":"upsert","record":{...}}. '
                . 'Submitting the whole collection is no longer supported, because concurrent '
                . 'writers silently overwrote each other.',
                422
            );
        }

        $id       = (string) ($payload[$idColumn] ?? '');
        $existing = $id !== '' ? self::fetchRow($table, $idColumn, $id) : null;

        /*
         * Fall back to the business key when no internal id was sent.
         *
         * Every record here has two identifiers: the generated surrogate in
         * `id`, and the one the business actually uses — tripId, dealNumber,
         * invoiceNumber — which is what appears on a manifest, gets read down
         * a phone from a siding, and is what every other endpoint accepts.
         * gps.php looks a consignment up with `WHERE id = ? OR tripId = ?`;
         * recording a payment accepts either the id or the invoice number.
         *
         * This path did not. Posting {tripId: "TRIP-0042", status: "ARRIVED"}
         * found no existing row, so it generated a fresh surrogate and
         * INSERTED — producing a second consignment carrying the same
         * tripId, and skipping, in one step, the status transition rules
         * (which need the previous status), the row-level scope check (which
         * needs the existing row) and optimistic concurrency. A train could
         * be written straight to COMPLETED without ever being dispatched,
         * and the duplicate then shadowed the real record, because every
         * lookup elsewhere is a LIMIT 1 on the business key.
         */
        $naturalKey = (string) ($spec['naturalKey'] ?? '');
        if ($existing === null && $naturalKey !== '' && $naturalKey !== $idColumn) {
            $natural = trim((string) ($payload[$naturalKey] ?? ''));
            if ($natural !== '' && self::hasColumn($table, $naturalKey)) {
                $existing = self::fetchRow($table, $naturalKey, $natural);
                if ($existing !== null) {
                    // Adopt the stored surrogate so this becomes an update of
                    // the record that is already there, not a second copy.
                    $id = (string) ($existing[$idColumn] ?? '');
                }
            }
        }

        /*
         * Opening a record and amending one are different acts.
         *
         * The write gate above runs before anything is known about whether a
         * record already exists, so a collection that needs one capability to
         * create and a weaker one to edit could not express it: deals.php
         * required deals.create for every write, which meant Head of
         * Operations held deals.edit and deals.approve and could use neither.
         * The capability was reachable only by an account that could already
         * open contracts of its own, which is the opposite of the split.
         *
         * So the write slot now names everything allowed through the door,
         * and an optional 'create' slot is checked here, once it is known
         * that there is nothing to amend.
         */
        if ($existing === null && isset($spec['capabilities']['create'])) {
            $needed = $spec['capabilities']['create'];
            $held   = is_array($needed)
                ? array_filter($needed, static fn($c) => Rbac::can($actor, $c)) !== []
                : Rbac::can($actor, $needed);

            if (!$held) {
                $name = is_array($needed) ? implode(' or ', $needed) : $needed;
                Audit::record(
                    'authz.denied',
                    'capability',
                    is_array($needed) ? ($needed[0] ?? '') : $needed,
                    Audit::DENIED,
                    ['entity' => $entity, 'reason' => 'create_requires_stronger_capability'],
                    $actor
                );
                Response::error(
                    sprintf('Creating a new %s requires the %s capability.', $entity, $name),
                    403,
                    ['requiredCapability' => $needed]
                );
            }
        }

        if ($existing !== null && isset($spec['scope']['company'])) {
            Rbac::assertCanTouchRow($actor, $existing, $spec['scope']['company']);
        }

        // Optimistic concurrency: if the caller tells us which version they
        // read, refuse to overwrite a newer one.
        $versioned = ($spec['versioned'] ?? false) && self::hasColumn($table, 'version');
        if ($versioned && $existing !== null && isset($payload['version'])) {
            $sent    = (int) $payload['version'];
            $current = (int) ($existing['version'] ?? 1);
            if ($sent !== $current) {
                Response::error(
                    'This record changed since you loaded it. Reload and reapply your edit.',
                    409,
                    ['expectedVersion' => $current, 'submittedVersion' => $sent, 'current' => $existing]
                );
            }
        }

        /*
         * Hand the validator the row as it stands.
         *
         * A rule about a *change* -- may this status follow that one, may
         * this field still be edited -- cannot be expressed without knowing
         * what is already there. deals.php has been reaching for
         * `$input['__existingStatus']` since it was written, and nothing ever
         * supplied it, so its check that clearing a deal for loading needs
         * deals.approve also refused an ordinary edit to a deal that was
         * already approved.
         *
         * Prefixed, so it cannot collide with a real column, and stripped
         * below before anything is written.
         */
        $payload['__existing']       = $existing;
        $payload['__existingStatus'] = $existing === null ? null : ($existing['status'] ?? null);

        /** @var callable $validate */
        $validate = $spec['validate'];
        $clean    = $validate($payload, $actor);

        unset($clean['__existing'], $clean['__existingStatus']);

        if ($id === '') {
            $id = strtolower(substr($entity, 0, 4)) . '_' . bin2hex(random_bytes(8));
        }
        $clean[$idColumn] = $id;

        // Fold structured fields back into their *Text storage columns.
        foreach (($spec['jsonColumns'] ?? []) as $field => $column) {
            if (array_key_exists($field, $payload)) {
                $clean[$column] = json_encode($payload[$field] ?? []);
            }
        }

        /*
         * Attach the record to a company in the registry.
         *
         * Every scoped table carries both a company NAME and a companyId.
         * Writing only the name is what let a rename detach a customer's
         * history, so any record that names a company gets the id too —
         * registering the organisation if it is new, which is what happens
         * when a deal is raised against a consignee not yet on file.
         *
         * A consignee's own writes are pinned to their own company: taking
         * the name from the payload would let them file a record against
         * somebody else's organisation.
         */
        $companyColumn = $spec['scope']['company'] ?? null;
        if ($companyColumn !== null && self::hasColumn($table, 'companyId')) {
            $scope = Rbac::scopeFor($actor);

            if ($scope['scope'] === 'company') {
                $clean['companyId'] = $scope['companyId']
                    ?? Company::ensure($scope['company'], $actor);
                if ($scope['company'] !== null && $scope['company'] !== '') {
                    $clean[$companyColumn] = $scope['company'];
                }
            } else {
                $named = $clean[$companyColumn]
                    ?? $existing[$companyColumn]
                    ?? null;
                $companyId = Company::ensure($named, $actor);
                if ($companyId !== null) {
                    $clean['companyId'] = $companyId;
                }
            }
        }

        $now = gmdate('Y-m-d\TH:i:s\Z');
        if (self::hasColumn($table, 'updated_at')) {
            $clean['updated_at'] = $now;
        }
        if (self::hasColumn($table, 'createdAt') && $existing === null && !isset($clean['createdAt'])) {
            $clean['createdAt'] = $now;
        }
        if ($versioned) {
            $clean['version'] = $existing === null ? 1 : ((int) ($existing['version'] ?? 1)) + 1;
        }

        // Only write columns that actually exist, so a stray field in the
        // payload cannot fail the whole request.
        $columns = array_values(array_filter(
            array_keys($clean),
            static fn($c) => self::hasColumn($table, (string) $c)
        ));
        $values = array_map(static fn($c) => $clean[$c], $columns);

        $sql = Db::upsertSql($table, $columns, [$idColumn]);
        Db::conn()->prepare($sql)->execute($values);

        if (isset($spec['onWrite']) && is_callable($spec['onWrite'])) {
            $spec['onWrite'](Db::conn(), $clean, $actor);
        }

        Audit::record(
            $existing === null ? 'collection.create' : 'collection.update',
            $entity,
            $id,
            Audit::SUCCESS,
            null,
            $actor
        );

        $saved = self::fetchRow($table, $idColumn, $id);
        Response::json([
            'status' => 'success',
            'record' => $saved,
            $entity  => $saved,
        ], $existing === null ? 201 : 200);
    }

    /** @return array<string,mixed>|null */
    private static function fetchRow(string $table, string $idColumn, string $id): ?array
    {
        $stmt = Db::conn()->prepare("SELECT * FROM `$table` WHERE `$idColumn` = ? LIMIT 1");
        $stmt->execute([$id]);
        $row = $stmt->fetch();
        return $row === false ? null : $row;
    }

    /** @var array<string,string[]> */
    private static array $columnCache = [];

    /** Column names of a table, cached per request. */
    public static function columns(string $table): array
    {
        if (isset(self::$columnCache[$table])) {
            return self::$columnCache[$table];
        }

        $names = [];
        try {
            if (Db::isMysql()) {
                $stmt = Db::conn()->prepare(
                    'SELECT COLUMN_NAME FROM information_schema.COLUMNS
                      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?'
                );
                $stmt->execute([$table]);
                $names = array_map(static fn($r) => (string) $r['COLUMN_NAME'], $stmt->fetchAll());
            } else {
                $rows  = Db::conn()->query("PRAGMA table_info(`$table`)")->fetchAll();
                $names = array_map(static fn($r) => (string) $r['name'], $rows);
            }
        } catch (Throwable $e) {
            error_log('[bueno][collection] column introspection failed for ' . $table . ': ' . $e->getMessage());
        }

        self::$columnCache[$table] = $names;
        return $names;
    }

    public static function hasColumn(string $table, string $column): bool
    {
        return in_array($column, self::columns($table), true);
    }
}
