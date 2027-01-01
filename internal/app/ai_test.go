package app

import (
	"math"
	"strings"
	"testing"
	"time"
)

func TestChunks(t *testing.T) {
	long := strings.Repeat("This sentence has about fifty characters in it, ok. ", 60)
	table := "| a | b |\n|---|---|\n" + strings.Repeat("| one cell | another cell |\n", 400)
	code := "```go\n# not a heading\n\nx := 1\n```"
	l := chunkText("Guide", "# Guide\nIntro.\n\n## Refunds\n\n"+long+"\n\n### Table\n"+table+"\n## Code\nBefore.\n\n"+code+"\n\nAfter.\n\n#### Deep\nend")
	heads := map[string]int{}
	for _, c := range l {
		heads[c.Heading]++
		if n := len([]rune(c.Content)); n > chunkMax || n == 0 {
			t.Errorf("part of %d characters: %q", n, clipText(c.Content, 60))
		}
	}
	for h, n := range map[string]int{"Guide": 1, "Guide > Refunds": 4, "Guide > Refunds > Table": 7, "Guide > Code": 1, "Guide > Code > Deep": 1} {
		if heads[h] < 1 || n > 1 && heads[h] < 2 {
			t.Errorf("%s: %d parts; all: %v", h, heads[h], heads)
		}
	}
	for _, c := range l {
		if c.Heading == "Guide > Code" && !strings.Contains(c.Content, code) {
			t.Errorf("the code block was cut: %q", c.Content)
		}
		if c.Heading == "Guide > Refunds > Table" && !strings.HasPrefix(c.Content, "| a | b |\n|---|---|\n") {
			t.Errorf("a piece of the table lost its head: %q", clipText(c.Content, 40))
		}
	}
	// Nothing gets lost, whatever the text looks like
	for _, text := range []string{"", "   \n\n ", "a", strings.Repeat("x", 9000), strings.Repeat("汉字。", 1500), "```\nnever closed\n\nmore", "# only a heading", "| a |", "\r\nline\r\n\r\nline", "####### seven", "#\n##\n", "a\x00b"} {
		var got strings.Builder
		for _, c := range chunkText("", text) {
			got.WriteString(c.Content)
		}
		for _, w := range strings.Fields(strings.NewReplacer("\x00", "", "# only a heading", "").Replace(text)) {
			if w = w[:min(len(w), 100)]; !strings.Contains(got.String(), strings.ToValidUTF8(w, "")) {
				t.Errorf("%q is missing from %q", w, clipText(got.String(), 80))
			}
		}
	}
}

func FuzzChunks(f *testing.F) {
	f.Add("# a\n\n```\nx\n```\n| a |\n|--|\n| b |")
	f.Fuzz(func(t *testing.T, s string) {
		for _, c := range chunkText("t", s) {
			if len([]rune(c.Content)) > chunkMax+chunkTarget {
				t.Fatalf("%d characters", len([]rune(c.Content)))
			}
		}
	})
}

func TestChunksFast(t *testing.T) {
	for _, s := range []string{"word ", "x", "Ein Satz. ", "a\n", "| a | b |\n", "```\n"} {
		start := time.Now()
		n := len(chunkText("Large", strings.Repeat(s, 2<<20/len(s))))
		if d := time.Since(start); d > 3*time.Second || n == 0 {
			t.Errorf("%q: %d parts in %s", s, n, d)
		}
	}
	// What is repeated in every part must be short: otherwise a small document grows to gigabytes
	long := strings.Repeat("x", 1<<20)
	for name, s := range map[string]string{
		"head of a table": "|" + long + "|\n|---|\n" + strings.Repeat("| "+strings.Repeat("y", 800)+" |\n", 1250),
		"heading":         "# " + long + "\n\n" + strings.Repeat("## a\n\nb\n\n", 90000),
	} {
		start, size := time.Now(), 0
		for _, c := range chunkText(long, s) {
			size += len(c.Heading) + len(c.Content)
		}
		if d := time.Since(start); d > 3*time.Second || size > 64<<20 {
			t.Errorf("%s: %d bytes from %d in %s", name, size, len(s), d)
		}
	}
}

func TestSimilar(t *testing.T) {
	if a, b := wordsOf("Refunds take 14 days"), wordsOf("How long does a refund take?"); overlap(a, b) < 0.25 {
		t.Errorf("%v %v", a, b)
	}
	if got := strings.Join(wordsOf("İade SÜRESİ 退款需要"), " "); got != "iade süresi 款需 退款 需要" {
		t.Errorf("%q", got)
	}
	a := packVector([]float32{1, 2, 3, -4})
	if c := cosine(a, packVector([]float32{2, 4, 6, -8})); math.Abs(c-1) > 0.001 {
		t.Error(c)
	}
	if c := cosine(a, packVector([]float32{-1, -2, -3, 4})); math.Abs(c+1) > 0.001 {
		t.Error(c)
	}
	if cosine(a, nil) != 0 || cosine(packVector(make([]float32, 4)), a) != 0 {
		t.Error("an empty vector is like nothing")
	}
}

func TestLooksSecret(t *testing.T) {
	for _, s := range []string{"The password is hunter2!", "şifresi: gizli123", "api_key=abcdef12345", "AKIAIOSFODNN7EXAMPLE", "bh_secret_abcdefgh12345", "postgres://me:secret@db/x", "card 4242 4242 4242 4242", "parola olarak kedi1234 kullan", "-----BEGIN RSA PRIVATE KEY-----"} {
		if !looksSecret(s) {
			t.Errorf("not found: %s", s)
		}
	}
	for _, s := range []string{"Passwords need 12 characters", "Use the secret key only on the server", "Order 1234567890123 was late", "Prefers short answers", "Şifre sıfırlama akışı e-posta ile", "See https://example.com/docs"} {
		if looksSecret(s) {
			t.Errorf("wrongly found: %s", s)
		}
	}
	for s, want := range map[string]bool{"Lives in Berlin": false, "Call +49 30 1234567 89": true, "Write to kim@example.com": true, "Started a new medication": true, "IBAN DE89 3704 0044 0532 0130 00": true, "Hastalık izninde": true} {
		if (sensitive(s) != "") != want {
			t.Errorf("%s: %q", s, sensitive(s))
		}
	}
}

func TestRank(t *testing.T) {
	now := time.Now()
	m := func(content, kind, by string, days int) *memory {
		return &memory{Content: content, Kind: kind, SaidBy: by, Importance: 3, CreatedAt: now.AddDate(0, 0, -days)}
	}
	short, berlin, launch, old := m("Prefers short answers", "preference", "person", 300), m("Lives in Berlin", "fact", "person", 1), m("The launch of the shop was on Monday", "event", "agent", 1), m("The launch of the blog was late", "event", "agent", 400)
	all := []*memory{short, berlin, launch, old}
	if l := rank(all, "How should I answer?", nil, now); len(l) != 1 || l[0] != short {
		t.Errorf("%+v", l)
	}
	if l := rank(all, "When was the launch?", nil, now); len(l) < 2 || l[0] != launch || l[1] != old {
		t.Errorf("newer events come first: %+v", l)
	}
	if l := rank(all, "", nil, now); len(l) != 4 {
		t.Errorf("without a question everything fits: %d", len(l))
	}
	short.vector, berlin.vector, launch.vector = packVector([]float32{1, 0.1, 0}), packVector([]float32{0, 1, 0}), packVector([]float32{0, 0, 1})
	if l := rank(all, "xyz", packVector([]float32{1, 0, 0}), now); len(l) != 1 || l[0] != short {
		t.Errorf("what is far behind the best is left out: %d", len(l))
	}
}

func TestFindings(t *testing.T) {
	now := time.Now()
	m := func(person, topic, content string) *memory {
		return &memory{Person: person, Topic: topic, Content: content, Kind: "fact", SaidBy: "person", CreatedAt: now}
	}
	f := findings([]*memory{
		m("a", "", "The shop ships to Germany and Austria"), m("a", "", "The shop ships to Austria and Germany"),
		m("a", "", "Refunds take 14 days after the return"), m("a", "", "Refunds take 30 days after the return"),
		m("a", "", "Likes to get reports on Monday"), m("a", "", "Does not like to get reports on Monday"),
		m("b", "", "The shop ships to Germany and Austria"), m("b", "", "Write to kim@example.com"),
	}, now)
	if len(f["duplicates"]) != 1 || len(f["conflicts"]) != 2 || len(f["sensitive"]) != 1 || len(f["unused"]) != 0 || len(f["unconfirmed"]) != 0 {
		t.Errorf("%d duplicates, %d conflicts, %d sensitive, %d unused, %d unconfirmed", len(f["duplicates"]), len(f["conflicts"]), len(f["sensitive"]), len(f["unused"]), len(f["unconfirmed"]))
	}
}

func TestAISettings(t *testing.T) {
	good := aiConfig{aiSettings: aiSettings{Provider: "openai", URL: "https://api.openai.com/v1/", Model: "m", Dimensions: 768, Daily: 1}}
	if err := good.check(nil); err != nil || good.URL != "https://api.openai.com/v1" {
		t.Error(err, good.URL)
	}
	for _, u := range []string{"", "http://ollama:11434/v1", "ftp://x/v1", "https://user:pw@example.com/v1", "https://example.com/v1?key=1", "example.com"} {
		c := good
		if c.URL = u; c.check([]string{"other"}) == nil {
			t.Errorf("accepted: %s", u)
		}
	}
	c := good
	if c.URL = "http://ollama:11434/v1"; c.check([]string{"ollama"}) != nil || c.check([]string{"ollama:11434"}) != nil || c.check([]string{"ollama:80"}) == nil {
		t.Error("hosts of the server are allowed by name or by name and port")
	}
	for body, want := range map[string]string{`{"error":{"message":"bad key"}}`: "bad key", `[{"error":{"message":"quota"}}]`: "quota", `{"error":"no model"}`: "no model", `<html> oops </html>`: "<html> oops </html>"} {
		if got := aiMessage([]byte(body)); got != want {
			t.Errorf("%s: %q", body, got)
		}
	}
}
