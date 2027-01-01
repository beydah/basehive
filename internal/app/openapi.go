package app

import (
	"context"
	"fmt"
	"net/http"
	"slices"
	"strings"

	"github.com/jackc/pgx/v5"

	"github.com/beydah/basehive/internal/rest"
)

// Descriptions of the data API for other programs: OpenAPI for tools such as Dify, n8n and Postman, llms.txt for AI assistants.
// Both need a key and show only what this key can reach: the names of tables and columns already say a lot about a company.

// reachable lists the tables with at least one row a role could see, and the functions it may call.
func (s *Server) reachable(ctx context.Context, role string) (tables []*rest.Table, funcs []*rest.Func, err error) {
	rows, err := s.db.Sys.Query(ctx, `select c.relname::text from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'v', 'm', 'f', 'p') and not c.relispartition
			and has_table_privilege($1::text, c.oid, 'select') and ($1 = 'service_role' or c.relkind in ('v', 'm', 'f') or not c.relrowsecurity
				or exists (select 1 from pg_policy p where p.polrelid = c.oid and (p.polroles = '{0}' or $1::text::regrole = any(p.polroles))))
		union all select '()' || p.proname from pg_proc p where p.pronamespace = 'public'::regnamespace and has_function_privilege($1::text, p.oid, 'execute')`, role)
	if err != nil {
		return nil, nil, err
	}
	names, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return nil, nil, err
	}
	slices.Sort(names)
	c := s.db.Cache()
	for _, n := range slices.Compact(names) {
		if f, ok := strings.CutPrefix(n, "()"); ok {
			funcs = append(funcs, c.Overloads("public", f)...)
		} else if t := c.Table("public", n); t != nil {
			tables = append(tables, t)
		}
	}
	return tables, funcs, nil
}

// shortType leaves out the schemas that every connection of a project searches anyway.
func shortType(t string) string {
	for _, s := range []string{"public.", "extensions."} {
		t = strings.TrimPrefix(t, s)
	}
	return t
}

func jsonType(t string) map[string]any {
	if e, ok := strings.CutSuffix(t, "[]"); ok {
		return map[string]any{"type": "array", "items": jsonType(e)}
	}
	base, _, _ := strings.Cut(t, "(")
	switch strings.TrimSpace(base) {
	case "smallint", "integer", "bigint":
		return map[string]any{"type": "integer"}
	case "real", "double precision", "numeric":
		return map[string]any{"type": "number"}
	case "boolean":
		return map[string]any{"type": "boolean"}
	case "json", "jsonb":
		return map[string]any{"description": "any JSON"}
	case "uuid":
		return map[string]any{"type": "string", "format": "uuid"}
	case "date":
		return map[string]any{"type": "string", "format": "date"}
	case "timestamp with time zone":
		return map[string]any{"type": "string", "format": "date-time"}
	case "text", "character varying", "character":
		return map[string]any{"type": "string"}
	}
	return map[string]any{"type": "string", "description": shortType(t)}
}

func openAPI(title, address string, tables []*rest.Table, funcs []*rest.Func) map[string]any {
	object := map[string]any{"type": "object"}
	query := func(name, desc, example string) map[string]any {
		return map[string]any{"name": name, "in": "query", "description": desc, "schema": map[string]any{"type": "string"}, "example": example}
	}
	answer := func(desc string, schema any) map[string]any {
		return map[string]any{"description": desc, "content": map[string]any{"application/json": map[string]any{"schema": schema}}}
	}
	send := func(schema any) map[string]any {
		return map[string]any{"required": true, "content": map[string]any{"application/json": map[string]any{"schema": schema}}}
	}
	failed := map[string]any{"$ref": "#/components/responses/Error"}
	paths, schemas := map[string]any{}, map[string]any{}
	for _, t := range tables {
		props, required := map[string]any{}, []string{}
		params := []any{query("select", "Columns and related tables, for example id,name,category(name)", "*"), query("order", "For example created_at.desc", ""), query("limit", "Number of rows", "20"), query("offset", "Rows to skip", "0")}
		filters := []any{}
		for _, c := range t.Columns {
			x := jsonType(c.Type)
			if c.Generated {
				x["readOnly"] = true
			} else if !c.Nullable && !c.HasDefault {
				required = append(required, c.Name)
			}
			props[c.Name] = x
			if !slices.Contains([]string{"select", "order", "limit", "offset", "on_conflict", "columns", "and", "or", "not"}, c.Name) {
				filters = append(filters, query(c.Name, "Filter: eq., neq., gt., gte., lt., lte., like., ilike., in.(a,b), is.null", ""))
			}
		}
		for _, f := range filters {
			delete(f.(map[string]any), "example")
		}
		s := map[string]any{"type": "object", "properties": props}
		if len(required) > 0 {
			s["required"] = required
		}
		schemas[t.Name] = s
		ref := map[string]any{"$ref": "#/components/schemas/" + strings.NewReplacer("~", "~0", "/", "~1").Replace(t.Name)}
		rows := map[string]any{"type": "array", "items": ref}
		prefer := map[string]any{"name": "Prefer", "in": "header", "description": "return=representation sends the rows back", "schema": map[string]any{"type": "string"}, "example": "return=representation"}
		op := func(id, sum string, params []any, in any, ok map[string]any) map[string]any {
			o := map[string]any{"operationId": id + "_" + t.Name, "summary": sum + " " + t.Name, "tags": []string{t.Name}, "parameters": params, "responses": merge(ok, map[string]any{"default": failed})}
			if in != nil {
				o["requestBody"] = send(in)
			}
			return o
		}
		item := map[string]any{"get": op("read", "Read rows of", append(params, filters...), nil, map[string]any{"200": answer("Rows", rows)})}
		if t.Kind == "r" || t.Kind == "p" {
			item["post"] = op("add", "Add rows to", []any{prefer}, map[string]any{"oneOf": []any{ref, rows}}, map[string]any{"201": answer("Added", rows)})
			item["patch"] = op("change", "Change the rows that match the filters in", append([]any{prefer}, filters...), object, map[string]any{"200": answer("Changed rows", rows), "204": map[string]any{"description": "Changed"}})
			item["delete"] = op("remove", "Delete the rows that match the filters from", append([]any{prefer}, filters...), nil, map[string]any{"200": answer("Deleted rows", rows), "204": map[string]any{"description": "Deleted"}})
		}
		paths["/rest/v1/"+t.Name] = item
	}
	for _, f := range funcs {
		if paths["/rest/v1/rpc/"+f.Name] != nil {
			continue // another variant of the same name
		}
		props, required := map[string]any{}, []string{}
		for _, a := range f.Args {
			props[a.Name] = jsonType(a.Type)
			if !a.HasDefault {
				required = append(required, a.Name)
			}
		}
		in := map[string]any{"type": "object", "properties": props}
		if len(required) > 0 {
			in["required"] = required
		}
		paths["/rest/v1/rpc/"+f.Name] = map[string]any{"post": map[string]any{"operationId": "call_" + f.Name, "summary": "Call the function " + f.Name, "tags": []string{"functions"}, "requestBody": send(in),
			"responses": map[string]any{"200": answer("Result", map[string]any{}), "default": failed}}}
	}
	if slices.ContainsFunc(tables, func(t *rest.Table) bool { return t.Name == "chunks" }) {
		in := map[string]any{"type": "object", "required": []string{"query"}, "properties": map[string]any{"query": map[string]any{"type": "string", "description": "A question in any words"}, "limit": map[string]any{"type": "integer", "default": 8}, "filter": map[string]any{"type": "object", "description": "Metadata the document must have"}}}
		paths["/functions/v1/search"] = map[string]any{"post": map[string]any{"operationId": "search_documents", "summary": "Search the documents by words and by meaning", "tags": []string{"functions"}, "requestBody": send(in),
			"responses": map[string]any{"200": answer("The parts that fit best", object), "default": failed}}}
	}
	return map[string]any{
		"openapi": "3.1.0", "info": map[string]any{"title": title, "version": Version, "description": "Data API of this BaseHive project. Row level security decides which rows a key sees."},
		"servers": []any{map[string]any{"url": address}}, "security": []any{map[string]any{"key": []string{}}, map[string]any{"key": []string{}, "user": []string{}}}, "paths": paths,
		"components": map[string]any{"schemas": schemas,
			"responses": map[string]any{"Error": answer("Error", map[string]any{"type": "object", "properties": map[string]any{"code": map[string]any{"type": "string"}, "message": map[string]any{"type": "string"}, "details": map[string]any{}, "hint": map[string]any{}}})},
			"securitySchemes": map[string]any{"key": map[string]any{"type": "apiKey", "in": "header", "name": "apikey", "description": "Publishable key; a secret key only on a server"},
				"user": map[string]any{"type": "http", "scheme": "bearer", "description": "Access token of a signed-in user"}}},
	}
}

func merge(a, b map[string]any) map[string]any {
	for k, v := range b {
		a[k] = v
	}
	return a
}

func llmsText(p *Project, address string, role string, tables []*rest.Table, funcs []*rest.Func) string {
	var b strings.Builder
	line := func(f string, a ...any) { fmt.Fprintf(&b, f+"\n", a...) }
	line("# %s", strings.Join(strings.Fields(p.Name), " "))
	line("\n> A BaseHive project: Postgres with a REST API, sign-in, files and realtime. Works with the client library @supabase/supabase-js.")
	line("\n- Address: %s", address)
	line("- Client: `createClient(%q, \"<publishable key>\")`", address)
	line("- Every request needs the header `apikey`. After signing in also `Authorization: Bearer <access token>`.")
	line("- Row level security decides which rows are visible. This page shows what the role `%s` can reach.", role)
	line("- OpenAPI: %s/rest/v1/", address)
	line("\n## Tables\n")
	if len(tables) == 0 {
		line("None for this role. A signed-in user or the secret key may see more.")
	}
	for _, t := range tables {
		var cols []string
		for _, c := range t.Columns {
			x := c.Name + " " + shortType(c.Type)
			if slices.Contains(t.PK, c.Name) {
				x += " (key)"
			} else if !c.Nullable && !c.HasDefault && !c.Generated {
				x += " (required)"
			}
			cols = append(cols, x)
		}
		line("- `%s`: %s", t.Name, strings.Join(cols, ", "))
	}
	if len(funcs) > 0 {
		line("\n## Functions\n\nCall them with `db.rpc(name, arguments)`.\n")
		for _, f := range funcs {
			var args []string
			for _, a := range f.Args {
				x := a.Name + " " + shortType(a.Type)
				if a.HasDefault {
					x += " (optional)"
				}
				args = append(args, x)
			}
			line("- `%s`(%s)", f.Name, strings.Join(args, ", "))
		}
	}
	line("\n## Examples\n\n```js")
	t := "table"
	if len(tables) > 0 {
		t = tables[0].Name
	}
	line("const { data, error } = await db.from(%q).select().limit(20);", t)
	line("await db.auth.signInWithPassword({ email, password });")
	if slices.ContainsFunc(tables, func(t *rest.Table) bool { return t.Name == "chunks" }) {
		line("const found = await db.functions.invoke(\"search\", { body: { query: \"How do refunds work?\", limit: 5 } });")
	}
	line("```")
	return b.String()
}

// describe answers GET /rest/v1/ and GET /llms.txt. The key may stand in the address, because many programs only accept a link; a secret key may not.
func (s *Server) describeAPI(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	var id Identity
	var e *rest.APIError
	if k := r.URL.Query().Get("apikey"); k != "" && r.Header.Get("Apikey") == "" {
		if strings.HasPrefix(k, "bh_secret_") {
			e = rest.Errf(401, "secret_key_in_address", "A secret key does not belong in an address. Send it in the apikey header or use a publishable key.")
		} else {
			id, e = s.identify(r, k, bearer(r))
		}
	} else {
		id, e = s.requestIdentity(r)
	}
	if e != nil {
		restErr(w, e)
		return
	}
	tables, funcs, err := s.reachable(r.Context(), id.Role)
	if err != nil {
		restErr(w, dbError(err, false))
		return
	}
	p := s.project()
	if r.URL.Path == "/llms.txt" {
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.Write([]byte(llmsText(p, s.cfg.URL, id.Role, tables, funcs)))
		return
	}
	writeJSON(w, 200, openAPI(p.Name, s.cfg.URL, tables, funcs))
}
