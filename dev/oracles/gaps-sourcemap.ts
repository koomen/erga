// A source map's `mappings`, read for gaps.ts: where a fault's place in the built code is in the source. And a
// position in a text as a line and a column.

const VLQ = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/** A source map's `mappings` as a lookup: a 1-based line and column of the output to the same of the source. */
export function sourceMapLookup(mappings: string): (at: { line: number; col: number }) => { line: number; col: number } {
  // Per output line, its segments [output col, source line, source col], all 0-based, in order.
  const lines: [number, number, number][][] = [];
  let srcLine = 0;
  let srcCol = 0;
  for (const text of mappings.split(";")) {
    const segs: [number, number, number][] = [];
    let outCol = 0;
    for (const seg of text.split(",")) {
      if (!seg) continue;
      const v: number[] = [];
      let n = 0;
      let shift = 0;
      for (const ch of seg) {
        const d = VLQ.indexOf(ch);
        n += (d & 31) << shift;
        shift += 5;
        if (d & 32) continue;
        v.push(n & 1 ? -(n >>> 1) : n >>> 1);
        n = 0;
        shift = 0;
      }
      outCol += v[0]!;
      if (v.length < 4) continue;
      srcLine += v[2]!;
      srcCol += v[3]!;
      segs.push([outCol, srcLine, srcCol]);
    }
    lines.push(segs);
  }
  return ({ line, col }) => {
    // The last segment at or before the column; else the line's first; else the nearest line above that has one.
    for (let l = line - 1; l >= 0; l--) {
      const segs = lines[l] ?? [];
      if (segs.length === 0) continue;
      const before = segs.filter((s) => s[0] <= col - 1);
      const seg = l === line - 1 ? (before.at(-1) ?? segs[0]!) : segs.at(-1)!;
      return { line: seg[1] + 1, col: seg[2] + 1 + (l === line - 1 ? Math.max(0, col - 1 - seg[0]) : 0) };
    }
    return { line: 1, col: 1 };
  };
}

/** Where each line of a text starts. */
export function lineIndexOf(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) starts.push(i + 1);
  return starts;
}

/** A position in a text as its 1-based line and column, by the lines' starts. */
export function posToLineCol(lineStarts: number[], pos: number): { line: number; col: number } {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lineStarts[mid]! <= pos) lo = mid + 1;
    else hi = mid - 1;
  }
  const lineIdx = Math.max(0, hi);
  return { line: lineIdx + 1, col: pos - lineStarts[lineIdx]! + 1 };
}
