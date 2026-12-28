#!/usr/bin/env bash
# Runs the full API test suite against a disposable database.
#
#   bash scripts/tests/run-all.sh
#
# Starts its own PHP server on a scratch SQLite file, so it never touches a
# development or production database, and tears everything down afterwards.
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"

PHP="${PHP_BIN:-php}"
if ! command -v "$PHP" >/dev/null 2>&1; then
  for candidate in \
    "$LOCALAPPDATA/Microsoft/WinGet/Packages/PHP.PHP.8.3_Microsoft.Winget.Source_8wekyb3d8bbwe/php.exe" \
    "/c/Users/$USER/AppData/Local/Microsoft/WinGet/Packages/PHP.PHP.8.3_Microsoft.Winget.Source_8wekyb3d8bbwe/php.exe"
  do
    [ -x "$candidate" ] && PHP="$candidate" && break
  done
fi
if ! command -v "$PHP" >/dev/null 2>&1 && [ ! -x "$PHP" ]; then
  echo "FATAL: php not found. Set PHP_BIN to the php executable." >&2
  exit 1
fi

PORT="${PORT:-8799}"
BASE="http://127.0.0.1:$PORT"
WORKDIR="$(mktemp -d 2>/dev/null || echo "${TMPDIR:-/tmp}/bueno-tests-$$")"
mkdir -p "$WORKDIR"
DB_PATH="$WORKDIR/test.sqlite"
ENV_FILE="apps/web/public/.env"
ENV_BACKUP="$WORKDIR/env.backup"

cleanup() {
  [ -n "${SERVER_PID:-}" ] && kill "$SERVER_PID" 2>/dev/null
  if [ -f "$ENV_BACKUP" ]; then mv -f "$ENV_BACKUP" "$ENV_FILE"; else rm -f "$ENV_FILE"; fi
  rm -rf "$WORKDIR"
}
trap cleanup EXIT

# Preserve any existing .env rather than clobbering a developer's settings.
[ -f "$ENV_FILE" ] && cp "$ENV_FILE" "$ENV_BACKUP"

# On Windows, PHP needs a native path for the SQLite DSN.
DB_PATH_NATIVE="$DB_PATH"
case "$(uname -s)" in
  MINGW*|MSYS*|CYGWIN*) DB_PATH_NATIVE="$(cygpath -m "$DB_PATH" 2>/dev/null || echo "$DB_PATH")" ;;
esac

cat > "$ENV_FILE" <<EOF
APP_ENV=development
APP_SECRET=$("$PHP" -r "echo bin2hex(random_bytes(32));")
SQLITE_PATH=$DB_PATH_NATIVE
SESSION_TTL_SECONDS=3600
EOF
# Deliberately NOT raising LOGIN_RATE_IP here: one of the assertions is that
# repeated sign-in attempts get throttled, and a raised limit would make that
# test pass vacuously. Suites are decoupled by clearing the counters between
# them (reset-limits.php) rather than by disabling the limiter.

echo "── migrating test database ────────────────────────────────────────────"
"$PHP" apps/web/public/api/_lib/migrate.php up || exit 1

echo "── seeding test accounts ──────────────────────────────────────────────"
"$PHP" -r '
require "apps/web/public/api/_lib/db.php";
$pdo = Db::conn();
$ins = $pdo->prepare("INSERT INTO bueno_users (id,fullName,email,role,userType,companyName,assignedStation,status,password_hash,must_change_credentials,pin) VALUES (?,?,?,?,?,?,?,?,?,0,\"\")");
$ins->execute(["usr_admin","Folake Adeyemi","admin@bueno.ng","ADMIN","STAFF",null,"HQ","ACTIVE",password_hash("Str0ngAdminPw!",PASSWORD_BCRYPT)]);
$ins->execute(["usr_cust","Huaxin Desk","logistics@hbm.ng","CUSTOMER","CUSTOMER","HUAXIN BUILDING MATERIALS NIG PLC (HBM)",null,"ACTIVE",password_hash("Cust0merPw!",PASSWORD_BCRYPT)]);
$ins->execute(["usr_cargo","Ade Bello","ade.bello@bueno.ng","CARGO_OFFICER","STAFF",null,"EWK","ACTIVE",password_hash("C4rgoPw!xyz",PASSWORD_BCRYPT)]);
echo "seeded 3 accounts\n";
' || exit 1

echo "── starting server on $BASE ───────────────────────────────────────────"
"$PHP" -S "127.0.0.1:$PORT" -t apps/web/public > "$WORKDIR/server.log" 2>&1 &
SERVER_PID=$!

for _ in $(seq 1 40); do
  curl -s -o /dev/null "$BASE/api/auth.php" && break
  sleep 0.25
done

TOTAL_FAIL=0

run_suite() {
  local name="$1" script="$2"
  echo
  echo "══ $name ═══════════════════════════════════════════════════════════"
  # Each suite starts from a clean limiter, since the suites exercise it.
  "$PHP" scripts/tests/reset-limits.php >/dev/null 2>&1
  BASE="$BASE" bash "$script" || TOTAL_FAIL=$((TOTAL_FAIL+1))
}

# Run a node:test file and judge it by its EXIT CODE.
#
# These were previously piped into `grep '^# (tests|pass|fail)'` and judged by
# whether that matched — so the suite was reporting on the reporter's wording,
# not on whether anything passed. Node changed its default reporter and both
# unit suites were recorded as failures while every assertion in them passed.
# --test-reporter=tap pins the format; the exit code decides the outcome.
run_unit_test() {
  local name="$1" script="$2"
  echo
  echo "══ $name ═══════════════════════════════════════════════════════════"
  local out
  if out="$(npx tsx --test --test-reporter=tap "$script" 2>&1)"; then
    printf '%s
' "$out" | grep -E '^# (tests|pass|fail)' || printf '%s
' "$out" | tail -5
  else
    printf '%s
' "$out" | tail -30
    TOTAL_FAIL=$((TOTAL_FAIL+1))
  fi
}

native() {
  case "$(uname -s)" in
    MINGW*|MSYS*|CYGWIN*) cygpath -m "$1" 2>/dev/null || echo "$1" ;;
    *) echo "$1" ;;
  esac
}

# A migration test needs a database at a known starting point, so each gets its
# own empty one rather than the shared server database, which is already fully
# migrated and seeded.
run_migration_test() {
  local name="$1" script="$2"
  local slug; slug="$(basename "$script" .php)"
  local mdb="$WORKDIR/mig-$slug.sqlite"
  local menv="$WORKDIR/mig-$slug.env"

  cat > "$menv" <<EOF
APP_ENV=development
APP_SECRET=$("$PHP" -r "echo bin2hex(random_bytes(32));")
SQLITE_PATH=$(native "$mdb")
EOF

  echo
  echo "══ $name ═══════════════════════════════════════════════════════════"
  BUENO_ENV_FILE="$(native "$menv")" "$PHP" "$script" || TOTAL_FAIL=$((TOTAL_FAIL+1))
}

run_unit_test "capability registry (unit)" scripts/tests/rbac.test.ts
run_unit_test "record comparison (unit)"   scripts/tests/datastore.test.ts
run_unit_test "corridor gauge registry"    scripts/tests/corridor-parity.test.ts
run_unit_test "stalled consignments"       scripts/tests/stalled.test.ts
run_unit_test "client auth hygiene"        scripts/tests/client-auth-hygiene.test.ts
run_unit_test "gps offline buffer"         scripts/tests/gps-buffer.test.ts
run_unit_test "panel error boundary"       scripts/tests/panel-boundary.test.ts
run_unit_test "navigation and branding"    scripts/tests/navigation.test.ts

echo
echo "══ generated PHP mirror is in sync ════════════════════════════════════"
npx tsx scripts/generate-rbac.ts check || TOTAL_FAIL=$((TOTAL_FAIL+1))

# Reads the migration SQL rather than running it. Development runs on SQLite,
# which has no collations of this kind, so a schema that is wrong only on
# MySQL cannot be caught by executing anything here.
echo
echo "══ migration SQL hygiene ══════════════════════════════════════════════"
"$PHP" scripts/tests/migration-sql-hygiene.php || TOTAL_FAIL=$((TOTAL_FAIL+1))

# The authorization matrix is the one piece of state where being wrong is
# silent: a missing capability looks like a broken feature and an extra one
# looks like nothing at all. A live installation inherited a half-migrated
# matrix from the legacy importer and nothing anywhere reported it.
echo
echo "══ authorization hygiene ══════════════════════════════════════════════"
"$PHP" scripts/tests/authorization-hygiene.php || TOTAL_FAIL=$((TOTAL_FAIL+1))

run_suite "authentication and RBAC" scripts/tests/api-integration.sh
run_suite "endpoint hardening"      scripts/tests/api-endpoints.sh

# The whole commercial lifecycle, twice, as every role that touches it:
# enquiry -> account -> deal -> dispatch -> loading -> GPS -> unload ->
# completion -> invoice -> settlement. Needs its own administrator, because
# it provisions the accounts it then signs in as.
echo
echo "══ end-to-end process (two consignments) ══════════════════════════════"
"$PHP" scripts/tests/reset-limits.php >/dev/null 2>&1
E2E_ADMIN_PW="$("$PHP" -r "echo bin2hex(random_bytes(12));")"
"$PHP" -r '
require "apps/web/public/api/_lib/db.php";
$pdo = Db::conn();
$pdo->prepare("INSERT INTO bueno_users (id,fullName,email,role,userType,status,password_hash,must_change_credentials,failed_attempts,pin) VALUES (?,?,?,?,?,?,?,0,0,\"\")")
    ->execute(["usr_e2e","E2E Administrator","e2e-admin@bueno.ng","ADMIN","STAFF","ACTIVE",password_hash($argv[1],PASSWORD_BCRYPT)]);
' "$E2E_ADMIN_PW" >/dev/null 2>&1
BUENO_E2E_URL="$BASE" \
BUENO_E2E_ADMIN="e2e-admin@bueno.ng" \
BUENO_E2E_PASS="$E2E_ADMIN_PW" \
  "$PHP" scripts/tests/e2e-full-process.php || TOTAL_FAIL=$((TOTAL_FAIL+1))

# Position reporting is the one part of the system running on somebody else's
# hardware, over a connection that fails, at the far end of a corridor nobody
# is watching. These cover what happens when that goes wrong.
echo
echo "══ corridor telemetry ═════════════════════════════════════════════════"
"$PHP" scripts/tests/reset-limits.php >/dev/null 2>&1
BUENO_E2E_URL="$BASE" \
BUENO_E2E_ADMIN="e2e-admin@bueno.ng" \
BUENO_E2E_PASS="$E2E_ADMIN_PW" \
  "$PHP" scripts/tests/gps-telemetry.php || TOTAL_FAIL=$((TOTAL_FAIL+1))

# A customer is identified by a stable id, not by the spelling of their name:
# a rename must keep their history attached, two spellings must resolve to one
# organisation, and folding must never cross between two.
echo
echo "══ company registry ═══════════════════════════════════════════════════"
"$PHP" scripts/tests/reset-limits.php >/dev/null 2>&1
BUENO_E2E_URL="$BASE" \
BUENO_E2E_ADMIN="e2e-admin@bueno.ng" \
BUENO_E2E_PASS="$E2E_ADMIN_PW" \
  "$PHP" scripts/tests/company-registry.php || TOTAL_FAIL=$((TOTAL_FAIL+1))

# The books have two rules: an entry's debits equal its credits, and a posted
# entry is reversed rather than edited. Everything else in accounting follows.
echo
echo "══ double-entry ledger ════════════════════════════════════════════════"
"$PHP" scripts/tests/reset-limits.php >/dev/null 2>&1
BUENO_E2E_URL="$BASE" \
BUENO_E2E_ADMIN="e2e-admin@bueno.ng" \
BUENO_E2E_PASS="$E2E_ADMIN_PW" \
  "$PHP" scripts/tests/accounting-ledger.php || TOTAL_FAIL=$((TOTAL_FAIL+1))

# Migrations that change how people sign in, or repair damage an earlier
# migration caused, are the ones most likely to cause a production incident.
run_migration_test "migration 003 — credential hashing"  scripts/tests/credential-migration.php
run_migration_test "migration 006 — email uniqueness"    scripts/tests/email-uniqueness-migration.php
run_migration_test "migration 011 — company backfill"    scripts/tests/company-backfill-migration.php

# Issuing and rotating staff credentials. Rotation has to end the sessions the
# old password opened, or it has rotated nothing. Runs against its own
# database because it provisions the whole internal account set.
echo
echo "══ staff credentials ══════════════════════════════════════════════════"
STAFF_DB="$WORKDIR/staff.sqlite"
STAFF_ENV="$WORKDIR/staff.env"
cat > "$STAFF_ENV" <<EOF
APP_ENV=development
APP_SECRET=$("$PHP" -r "echo bin2hex(random_bytes(32));")
SQLITE_PATH=$(native "$STAFF_DB")
LOGIN_RATE_IP=500
LOGIN_RATE_ID=500
EOF
BUENO_ENV_FILE="$(native "$STAFF_ENV")" "$PHP" apps/web/public/api/_lib/migrate.php up >/dev/null 2>&1
BUENO_ENV_FILE="$(native "$STAFF_ENV")" "$PHP" -S "127.0.0.1:$((PORT+1))" -t apps/web/public \
  > "$WORKDIR/staff-server.log" 2>&1 &
STAFF_PID=$!
for _ in $(seq 1 40); do
  curl -s -o /dev/null "http://127.0.0.1:$((PORT+1))/api/auth.php" && break
  sleep 0.25
done
BUENO_ENV_FILE="$(native "$STAFF_ENV")" \
BUENO_E2E_URL="http://127.0.0.1:$((PORT+1))" \
  "$PHP" scripts/tests/staff-credentials.php || TOTAL_FAIL=$((TOTAL_FAIL+1))
kill "$STAFF_PID" 2>/dev/null

echo
if [ "$TOTAL_FAIL" -eq 0 ]; then
  echo "ALL SUITES PASSED"
else
  echo "$TOTAL_FAIL SUITE(S) FAILED"
  echo "server log:"
  tail -30 "$WORKDIR/server.log"
fi
exit "$TOTAL_FAIL"
