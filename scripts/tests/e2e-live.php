<?php
/**
 * Bueno Freight OS — live end-to-end walkthrough
 *
 * Drives one complete consignment against a running installation, from the
 * enquiry a stranger submits on the public site through to the settled
 * invoice that closes the deal, using a separate account for each stage so
 * that role separation is exercised and not merely assumed.
 *
 *   php scripts/tests/e2e-live.php            run the walkthrough, leave the records
 *   php scripts/tests/e2e-live.php --cleanup  run it, then remove what it wrote
 *   php scripts/tests/e2e-live.php --sweep    remove what ANY earlier run wrote, then stop
 *
 * It needs one administrator sign-in. Everything else it provisions for
 * itself: the staff accounts it needs are minted at the start, used once, and
 * deactivated at the end, so no standing credential is created and the
 * administrator's own password is the only secret involved.
 *
 * Nothing here is destructive to existing data. Every record it writes is
 * tagged E2E and listed at the end so it can be removed.
 *
 * Configuration, all optional:
 *   BUENO_URL     base URL              (default: the production site)
 *   BUENO_ID      administrator sign-in (prompted if absent)
 *   BUENO_SECRET  administrator password (prompted if absent)
 */

declare(strict_types=1);

// ── Configuration ───────────────────────────────────────────────────────────

const DEFAULT_URL = 'https://360.specklessinnovations.com';

$BASE    = rtrim((string) (getenv('BUENO_URL') ?: DEFAULT_URL), '/');
$CLEANUP = in_array('--cleanup', $argv, true);
$SWEEP   = in_array('--sweep', $argv, true);
$RUN     = strtoupper(substr(bin2hex(random_bytes(3)), 0, 5));

/**
 * Locate a certificate authority bundle.
 *
 * PHP on Windows ships without one, so an HTTPS request fails with "unable to
 * get local issuer certificate" and the obvious workaround is to turn
 * verification off. This script carries an administrator password, so that is
 * not an acceptable trade: find a real bundle or refuse to run. Git for
 * Windows installs one, and so does every Linux distribution.
 */
function findCaBundle(): ?string
{
    $candidates = array_filter([
        getenv('BUENO_CAINFO') ?: null,
        getenv('SSL_CERT_FILE') ?: null,
        ini_get('curl.cainfo') ?: null,
        ini_get('openssl.cafile') ?: null,
        'C:/Program Files/Git/mingw64/etc/ssl/certs/ca-bundle.crt',
        'C:/Program Files/Git/usr/ssl/certs/ca-bundle.crt',
        'C:/Program Files (x86)/Git/mingw64/etc/ssl/certs/ca-bundle.crt',
        '/mingw64/etc/ssl/certs/ca-bundle.crt',
        '/usr/ssl/certs/ca-bundle.crt',
        '/etc/ssl/certs/ca-certificates.crt',
        '/etc/pki/tls/certs/ca-bundle.crt',
        '/usr/local/etc/openssl/cert.pem',
    ]);

    foreach ($candidates as $path) {
        if (is_string($path) && $path !== '' && is_file($path) && filesize($path) > 1000) {
            return $path;
        }
    }

    return null;
}

$CAINFO = findCaBundle();

// Everything this run creates, so it can be listed and removed.
$CREATED = ['users' => [], 'deals' => [], 'trips' => [], 'invoices' => [], 'companies' => [], 'enquiries' => []];

$PASS = 0;
$FAIL = 0;
$WARN = 0;
$NOTES = [];

// ── Output helpers ──────────────────────────────────────────────────────────

function hr(string $title = ''): void
{
    if ($title === '') {
        echo str_repeat('─', 74), "\n";
        return;
    }
    $pad = max(0, 72 - strlen($title));
    echo "\n", str_repeat('═', 3), ' ', $title, ' ', str_repeat('═', $pad), "\n";
}

function pass(string $msg): void
{
    global $PASS;
    $PASS++;
    echo "  [PASS] $msg\n";
}

function fail(string $msg, $detail = null): void
{
    global $FAIL;
    $FAIL++;
    echo "  [FAIL] $msg\n";
    if ($detail !== null) {
        $text = is_string($detail) ? $detail : json_encode($detail, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
        foreach (explode("\n", wordwrap((string) $text, 66, "\n", true)) as $line) {
            echo "         $line\n";
        }
    }
}

function warn(string $msg, $detail = null): void
{
    global $WARN, $NOTES;
    $WARN++;
    $NOTES[] = $msg;
    echo "  [WARN] $msg\n";
    if ($detail !== null) {
        $text = is_string($detail) ? $detail : json_encode($detail, JSON_UNESCAPED_SLASHES);
        foreach (explode("\n", wordwrap((string) $text, 66, "\n", true)) as $line) {
            echo "         $line\n";
        }
    }
}

function info(string $msg): void
{
    echo "         $msg\n";
}

// ── HTTP ────────────────────────────────────────────────────────────────────

/**
 * @return array{code:int, json:?array, raw:string}
 */
function req(string $method, string $path, ?array $body = null, ?string $token = null): array
{
    global $BASE, $CAINFO;

    $url     = $BASE . $path;
    $payload = $body === null ? null : json_encode($body, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
    $headers = ['Accept: application/json'];
    if ($payload !== null) {
        $headers[] = 'Content-Type: application/json';
    }
    if ($token !== null && $token !== '') {
        $headers[] = 'Authorization: Bearer ' . $token;
    }

    if (function_exists('curl_init')) {
        $ch = curl_init($url);
        curl_setopt_array($ch, [
            CURLOPT_RETURNTRANSFER => true,
            CURLOPT_CUSTOMREQUEST  => $method,
            CURLOPT_HTTPHEADER     => $headers,
            CURLOPT_TIMEOUT        => 45,
            CURLOPT_FOLLOWLOCATION => false,
            CURLOPT_SSL_VERIFYPEER => true,
            CURLOPT_SSL_VERIFYHOST => 2,
        ]);
        if ($CAINFO !== null) {
            curl_setopt($ch, CURLOPT_CAINFO, $CAINFO);
        }
        if ($payload !== null) {
            curl_setopt($ch, CURLOPT_POSTFIELDS, $payload);
        }
        $raw  = (string) curl_exec($ch);
        $code = (int) curl_getinfo($ch, CURLINFO_RESPONSE_CODE);
        $err  = curl_error($ch);
        curl_close($ch);
        if ($code === 0) {
            return ['code' => 0, 'json' => null, 'raw' => 'transport error: ' . $err];
        }
    } else {
        $ctx = stream_context_create([
            'http' => [
                'method'        => $method,
                'header'        => implode("\r\n", $headers),
                'content'       => $payload ?? '',
                'timeout'       => 45,
                'ignore_errors' => true,
            ],
            'ssl' => array_filter([
                'verify_peer'      => true,
                'verify_peer_name' => true,
                'cafile'           => $CAINFO,
            ], static fn($v) => $v !== null),
        ]);
        $raw  = (string) @file_get_contents($url, false, $ctx);
        $code = 0;
        foreach ($http_response_header ?? [] as $h) {
            if (preg_match('#^HTTP/\S+\s+(\d{3})#', $h, $m) === 1) {
                $code = (int) $m[1];
            }
        }
    }

    $json = json_decode($raw, true);

    return ['code' => $code, 'json' => is_array($json) ? $json : null, 'raw' => $raw];
}

/** Pull the row list out of a collection response, whatever it is called. */
function rows(array $res): array
{
    $j = $res['json'] ?? [];
    foreach (['data', 'records', 'rows', 'items'] as $key) {
        if (isset($j[$key]) && is_array($j[$key])) {
            return $j[$key];
        }
    }
    return [];
}

function msg(array $res): string
{
    $j = $res['json'] ?? [];
    $m = (string) ($j['message'] ?? '');
    if (isset($j['errors']) && is_array($j['errors'])) {
        $m .= ' ' . json_encode($j['errors'], JSON_UNESCAPED_SLASHES);
    }
    return $m !== '' ? trim($m) : substr($res['raw'], 0, 300);
}

/** Assert a response code, reporting either way. */
function expect(array $res, $want, string $what): bool
{
    $want = (array) $want;
    if (in_array($res['code'], $want, true)) {
        pass("$what  (HTTP {$res['code']})");
        return true;
    }
    fail("$what  — expected " . implode('/', $want) . ", got {$res['code']}", msg($res));
    return false;
}

// ── Sign-in helpers ─────────────────────────────────────────────────────────

function prompt(string $label): string
{
    echo $label;
    $line = fgets(STDIN);
    return trim((string) $line);
}

/** Sign in, returning the bearer token, or null. */
function signIn(string $identifier, string $secret, string $label): ?string
{
    $res = req('POST', '/api/auth.php', [
        'action'     => 'login',
        'identifier' => $identifier,
        'secret'     => $secret,
    ]);

    if ($res['code'] !== 200 || empty($res['json']['token'])) {
        fail("sign in as $label", msg($res));
        return null;
    }

    $caps = count($res['json']['capabilities'] ?? []);
    $role = (string) ($res['json']['user']['role'] ?? '?');
    pass("sign in as $label  (role $role, $caps capabilities)");

    return (string) $res['json']['token'];
}

/** Clear the forced-change flag on a freshly minted account. */
function adoptSecret(string $token, string $current, string $next, string $label): bool
{
    $res = req('POST', '/api/auth.php', [
        'action'        => 'change_password',
        'currentSecret' => $current,
        'newSecret'     => $next,
    ], $token);

    if (in_array($res['code'], [200, 201], true)) {
        pass("$label set their own password on first sign-in");
        return true;
    }
    warn("$label could not set a password", msg($res));
    return false;
}

/**
 * Create a throwaway staff or customer account and sign in as it.
 *
 * @return array{token:?string, id:?string, email:string}
 */
function makeAccount(string $adminToken, string $role, string $name, array $extra = []): array
{
    global $RUN, $CREATED;

    // Two cargo officers are provisioned, one per terminal, so the role alone
    // does not make a unique address — the second one collided with the first
    // and the whole destination half of the walkthrough was skipped.
    $suffix = isset($extra['assignedStation']) ? '.' . strtolower((string) $extra['assignedStation']) : '';
    $email  = 'e2e.' . strtolower($role) . $suffix . '.' . strtolower($RUN) . '@example.com';

    $res = req('POST', '/api/users.php', array_merge([
        'action'   => 'create',
        'fullName' => $name,
        'email'    => $email,
        'phone'    => '08000000000',
        'role'     => $role,
    ], $extra), $adminToken);

    if ($res['code'] !== 201 || empty($res['json']['initialSecret'])) {
        fail("provision a $role account", msg($res));
        return ['token' => null, 'id' => null, 'email' => $email];
    }

    $id     = (string) ($res['json']['user']['id'] ?? '');
    $secret = (string) $res['json']['initialSecret'];
    $CREATED['users'][] = ['id' => $id, 'email' => $email, 'role' => $role];
    pass("provision a $role account  ($email)");

    $token = signIn($email, $secret, $role);
    if ($token === null) {
        return ['token' => null, 'id' => $id, 'email' => $email];
    }

    // Accounts are minted with must_change_credentials, so adopt a password
    // of our own before using the session for real work.
    $adopted = 'E2e-' . bin2hex(random_bytes(6)) . '!';
    adoptSecret($token, $secret, $adopted, $role);

    // Changing the password bumps token_version, which revokes the session
    // that performed the change.
    $token = signIn($email, $adopted, $role . ' (after password change)');

    return ['token' => $token, 'id' => $id, 'email' => $email];
}

// ═══════════════════════════════════════════════════════════════════════════
//  Begin
// ═══════════════════════════════════════════════════════════════════════════

echo "\n";
hr();
echo "  Bueno Freight OS — live end-to-end walkthrough\n";
echo "  target : $BASE\n";
echo "  run id : $RUN\n";
echo "  started: ", gmdate('Y-m-d H:i:s'), " UTC\n";
hr();

if ($CAINFO === null && str_starts_with($BASE, 'https://')) {
    echo "\n  No certificate authority bundle could be found on this machine, so the\n";
    echo "  identity of the server cannot be verified. This script sends an\n";
    echo "  administrator password, so it will not continue over an unverified\n";
    echo "  connection.\n\n";
    echo "  Point it at a bundle and run again, for example:\n\n";
    echo "    BUENO_CAINFO=\"C:/Program Files/Git/mingw64/etc/ssl/certs/ca-bundle.crt\" \\\n";
    echo "      php scripts/tests/e2e-live.php\n\n";
    exit(2);
}
if ($CAINFO !== null) {
    echo "  certificates verified against: $CAINFO\n";
    hr();
}

// ── Stage 0: the installation is healthy ────────────────────────────────────

hr('STAGE 0  Installation health');

$health = req('GET', '/api/health.php');
if ($health['code'] === 200) {
    pass('health check reports ready');
} else {
    $problems = $health['json']['problems'] ?? [];
    warn('health check is not green', $problems === [] ? msg($health) : $problems);
}
/*
 * The database detail is only served to a signed-in caller now — the block it
 * lives in carries the PHP and database build numbers and the git commit, and
 * an anonymous probe has no business with any of it. Stage 0 runs before this
 * script has an account, so it reports what it is given and says why when
 * that is only the verdict.
 */
$db = $health['json']['checks']['database'] ?? [];
if ($db !== []) {
    info(sprintf(
        'database: %s %s · %d migrations applied · %d pending',
        (string) ($db['driver'] ?? '?'),
        (string) ($db['server_version'] ?? '?'),
        (int) ($db['migrations_applied'] ?? 0),
        count($db['migrations_pending'] ?? [])
    ));
} else {
    info('database detail withheld from anonymous callers — this is correct');
}

$setup = req('GET', '/api/setup.php');
if ($setup['code'] === 403) {
    pass('the setup page is disabled');
} else {
    fail('the setup page is still reachable — anyone holding the token can mint accounts', "HTTP {$setup['code']}");
}

// ── Administrator sign-in ───────────────────────────────────────────────────

hr('STAGE 0  Administrator sign-in');

$adminId     = (string) (getenv('BUENO_ID') ?: '');
$adminSecret = (string) (getenv('BUENO_SECRET') ?: '');

if ($adminId === '') {
    $adminId = prompt('  Administrator sign-in (email or staff id): ');
}
if ($adminSecret === '') {
    echo "  Password (typed here, never stored or transmitted anywhere but the site): ";
    $adminSecret = trim((string) fgets(STDIN));
    echo "\n";
}

$admin = signIn($adminId, $adminSecret, 'administrator');
if ($admin === null) {
    echo "\n  Cannot continue without an administrator session.\n\n";
    exit(1);
}
$adminSecret = str_repeat('*', 8); // not needed again

$me = req('GET', '/api/auth.php', null, $admin);
$adminCaps = $me['json']['capabilities'] ?? [];
if (in_array('users.create', $adminCaps, true) && in_array('system.permissions_edit', $adminCaps, true)) {
    pass('the administrator can provision accounts');
} else {
    fail('the administrator is missing users.create or system.permissions_edit — the walkthrough cannot provision test staff');
    exit(1);
}

// ── The live authorization matrix matches the application ───────────────────
//
// Rbac::matrix() prefers any row in bueno_role_permissions to the code
// defaults, so one stale table silently rewrites who may do what — in both
// directions at once, with nothing logged. Check it before anything else,
// because every later stage runs on top of it.

hr('STAGE 0  Authorization matrix');

$perm = req('GET', '/api/permissions.php', null, $admin);
if ($perm['code'] !== 200) {
    warn('could not read the permissions matrix', msg($perm));
} else {
    require_once __DIR__ . '/../../apps/web/public/api/_lib/capabilities.php';

    $live  = $perm['json']['matrix'] ?? [];
    $drift = [];

    foreach (Capabilities::ROLES as $role) {
        $have = $live[$role] ?? [];
        $want = Capabilities::defaultsFor($role);
        $missing = array_values(array_diff($want, $have));
        $extra   = array_values(array_diff($have, $want));
        if ($missing !== [] || $extra !== []) {
            $drift[$role] = ['missing' => $missing, 'extra' => $extra];
        }
    }

    if ($drift === []) {
        pass('the live permission matrix matches the application defaults');
    } else {
        fail(count($drift) . ' role(s) have a permission matrix that differs from the application');
        foreach ($drift as $role => $d) {
            info(sprintf('%-20s %d missing, %d unexpected', $role, count($d['missing']), count($d['extra'])));
            if ($d['extra'] !== []) {
                info('    unexpected: ' . implode(', ', $d['extra']));
            }
        }
        echo "\n";
        info('Repair it in the interface: Admin portal, Permissions, "Reset to Defaults",');
        info('then save. Until then the stages below test the wrong rules, and roles');
        info('will be refused work they should be allowed to do.');
        echo "\n";
    }
}

// ── Sweep: remove everything any earlier run left behind ────────────────────
//
// --cleanup only knows about the run that is happening now. A run that was
// interrupted, or one from before the cleanup covered companies and
// enquiries, leaves records in a live database that nobody will recognise
// months later. This finds them by the conventions this script writes under
// and removes them, then stops.
//
// Every address it writes is at example.com, a reserved domain that cannot
// belong to a real customer, so matching on it cannot catch live business.

if ($SWEEP) {
    hr('SWEEP  Removing test records from earlier runs');

    $removed = 0;
    $failed  = 0;

    $drop = static function (string $endpoint, string $id, string $label) use ($admin, &$removed, &$failed): void {
        $r = req('POST', "/api/$endpoint", ['action' => 'delete', 'id' => $id], $admin);
        if (in_array($r['code'], [200, 201], true)) {
            $removed++;
            echo "  [done] $label\n";
        } else {
            $failed++;
            echo "  [skip] $label — " . msg($r) . "\n";
        }
    };

    // Order matters only for legibility; nothing here is referential.
    $plan = [
        ['invoices.php',        'invoices.php',        'invoiceNumber', 'INV-E2E-',  'invoice'],
        ['trips.php',           'trips.php',           'tripId',        'TRIP-E2E-', 'consignment'],
        ['deals.php',           'deals.php',           'dealNumber',    'BFO-E2E-',  'deal'],
    ];

    foreach ($plan as [$readFrom, $deleteTo, $field, $prefix, $noun]) {
        $list = req('GET', '/api/' . $readFrom, null, $admin);
        if ($list['code'] !== 200) {
            warn("could not read $noun list", msg($list));
            continue;
        }
        foreach (rows($list) as $row) {
            $value = (string) ($row[$field] ?? '');
            if ($value !== '' && str_starts_with($value, $prefix)) {
                $drop($deleteTo, (string) ($row['id'] ?? ''), "$noun $value");
            }
        }
    }

    // Accounts: every one this script mints is e2e.<something>@example.com.
    $users = req('GET', '/api/users.php', null, $admin);
    if ($users['code'] === 200) {
        foreach (rows($users) as $u) {
            $email = strtolower((string) ($u['email'] ?? ''));
            if (str_starts_with($email, 'e2e.') && str_ends_with($email, '@example.com')) {
                $drop('users.php', (string) ($u['id'] ?? ''), "account $email");
            }
        }
    } else {
        warn('could not read the user directory', msg($users));
    }

    // Registry entries and enquiries, matched on the reserved domain so a
    // real organisation can never be caught by this.
    $companies = req('GET', '/api/companies.php', null, $admin);
    if ($companies['code'] === 200) {
        foreach (rows($companies) as $c) {
            $email = strtolower((string) ($c['contactEmail'] ?? ''));
            $name  = (string) ($c['name'] ?? '');
            if (str_ends_with($email, '@example.com') || str_starts_with($name, 'E2E Test Freight ')) {
                $drop('companies.php', (string) ($c['id'] ?? ''), "company $name");
            }
        }
    } else {
        warn('could not read the company registry', msg($companies));
    }

    $enquiries = req('GET', '/api/client_requests.php', null, $admin);
    if ($enquiries['code'] === 200) {
        foreach (rows($enquiries) as $e) {
            $email = strtolower((string) ($e['email'] ?? ''));
            if (str_ends_with($email, '@example.com')) {
                $drop(
                    'client_requests.php',
                    (string) ($e['id'] ?? ''),
                    'enquiry ' . (string) ($e['companyName'] ?? $e['id'] ?? '')
                );
            }
        }
    } else {
        warn('could not read the enquiry queue', msg($enquiries));
    }

    hr();
    printf("  SWEEP: %d record(s) removed, %d could not be removed\n", $removed, $failed);
    echo "  finished: ", gmdate('Y-m-d H:i:s'), " UTC\n";
    hr();
    echo "\n";
    exit($failed === 0 ? 0 : 1);
}

// ── Stage 1: the public enquiry ─────────────────────────────────────────────

hr('STAGE 1  A stranger submits an enquiry');

$company = 'E2E Test Freight ' . $RUN;
$enq = req('POST', '/api/client_requests.php', [
    'action'      => 'submit',
    'companyName' => $company,
    'industry'    => 'CEMENT',
    'contactName' => 'Adaeze Okonkwo',
    'email'       => 'e2e.client.' . strtolower($RUN) . '@example.com',
    'phone'       => '08031234567',
    'volume'      => '500 - 1,000 Metric Tonnes (T)',
    'route'       => 'PAPA -> MNY (Papalanto to Moniya - Standard Gauge)',
]);

$enqId = (string) ($enq['json']['id'] ?? '');
if (expect($enq, 201, 'the public enquiry form accepts a valid enquiry') && $enqId !== '') {
    $CREATED['enquiries'][] = $enqId;
    info("reference: $enqId");
}

// The enquiry must not be able to set its own status, nor be readable
// without a session: it is the one open write on the platform.
$probe = req('GET', '/api/client_requests.php');
expect($probe, 401, 'the enquiry list is closed to anonymous callers');

$probe = req('POST', '/api/client_requests.php', [
    'action' => 'update_status',
    'id'     => $enqId,
    'status' => 'CONVERTED',
]);
expect($probe, 401, 'an anonymous caller cannot triage an enquiry');

$probe = req('POST', '/api/client_requests.php', [
    'action'      => 'submit',
    'companyName' => 'Probe ' . $RUN,
    'contactName' => 'Probe Tester',
    'email'       => 'not-an-email',
]);
expect($probe, 422, 'a malformed email address is rejected');

// ── Stage 2: triage and onboarding ──────────────────────────────────────────

hr('STAGE 2  Operations triages the enquiry and opens an account');

$list = req('GET', '/api/client_requests.php', null, $admin);
if (expect($list, 200, 'staff can read the enquiry queue')) {
    $found = false;
    foreach (rows($list) as $r) {
        if ((string) ($r['id'] ?? '') === $enqId) {
            $found = true;
            $status = (string) ($r['status'] ?? '');
            if ($status === 'PENDING') {
                pass('the new enquiry is queued as PENDING');
            } else {
                fail('the new enquiry should arrive as PENDING', "found: $status");
            }
        }
    }
    $found ? pass('the enquiry just submitted is in the queue') : fail('the enquiry just submitted is missing from the queue');
}

expect(
    req('POST', '/api/client_requests.php', ['action' => 'update_status', 'id' => $enqId, 'status' => 'CONTACTED'], $admin),
    200,
    'the commercial desk marks the enquiry CONTACTED'
);

expect(
    req('POST', '/api/client_requests.php', ['action' => 'update_status', 'id' => $enqId, 'status' => 'NONSENSE'], $admin),
    422,
    'an unknown enquiry status is refused'
);

// Register the organisation.
$co = req('POST', '/api/companies.php', [
    'action' => 'upsert',
    'record' => [
        'name'         => $company,
        'rcNumber'     => 'RC-E2E-' . $RUN,
        'industry'     => 'CEMENT',
        'contactName'  => 'Adaeze Okonkwo',
        'contactEmail' => 'e2e.client.' . strtolower($RUN) . '@example.com',
        'contactPhone' => '08031234567',
        'address'      => 'Papalanto, Ogun State',
        'isExternal'   => true,
        'status'       => 'ACTIVE',
    ],
], $admin);
if (expect($co, [200, 201], 'the customer is registered in the company registry')) {
    $coId = (string) ($co['json']['record']['id'] ?? $co['json']['id'] ?? '');
    if ($coId !== '') {
        $CREATED['companies'][] = $coId;
    }
}

expect(
    req('POST', '/api/client_requests.php', ['action' => 'update_status', 'id' => $enqId, 'status' => 'CONVERTED'], $admin),
    200,
    'the enquiry is closed as CONVERTED'
);

// ── Provision the staff who will run the job ────────────────────────────────

hr('STAGE 2  Provisioning the staff for this consignment');

$ops      = makeAccount($admin, 'HEAD_OF_OPERATIONS', 'E2E Operations Head');
$papa     = makeAccount($admin, 'CARGO_OFFICER', 'E2E Papalanto Officer', ['assignedStation' => 'PAPA']);
$mny      = makeAccount($admin, 'CARGO_OFFICER', 'E2E Moniya Officer', ['assignedStation' => 'MNY']);
$acct     = makeAccount($admin, 'ACCOUNTANT', 'E2E Accountant');
$finance  = makeAccount($admin, 'HEAD_OF_FINANCE', 'E2E Finance Head');
$customer = makeAccount($admin, 'CUSTOMER', 'Adaeze Okonkwo', [
    'userType'    => 'CUSTOMER',
    'companyName' => $company,
]);

// A second station's officer is needed for the scope tests; reuse MNY.
foreach (['ops' => $ops, 'papa' => $papa, 'mny' => $mny, 'acct' => $acct, 'finance' => $finance, 'customer' => $customer] as $k => $a) {
    if ($a['token'] === null) {
        fail("no usable session for $k — later stages depending on it will be skipped");
    }
}

// ── Stage 3: the deal ───────────────────────────────────────────────────────

hr('STAGE 3  Operations registers the deal');

$dealNumber = 'BFO-E2E-' . $RUN;
$deal = null;

/*
 * Registering a contract is a commercial act, not an operational one.
 *
 * deals.create is held by ADMIN, CEO and MD only; Head of Operations holds
 * deals.approve and deals.edit, so operations clears a contract for loading
 * but does not open it. The walkthrough follows that split: the commercial
 * desk registers the deal, operations approves it.
 */
if (true) {
    $deal = req('POST', '/api/deals.php', [
        'action' => 'upsert',
        'record' => [
            'dealNumber'        => $dealNumber,
            'company'           => $company,
            'companyName'       => $company,
            'loadingStation'    => 'PAPA',
            'destination'       => 'MNY',
            'cargoType'         => 'CEMENT',
            'quantity'          => '1000',
            'unitOfMeasure'     => 'TONNES',
            'wagonType'         => 'BOX',
            'gauge'             => 'STANDARD_GAUGE',
            'dealType'          => 'SINGLE',
            'totalPlannedTrips' => 1,
            'trancheTonnage'    => 1000,
            'remainingTonnage'  => 1000,
            'tariffRatePerTon'  => 12500,
            'status'            => 'APPROVED',
        ],
    ], $admin);

    if (expect($deal, [200, 201], 'the commercial desk registers the deal')) {
        $dealId = (string) ($deal['json']['record']['id'] ?? $deal['json']['id'] ?? '');
        if ($dealId !== '') {
            $CREATED['deals'][] = $dealId;
            info("deal: $dealNumber ($dealId)");
        }
    }

    // An impossible commercial state should be refused.
    expect(
        req('POST', '/api/deals.php', [
            'action' => 'upsert',
            'record' => ['dealNumber' => $dealNumber . '-X', 'company' => $company, 'status' => 'TELEPORTED'],
        ], $admin),
        422,
        'an unknown deal status is refused'
    );

    // Operations may clear a contract for loading, but not open one.
    if ($ops['token'] !== null) {
        expect(
            req('POST', '/api/deals.php', [
                'action' => 'upsert',
                'record' => ['dealNumber' => $dealNumber, 'company' => $company, 'cadence' => 'WEEKLY'],
            ], $ops['token']),
            [200, 201],
            'operations can amend the deal it will run'
        );

        expect(
            req('POST', '/api/deals.php', [
                'action' => 'upsert',
                'record' => ['dealNumber' => 'BFO-E2E-OPS-' . $RUN, 'company' => $company, 'status' => 'APPROVED'],
            ], $ops['token']),
            403,
            'operations cannot open a commercial contract of its own'
        );
    }

    /*
     * The same consignment written twice must stay one consignment.
     *
     * A write naming the deal but not its surrogate id used to insert a
     * second contract under the same number.
     */
    $again = req('POST', '/api/deals.php', [
        'action' => 'upsert',
        'record' => ['dealNumber' => $dealNumber, 'company' => $company, 'cargoType' => 'CEMENT (AMENDED)'],
    ], $admin);
    if (in_array($again['code'], [200, 201], true)) {
        $list = req('GET', '/api/deals.php', null, $admin);
        $count = 0;
        foreach (rows($list) as $d) {
            if ((string) ($d['dealNumber'] ?? '') === $dealNumber) {
                $count++;
            }
        }
        $count === 1
            ? pass('amending the deal by its number updated it rather than duplicating it')
            : fail("the deal number $dealNumber now appears on $count rows — the upsert duplicated it");
    }
}

// ── Stage 4: the trip ───────────────────────────────────────────────────────

hr('STAGE 4  Operations creates the consignment and assigns wagons');

$tripId = 'TRIP-E2E-' . $RUN;
$chosen = [];

if ($ops['token'] !== null) {
    $fleet = req('GET', '/api/wagons.php', null, $ops['token']);
    if (expect($fleet, 200, 'the wagon registry is readable')) {
        $all = rows($fleet);
        info(count($all) . ' wagons on the register');
        foreach ($all as $w) {
            if (count($chosen) >= 3) {
                break;
            }
            $status = strtoupper((string) ($w['status'] ?? ''));
            $gauge  = strtoupper((string) ($w['gauge'] ?? 'STANDARD_GAUGE'));
            if (in_array($status, ['AVAILABLE', 'EMPTY'], true) && $gauge === 'STANDARD_GAUGE') {
                $chosen[] = $w;
            }
        }
        count($chosen) >= 3
            ? pass('three standard-gauge wagons are available to allocate')
            : warn('fewer than three wagons were available', count($chosen) . ' found');
    }

    $trip = req('POST', '/api/trips.php', [
        'action' => 'upsert',
        'record' => [
            'tripId'           => $tripId,
            'dealNumber'       => $dealNumber,
            'company'          => $company,
            'clientEmail'      => $customer['email'],
            'cargoType'        => 'CEMENT',
            'unitOfMeasure'    => 'TONNES',
            'wagonType'        => 'BOX',
            'quantity'         => '1000',
            'origin'           => 'PAPA',
            'destination'      => 'MNY',
            'locomotiveId'     => 'L2205',
            'cargoOfficerName' => 'E2E Papalanto Officer',
            'status'           => 'LOADING',
            'tripRevenue'      => 12500000,
        ],
    ], $ops['token']);

    if (expect($trip, [200, 201], 'the consignment is created in LOADING')) {
        $tid = (string) ($trip['json']['record']['id'] ?? $trip['json']['id'] ?? '');
        if ($tid !== '') {
            $CREATED['trips'][] = $tid;
        }
        info("consignment: $tripId");
    }

    // The corridor must refuse a route that cannot be run.
    expect(
        req('POST', '/api/trips.php', [
            'action' => 'upsert',
            'record' => ['tripId' => $tripId . '-X', 'company' => $company, 'origin' => 'PAPA', 'destination' => 'ZZZ'],
        ], $ops['token']),
        [409, 422],
        'an unknown destination is refused'
    );

    /*
     * One tripId must mean one consignment.
     *
     * Writing a consignment by its tripId without the surrogate id used to
     * INSERT rather than update, so the same train existed twice and every
     * lookup elsewhere — which is a LIMIT 1 on tripId — picked whichever row
     * came first. The duplicate carried no origin, so the siding that loaded
     * the train was then refused permission to report its position.
     */
    req('POST', '/api/trips.php', [
        'action' => 'upsert',
        'record' => ['tripId' => $tripId, 'company' => $company, 'escortOfficerName' => 'E2E Escort'],
    ], $ops['token']);

    $list  = req('GET', '/api/trips.php', null, $ops['token']);
    $count = 0;
    $originKept = null;
    foreach (rows($list) as $t) {
        if ((string) ($t['tripId'] ?? '') === $tripId) {
            $count++;
            $originKept = $t['origin'] ?? null;
        }
    }
    $count === 1
        ? pass('writing the consignment by its tripId updated it rather than duplicating it')
        : fail("tripId $tripId now appears on $count rows — the upsert duplicated the consignment");

    (string) $originKept === 'PAPA'
        ? pass('the consignment kept its origin through a partial update')
        : fail('the consignment lost its origin on a partial update', 'origin is now: ' . var_export($originKept, true));

    // The state machine must refuse a jump straight to delivered.
    expect(
        req('POST', '/api/trips.php', [
            'action' => 'upsert',
            'record' => ['tripId' => $tripId, 'company' => $company, 'status' => 'COMPLETED'],
        ], $ops['token']),
        409,
        'a consignment cannot jump from LOADING to COMPLETED'
    );
}

// ── Stage 5: loading at origin ──────────────────────────────────────────────

hr('STAGE 5  Papalanto records the loading tally');

if ($papa['token'] !== null) {
    $loadStart = gmdate('Y-m-d\TH:i:s\Z', time() - 7200);
    $loadEnd   = gmdate('Y-m-d\TH:i:s\Z', time() - 3600);

    $wagonLogs = [];
    foreach (($chosen ?: [['id' => 'W-E2E-1'], ['id' => 'W-E2E-2'], ['id' => 'W-E2E-3']]) as $i => $w) {
        $wagonLogs[] = [
            'wagonId'       => (string) ($w['id'] ?? ('W-E2E-' . ($i + 1))),
            'bagsLoaded'    => 6000,
            'tonnesLoaded'  => 300,
            'sealNumber'    => 'SEAL-' . $RUN . '-' . ($i + 1),
            'loadStartedAt' => $loadStart,
            'loadEndedAt'   => $loadEnd,
            'loadedBy'      => 'E2E Papalanto Officer',
        ];
    }

    $res = req('POST', '/api/trips.php', [
        'action' => 'upsert',
        'record' => [
            'tripId'    => $tripId,
            'company'   => $company,
            'status'    => 'LOADING',
            'wagonLogs' => $wagonLogs,
        ],
    ], $papa['token']);
    expect($res, [200, 201], 'the cargo officer records the per-wagon tally with seals and timings');

    $res = req('POST', '/api/trips.php', [
        'action' => 'upsert',
        'record' => ['tripId' => $tripId, 'company' => $company, 'status' => 'PENDING_DISPATCH'],
    ], $papa['token']);
    expect($res, [200, 201], 'loading closes and the train moves to PENDING_DISPATCH');

    $res = req('POST', '/api/trips.php', [
        'action' => 'upsert',
        'record' => [
            'tripId'       => $tripId,
            'company'      => $company,
            'status'       => 'IN_TRANSIT',
            'departedAt'   => gmdate('Y-m-d\TH:i:s\Z'),
            'dispatchTime' => gmdate('Y-m-d\TH:i:s\Z'),
        ],
    ], $papa['token']);
    expect($res, [200, 201], 'the train is dispatched into IN_TRANSIT');
}

// ── Stage 6: tracking ───────────────────────────────────────────────────────

hr('STAGE 6  The consignment is tracked in transit');

if ($papa['token'] !== null) {
    // Papalanto (10 km north of the origin) through to Moniya.
    $legs = [
        [7.0210, 3.2180, 42],
        [7.1900, 3.4300, 55],
        [7.3800, 3.8900, 48],
    ];
    $okFixes = 0;
    foreach ($legs as $i => [$lat, $lng, $speed]) {
        $res = req('POST', '/api/gps.php', [
            'tripId'        => $tripId,
            'locomotiveId'  => 'L2205',
            'lat'           => $lat,
            'lng'           => $lng,
            'speed'         => $speed,
            'heading'       => 68,
            'accuracy'      => 5,
            'batteryLevel'  => 90 - ($i * 5),
            'signalQuality' => 'MOBILE_PHONE_GPS_LIVE',
        ], $papa['token']);
        if (in_array($res['code'], [200, 201], true)) {
            $okFixes++;
        } elseif ($i === 0) {
            fail('a GPS fix is accepted for this consignment', msg($res));
        }
    }
    if ($okFixes === count($legs)) {
        pass("all $okFixes GPS fixes were accepted and the live position advanced");
    } elseif ($okFixes > 0) {
        warn("only $okFixes of " . count($legs) . ' GPS fixes were accepted');
    }

    // A position for a consignment that does not exist must be refused,
    // rather than silently filling the telemetry table.
    expect(
        req('POST', '/api/gps.php', ['tripId' => 'TRIP-DOES-NOT-EXIST', 'lat' => 7.0, 'lng' => 3.3], $papa['token']),
        404,
        'a GPS fix for an unknown consignment is refused'
    );

    expect(
        req('POST', '/api/gps.php', ['tripId' => $tripId, 'lat' => 999, 'lng' => 3.3], $papa['token']),
        422,
        'an out-of-range coordinate is refused'
    );
}

// What the customer can see of their own consignment.
if ($customer['token'] !== null) {
    $view = req('GET', '/api/trips.php', null, $customer['token']);
    if (expect($view, 200, 'the customer can see their own consignments')) {
        $mine = rows($view);
        $foreign = 0;
        $own = 0;
        foreach ($mine as $t) {
            if (strcasecmp((string) ($t['company'] ?? ''), $company) === 0) {
                $own++;
            } else {
                $foreign++;
            }
        }
        if ($foreign === 0) {
            pass("the customer sees only their own freight ($own consignment(s), 0 belonging to others)");
        } else {
            fail("the customer can see $foreign consignment(s) belonging to other organisations");
        }
    }
}

// ── Stage 7: arrival and discharge ──────────────────────────────────────────

hr('STAGE 7  Moniya receives and discharges the consignment');

if ($mny['token'] !== null) {
    $res = req('POST', '/api/trips.php', [
        'action' => 'upsert',
        'record' => ['tripId' => $tripId, 'company' => $company, 'status' => 'ARRIVED'],
    ], $mny['token']);
    expect($res, [200, 201], 'the destination officer marks the train ARRIVED');

    $res = req('POST', '/api/trips.php', [
        'action' => 'upsert',
        'record' => ['tripId' => $tripId, 'company' => $company, 'status' => 'UNLOADING'],
    ], $mny['token']);
    expect($res, [200, 201], 'discharge begins');

    // One wagon short-delivers, so the discrepancy path is exercised.
    $unloadLogs = [];
    foreach (($chosen ?: [['id' => 'W-E2E-1'], ['id' => 'W-E2E-2'], ['id' => 'W-E2E-3']]) as $i => $w) {
        $bags = $i === 2 ? 5940 : 6000;
        $unloadLogs[] = [
            'wagonId'           => (string) ($w['id'] ?? ('W-E2E-' . ($i + 1))),
            'bagsUnloaded'      => $bags,
            'tonnesUnloaded'    => $bags / 20,
            'sealIntact'        => $i !== 2,
            'unloadStartedAt'   => gmdate('Y-m-d\TH:i:s\Z', time() - 1800),
            'unloadEndedAt'     => gmdate('Y-m-d\TH:i:s\Z'),
            'unloadedBy'        => 'E2E Moniya Officer',
        ];
    }

    $res = req('POST', '/api/trips.php', [
        'action' => 'upsert',
        'record' => [
            'tripId'               => $tripId,
            'company'              => $company,
            'status'               => 'UNLOADING',
            'unloadingOfficerName' => 'E2E Moniya Officer',
            'unloadLogs'           => $unloadLogs,
            'damages'              => [[
                'wagonId'     => (string) (($chosen[2]['id'] ?? 'W-E2E-3')),
                'units'       => 60,
                'description' => 'Torn bags, seal broken in transit',
            ]],
        ],
    ], $mny['token']);
    expect($res, [200, 201], 'the discharge tally is recorded, including a 60-bag shortfall');

    $res = req('POST', '/api/trips.php', [
        'action' => 'upsert',
        'record' => ['tripId' => $tripId, 'company' => $company, 'status' => 'COMPLETED', 'completedAt' => gmdate('Y-m-d\TH:i:s\Z')],
    ], $mny['token']);
    expect($res, [200, 201], 'the consignment is marked COMPLETED');

    // Terminal means terminal.
    expect(
        req('POST', '/api/trips.php', [
            'action' => 'upsert',
            'record' => ['tripId' => $tripId, 'company' => $company, 'status' => 'LOADING'],
        ], $mny['token']),
        409,
        'a completed consignment cannot be reopened into LOADING'
    );
}

// ── Stage 8: billing ────────────────────────────────────────────────────────

hr('STAGE 8  The accountant raises the invoice');

$invoiceNumber = 'INV-E2E-' . $RUN;
$total = 0.0;

if ($acct['token'] !== null) {
    $tonnes          = 897.0;   // 17,940 bags discharged at 20 bags per tonne
    $rate            = 12500.0;
    $subtotal        = $tonnes * $rate;
    $damageDeduction = 60 * (1 / 20) * $rate;   // 60 bags short
    $tax             = ($subtotal - $damageDeduction) * 0.075;
    $total           = round($subtotal - $damageDeduction + $tax, 2);

    $inv = req('POST', '/api/invoices.php', [
        'action' => 'upsert',
        'record' => [
            'invoiceNumber'   => $invoiceNumber,
            'tripId'          => $tripId,
            'companyName'     => $company,
            'clientEmail'     => $customer['email'],
            'cargoType'       => 'CEMENT',
            'route'           => 'PAPA -> MNY',
            'totalBags'       => 17940,
            'totalTonnes'     => $tonnes,
            'ratePerTonne'    => $rate,
            'subtotal'        => $subtotal,
            'damageUnits'     => 60,
            'damageDeduction' => $damageDeduction,
            'tax'             => $tax,
            'totalAmount'     => $total,
            'amountPaid'      => 0,
            'balance'         => $total,
            'status'          => 'ISSUED',
        ],
    ], $acct['token']);

    if (expect($inv, [200, 201], 'the accountant issues the invoice against the completed trip')) {
        $invId = (string) ($inv['json']['record']['id'] ?? $inv['json']['id'] ?? '');
        if ($invId !== '') {
            $CREATED['invoices'][] = $invId;
        }
        info(sprintf('%s — subtotal %s, less %s damage, plus %s VAT = %s',
            $invoiceNumber,
            number_format($subtotal, 2),
            number_format($damageDeduction, 2),
            number_format($tax, 2),
            number_format($total, 2)
        ));
    }
}

// ── Stage 9: settlement ─────────────────────────────────────────────────────

hr('STAGE 9  Finance records payment and closes the deal');

if ($finance['token'] !== null && $total > 0) {
    $part = round($total / 2, 2);

    $res = req('POST', '/api/invoices.php', [
        'action'    => 'record_payment',
        'id'        => $invoiceNumber,
        'amount'    => $part,
        'reference' => 'E2E-PART-' . $RUN,
    ], $finance['token']);

    if (expect($res, 200, 'a part payment is recorded')) {
        $status = (string) ($res['json']['status'] ?? $res['json']['data']['status'] ?? '');
        $status === 'PARTIALLY_PAID'
            ? pass('the invoice moves to PARTIALLY_PAID')
            : fail('the invoice should read PARTIALLY_PAID after a part payment', "found: $status");
    }

    // Overpayment is a keying error and must be refused.
    expect(
        req('POST', '/api/invoices.php', [
            'action' => 'record_payment', 'id' => $invoiceNumber, 'amount' => $total, 'reference' => 'E2E-OVER-' . $RUN,
        ], $finance['token']),
        422,
        'an overpayment is refused rather than producing a negative balance'
    );

    $res = req('POST', '/api/invoices.php', [
        'action'    => 'record_payment',
        'id'        => $invoiceNumber,
        'amount'    => round($total - $part, 2),
        'reference' => 'E2E-FINAL-' . $RUN,
    ], $finance['token']);

    if (expect($res, 200, 'the balancing payment is recorded')) {
        $status  = (string) ($res['json']['status'] ?? $res['json']['data']['status'] ?? '');
        $balance = (float) ($res['json']['balance'] ?? $res['json']['data']['balance'] ?? -1);
        $status === 'SETTLED'
            ? pass('the invoice is SETTLED')
            : fail('the invoice should read SETTLED once the balance clears', "found: $status");
        abs($balance) < 0.011
            ? pass('the outstanding balance is zero')
            : fail('the balance should be zero', (string) $balance);
    }
}

// ── Role separation ─────────────────────────────────────────────────────────

hr('ROLE SEPARATION  What each account must NOT be able to do');

if ($customer['token'] !== null) {
    expect(req('GET', '/api/companies.php', null, $customer['token']), 403,
        'a customer cannot read the client registry');
    expect(req('POST', '/api/invoices.php', [
        'action' => 'upsert',
        'record' => ['invoiceNumber' => 'INV-FAKE-' . $RUN, 'companyName' => $company, 'totalAmount' => 1],
    ], $customer['token']), 403, 'a customer cannot issue an invoice');
    expect(req('POST', '/api/users.php', [
        'action' => 'create', 'fullName' => 'Escalation Probe',
        'email' => 'e2e.escalate.' . strtolower($RUN) . '@example.com', 'role' => 'ADMIN',
    ], $customer['token']), 403, 'a customer cannot mint an administrator');
}

if ($papa['token'] !== null) {
    expect(req('POST', '/api/invoices.php', [
        'action' => 'upsert',
        'record' => ['invoiceNumber' => 'INV-FAKE2-' . $RUN, 'companyName' => $company, 'totalAmount' => 1],
    ], $papa['token']), 403, 'a cargo officer cannot issue an invoice');
}

if ($acct['token'] !== null) {
    expect(req('POST', '/api/users.php', [
        'action' => 'create', 'fullName' => 'Escalation Probe 2',
        'email' => 'e2e.escalate2.' . strtolower($RUN) . '@example.com', 'role' => 'ADMIN',
    ], $acct['token']), 403, 'an accountant cannot mint an administrator');

    // Segregation of duties: the account that raised the bill must not be
    // able to mark it settled, or one person can invent a debt and clear it.
    expect(
        req('POST', '/api/invoices.php', [
            'action' => 'record_payment', 'id' => $invoiceNumber, 'amount' => 0.01,
        ], $acct['token']),
        403,
        'an accountant who raises invoices cannot also bank the money'
    );
}

// And the same separation from the other side.
if ($finance['token'] !== null) {
    expect(
        req('POST', '/api/invoices.php', [
            'action' => 'upsert',
            'record' => ['invoiceNumber' => 'INV-E2E-TREAS-' . $RUN, 'companyName' => $company, 'totalAmount' => 1],
        ], $finance['token']),
        403,
        'the treasurer who banks the money cannot raise the invoice'
    );
}

if ($ops['token'] !== null) {
    expect(req('POST', '/api/invoices.php', [
        'action' => 'record_payment', 'id' => $invoiceNumber, 'amount' => 1,
    ], $ops['token']), 403, 'operations cannot record a payment');
}

// A revoked session must stop working immediately.
if ($customer['token'] !== null) {
    req('POST', '/api/auth.php', ['action' => 'logout'], $customer['token']);
    expect(req('GET', '/api/trips.php', null, $customer['token']), 401,
        'a signed-out session is rejected on the next request');
    $customer['token'] = null;
}

expect(req('GET', '/api/trips.php', null, 'obviously-not-a-real-token'), 401,
    'a forged bearer token is rejected');

// ── Tidy up ─────────────────────────────────────────────────────────────────

hr('CLEANUP  Deactivating the throwaway accounts');

foreach ($CREATED['users'] as $u) {
    if (($u['id'] ?? '') === '') {
        continue;
    }
    $res = req('POST', '/api/users.php', ['action' => 'deactivate', 'id' => $u['id']], $admin);
    in_array($res['code'], [200, 201], true)
        ? pass("deactivated {$u['email']}")
        : warn("could not deactivate {$u['email']}", msg($res));
}

if ($CLEANUP) {
    hr('CLEANUP  Removing the test records');
    foreach ($CREATED['invoices'] as $id) {
        $r = req('POST', '/api/invoices.php', ['action' => 'delete', 'id' => $id], $admin);
        echo '  ', in_array($r['code'], [200, 201], true) ? '[done]' : '[skip]', " invoice $id\n";
    }
    foreach ($CREATED['trips'] as $id) {
        $r = req('POST', '/api/trips.php', ['action' => 'delete', 'id' => $id], $admin);
        echo '  ', in_array($r['code'], [200, 201], true) ? '[done]' : '[skip]', " trip $id\n";
    }
    foreach ($CREATED['deals'] as $id) {
        $r = req('POST', '/api/deals.php', ['action' => 'delete', 'id' => $id], $admin);
        echo '  ', in_array($r['code'], [200, 201], true) ? '[done]' : '[skip]', " deal $id\n";
    }
    foreach ($CREATED['users'] as $u) {
        $r = req('POST', '/api/users.php', ['action' => 'delete', 'id' => $u['id']], $admin);
        echo '  ', in_array($r['code'], [200, 201], true) ? '[done]' : '[skip]', " user {$u['email']}\n";
    }
    // These two were left behind by every earlier run: the registry entry the
    // customer was attached to, and the enquiry that started the whole thing.
    foreach ($CREATED['companies'] as $id) {
        $r = req('POST', '/api/companies.php', ['action' => 'delete', 'id' => $id], $admin);
        echo '  ', in_array($r['code'], [200, 201], true) ? '[done]' : '[skip]', " company $id\n";
    }
    foreach ($CREATED['enquiries'] as $id) {
        $r = req('POST', '/api/client_requests.php', ['action' => 'delete', 'id' => $id], $admin);
        echo '  ', in_array($r['code'], [200, 201], true) ? '[done]' : '[skip]', " enquiry $id\n";
    }
} else {
    echo "\n  The records below were left in place so you can inspect them in the\n";
    echo "  interface. Re-run with --cleanup to remove them.\n";
}

// ── Report ──────────────────────────────────────────────────────────────────

hr('RECORDS CREATED BY THIS RUN');
foreach ($CREATED as $kind => $items) {
    if ($items === []) {
        continue;
    }
    echo "  $kind:\n";
    foreach ($items as $i) {
        echo '    - ', is_array($i) ? ($i['email'] ?? $i['id'] ?? json_encode($i)) : $i, "\n";
    }
}

hr();
printf("  RESULT: %d passed, %d failed, %d warnings\n", $PASS, $FAIL, $WARN);
if ($NOTES !== []) {
    echo "\n  Warnings:\n";
    foreach (array_unique($NOTES) as $n) {
        echo "    · $n\n";
    }
}
echo "  finished: ", gmdate('Y-m-d H:i:s'), " UTC\n";
hr();
echo "\n";

exit($FAIL === 0 ? 0 : 1);
