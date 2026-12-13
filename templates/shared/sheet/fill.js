// sheet/fill.js: what a fill writes (input.js makes the change). No page: `cell(r, c)` answers a cell of the sheet
// ({ t: its text, s: its look }), or nothing for an empty one; a block is { r1, c1, r2, c2 }; the answer is a list of
// cells to write, each [r, c, { value, style }].

import { format, isFormula, literal, shifted, text as asText } from "./core.js";

/**
 * What a fill writes at step i past a run of cells (i < 0: before it): a series goes on (1, 2 → 3; a date's next
 * day; "Item 1" → "Item 2"), else the run repeats, and a formula's references move (`dr`, `dc`: by how much).
 */
function seriesAt(run, i, dr, dc) {
  const n = run.length,
    lits = run.map((t) => (t && !isFormula(t) ? literal(t) : null));
  const nums = lits.every((l) => l && typeof l.v == "number");
  if (nums && (n > 1 || lits[0].f?.k == "date")) {
    const step = n > 1 ? lits[1].v - lits[0].v : 1;
    if (lits.every((l, j) => Math.abs(l.v - (lits[0].v + step * j)) < 1e-9)) {
      const v = lits[0].v + step * (i < 0 ? i : n + i),
        f = lits[i < 0 ? 0 : n - 1].f;
      return f ? format(v, f) : asText(+v.toPrecision(12));
    }
  }
  const tails = run.map((t) => (t && !isFormula(t) ? /^(.*?)(\d+)$/.exec(t) : null));
  if (!nums && tails.every(Boolean) && tails.every((m) => m[1] == tails[0][1])) {
    const step = n > 1 ? +tails[1][2] - +tails[0][2] : 1;
    if (tails.every((m, j) => +m[2] == +tails[0][2] + step * j))
      return tails[0][1] + Math.max(0, +tails[0][2] + step * (i < 0 ? i : n + i));
  }
  const j = i < 0 ? (((n + i) % n) + n) % n : i % n;
  return shifted(run[j], dr(j), dc(j));
}

const raw = (cell, r, c) => cell(r, c)?.t ?? "",
  /** A cell's looks, which go with its text: its style and its own number format. */
  looks = (cell, r, c) => ({ style: cell(r, c)?.s ?? "", format: cell(r, c)?.f ?? "" });

/** A drag of the fill handle: from the block `src` to the block `dst`, which holds `src` and goes on from it down, up, right or left. */
export function fillBlock(cell, src, dst) {
  const cells = [];
  if (dst.r2 > src.r2 || dst.r1 < src.r1) {
    const n = src.r2 - src.r1 + 1;
    for (let c = src.c1; c <= src.c2; c++) {
      const run = [];
      for (let r = src.r1; r <= src.r2; r++) run.push(raw(cell, r, c));
      const put = (r, i) => {
        const j = i < 0 ? (((n + i) % n) + n) % n : i % n;
        const value = seriesAt(
          run,
          i,
          (k) => r - (src.r1 + k),
          () => 0
        );
        cells.push([r, c, { value, ...looks(cell, src.r1 + j, c) }]);
      };
      for (let r = src.r2 + 1; r <= dst.r2; r++) put(r, r - src.r2 - 1);
      for (let r = src.r1 - 1; r >= dst.r1; r--) put(r, r - src.r1);
    }
  } else {
    const n = src.c2 - src.c1 + 1;
    for (let r = src.r1; r <= src.r2; r++) {
      const run = [];
      for (let c = src.c1; c <= src.c2; c++) run.push(raw(cell, r, c));
      const put = (c, i) => {
        const j = i < 0 ? (((n + i) % n) + n) % n : i % n;
        const value = seriesAt(
          run,
          i,
          () => 0,
          (k) => c - (src.c1 + k)
        );
        cells.push([r, c, { value, ...looks(cell, r, src.c1 + j) }]);
      };
      for (let c = src.c2 + 1; c <= dst.c2; c++) put(c, c - src.c2 - 1);
      for (let c = src.c1 - 1; c >= dst.c1; c--) put(c, c - src.c1);
    }
  }
  return cells;
}

/**
 * Ctrl+D: the block's first row goes down it, over the rows under it, empty or not (one row alone takes the row
 * above). `down` false: the same, to the right. The first row itself is never written.
 */
export function fillLine(cell, b, down) {
  const cells = [],
    one = down ? b.r1 == b.r2 : b.c1 == b.c2;
  if (one && (down ? b.r1 : b.c1) == 0) return cells;
  for (let r = b.r1; r <= b.r2; r++)
    for (let c = b.c1; c <= b.c2; c++) {
      const sr = down ? (one ? b.r1 - 1 : b.r1) : r,
        sc = down ? c : one ? b.c1 - 1 : b.c1;
      if (sr != r || sc != c) cells.push([r, c, { value: shifted(raw(cell, sr, sc), r - sr, c - sc), ...looks(cell, sr, sc) }]);
    }
  return cells;
}
