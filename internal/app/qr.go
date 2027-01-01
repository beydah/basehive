package app

import (
	"errors"
	"fmt"
	"math/bits"
	"strings"
)

// QR code for short texts: byte mode, error correction L. The same as panel/assets/qr.js, for apps that expect a picture.

const qrMax = 230

// version 1-9: data codewords per block, error correction codewords per block, blocks, alignment pattern positions
var qrSpec = []struct {
	data, check, blocks int
	align               []int
}{{19, 7, 1, nil}, {34, 10, 1, []int{6, 18}}, {55, 15, 1, []int{6, 22}}, {80, 20, 1, []int{6, 26}}, {108, 26, 1, []int{6, 30}},
	{68, 18, 2, []int{6, 34}}, {78, 20, 2, []int{6, 22, 38}}, {97, 24, 2, []int{6, 24, 42}}, {116, 30, 2, []int{6, 26, 46}}}

var qrExp, qrLog = func() (e, l [256]int) {
	x := 1
	for i := range 255 {
		e[i], l[x] = x, i
		if x <<= 1; x > 255 {
			x ^= 0x11d
		}
	}
	e[255] = 1
	return
}()

func qrMul(a, b int) int {
	if a == 0 || b == 0 {
		return 0
	}
	return qrExp[(qrLog[a]+qrLog[b])%255]
}

func qrCheck(data []int, n int) []int {
	g := []int{1}
	for i := range n {
		next := append(append([]int{}, g...), 0)
		for j := 1; j < len(next); j++ {
			next[j] ^= qrMul(g[j-1], qrExp[i])
		}
		g = next
	}
	r := append(append([]int{}, data...), make([]int, n)...)
	for i := range data {
		if f := r[i]; f != 0 {
			for j, x := range g {
				r[i+j] ^= qrMul(x, f)
			}
		}
	}
	return r[len(data):]
}

func qrBCH(value, poly uint, n int) uint {
	r := value << n
	for i := bits.Len(r) - 1; i >= n; i = bits.Len(r) - 1 {
		r ^= poly << (i - n)
	}
	return value<<n | r
}

var qrMasks = []func(x, y int) bool{
	func(x, y int) bool { return (x+y)%2 == 0 },
	func(x, y int) bool { return y%2 == 0 },
	func(x, y int) bool { return x%3 == 0 },
	func(x, y int) bool { return (x+y)%3 == 0 },
	func(x, y int) bool { return (y/2+x/3)%2 == 0 },
	func(x, y int) bool { return x*y%2+x*y%3 == 0 },
	func(x, y int) bool { return (x*y%2+x*y%3)%2 == 0 },
	func(x, y int) bool { return ((x+y)%2+x*y%3)%2 == 0 },
}

// qrMatrix returns the rows; true is dark.
func qrMatrix(text string) ([][]bool, error) {
	v := 0
	for i, x := range qrSpec {
		if len(text) <= x.data*x.blocks-2 {
			v = i + 1
			break
		}
	}
	if v == 0 {
		return nil, errors.New("text too long for a QR code")
	}
	spec := qrSpec[v-1]
	total, size := spec.data*spec.blocks, 17+4*v
	// the mode (4 bits), the length (8 bits), the text, an end mark, filler
	words, rest := []int{0x40 | len(text)>>4}, len(text)&15
	for _, b := range []byte(text) {
		words = append(words, rest<<4|int(b)>>4)
		rest = int(b) & 15
	}
	words = append(words, rest<<4)
	for i := 0; len(words) < total; i++ {
		words = append(words, []int{0xec, 0x11}[i%2])
	}
	var checks [][]int
	for i := range spec.blocks {
		checks = append(checks, qrCheck(words[i*spec.data:(i+1)*spec.data], spec.check))
	}
	var stream []int
	for i := range spec.data {
		for b := range spec.blocks {
			stream = append(stream, words[b*spec.data+i])
		}
	}
	for i := range spec.check {
		for _, c := range checks {
			stream = append(stream, c[i])
		}
	}

	m, fixed := make([][]bool, size), make([][]bool, size)
	for i := range m {
		m[i], fixed[i] = make([]bool, size), make([]bool, size)
	}
	set := func(x, y int, on bool) {
		if x >= 0 && y >= 0 && x < size && y < size {
			m[y][x], fixed[y][x] = on, true
		}
	}
	ring := func(x, y int) int { return max(x, -x, y, -y) }
	for _, c := range [][2]int{{3, 3}, {size - 4, 3}, {3, size - 4}} {
		for y := -4; y <= 4; y++ {
			for x := -4; x <= 4; x++ {
				set(c[0]+x, c[1]+y, ring(x, y) != 2 && ring(x, y) != 4)
			}
		}
	}
	for _, cx := range spec.align {
		for _, cy := range spec.align {
			if fixed[cy][cx] { // the corners belong to the large patterns
				continue
			}
			for y := -2; y <= 2; y++ {
				for x := -2; x <= 2; x++ {
					set(cx+x, cy+y, ring(x, y) != 1)
				}
			}
		}
	}
	for i := 8; i < size-8; i++ {
		if !fixed[6][i] {
			set(i, 6, i%2 == 0)
		}
		if !fixed[i][6] {
			set(6, i, i%2 == 0)
		}
	}
	format := func(mask int) {
		f := qrBCH(uint(1<<3|mask), 0x537, 10) ^ 0x5412
		for i := range 15 {
			on := f>>i&1 == 1
			if i < 8 {
				set(size-1-i, 8, on)
			} else {
				set(8, size-15+i, on)
			}
			switch {
			case i < 6:
				set(8, i, on)
			case i < 8:
				set(8, i+1, on)
			case i == 8:
				set(7, 8, on)
			default:
				set(14-i, 8, on)
			}
		}
		set(8, size-8, true)
	}
	format(0)
	if v > 6 {
		f := qrBCH(uint(v), 0x1f25, 12)
		for i := range 18 {
			a, b := i/3, size-11+i%3
			set(a, b, f>>i&1 == 1)
			set(b, a, f>>i&1 == 1)
		}
	}
	var free [][2]int
	for x, up := size-1, true; x > 0; x, up = x-2, !up {
		if x == 6 {
			x--
		}
		for i := range size {
			y := i
			if up {
				y = size - 1 - i
			}
			for _, c := range []int{x, x - 1} {
				if !fixed[y][c] {
					free = append(free, [2]int{c, y})
				}
			}
		}
	}
	var best [][]bool
	low := -1
	for k, rule := range qrMasks {
		for i, c := range free {
			on := i/8 < len(stream) && stream[i/8]>>(7-i%8)&1 == 1
			m[c[1]][c[0]] = on != rule(c[0], c[1])
		}
		format(k)
		if p := qrPenalty(m); low < 0 || p < low {
			low, best = p, make([][]bool, size)
			for i := range m {
				best[i] = append([]bool{}, m[i]...)
			}
		}
	}
	return best, nil
}

// qrPenalty: long runs, 2x2 blocks and an uneven share of dark cells make a code harder to read.
func qrPenalty(m [][]bool) int {
	size, score, dark := len(m), 0, 0
	for a := range size {
		for _, at := range []func(int) bool{func(i int) bool { return m[a][i] }, func(i int) bool { return m[i][a] }} {
			run := 1
			for i := 1; i <= size; i++ {
				if i < size && at(i) == at(i-1) {
					run++
					continue
				}
				if run >= 5 {
					score += run - 2
				}
				run = 1
			}
		}
	}
	for y := range size {
		for x := range size {
			if m[y][x] {
				dark++
			}
			if x > 0 && y > 0 && m[y][x] == m[y][x-1] && m[y][x] == m[y-1][x] && m[y][x] == m[y-1][x-1] {
				score += 3
			}
		}
	}
	d := dark*20 - 10*size*size
	return score + max(d, -d)/(size*size)*10
}

// qrSVG has no "#" and no line breaks: the Supabase client puts it into a data address as it is.
func qrSVG(rows [][]bool) string {
	n := len(rows) + 8 // four light cells on every side
	var p strings.Builder
	for y, r := range rows {
		for x, on := range r {
			if on {
				fmt.Fprintf(&p, "M%d %dh1v1h-1z", x+4, y+4)
			}
		}
	}
	return fmt.Sprintf(`<svg xmlns="http://www.w3.org/2000/svg" width="%d" height="%d" viewBox="0 0 %d %d" shape-rendering="crispEdges"><path fill="white" d="M0 0h%dv%dH0z"/><path fill="black" d="%s"/></svg>`, n*5, n*5, n, n, n, n, p.String())
}
