// sheet/merge.js: what the grid does after two people changed one cell at the same moment (sheet.js).
//
// Erga merges two people's changes as text. The page's edits (sheet/api.js) write each new text of a cell after a mark, a comment
// (<td><!--2-->15</td>). So after two writes of one cell at the same moment the cell holds both texts, each after its
// mark (<td><!--2-->7<!--2-->15</td>): the cell is torn. sheet.js reads the last text as the cell's, and this asks
// the page for its edit `tidy`, which takes the other texts away: the last one stays, as if the two people had typed
// one after the other. Every open grid asks for the same cut, and Erga merges the same cut as one. Some seconds after
// the last edit, a second `tidy` takes the marks away: the source is plain cells again.
//
// Rows or columns that two people insert or delete at the same moment change the same formulas: "=SUM(B2:B3)" is
// "=SUM(B3:B4)" for the one and "=SUM(B2:B4)" for the other, and the cell is torn between the two. The last one alone
// is wrong. The grid knows each formula that its own edit changed, and what it was before: from the other person's
// text it writes the formula that both edits make, each reference moved by this person's edit and by the other's
// ("=SUM(B3:B5)"). A text for a cell or a row that the other person deleted at that moment is left between the
// cells: `tidy` takes it away too. When the two people deleted the same rows or columns, the two formulas are the same and one is
// right: the grid sees that from the table's size, which then lost no more than its own delete took.
//
// A formula that a person types at the moment of another person's edit of rows or columns names the cells as they
// were before that edit. The page's edits know it by its mark, and each edit moves its references first: this asks
// for `tidy` when it sees one.
//
// Trap: the marks go only when no edit came for some seconds (MARKS_MS), from any person: a mark that goes while
// another person's text for its cell is on its way would leave that text beside this one, with nothing between.

import { K, MAX_COLS, MAX_ROWS, a1, areaText, colIndex, isFormula, mapRefs, refsIn } from "./core.js";

/** How long after its edit of rows or columns a grid still joins it with another person's. */
const WINDOW = 5000;
/** How long after the last edit the marks stay. */
const MARKS_MS = 10000;
/** How long after the last edit a formula that does not know an edit of rows or columns waits for its move. */
const OLD_MS = 500;

/** A formula's text without its references: two formulas with the same one differ only in where they point. */
const frame = (f) => mapRefs(f, () => "\0");

/**
 * The formula that two edits of rows or columns make together. `was`: the formula before, `mine`: after this person's
 * edit, `theirs`: after the other's. Each reference of `theirs` moves as this person's edit moved it. Null if the
 * three are not the same formula at other places.
 */
export function both(was, mine, theirs) {
  // (A reference that an edit took away is #REF!: it holds its place here as a cell that no formula names, and stays #REF!.)
  const LOST = "ZZ99999";
  [was, mine, theirs] = [was, mine, theirs].map((f) => f.replaceAll("#REF!", LOST));
  const r0 = refsIn(was),
    ra = refsIn(mine);
  if (r0.length != ra.length || frame(was) != frame(theirs) || frame(was) != frame(mine)) return null;
  let i = 0,
    ok = true;
  const out = mapRefs(theirs, (p, text) => {
    const p0 = r0[i].p,
      pa = ra[i].p,
      lost = text == LOST || mine.slice(ra[i].from, ra[i].to) == LOST;
    i++;
    if (lost) return "#REF!";
    const part = (q, q0, qa) => {
      if (!q) return null;
      if (!q0 || !qa || (q.r == null) != (q0.r == null) || (q.c == null) != (q0.c == null)) return ((ok = false), q);
      const r = q.r == null ? null : q.r + qa.r - q0.r,
        c = q.c == null ? null : q.c + qa.c - q0.c;
      if ((r != null && (r < 0 || r >= MAX_ROWS)) || (c != null && (c < 0 || c >= MAX_COLS))) ok = false;
      return { ...q, r, c };
    };
    return areaText({ sheet: p.sheet, a: part(p.a, p0.a, pa.a), b: part(p.b, p0.b, pa.b) });
  });
  return ok ? out : null;
}

/**
 * Whether `theirs` can be the formula `was` after one edit of rows, or one of columns, by another person, in a cell
 * that this edit moved by (dr, dc): every reference and the cell itself moved by the same count of rows (or stayed),
 * or by the same count of columns.
 */
function oneEdit(was, theirs, dr, dc) {
  const LOST = "ZZ99999";
  // (The other person's edit changed the formula: else the cell would hold one text.)
  if (was == theirs) return false;
  [was, theirs] = [was, theirs].map((f) => f.replaceAll("#REF!", LOST));
  if (frame(was) != frame(theirs)) return false;
  const rows = new Set([dr]),
    cols = new Set([dc]),
    r0 = refsIn(was);
  refsIn(theirs).forEach((x, i) => {
    if (theirs.slice(x.from, x.to) == LOST) return;
    for (const part of ["a", "b"]) {
      const q = x.p[part],
        q0 = r0[i].p[part];
      if (q?.r != null && q0?.r != null) rows.add(q.r - q0.r);
      if (q?.c != null && q0?.c != null) cols.add(q.c - q0.c);
    }
  });
  rows.delete(0);
  cols.delete(0);
  return rows.size + cols.size <= 1;
}

/**
 * The formulas to write into torn cells after this person's edit of rows or columns met another's. `shaped`: that
 * edit ({ cells: each formula it changed, by its new text: [{ sheet, r, c, was }]; gone: how many rows or columns it
 * deleted; was, sized: the table's size before it and after it; done: the cells that got a formula already }), `torn`:
 * the torn cells ({ sheet, r, c, texts }), `size`: the table's size now. Answers [{ sheet, r, c, text }].
 *
 * Which of a cell's two texts is this person's: the one that this edit wrote into a cell from which the other
 * person's one edit leads here. The text alone does not tell: each row has a formula like "=B4*C4", and a formula
 * that another person typed at that moment can have the text of one of this edit's (two grids move it, and it is
 * torn between two equal texts in a cell of its own). Each cell gets its formula one time: both people's grids write
 * it, and the cell is then torn again between two equal texts.
 */
export function joined(shaped, torn, size) {
  const out = [];
  for (const { sheet, r, c, texts } of torn) {
    const key = `${sheet}!${r},${c}`;
    if (texts.length != 2 || shaped.done.has(key)) continue;
    // The same formula two times after this person's delete: the other person deleted the same rows or columns (they
    // went one time, and one formula is right) or others (the table is smaller by those too). The table's size
    // tells: each of the two edits also put back the empty cells that it took (the padding).
    const put = shaped.sized - (shaped.was - shaped.gone);
    const fits = (text) => (shaped.cells.get(text) ?? []).some((x) => x.sheet == sheet && oneEdit(x.was, text, r - x.r, c - x.c));
    if (texts[0] == texts[1] && shaped.gone && size - shaped.sized >= put && fits(texts[0])) {
      shaped.done.add(key);
      continue;
    }
    // (More than one of this edit's cells can fit: the cell gets a formula if they all make the same one.)
    const found = new Set();
    for (const [mine, theirs] of [texts, [texts[1], texts[0]]])
      for (const x of shaped.cells.get(mine) ?? [])
        if (x.sheet == sheet && oneEdit(x.was, theirs, r - x.r, c - x.c)) found.add(both(x.was, mine, theirs));
    found.delete(null);
    if (found.size != 1) continue;
    shaped.done.add(key);
    out.push({ sheet, r, c, text: [...found][0] });
  }
  return out;
}

export function installMerge(app, run) {
  /**
   * This person's last edit of rows or columns: { rows, gone: how many it deleted (0: it inserted), sheet, before: the
   * formulas then, each with its sheet and cell, place: where the edit put a cell, size: the table's rows (or its
   * widest row's cells), was: that size then, kept: how many such edits the tables kept then, done: see `joined` };
   * and once it is on the page: { at: when, cells:
   * each formula it changed, by its new text, with its cell and what it was; sized: the size then }.
   */
  /** How many edits of rows or columns the tables keep now (their comments: sheet.js, shapes). */
  const kept = () => app.book.sheets.reduce((n, s) => n + s.shapes, 0);
  /** How many such edits the tables kept at the last look, and how many they keep with this person's last one (-1: none since they went). */
  let last = 0,
    own = -1;
  let shaped = null,
    marksDue = 0,
    oldDue = 0,
    asked = "";

  return {
    /** Before an edit of rows or columns by this person: the formulas as they are, and where the edit puts each cell. */
    shape(edit, input) {
      const m = /^(insert|delete)_(rows|columns)$/.exec(edit);
      if (!m) return void (shaped = null);
      const rows = m[2] == "rows",
        gone = m[1] == "delete",
        first = rows ? (gone ? input.row : input.before) - 1 : colIndex(gone ? input.column : input.before),
        n = input.count ?? 1;
      const moved = (x) => (gone ? (x < first ? x : x < first + n ? -1 : x - n) : x >= first ? x + n : x);
      const before = [];
      for (const s of app.book.sheets)
        for (const [k, cell] of s.cells) if (isFormula(cell.t)) before.push([s.name, Math.floor(k / 1024), k % 1024, cell.t]);
      const sheet = input.sheet ?? app.book.sheets[0]?.name;
      // The table's size: its rows; for an edit of columns, the cells of its widest row.
      const all = [...(app.book.sheets.find((x) => x.name == sheet)?.table.rows ?? [])];
      const wide = all.reduce((best, tr, i) => (tr.cells.length > (all[best]?.cells.length ?? -1) ? i : best), 0);
      const size = () => {
        const table = app.book.sheets.find((x) => x.name == sheet)?.table;
        return rows ? (table?.rows.length ?? 0) : (table?.rows[wide]?.cells.length ?? 0);
      };
      const place = (r, c) => (rows ? [moved(r), c] : [r, moved(c)]);
      shaped = { rows, gone: gone ? n : 0, sheet, before, cells: null, done: new Set(), place, size, was: size(), kept: kept() };
      own = kept() + 1;
    },
    /** That edit is on the page: each formula that it changed, by its new text. */
    landed() {
      if (!shaped || shaped.cells) return;
      shaped.cells = new Map();
      shaped.at = performance.now();
      for (const [name, r, c, was] of shaped.before) {
        const s = app.book.sheets.find((x) => x.name == name);
        const [r2, c2] = name == shaped.sheet ? shaped.place(r, c) : [r, c];
        const now = s && r2 >= 0 && c2 >= 0 ? s.cells.get(K(r2, c2))?.t : null;
        if (now && now != was && isFormula(now))
          shaped.cells.set(now, [...(shaped.cells.get(now) ?? []), { sheet: name, r: r2, c: c2, was }]);
      }
      shaped.sized = shaped.size();
    },
    /** After each change of the page: a torn cell keeps one text, and the marks go when no edit came for a while. */
    check() {
      if (app.mode() != "erga") return;
      const torn = app.book.sheets.flatMap((s) => s.torn.map((cell) => ({ sheet: s.name, ...cell })));
      // The formulas that two edits of rows or columns make together, from the two texts as they are now.
      const cells = new Map();
      // (Only when another person's edit of rows or columns came with this person's: the tables then keep more such
      // edits than this one. Else a torn formula is one that two grids moved for a person who typed it at that
      // moment, and it has its place.)
      if (torn.length && shaped?.cells?.size && performance.now() - shaped.at <= WINDOW && kept() > shaped.kept + 1)
        for (const { sheet, r, c, text } of joined(shaped, torn, shaped.size()))
          cells.set(sheet, { ...cells.get(sheet), [a1(r, c)]: text });
      // First every torn cell keeps its last text, as in every other open grid: the same cut from all of them is one
      // cut. Then the formulas go in as plain new texts. (A formula written into a torn cell, while another grid cuts
      // that cell, can leave it empty: the two take away different halves.)
      // (And after another person's edit of rows or columns: a cell that this person wrote, look and text, into a line
      // that the other deleted at that moment is left in the source with no end tag. The page shows it as a cell, and
      // sheet/api.js, which reads the source, takes it away.)
      const now = kept(),
        theirs = now > last && now != own;
      if (now < last) own = -1;
      last = now;
      if (torn.length || theirs || app.book.sheets.some((s) => s.stray)) run(["tidy", {}]);
      for (const [sheet, of] of cells) run(["set_cells", { sheet, cells: of }]);
      // A formula that a person typed at the moment of another's edit of rows or columns: `tidy`, as each edit of the
      // page, moves its references. A moment later, when every edit of that moment is here (the formula moves by each
      // of them), and one time for one state of the page (a formula that the edits do not move stays as it is).
      const old = app.book.sheets.some((s) => s.old) && JSON.stringify(app.snapshot());
      clearTimeout(oldDue);
      if (old && old != asked)
        oldDue = setTimeout(() => {
          asked = old;
          if (app.mode() == "erga") run(["tidy", {}]);
        }, OLD_MS);
      clearTimeout(marksDue);
      if (app.book.sheets.some((s) => s.marked))
        marksDue = setTimeout(() => app.mode() == "erga" && run(["tidy", { marks: true }]), MARKS_MS);
    },
  };
}
