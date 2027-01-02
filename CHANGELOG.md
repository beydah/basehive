# Changelog

All important changes are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and version numbers follow [Semantic Versioning](https://semver.org/). Before 1.0 a new minor version may change the API.

## [Unreleased]

## [0.5.2] - 2027-01-02

### Changed

- **Connect an app:** no app is picked beforehand any more. The service BaseHive itself runs in is left out of the list as far as it is known, and a BaseHive server is refused as an app, so its own variables cannot be overwritten by a careless click.
- A key of BaseHive (`bh_...`) in a field for the key of a platform or an installer is recognised before anything is sent, and you read where the right one comes from.
- If the certificate of your email server is the problem, you read which one: it ran out (with the day), is not valid yet, was made for another name, or does not come from a known authority.

### Fixed

- The dialog for an agent key for the whole server offered the permissions **Team** and **Server**, which no agent key can have, and **Projects** for a key that is limited to one project. Creating such a key always failed.

## [0.5.1] - 2027-01-02

### Fixed

- After an update the page **Updates** could go on showing "The installer fetches and starts the version", although the new version was running: one error while the containers started again ended the waiting.
- When a saved key is refused, the steps to a new one open by themselves.

## [0.5.0] - 2027-01-01

Setting up without searching: every field that wants a key says where the key comes from.

### Added

- **Steps for every key**, with a button that opens the right page: for updates (Coolify, Dokploy, Hostinger), connected apps, off-site backups (AWS, Cloudflare, Backblaze, Hetzner), AI providers and email servers.
- **Check and save:** the key for updates is tried out before it is saved. If something is wrong, you read what to do: turn on the API, allow the address of the server, or give the key the permission to deploy. Nothing is installed by this.
- **What is left to do** on **Server > Status**: two-step sign-in, who installs updates, off-site backups.
- Email providers to choose from: Google, Resend, Brevo and Microsoft 365 fill in the server by themselves.
- The documentation is [on the website](https://beydah.github.io/basehive/docs/), with a menu and a search.

### Changed

- The **Server** page has a menu: Status, Address and access, Updates, Off-site backups, Limits.
- Addresses can be pasted as the browser shows them: BaseHive takes the address of the panel, and the id of a service, out of them.
- For Coolify the id of the service is no longer asked for, because Coolify fills it in.

### Fixed

- Links in the notes of a new version were shown as text.

## [0.4.1] - 2027-01-01

Limits that hold, and that you can set. Please install this version if your panel or your app can be reached from the internet.

### Added

- **Limits for emails:** how many emails one internet address and the whole project may ask for per hour is now a setting under **Sign-in & email**. Raise it where many people share a connection, such as in a café. The defaults stay 30 and 500.
- The server of an app can name the visitor it signs in, with the header `Sb-Forwarded-For` and the secret key. Until now everybody who signed in through such a server shared one limit. [How to use it](docs/sign-in.md#server-side-apps).

### Fixed

- **Security:** wrong passwords sent at the same moment were all tried before the first one was counted, so that the limits for failed sign-ins did not hold. This concerned the panel, its second step, and the people who use your app. Now at most one attempt more than the limit gets through.
- **Security:** a team member could clear the count of wrong passwords for the root account by signing in to the own account in between. The root account has its own count now.
- The limits for sign-ins and emails started again when an unused project went to sleep.
- Up to 1000 emails can wait to be sent, before 200, and the panel shows when one was dropped because too many were waiting.

### Changed

- At sign-in, IPv6 addresses of one network (`/64`) count as one address. Before, one person could get around the limits by changing the address.

## [0.4.0] - 2027-01-01

A second step at sign-in for the people who use your app.

### Added

- **Authenticator apps:** `auth.mfa` of the Supabase client works: `enroll` with a QR code, `challenge`, `verify`, `unenroll`, `listFactors` and `getAuthenticatorAssuranceLevel`. The token carries `aal` and `amr`, so that row policies can ask for the second step. [How to use it](docs/sign-in.md#second-step-with-an-authenticator-app).
- Administrators see who has a second step and remove it when a phone is lost, in the panel under **Users** or with `auth.admin.mfa`.
- A move from Supabase brings authenticator apps along, unless Supabase encrypted their secrets.

### Changed

- Whoever has a second step needs it to change the password or the email address, also after opening a link for a forgotten password.
- `amr` in the token says when somebody signed in, no longer when the token was renewed.
- What an agent or the panel does "as" a user with a second step shows what that person sees after both steps.

### Fixed

- **Security:** a change of the email address that was asked for before a new password was set could still be completed afterwards. Somebody who had known the old password could take the account over that way. A new password now ends it, and so does turning on a second step.
- Uploading a file asked for a row policy for reading besides the one for writing. Now the one for writing is enough, as in Supabase; replacing a file (`upsert`) still needs both.
- A new password and the end of the other sessions happen together, and links at an old address end when an administrator changes it.

## [0.3.2] - 2027-01-01

For everybody who moves from Supabase or opens projects from a backup.

### Fixed

- Functions that everybody may call (`PUBLIC`) arrived closed after a move from Supabase and in a project opened from a backup. Row policies that call such a function then refused every read. If this happened to you, run `grant execute on function <name> to public`.
- Counting rows without reading them (`select("id", { count: "exact", head: true })`) was refused when a role may read only some columns of the table.
- A move from Supabase names what stays behind: triggers on the table of users, scheduled jobs, policies for files, Vault secrets, other schemas, and users with a second step at sign-in.

## [0.3.1] - 2027-01-01

For servers that everybody on the internet can reach.

### Added

- The start page of the panel reminds you to turn on two-step sign-in for as long as the panel is open to everybody and only a password protects your account.
- Coolify and Dokploy: other apps on the same server come first when its processor is busy (`cpu_shares`). Paste [the file](deploy/coolify.yml) again to get this in an existing installation.

### Fixed

- The images bring the latest security fixes of their base system. Until now BusyBox could be a few versions behind; BaseHive did not use the affected part.
- Documentation: how to get back in on Coolify and Dokploy after your address has changed, and how to limit access there before the first start.

## [0.3.0] - 2027-01-01

BaseHive updates itself when you want it to, starts without a terminal, and hands its keys to your apps. Still a beta without an independent security audit.

### Added

- **Updates in the panel:** news about new versions with their notes, installation with one click or by itself at night, always after a backup of all projects. Works with `install.sh`, Coolify, Dokploy, the Docker manager of Hostinger and every tool that has a webhook. BaseHive gets no access to Docker. [How it works](docs/updates.md).
- **Your own hour and time zone** for backups and automatic updates, in the panel.
- **Connected apps:** BaseHive writes its address and keys into the environment variables of an app on Vercel, Netlify, Coolify or Dokploy, builds it again, and keeps the values up to date. [Connected apps](docs/connected-apps.md).
- **Installation without a terminal:** [`compose.one-click.yml`](compose.one-click.yml) needs no settings. The first visit asks for a code from the log, turns on HTTPS for your domain and creates your account. Ready-made files for [Coolify](docs/installation.md#coolify) and [Dokploy](docs/installation.md#dokploy).
- The address of the server and its HTTPS domain can be changed in the panel, unless `BASEHIVE_URL` fixes them, as `install.sh` does.
- `install.sh --auto-update` lets the panel update an installation on a plain server.

### Changed

- The server starts without `BASEHIVE_ROOT_USER` and `BASEHIVE_ROOT_PASSWORD`, if both are missing. Then there is no root account, and the first administrator is created in the browser. `docker-compose.yml` still asks for them.
- BaseHive reads the list of its releases from GitHub once a day. `BASEHIVE_UPDATE_CHECK=off` turns that off.
- The last three backups made before an update are kept in addition to the nightly ones.

## [0.2.0] - 2027-01-01

Knowledge bases, a memory for agents and queues, with fewer dependencies than before. Still a beta without an independent security audit.

### Added

- **Documents and search:** the template "Documents & search", a page to add Markdown, text, HTML and CSV files, and a search by words and by meaning that respects row policies. The page shows why each passage was found.
- **Automatic vectors** for any table, with Gemini, OpenAI, Ollama or any compatible provider: in the background, with retries and a daily limit. In SQL: `basehive.embed_table`.
- **Memory for agents:** the MCP tools `remember`, `recall` and `forget`; a page to read, correct and delete your own memory; analysis and review for a team, with its own permission and a trace of every look. Optional for the users of an app.
- **Queues** with the commands of Supabase Queues (`pgmq` and `pgmq_public`) and a page for them.
- `db.functions.invoke` for five built-in functions: `search`, `add-document`, `remember`, `recall`, `forget`.
- **OpenAPI 3.1** at `/rest/v1/` and **`llms.txt`** for every project. Both need a key and show only what it can reach.
- MCP tools `search_documents` and `add_document`.
- Everybody on the team can create agent keys for themselves, within their own permissions.
- Documentation: first app, documents, memory, queues, agents, API, architecture. Its examples run in the tests.

### Changed

- **Five dependencies:** PostgreSQL, pgvector, pgx, golang.org/x/crypto and the Geist typeface. WebSocket, certificates, index suggestions and icons are our own now. The app image is less than half as large.
- **Built-in HTTPS no longer needs Caddy.** The installer moves an existing installation; by hand, see [Upgrading](docs/installation.md#upgrading).
- When a user is deleted, `on delete` triggers of your tables run with limited rights. A trigger that writes into a schema of your own needs a `security definer` function.
- Index suggestions also cover full-text, JSON and vector columns. They no longer estimate how much faster a query gets.

### Security

- Somebody who may change the structure of a project could run code with the rights of the system role, and so read password hashes, API key hashes and statistics of the whole server: with functions that have the name of a built-in one, with types in the temporary schema, with functions in indexes, statistics, checks or partition keys (Postgres runs them while it plans a query or creates a trigger), or with triggers that run when a user is deleted or a backup is opened. Found in our own reviews. **Please upgrade, above all if several people or agents work on your server.**
- Casts with their own function (`create cast ... with function`) are refused; existing ones are dropped at the first start, and left out when an old backup is opened. If something in the project still needs such a cast, it stays and the log of `basehive-db` names it.

### Fixed

- Schemas that a project created itself were missing after a restore, which made it fail.
- The installer could not turn on HTTPS on Windows.

### Removed

- The Cloudflare tunnel inside the app container. Run `cloudflared` next to it: [how](docs/installation.md#cloudflare-tunnel). The access setting "Tunnel" becomes "Internal only".
- The extension HypoPG.

## [0.1.0] - 2026-12-31

First public version. It is a beta and has had no independent security audit; see [SECURITY.md](SECURITY.md).

### Added

- **Projects:** many projects on one Postgres 17 server, each with its own database, roles, users, keys, files and backups. Create, copy, pause, swap addresses, trash. Unused projects go to sleep and wake up on the next request.
- **Data API** for the PostgREST query language: filters, embedded resources, upserts, functions, counts. Row level security is on by default for new tables.
- **Sign-in** for apps: passwords, email links and 6-digit codes, Google and GitHub, email confirmation, password reset, change of the email address, invitations, PKCE. Emails go through your own SMTP server.
- **Realtime:** database changes filtered by row level security, broadcast and presence.
- **Files:** public and private buckets, signed links, size and type limits, row policies.
- **Panel** in English and Turkish: table editor, SQL editor, schema diagram, policies, import of CSV and Excel files, ready-made schemas, logs, slow queries, security and performance advisor.
- **Migrations:** named and applied once; compare two projects and bring changes over.
- **Backups:** nightly, by hand and before a deletion. Encrypted copies to S3-compatible storage. Restoring opens a new project and overwrites nothing.
- **Import** of a Supabase project with users and passwords, tables, policies and functions.
- **Automation:** scheduled SQL jobs, signed webhooks with retries.
- **Agents:** MCP server at `/mcp` and a management API, with keys limited by permission, project and expiry date.
- **Team:** members with a role per project, two-step sign-in, activity log.
- **Access settings** for the panel and the app API: anywhere, allowed IP addresses, inside the server, Cloudflare tunnel.
- **Installation** with one script or one compose file, with optional automatic HTTPS. Images for x86 and ARM.

[Unreleased]: https://github.com/beydah/basehive/compare/v0.5.2...HEAD
[0.5.2]: https://github.com/beydah/basehive/compare/v0.5.1...v0.5.2
[0.5.1]: https://github.com/beydah/basehive/compare/v0.5.0...v0.5.1
[0.5.0]: https://github.com/beydah/basehive/compare/v0.4.1...v0.5.0
[0.4.1]: https://github.com/beydah/basehive/compare/v0.4.0...v0.4.1
[0.4.0]: https://github.com/beydah/basehive/compare/v0.3.2...v0.4.0
[0.3.2]: https://github.com/beydah/basehive/compare/v0.3.1...v0.3.2
[0.3.1]: https://github.com/beydah/basehive/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/beydah/basehive/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/beydah/basehive/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/beydah/basehive/releases/tag/v0.1.0
