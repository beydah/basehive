# Installation

BaseHive runs as two containers: the app (`basehive`) and its database (`basehive-db`). HTTPS with automatic certificates is built in and optional.

## What you need

- A server with a 64-bit x86 or ARM processor. 1 GB of memory is enough to start; by default the two containers may use up to 640 MB and 1920 MB.
- [Docker](https://docs.docker.com/engine/install/) with Compose v2 (`docker compose version` must work) and `curl`.
- For access from outside: a domain that points to the server, with ports 80 and 443 open. Passwords and keys must not travel over plain HTTP.

BaseHive also runs on macOS and Windows with Docker Desktop, for trying it out.

## With the script

On your own computer, or on a server that already has a reverse proxy:

```sh
curl -fsSL https://raw.githubusercontent.com/beydah/basehive/main/install.sh | sh
```

On a server, with a domain and automatic HTTPS certificates:

```sh
curl -fsSL https://raw.githubusercontent.com/beydah/basehive/main/install.sh | sh -s -- --domain db.example.com
```

The script checks Docker, downloads `docker-compose.yml` of the latest release into `~/basehive`, writes `.env` with new random secrets, starts the containers and waits until they answer. At the end it prints the address, the user name and the command that shows the password.

| Option | Meaning |
| --- | --- |
| `--dir DIR` | folder of the installation (default `~/basehive`) |
| `--port PORT` | port on this machine, reachable only from this machine (default `8000`) |
| `--domain DOMAIN` | turn on HTTPS for this domain |
| `--version VERSION` | install this version instead of the latest release |
| `--no-start` | write the files, but do not start anything |
| `--auto-update` | upgrade now, and let the panel install new versions from then on; see [updates.md](updates.md#on-your-own-machine) |
| `--no-auto-update` | turn that off again |

The script never installs Docker. It leaves an existing `.env` as it is, so `--domain` and `--port` only count for a new installation; the one exception is the [upgrade from 0.1](#upgrading). To turn on HTTPS later, set `BASEHIVE_URL` and the three lines under "Built-in HTTPS" in `.env` and run `docker compose up -d`.

**Keep a copy of `.env` in a safe place outside the server.** You need `BASEHIVE_SECRET` to open encrypted backups; see [backups.md](backups.md#what-basehive_secret-protects).

## One click

[`compose.one-click.yml`](../compose.one-click.yml) needs no settings. It is made for installers that start a compose file from an address, such as the [Docker manager of Hostinger](https://www.hostinger.com/docker-hosting?compose_url=https://raw.githubusercontent.com/beydah/basehive/main/compose.one-click.yml), and works anywhere else too:

```sh
mkdir basehive && cd basehive
curl -fsSL https://raw.githubusercontent.com/beydah/basehive/main/compose.one-click.yml -o docker-compose.yml
docker compose up -d
```

Then open `http://<address of the server>:8000`:

1. **Code and domain.** The code is in the log of the container `basehive` (`docker compose logs basehive`; in Coolify, Dokploy or hPanel open the service, then **Logs**). Only somebody who can read that log can set up the server. Enter a domain that already points to the server, and BaseHive fetches a certificate and moves you to HTTPS.
2. **Your account.** You become the administrator, with your email address and a password of your own.

You can go on without a domain and add one later under **Server > Address and access**. Until then passwords travel unencrypted, so use that only for a first look.

- The secret of this server is made on the first start and kept in the volume `secret`. Copy it to a safe place: [how](backups.md#what-basehive_secret-protects).
- Port 8000 stays open as a way in if the domain does not work. Close it in the firewall of your provider when everything runs.

## Coolify

1. **New resource > Docker Compose Empty**, paste [`deploy/coolify.yml`](../deploy/coolify.yml) and save.
2. Set the domain of the service `basehive`, for example `https://db.example.com:8000`. The port tells Coolify where BaseHive listens; visitors use the normal HTTPS port.
3. To let only certain addresses in from the first second, enter them under **Environment Variables** as `BASEHIVE_ACCESS_DEFAULT`, separated by commas. If your own address changes later, see [Locked out](configuration.md#locked-out).
4. Deploy. User name and password are under **Environment Variables** (`BASEHIVE_ROOT_USER`, `SERVICE_PASSWORD_BASEHIVE`).

Coolify makes the secret and takes care of HTTPS. Keep a copy of `SERVICE_HEX_64_BASEHIVE` outside the server. For updates from the panel, see [updates.md](updates.md#who-installs-it).

## Dokploy

1. **Create service > Compose**, then **Advanced > Import**, and paste the content of [`deploy/dokploy/import.txt`](../deploy/dokploy/import.txt).
2. Under **Domains**, enter your domain with HTTPS.
3. Under **Environment**, set `BASEHIVE_URL` to `https://` plus that domain, and deploy. User name (`admin`) and password are there as well.

Keep a copy of `BASEHIVE_SECRET` from the same page outside the server.

## By hand

```sh
mkdir basehive && cd basehive
curl -fsSLO https://raw.githubusercontent.com/beydah/basehive/main/docker-compose.yml
curl -fsSLO https://raw.githubusercontent.com/beydah/basehive/main/compose.https.yml
curl -fsSL https://raw.githubusercontent.com/beydah/basehive/main/.env.example -o .env
chmod 600 .env
```

Fill in `.env`:

- `BASEHIVE_SECRET`: the output of `openssl rand -hex 32`
- `BASEHIVE_ROOT_PASSWORD`: at least 12 characters
- `BASEHIVE_URL`: the address people will use, for example `https://db.example.com`
- for built-in HTTPS also the three lines under "Built-in HTTPS", with your domain

Then start it:

```sh
docker compose up -d
```

All settings are described in [configuration.md](configuration.md).

## Built-in HTTPS

With a domain BaseHive gets a certificate from [Let's Encrypt](https://letsencrypt.org) at the first start and renews it by itself. The domain must already point to the server, and ports 80 and 443 must reach it from the internet: port 80 is how Let's Encrypt checks that the domain is yours. Turning this on accepts its [terms of service](https://letsencrypt.org/repository/).

Requests to port 80 are sent on to HTTPS. Certificates are kept in the volume `data`. If one cannot be fetched, `docker compose logs basehive` says why, and the next try comes after a growing pause.

Only one name is served. For several domains or wildcard certificates use your own reverse proxy.

## First steps

1. Open the address and sign in with `BASEHIVE_ROOT_USER` and `BASEHIVE_ROOT_PASSWORD`, or with the account from the set-up page.
2. Turn on two-step sign-in in the account menu.
3. **Server > Status** lists what is left to do, such as who [installs updates](updates.md#who-installs-it), and [off-site backups](backups.md#copies-outside-the-server).
4. Create a project. Its address is `https://<your domain>/p/<project>`.
5. Create a key on the page **API & connect** of the project, and use both with `@supabase/supabase-js`.

Without a domain the panel only listens on the server itself. Open an SSH tunnel to reach it from your computer, then go to http://localhost:8000:

```sh
ssh -L 8000:localhost:8000 user@server
```

## Behind your own reverse proxy

Leave out `COMPOSE_FILE` and `BASEHIVE_DOMAIN`, keep `BASEHIVE_PORT=127.0.0.1:8000` and set `BASEHIVE_URL` to the outside address. The proxy must

- keep the `Host` header,
- set `X-Forwarded-Proto: https`,
- write the address of the visitor to `X-Forwarded-For` (the last value counts),
- pass on WebSocket connections (realtime),
- allow request bodies as large as your largest file (`BASEHIVE_MAX_UPLOAD_MB`).

For nginx:

```nginx
location / {
    proxy_pass http://127.0.0.1:8000;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_read_timeout 1h;
    proxy_request_buffering off;
    client_max_body_size 50m;
}
```

If the proxy runs in Docker, or if you use a hosting panel that deploys compose files, point the domain at port 8000 of the service `basehive`. Never give `basehive-db` a domain or a public port.

## Cloudflare tunnel

A tunnel needs no open ports. Create one in the Cloudflare dashboard, point its public host name at `http://basehive:8000`, and run `cloudflared` next to BaseHive with this `docker-compose.override.yml`:

```yaml
services:
  cloudflared:
    image: cloudflare/cloudflared:latest
    restart: unless-stopped
    command: tunnel --no-autoupdate run
    environment:
      TUNNEL_TOKEN: ${TUNNEL_TOKEN:?missing in .env}
```

Put `TUNNEL_TOKEN=...` into `.env`, set `BASEHIVE_URL` to the public address and run `docker compose up -d`. The address of the visitor arrives in `X-Forwarded-For`, so allow lists keep working. Nothing else gets in, because no port is open.

Version 0.1 had the tunnel inside the app container. **Before you upgrade**, change every access setting "Tunnel", on the Server page and in the projects, to "Anywhere" or "Allowed IPs". The upgrade turns it into "Internal only", which refuses everybody who comes through `cloudflared`. Then take the token from the Cloudflare dashboard and use the file above. If you are locked out already, see [Locked out](configuration.md#locked-out).

## Other apps on the same server

Containers in the network of BaseHive (`basehive_default`) reach it as `http://basehive:8000/p/<project>`, without going through the internet:

```yaml
services:
  my-app:
    networks: [default, basehive_default]
networks:
  basehive_default:
    external: true
```

## Upgrading

The panel tells you about new versions and can [install them for you](updates.md), after a backup. By hand:

- **Coolify, Dokploy:** deploy again.
- **One click:** use the update button of your provider, or run `docker compose pull && docker compose up -d` in the folder of the compose file.
- **`install.sh`, or by hand with `.env`:** as follows.

First copy the two volumes as described in [Moving to another server](backups.md#moving-to-another-server): this is the one backup that holds everything, also the team and the settings. Then run the script again, with the same `--dir` if you used one:

```sh
curl -fsSL https://raw.githubusercontent.com/beydah/basehive/main/install.sh | sh
```

It fetches the current `docker-compose.yml` and the new images and restarts the containers. Data and `.env` stay as they are. If you had changed `docker-compose.yml`, your version is kept as `docker-compose.yml.old`; put your own changes into `docker-compose.override.yml` instead, which the script does not touch. If `.env` has a line `COMPOSE_FILE`, add `:docker-compose.override.yml` to the end of it, otherwise Docker does not read that file.

If `.env` contains `BASEHIVE_VERSION`, the installation stays on that version until you change the line.

**From 0.1 with built-in HTTPS:** the separate Caddy container is no longer needed. The script replaces `COMPOSE_PROFILES=https` in `.env` by `COMPOSE_FILE=docker-compose.yml:compose.https.yml` and `COMPOSE_PATH_SEPARATOR=:` (the old file is kept as `.env.old`) and removes the container. The first start fetches a new certificate, which takes a few seconds. By hand: make the same change, download the new `docker-compose.yml` and `compose.https.yml`, and run `docker compose pull && docker compose up -d --remove-orphans`.

The database structure is updated at the first start of a new version. There is no way back to an older version other than restoring a backup.

## Removing it

```sh
cd ~/basehive
docker compose down        # stops BaseHive, keeps all data
docker compose down -v     # also deletes all projects, files AND the backups on this server
```

## If something does not work

| What you see | What to do |
| --- | --- |
| The app container restarts again and again | `docker compose logs basehive` names the setting that is wrong |
| The browser warns about the certificate | the domain must already point to this server, with ports 80 and 443 open; see `docker compose logs basehive` |
| "No access from this connection" | the access settings exclude your address; see [Locked out](configuration.md#locked-out) |
| The code of the authenticator app is lost | [Reset two-step sign-in](backups.md#lost-phone) |
| The set-up page does not accept the code | the log shows the current one: `docker compose logs basehive` |
| `port is already allocated` | another program uses the port; change `BASEHIVE_PORT` and `BASEHIVE_URL` in `.env` |
