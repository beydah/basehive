# Security

## Reporting a problem

Please do not open a public issue. Report it privately on GitHub: open the [Security tab](https://github.com/beydah/basehive/security/advisories/new) and choose **Report a vulnerability**.

Include the version, what an attacker needs, what they can reach, and the steps to repeat it. This is a small project without a fixed response time, but security reports come first. You will be named in the release notes if you like.

Fixes are made for the latest release only.

## Status

BaseHive is a beta. Its security has been tested by its author and by automated tests, but there has been **no independent security audit**. Do not make it the only home of data you cannot afford to lose or leak, and limit who can connect.

## How it is protected

**Between projects**

- Every project has its own database and five Postgres login roles that can only connect to that database.
- SQL and functions of a project run with the rights of the project only. The system role, which owns users, keys and the memory of agents, uses built-in functions alone and never queries a table of the project, not even to count its rows; [a test](tests/boundary.test.mjs) tries the known ways around that.
- Every project has its own signing key and API keys. A key or session of one project does not work in another.

**Between the people of an app**

- Requests run in Postgres as the role of the caller, so row level security decides what they see. It is turned on for every new table in `public`; without a policy nobody sees a row.
- The secret key bypasses row level security and is refused when it comes from a browser.
- Passwords are stored with bcrypt, keys and tokens only as SHA-256 hashes. Refresh tokens can be used once; if an old one comes back, the session ends.
- Failed sign-ins and emails are limited per address and per visitor. Password reset, email links and failed sign-ins do not reveal whether an email address has an account; sign-up can, as in Supabase.

**Panel and management API**

- The people who use your app can add an authenticator app too. Its secret is encrypted, a code works once, and after 5 wrong codes in a row it is blocked for 15 minutes or longer, whatever address they come from. Your row policies decide [what needs the second step](docs/sign-in.md#second-step-with-an-authenticator-app).
- Two-step sign-in to the panel with an authenticator app and recovery codes. After 5 wrong attempts from one address there is a pause of 15 minutes. Sessions end after 12 hours, and at once when the password changes.
- Team members get a role per project. Agent keys get single permissions, can be limited to one project and to an expiry date, and can never manage the server or the team, or delete a project for good.
- Access can be limited to IP addresses, or to the inside of the server, separately for the panel and the app API.
- A strict content security policy; the panel loads nothing from other servers.
- Changes are written to an activity log.
- A server without an administrator can only be set up with a code from its log, so a stranger who finds it first cannot take it over.

**Documents and the memory of agents**

- A search runs with the rights of the person who asks; row policies apply inside it.
- Texts go to an AI provider only after somebody has set one for the project, and never with Ollama on your own server.
- The memory of agents is closed to the SQL editor, to API keys and to other project roles. Seeing that of others needs a permission that agents cannot get, and every look is logged; members of the team see who looked at theirs. See [docs/memory.md](docs/memory.md#review-in-a-team).

**Server**

- The database port is not published. The Postgres superuser can only be reached from inside the database container.
- The app container runs without root rights, with a read-only file system and without Linux capabilities.
- Webhooks, email servers, sign-in providers and AI providers cannot be used to reach private networks, except for the hosts the administrator of the server allows.
- BaseHive has no access to Docker. To install an update it names a version number; a tool of your choice does the rest. The key for that tool should be able to start deployments and nothing else.
- Stored credentials (email password, client secrets, keys of AI providers, of the backup bucket, of the tool that installs updates, of connected apps) are encrypted with keys derived from `BASEHIVE_SECRET`.

## What it does not protect against

- **The administrator of the server.** Whoever can read `.env` or use Docker on the machine can read everything.
- **One project slowing down the others.** All projects share one Postgres server, its memory and its processor.
- **Instructions hidden in data.** A document, a row or a memory can contain sentences that try to steer an AI agent. Give agents small permissions, and do not let them act on text from strangers without a person looking.
- **A taken-over release.** Automatic updates run whatever this project publishes. If you want to look first, leave them off; they are off by default.
- **Plain HTTP.** Without HTTPS passwords and keys can be read on the way.
- **Backups on the server** are not encrypted. Copies in a bucket are, unless you turn it off.

## Before you use it for real

1. Use HTTPS: `--domain` in the installer, or your own reverse proxy or tunnel. Do not leave port 8000 open to the internet. A one-click installation opens it for the set-up: close it in the firewall of your provider once HTTPS works.
2. Turn on two-step sign-in for the root administrator and the team.
3. Limit access to the panel to the addresses that need it.
4. Fix everything the advisor of each project marks as critical.
5. Set up off-site backups, keep `BASEHIVE_SECRET` in another safe place, and try a restore.
6. Give each agent its own key, for one project, with only the permissions it needs.
