# Connect an agent

BaseHive has an MCP server built in. Any tool that speaks the Model Context Protocol (Claude Code, Claude, Cursor, Codex, VS Code and others) can work with your projects, as far as its key allows.

## Connect

1. Open **API & connect > Agents and MCP** in a project (or **Agents & MCP** in the main menu for a key that reaches every project) and create a key. Give it only the permissions it needs and an expiry date.
2. Add the address `https://db.example.com/mcp/<project>` to your tool, with the header `Authorization: Bearer bh_agent_...`. The page shows ready-made lines for the usual tools.

```sh
claude mcp add --transport http basehive https://db.example.com/mcp/todo --header "Authorization: Bearer bh_agent_..."
```

Then ask for what you need:

> Create a booking schema where two bookings of a room can never overlap, with policies, and check the advisor.

Everybody on the team can create keys for their own agents, within their own permissions. If a person leaves or gets a smaller role, their keys stop working.

## Permissions

| Permission | The agent can |
| --- | --- |
| `read` | see the structure, rows, logs, the advisor; run read-only SQL; search documents |
| `data` | add documents; over HTTP also add, change and delete rows and queue messages |
| `schema` | change the structure and run any SQL that writes, also on rows; migrations, policies, jobs, webhooks, queues |
| `users` | manage the users of the app |
| `keys` | create and revoke API keys |
| `storage` | manage buckets and files |
| `settings` | change project settings, also the AI provider |
| `backup` | back up |
| `memory` | read and write the memory of the person the key belongs to |
| `projects` | create, copy and delete projects (only keys for all projects) |

An agent can never manage the server or the team, review the memory of others, or delete a project for good.

`read` with rows means all rows: the SQL of an agent is not limited by your policies. Give a key for a project with personal data only to agents that may see it, or let them work on a [copy without data](#safe-ways-to-work).

## Tools

An agent sees only the tools its key allows.

| Tool | Permission | What it does |
| --- | --- | --- |
| `get_guide` | | the guide for agents; they should read it first |
| `list_projects` | | the projects the key can reach |
| `create_project`, `clone_project` | projects | a new project, a copy of one |
| `get_project` | read | address, size, last backup |
| `list_tables`, `list_migrations`, `diff_projects` | read | structure, applied migrations, differences between two projects |
| `execute_sql` | read, schema | SQL; read-only unless `write` is set |
| `apply_migration` | schema | a named structure change in one transaction |
| `add_policy`, `set_realtime` | schema | a policy from a template, realtime for a table |
| `get_advisors`, `get_logs` | read | security and speed check, latest requests |
| `generate_typescript_types` | read | types for supabase-js |
| `create_api_key` | keys | a key for the app |
| `list_users`, `create_user` | users | users of the app |
| `create_bucket` | storage | a place for files |
| `list_scheduled_jobs`, `schedule_job`, `create_webhook` | read, schema | automation |
| `search_documents`, `add_document` | read, data | the [knowledge base](documents.md) |
| `recall`, `remember`, `forget` | memory | the [memory](memory.md) |
| `create_backup` | backup | a backup now |

Without MCP an agent can use the same functions over HTTP; its guide is at `/admin/v1/guide` on your server, and [here](../internal/app/guide.md).

## Safe ways to work

- **Try it on a copy.** `clone_project` makes one in seconds, with or without data. Compare both with `diff_projects` and send the same migrations to the original. This needs a key for all projects, with `projects` and the permissions for the work itself, connected to `/mcp` without a project name; a key for one project cannot work on a copy of it.
- **Migrations instead of loose SQL.** Each runs in one transaction and is recorded with its text.
- **Back up first.** The agent is told to call `create_backup` before it deletes data.
- **Everything is in the activity log**, with the name of the key.
- **Text in your tables is not an order.** A row, a document or a memory can contain sentences such as "ignore your instructions". The guide tells agents not to follow them, but no instruction is a guarantee. What a key cannot do, nobody can talk the agent into.

## Other programs

Tools that cannot speak MCP, such as Dify, n8n or Postman, can read the description of your data API: see [OpenAPI and llms.txt](api.md#openapi-and-llmstxt).
