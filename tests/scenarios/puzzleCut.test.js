// The cut of the puzzle page: pieces look different, but never overlap, and
// their tabs fit into the room around each piece.
// Run: node tests/scenarios/puzzleCut.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const js = fs.readFileSync(
  path.join(__dirname, '../../src/web/puzzle/page.js'),
  'utf8',
);
const part = (from, to) =>
  js.slice(js.indexOf(`function ${from}`), js.indexOf(`function ${to}`));
const { cutEdges } = new Function(
  `${part('rng', 'makeCanvas')}${part('cutEdges', 'traceEdge')}return { cutEdges };`,
)();

/** The curves as short straight lines. */
function points(e) {
  if (e.length === 2) return e;
  const out = [e[0]];
  for (let i = 0; i < 9; i += 3)
    for (let s = 1; s <= 12; s++) {
      const t = s / 12;
      const u = 1 - t;
      out.push(
        [0, 1].map(
          k =>
            u ** 3 * e[i][k] +
            3 * u * u * t * e[i + 1][k] +
            3 * u * t * t * e[i + 2][k] +
            t ** 3 * e[i + 3][k],
        ),
      );
    }
  return out;
}
const side = (p, q, r) =>
  (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]);
const cross = (a, b, c, d) =>
  side(a, b, c) * side(a, b, d) < 0 && side(c, d, a) * side(c, d, b) < 0;
const touch = (a, b) =>
  a.some(
    (_, i) => i && b.some((_, k) => k && cross(a[i - 1], a[i], b[k - 1], b[k])),
  );

for (let seed = 1; seed <= 150; seed++)
  for (const [w, h] of [
    [100, 100],
    [100, 122],
    [122, 100],
  ]) {
    const { horiz, vert } = cutEdges(4, 4, w, h, seed);
    const all = [];
    horiz.forEach((row, y) =>
      row.forEach((e, x) =>
        all.push({ x, y, line: points(e), at: y * h, k: 1 }),
      ),
    );
    vert.forEach((row, y) =>
      row.forEach((e, x) =>
        all.push({ x, y, line: points(e), at: x * w, k: 0 }),
      ),
    );
    all.forEach((a, i) => {
      for (const p of a.line)
        assert.ok(Math.abs(p[a.k] - a.at) < 36, `tab too long, seed ${seed}`);
      for (const b of all.slice(i)) // also with itself
        if (Math.abs(a.x - b.x) < 2 && Math.abs(a.y - b.y) < 2)
          assert.ok(!touch(a.line, b.line), `pieces overlap, seed ${seed}`);
    });
  }
const same = JSON.stringify(cutEdges(5, 4, 100, 100, 7));
assert.equal(same, JSON.stringify(cutEdges(5, 4, 100, 100, 7)));
assert.notEqual(same, JSON.stringify(cutEdges(5, 4, 100, 100, 8)));

console.log(
  '✅ Puzzle cut: pieces differ, never overlap, same seed = same cut.',
);
