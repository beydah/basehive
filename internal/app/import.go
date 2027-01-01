package app

import (
	"context"
	"errors"
	"fmt"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/beydah/basehive/internal/rest"
)

// checkImport checks the source address: only allowed hosts (BASEHIVE_IMPORT_HOSTS) and only the session mode port.
func (h *Hub) checkImport(dsn string) error {
	u, err := url.Parse(strings.TrimSpace(dsn))
	if err != nil || u.Scheme != "postgres" && u.Scheme != "postgresql" || u.Hostname() == "" || u.User == nil {
		return &httpError{400, "bad_source", "The connection string must look like postgresql://user:password@host:5432/postgres"}
	}
	if pw, _ := u.User.Password(); pw == "" || strings.Contains(pw, "[") {
		return &httpError{400, "bad_source", "Replace [YOUR-PASSWORD] in the address with the database password"}
	}
	if u.Port() == "6543" {
		return &httpError{400, "bad_source", "This address uses transaction mode. Copy the \"Session pooler\" address (port 5432) from Supabase"}
	}
	for _, x := range h.cfg.ImportHosts {
		if u.Hostname() == x || strings.HasPrefix(x, ".") && strings.HasSuffix(u.Hostname(), x) {
			return nil
		}
	}
	return &httpError{400, "bad_source", "Imports are only allowed from these hosts (" + strings.Join(h.cfg.ImportHosts, ", ") + ")"}
}

// importInto brings the users and the public schema of another Supabase project into a new project. The source is only read.
func (h *Hub) importInto(ctx context.Context, dsn string, np *Project, j *job) error {
	u, _ := url.Parse(strings.TrimSpace(dsn))
	q := url.Values{"sslmode": {"require"}, "connect_timeout": {"15"}}
	if u.Query().Get("sslmode") == "disable" && !strings.Contains(u.Hostname(), ".") { // only names inside the Docker network
		q.Set("sslmode", "disable")
	}
	u.RawQuery = q.Encode()
	src, err := pgx.Connect(ctx, u.String())
	if err != nil {
		return errors.New("could not connect to the source: check the address, the password and that the source accepts outside connections (" + hideDSN(err).Error() + ")")
	}
	defer src.Close(context.Background())
	if _, err := src.Exec(ctx, "set default_transaction_read_only = on"); err != nil {
		return hideDSN(err)
	}
	var ver int
	var size, name string
	if err := src.QueryRow(ctx, "select current_setting('server_version_num')::int, pg_size_pretty(pg_database_size(current_database())), current_setting('server_version')").Scan(&ver, &size, &name); err != nil {
		return hideDSN(err)
	}
	if ver >= 180000 {
		return errors.New("the source runs Postgres " + name + "; this server runs 17, so it cannot be moved")
	}
	j.say("Connected to the source: Postgres %s, %s", name, size)
	c := h.projectConfig(np)
	if err := h.createDatabase(ctx, np, templateDB); err != nil {
		return err
	}
	sys, err := pool(ctx, c.dsn("system"), 1, 0, false)
	if err != nil {
		return err
	}
	defer sys.Close()
	if err := migrate(ctx, sys, migrationFS, "migrations/*.sql", "basehive.system_migrations"); err != nil {
		return err
	}
	users, err := copyUsers(ctx, src, sys)
	if err != nil {
		return fmt.Errorf("users: %w", err)
	}
	j.say("%d users moved with their passwords (passwords did not change)", users)
	if n, err := copyFactors(ctx, src, sys, h.cfg.Master); err != nil {
		return fmt.Errorf("second steps: %w", err)
	} else if n > 0 {
		j.say("%d authenticator apps for the second step at sign-in moved", n)
	}

	dump := filepath.Join(c.DataDir, "import.dump")
	defer os.Remove(dump)
	j.say("Reading tables")
	pw, _ := u.User.Password()
	port := u.Port()
	if port == "" {
		port = "5432"
	}
	x := exec.CommandContext(ctx, "pg_dump", "-Fc", "-Z", "zstd:3", "-n", "public", "--no-owner", "--no-publications", "--no-subscriptions", "--no-password", "-f", dump)
	x.Env = []string{"PATH=" + os.Getenv("PATH"), "HOME=/tmp", "PGHOST=" + u.Hostname(), "PGPORT=" + port, "PGDATABASE=" + strings.TrimPrefix(u.Path, "/"), "PGUSER=" + u.User.Username(), "PGPASSWORD=" + pw, "PGSSLMODE=" + q.Get("sslmode"), "PGCONNECT_TIMEOUT=15"}
	if out, err := x.CombinedOutput(); err != nil {
		return fmt.Errorf("pg_dump: %s", tail(string(out), 600))
	}
	adm, err := pool(ctx, c.dsn("admin"), 1, 0, false)
	if err != nil {
		return err
	}
	defer adm.Close()
	if err := importExtensions(ctx, src, adm, j); err != nil {
		return err
	}
	j.say("Writing tables")
	if err := c.importDump(ctx, adm, dump); err != nil {
		return err
	}
	if err := importRest(ctx, src, adm, sys, j); err != nil {
		return err
	}
	if err := compareCounts(ctx, src, adm, j); err != nil {
		return err
	}
	leftBehind(ctx, src, j)
	return nil
}

// leftBehind names what the source has and a move leaves there (docs/import.md), so that nobody finds out from an app that fails.
func leftBehind(ctx context.Context, src *pgx.Conn, j *job) {
	names := func(table, q string) (string, error) {
		var there bool
		if err := src.QueryRow(ctx, "select to_regclass($1) is not null", table).Scan(&there); err != nil || !there {
			return "", hideDSN2(err)
		}
		rows, err := src.Query(ctx, q)
		if err != nil {
			return "", hideDSN(err)
		}
		l, err := pgx.CollectRows(rows, pgx.RowTo[string])
		if err != nil {
			return "", hideDSN(err)
		}
		if len(l) > 40 {
			l = append(l[:40], "…")
		}
		return strings.Join(l, ", "), nil
	}
	for _, x := range []struct {
		table, query string
		say          func(string)
	}{
		{"auth.users", "select tgname::text from pg_trigger where tgrelid = 'auth.users'::regclass and not tgisinternal order by 1", func(l string) {
			j.say("Warning: triggers on the table of users were not moved. Let the code that creates a user do their work: %s", l)
		}},
		{"cron.job", "select coalesce(nullif(jobname, ''), 'job ' || jobid) || ' (' || schedule || ')' from cron.job order by jobid", func(l string) {
			j.say("Warning: scheduled jobs were not moved. Add them under Database > Scheduled jobs: %s", l)
		}},
		{"storage.objects", "select polname::text from pg_policy where polrelid = 'storage.objects'::regclass order by 1", func(l string) {
			j.say("Warning: policies for files were not moved. Write them again in this project: %s", l)
		}},
		{"vault.secrets", "select coalesce(nullif(name, ''), id::text) from vault.secrets order by 1", func(l string) {
			j.say("Warning: secrets in the Vault were not moved, and functions that read them will fail: %s", l)
		}},
		{"pg_catalog.pg_class", `select nspname::text from pg_namespace n where nspname !~ '^pg_' and nspname <> all (array['public', 'information_schema', 'auth', 'storage', 'realtime', '_realtime', 'extensions', 'graphql', 'graphql_public',
			'vault', 'cron', 'net', 'supabase_functions', 'supabase_migrations', '_analytics', '_supavisor', 'pgbouncer', 'pgsodium', 'pgsodium_masks', 'pgmq', 'pgmq_public', 'pgtle', 'repack', 'topology', 'tiger', 'tiger_data'])
			and exists (select from pg_class c where relnamespace = n.oid and relkind in ('r', 'p', 'v', 'm')) order by 1`, func(l string) {
			j.say("Warning: only the schema public was moved. There are tables in other schemas too: %s", l)
		}},
		{"auth.mfa_factors", "select count(*)::text from (select user_id from auth.mfa_factors where status::text = 'verified' group by user_id having not bool_or(" + plainFactor + ")) x having count(*) > 0", func(l string) {
			j.say("Warning: the second step at sign-in of %s users could not be moved (a phone number, a passkey or an encrypted secret). Here their password alone is enough until they set it up again", l)
		}},
	} {
		l, err := names(x.table, x.query)
		if err != nil { // the move itself is complete
			j.say("Warning: %s could not be read at the source, so nobody knows whether something stayed behind there: %s", x.table, err.Error())
		} else if l != "" {
			x.say(l)
		}
	}
}

func copyUsers(ctx context.Context, src *pgx.Conn, sys *pgxpool.Pool) (int64, error) {
	var has bool
	if err := src.QueryRow(ctx, "select to_regclass('auth.users') is not null").Scan(&has); err != nil || !has {
		return 0, err
	}
	// Users marked as deleted at the source come along blocked and without an email, because tables may refer to them
	rows, err := src.Query(ctx, `select id, 'authenticated', 'authenticated', case when not del then nullif(lower(email), '') end, case when not del then nullif(encrypted_password, '') end, email_confirmed_at, case when not del then nullif(phone, '') end, last_sign_in_at,
		coalesce(raw_app_meta_data, '{}'), coalesce(raw_user_meta_data, '{}'), case when del or banned_until > '3000-01-01' then '3000-01-01' else banned_until end, coalesce(created_at, now()), coalesce(updated_at, now())
		from (select *, to_jsonb(u) ->> 'deleted_at' is not null as del from auth.users u) u order by created_at`)
	if err != nil {
		return 0, hideDSN(err)
	}
	all := [][]any{}
	for rows.Next() {
		v, err := rows.Values()
		if err != nil {
			rows.Close()
			return 0, err
		}
		all = append(all, v)
	}
	if rows.Err() != nil {
		return 0, hideDSN(rows.Err())
	}
	return sys.CopyFrom(ctx, pgx.Identifier{"auth", "users"}, []string{"id", "aud", "role", "email", "encrypted_password", "email_confirmed_at", "phone", "last_sign_in_at", "raw_app_meta_data", "raw_user_meta_data", "banned_until", "created_at", "updated_at"}, pgx.CopyFromRows(all))
}

// plainFactor: authenticator apps whose secret Supabase did not encrypt; the key to the others stays there.
const plainFactor = "factor_type::text = 'totp' and coalesce(secret, '') ~ '^[A-Z2-7]{16,128}=*$' and length(rtrim(secret, '=')) % 8 in (0, 2, 4, 5, 7)"

func copyFactors(ctx context.Context, src *pgx.Conn, sys *pgxpool.Pool, key string) (int64, error) {
	var has bool
	if err := src.QueryRow(ctx, "select to_regclass('auth.mfa_factors') is not null").Scan(&has); err != nil || !has {
		return 0, hideDSN2(err)
	}
	rows, err := src.Query(ctx, `select id, user_id, case when trim(friendly_name) <> '' then left(friendly_name, 100) else '' end, rtrim(secret, '='), coalesce(created_at, now()), coalesce(updated_at, now())
		from auth.mfa_factors f where status::text = 'verified' and `+plainFactor+` and exists (select from auth.users u where u.id = f.user_id) order by created_at`)
	if err != nil {
		return 0, hideDSN(err)
	}
	all := [][]any{}
	for rows.Next() {
		v, err := rows.Values()
		if err != nil {
			rows.Close()
			return 0, err
		}
		secret, err := totp32.DecodeString(v[3].(string))
		if err != nil {
			rows.Close()
			return 0, errors.New("a secret is not valid base32") // never quote it
		}
		if v[3], err = seal(key, mfaLabel, secret); err != nil {
			rows.Close()
			return 0, err
		}
		all = append(all, append(v, "verified"))
	}
	if rows.Err() != nil {
		return 0, hideDSN(rows.Err())
	}
	return sys.CopyFrom(ctx, pgx.Identifier{"auth", "mfa_factors"}, []string{"id", "user_id", "friendly_name", "secret", "created_at", "updated_at", "status"}, pgx.CopyFromRows(all))
}

// importExtensions puts the extensions of the source into the same schema; the ones we do not have or cannot install are only reported.
func importExtensions(ctx context.Context, src *pgx.Conn, adm *pgxpool.Pool, j *job) error {
	rows, err := src.Query(ctx, "select extname::text, extnamespace::regnamespace::text from pg_extension where extname not in ('plpgsql', 'pg_cron', 'pg_net', 'pg_graphql', 'supabase_vault', 'pgsodium', 'pg_stat_statements', 'pgjwt')")
	if err != nil {
		return hideDSN(err)
	}
	type ext struct{ Name, Schema string }
	xs, err := pgx.CollectRows(rows, pgx.RowToStructByPos[ext])
	if err != nil {
		return hideDSN(err)
	}
	for _, x := range xs {
		var have bool
		if err := adm.QueryRow(ctx, "select exists (select from pg_extension where extname = $1)", x.Name).Scan(&have); err != nil {
			return hideDSN(err)
		}
		schema := x.Schema
		if schema != "public" {
			if have {
				continue
			}
			schema = "extensions"
		}
		if err := placeExtension(ctx, adm, x.Name, schema); err != nil {
			j.say("Warning: the extension %s could not be installed; the move stops if a table uses it", x.Name)
		}
	}
	return nil
}

// importRest moves the realtime list and the storage buckets; the files themselves are not moved.
func importRest(ctx context.Context, src *pgx.Conn, adm, sys *pgxpool.Pool, j *job) error {
	rows, err := src.Query(ctx, "select tablename::text from pg_publication_tables where pubname = 'supabase_realtime' and schemaname = 'public'")
	if err != nil {
		return hideDSN(err)
	}
	ts, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return hideDSN(err)
	}
	for _, t := range ts {
		if _, err := adm.Exec(ctx, "alter publication supabase_realtime add table public."+rest.Ident(t)); err != nil {
			return hideDSN(err)
		}
	}
	if len(ts) > 0 {
		j.say("Realtime turned on for %d tables", len(ts))
	}
	var has bool
	if err := src.QueryRow(ctx, "select to_regclass('storage.buckets') is not null").Scan(&has); err != nil || !has {
		return err
	}
	bs, err := src.Query(ctx, "select id, name, public, file_size_limit, allowed_mime_types from storage.buckets")
	if err != nil {
		return hideDSN(err)
	}
	type bucket struct {
		ID, Name string
		Public   *bool
		Limit    *int64
		Mimes    []string
	}
	list, err := pgx.CollectRows(bs, pgx.RowToStructByPos[bucket])
	if err != nil {
		return hideDSN(err)
	}
	for _, b := range list {
		if _, err := adm.Exec(ctx, "insert into storage.buckets(id, name, public, file_size_limit, allowed_mime_types) values ($1, $2, coalesce($3, false), $4, $5) on conflict do nothing", b.ID, b.Name, b.Public, b.Limit, b.Mimes); err != nil {
			j.say("Warning: bucket %s could not be created", b.Name)
		}
	}
	if len(list) > 0 {
		j.say("%d buckets created. The files themselves were not moved", len(list))
	}
	return nil
}

func compareCounts(ctx context.Context, src *pgx.Conn, adm *pgxpool.Pool, j *job) error {
	rows, err := adm.Query(ctx, "select relname::text from pg_class where relnamespace = 'public'::regnamespace and relkind in ('r', 'p') and not relispartition order by 1")
	if err != nil {
		return hideDSN(err)
	}
	ts, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return hideDSN(err)
	}
	var total int64
	for _, t := range ts {
		var a, b int64
		q := "select count(*) from public." + rest.Ident(t)
		if err := errors.Join(src.QueryRow(ctx, q).Scan(&a), adm.QueryRow(ctx, q).Scan(&b)); err != nil {
			return hideDSN(err)
		}
		if a != b {
			j.say("Warning: table %s has %d rows at the source and %d here (it may have changed during the move)", t, a, b)
		}
		total += b
	}
	j.say("Check: %d tables, %d rows moved", len(ts), total)
	// Supabase lets visitors write wherever a policy allows it; here a table has to be opened for them as well
	rows, err = adm.Query(ctx, "select distinct tablename::text from pg_policies where schemaname = 'public' and 'anon' = any(roles) and cmd <> 'SELECT' order by 1")
	if err != nil {
		return hideDSN(err)
	}
	if ts, err = pgx.CollectRows(rows, pgx.RowTo[string]); err != nil {
		return hideDSN(err)
	}
	if len(ts) > 0 {
		j.say("Warning: visitors who are not signed in can only read here. If your app needs it, grant them more, for example \"grant insert on <table> to anon\": %s", strings.Join(ts, ", "))
	}
	return nil
}

// importDump loads a dump made with pg_dump -Fc -n public --no-owner into the empty public schema.
func (c *Config) importDump(ctx context.Context, adm *pgxpool.Pool, dump string) error {
	toc, err := c.pgTool(ctx, "admin", "pg_restore", "--list", dump).Output()
	if err != nil {
		return errors.New("the dump could not be read")
	}
	lst, err := writeList(filterList(string(toc), skipOnImport))
	if err != nil {
		return err
	}
	defer os.Remove(lst)
	if _, err := adm.Exec(ctx, dropDefaultACL); err != nil {
		return hideDSN(err)
	}
	out, rerr := c.pgTool(ctx, "admin", "pg_restore", "--no-owner", "--exit-on-error", "--single-transaction", "--no-password", "-L", lst, "-d", c.Database, dump).CombinedOutput()
	if _, err := adm.Exec(context.WithoutCancel(ctx), addDefaultACL); err != nil {
		return errors.Join(rerr, hideDSN(err))
	}
	if rerr != nil {
		return fmt.Errorf("pg_restore: %s", tail(string(out), 900))
	}
	// The source has no basehive_reader; without a grant, read-only SQL and index suggestions could not see the moved tables
	if _, err := adm.Exec(ctx, "grant select on all tables in schema public to basehive_reader"); err != nil {
		return hideDSN(err)
	}
	_, err = adm.Exec(ctx, "analyze")
	return hideDSN2(err)
}

func skipOnImport(l string) bool {
	for _, x := range []string{" SCHEMA - ", " ACL - SCHEMA ", " EXTENSION ", " EVENT TRIGGER ", " PUBLICATION - ", " DEFAULT ACL "} {
		if strings.Contains(l, x) {
			return true
		}
	}
	return false
}

func filterList(toc string, skip func(string) bool) (keep []string) {
	for l := range strings.Lines(toc) {
		if l = strings.TrimRight(l, "\r\n"); l != "" && !strings.HasPrefix(l, ";") && !skip(l) {
			keep = append(keep, l)
		}
	}
	return keep
}

func writeList(l []string) (string, error) {
	f, err := os.CreateTemp("", "basehive-*.lst")
	if err != nil {
		return "", err
	}
	_, err = f.WriteString(strings.Join(l, "\n") + "\n")
	return f.Name(), errors.Join(err, f.Close())
}

// placeExtension puts an extension into the wanted schema; if it sits in another schema and is ours, it is moved (empty database).
func placeExtension(ctx context.Context, adm *pgxpool.Pool, name, schema string) error {
	var now string
	err := adm.QueryRow(ctx, "select extnamespace::regnamespace::text from pg_extension where extname = $1", name).Scan(&now)
	switch {
	case err == nil && now == schema:
		return nil
	case err == nil:
		if _, err := adm.Exec(ctx, "drop extension "+rest.Ident(name)); err != nil {
			return fmt.Errorf("extension %s: %w", name, hideDSN(err))
		}
	case !errors.Is(err, pgx.ErrNoRows):
		return hideDSN(err)
	}
	if _, err := adm.Exec(ctx, "create extension "+rest.Ident(name)+" schema "+rest.Ident(schema)); err != nil {
		return fmt.Errorf("extension %s: %w", name, hideDSN(err))
	}
	return nil
}

// same as db/project.sql
const addDefaultACL = `alter default privileges in schema public grant select on tables to anon, basehive_reader;
alter default privileges in schema public grant select, insert, update, delete on tables to authenticated;
alter default privileges in schema public grant all on tables to service_role;
alter default privileges in schema public grant usage, select on sequences to authenticated;
alter default privileges in schema public grant all on sequences to service_role;
alter default privileges in schema public grant execute on functions to authenticated, service_role;
` + closeFunctions
