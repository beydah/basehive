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
	"regexp"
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
	// Version 0.1 allowed casts with functions. They are refused now (on_ddl), and one of them must not make the whole backup useless.
	entry := func(l string) (string, error) {
		lst, err := writeList([]string{l})
		if err != nil {
			return "", err
		}
		defer os.Remove(lst)
		b, err := c.pgTool(ctx, "system", "pg_restore", "-L", lst, "-f", "-", dump).Output()
		return string(b), err
	}
	keep, err = withoutCasts(keep, entry, j)
	if err != nil {
		return errors.New("the backup content could not be read")
	}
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
	// What belongs to the project is loaded with its own rights, because checks and indexes run its functions. The triggers that
	// BaseHive puts on its tables come last and call functions only the system role may use; no rows are written any more by then.
	var ours, theirs, triggers []string
	for _, l := range keep {
		switch {
		case strings.HasSuffix(l, " basehive_system"):
			ours = append(ours, l)
		case systemTrigger.MatchString(l):
			q, err := entry(l)
			if err != nil {
				return errors.New("the backup content could not be read")
			}
			if ourTrigger(q) {
				triggers = append(triggers, l)
			} else {
				theirs = append(theirs, l)
			}
		default:
			theirs = append(theirs, l)
		}
	}
	for _, x := range []struct {
		kind string
		list []string
	}{{"system", ours}, {"admin", theirs}, {"system", triggers}} {
		lst, err := writeList(x.list)
		if err != nil {
			return err
		}
		defer os.Remove(lst)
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

var castFunction = regexp.MustCompile(`(?m)^CREATE (CAST \(.+\)) WITH FUNCTION (\w+)\.`)

// withoutCasts leaves out the casts that call a function of the project; read returns the SQL of an entry.
func withoutCasts(list []string, read func(string) (string, error), j *job) ([]string, error) {
	out := []string{}
	for _, l := range list {
		if strings.Contains(l, " CAST - ") {
			s, err := read(l)
			if err != nil {
				return nil, err
			}
			if m := castFunction.FindStringSubmatch(s); m != nil && m[2] != "extensions" && m[2] != "pg_catalog" {
				j.say("Left out: %s, because casts with their own function are not possible any more", m[1])
				continue
			}
		}
		out = append(out, l)
	}
	return out, nil
}

// Triggers that may be ours, by name. A project can use these names too, so ourTrigger looks at the statement as well.
var systemTrigger = regexp.MustCompile(` TRIGGER (public .+ basehive_\w+|storage objects objects_trash) basehive_admin$`)

var triggerStatement = regexp.MustCompile(`^CREATE TRIGGER (?:basehive_\w+|objects_trash) AFTER (?:INSERT|UPDATE|DELETE)(?: OR (?:INSERT|UPDATE|DELETE))*` +
	` ON (?:public|storage)\.(?:"(?:[^"]|"")+"|[a-z_][a-z0-9_$]*) FOR EACH ROW` +
	` EXECUTE FUNCTION (?:realtime\.notify|basehive\.webhook|basehive\.embed|storage\.to_trash)\((?:'(?:[^']|'')*'(?:, '(?:[^']|'')*')*)?\);` +
	`(?:\n\nALTER TABLE (?:public|storage)\.(?:"(?:[^"]|"")+"|[a-z_][a-z0-9_$]*) (?:DISABLE|ENABLE ALWAYS|ENABLE REPLICA) TRIGGER (?:basehive_\w+|objects_trash);)?$`)

// ourTrigger tells whether the SQL of a backup entry creates exactly a trigger as BaseHive writes it. Anything else, above all a
// condition, could run code of the project while the system role creates the trigger.
func ourTrigger(sql string) bool {
	i := strings.Index(sql, "\nCREATE TRIGGER ")
	if i < 0 {
		return false
	}
	q := strings.TrimSpace(sql[i:])
	if k := strings.Index(q, "\n\n\n--\n-- "); k > 0 { // the comment at the end of the output
		q = strings.TrimSpace(q[:k])
	}
	return triggerStatement.MatchString(q)
}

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
