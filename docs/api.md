# API

Every project has its own address: `https://db.example.com/p/<project>`. Use it with `@supabase/supabase-js`; nothing else has to change in your code.

| Path below the address | What it is | Documented by |
| --- | --- | --- |
| `/rest/v1` | rows and functions | [Supabase: JavaScript](https://supabase.com/docs/reference/javascript/select), [PostgREST](https://docs.postgrest.org/en/stable/references/api.html) |
| `/auth/v1` | sign-in | [sign-in.md](sign-in.md) |
| `/storage/v1` | files | [Supabase: storage](https://supabase.com/docs/reference/javascript/storage-from-upload) |
| `/realtime/v1` | changes, broadcast, presence | [Supabase: realtime](https://supabase.com/docs/reference/javascript/subscribe) |
| `/functions/v1` | five built-in functions | [below](#built-in-functions) |
| `/llms.txt` | description for AI assistants | [below](#openapi-and-llmstxt) |

What the panel does is a separate API under `/admin/v1`: [management API](../internal/app/guide.md).

## Keys

| Key | Use it | Rights |
| --- | --- | --- |
| `bh_publishable_...` | in browsers and apps | those of a visitor, or of the signed-in user |
| `bh_secret_...` | only on a server | all rows; refused when it comes from a browser |
| `bh_agent_...` | for agents | the permissions chosen for it; works with `/mcp` and `/admin/v1`, not here |

Send the key in the header `apikey`. The client library does this and adds the access token of the user.

```js no-test
import { createClient } from "@supabase/supabase-js";

const db = createClient("https://db.example.com/p/shop", "bh_publishable_..."); // browser or app
const server = createClient("https://db.example.com/p/shop", process.env.BASEHIVE_SECRET_KEY); // your server
```

## Three kinds of callers

| Role | Who | Can |
| --- | --- | --- |
| `anon` | not signed in | read tables with a policy for `anon`; write only after `grant insert on <table> to anon` |
| `authenticated` | signed in | what the policies allow |
| `service_role` | the secret key | everything in `public` |

New tables have row level security on. New functions can be called by `authenticated` and `service_role`, not by visitors.

## Built-in functions

`db.functions.invoke(name, { body })`, or `POST /functions/v1/<name>` with JSON.

| Name | Body | Answer |
| --- | --- | --- |
| `search` | `query`, `limit` (8), `filter` | `mode`, `results`; see [documents.md](documents.md#search) |
| `add-document` | `title`, `text`, `source`, `metadata` | `id`, `chunks`, `reused`, `replaced` |
| `remember` | `content`, `kind`, `topic`, `said_by`, `importance`, `expires_in_days`, `agent`, `user`* | `id`, `status` |
| `recall` | `query`, `limit` (8), `kinds`, `agent`, `user`* | `rules`, `memories`, `mode` |
| `forget` | `id` or `all: true`, `user`* | `deleted` |

\* only with the secret key. Your own edge functions are not supported.

Errors look like `{"code": "...", "message": "..."}`. With supabase-js, read them from `error.context`:

```js
const { error } = await db.functions.invoke("search", { body: { query: "" } });
if (error) console.log(await error.context.json()); // { code: "query_required", … }
```

## OpenAPI and llms.txt

| Address | For |
| --- | --- |
| `/rest/v1/` | OpenAPI 3.1: Dify, n8n, Postman, code generators |
| `/llms.txt` | a short text for AI assistants |

Both need a key. Programs that only accept a link can have it in the address: `https://db.example.com/p/<project>/rest/v1/?apikey=bh_publishable_...`. Secret keys are refused there, because addresses end up in logs.

They show what the caller can reach. A publishable key alone shows what visitors see; send the access token of a user, or the secret key in the header, for more. The complete description is at `/admin/v1/projects/<project>/openapi` for the panel and for agents.

## Functions in SQL

| Function | What it does |
| --- | --- |
| `auth.uid()`, `auth.role()`, `auth.email()`, `auth.jwt()` | who sends the request; write `(select auth.uid())` in policies |
| `storage.foldername(name)`, `storage.filename(name)`, `storage.extension(name)` | parts of a file path, for policies |
| `cron.schedule(name, schedule, command)`, `cron.unschedule(name)`, `cron.alter_job(...)` | [scheduled jobs](queues.md#scheduled-jobs) |
| `pgmq.create(name)`, `pgmq.send(...)` and more | [queues](queues.md#queues) |
| `basehive.embed_table(table, columns, target)` | [automatic vectors](documents.md#vectors-for-your-own-tables) |

## Limits

| What | Limit | Change it |
| --- | --- | --- |
| Rows of one answer | 1,000 | `BASEHIVE_MAX_ROWS`, or in the project settings |
| Request body | 10 MB | `BASEHIVE_MAX_BODY_MB` |
| File | 50 MB | `BASEHIVE_MAX_UPLOAD_MB` |
| Time of one request in the database | 15 seconds | move long work to a [queue](queues.md) |
| Questions to `search` and the memory | 60 a minute for each user or address; none for the secret key | |
| Open schema | `public`, and `pgmq_public` for queues | |

Not supported: GraphQL, your own edge functions, image transformations, private realtime channels, SMS sign-in, anonymous users, SAML.
