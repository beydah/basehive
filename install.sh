#!/bin/sh
# Installs BaseHive with Docker Compose, or upgrades an existing installation.
#
#   curl -fsSL https://raw.githubusercontent.com/beydah/basehive/main/install.sh | sh
#   curl -fsSL https://raw.githubusercontent.com/beydah/basehive/main/install.sh | sh -s -- --domain db.example.com
#
# Everything is a function and the last line starts it: a download that was cut off does nothing.
set -eu

repo=beydah/basehive

usage() {
  cat <<'EOF'
Installs BaseHive with Docker Compose, or upgrades an existing installation.

Usage: install.sh [options]

  --dir DIR          folder of the installation (default: ~/basehive)
  --port PORT        port on this machine, reachable only from this machine (default: 8000)
  --domain DOMAIN    turn on HTTPS for this domain; ports 80 and 443 must be reachable
  --version VERSION  install this version, for example 0.2.0 (default: the latest release)
  --no-start         write the files, but do not start anything
  --auto-update      let BaseHive install new versions when an administrator asks for it in the panel;
                     adds a small job to this machine that looks every minute
  --no-auto-update   remove that job again
  --help             show this text

Run it again to upgrade. Data and .env are kept; --port, --domain and --version only count for a new installation.
EOF
}

say() { printf '%s\n' "$*"; }
die() {
  printf 'Error: %s\n' "$*" >&2
  exit 1
}

# setting NAME: the value of a line in .env, without quotes
setting() { sed -n "s/^$1=//p" .env | tail -n 1 | tr -d "\r\"'"; }

random_hex() {
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -hex "$1"
  else
    od -An -N "$1" -tx1 /dev/urandom | tr -d ' \n'
  fi
}

check_docker() {
  command -v docker >/dev/null 2>&1 ||
    die "Docker is not installed. Install it first: https://docs.docker.com/engine/install/"
  docker compose version >/dev/null 2>&1 ||
    die "Docker Compose v2 is missing (\"docker compose version\" fails). See https://docs.docker.com/compose/install/"
  docker info >/dev/null 2>&1 ||
    die "Docker does not answer. Start it, or run this as a user who may use Docker (root or a member of the docker group)."
}

latest_version() {
  # The address of the latest release redirects to .../releases/tag/v<version>
  url=$(curl -fsSLI -o /dev/null -w '%{url_effective}' "https://github.com/$repo/releases/latest") ||
    die "The latest version could not be looked up. Try again, or name one with --version."
  case $url in
    */tag/v*) say "${url##*/tag/v}" ;;
    *) die "No release was found at https://github.com/$repo/releases" ;;
  esac
}

# get FILE: puts a file of the chosen version next to its final place, as FILE.new
get() {
  if [ -n "$source_dir" ]; then
    cp "$source_dir/$1" "$1.new" || die "$source_dir/$1 could not be copied"
  else
    curl -fsSL -o "$1.new" "https://raw.githubusercontent.com/$repo/v$version/$1" ||
      die "$1 of version $version could not be downloaded. Is the version right?"
  fi
}

# The values are written by the shell itself, so that no other process can see them in the process list.
write_env() (
  umask 077
  secret=$(random_hex 32)
  password=$(random_hex 16)
  [ ${#secret} -eq 64 ] && [ ${#password} -eq 32 ] || die "No random numbers: openssl and /dev/urandom are both missing."
  while IFS= read -r line || [ -n "$line" ]; do
    case $line in
      BASEHIVE_SECRET=*) line="BASEHIVE_SECRET=$secret" ;;
      BASEHIVE_ROOT_PASSWORD=*) line="BASEHIVE_ROOT_PASSWORD=$password" ;;
      BASEHIVE_PORT=*) line="BASEHIVE_PORT=127.0.0.1:$port" ;;
      BASEHIVE_URL=*) if [ -n "$domain" ]; then line="BASEHIVE_URL=https://$domain"; else line="BASEHIVE_URL=http://localhost:$port"; fi ;;
      '#COMPOSE_FILE='*) [ -z "$domain" ] || line="COMPOSE_FILE=docker-compose.yml:compose.https.yml" ;;
      '#COMPOSE_PATH_SEPARATOR='*) [ -z "$domain" ] || line="COMPOSE_PATH_SEPARATOR=:" ;;
      '#BASEHIVE_DOMAIN='*) [ -z "$domain" ] || line="BASEHIVE_DOMAIN=$domain" ;;
      '#BASEHIVE_VERSION='*) [ -z "$pinned" ] || line="BASEHIVE_VERSION=$pinned" ;;
    esac
    printf '%s\n' "$line"
  done <.env.example.new >.env.new
  mv .env.new .env
)

# Version 0.1 left HTTPS to a Caddy container; now BaseHive does it itself. Caddy has to go first: it holds ports 80 and 443.
leave_caddy() {
  [ "$(setting COMPOSE_PROFILES)" = https ] && grep -q '^  caddy:' docker-compose.yml || return 0
  say "HTTPS moves from Caddy into BaseHive. The previous .env is kept as .env.old"
  if [ -n "$start" ]; then docker compose rm -sf caddy >/dev/null 2>&1 || true; fi
  (
    umask 077
    cp .env .env.old
    while IFS= read -r line || [ -n "$line" ]; do
      case $line in
        COMPOSE_PROFILES=https*) printf '%s\n' "COMPOSE_FILE=docker-compose.yml:compose.https.yml" "COMPOSE_PATH_SEPARATOR=:" ;;
        *) printf '%s\n' "$line" ;;
      esac
    done <.env.old >.env.new
    mv .env.new .env
  )
}

# local_address: where this machine reaches BaseHive, from BASEHIVE_PORT ("8000", "127.0.0.1:8000", "0.0.0.0:8000")
local_address() {
  bind=$(setting BASEHIVE_PORT)
  bind=${bind:-127.0.0.1:8000}
  case $bind in
    0.0.0.0:* | '[::]:'* | :*) bind=127.0.0.1:${bind##*:} ;;
    *:*) ;;
    *) bind=127.0.0.1:$bind ;;
  esac
  say "http://$bind"
}

# auto_update on|off: a job that runs update.sh every minute. BaseHive itself never gets access to Docker.
auto_update() {
  name=basehive-update unit=/etc/systemd/system/basehive-update
  if [ "$(id -u)" = 0 ] && [ -d /run/systemd/system ]; then
    if [ "$1" = off ]; then
      systemctl disable --now $name.timer >/dev/null 2>&1 || true
      rm -f $unit.service $unit.timer
    else
      printf '%s\n' '[Unit]' 'Description=Install a new version of BaseHive when its panel asks for it' '[Service]' 'Type=oneshot' "ExecStart=/bin/sh \"$dir/update.sh\"" >$unit.service
      printf '%s\n' '[Unit]' 'Description=Look every minute for the wish to update BaseHive' '[Timer]' 'OnBootSec=2min' 'OnUnitInactiveSec=1min' '[Install]' 'WantedBy=timers.target' >$unit.timer
      systemctl daemon-reload && systemctl enable --now $name.timer >/dev/null 2>&1 || die "The systemd timer could not be started"
    fi
    systemctl daemon-reload
  elif command -v crontab >/dev/null 2>&1; then
    {
      crontab -l 2>/dev/null | grep -vF "$dir/update.sh" || true
      [ "$1" = off ] || printf '%s\n' "* * * * * /bin/sh '$dir/update.sh' >/dev/null 2>&1"
    } | crontab - || die "The crontab could not be changed"
  else
    die "This machine has neither systemd (as root) nor crontab. Run this every minute in another way: sh $dir/update.sh"
  fi
  if [ "$1" = off ]; then say "New versions are no longer installed from the panel"; else say "New versions can now be installed from the panel: Server > Updates"; fi
}

# wait_for ADDRESS SECONDS
wait_for() {
  end=$(($(date +%s) + $2))
  until curl -fsS -m 5 "$1/health" >/dev/null 2>&1; do
    [ "$(date +%s)" -lt "$end" ] || return 1
    sleep 2
  done
}

main() {
  dir=${HOME:-.}/basehive port=8000 domain='' version='' start=1 updates=''
  source_dir=${BASEHIVE_SOURCE_DIR:-} # for tests: copy the files from this folder and use images that are already here
  options=''
  while [ $# -gt 0 ]; do
    case $1 in
      --dir | --port | --domain | --version)
        [ $# -ge 2 ] && [ -n "$2" ] || die "$1 needs a value"
        case $1 in
          --dir) dir=$2 ;;
          --port) port=$2 options="$options $1" ;;
          --domain) domain=$2 options="$options $1" ;;
          --version) version=${2#v} ;;
        esac
        shift 2
        ;;
      --no-start) start='' && shift ;;
      --auto-update) updates=on && shift ;;
      --no-auto-update) updates=off && shift ;;
      -h | --help) usage && exit 0 ;;
      *) die "Unknown option: $1 (see --help)" ;;
    esac
  done
  case $port in
    *[!0-9]* | '' | ??????*) die "--port must be a number between 1 and 65535" ;;
  esac
  [ "$port" -ge 1 ] && [ "$port" -le 65535 ] || die "--port must be a number between 1 and 65535"
  case $domain in
    '') ;;
    *[!A-Za-z0-9.-]* | .* | -* | *. | *..*) die "--domain must be a plain name such as db.example.com" ;;
    *.*) ;;
    *) die "--domain must be a plain name such as db.example.com" ;;
  esac
  case $version in
    latest) version='' ;;
    *[!A-Za-z0-9._-]*) die "--version must look like 0.2.0" ;;
  esac

  command -v curl >/dev/null 2>&1 || die "curl is not installed"
  check_docker
  [ -z "$source_dir" ] || source_dir=$(cd "$source_dir" && pwd) || die "BASEHIVE_SOURCE_DIR is not a folder"
  mkdir -p "$dir" || die "The folder $dir could not be created"
  cd "$dir"
  dir=$(pwd)
  if [ -f docker-compose.yml ] && ! grep -q "ghcr.io/$repo" docker-compose.yml; then
    die "$dir already holds a docker-compose.yml of something else. Pick another folder with --dir."
  fi

  if [ -f .env ]; then
    fresh=''
    pinned=$(setting BASEHIVE_VERSION)
    if [ "$pinned" = latest ]; then pinned=''; fi
    if [ -n "$version" ] && [ "$version" != "$pinned" ]; then
      die "This installation takes its version from $dir/.env. Set BASEHIVE_VERSION=$version there and run this again."
    fi
    [ -z "$options" ] || say "Note: $dir/.env exists and is not changed;$options ignored. Edit the file instead."
    [ -z "$pinned" ] || say "Note: BASEHIVE_VERSION=$pinned is set in $dir/.env. Change or remove it to move to another version."
  else
    fresh=1 pinned=$version
    # A new secret for old data would sign everybody out and lose the stored credentials
    volume=${COMPOSE_PROJECT_NAME:-basehive}_pg
    if docker volume inspect "$volume" >/dev/null 2>&1; then
      die "There is data of an earlier installation (Docker volume $volume), but no .env in $dir.
If it lives in another folder, name it with --dir. If you moved the server, put the old .env into $dir first."
    fi
  fi
  version=$pinned
  [ -n "$version" ] || [ -n "$source_dir" ] || version=$(latest_version)

  if [ -n "$fresh" ]; then say "Installing BaseHive ${version:-from $source_dir} in $dir"; else say "Upgrading BaseHive to ${version:-the files in $source_dir} in $dir"; fi
  get docker-compose.yml
  get compose.https.yml
  get .env.example
  (get update.sh) 2>/dev/null || rm -f update.sh.new # new in 0.3: an installation fixed to an older version has none
  if [ "$updates" = on ] && [ ! -f update.sh.new ]; then die "Version $version cannot be updated from the panel yet"; fi
  if [ -f docker-compose.yml ] && [ "$(cat docker-compose.yml)" != "$(cat docker-compose.yml.new)" ]; then
    cp docker-compose.yml docker-compose.yml.old
    say "The previous docker-compose.yml is kept as docker-compose.yml.old"
  fi
  if [ -n "$fresh" ]; then write_env; else leave_caddy; fi
  mv compose.https.yml.new compose.https.yml
  mv docker-compose.yml.new docker-compose.yml
  mv .env.example.new .env.example
  [ ! -f update.sh.new ] || mv update.sh.new update.sh
  [ -z "$updates" ] || auto_update $updates

  if [ -z "$start" ]; then
    say "The files are ready. Start with: cd $dir && docker compose up -d --remove-orphans"
    exit 0
  fi

  [ -n "$source_dir" ] || docker compose pull --quiet || die "The images could not be downloaded"
  docker compose up -d || die "The containers could not be started. If a port is in use, change BASEHIVE_PORT and BASEHIVE_URL in $dir/.env and run this again."

  here=$(local_address)
  say "Waiting for BaseHive to answer"
  if ! wait_for "$here" 180; then
    docker compose ps
    die "BaseHive did not answer at $here/health within 3 minutes. Look at: cd $dir && docker compose logs"
  fi
  address=$(setting BASEHIVE_URL)
  say ''
  say "BaseHive $(curl -fsS -m 5 "$here/health" | sed -n 's/.*"version":"\([^"]*\)".*/\1/p') is running."
  say ''
  say "  Address    $address"
  say "  User       $(setting BASEHIVE_ROOT_USER)"
  say "  Password   sed -n 's/^BASEHIVE_ROOT_PASSWORD=//p' '$dir/.env'"
  say ''
  if [ -n "$(setting BASEHIVE_DOMAIN)" ] && ! wait_for "$address" 60; then
    say "HTTPS does not answer yet. The domain must point to this server and ports 80 and 443 must be open."
    say "Look at: cd $dir && docker compose logs basehive"
    say ''
  fi
  say "Keep a copy of $dir/.env in a safe place: BASEHIVE_SECRET is needed to open encrypted backups."
}

main "$@"
