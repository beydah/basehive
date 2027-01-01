#!/bin/sh
# Gets and renews a certificate from Pebble, the test server of Let's Encrypt. Needs only Docker and takes less than a minute.
set -eu
cd "$(dirname "$0")/.."
export MSYS_NO_PATHCONV=1 DOCKER_CLI_HINTS=false
name=basehive-acme domain=db.example.test
clean() {
  docker rm -f $name-pebble $name >/dev/null 2>&1 || true
  docker network rm $name >/dev/null 2>&1 || true
}
trap clean EXIT
clean
docker network create $name >/dev/null
docker run -d --name $name-pebble --network $name -e PEBBLE_VA_NOSLEEP=1 \
  ghcr.io/letsencrypt/pebble@sha256:0c81f05db371f436c97fb894bd6d2ab8fc9c8e2ce40f8bef8a8e15941bcd75ef >/dev/null
docker create --name $name --network $name --network-alias $domain -w /srv -e ACME_TEST_DOMAIN=$domain \
  -e ACME_TEST_URL=https://$name-pebble:14000/dir golang:1.27.5-alpine3.25 go test -run 'Certificate|Port80' -v ./internal/app >/dev/null
tar cf - go.mod go.sum internal | docker cp - $name:/srv
docker start -a $name | tee /dev/stderr | grep -q '^--- PASS: TestCertificate'
