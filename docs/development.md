# Development

## Layout

| Path | Content |
| --- | --- |
| `cmd/basehive` | entry point: `serve`, `health`, `reset-2fa`, `decrypt`, `update-wanted`, `update-done`, `update-failed` |
| `internal/rest` | parser for the PostgREST query language and SQL builder |
| `internal/app` | everything else: projects, team, sign-in, files, realtime, management API, jobs, webhooks, queues, vectors, memory, MCP, backups, import, certificates |
| `internal/ws` | WebSocket server (RFC 6455) |
| `internal/app/migrations` | system tables of a project |
| `internal/app/control` | tables of the control database (projects, team, activity) |
| `internal/app/panel` | the panel: plain JavaScript modules, no build step, no dependencies |
| `internal/app/guide.md` | guide for agents, served at `/admin/v1/guide` |
| `db` | the Postgres 17 image: roles, extensions, project template |
| `tests` | tests against a running server, with the unmodified `@supabase/supabase-js`; also runs the examples in `docs` |
| `demo` | the website: the panel with recorded data, and this documentation as pages |
| `deploy` | files for Coolify and Dokploy |

## Run it locally

You need Docker with Compose v2.24 or later, and Node.js 24 for the tests. Go is only needed if you want it in your editor; the image is built in a container.

```sh
cat > .env <<EOF
BASEHIVE_SECRET=$(openssl rand -hex 32)
BASEHIVE_ROOT_USER=admin
BASEHIVE_ROOT_PASSWORD=$(openssl rand -hex 16)
BASEHIVE_URL=http://localhost:8097
EOF

export COMPOSE_PROJECT_NAME=basehive-dev COMPOSE_PATH_SEPARATOR=:
export COMPOSE_FILE=docker-compose.yml:compose.build.yml:tests/compose.test.yml
docker compose up -d --build --wait
docker compose cp internal/app/panel basehive:/
```

The panel is at http://localhost:8097. `compose.build.yml` builds the images from the source; `tests/compose.test.yml` sets the port and opens what the tests need. Do not use the second one on a real server.

With `tests/compose.test.yml` the panel is read from the folder `/panel` in the container. The last command above copies it there; run it again and reload the page to see a change, no build needed. After the container was created anew, the folder is empty and must be copied again.

`docker compose down -v` removes the local server with all its data.

## Tests

```sh
cd tests
npm ci
npm test                          # everything, six files at the same time
npm test -- --test-concurrency=1  # slower, but steadier
node --test rest.test.mjs         # one file
node --test texts.test.mjs panel.test.mjs   # these two need no server
```

The tests read the address and the root password from `../.env`, create the project `main` if it is missing, and clean up after themselves. They need the free ports 8091, 8095 and 8096 on your computer: stand-ins for Vercel, Netlify and Hostinger, for Google and GitHub, and for the list of releases listen there.

Three groups are skipped unless you start their counterparts. With the shell variables from above, in the root of the repository:

```sh
network=${COMPOSE_PROJECT_NAME}_default

# off-site backups: an S3 server
docker run -d --name basehive-s3 --network $network \
  -e ROOT_ACCESS_KEY=test-access-key -e ROOT_SECRET_KEY=test-secret-key --entrypoint sh versity/versitygw:v1.12.0 \
  -c 'mkdir -p /data/basehive-test && exec versitygw --port :9000 posix --sidecar /tmp /data'

# import: a small database that looks like Supabase
docker run -d --name basehive-source --network $network --no-healthcheck \
  -e POSTGRES_PASSWORD=import-test-password -v "$PWD/tests/source.sql:/docker-entrypoint-initdb.d/source.sql:ro" \
  --entrypoint docker-entrypoint.sh basehive-db:local postgres

# comparison: a real PostgREST on the database of the project "main" (run "npm test" once before, it creates the project)
database=$(docker compose exec -T basehive-db gosu postgres psql -XAt -c "select datname from pg_database where datname ~ '^p_main_'")
docker compose exec -T basehive-db gosu postgres psql -Xq \
  -c "create role p_postgrest_api login noinherit password 'postgrest'" \
  -c "grant service_role to p_postgrest_api" -c "grant connect on database $database to p_postgrest_api"
docker run -d --name basehive-postgrest --network $network -p 127.0.0.1:8094:3000 \
  -e PGRST_DB_URI="postgres://p_postgrest_api:postgrest@basehive-db:5432/$database" \
  -e PGRST_DB_SCHEMAS=public -e PGRST_DB_ANON_ROLE=service_role -e PGRST_DB_EXTRA_SEARCH_PATH=public,extensions \
  -e PGRST_DB_MAX_ROWS=1000 postgrest/postgrest:v14.15

export BASEHIVE_S3_INNER_URL=http://basehive-s3:9000
export BASEHIVE_SOURCE='postgresql://postgres:import-test-password@basehive-source:5432/postgres?sslmode=disable'
export BASEHIVE_PGRST_URL=http://localhost:8094
```

One more test restarts the server to see an update arrive. It runs when `BASEHIVE_CONTAINER` names the app container, for example `basehive-dev-basehive-1`. The other tests do not like that, so add `--test-concurrency=1`.

The role has a name that ends in `_api` because the database only lets such names in (`db/pg_hba.conf`). Remove the three with `docker rm -f basehive-s3 basehive-source basehive-postgrest`.

In Git Bash on Windows, put `MSYS_NO_PATHCONV=1` in front of the `docker` commands, so that container paths stay as they are.

## WebSocket and certificates

Two parts that others usually take from a library are tested against the reference programs for them. Both need Docker and run in CI as well.

The [Autobahn test suite](https://github.com/crossbario/autobahn-testsuite) sends about 300 correct and broken conversations to the WebSocket server:

```sh
sh tests/autobahn.sh
```

[Pebble](https://github.com/letsencrypt/pebble) is the test server of Let's Encrypt. It issues a certificate to the real code, which then has to renew it:

```sh
sh tests/acme.sh
```

## One click

Starts `compose.one-click.yml` with empty volumes and goes through the set-up, with the images `basehive:local` and `basehive-db:local`:

```sh
sh tests/one-click.sh
```

After a change in `deploy/dokploy`, run `node deploy/dokploy/build.mjs`; it writes `import.txt` anew.

## Other checks

These run for every pull request too:

```sh
gofmt -l cmd internal
go vet ./...
go test ./...
go run golang.org/x/vuln/cmd/govulncheck@v1.11.0 ./...
npx prettier@3.10.3 --check "internal/app/panel/index.html" "internal/app/panel/assets/*.{js,css}" "tests/*.{js,mjs}" "demo/*.{js,mjs}" "demo/docs/*" "deploy/**/*.mjs"
npx eslint@10.17.0 -c tests/eslint.config.mjs internal/app/panel/assets tests demo/*.js demo/*.mjs demo/docs/*.js
```

Without Go on your computer:

```sh
docker run --rm -v "$PWD:/src" -w /src golang:1.27.5-alpine3.25 sh -c 'gofmt -l cmd internal && go vet ./... && go test ./...'
```

## Environment variables

For the server, in development only:

| Variable | Meaning |
| --- | --- |
| `BASEHIVE_PANEL_DIR` | read the panel from this folder instead of the binary |
| `BASEHIVE_OAUTH_TEST_URL` | send Google and GitHub sign-ins to this address instead |
| `BASEHIVE_UPDATE_URL` | read the list of releases from this address instead |
| `BASEHIVE_PLATFORM_TEST_URL` | talk to this address instead of Vercel, Netlify and Hostinger |
| `BASEHIVE_ALLOW_PRIVATE_HOSTS` | `1` allows webhooks, email servers and AI providers in private networks; see [configuration.md](configuration.md#access) |

For the tests:

| Variable | Default | Meaning |
| --- | --- | --- |
| `BASEHIVE_ENV` | `../.env` | file with the address and the root password |
| `BASEHIVE_URL`, `BASEHIVE_ROOT_USER`, `BASEHIVE_ROOT_PASSWORD` | from that file | server to test |
| `BASEHIVE_TEST_PROJECT` | `main` | project the tests work in |
| `BASEHIVE_WEBHOOK_HOST` | `host.docker.internal` | name of this computer as the container sees it |
| `BASEHIVE_S3_INNER_URL` | empty: skipped | S3 server as the container sees it |
| `BASEHIVE_SOURCE` | empty: skipped | connection string of the import source |
| `BASEHIVE_PGRST_URL` | empty: skipped | address of PostgREST |
| `BASEHIVE_PANEL` | `internal/app/panel/assets` | folder with the panel files to check |
| `BASEHIVE_CONTAINER` | empty: skipped | name of the app container, for the test that restarts it |
| `BASEHIVE_HOLD` | empty | milliseconds `benchmark.mjs` keeps its connections open at the end |

## Translations

English is the language of the source. The API always answers in English; the panel, the emails and the few pages of the server are translated from two files per language in `internal/app/panel/assets/i18n`:

- `<language>.json`: texts of the panel
- `<language>.server.json`: texts of the server, for emails, pages and messages the panel shows

To add a language, for example German:

1. Copy an existing pair to `de.json` and `de.server.json` and translate the values. The keys are the English sentences and stay as they are.
2. Add `"de"` to `LANGUAGES` in `internal/app/panel/assets/i18n.js`.
3. Run `node --test texts.test.mjs` in `tests`, and `go test ./internal/app`. They name every text that is missing, not used any more, or has different placeholders.

`{0}` stands for a value. `{0|row|rows}` picks a form for the number in place 0; if your language needs no difference, write the same word twice.

A new text in the panel goes through `msg("...")`, written out where it is used, and needs an entry in every language.

## Rules of the code

- SQL: names are looked up in the schema cache and quoted, values travel as `$1` parameters. Never build SQL by joining text from a request.
- The system role never meets code of a project. It neither reads nor writes tables of the project, `storage.objects` and `storage.buckets` included, and creates no triggers on them: use the connections `Admin` or `API`, or a function without `security definer`. Its connections and `security definer` functions have the search path `pg_catalog, pg_temp`, and users are deleted over the connection `Remove`. `boundary.test.mjs` tries the ways around this; add yours.
- Files in `migrations` and `control` that were released are never changed. Add a new numbered file.
- Every structure change made in the panel is stored as a named migration.
- The panel sets text with `textContent` only. No `innerHTML`, no inline scripts or styles, no browser dialogs; the content security policy blocks most of it, and `panel.test.mjs` checks the rest.
- Shared parts of the panel are in `core.js`, icons in `icons.js`.
- No new dependency without a good reason.

## Releasing

1. Move the entries in `CHANGELOG.md` below a heading with the version and the date. People read them in the panel before they update. If a version wants something done by hand, put it under the heading `### Before you upgrade`: then it is never installed automatically.
2. Tag the commit: `git tag v0.3.0 && git push origin v0.3.0`.

The release workflow runs all checks, publishes the images for x86 and ARM, and creates the GitHub release with the text from the changelog. Afterwards try `docker pull ghcr.io/beydah/basehive` and `docker pull ghcr.io/beydah/basehive-db` without being signed in.

A fork needs a few settings on GitHub once: **Pages** with the source "GitHub Actions" for the website, **private vulnerability reporting** for the link in `SECURITY.md`, and after the first release both packages set to public, because new packages start private and the installer could not download them.
