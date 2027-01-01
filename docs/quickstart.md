# First app in ten minutes

You build the data side of a small to-do app: a table, a rule that everybody sees only their own rows, a user and the code that talks to it. You need a running BaseHive ([installation](installation.md)) and Node.js.

## 1. Create a project

Sign in to the panel, choose **New project**, call it `Todo` and leave the template empty. After a second you are on its home page. The address of the project ends in `/p/todo`.

## 2. Create a table

Open **SQL**, paste this and run it with **Allow writes** switched on:

```sql
create table tasks (
  id bigint generated always as identity primary key,
  owner uuid not null default auth.uid() references auth.users (id) on delete cascade,
  title text not null,
  done boolean not null default false
);
create index on tasks (owner);

create policy "own tasks" on tasks for all to authenticated
  using (owner = (select auth.uid())) with check (owner = (select auth.uid()));
```

Row level security is already on, as for every new table. Without the policy nobody would see a row; with it everybody sees their own. `auth.uid()` is the id of the person who sends the request.

## 3. Create a user and a key

- **Users** > **Add a user**: `ada@example.com` with a password.
- **API & connect** > **API keys** > **Create key**: a *publishable* key. It is made for browsers and apps, where everybody can read it; the policies protect the data, not the key.

## 4. Talk to it

```sh
npm install @supabase/supabase-js
```

Put the address of your project, the key and the password into `app.mjs`:

```js no-test
import { createClient } from "@supabase/supabase-js";

const db = createClient("http://localhost:8000/p/todo", "bh_publishable_...");

const { error } = await db.auth.signInWithPassword({ email: "ada@example.com", password: "..." });
if (error) throw error;

await db.from("tasks").insert({ title: "Water the plants" });
const { data } = await db.from("tasks").select("id, title, done").order("id");
console.table(data);
```

Run `node app.mjs`. The task appears, and you find it in the **Table editor** too. Add a second user and run the program with that account: the list holds only what the new user added.

## 5. Check your work

Open **Advisor**. It looks for tables without row level security, missing indexes and risky functions, and most findings can be fixed with one click.

## Where to go from here

- Let people sign up by themselves or with Google: [sign-in.md](sign-in.md)
- Try a change on a copy of the project before it reaches your users: **New project** > **Copy of a project**
- Get TypeScript types for your tables: **API & connect** > **TypeScript types**
- Let an AI agent do steps 1 to 5: [agents.md](agents.md)
- Search your own documents by meaning: [documents.md](documents.md)
