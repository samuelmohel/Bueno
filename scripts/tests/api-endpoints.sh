#!/usr/bin/env bash
# End-to-end checks of the collection endpoints: capability gating, row-level
# scoping, workflow enforcement, and the writes that used to be open.
#   BASE=http://127.0.0.1:8765 bash scripts/tests/api-endpoints.sh
set -uo pipefail

BASE="${BASE:-http://127.0.0.1:8765}"
PASS=0; FAIL=0

req() { # method path [json] [token]
  local method="$1" path="$2" body="${3:-}" token="${4:-}"
  local args=(-s -w '\n%{http_code}' -X "$method" "$BASE$path" -H 'Content-Type: application/json')
  [ -n "$token" ] && args+=(-H "Authorization: Bearer $token")
  [ -n "$body" ]  && args+=(-d "$body")
  curl "${args[@]}"
}
code_of() { printf '%s' "$1" | tail -n1; }
body_of() { printf '%s' "$1" | sed '$d'; }

check() {
  if [ "$2" = "$3" ]; then printf '  [PASS] %s\n' "$1"; PASS=$((PASS+1))
  else printf '  [FAIL] %s (expected %s, got %s)\n' "$1" "$2" "$3"; FAIL=$((FAIL+1)); fi
}
check_contains() {
  if printf '%s' "$3" | grep -q "$2"; then printf '  [PASS] %s\n' "$1"; PASS=$((PASS+1))
  else printf '  [FAIL] %s (missing "%s" in: %s)\n' "$1" "$2" "$(printf '%s' "$3" | head -c 200)"; FAIL=$((FAIL+1)); fi
}
check_not_contains() {
  if printf '%s' "$3" | grep -q "$2"; then printf '  [FAIL] %s (LEAKED %s)\n' "$1" "$2"; FAIL=$((FAIL+1))
  else printf '  [PASS] %s\n' "$1"; PASS=$((PASS+1)); fi
}

login() { # identifier secret -> token
  local r; r=$(req POST /api/auth.php "{\"action\":\"login\",\"identifier\":\"$1\",\"secret\":\"$2\"}")
  body_of "$r" | sed -n 's/.*"token":"\([^"]*\)".*/\1/p'
}

ADMIN=$(login admin@bueno.ng 'Str0ngAdminPw!')
CUST=$(login logistics@hbm.ng 'Cust0merPw!')
CARGO=$(login ade.bello@bueno.ng 'C4rgoPw!xyz')

if [ -z "$ADMIN" ]; then echo "FATAL: could not obtain an admin token"; exit 1; fi

# The permission matrix is persistent server state, so a prior run that edited
# it would silently change what every later assertion means. Reset to defaults.
req POST /api/permissions.php '{"action":"RESET_DEFAULTS"}' "$ADMIN" >/dev/null
# Re-login so the session picks up the restored capability set.
ADMIN=$(login admin@bueno.ng 'Str0ngAdminPw!')
CUST=$(login logistics@hbm.ng 'Cust0merPw!')
CARGO=$(login ade.bello@bueno.ng 'C4rgoPw!xyz')

# Extract a JSON string field without a JSON parser being available.
json_field() { printf '%s' "$2" | grep -o "\"$1\":\"[^\"]*\"" | head -1 | cut -d'"' -f4; }

echo "=== 1. Unauthenticated writes are refused ==="
for ep in trips deals invoices wagons requests trip_costs negotiations notifications gps send_mail; do
  r=$(req POST "/api/$ep.php" '{"action":"upsert","record":{"company":"X"}}')
  c=$(code_of "$r")
  if [ "$c" = "401" ] || [ "$c" = "403" ]; then
    printf '  [PASS] POST %s.php refused (%s)\n' "$ep" "$c"; PASS=$((PASS+1))
  else
    printf '  [FAIL] POST %s.php returned %s\n' "$ep" "$c"; FAIL=$((FAIL+1))
  fi
done

echo
echo "=== 2. Unauthenticated PURGE_ALL is refused ==="
for ep in trips deals invoices requests; do
  r=$(req POST "/api/$ep.php" '{"action":"PURGE_ALL"}')
  c=$(code_of "$r")
  if [ "$c" = "401" ] || [ "$c" = "403" ]; then
    printf '  [PASS] purge %s.php refused (%s)\n' "$ep" "$c"; PASS=$((PASS+1))
  else
    printf '  [FAIL] purge %s.php returned %s\n' "$ep" "$c"; FAIL=$((FAIL+1))
  fi
done

echo
echo "=== 3. Purge requires explicit confirmation even for an admin ==="
r=$(req POST /api/trips.php '{"action":"PURGE_ALL"}' "$ADMIN")
check "purge without confirm is refused" 422 "$(code_of "$r")"
check_contains "refusal explains how to confirm" "irreversible" "$(body_of "$r")"

echo
echo "=== 4. Creating a trip ==="
r=$(req POST /api/trips.php '{"action":"upsert","record":{"company":"HUAXIN BUILDING MATERIALS NIG PLC (HBM)","cargoType":"Huaxin Portland Cement (50kg bags)","quantity":"1610","origin":"PAPA","destination":"MNY","status":"LOADING","clientEmail":"logistics@hbm.ng"}}' "$CARGO")
check "cargo officer may create a trip" 201 "$(code_of "$r")"
TRIP_ID=$(json_field id "$(body_of "$r")")
printf '         trip id: %s\n' "$TRIP_ID"

r=$(req POST /api/trips.php '{"action":"upsert","record":{"company":"OTHER CORP","origin":"PAPA","destination":"MNY"}}' "$ADMIN")
check "admin may create a trip for another company" 201 "$(code_of "$r")"

echo
echo "=== 5. Row-level scoping: a consignee sees only their own trips ==="
r=$(req GET /api/trips.php '' "$CUST")
check "consignee may list trips" 200 "$(code_of "$r")"
check_contains "sees own company" "HUAXIN" "$(body_of "$r")"
check_not_contains "does NOT see another company's trip" "OTHER CORP" "$(body_of "$r")"

r=$(req GET /api/trips.php '' "$ADMIN")
check_contains "admin sees both companies" "OTHER CORP" "$(body_of "$r")"

echo
echo "=== 6. Field-level authority: pricing is finance-only ==="
r=$(req POST /api/trips.php "{\"action\":\"upsert\",\"record\":{\"id\":\"$TRIP_ID\",\"company\":\"HUAXIN BUILDING MATERIALS NIG PLC (HBM)\",\"tripRevenue\":99999999}}" "$CARGO")
check "cargo officer write accepted" 200 "$(code_of "$r")"
check_not_contains "but tripRevenue was NOT applied" '"tripRevenue":99999999' "$(body_of "$r")"

echo
echo "=== 7. Optimistic concurrency ==="
r=$(req POST /api/trips.php "{\"action\":\"upsert\",\"record\":{\"id\":\"$TRIP_ID\",\"company\":\"HUAXIN BUILDING MATERIALS NIG PLC (HBM)\",\"version\":1}}" "$CARGO")
check "a stale version is rejected" 409 "$(code_of "$r")"
check_contains "conflict explains what to do" "changed since you loaded it" "$(body_of "$r")"

echo
echo "=== 8. Requisition approval chain cannot be skipped ==="
r=$(req POST /api/requests.php '{"action":"upsert","record":{"title":"Tarpaulin covering","amount":350000,"category":"TARPAULIN","stage":"DISBURSED","status":"DISBURSED"}}' "$CARGO")
check "cargo officer may raise a requisition" 201 "$(code_of "$r")"
check_contains "forced back to the first stage despite the payload" '"stage":"Admin"' "$(body_of "$r")"
check_not_contains "did NOT arrive pre-disbursed" '"status":"DISBURSED"' "$(body_of "$r")"
REQ_ID=$(json_field id "$(body_of "$r")")

r=$(req POST /api/requests.php "{\"action\":\"advance\",\"id\":\"$REQ_ID\",\"decision\":\"APPROVE\"}" "$CARGO")
check "cargo officer cannot approve (lacks capability)" 403 "$(code_of "$r")"

r=$(req POST /api/requests.php "{\"action\":\"advance\",\"id\":\"$REQ_ID\",\"decision\":\"APPROVE\"}" "$ADMIN")
check "admin advances it one stage" 200 "$(code_of "$r")"
check_contains "moved to the next stage, not straight to disbursed" 'Head of Operations' "$(body_of "$r")"

r=$(req POST /api/requests.php "{\"action\":\"upsert\",\"record\":{\"id\":\"$REQ_ID\",\"title\":\"Edited after approval\",\"amount\":9999999}}" "$CARGO")
check "an approved requisition can no longer be edited" 409 "$(code_of "$r")"

echo
echo "=== 9. Self-approval is blocked ==="
r=$(req POST /api/requests.php '{"action":"upsert","record":{"title":"Admin raises own request","amount":50000}}' "$ADMIN")
OWN_REQ=$(json_field id "$(body_of "$r")")
r=$(req POST /api/requests.php "{\"action\":\"advance\",\"id\":\"$OWN_REQ\",\"decision\":\"APPROVE\"}" "$ADMIN")
check "cannot approve a requisition you raised" 403 "$(code_of "$r")"
check_contains "refusal says why" "raised yourself" "$(body_of "$r")"

echo
echo "=== 10. Consignees cannot issue invoices ==="
r=$(req POST /api/invoices.php '{"action":"upsert","record":{"companyName":"HUAXIN BUILDING MATERIALS NIG PLC (HBM)","totalAmount":1000000}}' "$CUST")
check "consignee denied invoice creation" 403 "$(code_of "$r")"

echo
echo "=== 11. Mail is no longer an open relay ==="
r=$(req POST /api/send_mail.php '{"to":"attacker@evil.test","type":"TRIP_DISPATCH","tripId":"anything"}')
check "unauthenticated mail refused" 401 "$(code_of "$r")"
r=$(req POST /api/send_mail.php '{"to":"attacker@evil.test","type":"TRIP_DISPATCH","tripId":"does-not-exist"}' "$ADMIN")
check "unknown trip refused (recipient not caller-controlled)" 404 "$(code_of "$r")"

echo
echo "=== 12. Public enquiry form still works, but provisions nothing ==="
r=$(req POST /api/client_requests.php '{"action":"submit","companyName":"Prospect Ltd","contactName":"A Buyer","email":"buyer@prospect.test","volume":"5000 bags","route":"PAPA-MNY"}')
check "public enquiry accepted without auth" 201 "$(code_of "$r")"
check_not_contains "no PIN is issued" '"pin"' "$(body_of "$r")"
check_not_contains "no account is returned" '"staffId"' "$(body_of "$r")"

r=$(req POST /api/auth.php '{"action":"login","identifier":"buyer@prospect.test","secret":"1111"}')
check "the enquirer canNOT log in with the old default PIN" 401 "$(code_of "$r")"

echo
echo "=== 13. Validation rejects nonsense ==="
r=$(req POST /api/gps.php '{"tripId":"t1","lat":999,"lng":0}' "$CARGO")
check "out-of-range latitude rejected" 422 "$(code_of "$r")"
r=$(req POST /api/trip_costs.php '{"action":"upsert","record":{"tripId":"t1","title":"x","amount":"not-a-number"}}' "$ADMIN")
check "non-numeric amount rejected" 422 "$(code_of "$r")"

echo
echo "=== 14. Caching: an unchanged list answers 304 ==="
ETAG=$(curl -s -D - -o /dev/null "$BASE/api/trips.php" -H "Authorization: Bearer $ADMIN" | grep -i '^etag:' | tr -d '\r' | awk '{print $2}')
if [ -n "$ETAG" ]; then
  C=$(curl -s -o /dev/null -w '%{http_code}' "$BASE/api/trips.php" -H "Authorization: Bearer $ADMIN" -H "If-None-Match: $ETAG")
  check "repeat poll with ETag returns 304" 304 "$C"
else
  printf '  [FAIL] no ETag header returned\n'; FAIL=$((FAIL+1))
fi

echo
echo "=== 15. Public tracking is public, but discloses little ==="
r=$(req GET "/api/public_track.php?ref=$TRIP_ID")
check "anonymous lookup of a real reference succeeds" 200 "$(code_of "$r")"
check_contains "shows movement status" "tripStatus" "$(body_of "$r")"
check_not_contains "does NOT expose trip revenue"    "tripRevenue"       "$(body_of "$r")"
check_not_contains "does NOT expose trip cost"       "tripCost"          "$(body_of "$r")"
check_not_contains "does NOT expose consignee email" "clientEmail"       "$(body_of "$r")"
check_not_contains "does NOT expose escort phone"    "escortPhone"       "$(body_of "$r")"
check_not_contains "does NOT expose officer names"   "cargoOfficerName"  "$(body_of "$r")"

r=$(req GET "/api/public_track.php?ref=NOPE-does-not-exist")
check "unknown reference gives a plain 404" 404 "$(code_of "$r")"

r=$(req GET "/api/public_track.php")
check "no reference is rejected (there is no listing mode)" 422 "$(code_of "$r")"


echo
echo "=== 15b. The public activity strip publishes counts and nothing else ==="
#
# This feeds the landing page panel that used to be fabricated: an invented
# consignment, an invented officer "on site", and a speed generated by
# Math.random(). It is real now, which is exactly why what it may carry has
# to be pinned down. The page is public and unauthenticated.
r=$(req GET "/api/public_pulse.php")
check "anonymous callers get the activity counts" 200 "$(code_of "$r")"
check_contains "reports trains moving now"  "movingNow"   "$(body_of "$r")"
check_contains "reports wagons worked today" "wagonsToday" "$(body_of "$r")"

# Nothing identifying. A name here would be a regression even though every
# figure beside it is legitimate.
check_not_contains "does NOT name an officer"       "cargoOfficerName" "$(body_of "$r")"
check_not_contains "does NOT name an escort"        "escortOfficerName" "$(body_of "$r")"
check_not_contains "does NOT name a customer"       "company"          "$(body_of "$r")"
check_not_contains "does NOT expose a reference"    "tripId"           "$(body_of "$r")"
check_not_contains "does NOT expose a deal number"  "dealNumber"       "$(body_of "$r")"
check_not_contains "does NOT expose a position"     "curLat"           "$(body_of "$r")"
check_not_contains "does NOT expose a client email" "clientEmail"      "$(body_of "$r")"

r=$(req POST "/api/public_pulse.php" '{}')
check "it is read-only" 405 "$(code_of "$r")"


echo "=== 16. A deal survives the round trip it is actually sent as ==="
#
# deals.php validated `status` against ACTIVE / PARTIALLY_DISPATCHED /
# COMPLETED / CANCELLED - a vocabulary the application does not use. Creating a
# deal sets APPROVED, so every deal ever created was rejected with 422, and
# nothing surfaced it because a refused collection write was dispatched to an
# event listener that did not exist.
#
# The whitelist also dropped every field it did not name, so a monthly master
# contract came back from the next poll with no idea how many trips it covered
# or how much each tranche carried - which is exactly what the dispatch button
# reads to build the next trip.
#
# This posts the object the admin portal actually builds, then reads it back.

DEALID="DEAL-RT-$$"
r=$(req POST /api/deals.php "{\"action\":\"upsert\",\"record\":{
  \"id\":\"$DEALID\",
  \"dealNumber\":\"$DEALID\",
  \"company\":\"HUAXIN BUILDING MATERIALS NIG PLC (HBM)\",
  \"companyName\":\"HUAXIN BUILDING MATERIALS NIG PLC (HBM)\",
  \"dealType\":\"MONTHLY_CONTRACT\",
  \"loadingStation\":\"PAPA\",
  \"destination\":\"MNY\",
  \"cargoType\":\"Bagged Cement (50kg)\",
  \"quantity\":92000,
  \"totalPlannedTrips\":10,
  \"dispatchedTripsCount\":0,
  \"trancheTonnage\":9200,
  \"remainingTonnage\":92000,
  \"cadence\":\"Weekly\",
  \"contractMonth\":\"2026-09\",
  \"unitOfMeasure\":\"Bags\",
  \"wagonType\":\"Covered Hopper Wagon\",
  \"status\":\"APPROVED\"
}}" "$ADMIN")
check "the admin portal's own deal shape is accepted" 201 "$(code_of "$r")"

r=$(req GET "/api/deals.php?id=$DEALID" '' "$ADMIN")
BODY="$(body_of "$r")"
check "the deal can be read back" 200 "$(code_of "$r")"
check_contains "status APPROVED survived"        '"status":"APPROVED"' "$BODY"
check_contains "the contract knows its trip count" '"totalPlannedTrips":10' "$BODY"
check_contains "and its tranche size"              '9200' "$BODY"
check_contains "and its cadence"                   'Weekly' "$BODY"
check_contains "and its contract month"            '2026-09' "$BODY"
check_contains "and its unit of measure"           'Bags' "$BODY"

# Dispatching the last tranche sets this; it must validate too.
r=$(req POST /api/deals.php "{\"action\":\"upsert\",\"record\":{\"id\":\"$DEALID\",\"company\":\"HUAXIN BUILDING MATERIALS NIG PLC (HBM)\",\"status\":\"ALL_TRANCHES_DISPATCHED\",\"dispatchedTripsCount\":10}}" "$ADMIN")
check "the dispatch-complete status is accepted" 200 "$(code_of "$r")"

# A status outside the lifecycle is still refused.
r=$(req POST /api/deals.php "{\"action\":\"upsert\",\"record\":{\"id\":\"$DEALID\",\"company\":\"HBM\",\"status\":\"NOT_A_REAL_STATUS\"}}" "$ADMIN")
check "an unknown status is still rejected" 422 "$(code_of "$r")"

# Finance costing must persist too - it was being dropped wholesale.
r=$(req POST /api/deals.php "{\"action\":\"upsert\",\"record\":{\"id\":\"$DEALID\",\"company\":\"HBM\",\"tariffRatePerTon\":12500,\"totalContractValue\":115000000,\"paymentTerms\":\"PER_TRIP_DRAWDOWN\",\"financeStatus\":\"FINANCE_APPROVED_COSTED\"}}" "$ADMIN")
check "commercial terms are accepted" 200 "$(code_of "$r")"
r=$(req GET "/api/deals.php?id=$DEALID" '' "$ADMIN")
check_contains "the agreed tariff persisted" '12500' "$(body_of "$r")"
check_contains "and the payment terms"       'PER_TRIP_DRAWDOWN' "$(body_of "$r")"


echo "=== 17. Invoices and negotiations round-trip as the app sends them ==="
#
# Both endpoints validated `status` against a vocabulary with NO overlap at all
# with the application's, so every write was refused with 422:
#
#   invoices      server UNPAID/PART_PAID/PAID/CANCELLED   app ISSUED/PARTIALLY_PAID/SETTLED
#   negotiations  server UNDER_NEGOTIATION/LOCKED/DECLINED app PENDING_REVIEW/UNDER_OPERATIONS_REVIEW/IN_NEGOTIATION
#
# Billing and the client negotiation thread had therefore never persisted a
# single row, and nothing said so.

INVID="INV-RT-$$"
r=$(req POST /api/invoices.php "{\"action\":\"upsert\",\"record\":{\"id\":\"$INVID\",\"invoiceNumber\":\"$INVID\",\"companyName\":\"HUAXIN BUILDING MATERIALS NIG PLC (HBM)\",\"totalAmount\":115000000,\"balance\":115000000,\"status\":\"ISSUED\"}}" "$ADMIN")
check "an issued invoice is accepted" 201 "$(code_of "$r")"
r=$(req GET "/api/invoices.php?id=$INVID" '' "$ADMIN")
check_contains "and reads back as ISSUED" '"status":"ISSUED"' "$(body_of "$r")"

r=$(req POST /api/invoices.php "{\"action\":\"upsert\",\"record\":{\"id\":\"$INVID\",\"companyName\":\"HBM\",\"status\":\"PARTIALLY_PAID\"}}" "$ADMIN")
check "a part-paid invoice is accepted" 200 "$(code_of "$r")"
r=$(req POST /api/invoices.php "{\"action\":\"upsert\",\"record\":{\"id\":\"$INVID\",\"companyName\":\"HBM\",\"status\":\"SETTLED\"}}" "$ADMIN")
check "a settled invoice is accepted" 200 "$(code_of "$r")"
r=$(req POST /api/invoices.php "{\"action\":\"upsert\",\"record\":{\"id\":\"$INVID\",\"companyName\":\"HBM\",\"status\":\"NONSENSE\"}}" "$ADMIN")
check "an unknown invoice status is still rejected" 422 "$(code_of "$r")"

NEGID="NEG-RT-$$"
r=$(req POST /api/negotiations.php "{\"action\":\"upsert\",\"record\":{\"id\":\"$NEGID\",\"companyName\":\"HUAXIN BUILDING MATERIALS NIG PLC (HBM)\",\"cargoType\":\"Bagged Cement (50kg)\",\"status\":\"UNDER_OPERATIONS_REVIEW\"}}" "$ADMIN")
check "a consignment note thread is accepted" 201 "$(code_of "$r")"
r=$(req GET "/api/negotiations.php?id=$NEGID" '' "$ADMIN")
check_contains "its status is not reset to a default" 'UNDER_OPERATIONS_REVIEW' "$(body_of "$r")"

r=$(req POST /api/negotiations.php "{\"action\":\"upsert\",\"record\":{\"id\":\"$NEGID\",\"companyName\":\"HBM\",\"status\":\"IN_NEGOTIATION\"}}" "$ADMIN")
check "moving it to IN_NEGOTIATION is accepted" 200 "$(code_of "$r")"

# Concluding a negotiation stays a privileged, audited action of its own.
r=$(req POST /api/negotiations.php "{\"action\":\"upsert\",\"record\":{\"id\":\"$NEGID\",\"companyName\":\"HBM\",\"status\":\"LOCKED\"}}" "$ADMIN")
check "LOCKED cannot be set through an ordinary save" 422 "$(code_of "$r")"

r=$(req POST /api/negotiations.php "{\"action\":\"lock\",\"id\":\"$NEGID\"}" "$ADMIN")
check "but the lock action concludes it" 200 "$(code_of "$r")"

# And once locked, an ordinary save cannot reopen it.
r=$(req POST /api/negotiations.php "{\"action\":\"upsert\",\"record\":{\"id\":\"$NEGID\",\"companyName\":\"HBM\",\"status\":\"IN_NEGOTIATION\"}}" "$ADMIN")
check "a locked thread cannot be reopened by a save" 409 "$(code_of "$r")"


echo "=== 18. A consignee is joined to their work by company name ==="
#
# There is no identifier holding a consignee account and their records
# together — the join is the company NAME on the account matching the company
# name on each trip, deal and invoice. A strict comparison made
# "HBM Nig Plc " and "HBM Nig Plc" different organisations, and the consignee
# signed in to an empty portal with nothing to say why.

CASEID="TRP-CASE-$$"
# Same company as the consignee account, written differently.
r=$(req POST /api/trips.php "{\"action\":\"upsert\",\"record\":{\"id\":\"$CASEID\",\"tripId\":\"$CASEID\",\"company\":\"  huaxin building materials nig plc (hbm)  \",\"origin\":\"PAPA\",\"destination\":\"MNY\",\"status\":\"IN_TRANSIT\"}}" "$ADMIN")
check "a trip is recorded with the company spelt differently" 201 "$(code_of "$r")"

r=$(req GET /api/trips.php '' "$CUST")
check_contains "the consignee still sees it in their list" "$CASEID" "$(body_of "$r")"

r=$(req GET "/api/trips.php?id=$CASEID" '' "$CUST")
check "and can open it" 200 "$(code_of "$r")"

# The looser match must not hand over another company's work.
OTHERID="TRP-OTHER-$$"
r=$(req POST /api/trips.php "{\"action\":\"upsert\",\"record\":{\"id\":\"$OTHERID\",\"tripId\":\"$OTHERID\",\"company\":\"DASCO Industries Ltd\",\"origin\":\"PAPA\",\"destination\":\"MNY\",\"status\":\"LOADING\"}}" "$ADMIN")
check "another company's trip is recorded" 201 "$(code_of "$r")"
r=$(req GET /api/trips.php '' "$CUST")
check_not_contains "the consignee does NOT see it" "$OTHERID" "$(body_of "$r")"
# Fetching it by id answers 200 with an empty list rather than 403. That is
# deliberate and better: a 403 would confirm the record exists, which is itself
# something another company's consignee should not learn. What matters is that
# no part of the record comes back.
r=$(req GET "/api/trips.php?id=$OTHERID" '' "$CUST")
check "fetching it by id is answered without disclosure" 200 "$(code_of "$r")"
check_not_contains "and returns nothing about it" "$OTHERID" "$(body_of "$r")"
check_not_contains "not even the company name" 'DASCO' "$(body_of "$r")"

# ── The audit record can actually be read ───────────────────────────────────
#
# Every privileged action has been written to bueno_audit_log since migration
# 002, and nothing could read it back. system.audit_view existed in the
# permissions matrix and granted nothing, so the matrix promised an assurance
# the software could not keep — worse than having no log, because a log
# nobody can produce answers no question.
echo
r=$(req GET /api/audit.php '' '')
check "the audit record is not public" 401 "$(code_of "$r")"

r=$(req GET /api/audit.php '' "$CUST")
check "a consignee cannot read it" 403 "$(code_of "$r")"

r=$(req GET /api/audit.php '' "$ADMIN")
check "an administrator can read it" 200 "$(code_of "$r")"
check_contains "and it holds entries" '"entries"' "$(body_of "$r")"

# It is evidence, so nothing may write to it by request.
r=$(req POST /api/audit.php '{"action":"delete","id":"anything"}' "$ADMIN")
check "nothing can be written to it, even by an administrator" 405 "$(code_of "$r")"

# Reading the record that reveals every other action must itself be recorded,
# or it is the one action that leaves no trace.
r=$(req GET "/api/audit.php?action=audit.viewed" '' "$ADMIN")
check_contains "reading the audit log is itself audited" 'audit.viewed' "$(body_of "$r")"

# ── The health endpoint tells a stranger nothing useful ─────────────────────
#
# It has to answer without a session: it is the uptime probe, and it is what
# explains a blank 500 when nobody can sign in. But it was handing anyone who
# asked the exact PHP build, the exact database build, the git branch and the
# commit — which is where somebody looking for a published exploit starts.
echo
r=$(req GET /api/health.php '' '')
HBODY="$(body_of "$r")"
check_not_contains "an anonymous health check hides the PHP version"     '"version"' "$HBODY"
check_not_contains "and the database build"                        '"server_version"' "$HBODY"
check_not_contains "and the git commit"                                   '"commit"' "$HBODY"
check_not_contains "and the branch it was built from"                     '"branch"' "$HBODY"
check_not_contains "and the file protection audit"                   '"protections"' "$HBODY"
check_contains     "but still reports whether the site is up"             '"status"' "$HBODY"

# An administrator is entitled to all of it: by then they can read the same
# facts from the application itself, and this is what they fix a deploy with.
r=$(req GET /api/health.php '' "$ADMIN")
check_contains "an administrator still gets the full report" '"checks"' "$(body_of "$r")"

echo
printf 'passed: %d   failed: %d\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ] || exit 1
