package app

import (
	"encoding/json"
	"io/fs"
	"maps"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"sync"
)

// The API always answers in English and the panel translates what it shows. Only pages and emails written by the
// server itself need a language here; they use the same dictionaries as the panel: panel/assets/i18n/<lang>.server.json
var dictionaries = sync.OnceValue(func() map[string]map[string]string {
	all := map[string]map[string]string{}
	files, _ := fs.Glob(panelFS, "panel/assets/i18n/*.server.json")
	for _, f := range files {
		b, err := panelFS.ReadFile(f)
		if err != nil {
			continue
		}
		m := map[string]string{}
		if json.Unmarshal(b, &m) == nil {
			all[strings.TrimSuffix(f[strings.LastIndex(f, "/")+1:], ".server.json")] = m
		}
	}
	return all
})

func dictionaryNames() []string { return slices.Sorted(maps.Keys(dictionaries())) }

// translate returns the text in the given language, or the English text itself if there is no translation. {0} is an argument.
func translate(lang, s string, args ...string) string {
	if v := dictionaries()[lang][s]; v != "" {
		s = v
	}
	for i, a := range args {
		s = strings.ReplaceAll(s, "{"+strconv.Itoa(i)+"}", a)
	}
	return s
}

// pageLang picks the first language of the browser that we have a dictionary for.
func pageLang(r *http.Request) string {
	for _, x := range strings.Split(r.Header.Get("Accept-Language"), ",") {
		l, _, _ := strings.Cut(strings.TrimSpace(x), ";")
		l, _, _ = strings.Cut(strings.ToLower(l), "-")
		if l == "en" {
			break
		}
		if _, ok := dictionaries()[l]; ok {
			return l
		}
	}
	return "en"
}
