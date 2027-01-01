package app

import (
	"context"
	"crypto/hmac"
	"crypto/pbkdf2"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/beydah/basehive/internal/rest"
)

// A separate database and five login roles per project. The roles can only connect to their own database; on sign-in
// ALTER ROLE ... SET role puts them into a shared group (such as basehive_admin), so dumps can be moved between projects.

const templateDB = "basehive_template"

var projectRoles = []struct {
	kind, group string
	limit       int
	attrs       string
	settings    [][2]string
}{
	{"system", "basehive_system", 12, "inherit", nil},
	{"admin", "basehive_admin", 8, "inherit", nil},
	{"reader", "basehive_reader", 4, "inherit", [][2]string{{"default_transaction_read_only", "on"}, {"statement_timeout", "30s"}}},
	{"api", "", 16, "noinherit", [][2]string{{"statement_timeout", "15s"}}},
	{"remover", "basehive_remover", 3, "inherit", [][2]string{{"statement_timeout", "1min"}}},
}

// scramVerifier produces the verifier instead of the password: the password never appears in any SQL text.
func scramVerifier(password string) (string, error) {
	salt := make([]byte, 16)
	rand.Read(salt)
	k, err := pbkdf2.Key(sha256.New, password, salt, 4096, 32)
	if err != nil {
		return "", err
	}
	mac := func(key []byte, m string) []byte {
		h := hmac.New(sha256.New, key)
		h.Write([]byte(m))
		return h.Sum(nil)
	}
	stored := sha256.Sum256(mac(k, "Client Key"))
	e := base64.StdEncoding.EncodeToString
	return fmt.Sprintf("SCRAM-SHA-256$4096:%s$%s:%s", e(salt), e(stored[:]), e(mac(k, "Server Key"))), nil
}

// syncRoles creates or repairs the login roles of the project. It runs once per start: the secret may have changed or
// SQL in the project may have broken the password of its own role.
func (h *Hub) syncRoles(ctx context.Context, p *Project) error {
	c := h.projectConfig(p)
	for _, x := range projectRoles {
		role := c.roleName(x.kind)
		id := rest.Ident(role)
		v, err := scramVerifier(c.rolePassword(role))
		if err != nil {
			return err
		}
		var have bool
		if err := h.db.QueryRow(ctx, "select exists (select from pg_roles where rolname = $1)", role).Scan(&have); err != nil {
			return err
		}
		q := []string{}
		if !have {
			q = append(q, "create role "+id)
		}
		q = append(q, fmt.Sprintf("alter role %s login %s connection limit %d password '%s'", id, x.attrs, x.limit, v), "alter role "+id+" reset all")
		if x.group != "" {
			q = append(q, "grant "+x.group+" to "+id, "alter role "+id+" set role = '"+x.group+"'")
		} else {
			q = append(q, "grant anon, authenticated, service_role to "+id)
		}
		for _, s := range x.settings {
			q = append(q, "alter role "+id+" set "+s[0]+" = '"+s[1]+"'")
		}
		for _, s := range q {
			if _, err := h.db.Exec(ctx, s); err != nil {
				return fmt.Errorf("role %s: %w", role, hideDSN(err))
			}
		}
	}
	return h.grantConnect(ctx, p)
}

func (h *Hub) grantConnect(ctx context.Context, p *Project) error {
	c, roles := h.projectConfig(p), []string{}
	for _, x := range projectRoles {
		roles = append(roles, rest.Ident(c.roleName(x.kind)))
	}
	var have bool
	if err := h.db.QueryRow(ctx, "select exists (select from pg_database where datname = $1)", p.Database).Scan(&have); err != nil || !have {
		return err
	}
	_, err := h.db.Exec(ctx, "grant connect on database "+rest.Ident(p.Database)+" to "+strings.Join(roles, ", "))
	return err
}

// createDatabase copies the template or another project (while nothing is connected to it).
func (h *Hub) createDatabase(ctx context.Context, p *Project, template string) error {
	db := rest.Ident(p.Database)
	var size int64
	if err := h.db.QueryRow(ctx, "select pg_database_size($1::name)", template).Scan(&size); err != nil {
		return hideDSN(err)
	}
	strategy := "wal_log"
	if size > 512<<20 { // for a large database files are copied instead of writing everything to the log
		strategy = "file_copy"
	}
	if _, err := h.db.Exec(ctx, "create database "+db+" template "+rest.Ident(template)+" strategy "+strategy); err != nil {
		return hideDSN(err)
	}
	for _, q := range []string{ // privileges and settings at the database level are not copied
		"revoke all on database " + db + " from public",
		"grant create, temporary on database " + db + " to basehive_admin, basehive_system",
		"alter database " + db + " set search_path = public, extensions",
	} {
		if _, err := h.db.Exec(ctx, q); err != nil {
			return hideDSN(err)
		}
	}
	return h.syncRoles(ctx, p)
}

// dropDatabase permanently deletes the database, roles and files of a project.
func (h *Hub) dropDatabase(ctx context.Context, p *Project) error {
	if p.Database == templateDB || p.Database == h.cfg.Database {
		return errors.New("this database cannot be dropped")
	}
	if _, err := h.db.Exec(ctx, "drop database if exists "+rest.Ident(p.Database)+" with (force)"); err != nil {
		return hideDSN(err)
	}
	c := h.projectConfig(p)
	for _, x := range projectRoles {
		if _, err := h.db.Exec(ctx, "drop role if exists "+rest.Ident(c.roleName(x.kind))); err != nil {
			return hideDSN(err)
		}
	}
	// Only the two subfolders we create are deleted, then the empty folder itself
	for _, d := range []string{"storage", "backups"} {
		if err := os.RemoveAll(filepath.Join(c.DataDir, d)); err != nil {
			return err
		}
	}
	os.Remove(c.DataDir)
	return nil
}

// linkFiles copies the stored files: files never change, so hard links on the same disk are enough and take no space.
func linkFiles(src, dst string) (int, error) {
	n := 0
	err := filepath.WalkDir(src, func(p string, d os.DirEntry, err error) error {
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				return nil
			}
			return err
		}
		rel, _ := filepath.Rel(src, p)
		if d.IsDir() {
			if d.Name() == "tmp" {
				return filepath.SkipDir
			}
			return os.MkdirAll(filepath.Join(dst, rel), 0o700)
		}
		if err := os.Link(p, filepath.Join(dst, rel)); err != nil && !errors.Is(err, os.ErrExist) && !errors.Is(err, os.ErrNotExist) {
			return err
		}
		n++
		return nil
	})
	return n, err
}

// dbName is the database name of a project: readable address plus a part of its id.
func dbName(ref, id string) string {
	return "p_" + strings.ReplaceAll(ref, "-", "_") + "_" + id[:4]
}

// wipeClone removes the credentials of the source from a copy: the same API key must not work in two projects. Without withData only the structure stays.
func (h *Hub) wipeClone(ctx context.Context, p *Project, withData bool) error {
	c := h.projectConfig(p)
	sys, err := pgx.Connect(ctx, c.dsn("system"))
	if err != nil {
		return hideDSN(err)
	}
	defer sys.Close(context.Background())
	q := "delete from basehive.api_keys; delete from auth.refresh_tokens; delete from auth.sessions; truncate basehive.webhook_queue; truncate cron.job_run_details; truncate basehive.webhook_log;" +
		// What people told their agents stays where they said it, and work waiting in a queue must not be done twice
		"truncate basehive.memories, basehive.memories_forgotten, basehive.embed_queue, basehive.ai_usage; truncate pgmq.messages;"
	if _, err := sys.Exec(ctx, q); err != nil {
		return hideDSN(err)
	}
	if withData {
		return nil
	}
	adm, err := pgx.Connect(ctx, c.dsn("admin"))
	if err != nil {
		return hideDSN(err)
	}
	defer adm.Close(context.Background())
	// Deletes with triggers off: an app with a "delete" trigger must not run its own logic
	if _, err := adm.Exec(ctx, `do $$ declare l text; begin
		select string_agg(format('public.%I', relname), ', ') into l from pg_class where relnamespace = 'public'::regnamespace and relkind in ('r', 'p') and not relispartition;
		if l is not null then execute 'truncate ' || l || ' restart identity cascade'; end if;
		truncate storage.objects; end $$`); err != nil {
		return hideDSN(err)
	}
	rem, err := pgx.Connect(ctx, c.dsn("remover"))
	if err != nil {
		return hideDSN(err)
	}
	defer rem.Close(context.Background())
	if _, err := rem.Exec(ctx, "set statement_timeout = 0; delete from auth.users"); err != nil {
		return hideDSN(err)
	}
	_, err = sys.Exec(ctx, "truncate storage.trash")
	return hideDSN2(err)
}

func hideDSN2(err error) error {
	if err == nil {
		return nil
	}
	return hideDSN(err)
}

const openTimeout = 45 * time.Second
