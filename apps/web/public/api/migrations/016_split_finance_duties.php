<?php
/**
 * Separate raising a bill from banking the money.
 *
 * Both finance roles held finance.invoices_issue and finance.payments_record
 * together, so one account could raise an invoice against a customer and then
 * mark that same invoice settled. The ledger has nothing to disagree with: an
 * invoice and a payment that cancel each other look exactly like a debt that
 * was billed and paid, and nobody else need ever see the transaction.
 *
 * The defaults in the capability registry now split the two. This applies the
 * same change to an installation that already has a stored matrix, because
 * Rbac::matrix() prefers any stored row to the code defaults — so without
 * this, a running site keeps the combined grants until somebody notices and
 * presses "Reset to Defaults", which would also discard every other
 * adjustment they had made.
 *
 * It is therefore a surgical edit, not a reset: it removes two capabilities
 * from two roles and leaves everything else in the stored matrix exactly as
 * it is. A role that has already been adjusted keeps its adjustments.
 *
 * ADMIN, CEO and MD are untouched. A superuser holding everything is the
 * point of a superuser, and a business this size needs someone who can act
 * when one of the two finance staff is away; those actions are audited.
 */

declare(strict_types=1);

return static function (PDO $pdo): void {
    // role => capabilities it should no longer hold
    $revoke = [
        // Raises the invoice, so must not also bank against it.
        'ACCOUNTANT'      => ['finance.payments_record', 'finance.bank_reconciliation'],
        // Banks the money, so must not also decide what is owed.
        'HEAD_OF_FINANCE' => ['finance.invoices_issue'],
    ];

    $select = $pdo->prepare('SELECT permissionsJson FROM bueno_role_permissions WHERE roleKey = ? LIMIT 1');
    $update = $pdo->prepare(
        'UPDATE bueno_role_permissions SET permissionsJson = ?, updatedAt = ? WHERE roleKey = ?'
    );
    $now = gmdate('Y-m-d\TH:i:s\Z');

    $touched = 0;

    foreach ($revoke as $role => $capabilities) {
        $select->execute([$role]);
        $stored = $select->fetchColumn();

        if ($stored === false) {
            // No stored row means this role already falls through to the code
            // defaults, which carry the split. Nothing to do.
            echo sprintf("         %-18s uses the application defaults\n", $role);
            flush();
            continue;
        }

        $current = json_decode((string) $stored, true);
        if (!is_array($current)) {
            echo sprintf("         %-18s stored matrix is unreadable, left alone\n", $role);
            flush();
            continue;
        }

        $after = array_values(array_filter(
            $current,
            static fn($c) => is_string($c) && !in_array($c, $capabilities, true)
        ));

        $removed = array_values(array_diff($current, $after));

        if ($removed === []) {
            echo sprintf("         %-18s already separated\n", $role);
            flush();
            continue;
        }

        $update->execute([json_encode($after), $now, $role]);
        $touched++;

        echo sprintf(
            "         %-18s no longer holds %s\n",
            $role,
            implode(', ', $removed)
        );
        flush();
    }

    /*
     * Leaving nobody able to issue an invoice, or nobody able to bank a
     * payment, would stop billing altogether. Say so loudly rather than
     * discovering it at month end.
     */
    $rows = $pdo->query('SELECT roleKey, permissionsJson FROM bueno_role_permissions')->fetchAll(PDO::FETCH_ASSOC);
    $canIssue = [];
    $canBank  = [];
    foreach ($rows as $r) {
        $caps = json_decode((string) $r['permissionsJson'], true);
        if (!is_array($caps)) {
            continue;
        }
        if (in_array('finance.invoices_issue', $caps, true)) {
            $canIssue[] = (string) $r['roleKey'];
        }
        if (in_array('finance.payments_record', $caps, true)) {
            $canBank[] = (string) $r['roleKey'];
        }
    }

    if ($rows !== []) {
        echo sprintf(
            "         invoices may be issued by: %s\n",
            $canIssue === [] ? 'NOBODY — check the permissions editor' : implode(', ', $canIssue)
        );
        echo sprintf(
            "         payments may be banked by: %s\n",
            $canBank === [] ? 'NOBODY — check the permissions editor' : implode(', ', $canBank)
        );
    }

    if ($touched > 0) {
        echo sprintf("         %d role(s) changed\n", $touched);
    }
    flush();
};
