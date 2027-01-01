#!/bin/sh
# The installation without any settings: compose.one-click.yml with the images basehive:local and basehive-db:local.
# Needs docker and curl; uses the ports 8098, 8480 and 8443 of this machine and removes everything afterwards.
set -eu
cd "$(dirname "$0")/.."
base=http://localhost:8098
work=$(mktemp -d)
export COMPOSE_PROJECT_NAME=basehive-one-click COMPOSE_FILE="$work/compose.yml"
# Nobody answers at this address: a test must not ask Let's Encrypt for a name that is not ours
sed -e 's#ghcr.io/beydah/\(basehive[-db]*\):latest#\1:local#' -e 's#"8000:8000"#"127.0.0.1:8098:8000"#' \
  -e 's#"80:8080"#"127.0.0.1:8480:8080"#' -e 's#"443:8443"#"127.0.0.1:8443:8443"#' \
  -e 's#^      BASEHIVE_DB_HOST: .*#&\n      BASEHIVE_ACME_URL: https://127.0.0.1:1/directory\n      BASEHIVE_UPDATE_CHECK: "off"#' compose.one-click.yml >"$work/compose.yml"
# On Windows the folder must be one that Docker for Windows understands
if command -v cygpath >/dev/null 2>&1; then COMPOSE_FILE=$(cygpath -m "$work/compose.yml"); fi
trap 'docker compose down -v -t 5 >/dev/null 2>&1; rm -rf "$work"' EXIT
fail() {
  echo "FAILED: $*" >&2
  docker compose logs --tail 30 >&2
  exit 1
}
# call METHOD PATH BODY EXPECTED: prints the answer
call() {
  status=$(curl -sS -m 10 -o "$work/answer" -w '%{http_code}' -b "$work/cookies" -c "$work/cookies" -H 'X-Basehive: 1' -X "$1" ${3:+--data "$3"} "$base/admin/v1$2")
  [ "$status" = "$4" ] || fail "$1 $2: $status instead of $4: $(cat "$work/answer")"
  cat "$work/answer"
}
ready() {
  i=0
  until curl -fsS -m 2 "$base/health" >/dev/null 2>&1; do
    i=$((i + 1))
    [ $i -lt 60 ] || fail "no answer"
    sleep 1
  done
}
up() { docker compose up -d --wait --wait-timeout 180 >/dev/null 2>&1 || fail "did not start"; }

up
code=$(docker compose logs --no-log-prefix basehive | sed -n 's/^ *Code  *//p' | tr -d '\r' | tail -n 1)
[ ${#code} -eq 14 ] || fail "no code in the log"
case $(call GET /setup '' 200) in *'"address":true'*'"needed":true'*) ;; *) fail "the set-up is not offered" ;; esac
call POST /login '{"user":"","password":""}' 401 >/dev/null
call POST /setup/address '{"code":"AAAA-AAAA-AAAA","domain":"example.com"}' 403 >/dev/null
call POST /setup/address "{\"code\":\"$code\",\"domain\":\"no-such-name.invalid-tld\"}" 400 | grep -q no_dns || fail "a domain without DNS was accepted"

# a domain: the process starts again and listens for HTTPS
call POST /setup/address "{\"code\":\"$code\",\"domain\":\"example.com\"}" 200 | grep -q '"url":"https://example.com"' || fail "the domain was not saved"
sleep 2
ready
[ "$(curl -s -o /dev/null -w '%{http_code}' -H 'Host: example.com' http://localhost:8480/)" = 503 ] || fail "port 80 does not wait for a certificate"
[ "$(docker inspect -f '{{.RestartCount}}' "$(docker compose ps -q basehive)")" = 0 ] || fail "the container crashed"

# the first administrator, reached without the domain
lower=$(echo "$code" | tr 'A-Z-' 'a-z ')
call POST /setup "{\"code\":\"$code\",\"name\":\"Ada\",\"email\":\"ada@example.com\",\"password\":\"short\"}" 400 | grep -q weak_password || fail "a short password was accepted"
call POST /setup "{\"code\":\"$lower\",\"name\":\"Ada\",\"email\":\"Ada@Example.com\",\"password\":\"correct horse battery\",\"zone\":\"Asia/Tokyo\"}" 200 >/dev/null
call GET /me '' 200 | grep -q '"admin":true' || fail "the first account is no administrator"
call GET /settings '' 200 | grep -q '"timezone":"Asia/Tokyo"' || fail "the time zone was not saved"
call GET /setup '' 200 | grep -q '"needed":false' || fail "the set-up is still open"
call POST /setup "{\"code\":\"$code\",\"name\":\"Eve\",\"email\":\"eve@example.com\",\"password\":\"correct horse battery\"}" 409 >/dev/null

# back to plain HTTP from the panel, and a second start with the same data
call PUT /settings/address "{\"url\":\"$base\"}" 200 >/dev/null
sleep 2
ready
call GET /me '' 200 | grep -q "\"url\":\"$base\"" || fail "the address was not changed"
docker compose down -t 5 >/dev/null 2>&1
up
call GET /me '' 200 | grep -q '"admin":true' || fail "the session did not survive"
call POST /projects '{"name":"First","ref":"first"}' 200 >/dev/null

# data without its secret: a new secret would make things worse
docker compose down -t 5 >/dev/null 2>&1
docker volume rm basehive-one-click_secret >/dev/null
docker compose up -d basehive-db >/dev/null 2>&1
sleep 3
docker compose logs basehive-db | grep -q 'There is data, but' || fail "a new secret was made for old data"
echo "one-click installation: ok"
