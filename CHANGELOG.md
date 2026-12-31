# Changelog

All important changes are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and version numbers follow [Semantic Versioning](https://semver.org/). Before 1.0 a new minor version may change the API.

## [Unreleased]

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

[Unreleased]: https://github.com/beydah/basehive/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/beydah/basehive/releases/tag/v0.1.0
