#!/bin/sh
# Asks BaseHive every minute whether an administrator wants a new version, and installs it.
# Set up by "install.sh --auto-update", removed by "install.sh --no-auto-update".
#
# BaseHive never gets access to Docker, because that is access to the whole machine. All it can do is name a version,
# and anything that is not a version number is ignored here.
set -eu

repo=beydah/basehive

main() {
  cd "$(dirname "$0")"
  # One at a time. A lock older than an hour is left over from a machine that was switched off.
  lock=.update.lock
  if ! mkdir "$lock" 2>/dev/null; then
    [ -n "$(find "$lock" -maxdepth 0 -mmin +60)" ] || exit 0
  fi
  trap 'rmdir "$lock"' EXIT
  version=$(docker compose exec -T basehive basehive update-wanted </dev/null 2>/dev/null) || exit 0
  case $version in
    '' | *[!0-9.]* | .* | *. | *..*) exit 0 ;;
  esac
  if install "$version" >update.log 2>&1; then
    docker compose exec -T basehive basehive update-done </dev/null || true
    return
  fi
  tail -c 400 update.log | docker compose exec -T basehive basehive update-failed || true
}

install() {
  date
  if [ -n "${BASEHIVE_SOURCE_DIR:-}" ]; then # for tests
    sh "$BASEHIVE_SOURCE_DIR/install.sh" --dir "$PWD"
    return
  fi
  curl -fsSL -o .install.sh "https://raw.githubusercontent.com/$repo/v$1/install.sh" && sh .install.sh --dir "$PWD" && rm -f .install.sh
}

# This file is replaced while it runs: the shell must have read all of it before the work begins
main
exit
