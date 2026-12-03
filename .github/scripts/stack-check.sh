#!/usr/bin/env bash
# Routing test for docs/bridge-service-snippet.yaml, with the REAL caddy:2 image
# and the REAL bridge image. Run by the "Stack check" workflow; needs no secret.
#
#   usage: stack-check.sh <bridge-image>      (an image already present locally)
#
# The snippet is merged with a tiny override that adds a fake `rails` (a node
# one-liner that answers "RAILS <method> <url>"), so the test can tell which
# upstream answered. Only three things are changed in a COPY of the snippet:
# the domain becomes `localhost` (Caddy cannot get a certificate for the real
# one here) and the three host ports move to high numbers. The caddy `command`
# (the sh -c heredoc) and the whole bridge block run exactly as written.
#
# What it proves:
#   - the snippet is valid Docker Compose
#   - the sh -c / heredoc really produces a Caddyfile that Caddy accepts
#   - / and /api/... and /webhook and /healthz go to rails, never to the bridge
#   - /panel/ goes to the bridge, /panel redirects, path tricks do not leak
#   - /report/ (the sales report, bridge port 3100) asks for a login (401), refuses a
#     wrong password, answers 200 for the right one, and its links keep the prefix
#   - Caddy starts and serves the CRM while the bridge is DOWN (/panel/ = 502)
#   - the bridge container publishes no port
set -euo pipefail

BRIDGE_IMAGE="${1:?usage: $0 <bridge-image>}"
SNIPPET="docs/bridge-service-snippet.yaml"
WORK="$(mktemp -d)"
PROJECT="stackcheck"
HTTPS_PORT=18443
BASE="https://localhost:${HTTPS_PORT}"

compose() {
  docker compose -p "$PROJECT" -f "$WORK/snippet.yaml" -f "$WORK/ci.yaml" "$@"
}
fail() {
  echo "STACK CHECK FAILED: $*" >&2
  echo "---- docker compose ps ----" >&2
  compose ps -a >&2 || true
  echo "---- caddy log ----" >&2
  compose logs --no-color caddy 2>&1 | tail -60 >&2 || true
  echo "---- bridge log ----" >&2
  compose logs --no-color bridge 2>&1 | tail -30 >&2 || true
  exit 1
}
cleanup() { compose down -v --remove-orphans >/dev/null 2>&1 || true; }
trap cleanup EXIT

# Plain helpers. curl talks to 127.0.0.1 but sends the name `localhost`.
curlc() { curl -sk --max-time 10 --resolve "localhost:${HTTPS_PORT}:127.0.0.1" "$@"; }
expect_eq() { # <what> <got> <want>
  [ "$2" = "$3" ] || fail "$1: got '$2', wanted '$3'"
}
has() { grep -q -- "$1" <<<"$2"; }

# --- the WhatsApp webhook tee -------------------------------------------------------------
# A body with CRLF, trailing spaces and non-ASCII text: any re-serialising would change it.
printf '{ "entry" : [ ] ,\r\n "note": "বাংলা ✓" }  \n' > "$WORK/wa-body.json"
WA_SHA="$(sha256sum "$WORK/wa-body.json" | cut -d' ' -f1)"
WA_LEN="$(wc -c < "$WORK/wa-body.json" | tr -d ' ')"
WA_SIG="sha256=$(printf 'any-signature-value' | sha256sum | cut -d' ' -f1)"

# check_wa_tee <label>: POST the body through Caddy and prove the answer is Chatwoot's, with the
# exact bytes and the signature header received by Chatwoot.
check_wa_tee() {
  local label="$1" code headers body
  code="$(curlc -D "$WORK/wa-headers" -o "$WORK/wa-answer" -w '%{http_code}' -X POST \
    -H 'content-type: application/json' -H "x-hub-signature-256: $WA_SIG" \
    --data-binary "@$WORK/wa-body.json" "$BASE/webhooks/whatsapp/8801700000000?x=1")"
  headers="$(tr -d '\r' < "$WORK/wa-headers")"
  body="$(cat "$WORK/wa-answer")"
  expect_eq "$label: status is Chatwoot's (202)" "$code" "202"
  expect_eq "$label: body is Chatwoot's, over the exact bytes" "$body" "RAILS-WA /webhooks/whatsapp/8801700000000?x=1 $WA_SHA"
  grep -qi '^x-upstream: rails' <<<"$headers" || fail "$label: the answer did not come from rails"
  grep -qi "^x-rails-saw-signature: $WA_SIG\$" <<<"$headers" || fail "$label: rails did not see the same X-Hub-Signature-256"
  grep -qi "^x-rails-saw-length: $WA_LEN\$" <<<"$headers" || fail "$label: rails did not see the same number of bytes"
  grep -qi '^x-rails-saw-type: application/json' <<<"$headers" || fail "$label: rails did not see the same content type"
}

echo "== prepare a test copy of the snippet =="
sed -e 's/crm\.itminanpublications\.com/localhost/g' \
    -e 's/"443:443\/udp"/"18443:443\/udp"/' \
    -e 's/"443:443"/"18443:443"/' \
    -e 's/"80:80"/"18080:80"/' \
    "$SNIPPET" > "$WORK/snippet.yaml"
grep -n 'localhost\|18443\|18080' "$WORK/snippet.yaml" | head

cat > "$WORK/ci.yaml" <<EOF
services:
  rails:
    image: node:22-alpine
    restart: "no"
    volumes:
      - ${PWD}/.github/scripts/fake-rails.js:/fake-rails.js:ro
    command:
      - node
      - /fake-rails.js
  bridge:
    image: ${BRIDGE_IMAGE}
    pull_policy: never
    environment:
      - REPORT_USER=ci-report
      - REPORT_PASSWORD=ci-only-report-password-123
      - REPORT_MAX_FAILURES=20
EOF

echo "== 1. the snippet is valid Docker Compose =="
compose config -q || fail "docker compose config rejected the snippet"

echo "== 2. start rails + caddy, with the bridge DOWN =="
compose up -d rails caddy
for i in $(seq 1 40); do
  body="$(curlc "$BASE/" 2>/dev/null || true)"
  [ "$body" = "RAILS GET /" ] && break
  sleep 1
done
expect_eq "GET / while the bridge is down" "$body" "RAILS GET /"

echo "-- the Caddyfile the heredoc wrote:"
compose exec -T caddy cat /tmp/Caddyfile
compose exec -T caddy caddy validate --config /tmp/Caddyfile --adapter caddyfile || fail "caddy validate rejected the Caddyfile"

panel_down="$(curlc -o /dev/null -w '%{http_code}' "$BASE/panel/")"
expect_eq "GET /panel/ while the bridge is down" "$panel_down" "502"
expect_eq "GET /api/v1/profile while the bridge is down" "$(curlc "$BASE/api/v1/profile?x=1")" "RAILS GET /api/v1/profile?x=1"
echo "-- a WhatsApp webhook POST while the bridge is down: Caddy falls back to rails"
check_wa_tee "WhatsApp webhook, bridge down"

echo "== 3. start the bridge =="
compose up -d bridge
for i in $(seq 1 40); do
  code="$(curlc -o /dev/null -w '%{http_code}' "$BASE/panel/" || true)"
  [ "$code" = "200" ] && break
  sleep 1
done
expect_eq "GET /panel/ once the bridge is up" "$code" "200"

echo "== 4. routing =="
expect_eq "GET /" "$(curlc "$BASE/")" "RAILS GET /"
expect_eq "GET /app/accounts/1/dashboard" "$(curlc "$BASE/app/accounts/1/dashboard")" "RAILS GET /app/accounts/1/dashboard"
expect_eq "GET /api/v1/profile" "$(curlc "$BASE/api/v1/profile")" "RAILS GET /api/v1/profile"
expect_eq "POST /webhook goes to rails, not the bridge" "$(curlc -X POST -d '{}' "$BASE/webhook")" "RAILS POST /webhook"
expect_eq "GET /healthz goes to rails, not the bridge" "$(curlc "$BASE/healthz")" "RAILS GET /healthz"
expect_eq "GET /panelx goes to rails" "$(curlc "$BASE/panelx")" "RAILS GET /panelx"

panel_headers="$(curlc -D - -o /dev/null "$BASE/panel/")"
echo "$panel_headers"
has "HTTP/[0-9.]* 200" "$panel_headers" || fail "/panel/ is not 200"
grep -qi "^content-security-policy: .*default-src 'self'" <<<"$panel_headers" || fail "no CSP default-src on /panel/"
grep -qi "^content-security-policy: .*frame-ancestors 'self'" <<<"$panel_headers" || fail "no CSP frame-ancestors on /panel/"
has 'Lead panel' "$(curlc "$BASE/panel/")" || fail "the /panel/ body is not the bridge placeholder"
expect_eq "GET /panel/api/whatsapp/call-permission reaches the bridge (feature off)" \
  "$(curlc "$BASE/panel/api/whatsapp/call-permission?account_id=1&conversation_id=1")" '{"enabled":false}'
panel_css="$(curlc -D - -o /dev/null "$BASE/panel/panel.css")"
grep -qi '^content-type: text/css' <<<"$panel_css" || fail "/panel/panel.css is not text/css"
for asset in call-widget.js softphone.js call-widget.css sidebar.js sidebar.css agents-manager.js agents-manager.css ui-strings.js sla-logic.js sla-ui.js audit-logic.js audit.html audit.js sla.html sla.js settings.html settings.js settings.css staff-ui.js orders.html orders.js performance.html performance.js duplicates.html duplicates.js templates.html templates.js; do
  expect_eq "GET /panel/$asset" "$(curlc -o /dev/null -w '%{http_code}' "$BASE/panel/$asset")" "200"
done

# The Meta settings page is a static file; its API refuses a request without a Chatwoot session.
expect_eq "GET /panel/settings serves the page" "$(curlc -o /dev/null -w '%{http_code}' "$BASE/panel/settings")" "200"
expect_eq "GET /panel/api/settings/me without a session" "$(curlc -o /dev/null -w '%{http_code}' "$BASE/panel/api/settings/me?account_id=1")" "401"

redirect="$(curlc -D - -o /dev/null "$BASE/panel")"
echo "$redirect"
has 'HTTP/[0-9.]* 308' "$redirect" || fail "/panel does not redirect with 308"
grep -qi '^location: /panel/' <<<"$redirect" || fail "/panel does not redirect to /panel/"

echo "== 4a. the WhatsApp webhook tee: through the bridge, identical bytes, rails answers =="
# While the bridge was down, Caddy marked it unhealthy for fail_duration (10 s) and sent webhooks
# straight to rails. Wait that out, so this POST goes through the bridge again.
sleep 12
check_wa_tee "WhatsApp webhook, bridge up"
health="$(compose exec -T bridge wget -q -O - http://127.0.0.1:3000/healthz)"
has '"whatsapp_webhook":{"forwarded":1,' "$health" || fail "the POST did not go through the bridge's tee: $(grep -o '"whatsapp_webhook":{[^}]*}' <<<"$health")"
expect_eq "Meta's GET verification goes straight to rails" \
  "$(curlc "$BASE/webhooks/whatsapp/8801700000000?hub.mode=subscribe&hub.challenge=777")" \
  "RAILS GET /webhooks/whatsapp/8801700000000?hub.mode=subscribe&hub.challenge=777"
health="$(compose exec -T bridge wget -q -O - http://127.0.0.1:3000/healthz)"
has '"whatsapp_webhook":{"forwarded":1,' "$health" || fail "the GET went through the bridge, it must not"
expect_eq "a path outside /webhooks/whatsapp/ is not the tee" "$(curlc -X POST -d '{}' "$BASE/webhooks/telegram/1")" "RAILS POST /webhooks/telegram/1"

echo "== 4b. the sales report at /report/ (login, wrong password, right password) =="
# The bridge must be listening on 3100 first (it starts the report a moment after /panel/).
for i in $(seq 1 30); do
  code="$(curlc -o /dev/null -w '%{http_code}' "$BASE/report/" || true)"
  [ "$code" = "401" ] && break
  sleep 1
done
report_headers="$(curlc -D - -o /dev/null "$BASE/report/")"
echo "$report_headers"
has 'HTTP/[0-9.]* 401' "$report_headers" || fail "/report/ without a login is not 401"
grep -qi '^www-authenticate: Basic' <<<"$report_headers" || fail "/report/ does not ask for a login"
grep -qi "^content-security-policy: .*default-src 'none'" <<<"$report_headers" || fail "no CSP on /report/"
expect_eq "/report/ with a wrong password" "$(curlc -u ci-report:not-the-password-123 -o /dev/null -w '%{http_code}' "$BASE/report/")" "401"
expect_eq "/report/ with a wrong user" "$(curlc -u someone:ci-only-report-password-123 -o /dev/null -w '%{http_code}' "$BASE/report/")" "401"
expect_eq "/report/ with the right login" "$(curlc -u ci-report:ci-only-report-password-123 -o /dev/null -w '%{http_code}' "$BASE/report/")" "200"
report_page="$(curlc -u ci-report:ci-only-report-password-123 "$BASE/report/")"
has 'Sales per agent' "$report_page" || fail "the /report/ page is not the sales report"
if grep -q 'href="/' <<<"$report_page" || grep -q 'action="/' <<<"$report_page"; then fail "the report page has a link that ignores the /report/ prefix"; fi
has 'href="report.csv?' "$report_page" || fail "the report page has no relative CSV link"
report_csv="$(curlc -u ci-report:ci-only-report-password-123 -D - "$BASE/report/report.csv")"
has 'HTTP/[0-9.]* 200' "$report_csv" || fail "/report/report.csv is not 200"
grep -qi '^content-type: text/csv' <<<"$report_csv" || fail "/report/report.csv is not text/csv"
expect_eq "/report/?period=week (a relative link) with the login" "$(curlc -u ci-report:ci-only-report-password-123 -o /dev/null -w '%{http_code}' "$BASE/report/?period=week")" "200"
report_redirect="$(curlc -D - -o /dev/null "$BASE/report")"
has 'HTTP/[0-9.]* 308' "$report_redirect" || fail "/report does not redirect with 308"
grep -qi '^location: /report/' <<<"$report_redirect" || fail "/report does not redirect to /report/"
# Only the /report/ prefix belongs to the report; the rest still goes to rails.
expect_eq "GET /report.csv goes to rails" "$(curlc "$BASE/report.csv")" "RAILS GET /report.csv"
expect_eq "GET /reportx goes to rails" "$(curlc "$BASE/reportx")" "RAILS GET /reportx"
expect_eq "GET / still goes to rails" "$(curlc "$BASE/")" "RAILS GET /"
expect_eq "GET /panel/ still goes to the bridge" "$(curlc -o /dev/null -w '%{http_code}' "$BASE/panel/")" "200"

echo "== 4c. the logo and icons: Caddy rewrites Chatwoot's fixed paths to the bridge =="
# Nothing is uploaded in this stack, so the bridge answers with the default files shipped in its image.
# Each path must be 200 with the right content type, an ETag, and the very bytes of the default file, and
# it must come from the bridge (the fake rails would answer "RAILS GET ...").
check_brand() {
  local urlpath="$1" type="$2" headers etag
  headers="$(curlc -D - -o "$WORK/brand-body" "$BASE$urlpath")"
  has 'HTTP/[0-9.]* 200' "$headers" || fail "$urlpath is not 200: $(head -1 <<<"$headers")"
  grep -qi "^content-type: ${type}" <<<"$headers" || fail "$urlpath has the wrong content type, wanted $type: $(grep -i "^content-type" <<<"$headers")"
  grep -qi '^etag: "' <<<"$headers" || fail "$urlpath has no ETag"
  grep -qi '^x-content-type-options: nosniff' <<<"$headers" || fail "$urlpath has no nosniff"
  [ -s "$WORK/brand-body" ] || fail "$urlpath answered an empty body"
  if head -c 5 "$WORK/brand-body" | grep -q '^RAILS'; then fail "$urlpath came from rails, not the bridge"; fi
  cmp -s "$WORK/brand-body" "bridge/panel/brand-defaults/${urlpath#/}" || fail "$urlpath is not the default file of the image"
  etag="$(grep -i '^etag:' <<<"$headers" | sed 's/^[Ee][Tt][Aa][Gg]: *//' | tr -d '\r')"
  expect_eq "$urlpath with If-None-Match" "$(curlc -o /dev/null -w '%{http_code}' -H "If-None-Match: $etag" "$BASE$urlpath")" "304"
  echo "ok $urlpath ($type)"
}
check_brand /brand-assets/logo.svg 'image/svg+xml'
check_brand /brand-assets/logo_dark.svg 'image/svg+xml'
check_brand /brand-assets/logo_thumbnail.svg 'image/svg+xml'
check_brand /favicon.ico 'image/x-icon'
check_brand /favicon-16x16.png 'image/png'
check_brand /favicon-32x32.png 'image/png'
check_brand /favicon-96x96.png 'image/png'
check_brand /apple-touch-icon.png 'image/png'
check_brand /android-icon-192x192.png 'image/png'
check_brand /favicon-512x512.png 'image/png'
# Only those exact paths are rewritten; the rest of the site is untouched.
expect_eq "another /brand-assets file goes to rails" "$(curlc "$BASE/brand-assets/other.svg")" "RAILS GET /brand-assets/other.svg"
expect_eq "/favicon.png goes to rails" "$(curlc "$BASE/favicon.png")" "RAILS GET /favicon.png"
expect_eq "a query string still reaches the right file" "$(curlc -o /dev/null -w '%{http_code}' "$BASE/favicon.ico?v=1")" "200"
expect_eq "POST to a logo path is refused by the bridge" "$(curlc -X POST -d x -o /dev/null -w '%{http_code}' "$BASE/favicon.ico")" "405"
expect_eq "the upload API refuses a request without a session" "$(curlc -o /dev/null -w '%{http_code}' "$BASE/panel/api/brand?account_id=1")" "401"
expect_eq "the settings page is served" "$(curlc -o /dev/null -w '%{http_code}' "$BASE/panel/brand-ui.js")" "200"

echo "== 5. path tricks do not expose the bridge =="
for trick in '/panel/../healthz' '/panel/%2e%2e/healthz' '/panel/..%2fhealthz' '/panel/../webhook' '/panel/../server.js' '/report/../healthz' '/report/%2e%2e/healthz' '/report/..%2fwebhook'; do
  out="$(curlc --path-as-is "$BASE$trick")"
  if has '"ok":true' "$out" || has 'use strict' "$out"; then fail "$trick reached the bridge: $out"; fi
  echo "$trick -> ${out:0:60}"
done

echo "== 6. the bridge publishes no port =="
bridge_id="$(compose ps -q bridge)"
ports="$(docker inspect -f '{{json .NetworkSettings.Ports}}' "$bridge_id")"
echo "bridge ports: $ports"
has '"HostPort"' "$ports" && fail "the bridge publishes a port: $ports"
if curl -s --max-time 3 -o /dev/null "http://127.0.0.1:3000/healthz"; then fail "the bridge answers on host port 3000"; fi
if curl -s --max-time 3 -o /dev/null "http://127.0.0.1:3100/"; then fail "the report port answers on host port 3100"; fi

echo "== 7. the bridge logs that it started without config, and stays up =="
sleep 3
bridge_log="$(compose logs --no-color bridge 2>&1)"
has 'startup config check' "$bridge_log" || fail "no 'startup config check' in the bridge log"
[ "$(docker inspect -f '{{.State.Running}}' "$bridge_id")" = "true" ] || fail "the bridge is not running"

echo "== 8. the bridge is STOPPED: Caddy still reaches rails for the WhatsApp webhook =="
compose stop bridge
check_wa_tee "WhatsApp webhook, bridge stopped"
expect_eq "GET / with the bridge stopped" "$(curlc "$BASE/")" "RAILS GET /"
expect_eq "GET /panel/ with the bridge stopped" "$(curlc -o /dev/null -w '%{http_code}' "$BASE/panel/")" "502"

echo "STACK CHECK PASSED"
