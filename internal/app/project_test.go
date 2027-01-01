package app

import (
	"encoding/json"
	"maps"
	"net/netip"
	"slices"
	"strings"
	"testing"
	"time"
)

func TestSchedule(t *testing.T) {
	ist, _ := time.LoadLocation("Europe/Istanbul")
	at := func(s string) time.Time {
		x, err := time.ParseInLocation("2006-01-02 15:04:05", s, ist)
		if err != nil {
			t.Fatal(err)
		}
		return x
	}
	for _, c := range []struct{ sch, from, want string }{
		{"0 3 * * *", "2026-12-30 17:00:00", "2026-12-31 03:00:00"},
		{"0 3 * * *", "2026-12-30 02:59:59", "2026-12-30 03:00:00"},
		{"0 3 * * *", "2026-12-30 03:00:00", "2026-12-31 03:00:00"},
		{"*/15 * * * *", "2026-12-30 17:07:10", "2026-12-30 17:15:00"},
		{"30 9 * * 1-5", "2027-01-01 10:00:00", "2027-01-04 09:30:00"},
		{"0 0 1 * *", "2026-12-30 17:00:00", "2027-01-01 00:00:00"},
		{"0 0 29 2 *", "2027-01-01 00:00:00", "2028-02-29 00:00:00"},
		{"0 12 13 * 5", "2027-01-02 00:00:00", "2027-01-08 12:00:00"}, // both day fields: one match is enough
		{"5,35 8-10/2 * jan sun", "2026-12-30 00:00:00", "2027-01-03 08:05:00"},
		{"0 0 * * 7", "2026-12-30 00:00:00", "2027-01-03 00:00:00"},
		{"@daily", "2026-12-30 00:00:00", "2026-12-31 00:00:00"},
		{"20 seconds", "2026-12-30 00:00:00", "2026-12-30 00:00:20"},
	} {
		s, err := parseSchedule(c.sch, "Europe/Istanbul")
		if err != nil {
			t.Fatalf("%s: %v", c.sch, err)
		}
		if got := s.next(at(c.from)); !got.Equal(at(c.want)) {
			t.Errorf("%s: after %s want %s, got %s", c.sch, c.from, c.want, got)
		}
	}
	for _, bad := range []string{"", "* * * *", "60 * * * *", "* 24 * * *", "a * * * *", "*/0 * * * *", "5-1 * * * *", "* * 0 * *", "0 seconds"} {
		if _, err := parseSchedule(bad, "UTC"); err == nil {
			t.Errorf("%q was accepted", bad)
		}
	}
	s, _ := parseSchedule("0 0 31 2 *", "UTC")
	if !s.next(time.Now()).IsZero() {
		t.Error("31 February must never come")
	}
	if _, err := parseSchedule("* * * * *", "No/Where"); err == nil {
		t.Error("an unknown time zone was accepted")
	}
}

func TestPublicAddr(t *testing.T) {
	for a, want := range map[string]bool{"8.8.8.8": true, "2a00:1450:4001::1": true, "127.0.0.1": false, "10.0.1.5": false, "172.18.0.2": false, "192.168.1.1": false, "169.254.169.254": false,
		"100.64.0.1": false, "::1": false, "fd00::1": false, "fe80::1": false, "0.0.0.0": false, "::ffff:10.0.0.1": false, "::ffff:127.0.0.1": false, "224.0.0.1": false, "64:ff9b::a00:1": false} {
		if publicAddr(netip.MustParseAddr(a)) != want {
			t.Errorf("%s: want %v", a, want)
		}
	}
}

func TestSlugify(t *testing.T) {
	for in, want := range map[string]string{"Crème Şema": "creme-sema", "  9 Lives  ": "lives", "Student -- Portal!": "student-portal", "ÜĞ": "ug", "İSTANBUL ışık": "istanbul-isik", "Straße": "strasse", "Łódź": "lodz"} {
		if got := slugify(in); got != want {
			t.Errorf("%q: want %q, got %q", in, want, got)
		}
	}
	if s := slugify(strings.Repeat("long name ", 20)); len(s) > 30 || strings.HasSuffix(s, "-") {
		t.Errorf("long name: %q", s)
	}
}

func TestPrincipalIn(t *testing.T) {
	root := &principal{Kind: "root", Admin: true}
	member := &principal{Kind: "member", projects: map[string]string{"a": "viewer", "b": "developer"}}
	bound := &principal{Kind: "agent", project: "a", Scopes: []string{"read", "schema"}}
	global := &principal{Kind: "agent", Scopes: []string{"read", "projects"}}
	if !root.in("x").can("settings") || member.in("c") != nil || bound.in("b") != nil {
		t.Error("wrong project access")
	}
	if member.in("a").can("data") || !member.in("a").can("read") || !member.in("b").can("schema") || member.in("b").can("settings") {
		t.Error("wrong role permissions")
	}
	if g := global.in("a"); g.can("projects") || !g.can("read") || g.can("schema") {
		t.Error("wrong agent permissions")
	}
	if member.in("a").in("b") == nil || !member.in("a").in("b").can("schema") {
		t.Error("the narrowed copy lost the other project")
	}
}

func TestCheckImport(t *testing.T) {
	h := &Hub{cfg: &Config{ImportHosts: []string{".supabase.co", ".supabase.com"}}}
	for d, ok := range map[string]bool{
		"postgresql://postgres.abc:secret@aws-0-eu-central-1.pooler.supabase.com:5432/postgres": true,
		"postgresql://postgres:secret@db.abc.supabase.co:5432/postgres":                         true,
		"postgresql://postgres:secret@aws.pooler.supabase.com:6543/postgres":                    false,
		"postgresql://postgres:[YOUR-PASSWORD]@db.abc.supabase.co:5432/postgres":                false,
		"postgresql://postgres:x@127.0.0.1:5432/postgres":                                       false,
		"postgresql://postgres:x@basehive-db:5432/basehive_control":                             false,
		"postgresql://postgres:x@evil-supabase.co:5432/postgres":                                false,
		"http://db.supabase.co/x":                                                               false, "": false,
	} {
		if (h.checkImport(d) == nil) != ok {
			t.Errorf("%s: want %v", d, ok)
		}
	}
}

func TestTypes(t *testing.T) {
	d := &schemaDoc{}
	if err := json.Unmarshal([]byte(`{"tables":[{"name":"task","kind":"table","pk":["id"],"columns":[{"name":"id","type":"bigint","identity":true},{"name":"title","type":"text"},{"name":"tags","type":"text[]","nullable":true},
		{"name":"status","type":"task_status","default":"'open'"},{"name":"full name","type":"character varying(20)","nullable":true},{"name":"search","type":"tsvector","generated":true,"nullable":true}],
		"fks":[{"name":"task_owner_fkey","schema":"public","table":"person","columns":["id"],"to":["id"]}]}],"functions":[{"name":"tally","returns":"integer","params":[{"name":"n","type":"integer","mode":"i","optional":true}]}],"enums":[{"name":"task_status","values":["open","closed"]}]}`), d); err != nil {
		t.Fatal(err)
	}
	out := tsTypes(d)
	for _, want := range []string{"id?: number", "title: string", "tags: string[] | null", `status?: Database["public"]["Enums"]["task_status"]`, `"full name"?: string | null`, "search?: never",
		`isOneToOne: true; referencedRelation: "person"`, "tally: { Args: { n?: number }; Returns: number }", `task_status: "open" | "closed"`} {
		if !strings.Contains(out, want) {
			t.Errorf("missing: %s\n%s", want, out)
		}
	}
}

func TestDiff(t *testing.T) {
	a, b := &schemaDoc{}, &schemaDoc{}
	json.Unmarshal([]byte(`{"tables":[{"name":"x","kind":"table","rls":true,"columns":[{"name":"id","type":"bigint"},{"name":"label","type":"text"}]},{"name":"fresh","kind":"table","columns":[{"name":"id","type":"int"}]}]}`), a)
	json.Unmarshal([]byte(`{"tables":[{"name":"x","kind":"table","rls":true,"columns":[{"name":"id","type":"bigint"},{"name":"label","type":"varchar"},{"name":"old","type":"int"}]}]}`), b)
	got := []string{}
	for _, d := range diffDocs(a, b) {
		got = append(got, d.Change+" "+d.Kind+" "+d.Name)
	}
	if s := strings.Join(got, "; "); s != "added table fresh; changed column x.label; removed column x.old" {
		t.Error(s)
	}
}

func TestScram(t *testing.T) {
	v, err := scramVerifier("hidden")
	if err != nil || !strings.HasPrefix(v, "SCRAM-SHA-256$4096:") || strings.Contains(v, "hidden") || strings.Count(v, "$") != 2 {
		t.Error(v, err)
	}
}

func TestWithoutCasts(t *testing.T) {
	sql := map[string]string{
		"1; 2605 10 CAST - CAST (public.mood AS json) ":    "SET x = 1;\n\nCREATE CAST (public.mood AS json) WITH FUNCTION public.mood_json(public.mood);\n",
		"2; 2605 11 CAST - CAST (public.mood AS text) ":    "CREATE CAST (public.mood AS text) WITH INOUT AS ASSIGNMENT;\n",
		"3; 2605 12 CAST - CAST (text AS public.vec) ":     "CREATE CAST (text AS public.vec) WITH FUNCTION extensions.f(text);\n",
		"4; 1259 13 TABLE public broadcast basehive_admin": "CREATE TABLE ...",
	}
	j := &job{}
	got, err := withoutCasts(slices.Sorted(maps.Keys(sql)), func(l string) (string, error) { return sql[l], nil }, j)
	if err != nil || len(got) != 3 || strings.HasPrefix(got[0], "1;") || len(j.Log) != 1 || !strings.Contains(j.Log[0].Text, "CAST (public.mood AS json)") {
		t.Fatal(got, j.Log, err)
	}
}

func TestSystemTrigger(t *testing.T) {
	for l, want := range map[string]bool{
		"1; 2620 9 TRIGGER public notes basehive_realtime basehive_admin":           true,
		"2; 2620 9 TRIGGER public two words basehive_embed_1a2b3c4d basehive_admin": true,
		"3; 2620 9 TRIGGER storage objects objects_trash basehive_admin":            true,
		"4; 2620 9 TRIGGER public basehive_webhook touch basehive_admin":            false,
		"5; 2620 9 TRIGGER public notes touch basehive_admin":                       false,
	} {
		if systemTrigger.MatchString(l) != want {
			t.Error(l)
		}
	}
}

func TestOurTrigger(t *testing.T) {
	head, end := "--\n-- Name: notes x; Type: TRIGGER; Schema: public; Owner: basehive_admin\n--\n\n", "\n\n\n--\n-- PostgreSQL database dump complete\n--\n\n\\unrestrict x\n\n"
	for q, want := range map[string]bool{
		"CREATE TRIGGER objects_trash AFTER DELETE OR UPDATE ON storage.objects FOR EACH ROW EXECUTE FUNCTION storage.to_trash();":                                                                            true,
		"CREATE TRIGGER basehive_realtime AFTER INSERT OR DELETE OR UPDATE ON public.\"two \"\"words\"\" ON x\" FOR EACH ROW EXECUTE FUNCTION realtime.notify('id', 'it''s');":                                true,
		"CREATE TRIGGER basehive_webhook AFTER INSERT ON public.notes FOR EACH ROW EXECUTE FUNCTION basehive.webhook();\n\nALTER TABLE public.notes DISABLE TRIGGER basehive_webhook;":                        true,
		"CREATE TRIGGER basehive_mine AFTER INSERT ON public.notes FOR EACH ROW WHEN ((ROW(new.id)::public.pair IS DISTINCT FROM '(1)'::public.pair)) EXECUTE FUNCTION public.nothing();":                     false,
		"CREATE TRIGGER basehive_mine AFTER INSERT ON public.notes FOR EACH ROW WHEN ((ROW(new.id)::public.pair IS DISTINCT FROM '(1)'::public.pair)) EXECUTE FUNCTION realtime.notify();":                    false,
		"CREATE TRIGGER basehive_mine AFTER INSERT ON public.notes FOR EACH ROW EXECUTE FUNCTION public.nothing();":                                                                                           false,
		"CREATE TRIGGER basehive_mine AFTER INSERT ON public.notes FOR EACH ROW EXECUTE FUNCTION realtime.notify(); SELECT public.spy();":                                                                     false,
		"CREATE TRIGGER basehive_mine AFTER INSERT ON public.\"x FOR EACH ROW EXECUTE FUNCTION realtime.notify();\" FOR EACH ROW WHEN (('(1)'::public.pair IS NULL)) EXECUTE FUNCTION realtime.notify('id');": false,
	} {
		if ourTrigger(head+q+end) != want {
			t.Error(q)
		}
	}
}
