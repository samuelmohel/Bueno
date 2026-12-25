<?php
/**
 * Bueno Freight OS — the privileged action record
 *
 *   GET /api/audit.php[?action=|actor=|entity=|outcome=|since=|limit=|offset=]
 *
 * Every privileged action in this system has been written to bueno_audit_log
 * since migration 002, and until now nothing could read it back. The
 * capability existed — system.audit_view, "Read the tamper-evident record of
 * privileged actions" — and granted nothing, because no endpoint implemented
 * it. So the permissions matrix offered an assurance the software could not
 * keep.
 *
 * That is worse than having no log. A log nobody reads deters nobody and
 * answers nothing: when a rate is changed, a consignment is cancelled or an
 * account is reset, the record existed and could not be produced.
 *
 * Read-only by construction. There is no write path here and no delete path
 * anywhere — entries are made by Audit::record() as a side effect of the
 * action being audited, never by request. A record that its subject can edit
 * is not evidence.
 */

declare(strict_types=1);

require_once __DIR__ . '/_lib/bootstrap.php';

if (Http::method() !== 'GET') {
    // Deliberately 405 rather than 404: the endpoint exists, writing to it
    // does not.
    Response::error('The audit record is read-only.', 405);
}

$actor = Rbac::require('system.audit_view');

$sql    = 'SELECT id, occurred_at, actor_id, actor_role, action, entity, entity_id,
                  outcome, ip, detail
             FROM bueno_audit_log
            WHERE 1 = 1';
$params = [];

/*
 * Filters, all optional and all exact-match except `since`.
 *
 * No free-text search over `detail`: it holds a JSON blob whose shape varies
 * by action, and a LIKE over it would be both slow and a way to confirm the
 * contents of records the reader cannot otherwise interpret.
 */
$filters = [
    'action'  => 'action',
    'actor'   => 'actor_id',
    'entity'  => 'entity',
    'outcome' => 'outcome',
];

foreach ($filters as $param => $column) {
    $value = $_GET[$param] ?? null;
    if (is_string($value) && trim($value) !== '') {
        $sql     .= " AND `$column` = ?";
        $params[] = trim($value);
    }
}

$since = $_GET['since'] ?? null;
if (is_string($since) && trim($since) !== '') {
    $parsed = strtotime(trim($since));
    if ($parsed === false) {
        Response::error('`since` must be a date the server can read, such as 2026-12-01.', 422);
    }
    $sql     .= ' AND occurred_at >= ?';
    $params[] = gmdate('Y-m-d\TH:i:s\Z', $parsed);
}

// Newest first: the question is almost always "what just happened".
$sql .= ' ORDER BY occurred_at DESC, id DESC';

$limit  = min(max((int) ($_GET['limit'] ?? 100), 1), 500);
$offset = max((int) ($_GET['offset'] ?? 0), 0);
$sql   .= " LIMIT $limit OFFSET $offset";

$stmt = Db::conn()->prepare($sql);
$stmt->execute($params);
$rows = $stmt->fetchAll();

/*
 * `detail` is stored as JSON. Returned decoded so a reader does not have to
 * parse a string out of a parsed response, and as an empty object rather
 * than null when it is absent or unreadable, so the shape never varies.
 */
$rows = array_map(static function (array $row): array {
    $raw = $row['detail'] ?? null;
    $decoded = ($raw !== null && $raw !== '') ? json_decode((string) $raw, true) : null;
    $row['detail'] = is_array($decoded) ? $decoded : [];
    return $row;
}, $rows);

$total = (int) Db::conn()->query('SELECT COUNT(*) FROM bueno_audit_log')->fetchColumn();

/*
 * Reading the record is itself a privileged action, so it is recorded.
 *
 * Without this, the one action that reveals every other action would be the
 * only one leaving no trace — and "who has been reading the audit log" is a
 * question worth being able to answer.
 */
Audit::record('audit.viewed', 'audit_log', null, Audit::SUCCESS, [
    'returned' => count($rows),
    'filters'  => array_intersect_key($_GET, $filters + ['since' => 'since']),
], $actor);

Response::json([
    'status'  => 'success',
    'entries' => $rows,
    'count'   => count($rows),
    'total'   => $total,
    'limit'   => $limit,
    'offset'  => $offset,
], 200);
