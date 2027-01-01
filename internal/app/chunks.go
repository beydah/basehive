package app

import (
	"regexp"
	"strings"
	"unicode"
)

// Cutting a document into parts for the search. Parts follow the headings; code blocks and tables stay whole as long as possible.

const (
	chunkTarget  = 800  // characters: about 200 tokens, one thought
	chunkMax     = 3000 // a code block or table may be this long
	chunkHeading = 300
	chunkOverlap = 120 // of the end of a part that is repeated in the next one of the same section
)

type chunk struct{ Heading, Content string }

var (
	mdHeading = regexp.MustCompile(`^(#{1,6})\s+(.+?)\s*#*\s*$`)
	mdFence   = regexp.MustCompile("^\\s*(```+|~~~+)")
	mdRule    = regexp.MustCompile(`^\s*\|?[\s:|-]+\|[\s:|-]*$`)
)

func chunkText(title, text string) (out []chunk) {
	text = strings.ToValidUTF8(strings.ReplaceAll(strings.ReplaceAll(text, "\r\n", "\n"), "\x00", ""), "")
	title = clipText(title, chunkHeading)
	path := []string{}
	heading := func() string {
		h := []string{}
		for _, x := range append([]string{title}, path...) {
			if x != "" && (len(h) == 0 || h[len(h)-1] != x) { // "# Title" at the start repeats the title
				h = append(h, x)
			}
		}
		return clipText(strings.Join(h, " > "), chunkHeading)
	}
	var part []string // blocks of the part that is being filled
	size := 0
	flush := func() {
		if t := strings.TrimSpace(strings.Join(part, "\n\n")); t != "" {
			out = append(out, chunk{heading(), t})
		}
		part, size = nil, 0
	}
	add := func(block string, whole bool) {
		block = strings.Trim(block, "\n")
		if strings.TrimSpace(block) == "" {
			return
		}
		pieces := []string{block}
		if n := len([]rune(block)); whole && n > chunkMax {
			pieces = splitLines(block)
		} else if !whole && n > chunkTarget {
			pieces = splitSentences(block)
		}
		for _, p := range pieces {
			n := len([]rune(p))
			if size > 0 && size+n > chunkTarget {
				last := part[len(part)-1]
				flush()
				if !whole {
					if o := lastWords(last, chunkOverlap); o != "" {
						part, size = []string{o}, len([]rune(o))
					}
				}
			}
			part, size = append(part, p), size+n
		}
	}
	var block []string
	end := func(whole bool) { add(strings.Join(block, "\n"), whole); block = nil }
	fence, table := "", false
	for line := range strings.SplitSeq(text, "\n") {
		if fence != "" {
			block = append(block, line)
			if t := strings.TrimSpace(line); strings.HasPrefix(t, fence) && strings.Trim(t, fence[:1]) == "" {
				fence = ""
				end(true)
			}
			continue
		}
		isTable := strings.HasPrefix(strings.TrimSpace(line), "|")
		if isTable != table {
			end(table)
			table = isTable
		}
		switch m := mdHeading.FindStringSubmatch(line); {
		case mdFence.MatchString(line):
			end(false)
			fence = mdFence.FindStringSubmatch(line)[1]
			block = []string{line}
		case m != nil:
			end(false)
			flush()
			level := len(m[1])
			for len(path) >= level {
				path = path[:len(path)-1]
			}
			for len(path) < level-1 { // a skipped level
				path = append(path, "")
			}
			path = append(path, clipText(m[2], chunkHeading))
		case strings.TrimSpace(line) == "":
			end(table)
		default:
			block = append(block, line)
		}
	}
	end(fence != "" || table)
	flush()
	return out
}

// splitLines cuts a long table or code block; the head of a table is repeated in every piece.
func splitLines(s string) (out []string) {
	lines := strings.Split(s, "\n")
	var head []string
	if len(lines) > 2 && mdRule.MatchString(lines[1]) && len(lines[0])+len(lines[1]) < chunkTarget { // a longer one would fill every piece
		head, lines = lines[:2], lines[2:]
	}
	cur, n := append([]string{}, head...), 0
	for _, l := range lines {
		for r := []rune(l); ; r = r[chunkMax:] { // a single line longer than a part
			more := len(r) > chunkMax
			if more {
				l = string(r[:chunkMax])
			} else {
				l = string(r)
			}
			if n > 0 && n+len([]rune(l)) > chunkTarget*2 {
				out = append(out, strings.Join(cur, "\n"))
				cur, n = append([]string{}, head...), 0
			}
			cur, n = append(cur, l), n+len([]rune(l))
			if !more {
				break
			}
		}
	}
	return append(out, strings.Join(cur, "\n"))
}

// splitSentences cuts text at the ends of sentences, then at spaces, and in the worst case anywhere.
func splitSentences(s string) (out []string) {
	r := []rune(s)
	for len(r) > chunkTarget {
		cut := 0
		for i := chunkTarget; i > chunkTarget/3; i-- {
			if strings.ContainsRune("。！？\n", r[i-1]) || strings.ContainsRune(".!?;:", r[i-1]) && unicode.IsSpace(r[i]) {
				cut = i
				break
			}
		}
		for i := chunkTarget; cut == 0 && i > chunkTarget/3; i-- {
			if unicode.IsSpace(r[i]) {
				cut = i
			}
		}
		if cut == 0 {
			cut = chunkTarget
		}
		out = append(out, strings.TrimSpace(string(r[:cut])))
		for r = r[cut:]; len(r) > 0 && unicode.IsSpace(r[0]); {
			r = r[1:]
		}
	}
	if len(r) > 0 {
		out = append(out, string(r))
	}
	return out
}

// lastWords is the end of a text from the start of a word.
func lastWords(s string, n int) string {
	r := []rune(s)
	if len(r) <= n {
		return ""
	}
	r = r[len(r)-n:]
	for i, x := range r {
		if unicode.IsSpace(x) {
			return strings.TrimSpace(string(r[i:]))
		}
	}
	return ""
}
