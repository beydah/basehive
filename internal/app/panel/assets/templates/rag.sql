-- Documents & search: a knowledge base that is searched by words and by meaning at the same time.
-- Fill it on the Documents page, with db.functions.invoke("add-document") or as an agent. The vectors come from the
-- provider in Project settings > AI; without one the search works by words only.
create table public.documents (
  id uuid primary key default gen_random_uuid(),
  title text not null,
  source text unique,                         -- where it comes from; adding the same source again replaces the document
  metadata jsonb not null default '{}',       -- for the filter of the search, for example {"product": "blue"}
  characters int not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create table public.chunks (
  id bigint generated always as identity primary key,
  document_id uuid not null references public.documents (id) on delete cascade,
  position int not null,
  heading text not null default '',           -- title and headings above the text: a part explains itself
  content text not null,
  embedding extensions.vector(768),           -- must fit the model; change the number here and in the function below
  -- 'simple' fits every language; 'english', 'german', 'turkish' ... also know endings and filler words
  fts tsvector generated always as (setweight(to_tsvector('simple', heading), 'A') || to_tsvector('simple', content)) stored,
  unique (document_id, position)
);
create index chunks_embedding_idx on public.chunks using hnsw (embedding extensions.vector_cosine_ops);
create index chunks_fts_idx on public.chunks using gin (fts);
create index documents_metadata_idx on public.documents using gin (metadata jsonb_path_ops);

-- Who may read decides what the search finds: the policies apply inside the search.
-- Only the secret key and the panel write, because there is no policy for it.
create policy "signed-in users read documents" on public.documents for select to authenticated using (true);
create policy "signed-in users read chunks" on public.chunks for select to authenticated
  using (exists (select 1 from public.documents d where d.id = document_id));

-- Two lists, by words and by meaning, merged by rank (reciprocal rank fusion): their scores cannot be compared, their order can.
create function public.search_documents(query_text text, query_embedding extensions.vector(768) default null, match_count int default 8, filter jsonb default '{}')
returns table (id bigint, document_id uuid, title text, heading text, content text, source text, score double precision, word_rank int, meaning_rank int, similarity double precision)
language sql stable set search_path = public, extensions
as $$
  with words as (
    -- any of the words, long ones without their ending: "refunds" also finds "refund"
    select string_agg(quote_literal(case when length(w) > 5 then left(w, length(w) - 2) else w end) || case when length(w) > 3 then ':*' else '' end, ' | ')::tsquery as q
    from (select distinct w from regexp_split_to_table(lower(left(query_text, 2000)), '[^[:alnum:]]+') w where length(w) > 1 limit 32) x
  ), by_word as (
    select c.id, row_number() over (order by ts_rank(c.fts, words.q, 1) desc, c.id)::int as r
    from words, public.chunks c join public.documents d on d.id = c.document_id
    where c.fts @@ words.q and d.metadata @> filter order by r limit 40
  ), nearest as (
    select c.id, c.embedding <=> query_embedding as distance
    from public.chunks c join public.documents d on d.id = c.document_id
    where query_embedding is not null and c.embedding is not null and d.metadata @> filter order by c.embedding <=> query_embedding limit 40
  ), by_meaning as (
    select n.id, n.distance, row_number() over (order by n.distance, n.id)::int as r from nearest n
  )
  select c.id, c.document_id, d.title, c.heading, c.content, d.source,
    (coalesce(1.0 / (60 + w.r), 0) + coalesce(1.0 / (60 + m.r), 0))::double precision, w.r, m.r, 1 - m.distance
  from by_word w full join by_meaning m on m.id = w.id
    join public.chunks c on c.id = coalesce(w.id, m.id) join public.documents d on d.id = c.document_id
  order by 7 desc, c.id limit least(greatest(match_count, 1), 50)
$$;

-- From now on new and changed parts get their vector on their own
select basehive.embed_table('chunks', '{heading,content}', 'embedding');
