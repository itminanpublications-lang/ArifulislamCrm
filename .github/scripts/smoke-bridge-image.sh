#!/usr/bin/env bash
# Smoke test for the bridge Docker image. Run by the "Build bridge image"
# workflow BEFORE the image is pushed; nothing here needs a secret.
#
#   usage: smoke-bridge-image.sh <image>
#
# It proves, on a real container, what cannot be checked without Docker:
#   - no secrets, tests or state files are inside the image
#   - the process is not root, and no port is exposed
#   - with NO environment at all the container starts, stays up and logs the
#     problems (it must not crash-loop)
#   - /state is writable on a fresh named volume, as Docker Manager creates it
#   - node:sqlite works in this image (the ledger creates its database)
#   - /healthz and /panel/ answer from inside the container, with the CSP
set -euo pipefail

IMAGE="${1:?usage: $0 <image>}"
NAME="bridge-smoke"
VOLUME="bridge-smoke-state"

cleanup() {
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  docker volume rm "$VOLUME" >/dev/null 2>&1 || true
}
fail() {
  echo "SMOKE TEST FAILED: $*" >&2
  echo "---- container log ----" >&2
  docker logs "$NAME" 2>&1 | tail -80 >&2 || true
  exit 1
}
# has <pattern> <text>: here-string, so no pipe and no SIGPIPE under pipefail.
has() { grep -q -- "$1" <<<"$2"; }
hasi() { grep -qi -- "$1" <<<"$2"; }
hasline() { grep -qx -- "$1" <<<"$2"; }

trap cleanup EXIT
cleanup

echo "== 1. nothing secret or local is inside the image =="
listing="$(docker run --rm --entrypoint sh "$IMAGE" -c 'ls -A /app')"
echo "$listing"
for forbidden in .env .env.example datasets.json datasets.example.json test state sent.json followups.json sales.db node_modules .git README.md Dockerfile; do
  if hasline "$forbidden" "$listing"; then fail "$forbidden is inside the image"; fi
done
for required in server.js startup.js panel.js panel package.json; do
  if ! hasline "$required" "$listing"; then fail "$required is missing from the image"; fi
done
docker run --rm --entrypoint sh "$IMAGE" -c 'ls -A /app/panel'

echo "== 2. runs as a non-root user =="
uid="$(docker run --rm --entrypoint id "$IMAGE" -u)"
echo "uid=$uid"
[ "$uid" != "0" ] || fail "the container runs as root"

echo "== 3. the image exposes no port =="
ports="$(docker image inspect "$IMAGE" --format '{{json .Config.ExposedPorts}}')"
echo "ExposedPorts=$ports"
[ "$ports" = "null" ] || fail "the image declares exposed ports: $ports"

echo "== 4. starts with NO environment, stays up, and says what is missing =="
docker volume create "$VOLUME" >/dev/null
docker run -d --name "$NAME" -v "$VOLUME:/state" "$IMAGE" >/dev/null
sleep 8
running="$(docker inspect -f '{{.State.Running}}' "$NAME")"
[ "$running" = "true" ] || fail "the container is not running (crash on missing environment)"
logs="$(docker logs "$NAME" 2>&1)"
has '"msg":"bridge listening"' "$logs" || fail "no 'bridge listening' line"
has '"msg":"startup config check"' "$logs" || fail "no 'startup config check' line"
has 'CHATWOOT_WEBHOOK_SECRET' "$logs" || fail "the log does not name the missing CHATWOOT_WEBHOOK_SECRET"
has 'CHATWOOT_ADMIN_TOKEN' "$logs" || fail "the log does not name the missing CHATWOOT_ADMIN_TOKEN"
head -n 12 <<<"$logs"

echo "== 5. /healthz answers inside the container (nothing is published) =="
health="$(docker exec "$NAME" wget -q -O - http://127.0.0.1:3000/healthz)"
echo "$health"
has '"ok":true' "$health" || fail "/healthz is not ok"
has '"status":"DEGRADED"' "$health" || fail "/healthz does not report the DEGRADED config state"

echo "== 6. /panel/ serves the page with the CSP =="
headers="$(docker exec "$NAME" wget -S -O /dev/null http://127.0.0.1:3000/panel/ 2>&1 || true)"
echo "$headers"
hasi "content-security-policy: .*default-src 'self'" "$headers" || fail "no CSP default-src 'self' on /panel/"
hasi "content-security-policy: .*frame-ancestors 'self'" "$headers" || fail "no CSP frame-ancestors 'self' on /panel/"
page="$(docker exec "$NAME" wget -q -O - http://127.0.0.1:3000/panel/)"
has 'Lead panel' "$page" || fail "the /panel/ page body is wrong"

echo "== 6b. the WhatsApp call-permission route says 'off' by default (no Meta, no Chatwoot) =="
call_off="$(docker exec "$NAME" wget -q -O - 'http://127.0.0.1:3000/panel/api/whatsapp/call-permission?account_id=1&conversation_id=1')"
echo "$call_off"
has '"enabled":false' "$call_off" || fail "the call-permission route does not answer enabled:false"
has '"whatsapp_calls":{"flag":false,"enabled":false' "$health" || fail "/healthz does not show whatsapp_calls as off"

echo "== 7. /state is writable by the non-root user, on a fresh named volume =="
runtime_uid="$(docker exec "$NAME" id -u)"
echo "runtime uid=$runtime_uid"
[ "$runtime_uid" != "0" ] || fail "the running process is root"
docker exec "$NAME" sh -c 'touch /state/.write-test && rm /state/.write-test' || fail "/state is not writable"
docker exec "$NAME" ls -la /state
docker exec "$NAME" test -f /state/sales.db || fail "the ledger did not create /state/sales.db (node:sqlite problem?)"

echo "== 8. an unsigned webhook is refused (401), not a crash =="
webhook_out="$(docker exec "$NAME" wget -S -O /dev/null --post-data='{}' http://127.0.0.1:3000/webhook 2>&1 || true)"
echo "$webhook_out"
has 'HTTP/1\.[01] 401' "$webhook_out" || fail "an unsigned webhook did not get 401"

echo "== 9. still running =="
running="$(docker inspect -f '{{.State.Running}}' "$NAME")"
[ "$running" = "true" ] || fail "the container stopped during the test"

echo "SMOKE TEST PASSED"
