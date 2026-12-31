# Third-party software

BaseHive itself is MIT licensed. It contains or ships with the following open source parts:

| Part | Where | License |
| --- | --- | --- |
| Go standard library, golang.org/x | binary | BSD-3-Clause, see `LICENSES/go.txt` |
| [jackc/pgx](https://github.com/jackc/pgx), pgpassfile, pgservicefile, puddle | binary | MIT, see `LICENSES/pgx.txt` |
| [coder/websocket](https://github.com/coder/websocket) | binary | ISC, see `LICENSES/websocket.txt` |
| [supabase/index_advisor](https://github.com/supabase/index_advisor) (modified copy) | `db/index_advisor.sql` | PostgreSQL, see `LICENSES/index_advisor.txt` |
| [Geist](https://github.com/vercel/geist-font) typeface | panel | SIL OFL 1.1, see `LICENSES/geist-font.txt` |
| [Lucide](https://lucide.dev) icons | panel | ISC, see `LICENSES/lucide.txt` |
| [PostgreSQL](https://www.postgresql.org), [pgvector](https://github.com/pgvector/pgvector), [HypoPG](https://github.com/HypoPG/hypopg) | database image; the PostgreSQL client tools also in the app image | PostgreSQL |
| [cloudflared](https://github.com/cloudflare/cloudflared), unmodified | app image | Apache-2.0, see `LICENSES/apache-2.0.txt` |

No code was copied from PostgREST, GoTrue, Supabase Storage or Supabase Realtime. BaseHive reimplements the behavior
their public clients expect.

BaseHive is an independent project. It is not affiliated with or endorsed by Supabase or the PostgreSQL project.
