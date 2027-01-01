package app

import (
	"strings"
	"testing"
	"time"
)

func TestReleases(t *testing.T) {
	l, err := readReleases([]byte(`[
		{"tag_name": "v1.9.0", "body": "a", "html_url": "https://example.com/1", "published_at": "2026-01-01T00:00:00Z"},
		{"tag_name": "v1.10.0", "body": "### Added\r\n- x\r\n\r\n### Before you upgrade\r\n- do this", "html_url": "javascript:alert(1)"},
		{"tag_name": "v2.0.0-rc.1", "prerelease": true}, {"tag_name": "v3.0.0", "draft": true}, {"tag_name": "nightly"}]`))
	if err != nil || len(l) != 2 {
		t.Fatal(l, err)
	}
	if l[0].Version != "1.10.0" || !l[0].Manual || l[0].URL != "" || strings.Contains(l[0].Notes, "\r") || l[1].Manual || l[1].URL == "" {
		t.Error(l)
	}
	if _, err := readReleases([]byte(`{"message": "API rate limit exceeded"}`)); err == nil {
		t.Error("an error message was taken for a list")
	}
}

func TestAutoTarget(t *testing.T) {
	defer func(v string) { Version = v }(Version)
	Version = "1.2.3"
	r := func(v string, manual bool) release { return release{Version: v, Manual: manual} }
	for _, c := range []struct {
		auto  string
		newer []release
		want  bool
	}{
		{"all", nil, false}, {"off", []release{r("1.2.4", false)}, false}, {"fixes", []release{r("1.2.4", false)}, true},
		{"fixes", []release{r("1.3.0", false), r("1.2.4", false)}, false}, {"all", []release{r("1.3.0", false), r("1.2.4", false)}, true},
		{"all", []release{r("2.0.1", false), r("2.0.0", true)}, false}, {"fixes", []release{r("2.2.4", false)}, false},
	} {
		if _, ok := autoTarget(c.auto, c.newer); ok != c.want {
			t.Error(c)
		}
	}
}

func TestNight(t *testing.T) {
	at := func(s string) time.Time {
		x, err := time.Parse(time.RFC3339, s)
		if err != nil {
			t.Fatal(err)
		}
		return x
	}
	for _, c := range []struct {
		zone      string
		hour      int
		now, want string
	}{
		{"Europe/Istanbul", 3, "2027-01-01T00:00:00Z", "2027-01-01T00:15:00Z"},
		{"Europe/Istanbul", 3, "2027-01-01T00:15:00Z", "2027-01-02T00:15:00Z"}, // exactly then: the next night
		{"America/New_York", 3, "2027-01-01T00:00:00Z", "2027-01-01T08:15:00Z"},
		{"Europe/Berlin", 2, "2027-03-28T00:30:00Z", "2027-03-28T01:15:00Z"}, // 02:15 does not exist in that night
		{"Europe/Berlin", 2, "2027-10-30T12:00:00Z", "2027-10-31T01:15:00Z"}, // and here it comes twice: once is enough
		{"Europe/Berlin", 2, "2027-10-31T01:15:00Z", "2027-11-01T01:15:00Z"},
	} {
		n := &night{Hour: c.hour, Zone: c.zone}
		if err := n.check(); err != nil {
			t.Fatal(err)
		}
		if got := n.next(at(c.now)); !got.Equal(at(c.want)) {
			t.Errorf("%s %s: %s instead of %s", c.zone, c.now, got.UTC().Format(time.RFC3339), c.want)
		}
	}
	for _, n := range []night{{3, "Local", nil}, {3, "", nil}, {3, "Mars/Base", nil}, {24, "UTC", nil}, {-1, "UTC", nil}} {
		if n.check() == nil {
			t.Error("accepted", n.Hour, n.Zone)
		}
	}
}

func TestUpdateSettings(t *testing.T) {
	for _, c := range []struct {
		u  updateSettings
		ok bool
	}{
		{updateSettings{Auto: "off"}, true}, {updateSettings{Auto: "all"}, false}, {updateSettings{Auto: "all", Kind: "helper"}, true}, {updateSettings{Auto: "weekly", Kind: "helper"}, false},
		{updateSettings{Auto: "off", Kind: "coolify", URL: "https://c.example.com/", Target: "abcdef", token: "x"}, true},
		{updateSettings{Auto: "off", Kind: "coolify", URL: "https://c.example.com", Target: "abcdef"}, false},
		{updateSettings{Auto: "off", Kind: "coolify", URL: "https://c.example.com", Target: "../etc", token: "x"}, false},
		{updateSettings{Auto: "off", Kind: "coolify", URL: "file:///etc/passwd", Target: "abcdef", token: "x"}, false},
		{updateSettings{Auto: "off", Kind: "hostinger", Target: "123/basehive", token: "x"}, true}, {updateSettings{Auto: "off", Kind: "hostinger", Target: "basehive", token: "x"}, false},
		{updateSettings{Auto: "off", Kind: "webhook", URL: "https://p.example.com/hook?token=a"}, true}, {updateSettings{Auto: "off", Kind: "ftp", URL: "https://p.example.com"}, false},
		{updateSettings{Auto: "off", Kind: "webhook", URL: "https://p.example.com", token: "a\nb: c"}, false},
	} {
		if err := c.u.check(); (err == nil) != c.ok {
			t.Error(c.u, err)
		}
	}
}

func TestMergeEnv(t *testing.T) {
	text := "# mine\nA=1\nexport B = 2\nKEY=\"two\nlines\"\n\nURL=old\nURL=older\n"
	got := mergeEnv(text, map[string]string{"URL": "new", "ADDED": "x"}, []string{"B"})
	if want := "# mine\nA=1\nKEY=\"two\nlines\"\n\nURL=new\nADDED=x"; got != want {
		t.Errorf("%q", got)
	}
	if got := mergeEnv("", map[string]string{"A": "1"}, nil); got != "A=1" {
		t.Errorf("%q", got)
	}
	if got := mergeEnv("A=1", nil, []string{"A"}); got != "" {
		t.Errorf("%q", got)
	}
}

func TestConnectionNames(t *testing.T) {
	for _, c := range []struct {
		n  connectionNames
		ok bool
	}{
		{connectionNames{[]string{"NEXT_PUBLIC_SUPABASE_URL"}, []string{"NEXT_PUBLIC_SUPABASE_ANON_KEY"}, []string{"SUPABASE_SERVICE_ROLE_KEY"}}, true},
		{connectionNames{[]string{"URL"}, nil, nil}, false}, {connectionNames{nil, []string{"KEY"}, nil}, false},
		{connectionNames{[]string{"URL"}, nil, []string{"NEXT_PUBLIC_SECRET"}}, false}, {connectionNames{[]string{"URL"}, nil, []string{"vite_secret"}}, false},
		{connectionNames{[]string{"A"}, []string{"A"}, nil}, false}, {connectionNames{[]string{"A B"}, []string{"K"}, nil}, false}, {connectionNames{[]string{"A"}, []string{"K\n"}, nil}, false},
	} {
		if err := c.n.check(); (err == nil) != c.ok {
			t.Error(c.n, err)
		}
	}
}

func TestSplitApp(t *testing.T) {
	for id, ok := range map[string]bool{"team_1/prj_2": true, "a/b/c": false, "../x": false, "a": false, "a/..": false, "a/b?c": false, "a/b%2f": false, "": false} {
		if _, _, err := splitApp(id); (err == nil) != ok {
			t.Error(id, err)
		}
	}
}
