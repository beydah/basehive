# Architecture

BaseHive is one program written in Go and one Postgres server, each in a container.

```text
apps ──────────┐                       ┌─ basehive_control   projects, team, activity
browser panel ─┼─► basehive (Go) ──────┼─ project A          own database, own roles
agents (MCP) ──┘    API, auth, files,  ├─ project B
                    realtime, jobs     └─ …                  Postgres 17, private network
```

## The way of a request

1. The server finds the project in the address and checks whether the caller may connect at all (access settings).
2. It checks the API key and, if there is one, the signature of the access token. Both are kept in memory; no query is needed.
3. It turns the request into **one** SQL statement. Names are looked up in the known structure of the database and values travel as parameters.
4. The statement runs in a transaction **as the role of the caller**, with the claims of the token. Postgres applies the policies and builds the JSON.

So the last word about rows is always with Postgres. A mistake in the Go code cannot show a row that a policy hides, as long as the role is right.

## What separates projects

Every project has its own database, five login roles that can only connect to that database, its own signing key and its own keys. Connections are limited over all projects, so that a busy one cannot take them all. They still share memory and processor.

A project that nobody uses closes its connections. The next request opens them again in less than a tenth of a second. Scheduled jobs, waiting webhooks and open realtime connections keep it awake.

## Who owns what inside a project

| Schema | Owner | You can |
| --- | --- | --- |
| `public` | you | do everything; this is where your tables live |
| `extensions` | you | add extensions |
| `auth`, `storage`, `realtime`, `cron`, `pgmq` | the system | read some of it and call the functions |
| `basehive` | the system | call `basehive.embed_table`; the rest is closed |

Because the system tables belong to another role, a migration or an agent cannot break sign-in or read password hashes. In return the system role never runs code of the project: it only finds built-in functions, and what the project owns is read, changed and deleted over connections with the rights of the project. Reading matters too: Postgres runs functions from indexes, statistics, checks and partition keys while it plans a query or creates a trigger, with the rights of whoever asks. The tables of the file storage count as owned by the project, because you write policies for them. That is why casts with your own functions are not possible. This is also why triggers on `auth.users` are not possible: they would run with rights you do not have.

## Background work

Webhooks, emails, vectors and file deletion follow the same pattern: a trigger or a request writes a line into a table, in the same transaction as the change. A worker picks it up, tries again with growing pauses and gives up visibly. Nothing is lost when the server restarts in between.

## Updates

BaseHive only says which version it wants. Whoever runs the containers fetches the images: Coolify, Dokploy or Hostinger through their API, or a small script of the host that asks once a minute. The container never gets the Docker socket, because that would make a mistake in BaseHive a way into the whole machine.

So nobody can promise in advance that an update worked. It is written down before it starts, and the new version crosses it off when it comes up with the right number. If that does not happen within 15 minutes, the update has failed, and the panel says so. See [updates.md](updates.md).

## Five dependencies

| Dependency | What for | Why not our own |
| --- | --- | --- |
| [PostgreSQL](https://www.postgresql.org) 17 | the database | it is the point of the project |
| [pgvector](https://github.com/pgvector/pgvector) | vectors and their index | an index type in C, maintained by people who know it best |
| [pgx](https://github.com/jackc/pgx) | talks to Postgres from Go | the protocol, types and pooling, tested for years |
| [golang.org/x/crypto](https://pkg.go.dev/golang.org/x/crypto) | bcrypt and the certificate protocol | nobody should write their own cryptography |
| [Geist](https://github.com/vercel/geist-font) | the typeface of the panel | |

Not counted: Go and its standard library, the Linux base images, five small modules that pgx brings along (pgpassfile, pgservicefile, puddle, x/sync, x/text), and the tools that only the tests use. Everything else is written here: the query language, sign-in, WebSocket, realtime, certificates, S3 client, MCP server, the panel with its editor, charts and icons. The WebSocket server passes the [Autobahn test suite](development.md#websocket-and-certificates).

The price is more code of our own to maintain. We think it is worth it for a server that holds other people's data: one binary, fewer licenses to follow, and no package that changes overnight.

## Decisions you may wonder about

- **One Postgres for many projects** instead of one stack each. That is what makes small projects cheap. It also means that there is no replication per project.
- **A panel without a build step.** You can read and change the files as they are.
- **Compatible with the Supabase client, not a copy of Supabase.** Names, error codes and answers match so that code can move in both directions. No code was taken over.
- **Row level security on by default**, and a warning for everything that gets around it.
