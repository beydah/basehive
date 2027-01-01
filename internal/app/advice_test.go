package app

import (
	"strings"
	"testing"
)

func TestIndexIdea(t *testing.T) {
	for _, x := range []struct{ filter, sort, join, want string }{
		{"(t.kind = 5)", "", "", "kind"},
		{"((t.kind = $1) AND ((t.title)::text = 'a) AND (t.x = 1'::text))", "", "", "kind, title"},
		{"((t.created_at > now()) AND (t.kind = 5))", "", "", "kind, created_at"},
		{"(t.kind = 5)", "t.created_at DESC NULLS LAST", "", "kind, created_at desc nulls last"},
		{"", "t.created_at DESC", "", "created_at desc"},
		{"((t.kind = 5) OR (t.title = 'a'::text))", "", "", ""},
		{"(t.done IS NULL)", "", "", ""},
		{"(t.\"order\" = 5)", "", "", `"order"`},
		{"(t.\"Full \"\"name\"\"\" = ''::text)", "", "", `"Full ""name"""`},
		{"(lower(t.email) = 'a@example.com'::text)", "", "", "lower(email)"},
		{"(lower((t.email)::text) = 'a@example.com'::text)", "", "", "lower(email)"},
		{"(t.data @> '{\"a\": 1}'::jsonb)", "", "", "gin data"},
		{"(t.fts @@ '''x'''::tsquery)", "", "", "gin fts"},
		{"(other.kind = 5)", "", "", ""},
		{"", "((t.embedding <=> '[1,2]'::extensions.vector))", "", "hnsw embedding vector_cosine_ops"},
		{"", "((t.embedding <-> $1))", "", "hnsw embedding vector_l2_ops"},
		{"", "", "(t.customer_id = c.id)", "customer_id"},
		{"", "", "((c.id = t.customer_id) AND (c.a = c.b))", "customer_id"},
	} {
		n := scanStep{planNode: planNode{Alias: "t", Filter: x.filter}}
		if x.sort != "" {
			n.sort = []string{x.sort}
		}
		if x.join != "" {
			n.join, n.other = andParts(x.join), 3
		}
		got := ""
		if i := n.idea(10000); i != nil {
			got = strings.TrimSpace(i.method + " " + strings.Join(i.keys, ", "))
		}
		if got != x.want {
			t.Errorf("%s | %s | %s: want %q, got %q", x.filter, x.sort, x.join, x.want, got)
		}
	}
}
