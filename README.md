<p align="center">
  <img src="internal/app/panel/assets/logo.svg" width="88" alt="">
</p>
<h1 align="center">BaseHive</h1>
<p align="center">
  A light, self-hosted backend on Postgres that works with the Supabase client libraries.<br>
  Many projects on one small server: two containers, one binary, one panel.
</p>
<p align="center">
  <a href="https://github.com/beydah/basehive/actions/workflows/ci.yml"><img src="https://github.com/beydah/basehive/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://github.com/beydah/basehive/releases"><img src="https://img.shields.io/github/v/release/beydah/basehive?include_prereleases&color=c2410c" alt="Release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-c2410c" alt="MIT license"></a>
</p>
<p align="center">
  <a href="https://beydah.github.io/basehive/"><b>Try the panel in your browser</b></a> ·
  <a href="docs/quickstart.md">First app</a> ·
  <a href="https://beydah.github.io/basehive/docs/">Documentation</a> ·
  <a href="docs/import.md">Move from Supabase</a> ·
  <a href="CHANGELOG.md">Changelog</a>
</p>

![The BaseHive panel: project home, table editor, schema diagram, SQL editor, document search and agent memory](docs/images/tour.gif)

## Install

You need a Linux server (1 GB of memory is enough to start) with Docker and Compose v2.

```sh
curl -fsSL https://raw.githubusercontent.com/beydah/basehive/main/install.sh | sh
```

The script creates the folder `~/basehive`, generates all secrets, starts two containers and prints the address of the panel. With your own domain and automatic HTTPS:

```sh
curl -fsSL https://raw.githubusercontent.com/beydah/basehive/main/install.sh | sh -s -- --domain db.example.com
```

Or without a terminal:

[![Deploy on Hostinger](https://assets.hostinger.com/vps/deploy.svg)](https://www.hostinger.com/docker-hosting?compose_url=https://raw.githubusercontent.com/beydah/basehive/main/compose.one-click.yml)

| You have | What to do |
| --- | --- |
| A VPS from Hostinger, or none yet | Press the button. Open the address of the server with port 8000 and follow [the two steps](docs/installation.md#one-click). |
| [Coolify](docs/installation.md#coolify) | **New resource > Docker Compose Empty**, paste [`deploy/coolify.yml`](deploy/coolify.yml), deploy. |
| [Dokploy](docs/installation.md#dokploy) | **Create service > Compose**, then **Advanced > Import** with [`deploy/dokploy/import.txt`](deploy/dokploy/import.txt). |

Prefer to do it by hand? It is one [`docker-compose.yml`](docker-compose.yml) and one [`.env`](.env.example); see [docs/installation.md](docs/installation.md). New versions announce themselves in the panel and can be installed there, [with one click or at night](docs/updates.md).

## Use it from your app

Create a project and a key in the panel, then use the official client, unchanged:

```js
import { createClient } from "@supabase/supabase-js";

const db = createClient("https://db.example.com/p/shop", "bh_publishable_...");

await db.auth.signInWithPassword({ email, password });
const { data } = await db.from("orders").select("id, total, order_items(quantity, products(name))").order("id");
db.channel("orders").on("postgres_changes", { event: "INSERT", schema: "public", table: "orders" }, show).subscribe();
```

Every project has its own database, users, keys, files, access rules and backups. None can see another. [Build the first app in ten minutes.](docs/quickstart.md)

## Use it for AI apps

```js
// Knowledge base: documents in, the passages that answer a question out, by words and by meaning
await server.functions.invoke("add-document", { body: { title: "Help", source: "help.md", text } });
const { data } = await db.functions.invoke("search", { body: { query: "How do I get my money back?", limit: 5 } });
```

- **[Documents and search](docs/documents.md):** vectors are made for you with Gemini, OpenAI or a model on your own server, and kept up to date when a row changes. Row policies decide who finds what.
- **[Memory for agents](docs/memory.md):** what one agent learns about you, your other agents know too. You can read, correct and delete it; a team can review it, and every look leaves a trace.
- **[Queues](docs/queues.md)** with the commands of Supabase Queues, for work that takes longer than a request.

## Why another one?

Supabase is excellent, and if you want all of it, use it. Running it yourself for a handful of small apps is heavy, though: every app needs its own stack. BaseHive keeps the parts small apps use every day and puts many projects on one server.

|                      | BaseHive                                                     | Self-hosted Supabase                              |
| -------------------- | ------------------------------------------------------------ | ------------------------------------------------- |
| Containers           | 2 however many projects, HTTPS included                      | [11][compose] for one project                     |
| Memory when idle     | about 160 MB with 6 projects                                 | [960 to 1,450 MiB][dreamhost] for one project     |
| Memory it asks for   | 1 GB                                                         | [4 GB, 8 GB recommended][requirements]            |
| Projects             | many per server, a new one takes under a second              | one per installation                              |
| Agents (MCP)         | on the internet, with keys that have limits                  | [on the local network only][mcp]                  |
| Edge Functions       | no                                                           | yes                                               |
| GraphQL, SMS, SAML   | no                                                           | yes                                               |
| Official clients     | JavaScript tested; others may work                           | all                                               |
| Maturity             | new, beta                                                    | used in production by many                        |

[compose]: https://github.com/supabase/supabase/blob/master/docker/docker-compose.yml
[dreamhost]: https://www.dreamhost.com/guides/supabase/supabase-or-plain-postgres/
[requirements]: https://supabase.com/docs/guides/self-hosting/docker
[mcp]: https://supabase.com/docs/guides/self-hosting/enable-mcp

Checked in December 2026. How our numbers were measured: [docs/benchmarks.md](docs/benchmarks.md).

## What is inside

- **Data API** that understands the PostgREST query language: filters, embedding, upserts, functions. Row level security decides what each person sees, and it is on by default for new tables.
- **Sign-in** with passwords, email links and codes, Google and GitHub, and a second step with an authenticator app. Email confirmation, password reset and invitations through your own mail server.
- **Realtime**: database changes, broadcast and presence. Subscribers only get rows they may read; delete events carry just the primary key.
- **File storage** with public and private buckets, signed links and row policies.
- **Panel** in English and Turkish: spreadsheet-like table editor, SQL editor, schema diagram, visual policies, CSV and Excel import, ready-made schemas, logs, security and performance advisor with one-click fixes.
- **Test copies**: clone a project with its data, try a migration there, compare the two and bring the change over.
- **Backups** every night, before every deletion and on demand, with encrypted copies to any S3-compatible bucket. Restoring opens the backup as a new project, so nothing is overwritten.
- **AI**: a knowledge base with search by words and meaning, automatic vectors for any table, a memory for agents.
- **Automation**: message queues, scheduled jobs and signed webhooks with retries.
- **Agents**: an MCP server (Model Context Protocol, the common way AI tools call other programs) at `/mcp`. An agent key can be limited to one project, to reading, or to an expiry date. OpenAPI and `llms.txt` for everything else.
- **Safe defaults**: row level security on every new table, sign-up off, a separate Postgres role set for each project, and a database port that is never published. You can add two-step sign-in and an address allow list.
- **Updates from the panel**, by hand or by themselves at night, always after a backup. BaseHive never gets access to Docker.
- **Connected apps**: address and keys go straight into the environment variables of your app on [Vercel, Netlify, Coolify or Dokploy](docs/connected-apps.md), and stay up to date.
- **Sleeping projects**: a project nobody uses closes its connections and wakes up in about 0.1 seconds.

## Connect an agent

```sh
claude mcp add --transport http basehive https://db.example.com/mcp --header "Authorization: Bearer bh_agent_..."
```

Then ask for what you need: "Create a booking schema where two bookings can never overlap, with policies, and check the advisor." The agent works with the permissions of its key, with a key for all projects risky changes can go to a test copy first, and everything it does is in the activity log. Any MCP client works: [docs/agents.md](docs/agents.md).

## How it works

```
apps ──────────┐                       ┌─ basehive_control   projects, team, activity
browser panel ─┼─► basehive (Go) ──────┼─ project A          own database, own roles
agents (MCP) ──┘    API, auth, files,  ├─ project B
                    realtime, jobs     └─ …                  Postgres 17, private network
```

One Go binary serves the API, the panel, HTTPS and the MCP endpoint. There are [five dependencies](docs/architecture.md#five-dependencies) in all: PostgreSQL, pgvector, pgx, Go's crypto library and a typeface. The panel is plain JavaScript without a build step. Queries run inside Postgres as the role of the person asking, so your policies are the last word, not application code.

## Limits you should know

- **Version 0.3 is a beta.** The API may still change, and there has been **no independent security audit yet**. Keep it behind HTTPS and an allow list, and do not make it the only home of data you cannot lose. See [SECURITY.md](SECURITY.md).
- One server, one Postgres: no replication, no high availability, no point-in-time recovery.
- Not supported: your own Edge Functions, GraphQL, SMS sign-in, passkeys, anonymous users, SAML, image transformations, private realtime channels. Triggers on `auth.users` are not possible.
- Visitors who are not signed in can only read tables, unless you allow more with a policy template or `grant insert ... to anon`.
- Only the `public` schema is reachable through the API, plus the queues.
- Updates and connected apps have been tested against stand-ins for Vercel, Netlify, Dokploy and Hostinger; reports from real accounts are welcome.
- The AI parts have been tested with a stand-in for the providers and not yet in a large installation.

## Documentation

**Set it up:** [Installation](docs/installation.md) · [Configuration](docs/configuration.md) · [Updates](docs/updates.md) · [Backups](docs/backups.md) · [Move from Supabase](docs/import.md)
**Build with it:** [First app](docs/quickstart.md) · [Connected apps](docs/connected-apps.md) · [Sign-in and email](docs/sign-in.md) · [Documents and search](docs/documents.md) · [Memory](docs/memory.md) · [Queues and jobs](docs/queues.md) · [Agents](docs/agents.md)
**Look it up:** [API](docs/api.md) · [Management API](internal/app/guide.md) · [Benchmarks](docs/benchmarks.md)
**Understand it:** [Architecture](docs/architecture.md) · [Security](SECURITY.md) · [Development](docs/development.md)

## Contributing

Bug reports, translations and pull requests are welcome; [CONTRIBUTING.md](CONTRIBUTING.md) explains how to run the tests. Please report security problems [privately](SECURITY.md).

## License

[MIT](LICENSE) © Beydah Sağlam. Licenses of the software it includes: [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md).

BaseHive is an independent project. It is not affiliated with or endorsed by Supabase. "Supabase" and "Postgres" are trademarks of their owners.
