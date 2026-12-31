// QR code for short texts (byte mode, error correction L, up to 230 bytes), so that the sign-in secret never leaves the page.
const SPEC = [
  // version 1-9: data codewords per block, error correction codewords per block, blocks, alignment pattern positions
  [19, 7, 1, []],
  [34, 10, 1, [6, 18]],
  [55, 15, 1, [6, 22]],
  [80, 20, 1, [6, 26]],
  [108, 26, 1, [6, 30]],
  [68, 18, 2, [6, 34]],
  [78, 20, 2, [6, 22, 38]],
  [97, 24, 2, [6, 24, 42]],
  [116, 30, 2, [6, 26, 46]],
];
const EXP = [1],
  LOG = [];
for (let i = 0; i < 255; i++) {
  LOG[EXP[i]] = i;
  EXP[i + 1] = (EXP[i] << 1) ^ (EXP[i] > 127 ? 0x11d : 0);
}
const mul = (a, b) => (a && b ? EXP[(LOG[a] + LOG[b]) % 255] : 0);
function errorCorrection(data, n) {
  let g = [1];
  for (let i = 0; i < n; i++) g = [...g, 0].map((x, j) => x ^ (j ? mul(g[j - 1], EXP[i]) : 0));
  const r = [...data, ...Array(n).fill(0)];
  for (let i = 0; i < data.length; i++) {
    const f = r[i];
    if (f) g.forEach((x, j) => (r[i + j] ^= mul(x, f)));
  }
  return r.slice(data.length);
}
const checksum = (value, poly, bits) => {
  let r = value << bits;
  for (let i = 31 - Math.clz32(r); r && i >= bits; i = 31 - Math.clz32(r)) r ^= poly << (i - bits);
  return (value << bits) | r;
};
const MASKS = [
  (x, y) => (x + y) % 2,
  (x, y) => y % 2,
  (x) => x % 3,
  (x, y) => (x + y) % 3,
  (x, y) => ((y >> 1) + Math.floor(x / 3)) % 2,
  (x, y) => ((x * y) % 2) + ((x * y) % 3),
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2,
  (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2,
];

/** Rows of 0 and 1. */
export function qrMatrix(text) {
  const bytes = [...new TextEncoder().encode(text)],
    v = SPEC.findIndex(([d, , b]) => bytes.length <= d * b - 2) + 1;
  if (!v) throw new Error("text too long for a QR code");
  const [perBlock, ec, blocks, align] = SPEC[v - 1],
    total = perBlock * blocks,
    size = 17 + 4 * v;
  // the mode (4 bits), the length (8 bits), the text, an end mark, filler
  const words = [0x40 | (bytes.length >> 4)];
  [bytes.length, ...bytes].forEach((x, i, all) => {
    if (i) words.push(((all[i - 1] & 15) << 4) | (x >> 4));
  });
  words.push(((bytes.at(-1) ?? 0) & 15) << 4);
  for (let i = 0; words.length < total; i++) words.push(i % 2 ? 0x11 : 0xec);
  const parts = Array.from({ length: blocks }, (_, i) => words.slice(i * perBlock, (i + 1) * perBlock)),
    checks = parts.map((p) => errorCorrection(p, ec)),
    stream = [];
  for (let i = 0; i < perBlock; i++) for (const p of parts) stream.push(p[i]);
  for (let i = 0; i < ec; i++) for (const p of checks) stream.push(p[i]);

  const m = Array.from({ length: size }, () => Array(size).fill(null));
  const set = (x, y, on) => {
    if (x >= 0 && y >= 0 && x < size && y < size) m[y][x] = +on;
  };
  for (const [cx, cy] of [
    [3, 3],
    [size - 4, 3],
    [3, size - 4],
  ])
    for (let y = -4; y <= 4; y++)
      for (let x = -4; x <= 4; x++) {
        const d = Math.max(Math.abs(x), Math.abs(y));
        set(cx + x, cy + y, d !== 2 && d !== 4);
      }
  for (const cx of align)
    for (const cy of align)
      if (m[cy][cx] === null)
        // the corners belong to the large patterns
        for (let y = -2; y <= 2; y++)
          for (let x = -2; x <= 2; x++) set(cx + x, cy + y, Math.max(Math.abs(x), Math.abs(y)) !== 1);
  for (let i = 8; i < size - 8; i++) {
    m[6][i] ??= +(i % 2 === 0);
    m[i][6] ??= +(i % 2 === 0);
  }
  const format = (mask) => {
    const f = checksum((1 << 3) | mask, 0x537, 10) ^ 0x5412;
    for (let i = 0; i < 15; i++) {
      const on = (f >> i) & 1;
      if (i < 8) set(size - 1 - i, 8, on);
      else set(8, size - 15 + i, on);
      if (i < 6) set(8, i, on);
      else if (i < 8) set(8, i + 1, on);
      else set(i === 8 ? 7 : 14 - i, 8, on);
    }
    set(8, size - 8, 1);
  };
  format(0);
  if (v > 6) {
    const f = checksum(v, 0x1f25, 12);
    for (let i = 0; i < 18; i++) {
      const a = Math.floor(i / 3),
        b = size - 11 + (i % 3);
      set(a, b, (f >> i) & 1);
      set(b, a, (f >> i) & 1);
    }
  }
  const free = [];
  for (let x = size - 1, up = true; x > 0; x -= 2, up = !up) {
    if (x === 6) x--;
    for (let i = 0; i < size; i++)
      for (const c of [x, x - 1]) {
        const y = up ? size - 1 - i : i;
        if (m[y][c] === null) free.push([c, y]);
      }
  }
  const bits = free.map((_, i) => ((stream[i >> 3] ?? 0) >> (7 - (i % 8))) & 1);
  let best;
  MASKS.forEach((rule, k) => {
    free.forEach(([x, y], i) => (m[y][x] = bits[i] ^ +(rule(x, y) === 0)));
    format(k);
    const score = penalty(m, size);
    if (!best || score < best.score) best = { score, rows: m.map((r) => [...r]) };
  });
  return best.rows;
}
/** Long runs, 2x2 blocks and an uneven share of dark cells make a code harder to read. */
function penalty(m, size) {
  let score = 0,
    dark = 0;
  for (let a = 0; a < size; a++)
    for (const at of [(i) => m[a][i], (i) => m[i][a]]) {
      let run = 1;
      for (let i = 1; i <= size; i++) {
        if (i < size && at(i) === at(i - 1)) run++;
        else {
          if (run >= 5) score += run - 2;
          run = 1;
        }
      }
    }
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      dark += m[y][x];
      if (x && y && m[y][x] === m[y][x - 1] && m[y][x] === m[y - 1][x] && m[y][x] === m[y - 1][x - 1]) score += 3;
    }
  return score + Math.floor(Math.abs((dark * 20) / (size * size) - 10)) * 10;
}
/** SVG path of the dark cells. */
export const qrPath = (rows) => rows.flatMap((r, y) => r.map((on, x) => (on ? `M${x} ${y}h1v1h-1z` : ""))).join("");
