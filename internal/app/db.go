package app

import (
	"context"
	"crypto/sha256"
	"embed"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/beydah/basehive/internal/rest"
)

//go:embed migrations/*.sql
var migrationFS embed.FS

//go:embed schema.sql
var schemaSQL string

type DB struct {
	Sys    *pgxpool.Pool // only the auth/storage/realtime/basehive schemas
	API    *pgxpool.Pool // authenticator: switches to the role of the client on every request
	Admin  *pgxpool.Pool // basehive_admin: SQL from the panel and agents
	Reader *pgxpool.Pool // read-only SQL
	Remove *pgxpool.Pool // basehive_remover: deletes users, which runs triggers and cascades on tables of the project
	cache  atomic.Pointer[rest.Cache]
	reload sync.Mutex
	gen    atomic.Int64
	slots  chan struct{}
}

func pool(ctx context.Context, dsn string, max int32, idle time.Duration, reset bool) (*pgxpool.Pool, error) {
	pc, err := pgxpool.ParseConfig(dsn)
	if err != nil {
		return nil, errors.New("could not parse the database address")
	}
	pc.MaxConns, pc.MinConns, pc.MaxConnIdleTime, pc.MaxConnLifetime = max, 0, idle, 30*time.Minute
	if reset {
		// User SQL can leave traces in the connection (SET, temporary tables, an open transaction): it is closed instead of being reused.
		pc.AfterRelease = func(*pgx.Conn) bool { return false }
	}
	return pgxpool.NewWithConfig(ctx, pc)
}

func OpenDB(ctx context.Context, c *Config) (*DB, error) {
	d := &DB{}
	var err error
	for _, x := range []struct {
		p     **pgxpool.Pool
		kind  string
		max   int32
		idle  time.Duration
		reset bool
	}{
		{&d.Sys, "system", 4, time.Minute, false}, {&d.API, "api", 10, time.Minute, false},
		{&d.Admin, "admin", 3, 30 * time.Second, true}, {&d.Reader, "reader", 2, 30 * time.Second, true}, {&d.Remove, "remover", 2, 30 * time.Second, true},
	} {
		if *x.p, err = pool(context.WithoutCancel(ctx), c.dsn(x.kind), x.max, x.idle, x.reset); err != nil {
			d.Close()
			return nil, err
		}
	}
	if err := migrate(ctx, d.Sys, migrationFS, "migrations/*.sql", "basehive.system_migrations"); err != nil {
		d.Close()
		return nil, err
	}
	return d, nil
}

func (d *DB) Close() {
	for _, p := range []*pgxpool.Pool{d.API, d.Admin, d.Reader, d.Remove, d.Sys} {
		if p != nil {
			p.Close()
		}
	}
}

// hideDSN drops text that may contain a password from a connection error.
func hideDSN(err error) error {
	var pe *pgconn.PgError
	if errors.As(err, &pe) {
		return errors.New(pe.Code + " " + pe.Message)
	}
	return errors.New("the server did not answer")
}

// migrate applies missing embedded migrations in order, each in its own transaction.
func migrate(ctx context.Context, p *pgxpool.Pool, files embed.FS, glob, table string) error {
	if _, err := p.Exec(ctx, `create table if not exists `+table+` (name text primary key, sum text not null, at timestamptz not null default now())`); err != nil {
		return err
	}
	names, _ := fs.Glob(files, glob)
	for _, n := range names {
		body, _ := files.ReadFile(n)
		sum := fmt.Sprintf("%x", sha256.Sum256(body))
		err := pgx.BeginFunc(ctx, p, func(tx pgx.Tx) error {
			if _, err := tx.Exec(ctx, "select pg_advisory_xact_lock(727274)"); err != nil {
				return err
			}
			var old string
			err := tx.QueryRow(ctx, "select sum from "+table+" where name = $1", n).Scan(&old)
			if err == nil {
				if old != sum {
					slog.Warn("an applied system migration was changed", "file", n)
				}
				return nil
			}
			if !errors.Is(err, pgx.ErrNoRows) {
				return err
			}
			if _, err := tx.Conn().PgConn().Exec(ctx, string(body)).ReadAll(); err != nil {
				return fmt.Errorf("%s: %w", n, err)
			}
			slog.Info("system migration applied", "file", n)
			_, err = tx.Exec(ctx, "insert into "+table+"(name, sum) values ($1, $2)", n, sum)
			return err
		})
		if err != nil {
			return err
		}
	}
	return nil
}

func (d *DB) Cache() *rest.Cache { return d.cache.Load() }

// Reload reads the schema cache and matches the realtime triggers with the publication.
func (d *DB) Reload(ctx context.Context) error {
	d.reload.Lock()
	defer d.reload.Unlock()
	if err := d.syncRealtime(ctx); err != nil {
		slog.Warn("realtime triggers could not be synced", "error", err)
	}
	var raw []byte
	if err := d.Sys.QueryRow(ctx, schemaSQL, []string{"public", "pgmq_public"}).Scan(&raw); err != nil {
		return err
	}
	var s struct {
		Tables []rest.Table `json:"tables"`
		FKs    []rest.FK    `json:"fks"`
		Funcs  []rest.Func  `json:"funcs"`
	}
	if err := json.Unmarshal(raw, &s); err != nil {
		return err
	}
	d.cache.Store(rest.NewCache(s.Tables, s.FKs, s.Funcs))
	d.gen.Add(1)
	return nil
}

// syncRealtime puts a trigger on every table in the supabase_realtime publication and removes it from the ones that left.
// The project does that, not the system role: creating a trigger runs functions in the key of a partitioned table.
func (d *DB) syncRealtime(ctx context.Context) error {
	rows, err := d.Sys.Query(ctx, `
with want as (
  select c.oid, n.nspname s, c.relname t, (select array_agg(a.attname::text order by k.i) from pg_index i, unnest(i.indkey) with ordinality k(n, i)
      join pg_attribute a on a.attnum = k.n where i.indrelid = c.oid and i.indisprimary and a.attrelid = c.oid) pk
  from pg_publication_tables p join pg_namespace n on n.nspname = p.schemaname join pg_class c on c.relnamespace = n.oid and c.relname = p.tablename
  where p.pubname = 'supabase_realtime' and n.nspname = 'public' and c.relkind in ('r','p')
), have as (
  select g.tgrelid oid, n.nspname s, c.relname t from pg_trigger g join pg_class c on c.oid = g.tgrelid join pg_namespace n on n.oid = c.relnamespace
  where g.tgname = 'basehive_realtime' and not g.tgisinternal
)
select coalesce(w.s, h.s), coalesce(w.t, h.t), w.pk, h.oid is not null from want w full join have h on h.oid = w.oid
where (w.oid is null) or (h.oid is null and w.pk is not null)`)
	if err != nil {
		return err
	}
	type job struct {
		s, t string
		pk   []string
		have bool
	}
	jobs, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (j job, err error) {
		err = r.Scan(&j.s, &j.t, &j.pk, &j.have)
		return
	})
	if err != nil {
		return err
	}
	if len(jobs) > 0 { // long SQL may use up the connections: then the next change tries again
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, 10*time.Second)
		defer cancel()
	}
	for _, j := range jobs {
		tbl := rest.Ident(j.s) + "." + rest.Ident(j.t)
		q := "drop trigger if exists basehive_realtime on " + tbl
		if !j.have {
			args := make([]string, len(j.pk))
			for i, k := range j.pk {
				args[i] = "'" + strings.ReplaceAll(k, "'", "''") + "'"
			}
			q = "create trigger basehive_realtime after insert or update or delete on " + tbl + " for each row execute function realtime.notify(" + strings.Join(args, ", ") + ")"
		}
		if _, err := d.Admin.Exec(ctx, q); err != nil {
			return err
		}
	}
	return nil
}

// Listen receives schema, realtime, scheduled job, webhook and vector notifications over one connection.
func (d *DB) Listen(ctx context.Context, c *Config, onEvent func(channel string, payload []byte), onReset func()) {
	for ctx.Err() == nil {
		err := func() error {
			conn, err := pgx.Connect(ctx, c.dsn("system"))
			if err != nil {
				return hideDSN(err)
			}
			defer conn.Close(context.Background())
			if _, err := conn.Exec(ctx, "listen pgrst; listen basehive_rt; listen basehive_cron; listen basehive_hook; listen basehive_embed"); err != nil {
				return err
			}
			if err := d.Reload(ctx); err != nil {
				return err
			}
			onReset()
			var dirty bool
			for {
				w, cancel := ctx, func() {}
				if dirty {
					w, cancel = context.WithTimeout(ctx, 150*time.Millisecond) // several DDL statements in a row end up in one refresh
				}
				n, err := conn.WaitForNotification(w)
				cancel()
				if err != nil {
					if dirty && ctx.Err() == nil && errors.Is(err, context.DeadlineExceeded) {
						dirty = false
						if err := d.Reload(ctx); err != nil {
							slog.Error("could not read the schema", "error", err)
						}
						continue
					}
					return err
				}
				if n.Channel == "pgrst" {
					dirty = true
				} else {
					onEvent(n.Channel, []byte(n.Payload))
				}
			}
		}()
		if ctx.Err() == nil {
			slog.Warn("notification connection lost, reconnecting", "error", err)
			time.Sleep(2 * time.Second)
		}
	}
}

// Identity is who a request runs as in the database.
type Identity struct {
	Role    string // anon | authenticated | service_role
	Claims  string // JSON
	Sub     string
	Session string
	Exp     int64
}

type result struct {
	Body  []byte
	Rows  string
	Total string
}

// Exec runs one statement as the role of the client in its own transaction. Everything travels in a single round trip.
// with verify the transaction is committed only after the result was checked; an error rolls it back.
func (d *DB) Exec(ctx context.Context, id Identity, st *rest.Stmt, method, path string, verify func(*result) error) (*result, error) {
	aq, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	select { // limit on all connections: a busy project must not starve the others
	case d.slots <- struct{}{}:
		defer func() { <-d.slots }()
	case <-aq.Done():
		return nil, aq.Err()
	}
	conn, err := d.API.Acquire(aq)
	if err != nil {
		return nil, err
	}
	defer conn.Release()
	begin := "begin read only"
	if st.Write {
		begin = "begin"
	}
	pc := conn.Conn().PgConn()
	pl := pc.StartPipeline(ctx)
	pl.SendQueryParams(begin, nil, nil, nil, nil)
	pl.SendQueryParams("select set_config('role', $1, true), set_config('request.jwt.claims', $2, true), set_config('request.method', $3, true), set_config('request.path', $4, true)",
		[][]byte{[]byte(id.Role), []byte(id.Claims), []byte(method), []byte(path)}, nil, nil, nil)
	pl.SendQueryParams(st.SQL, st.Args, nil, nil, nil)
	if verify == nil {
		pl.SendQueryParams("commit", nil, nil, nil, nil)
	}
	if err := pl.Sync(); err != nil {
		pl.Close()
		return nil, err
	}
	var first error
	res := &result{}
	for i := 0; ; i++ {
		r, err := pl.GetResults()
		if err != nil {
			if first == nil {
				first = err
			}
			var pe *pgconn.PgError
			if !errors.As(err, &pe) {
				break // connection error
			}
			continue
		}
		if r == nil {
			break
		}
		if _, ok := r.(*pgconn.PipelineSync); ok {
			break
		}
		rr, ok := r.(*pgconn.ResultReader)
		if !ok {
			continue
		}
		for rr.NextRow() {
			if i == 2 {
				v := rr.Values()
				res.Body = append([]byte(nil), v[0]...)
				res.Rows, res.Total = string(v[1]), string(v[2])
			}
		}
		if _, err := rr.Close(); err != nil && first == nil {
			first = err
		}
	}
	if err := pl.Close(); err != nil && first == nil {
		first = err
	}
	if first == nil && verify != nil {
		if first = verify(res); first == nil {
			_, first = pc.Exec(ctx, "commit").ReadAll()
		}
	}
	if pc.TxStatus() != 'I' && !pc.IsClosed() {
		// After an error the COMMIT may not have run: do not return an open transaction to the pool
		if _, err := pc.Exec(ctx, "rollback").ReadAll(); err != nil {
			pc.Close(context.Background())
		}
	}
	if first != nil {
		return nil, first
	}
	return res, nil
}

// As opens a transaction with the given identity (for multi-step work such as storage).
func (d *DB) As(ctx context.Context, id Identity, fn func(pgx.Tx) error) error {
	return pgx.BeginFunc(ctx, d.API, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, "select set_config('role', $1, true), set_config('request.jwt.claims', $2, true)", id.Role, id.Claims); err != nil {
			return err
		}
		return fn(tx)
	})
}
