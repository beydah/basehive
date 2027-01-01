#!/bin/sh
# Runs the Autobahn test suite against our WebSocket server. Needs only Docker and takes about two minutes.
set -eu
cd "$(dirname "$0")/.."
export MSYS_NO_PATHCONV=1 DOCKER_CLI_HINTS=false
name=basehive-autobahn
clean() {
  docker rm -f $name-server $name >/dev/null 2>&1 || true
  docker network rm $name >/dev/null 2>&1 || true
}
trap clean EXIT
clean
docker network create $name >/dev/null

docker create --name $name-server --network $name -e AUTOBAHN=:9001 -w /srv golang:1.27.5-alpine3.25 \
  go test -run Autobahn -timeout 0 ./internal/ws >/dev/null
tar cf - go.mod go.sum internal/ws | docker cp - $name-server:/srv
docker start $name-server >/dev/null
i=0
until docker exec $name-server nc -z 127.0.0.1 9001; do
  i=$((i + 1))
  [ $i -lt 120 ] || { docker logs $name-server; exit 1; }
  sleep 1
done

docker create --name $name --network $name \
  crossbario/autobahn-testsuite@sha256:519915fb568b04c9383f70a1c405ae3ff44ab9e35835b085239c258b6fac3074 \
  wstest -m fuzzingclient -s /config/basehive.json >/dev/null
# 12 and 13 test compression, which we do not offer
tmp=$(mktemp -d)
echo '{"outdir":"/reports","servers":[{"agent":"basehive","url":"ws://'$name'-server:9001"}],"cases":["*"],"exclude-cases":["12.*","13.*"]}' >"$tmp/basehive.json"
tar cf - -C "$tmp" basehive.json | docker cp - $name:/config
docker start -a $name >"$tmp/log" 2>&1 || { tail -20 "$tmp/log"; exit 1; }
docker cp $name:/reports/index.json - | tar xf - -C "$tmp"
count() { grep -c "\"behavior\": \"$1\"" "$tmp/index.json" || true; }
echo "ok: $(count OK), allowed with a note: $(count NON-STRICT), for information: $(count INFORMATIONAL), failed: $(count FAILED)"
ok=$(count OK) failed=$(count FAILED)
rm -rf "$tmp"
[ "$failed" = 0 ] && [ "$ok" -gt 280 ]
