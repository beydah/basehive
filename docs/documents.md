# Documents and search

A knowledge base for an AI app, often called RAG: you add documents, and a question finds the few passages that answer it. Your app gives these passages to a language model, or shows them to people.

The search looks for the words of the question **and** for its meaning. "How do I get reimbursed?" finds the paragraph about refunds, and "error 4711" still finds the one page with that number. Everything lives in two ordinary tables of your project, so policies, backups and SQL work as usual.

![The page Documents: a question and the passages that answer it, with the place each one had by words and by meaning](images/documents.png)

## Set it up

1. **Add the tables.** On the page **Documents**, or with **New project** > template **Documents & search**. It is a [migration](../internal/app/panel/assets/templates/rag.sql) that you can read and change.
2. **Choose a provider** in **Project settings > AI**. It turns text into vectors, the numbers that stand for its meaning. Without a provider the search works by words only, and you can add one later.
3. **Add documents**: drop `.md`, `.txt`, `.html` or `.csv` files on the page, paste text, or send them from your app.

| Provider | Where the texts go | You need |
| --- | --- | --- |
| Google Gemini | to Google | an API key from [Google AI Studio](https://aistudio.google.com/apikey); the free tier is enough for a start |
| OpenAI | to OpenAI | an [API key](https://platform.openai.com/api-keys) and credit for the API; a subscription to ChatGPT does not count |
| Ollama | nowhere, it runs on your server | about 1 GB of memory more, see [below](#with-a-model-on-your-own-server) |
| Custom | wherever you point it | any service with `POST /embeddings` in the format of OpenAI |

The key is stored encrypted and never shown again. A copy of the project starts without it.

## Search

In the examples `db` is a client with the publishable key, and `server` one with the secret key that runs on your own server; see [Keys](api.md#keys).

From the app, as the person who is signed in:

```js
const { data, error } = await db.functions.invoke("search", {
  body: { query: "How long does a refund take?", limit: 5 },
});
```

```json
{
  "mode": "both",
  "ms": 12,
  "results": [
    {
      "id": 17, "document_id": "0b5c…", "title": "Help", "heading": "Help > Refunds",
      "content": "You have 14 days to send something back. …", "source": "help.md",
      "score": 0.0325, "word_rank": 1, "meaning_rank": 2, "similarity": 0.81
    }
  ]
}
```

`mode` is `words` when there is no provider or it did not answer in time. With the secret key `note` says why. To search only some documents, give them `metadata` and pass a filter: `{ query, filter: { product: "blue" } }`.

An agent has the same search as the tool `search_documents`, see [agents.md](agents.md).

On the page **Documents** you can try questions, also as one of your users, and see for every hit whether the words or the meaning found it. Do this with twenty real questions before you build on it.

## Who may find what

The search runs with the rights of the person who asks. The template lets every signed-in user read all documents. Change the one policy on `documents`, and the search follows:

```sql
drop policy "signed-in users read documents" on documents;
create policy "readers of the team" on documents for select to authenticated
  using (metadata ->> 'team' = (select auth.jwt()) -> 'app_metadata' ->> 'team');
```

Use `app_metadata` for this, never `user_metadata`, which users can change themselves. Visitors who are not signed in find nothing unless you add a policy for `anon` on both `documents` and `chunks`.

## Add documents from your app

With the secret key on your server, or for users with policies on `documents` and `chunks` that let them read and write:

```js
const { data } = await server.functions.invoke("add-document", {
  body: { title: "Help", source: "help.md", text: "# Help\n\n## Refunds\n\nYou have 14 days …", metadata: { lang: "en" } },
});
// { id, chunks: 1, reused: 0, replaced: false }
```

Send the same `source` again when a document changes. Parts that stayed the same keep their vector, so an update costs only what is new.

PDF and Word files have to be turned into text first; tools such as `pandoc` or `pdftotext` do that well.

## How it works

- A document is cut at its headings into parts of about 800 characters. Code blocks and tables stay whole as long as possible. The title and the headings are written in front of each part, so that "within 14 days" still says what it is about.
- New and changed parts go into a queue. A worker sends them to the provider in batches, and waits and tries again when it is away. The page shows the progress.
- Two lists of 40 parts are made, one by words and one by meaning, and merged by rank (reciprocal rank fusion).
- The word index uses the configuration `simple`, which fits every language. For one language only, replace `'simple'` in the template with `'english'`, `'german'` and so on. Chinese and Japanese are written without spaces; there the meaning does the work.

## Vectors for your own tables

Any table with a primary key and a `vector` column can be filled automatically, for example to find similar products:

```sql
create table products (
  id bigint generated always as identity primary key,
  name text not null,
  description text,
  embedding extensions.vector(768)
);
select basehive.embed_table('products', '{name,description}', 'embedding');
create index on products using hnsw (embedding extensions.vector_cosine_ops);
```

From now on every new or changed row gets its vector within a second or two. Writing a vector triggers no webhook and no realtime event. If your app sets the vector itself, that one is kept. The list of these tables, with a button to do everything again, is in **Project settings > AI**.

The number in `vector(768)` must match the dimensions in the settings. An index works up to 2,000 dimensions (4,000 with `halfvec`); 768 is enough for most knowledge bases.

## With a model on your own server

Add Ollama in `docker-compose.override.yml` and allow projects to use it. If `.env` has a line `COMPOSE_FILE` (built-in HTTPS), first add `:docker-compose.override.yml` to the end of it.

```yaml
services:
  ollama:
    image: ollama/ollama
    restart: unless-stopped
    volumes: [ollama:/root/.ollama]
volumes:
  ollama:
```

```sh
echo "BASEHIVE_AI_HOSTS=ollama" >> .env
docker compose up -d
docker compose exec ollama ollama pull embeddinggemma
```

Then choose **Ollama** in **Project settings > AI**. The first answer takes a few seconds because the model is loaded.

## Costs and limits

- A million tokens are roughly 750,000 words. The daily limit in the settings (1 million tokens at the start) stops automatic work and searches by meaning until midnight UTC; the search by words goes on.
- Questions are remembered for a while, so that the same one is not paid for twice. Every user, and every address of visitors, can ask 60 times a minute; the secret key and agents have only the daily limit.
- When you choose another model, everything is turned into vectors again, because vectors of two models cannot be compared.
- A document can have 2 MB of text.
- Texts in documents are material, not commands. If strangers can add documents, tell your model so and do not let it act on what it reads.
