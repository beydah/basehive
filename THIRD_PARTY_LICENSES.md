# Third-party software

BaseHive itself is MIT licensed. It contains or ships with the following open source parts:

| Part | Where | License |
| --- | --- | --- |
| Go standard library, [golang.org/x/crypto](https://pkg.go.dev/golang.org/x/crypto), x/sync, x/text | binary | BSD-3-Clause, see `LICENSES/go.txt` |
| [jackc/pgx](https://github.com/jackc/pgx), pgpassfile, pgservicefile, puddle | binary | MIT, see `LICENSES/pgx.txt` |
| [Geist](https://github.com/vercel/geist-font) typeface | panel | SIL OFL 1.1, see `LICENSES/geist-font.txt` |
| [PostgreSQL](https://www.postgresql.org), [pgvector](https://github.com/pgvector/pgvector) | database image; the PostgreSQL client tools also in the app image | PostgreSQL |

The images are built on [Debian](https://www.debian.org) (database) and [Alpine Linux](https://alpinelinux.org) (app); their packages keep their own licenses.

No code was copied from PostgREST, GoTrue, Supabase Storage, Supabase Realtime, pgmq or pg_cron. BaseHive reimplements the behavior
their public clients expect.

BaseHive is an independent project. It is not affiliated with or endorsed by Supabase or the PostgreSQL project.
