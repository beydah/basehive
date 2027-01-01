# Moving from Supabase

BaseHive can copy the database of a Supabase project into a new project. The source is only read; nothing changes there.

## Before you start

- The source must run Postgres 17 or older.
- You need its database password.
- Pause writes in your app while you move, or plan a second run: rows that arrive during the copy may be missing.

## Steps

1. In the Supabase dashboard press **Connect** and copy the address of the **Session pooler** (port 5432). Replace `[YOUR-PASSWORD]` with the database password. The transaction pooler (port 6543) does not work for this.
2. In BaseHive choose **New project > Move from Supabase** and paste the address. It is used once and not stored.
3. Follow the steps on the screen. Lines that start with "Warning" name what could not be moved. At the end the row counts of both sides are compared.
4. Open the **Advisor** of the new project and fix what it finds.
5. Set up [sign-in and email](sign-in.md), if people sign up themselves or use Google or GitHub.
6. Create keys under **API & connect** and change two values in your app:

```sh
NEXT_PUBLIC_SUPABASE_URL=https://db.example.com/p/shop
NEXT_PUBLIC_SUPABASE_ANON_KEY=bh_publishable_...
```

An agent key with the permission `projects` can do the same through the API:

```sh
curl -X POST https://db.example.com/admin/v1/projects \
  -H "Authorization: Bearer $BASEHIVE_AGENT_KEY" \
  -d '{"name": "Shop", "ref": "shop",
       "source": {"kind": "supabase", "database": "postgresql://postgres.xxxx:PASSWORD@aws-0-eu-central-1.pooler.supabase.com:5432/postgres"}}'
```

The answer comes after 60 seconds at the latest and contains a job. If it is not done yet, follow it at `GET /admin/v1/jobs/<id>`.

## What is moved

- Users with their ids, passwords, metadata, blocks and authenticator apps (the second step at sign-in), if Supabase stored their secrets unencrypted. Users that were deleted at the source arrive blocked and without an email address, because rows may refer to them.
- Everything in the schema `public`: tables, rows, views, functions, triggers, types, indexes, row policies, and who may read which column or call which function.
- Extensions that BaseHive has.
- The list of tables with realtime turned on.
- Storage buckets with their limits, without the files.

## What is not moved

The steps on the screen name the triggers, jobs, file policies, Vault secrets, other schemas and second steps that they found at the source.

| Not moved | What to do |
| --- | --- |
| Files in Storage | copy them with the script below |
| Addresses of files that your app saved in its tables | they still point to the old server. Replace the beginning, for example `update products set image = replace(image, 'https://<old project>.supabase.co/storage/v1/', 'https://db.example.com/p/shop/storage/v1/')`. Signed links have to be made again |
| Policies on `storage.objects` | write them again in the new project |
| Links to Google and GitHub accounts | nothing: at the next sign-in the account is found by its verified email address |
| Open sessions | people sign in once more |
| Second steps at sign-in (MFA) with a phone number or a passkey, and authenticator apps with an encrypted secret | The password alone is enough for these people until they set up an authenticator app. The steps on the screen say how many there are |
| Write access for visitors who are not signed in | they can only read here; if your app needs more, such as a contact form, run `grant insert on <table> to anon` next to its policy |
| API keys | create new ones |
| Triggers on `auth.users` | not possible in BaseHive; let the code that creates the user add the profile row |
| Edge Functions | run them elsewhere, for example next to your app |
| `cron.schedule` jobs | add them under **Database > Scheduled jobs** |
| Vault secrets and calls through `pg_net` | functions that use them are copied but fail when they run; use **Database > Webhooks** instead |
| Schemas other than `public` | only `public` is reachable through the API |

If a table uses an extension that BaseHive does not have, the move stops with a message. The new project can then be deleted and the source is untouched.

See also "Differences from Supabase" at the end of the [guide](../internal/app/guide.md).

## Copying the files

Run this once with Node.js 22 or later, after `npm install @supabase/supabase-js`. It uses the secret keys of both sides, so run it on your own computer or server, never in a browser.

```js
// node copy-files.mjs
import { createClient } from "@supabase/supabase-js";

const options = { auth: { persistSession: false } };
const from = createClient(process.env.FROM_URL, process.env.FROM_KEY, options); // Supabase, service role key
const to = createClient(process.env.TO_URL, process.env.TO_KEY, options); // BaseHive, secret key

const check = ({ data, error }) => {
  if (error) throw error;
  return data;
};
async function copy(bucket, folder = "") {
  for (let offset = 0; ; offset += 100) {
    const list = check(await from.storage.from(bucket).list(folder, { limit: 100, offset }));
    for (const x of list) {
      const path = folder ? `${folder}/${x.name}` : x.name;
      if (!x.id) {
        await copy(bucket, path); // a folder
        continue;
      }
      const file = check(await from.storage.from(bucket).download(path));
      check(await to.storage.from(bucket).upload(path, file, { contentType: x.metadata?.mimetype, upsert: true }));
      console.log(`${bucket}/${path}`);
    }
    if (list.length < 100) return;
  }
}
for (const { id } of check(await from.storage.listBuckets())) await copy(id);
```

Files larger than `BASEHIVE_MAX_UPLOAD_MB` are refused; raise it before you start.

## From a self-hosted Supabase

Imports are only allowed from the hosts in `BASEHIVE_IMPORT_HOSTS`. Add yours in `.env` and run `docker compose up -d`:

```sh
BASEHIVE_IMPORT_HOSTS=.supabase.co,.supabase.com,supabase-db.example.com
```

The connection must be encrypted. The only exception is a source with an internal name, such as a container in the same Docker network: there `?sslmode=disable` at the end of the address is respected.
