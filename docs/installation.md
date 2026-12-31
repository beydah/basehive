# Installation

BaseHive runs as two containers: the app (`basehive`) and its database (`basehive-db`). A third one, Caddy, is optional and provides HTTPS.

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

The script never installs Docker and never changes an existing `.env`.

**Keep a copy of `.env` in a safe place outside the server.** You need `BASEHIVE_SECRET` to open encrypted backups; see [backups.md](backups.md#what-basehive_secret-protects).

## By hand

```sh
mkdir basehive && cd basehive
curl -fsSLO https://raw.githubusercontent.com/beydah/basehive/main/docker-compose.yml
curl -fsSL https://raw.githubusercontent.com/beydah/basehive/main/.env.example -o .env
chmod 600 .env
```

Fill in `.env`:

- `BASEHIVE_SECRET`: the output of `openssl rand -hex 32`
- `BASEHIVE_ROOT_PASSWORD`: at least 12 characters
- `BASEHIVE_URL`: the address people will use, for example `https://db.example.com`
- for built-in HTTPS also `COMPOSE_PROFILES=https` and `BASEHIVE_DOMAIN=db.example.com`

Then start it:

```sh
docker compose up -d
```

All settings are described in [configuration.md](configuration.md).

## First steps

1. Open the address and sign in with `BASEHIVE_ROOT_USER` and `BASEHIVE_ROOT_PASSWORD`.
2. Turn on two-step sign-in in the account menu.
3. On the **Server** page, decide who may connect, and set up [off-site backups](backups.md#copies-outside-the-server).
4. Create a project. Its address is `https://<your domain>/p/<project>`.
5. Create a key on the page **API & connect** of the project, and use both with `@supabase/supabase-js`.

Without a domain the panel only listens on the server itself. Open an SSH tunnel to reach it from your computer, then go to http://localhost:8000:

```sh
ssh -L 8000:localhost:8000 user@server
```

## Behind your own reverse proxy

Leave `COMPOSE_PROFILES` out, keep `BASEHIVE_PORT=127.0.0.1:8000` and set `BASEHIVE_URL` to the outside address. The proxy must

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

A tunnel needs no open ports. Create one in the Cloudflare dashboard, point its public host name at `http://localhost:8000`, and paste the token on the **Server** page under **Tunnel**. `cloudflared` is part of the image. Set `BASEHIVE_URL` to the public address. When the tunnel is connected you can restrict access to **Tunnel**, so that nothing else gets in.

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

Take a backup, then run the script again:

```sh
curl -fsSL https://raw.githubusercontent.com/beydah/basehive/main/install.sh | sh
```

It fetches the current `docker-compose.yml` and the new images and restarts the containers. Data and `.env` stay as they are. If you had changed `docker-compose.yml`, your version is kept as `docker-compose.yml.old`; put your own changes into `docker-compose.override.yml` instead, which the script does not touch.

If `.env` contains `BASEHIVE_VERSION`, the installation stays on that version until you change the line.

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
| The browser warns about the certificate | the domain must already point to this server; see `docker compose logs caddy` |
| "No access from this connection" | the access settings exclude your address; see [Locked out](configuration.md#locked-out) |
| The code of the authenticator app is lost | [Reset two-step sign-in](backups.md#lost-phone) |
| `port is already allocated` | another program uses the port; change `BASEHIVE_PORT` and `BASEHIVE_URL` in `.env` |
