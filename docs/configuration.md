# Configuration

Settings of the server are lines in `.env`, next to `docker-compose.yml`. After a change run `docker compose up -d`; it restarts what is affected. Installed with one click, Coolify or Dokploy? Then only variables listed under `environment` of the service `basehive` reach the server: set the ones in the file where your tool keeps environment variables, add others to the file, and deploy again. Everything that belongs to one project (sign-in, limits, access) is set in the panel.

A number that cannot be read is ignored and the default applies.

## Required

[`compose.one-click.yml`](installation.md#one-click) needs none of these: it makes the secret itself and asks for the rest in the browser. `docker-compose.yml` does not start without them.

| Variable | Default | Meaning |
| --- | --- | --- |
| `BASEHIVE_SECRET` | none | The master secret, at least 32 characters. Create it with `openssl rand -hex 32`. Both containers need the same value. See [what it protects](backups.md#what-basehive_secret-protects). |
| `BASEHIVE_ROOT_USER` | `admin` in `.env.example` | User name of the root administrator, at least 3 characters. |
| `BASEHIVE_ROOT_PASSWORD` | none | Password of the root administrator, at least 12 characters. In a one-click installation there is no root account; the first administrator is created in the browser. |
| `BASEHIVE_URL` | `http://localhost:8000` in `.env.example` | The address people and apps use, without a trailing slash. Links in emails and the callback addresses for Google and GitHub are built from it. In a one-click installation the address is set in the panel, under **Server > Address and access**. |

## Address and HTTPS

| Variable | Default | Meaning |
| --- | --- | --- |
| `BASEHIVE_PORT` | `127.0.0.1:8000` | Address and port on this machine. `8000` alone listens on every network interface; only do that behind the firewall of your provider. Rules of `ufw` usually do not apply to ports that Docker publishes. |
| `COMPOSE_FILE` | `docker-compose.yml` | `docker-compose.yml:compose.https.yml` turns on built-in HTTPS: ports 80 and 443, certificates from Let's Encrypt. If you add your own compose files to this line, put a colon between the names. |
| `COMPOSE_PATH_SEPARATOR` | `:` on Linux and macOS | `:` lets Docker on Windows read the line above, too. |
| `BASEHIVE_DOMAIN` | none | The domain for built-in HTTPS. `BASEHIVE_URL` must be `https://` plus this domain. |

## Version and memory

| Variable | Default | Meaning |
| --- | --- | --- |
| `BASEHIVE_VERSION` | `latest` | Version of both images, for example `0.3.0`. A fixed version is not offered [updates](updates.md). |
| `BASEHIVE_UPDATE_CHECK` | `on` | `off`: nobody looks for new versions. Otherwise BaseHive reads the list of releases on GitHub once a day. |
| `BASEHIVE_APP_MEMORY` | `640m` | Memory limit of the app container. The Go runtime aims for `GOMEMLIMIT` (400 MiB); raise both together. |
| `BASEHIVE_DB_MEMORY` | `1920m` | Memory limit of the database container. Postgres reserves 384 MB of it as a shared cache. |

## Projects and limits

| Variable | Default | Meaning |
| --- | --- | --- |
| `BASEHIVE_MAX_PROJECTS` | `10` | Most projects on this server. Copies of projects are counted separately, with the same limit. Projects in the trash do not count. |
| `BASEHIVE_IDLE_MINUTES` | `10` | A project without requests goes to sleep after this many minutes: it closes its database connections and wakes up on the next request. |
| `BASEHIVE_TRASH_DAYS` | `7` | Days a deleted project stays in the trash before it is removed for good. |
| `BASEHIVE_MAX_ROWS` | `1000` | Most rows one request of the data API returns. A project can have its own value, up to 10,000. |
| `BASEHIVE_MAX_BODY_MB` | `10` | Largest request body of the data API. |
| `BASEHIVE_MAX_UPLOAD_MB` | `50` | Largest file. A project can set a lower value. |

## Backups and time

| Variable | Default | Meaning |
| --- | --- | --- |
| `BASEHIVE_TZ` | `UTC` | Time zone of the nightly backup and of new scheduled jobs, for example `Europe/Berlin`. |
| `BASEHIVE_BACKUP_HOUR` | `3` | Hour of the nightly backup, 0 to 23. It starts 15 minutes past the hour. |
| `BASEHIVE_BACKUP_KEEP` | `7` | Nightly backups to keep for each project, plus one per week for about four weeks before that. |

Hour and time zone can also be set under **Server > Updates**. What is saved there counts from then on.

Copies in an S3 bucket are set up in the panel: [backups.md](backups.md#copies-outside-the-server).

## Access

| Variable | Default | Meaning |
| --- | --- | --- |
| `BASEHIVE_ACCESS_DEFAULT` | empty | Who may connect until somebody saves access settings in the panel. Empty or `all`: anybody. `internal`: only requests from inside the server. Anything else: a list of IP addresses and ranges, separated by commas. |
| `BASEHIVE_ACCESS_RESET` | empty | `1` ignores the saved access settings and lets everybody connect. See [Locked out](#locked-out). |
| `BASEHIVE_IMPORT_HOSTS` | `.supabase.co,.supabase.com` | Hosts the panel may [import](import.md) databases from. A leading dot allows all names below it. |
| `BASEHIVE_AI_HOSTS` | empty | AI providers in the private network that projects may use, separated by commas: `ollama`, or `ollama:11434` for one port only. Also over plain `http`. See [documents.md](documents.md#with-a-model-on-your-own-server). |
| `BASEHIVE_ALLOW_PRIVATE_HOSTS` | empty | `1` lets webhooks, email servers and AI providers use addresses in private networks. Without it they are refused, so that nobody with access to a project can reach other machines next to the server. Turn it on only if you trust everybody who may edit projects. |

### Who can connect

**Server > Address and access** has two settings: one for the panel, the management API and MCP, and one for the API that apps use. A project can replace the second one with its own setting.

| Setting | Who gets in |
| --- | --- |
| Anywhere | everybody; the panel still asks for a password and pauses after 5 wrong attempts from one address |
| Allowed IPs | the addresses and ranges in the list |
| Internal only | requests from the same Docker network or the server itself |

How a request is judged:

On the ports of the built-in HTTPS every address counts as it is. On the normal port:

- It comes from a private address and has no proxy headers: it counts as internal and passes every setting.
- It comes from a private address with proxy headers: the last address in `X-Forwarded-For` counts.
- It comes from a public address: that address counts, whatever the headers say.

So allow lists need a proxy, or a direct connection that keeps the address of the visitor. Some Docker setups (Docker Desktop, rootless Docker, IPv6 without an IPv6 network) replace it with a private one, and then **every visitor of a published port counts as internal**. Keep `BASEHIVE_PORT` on `127.0.0.1` and let the built-in HTTPS or your proxy face the internet.

`/health` always answers, for monitoring.

### Locked out

If your address changed and the panel refuses you, one of these helps:

- Open an SSH tunnel: `ssh -L 8000:localhost:8000 user@server`, then http://localhost:8000. A request from the server itself always passes.
- Add `BASEHIVE_ACCESS_RESET=1` to `.env`, run `docker compose up -d`, correct the settings in the panel, remove the line and run `docker compose up -d` again. Until then everybody can connect.
- On Coolify and Dokploy the port is not open on the server, so the tunnel does not work there. If nobody has saved access settings in the panel yet, add your address to `BASEHIVE_ACCESS_DEFAULT` in the environment variables and deploy. Otherwise use `BASEHIVE_ACCESS_RESET` there, as above.

### Lost password

- **Of the root account:** change `BASEHIVE_ROOT_PASSWORD` in `.env` and run `docker compose up -d`.
- **Of a team member:** another administrator opens the menu of this person on the page **Team** and chooses **Password reset link**.
- **Of the only administrator of a one-click installation:** add `BASEHIVE_ROOT_USER` and `BASEHIVE_ROOT_PASSWORD` under `environment` of the service `basehive` and start it again. That gives you a root account. Use it to make a **Password reset link** for yourself on the page **Team**, then remove the two lines.

## Inside the container

These have fixed values in `docker-compose.yml` and in the image. You only need them if you run the binary without Docker.

| Variable | Default | Meaning |
| --- | --- | --- |
| `BASEHIVE_DB_HOST` | `basehive-db` | Host of the database. It must be the `basehive-db` image: roles and templates are created there. |
| `BASEHIVE_DB_PORT` | `5432` | Port of the database. |
| `BASEHIVE_DATA_DIR` | `/data` | Folder for files and backups. |
| `BASEHIVE_LISTEN` | `:8000` | Address the server listens on. The health check of the image expects port 8000. |
| `BASEHIVE_HTTPS_DOMAIN` | empty | Domain for built-in HTTPS, set by `compose.https.yml`. The server then also listens on 8080 (for port 80) and 8443 (for port 443). |
| `BASEHIVE_SECRET_FILE` | empty | File with the secret, if `BASEHIVE_SECRET` is not set. The database container writes it on the first start of a [one-click installation](installation.md#one-click). |
| `BASEHIVE_ACME_URL` | Let's Encrypt | Address of another certificate authority that speaks ACME. |

Variables for tests and development are in [development.md](development.md#environment-variables).
