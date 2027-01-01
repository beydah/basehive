package app

import (
	"encoding/json"
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"testing"
)

var (
	verb = regexp.MustCompile(`%(\.\d+)?[a-z]|\x01`)
	hole = regexp.MustCompile(`\{\d\}`)
)

// numbered turns "%d of " + x into "{0} of {1}", the form the dictionaries use.
func numbered(s string) string {
	i := -1
	return verb.ReplaceAllStringFunc(s, func(string) string { i++; return "{" + strconv.Itoa(i) + "}" })
}

func literal(e ast.Expr) string {
	switch x := e.(type) {
	case *ast.BasicLit:
		if s, err := strconv.Unquote(x.Value); err == nil && x.Kind == token.STRING {
			return s
		}
	case *ast.BinaryExpr:
		return literal(x.X) + literal(x.Y)
	case *ast.CallExpr:
		if f, ok := x.Fun.(*ast.SelectorExpr); ok && f.Sel.Name == "Sprintf" {
			return literal(x.Args[0])
		}
	}
	return "\x01"
}

// serverTexts reads the source: needed are the texts that people see in the panel, in emails and on pages; known are all sentences.
func serverTexts(t *testing.T) (needed, known map[string]string) {
	needed, known = map[string]string{}, map[string]string{}
	files, _ := filepath.Glob("*.go")
	set := token.NewFileSet()
	for _, f := range files {
		if strings.HasSuffix(f, "_test.go") {
			continue
		}
		src, err := parser.ParseFile(set, f, nil, 0)
		if err != nil {
			t.Fatal(err)
		}
		need := func(e ast.Expr) {
			if s := literal(e); strings.ContainsAny(strings.ReplaceAll(s, "\x01", ""), "abcdefghijklmnopqrstuvwxyz") {
				needed[numbered(s)] = set.Position(e.Pos()).String()
			}
		}
		ast.Inspect(src, func(n ast.Node) bool {
			switch x := n.(type) {
			case *ast.BasicLit, *ast.BinaryExpr:
				known[numbered(literal(x.(ast.Expr)))] = f
			case *ast.CompositeLit:
				if id, ok := x.Type.(*ast.Ident); ok && (id.Name == "httpError" || id.Name == "authError") && len(x.Elts) == 3 {
					need(x.Elts[2])
				}
				if id, ok := x.Type.(*ast.Ident); ok && id.Name == "platformError" && len(x.Elts) == 2 {
					need(x.Elts[1])
				}
				if id, ok := x.Type.(*ast.Ident); ok && (id.Name == "aiError" || id.Name == "finding") && len(x.Elts) > 0 {
					if kv, ok := x.Elts[0].(*ast.KeyValueExpr); ok {
						need(kv.Value)
					} else {
						need(x.Elts[0])
					}
				}
			case *ast.CallExpr:
				name := ""
				switch g := x.Fun.(type) {
				case *ast.Ident:
					name = g.Name
				case *ast.SelectorExpr:
					name = g.Sel.Name
				}
				switch name {
				case "say", "bad":
					need(x.Args[0])
				case "New", "Errorf": // what went wrong with an update is kept and shown later
					if (f == "updates.go" || f == "installers.go") && len(x.Args) > 0 && regexp.MustCompile(`^[A-Z]`).MatchString(literal(x.Args[0])) {
						need(x.Args[0])
					}
				case "translate":
					need(x.Args[1])
				case "buildMail":
					for _, a := range x.Args[2:] {
						need(a)
					}
				case "authPage":
					need(x.Args[3])
					need(x.Args[4])
				}
			case *ast.ValueSpec:
				if x.Names[0].Name == "mailTexts" {
					for _, row := range x.Values[0].(*ast.CompositeLit).Elts {
						for _, e := range row.(*ast.KeyValueExpr).Value.(*ast.CompositeLit).Elts {
							need(e)
						}
					}
				}
			}
			return true
		})
	}
	b, err := os.ReadFile("advisor.sql")
	if err != nil {
		t.Fatal(err)
	}
	for _, m := range regexp.MustCompile(`'([A-Z][^']{20,})'( \|\| .+? \|\| '([^']*)')?`).FindAllStringSubmatch(string(b), -1) {
		s := m[1]
		if m[2] != "" {
			s += "{0}" + m[3]
		}
		needed[s] = "advisor.sql"
	}
	for k, v := range needed {
		known[k] = v
	}
	return needed, known
}

// Every text of the server exists in every language, and the dictionaries hold nothing that is not used any more.
func TestServerDictionaries(t *testing.T) {
	needed, known := serverTexts(t)
	if len(needed) < 150 {
		t.Fatalf("only %d texts found: the search is broken", len(needed))
	}
	files, _ := filepath.Glob("panel/assets/i18n/*.server.json")
	if len(files) == 0 {
		t.Fatal("no dictionaries")
	}
	for _, f := range files {
		b, err := os.ReadFile(f)
		if err != nil {
			t.Fatal(err)
		}
		words := map[string]string{}
		if err := json.Unmarshal(b, &words); err != nil {
			t.Fatal(f, err)
		}
		for s, at := range needed {
			if words[s] == "" {
				t.Errorf("%s: %s: no translation for %q", f, at, s)
			}
		}
		for k, v := range words {
			if known[k] == "" {
				t.Errorf("%s: not used any more: %q", f, k)
			}
			a, b := hole.FindAllString(k, -1), hole.FindAllString(v, -1)
			slices.Sort(a)
			slices.Sort(b)
			if !slices.Equal(slices.Compact(a), slices.Compact(b)) {
				t.Errorf("%s: the arguments differ: %q", f, k)
			}
		}
	}
}
