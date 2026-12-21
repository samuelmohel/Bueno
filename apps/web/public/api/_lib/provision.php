<?php
/**
 * Bueno Freight OS — issuing the internal staff accounts
 *
 * The roster and the credential rules, in one place, so that the command-line
 * script and the browser setup page cannot drift apart. They were the same
 * logic written twice, and the copy that mattered was the one nobody could
 * reach: shared hosting with no terminal leaves the CLI script unusable on the
 * very deployment that needs it most.
 *
 * Everything here is written to be run more than once. Creating is skipped for
 * an account that exists; rotating replaces the credential and ends the
 * sessions it opened.
 */

declare(strict_types=1);

if (isset($_SERVER['SCRIPT_FILENAME']) && realpath($_SERVER['SCRIPT_FILENAME']) === realpath(__FILE__)) {
    http_response_code(403);
    exit;
}

require_once __DIR__ . '/db.php';
require_once __DIR__ . '/audit.php';

final class Provision
{
    /**
     * The internal roles, and the account each one gets.
     *
     * Deliberately one account per role rather than per person: this is the
     * starting set for a deployment or a handover. Real people are added from
     * the User Directory afterwards, which is also where someone leaving gets
     * deactivated.
     *
     * Keyed by role, except where one role is posted to more than one station.
     *
     * @var array<string,array{0:string,1:string,2:?string}>
     */
    public const STAFF = [
        'ADMIN'              => ['System Administrator',      'admin',       null],
        'CEO'                => ['Managing Director',         'md',          null],
        'HEAD_OF_OPERATIONS' => ['Head of Operations',        'operations',  null],
        'HEAD_OF_FINANCE'    => ['Head of Finance',           'finance',     null],
        'ACCOUNTANT'         => ['Accountant',                'accounts',    null],
        'CARGO_OFFICER'      => ['Cargo Officer — Papalanto', 'siding.papa', 'PAPA'],
        'CARGO_OFFICER:MNY'  => ['Cargo Officer — Moniya',    'siding.mny',  'MNY'],
    ];

    /**
     * A credential that can be read off a screen and typed without ambiguity.
     *
     * No O/0 or I/l/1, and grouped, because these get dictated over a phone to
     * someone standing at a siding. Entropy is still well over 70 bits.
     */
    public static function issueSecret(): string
    {
        $alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
        $parts    = [];
        for ($g = 0; $g < 3; $g++) {
            $chunk = '';
            for ($i = 0; $i < 5; $i++) {
                $chunk .= $alphabet[random_int(0, strlen($alphabet) - 1)];
            }
            $parts[] = $chunk;
        }
        return implode('-', $parts);
    }

    /**
     * Is the schema far enough along to hold accounts?
     */
    public static function ready(PDO $pdo): bool
    {
        try {
            $pdo->query('SELECT 1 FROM bueno_users LIMIT 1');
            return true;
        } catch (Throwable $e) {
            return false;
        }
    }

    /**
     * The internal accounts as they stand, changing nothing.
     *
     * @return array<int,array<string,mixed>>
     */
    public static function listStaff(PDO $pdo): array
    {
        return $pdo->query(
            "SELECT id, fullName, email, role, assignedStation, status,
                    must_change_credentials, last_login_at,
                    CASE WHEN password_hash IS NULL OR password_hash = '' THEN 0 ELSE 1 END AS hasSecret
               FROM bueno_users
              WHERE UPPER(COALESCE(userType,'STAFF')) = 'STAFF'
              ORDER BY role, email"
        )->fetchAll(PDO::FETCH_ASSOC);
    }

    /**
     * Create the missing accounts, or re-credential the ones already there.
     *
     * @param array{domain?:string, rotate?:bool, only?:?array<int,string>, origin?:string} $opts
     * @return array{
     *   issued:array<int,array{role:string,name:string,email:string,secret:string,station:?string,what:string}>,
     *   skipped:array<int,array{role:string,email:string}>,
     *   rotated:bool
     * }
     */
    public static function run(PDO $pdo, array $opts = []): array
    {
        $domain = strtolower(trim((string) ($opts['domain'] ?? 'bueno.ng')));
        $rotate = (bool) ($opts['rotate'] ?? false);
        $only   = $opts['only'] ?? null;
        $origin = (string) ($opts['origin'] ?? 'provision-staff.php');

        if ($domain === '') {
            $domain = 'bueno.ng';
        }

        $now     = gmdate('Y-m-d\TH:i:s\Z');
        $issued  = [];
        $skipped = [];

        foreach (self::STAFF as $key => [$fullName, $localPart, $station]) {
            $role  = explode(':', $key)[0];
            $email = $localPart . '@' . $domain;

            if ($only !== null && !in_array($role, $only, true) && !in_array($key, $only, true)) {
                continue;
            }

            $find = $pdo->prepare('SELECT * FROM bueno_users WHERE LOWER(email) = LOWER(?) LIMIT 1');
            $find->execute([$email]);
            $existing = $find->fetch(PDO::FETCH_ASSOC);

            $secret = self::issueSecret();
            $hash   = password_hash($secret, PASSWORD_BCRYPT);

            if ($existing !== false) {
                if (!$rotate) {
                    $skipped[] = ['role' => $role, 'email' => $email];
                    continue;
                }

                $pdo->prepare(
                    'UPDATE bueno_users
                        SET password_hash = ?, must_change_credentials = 1, failed_attempts = 0,
                            locked_until = NULL, token_version = token_version + 1,
                            status = ?, updated_at = ?
                      WHERE id = ?'
                )->execute([$hash, 'ACTIVE', $now, $existing['id']]);

                /*
                 * End every session this account already has.
                 *
                 * A new password that leaves existing sessions alive has not
                 * rotated anything: whoever is already signed in stays signed
                 * in, which is exactly the case rotation is meant to close.
                 */
                $pdo->prepare('UPDATE bueno_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL')
                    ->execute([$now, $existing['id']]);

                Audit::record('users.credential_rotated', 'user', (string) $existing['id'], Audit::SUCCESS, [
                    'role'   => $role,
                    'by'     => $origin,
                    'reason' => 'bulk re-credential',
                ], null);

                $issued[] = [
                    'role' => $role, 'name' => $fullName, 'email' => $email,
                    'secret' => $secret, 'station' => $station, 'what' => 'rotated',
                ];
                continue;
            }

            $id      = 'usr_' . bin2hex(random_bytes(8));
            $staffId = strtoupper(substr(preg_replace('/[^A-Za-z]/', '', $role) ?? 'STAFF', 0, 3))
                     . '-' . str_pad((string) random_int(1, 999), 3, '0', STR_PAD_LEFT);

            $pdo->prepare(
                'INSERT INTO bueno_users
                    (id, fullName, email, role, userType, assignedStation, staffId, pin, status,
                     password_hash, must_change_credentials, failed_attempts, createdAt, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0, ?, ?)'
            )->execute([
                $id, $fullName, $email, $role, 'STAFF', $station, $staffId, '', 'ACTIVE',
                $hash, $now, $now,
            ]);

            Audit::record('users.create', 'user', $id, Audit::SUCCESS, [
                'role' => $role,
                'by'   => $origin,
            ], null);

            $issued[] = [
                'role' => $role, 'name' => $fullName, 'email' => $email,
                'secret' => $secret, 'station' => $station, 'what' => 'created',
            ];
        }

        return ['issued' => $issued, 'skipped' => $skipped, 'rotated' => $rotate];
    }
}
