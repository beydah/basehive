package app

import (
	"math"
	"math/bits"
	"regexp"
	"slices"
	"strings"
	"unicode"
)

// Comparing short texts: by their words and by their vectors. A memory belongs to one person and is small,
// so all of it is compared in Go; there is no index and no dependency on the vector extension.

// wordsOf returns the distinct words of a text in lower case; only the first six letters count, so that "refunds" meets "refund".
// Chinese, Japanese and Korean are written without spaces: pairs of characters stand in for words.
func wordsOf(s string) []string {
	var out []string
	var w, cjk []rune
	endWord := func() {
		if len(w) > 1 || len(w) == 1 && unicode.IsDigit(w[0]) {
			out = append(out, string(w[:min(len(w), 6)]))
		}
		w = w[:0]
	}
	endCJK := func() {
		for i := 0; i+1 < len(cjk); i++ {
			out = append(out, string(cjk[i:i+2]))
		}
		if len(cjk) == 1 {
			out = append(out, string(cjk))
		}
		cjk = cjk[:0]
	}
	for _, r := range strings.ToLower(s) {
		switch {
		case unicode.In(r, unicode.Han, unicode.Hiragana, unicode.Katakana, unicode.Hangul):
			endWord()
			cjk = append(cjk, r)
		case unicode.IsLetter(r) || unicode.IsDigit(r):
			endCJK()
			w = append(w, r)
		case unicode.Is(unicode.Mn, r): // the dot that is left of a Turkish İ
		default:
			endWord()
			endCJK()
		}
	}
	endWord()
	endCJK()
	slices.Sort(out)
	return slices.Compact(out)
}

// overlap is the share of common words in two sorted lists (Jaccard).
func overlap(a, b []string) float64 {
	n, i, j := 0, 0, 0
	for i < len(a) && j < len(b) {
		switch c := strings.Compare(a[i], b[j]); {
		case c == 0:
			n, i, j = n+1, i+1, j+1
		case c < 0:
			i++
		default:
			j++
		}
	}
	if len(a)+len(b) == n {
		return 0
	}
	return float64(n) / float64(len(a)+len(b)-n)
}

// sketch is a small picture of a word list: most pairs are ruled out without comparing the words.
type sketch [4]uint64

func sketchOf(words []string) (s sketch) {
	for _, w := range words {
		h := uint64(14695981039346656037)
		for i := 0; i < len(w); i++ {
			h = (h ^ uint64(w[i])) * 1099511628211
		}
		h ^= h >> 32
		s[h>>6&3] |= 1 << (h & 63)
	}
	return s
}

func (a sketch) near(b sketch) float64 {
	var and, or int
	for i := range a {
		and, or = and+bits.OnesCount64(a[i]&b[i]), or+bits.OnesCount64(a[i]|b[i])
	}
	return float64(and) / float64(max(or, 1))
}

// packVector keeps one signed byte per dimension. The length does not matter for the cosine, and the loss is below one percent.
func packVector(v []float32) []byte {
	var top float32
	for _, x := range v {
		top = max(top, x, -x)
	}
	if top == 0 {
		return make([]byte, len(v))
	}
	b := make([]byte, len(v))
	for i, x := range v {
		b[i] = byte(int8(math.Round(float64(x / top * 127))))
	}
	return b
}

func cosine(a, b []byte) float64 {
	if len(a) != len(b) || len(a) == 0 {
		return 0
	}
	var dot, aa, bb int64
	for i := range a {
		x, y := int64(int8(a[i])), int64(int8(b[i]))
		dot, aa, bb = dot+x*y, aa+x*x, bb+y*y
	}
	if aa == 0 || bb == 0 {
		return 0
	}
	return float64(dot) / math.Sqrt(float64(aa)*float64(bb))
}

// ---- things that do not belong in a memory ----

var (
	secretShapes = regexp.MustCompile(`-----BEGIN [A-Z ]*PRIVATE KEY|\bbh_(secret|agent|session)_\w{8}|\bsk-[\w-]{16}|\b(sk|rk|pk)_(live|test)_\w{8}|\bgh[pousr]_\w{20}|\bgithub_pat_\w{20}|\bAKIA[0-9A-Z]{16}\b|\bAIza[\w-]{30}|\bxox[abprs]-[\w-]{10}|\beyJ[\w-]{10,}\.eyJ[\w-]{10,}\.|://[^/\s:@]+:[^/\s@]+@`)
	secretWords  = regexp.MustCompile(`(?i)(?:^|\P{L})(pass ?word|passwd|pass ?phrase|şifre(si|m|n|miz)?|parola(sı|m|n|mız)?|api[ _-]?key|secret[ _-]?key|access[ _-]?token|pin( code| kodu)?)\s*(is|=|:|olarak)\s*["'` + "`" + `]?\S{4,}`)
	cardShape    = regexp.MustCompile(`\b\d(?:[ -]?\d){12,18}\b`)
	ibanShape    = regexp.MustCompile(`\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){3,7}(?: ?[A-Z0-9]{1,3})?\b`)
	emailShape   = regexp.MustCompile(`[\w.+-]+@[\w-]+\.[\w.-]+\w`)
	phoneShape   = regexp.MustCompile(`(?:^|[^\w.])(\+\d[\d ()-]{8,}\d|0\d{3}[ -]?\d{3}[ -]?\d{2}[ -]?\d{2})\b`)
	healthWords  = regexp.MustCompile(`(?i)(^|\P{L})(diagnos|depress|pregnan|cancer|diabet|disabilit|medication|therap(y|ist)|illness|hastal|hamile|kanser|şeker hasta|engelli|ilaç|terapi|depresyon|teşhis|ameliyat)`)
)

func luhn(s string) bool {
	sum, n := 0, 0
	for i := len(s) - 1; i >= 0; i-- {
		if s[i] < '0' || s[i] > '9' {
			continue
		}
		d := int(s[i] - '0')
		if n%2 == 1 {
			if d *= 2; d > 9 {
				d -= 9
			}
		}
		sum, n = sum+d, n+1
	}
	return n >= 13 && sum%10 == 0
}

// looksSecret: a memory is shown to agents again and again, so passwords, keys and card numbers are refused.
func looksSecret(s string) bool {
	return secretShapes.MatchString(s) || secretWords.MatchString(s) || slices.ContainsFunc(cardShape.FindAllString(s, -1), luhn)
}

// sensitive names what a reviewer should look at; empty if there is nothing.
func sensitive(s string) string {
	switch {
	case looksSecret(s):
		return "Looks like a password, a key or a card number"
	case ibanShape.MatchString(s):
		return "Looks like an account number"
	case healthWords.MatchString(s):
		return "May be about somebody's health"
	case phoneShape.MatchString(s):
		return "Contains a phone number"
	case emailShape.MatchString(s):
		return "Contains an email address"
	}
	return ""
}

var (
	numbersIn = regexp.MustCompile(`\d+(?:[.,:]\d+)*`)
	negation  = regexp.MustCompile(`(?i)(^|\P{L})(not|no|never|don't|doesn't|isn't|cannot|can't|without|stop(ped)?|değil|yok|asla|hiç|istemiyor|sevmiyor|kullanmıyor)(\P{L}|$)`)
)

// contradict is a guess: two texts about the same thing that differ in a number or in a "not".
func contradict(a, b string) bool {
	if negation.MatchString(a) != negation.MatchString(b) {
		return true
	}
	x, y := numbersIn.FindAllString(a, -1), numbersIn.FindAllString(b, -1)
	return len(x) > 0 && len(y) > 0 && !slices.Equal(x, y)
}
