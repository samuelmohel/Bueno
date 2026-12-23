<?php
/**
 * Bueno Freight OS — authorization hygiene
 *
 * The authorization matrix is the one piece of state where being wrong is
 * silent. A missing capability looks like a broken feature, an extra one looks
 * like nothing at all, and neither raises an error anywhere.
 *
 * A live installation reached exactly that state: the legacy importer carried
 * bueno_role_permissions across from an old export, Rbac::matrix() prefers any
 * stored row to the code defaults, and the platform inherited a half-migrated
 * matrix — the Accountant held three capabilities and could not issue an
 * invoice, while a cargo officer could delete a commercial contract and a
 * customer account could write to consignments.
 *
 * These checks are static: they read the source rather than a database,
 * because the fault is in what the code is willing to import and in what the
 * defaults say, not in any particular row.
 */

declare(strict_types=1);

$root = dirname(__DIR__, 2);
require_once $root . '/apps/web/public/api/_lib/capabilities.php';

$pass = 0;
$fail = 0;

function check(string $what, bool $ok, string $detail = ''): void
{
    global $pass, $fail;
    if ($ok) {
        $pass++;
        echo "  [PASS] $what\n";
        return;
    }
    $fail++;
    echo "  [FAIL] $what\n";
    if ($detail !== '') {
        echo "         $detail\n";
    }
}

// ── The matrix must never be importable ─────────────────────────────────────

$importers = [
    'apps/web/public/api/setup.php',
    'scripts/import-legacy-data.php',
];

foreach ($importers as $rel) {
    $path = $root . '/' . $rel;
    if (!is_file($path)) {
        check("$rel exists", false);
        continue;
    }

    $src = (string) file_get_contents($path);

    // Strip block and line comments, so the explanatory note naming the table
    // does not read as the table still being on the list.
    $code = preg_replace('#/\*.*?\*/#s', '', $src) ?? $src;
    $code = preg_replace('#^\s*//.*$#m', '', $code) ?? $code;

    check(
        "$rel does not import the authorization matrix",
        !str_contains($code, 'bueno_role_permissions'),
        'bueno_role_permissions appears in executable code; importing it '
        . 'overwrites the current defaults with a stale vocabulary.'
    );
}

// ── Defaults must be internally coherent ────────────────────────────────────

$roles  = Capabilities::ROLES;
$matrix = Capabilities::normalizeMatrix(null);

check(
    'every role has a default capability set',
    count(array_diff($roles, array_keys($matrix))) === 0,
    'missing: ' . implode(', ', array_diff($roles, array_keys($matrix)))
);

// Someone must be able to administer permissions, or the matrix can never be
// repaired through the application.
$administrators = [];
foreach ($matrix as $role => $caps) {
    if (in_array('system.permissions_edit', $caps, true) && in_array('permissions', $caps, true)) {
        $administrators[] = $role;
    }
}
check(
    'at least one role can administer the permissions matrix',
    $administrators !== [],
    'no role holds both "permissions" and "system.permissions_edit"'
);

// Every capability named in the defaults must exist in the registry, or the
// grant is silently dropped by normalizeMatrix and the role quietly loses it.
$unknown = [];
foreach ($matrix as $role => $caps) {
    foreach ($caps as $cap) {
        if (!Capabilities::exists($cap)) {
            $unknown[] = "$role:$cap";
        }
    }
}
check(
    'no default grants an unknown capability',
    $unknown === [],
    implode(', ', $unknown)
);

// ── External roles must stay external ───────────────────────────────────────

$writeCaps = [
    'ops.loading_update',
    'ops.dispatch',
    'ops.unloading_confirm',
    'deals.create',
    'deals.edit',
    'deals.delete',
    'finance.invoices_issue',
    'finance.payments_record',
    'fleet.register',
    'users.create',
    'system.permissions_edit',
];

foreach (Capabilities::EXTERNAL_ROLES as $role) {
    $held = array_values(array_intersect($matrix[$role] ?? [], $writeCaps));
    check(
        "the $role role holds no operational write capability",
        $held === [],
        'holds: ' . implode(', ', $held)
    );
}

// ── Separation of duties ────────────────────────────────────────────────────

/*
 * Whoever raises an invoice must not also record its settlement.
 *
 * One account holding both can bill a customer and mark that same bill paid,
 * and the ledger has nothing to disagree with: an invoice and a payment that
 * cancel each other look exactly like a debt that was billed and settled.
 *
 * The administrative roles are excluded. A superuser holding everything is
 * the point of a superuser, and a business this size needs someone who can
 * act when one of the two finance staff is away; those actions are audited.
 * The control is over ordinary operations, not an absolute one.
 */
$combined = [];
foreach ($matrix as $role => $caps) {
    if (in_array($role, ['ADMIN', 'CEO', 'MD'], true)) {
        continue;
    }
    if (in_array('finance.invoices_issue', $caps, true)
        && in_array('finance.payments_record', $caps, true)) {
        $combined[] = $role;
    }
}
check(
    'no operational role both issues invoices and records payments against them',
    $combined === [],
    'both held by: ' . implode(', ', $combined)
        . ' — one account can raise a debt and mark it settled'
);

// The same separation, stated from the other side: somebody must still be
// able to do each of them, or the split has simply broken billing.
$canIssue = [];
$canBank  = [];
foreach ($matrix as $role => $caps) {
    if (in_array('finance.invoices_issue', $caps, true)) {
        $canIssue[] = $role;
    }
    if (in_array('finance.payments_record', $caps, true)) {
        $canBank[] = $role;
    }
}
check('at least one role can issue an invoice', $canIssue !== []);
check('at least one role can record a payment', $canBank !== []);

// A siding must not be able to delete the contract it is loading against.
$cargo = $matrix['CARGO_OFFICER'] ?? [];
check(
    'a cargo officer cannot delete a commercial deal',
    !in_array('deals.delete', $cargo, true)
);
check(
    'a cargo officer cannot create a commercial deal',
    !in_array('deals.create', $cargo, true)
);

// ── Report ──────────────────────────────────────────────────────────────────

echo "\n";
if ($fail === 0) {
    echo "All $pass authorization hygiene assertions passed.\n";
    exit(0);
}
echo "$fail of " . ($pass + $fail) . " authorization hygiene assertions FAILED.\n";
exit(1);
