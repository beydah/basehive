package app

import (
	"archive/tar"
	"compress/gzip"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
)

// restoreInto loads a backup into the empty database of a new project. An existing project is never overwritten.
func (h *Hub) restoreInto(ctx context.Context, dir string, np *Project, j *job) error {
	dump := filepath.Join(dir, "basehive.dump")
	j.say("Checking the backup checksum")
	sum, _, err := fileSum(dump)
	if err != nil {
		return errors.New("the backup file could not be read")
	}
	if want, err := os.ReadFile(dump + ".sha256"); err != nil || !strings.HasPrefix(string(want), sum) {
		return errors.New("the backup checksum does not match; the file may be damaged")
	}
	j.say("Creating the new database")
	if err := h.createDatabase(ctx, np, templateDB); err != nil {
		return err
	}
	c := h.projectConfig(np)
	p, err := pool(ctx, c.dsn("system"), 1, 0, false)
	if err != nil {
		return err
	}
	defer p.Close()
	toc, err := c.pgTool(ctx, "system", "pg_restore", "--list", dump).Output()
	if err != nil {
		return errors.New("the backup content could not be read")
	}
	// Skips what the template already has: schemas, extensions, event triggers and functions of the superuser
	keep := filterList(string(toc), skipOnRestore)
	var extra backupExtras
	if b, err := os.ReadFile(filepath.Join(dir, "extras.json")); err == nil {
		if err := json.Unmarshal(b, &extra); err != nil {
			return errors.New("extras.json could not be read")
		}
	}
	adm, err := pool(ctx, c.dsn("admin"), 1, 0, false)
	if err != nil {
		return err
	}
	defer adm.Close()
	for _, x := range extra.Extensions {
		if x.Name == "hypopg" { // came with version 0.1 and holds no data
			continue
		}
		if err := placeExtension(ctx, adm, x.Name, x.Schema); err != nil {
			return err
		}
	}
	// Default privileges apply while objects are created: unless they are removed, rights the owner revoked would come back.
	// The "ALTER DEFAULT PRIVILEGES" lines in the backup set them again at the very end.
	if _, err := adm.Exec(ctx, dropDefaultACL); err != nil {
		return hideDSN(err)
	}
	// The storage tables belong to basehive_admin; it needs a temporary grant to take over ownership
	if _, err := p.Exec(ctx, "grant create on schema storage to basehive_admin"); err != nil {
		return hideDSN(err)
	}
	defer p.Exec(context.WithoutCancel(ctx), "revoke create on schema storage from basehive_admin")
	j.say("Loading tables and rows")
	// What belongs to the project is loaded with its own rights, because checks and indexes run its functions
	ours, theirs := []string{}, []string{}
	for _, l := range keep {
		if strings.HasSuffix(l, " basehive_system") {
			ours = append(ours, l)
		} else {
			theirs = append(theirs, l)
		}
	}
	for _, x := range []struct {
		kind string
		list []string
	}{{"system", ours}, {"admin", theirs}} {
		lst, err := writeList(x.list)
		if err != nil {
			return err
		}
		defer os.Remove(lst)
		if x.kind == "admin" { // creating the triggers needs these rights for a moment
			if _, err := p.Exec(ctx, fmt.Sprintf(triggerRights, "grant", "to")); err != nil {
				return hideDSN(err)
			}
			defer p.Exec(context.WithoutCancel(ctx), fmt.Sprintf(triggerRights, "revoke", "from"))
		}
		out, err := c.pgTool(ctx, x.kind, "pg_restore", "--exit-on-error", "--single-transaction", "--no-password", "-L", lst, "-d", c.Database, dump).CombinedOutput()
		if err != nil {
			return fmt.Errorf("pg_restore: %s", tail(string(out), 600))
		}
	}
	n, err := untar(filepath.Join(dir, "storage.tar.gz"), filepath.Join(c.DataDir, "storage"))
	if err != nil {
		return err
	}
	j.say("%d files restored", n)
	j.say("Scheduled jobs and webhooks are off in this copy")
	return nil
}

const triggerRights = `do $$ declare f record; begin
  for f in select p.oid::regprocedure as name from pg_proc p where p.prorettype = 'trigger'::regtype and p.proowner = 'basehive_system'::regrole loop
    execute format('%s execute on function %%s %s basehive_admin', f.name);
  end loop; end $$`

const dropDefaultACL = `alter default privileges in schema public revoke all on tables from anon, authenticated, service_role, basehive_reader;
alter default privileges in schema public revoke all on sequences from anon, authenticated, service_role;
alter default privileges in schema public revoke all on functions from anon, authenticated, service_role`

func skipOnRestore(l string) bool {
	if strings.Contains(l, " SCHEMA - ") { // schemas of the project itself come along
		return strings.Contains(l, " SCHEMA - public ") || !strings.HasSuffix(l, " basehive_admin")
	}
	for _, x := range []string{" EXTENSION - ", " COMMENT - EXTENSION", " EVENT TRIGGER ", " ACL - SCHEMA public ", " ACL - SCHEMA extensions ", " PUBLICATION - supabase_realtime ", " FUNCTION basehive on_ddl", " FUNCTION basehive on_drop",
		" ACL basehive FUNCTION on_d", " extensions ", " DATABASE "} {
		if strings.Contains(l, x) {
			return true
		}
	}
	return false
}

func untar(src, dst string) (int, error) {
	f, err := os.Open(src)
	if errors.Is(err, os.ErrNotExist) {
		return 0, nil
	}
	if err != nil {
		return 0, err
	}
	defer f.Close()
	gz, err := gzip.NewReader(f)
	if err != nil {
		return 0, err
	}
	n := 0
	for tr := tar.NewReader(gz); ; n++ {
		h, err := tr.Next()
		if errors.Is(err, io.EOF) {
			return n, nil
		}
		if err != nil {
			return n, err
		}
		if base := filepath.Base(h.Name); !isUUID(base) || h.Typeflag != tar.TypeReg { // only names we generate ourselves
			return n, errors.New("unexpected file name in the archive")
		} else {
			p := filepath.Join(dst, base[:2], base)
			if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
				return n, err
			}
			o, err := os.OpenFile(p, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
			if err != nil {
				return n, err
			}
			_, err = io.Copy(o, tr)
			if err = errors.Join(err, o.Close()); err != nil {
				return n, err
			}
		}
	}
}
