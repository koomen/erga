// sheet.js: a spreadsheet in a page: a grid over the page's tables, with formulas, keys, touch, copy and paste, undo.
//
// The page holds its sheets as plain tables, each cell with what was typed (a value or a formula). It links the two
// stylesheets, names its edits (api.js: copy it from the spreadsheet template), and calls `sheets()`:
//
//   <link rel="stylesheet" href="/erga/erga.css">
//   <link rel="stylesheet" href="/erga/sheet.css">
//   <meta name="erga-api" content="api.js">
//   <div id="sheets" data-erga-noedit=""></div>
//   <table class="sheet" data-name="Sheet1"><tr><td>2</td><td>=A1*2</td></tr></table>
//   <script type="module">
//     import { sheets } from "/erga/sheet.js";
//     sheets({ functions: "functions.js" });
//   </script>
//
// Every Erga server gives this file out at that address, with its parts in sheet/. A plain server does too, if it
// holds this folder as "erga". The address always gives the newest version. `functions` names the document's own file
// of functions: each function that it exports works in every cell (=WITH_TAX(B2)).
//
// `sheets()` draws the grid in #sheets: a formula bar, the cells, the sheets' tabs. Results are worked out here
// (sheet/formula.js) and never written to the page.
//
// A change by a person is one of the page's own edits (its api.js, named by <meta name="erga-api">):
//   - In Erga's editor, `ergaEditor.call` makes it: Erga writes the source, saves it and shows it to everybody.
//   - On a plain server the same module runs here, on the tables in the page: the change lasts until a reload.
//   - In Erga with the pencil off, the sheet is read only.
// The grid never writes the tables in any other way. It reads them again each time they change (its own edits, another
// person's, an agent's).
//
// For scripts and agents, `window.sheet` reads the results: sheet.values("Sheet1!A1:D9"). The window gets the event
// "sheet-change" after each calculation.
//
// Trap: Erga refuses a call made while another is under way ("the page changed"). The calls go one after the other
// (`send`), and the grid shows a typed value at once, before its call answers (`ahead`).

import { applyOps, loadApi } from "./local.js";
import {
  K,
  MAX_COLS,
  MAX_ROWS,
  REF_SRC,
  a1,
  boxOf,
  byPlace,
  colIndex,
  colName,
  isErr,
  parseArea,
  sheetRef,
  tabPlace,
} from "./sheet/core.js";
import { calcOf } from "./sheet/formula.js";
import { installGrid } from "./sheet/grid.js";
import { installEdit } from "./sheet/edit.js";
import { installInput } from "./sheet/input.js";
import { installLooks } from "./sheet/looks.js";
import { installFind } from "./sheet/find.js";
import { installTable } from "./sheet/table.js";
import { installMerge } from "./sheet/merge.js";
import { installParts, SKELETON, UNSAVED } from "./sheet/parts.js";
import { again, back, cellInput, record } from "./sheet/undo.js";

const REF = new RegExp(`^${REF_SRC}$`);

/**
 * A cell's mark of its last edit: a comment with a number (<!--2-->); after a point, how many edits of rows or columns
 * the spreadsheet had then (<!--2.3-->: sheet/api.js).
 */
const isMark = (node) => node.nodeType == 8 && /^\d+(\.\d+)?$/.test(node.data);
/**
 * The numbers of a table's edits of rows or columns, which it keeps as comments for a while (<!--shape 3 r 0 1-->); or
 * with `kind` "shaped", the count of those before, which it keeps for good (<!--shaped 3-->).
 */
const shapesOf = (table, kind = "shape") =>
  [table, ...table.children].flatMap((part) =>
    [...part.childNodes].flatMap((n) => (n.nodeType == 8 && new RegExp(`^${kind} (\\d+)( |$)`).exec(n.data)?.[1]) || []).map(Number)
  );

/**
 * One sheet, read from its table: the cells with a text or a look (t: the text, s: the style, h: a <th>, f: the cell's
 * own format), how far the texts go, the widths, the columns' formats, whether a cell
 * has a mark, the cells that two edits wrote (torn), whether a text is between the cells (stray), and whether a
 * formula is older than the table's last edit of rows or columns (old), how many such edits the table keeps
 * (shapes), and how many it had in all (ver).
 */
function readSheet(table, i, tables) {
  const cells = new Map(),
    torn = [],
    plain = (text) => text.replace(/\s*\n\s*/g, " ").trim();
  // (How many edits of rows or columns the spreadsheet had: the largest number in its tables' comments of them.)
  const shaped = Math.max(0, ...tables.flatMap(shapesOf));
  let nr = 0,
    nc = 0,
    r = 0,
    marked = shaped > 0,
    old = false;
  for (const tr of table.rows) {
    if (r >= MAX_ROWS) break;
    let c = 0;
    for (const td of tr.cells) {
      if (c >= MAX_COLS) break;
      let t = plain(td.textContent);
      // A cell's text follows its mark, a comment (sheet/api.js). With more texts than one, two edits wrote the
      // cell at the same moment: its text is the last one, and sheet/merge.js takes the others away.
      if (td.firstChild && (td.firstChild != td.lastChild || isMark(td.firstChild))) {
        const texts = [""],
          knows = [0];
        for (const n of td.childNodes)
          if (isMark(n)) {
            texts.push("");
            knows.push(+(n.data.split(".")[1] ?? 0));
          } else texts[texts.length - 1] += n.textContent;
        if (texts.length > 1) {
          marked = true;
          // (The last text; but one that a person typed wins over one that an edit of rows or columns wrote at the
          // same moment: its mark knows fewer such edits. As sheet/api.js reads it.)
          let at = 1;
          for (let k = 2; k < texts.length; k++) if (knows[k] <= knows[at]) at = k;
          t = plain(texts[at]);
          // (A formula from before the table's last edit of rows or columns, typed at that moment by another person:
          // its references are still to move.)
          if (knows[at] < shaped && t[0] == "=") old = true;
          if (texts.length > 2 || plain(texts[0])) torn.push({ r, c, texts: texts.map(plain).filter((x, k) => k || x) });
        }
      }
      const s = td.getAttribute("style") ?? "",
        h = td.tagName == "TH",
        f = td.getAttribute("data-format") ?? "";
      if (t || s || h || f) {
        cells.set(K(r, c), { t, s, h, f });
        if (t) {
          if (r >= nr) nr = r + 1;
          if (c >= nc) nc = c + 1;
        }
      }
      c++;
    }
    r++;
  }
  const widths = new Map();
  for (const m of (table.getAttribute("data-widths") ?? "").matchAll(/([A-Za-z]{1,2})\s*:\s*(\d+)/g))
    widths.set(colIndex(m[1]), Math.max(20, Math.min(1000, +m[2])));
  const formats = new Map();
  for (const part of (table.getAttribute("data-formats") ?? "").split(";")) {
    const m = /^\s*([A-Za-z]{1,2})\s*:\s*(.+?)\s*$/.exec(part);
    if (m) formats.set(colIndex(m[1]), m[2]);
  }
  // A text between the cells or the rows, or put out before the table by the browser: an edit wrote it into a cell
  // or a row that another edit deleted at the same moment (sheet/merge.js takes it away).
  // (Or its mark alone: a page that Erga changes in place may show the mark and not the text.)
  const texts = (nodes) => [...nodes].some((n) => isMark(n) || (n.nodeType == 3 && n.data.trim()));
  let stray =
    texts(table.childNodes) ||
    [...table.children].some((part) => texts(part.childNodes) || [...part.children].some((tr) => texts(tr.childNodes)));
  for (let n = table.previousSibling; n && n.nodeType != 1 && !stray; n = n.previousSibling) stray = n.nodeType == 3 && !!n.data.trim();
  const shapes = shapesOf(table).length,
    ver = shapes + Math.max(0, ...shapesOf(table, "shaped"));
  return {
    name: table.getAttribute("data-name") || `Sheet${i + 1}`,
    cells,
    nr,
    nc,
    widths,
    formats,
    freeze: ((m) => (m ? [Math.min(+m[1], 100), Math.min(+m[2], 26)] : [0, 0]))(
      /^\s*(\d+)\s+(\d+)\s*$/.exec(table.getAttribute("data-freeze") ?? "")
    ),
    marked,
    torn,
    stray,
    old,
    shapes,
    ver,
    table,
  };
}

/** Makes the operations of the page's API on the page's own elements: what Erga does to the source, done to the DOM. */
/** A custom function's hint, from its own text: WITH_TAX(amount, rate). */
function signature(name, f) {
  const m = /^[^(]*\(([^)]*)\)/.exec(Function.prototype.toString.call(f));
  const args = m
    ? m[1]
        .split(",")
        .map((a) =>
          a
            .replace(/=.*$/s, "")
            .replace(/^\s*\.\.\./, "…")
            .trim()
        )
        .filter(Boolean)
    : ["…"];
  return `${name}(${args.join(", ")})`;
}

/**
 * Draws the page's sheets as a grid, in the element #sheets (made if the page has none).
 * options.functions: the document's file of custom functions ("functions.js"), or a list of files.
 */
export function sheets(options = {}) {
  const doc = document;
  // The grid is the page's editor, and its only one: Erga's text editor stays away (it is never loaded).
  window.ergaEditor?.register();
  const root =
    doc.getElementById("sheets") ?? doc.body.insertBefore(Object.assign(doc.createElement("div"), { id: "sheets" }), doc.body.firstChild);
  root.innerHTML = SKELETON;
  const q = (c) => root.querySelector(c);
  const app = {
    root: q(".sg"),
    el: {
      bar: q(".sg-bar"),
      name: q(".sg-name"),
      input: q(".sg-in"),
      scroll: q(".sg-scroll"),
      pane: q(".sg-pane"),
      colhead: q(".sg-colhead"),
      rowhead: q(".sg-rowhead"),
      lines: q(".sg-lines"),
      cells: q(".sg-cells"),
      over: q(".sg-over"),
      range: q(".sg-range"),
      active: q(".sg-active"),
      frame: q(".sg-frame"),
      ants: q(".sg-ants"),
      fillbox: q(".sg-fillbox"),
      handle: q(".sg-handle"),
      tip: q(".sg-tip"),
      ed: q(".sg-ed"),
      hint: q(".sg-hint"),
      keys: q(".sg-keys"),
      tabs: q(".sg-tabs"),
      status: q(".sg-status"),
      menu: q(".sg-menu"),
      toast: q(".sg-toast"),
      live: q(".sg-live"),
    },
    book: { sheets: [] },
    calc: null,
    si: 0,
    sel: { r: 0, c: 0, r2: 0, c2: 0 },
    edit: null,
    clip: null,
    drag: null,
    phone: false,
    touch: false,
    fns: {},
    sigs: {},
    fnError: "",
  };
  // (In the tabs' order: the tables' order in the page, or their data-order where an edit moved a sheet.)
  const tables = () =>
    [...doc.querySelectorAll("table.sheet")]
      .filter((t) => !root.contains(t))
      .map((t) => [t, tabPlace(t.dataset.order)])
      .sort((a, b) => byPlace(a[1], b[1]))
      .map((x) => x[0]);
  const erga = () => !!window.ergaEditor || !!doc.querySelector("script[data-erga], style[data-erga]");
  let cache = { names: new Set(), answers: new Map() };
  let api = null,
    apiReady = null;

  app.sheet = () => app.book.sheets[app.si];
  app.raw = (r, c, si = app.si) => app.book.sheets[si]?.cells.get(K(r, c))?.t ?? "";
  app.box = () => {
    const s = app.sel;
    // (s.box: the active cell moved inside a selection of many cells, which stays as it was: edit.js, step.)
    return s.box ?? { r1: Math.min(s.r, s.r2), c1: Math.min(s.c, s.c2), r2: Math.max(s.r, s.r2), c2: Math.max(s.c, s.c2) };
  };
  /** How the sheet is open: "erga" (Erga's editor: changes are saved), "read" (Erga, pencil off), "local" (a plain server). */
  app.mode = () => (window.ergaEditor?.editing ? "erga" : erga() ? "read" : "local");
  app.canEdit = (quiet) => {
    const why =
      app.mode() == "read"
        ? "Read only. Turn on the pencil to edit."
        : !tables().length
          ? 'This page has no sheet: it needs a <table class="sheet">.'
          : "";
    if (why && !quiet) app.toast(why);
    return !why;
  };

  // ---------------------------------------------------------------- reading the page, and the calculation

  let asyncDue = 0;
  function recalc() {
    app.calc = calcOf(app.book, app.fns, cache, () => {
      clearTimeout(asyncDue);
      asyncDue = setTimeout(recalc, 30);
    });
    app.draw();
    window.dispatchEvent(new CustomEvent("sheet-change"));
  }
  /** Reads the page's tables again: after an edit of the grid's own, of another person or of an agent. */
  function reload() {
    const was = app.sheet()?.name,
      editing = app.edit && app.book.sheets[app.edit.si]?.name;
    const list = tables().map(readSheet);
    if (!list.length)
      list.push({
        name: "Sheet1",
        cells: new Map(),
        nr: 0,
        nc: 0,
        widths: new Map(),
        formats: new Map(),
        freeze: [0, 0],
        torn: [],
        shapes: 0,
        ver: 0,
      });
    app.book = { sheets: list };
    const find = (name) => list.findIndex((s) => s.name.toLowerCase() == name?.toLowerCase());
    // The sheet to show: the one an edit asked for (a new sheet, an undo's sheet), else the same one as before.
    const want = app.goto;
    app.goto = null;
    let si = want ? find(want.name) : -1;
    if (si >= 0 && list[si].name != was) open(list[si].name, was, want.sel);
    else if (si >= 0 && want.sel) app.sel = want.sel;
    if (si < 0) si = find(was);
    app.si = si < 0 ? Math.min(app.si, list.length - 1) : si;
    if (app.edit) {
      const at = find(editing);
      if (at < 0) app.edit = null;
      else app.edit.si = at;
    }
    if (app.clip && app.clip.name != list[app.clip.si]?.name) unclip();
    recalc();
    if (want?.sel) {
      app.reveal(app.sel.r, app.sel.c);
      app.render();
    }
    merge.check();
  }
  /** Each sheet's selection and scroll, by name, for when it shows again. */
  const views = new Map();
  /** Another sheet comes into view: this one's selection and scroll are kept, and that one's come back (or `sel`). */
  function open(name, from, sel) {
    const sc = app.el.scroll;
    if (from) views.set(from, { sel: app.sel, left: sc.scrollLeft, top: sc.scrollTop });
    const v = views.get(name) ?? { sel: { r: 0, c: 0, r2: 0, c2: 0 }, left: 0, top: 0 };
    app.sel = sel ?? v.sel;
    if (!sel) queueMicrotask(() => sc.scrollTo(v.left, v.top));
  }
  /** The copied cells are no longer where they were (rows, columns or sheets changed): a cut is off, a copy keeps what it holds. */
  const unclip = () => {
    if (app.clip?.cut) app.clip = null;
    else if (app.clip) app.clip.shown = false;
  };
  let reloadDue = false;
  const reloadSoon = () => {
    if (reloadDue) return;
    reloadDue = true;
    queueMicrotask(() => {
      reloadDue = false;
      if (!pending) reload();
    });
  };

  // ---------------------------------------------------------------- the page's edits

  let pending = 0,
    chain = Promise.resolve();
  const undos = [],
    redos = [];
  /** What to do after two people changed one cell at one time (sheet/merge.js). */
  const merge = installMerge(app, (edit) => run(edit));
  /** The part of the sheet that had the focus last: the name box or a tab keeps it through an edit. */
  let held = null;
  app.root.addEventListener("focusin", (e) => (held = e.target));
  const failed = (why) => {
    undos.length = redos.length = 0;
    app.toast(why);
  };
  /** In Erga's editor: one call after the other. */
  function send(edit, input) {
    pending++;
    const call = () => window.ergaEditor.call(edit, input);
    chain = (pending == 1 ? Promise.resolve(call()) : chain.then(call)).then(
      (r) => r,
      (e) => ({ ok: false, error: String(e?.message ?? e) })
    );
    chain.then((r) => {
      pending--;
      // Erga's editor takes the focus to the page's text after each edit: the sheet takes it back, in the same turn,
      // so that no key is lost.
      if (doc.activeElement == doc.body || !doc.activeElement)
        held?.isConnected && held.matches(".sg-name, .sg-rename, .sg-tab") ? held.focus({ preventScroll: true }) : app.focusGrid();
      if (!r?.ok) failed("The change was not saved.");
      if (!pending) reload();
      if (!pending) landed();
    });
  }
  /** On a plain server: the page's API runs here, and its operations change the tables in the page. */
  function local(edit, input) {
    const html = tables()
      .map((t) => t.outerHTML)
      .join("\n");
    try {
      const ops = api.apply(html, edit, input);
      if (!Array.isArray(ops)) throw new Error(ops?.refused ?? "The edit gave no change.");
      applyOps(ops);
    } catch (e) {
      failed(String(e?.message ?? e));
    }
    watch.takeRecords();
    reload();
    landed();
  }
  /** A cell by its address in an edit's input ("B2", or with its sheet: "Prices!B2"): its sheet, row and column; null if there is none. */
  function cellOf(mainName, key) {
    const far = /^(?:'((?:[^']|'')+)'|([^'!]+))!(.*)$/.exec(key);
    // (An edit that names no sheet is for the first one.)
    const name = far ? (far[1] ?? far[2]).replace(/''/g, "'") : (mainName ?? app.book.sheets[0]?.name);
    const s = app.book.sheets.find((x) => x.name == name),
      at = /^([A-Z]+)(\d+)$/.exec(far ? far[3] : key);
    return s && at ? { s, r: +at[2] - 1, c: colIndex(at[1]) } : null;
  }
  /** A typed value shows at once, before Erga's answer: the same change, made to the grid's own copy of the cells. */
  function ahead(input) {
    if (!input.cells) return;
    for (const [key, v] of Object.entries(input.cells)) {
      const at = cellOf(input.sheet, key);
      if (!at || v == null) continue;
      const { s, r, c } = at,
        k = K(r, c);
      const old = s.cells.get(k) ?? { t: "", s: "", h: false, f: "" };
      const whole = typeof v == "object";
      const t = whole ? (v.value == null ? old.t : String(v.value)) : String(v),
        look = whole && v.style != null ? v.style : old.s,
        f = whole && v.format !== undefined ? (v.format ?? "") : old.f;
      if (t || look || old.h || f) s.cells.set(k, { t, s: look, h: old.h, f });
      else s.cells.delete(k);
      if (t) {
        s.nr = Math.max(s.nr, r + 1);
        s.nc = Math.max(s.nc, c + 1);
      }
    }
    recalc();
  }
  /** `late`: the edit follows another of the same step, which is not on the page yet: its cells do not show ahead. */
  function run([edit, input], late) {
    if (app.mode() == "erga") {
      if (edit == "set_cells" && !late) ahead(input);
      send(edit, input);
    } else if (api) local(edit, input);
    else if (apiReady) apiReady.then(() => (api ? local(edit, input) : failed("This page has no edits: its api.js did not load.")));
    else failed('This page names no edits: it needs <meta name="erga-api" content="api.js">.');
  }

  /** A new step for undo: the newest of the list, and no step is left to make again. */
  function keep(u, o) {
    undos.push({ ...u, sel: { ...app.sel }, sheet: app.sheet().name, goto: o.goto, holds: o.holds });
    if (undos.length > 200) undos.shift();
    redos.length = 0;
    if (o.goto) app.goto = { name: o.goto };
    // On a plain server nothing keeps the change: the sheet says so (at the foot; on a phone, one time in a notice).
    if (!app.changed && app.phone && app.mode() == "local") app.toast(UNSAVED);
    app.changed = true;
  }
  /** One change by the person: `forward` makes it and `inverse` takes it back, each an edit of the page's API with its input. */
  app.act = (forward, inverse, o = {}) => {
    if (!app.canEdit()) return false;
    keep({ forward, inverse }, o);
    run(forward);
    return true;
  };
  /** The last edit is on the page. */
  function landed() {
    merge.landed();
    if (due) {
      // This person's edit of rows or columns is there. With another person's of the same moment the lines are not
      // where this step has them: the steps of that sheet can not be taken back.
      const s = sheetOf(due.name);
      if (s && due.ver != null && s.ver != due.ver) drop(due.name);
      s ? mine.set(due.name.toLowerCase(), s.ver) : mine.delete(due.name.toLowerCase());
      due = null;
    }
    while (!pending && !due && waiting.length) waiting.shift()();
  }
  /**
   * The cells of a step that still hold what the step's other way wrote. A cell that another person (or an agent)
   * changed since is theirs: it stays as it is. Answers the edit for the other cells, and how many stay.
   */
  function still([edit, input], [, wrote]) {
    const cells = {},
      text = (v) =>
        String(v)
          .replace(/\s*[\r\n]+\s*/g, " ")
          .trim();
    let stay = 0;
    for (const [key, v] of Object.entries(input.cells)) {
      const at = cellOf(input.sheet, key),
        now = at?.s.cells.get(K(at.r, at.c)),
        w = wrote.cells[key];
      const want = w != null && typeof w == "object" ? w : { value: w };
      const same =
        !!at &&
        (want.value == null || text(want.value) == (now?.t ?? "")) &&
        (want.style == null || want.style.replace(/\s+/g, " ").trim() == (now?.s ?? "")) &&
        (want.format === undefined || (want.format ?? "") == (now?.f ?? ""));
      if (same) cells[key] = v;
      else stay++;
    }
    return { edit: [edit, { ...input, cells }], stay, none: stay == Object.keys(input.cells).length };
  }
  const stays = (n, one) =>
    app.toast(n == 1 ? `1 ${one} has a newer change: it stays as it is.` : `${n} ${one}s have newer changes: they stay as they are.`);

  // A step of rows, columns or sheets (sheet/undo.js) names its lines by their place. The place holds while only this
  // person's steps change the sheet's rows and columns: each table counts its edits of them (ver), and `mine` has the
  // count at this person's last one, by the sheet's name. Another count: another person's edit came between, and the
  // steps of that sheet are dropped.
  const mine = new Map(),
    waiting = [];
  /** This person's edit of rows, columns or sheets that is on its way: { name: its sheet, ver: that sheet's count after it }. */
  let due = null;
  const sheetOf = (name) => app.book.sheets.find((s) => s.name.toLowerCase() == name?.toLowerCase());
  const drop = (name) => {
    for (const u of [...undos, ...redos]) if (u.rec?.k != "s" && u.rec?.sheet.toLowerCase() == name.toLowerCase()) u.dead = true;
  };
  /** Before a step of a sheet's rows or columns: whether another person's edit of them came since this person's last. */
  function drifted(rec) {
    const s = sheetOf(rec.sheet),
      was = mine.get(rec.sheet.toLowerCase());
    if (rec.k != "s" && s && was != null && was != s.ver) drop(rec.sheet);
  }
  /** Makes a step's edits: the first is the one of rows, columns or sheets. */
  function shape(rec, edits) {
    const s = sheetOf(rec.sheet);
    merge.shape(...edits[0]);
    due = { name: rec.sheet, ver: rec.k == "s" || !s ? null : s.ver + 1 };
    unclip();
    edits.forEach((edit, i) => run(edit, i > 0));
  }

  const step = (from, to, way) => {
    if (app.edit) return;
    if (!app.canEdit()) return;
    // (A step of rows or columns on its way: the next step waits for the page, which the grid reads then. So does a
    // sort's step while any edit is on its way: it looks at the rows as the page has them.)
    if (due || (from.at(-1)?.holds && pending)) return void waiting.push(() => step(from, to, way));
    const u = from.at(-1);
    if (!u) return app.toast(way == "inverse" ? "Nothing to undo." : "Nothing to redo.");
    let edit = u[way];
    // (A sort names its rows by their place: sheet/undo.js, sortStep.)
    if (u.holds && !u.holds(app.book, way)) {
      from.pop();
      return app.toast(`These rows changed since: this step can not be ${way == "inverse" ? "taken back" : "made again"}.`);
    }
    if (u.rec) {
      drifted(u.rec);
      const plan = u.dead
        ? { stop: "Rows or columns changed since: this step can not be taken back.", dead: true }
        : (way == "inverse" ? back : again)(app.book, u.rec);
      // (A step that can never be made goes; one that waits for cells in its way stays the next one.)
      if (plan.dead) from.pop();
      if (plan.stop) return app.toast(plan.stop);
      if (plan.stay) stays(plan.stay, "formula");
      edit = plan.edits;
      if (plan.rec) u.rec = plan.rec;
    } else if (edit[0] == "set_cells") {
      // What another person changed since this step is not undone with it.
      const own = still(edit, u[way == "inverse" ? "forward" : "inverse"]);
      if (own.stay) stays(own.stay, "cell");
      if (own.none) return void from.pop();
      edit = own.edit;
    }
    to.push(from.pop());
    // (A redo of a new sheet or of a new name shows that sheet, as the edit did.)
    app.goto = way == "forward" && u.goto ? { name: u.goto } : { name: u.sheet, sel: { ...u.sel } };
    u.rec ? shape(u.rec, edit) : run(edit);
  };
  app.undo = () => step(undos, redos, "inverse");
  app.redo = () => step(redos, undos, "forward");

  /** All the sheets as one value: each sheet's cells and widths (sheet/merge.js tells two states of the page apart by it). */
  app.snapshot = () => ({
    sheets: app.book.sheets.map((s) => {
      const values = [];
      for (const [k, cell] of s.cells) {
        const r = Math.floor(k / 1024),
          c = k % 1024;
        while (values.length <= r) values.push([]);
        values[r][c] = cellInput(cell);
      }
      for (const row of values) for (let c = 0; c < row.length; c++) row[c] ??= "";
      const columns = (map) => Object.fromEntries([...map].map(([c, v]) => [colName(c), v]));
      return { name: s.name, values, widths: columns(s.widths), formats: columns(s.formats), freeze: s.freeze.join(" ") };
    }),
  });

  /**
   * Writes cells: `changes` is a list of [r, c, { value, style, format }, si] (each may be left out; format "": none;
   * si: another sheet than the one in view).
   * One step for undo. Answers false if nothing changes.
   */
  app.setCells = (changes, o = {}) => {
    const main = app.sheet(),
      cells = {},
      back = {};
    let n = 0;
    for (const [r, c, v, si = app.si] of changes) {
      const s = app.book.sheets[si];
      if (!s || r < 0 || c < 0 || r >= MAX_ROWS || c >= MAX_COLS) continue;
      const old = s.cells.get(K(r, c)),
        was = { value: old?.t ?? "", style: old?.s ?? "" };
      const value = v.value == null || String(v.value) == was.value ? undefined : String(v.value),
        style = v.style == null || v.style == was.style ? undefined : v.style,
        format = v.format == null || v.format == (old?.f ?? "") ? undefined : v.format;
      if (value === undefined && style === undefined && format === undefined) continue;
      // (A cell of another sheet has its sheet in its address: a cut from one sheet to another is one edit.)
      const where = (s == main ? "" : sheetRef(s.name)) + a1(r, c);
      const whole = {
        ...(value === undefined ? {} : { value }),
        ...(style === undefined ? {} : { style }),
        ...(format === undefined ? {} : { format }),
      };
      cells[where] = style === undefined && format === undefined ? value : whole;
      back[where] = format === undefined ? was : { ...was, format: old?.f ?? "" };
      n++;
    }
    if (!n) return false;
    return app.act(["set_cells", { sheet: main.name, cells }], ["set_cells", { sheet: main.name, cells: back }], o);
  };
  /**
   * An edit of rows, columns or sheets: one step for undo, which takes the new lines away again, or puts back the
   * lines that went, with their cells and the formulas that named them (sheet/undo.js). An edit of another kind is
   * made as it is, and is no step.
   */
  app.reshape = (edit, input, o = {}) => {
    if (!app.canEdit()) return false;
    if (due) return (waiting.push(() => app.reshape(edit, input, o)), true);
    const rec = record(app.book, edit, input);
    if (!rec) return (run([edit, input]), true);
    drifted(rec);
    keep({ rec }, o);
    shape(rec, [[edit, input]]);
    return true;
  };

  // ---------------------------------------------------------------- the selection, and the place in the address

  let hashDue = 0;
  function saveHash() {
    clearTimeout(hashDue);
    hashDue = setTimeout(() => {
      const b = app.box(),
        one = b.r1 == b.r2 && b.c1 == b.c2;
      const cell = a1(b.r1, b.c1) + (one ? "" : ":" + a1(Math.min(b.r2, MAX_ROWS - 1), b.c2));
      const hash = "#" + (app.si ? encodeURIComponent(app.sheet().name) + "!" : "") + cell + app.filterText();
      if (hash == location.hash || (hash == "#A1" && !location.hash)) return;
      try {
        history.replaceState(history.state, "", hash);
      } catch {}
    }, 300);
  }
  /** A place as a person writes it ("B2", "A1:C9", "Prices!B2"): { si, r1, c1, r2, c2 }, or null. */
  app.placeOf = (text, si = app.si) => {
    const m = REF.exec(text.trim());
    if (!m) return null;
    const p = parseArea(m[1], m[2]);
    if (p.sheet != null) si = app.book.sheets.findIndex((s) => s.name.toLowerCase() == p.sheet.toLowerCase());
    return si < 0 ? null : { si, ...boxOf(p) };
  };
  function readHash() {
    // (After the selection, the view's filter: sheet/table.js.)
    let [text, ...filter] = location.hash.slice(1).split(";");
    try {
      text = decodeURIComponent(text);
    } catch {}
    const at = text && (app.placeOf(text) ?? app.placeOf(text.replace(/^(.*)!/, "'$1'!")));
    if (!at) return false;
    app.si = at.si;
    app.sel = { r: at.r1, c: at.c1, r2: at.r2, c2: at.c2 };
    app.readFilter(filter);
    return true;
  }
  let liveDue = 0;
  /** Selects cells: (r, c) is the active cell, (r2, c2) the other corner. */
  app.select = (r, c, r2 = r, c2 = c, o = {}) => {
    const fit = (v, max) => Math.max(0, Math.min(max - 1, v));
    // (A row that the filter hides is no place for the selection's ends: the next row that shows is, on the way there.)
    const row = (v, was) => app.shownRow(fit(v, MAX_ROWS), v < was ? -1 : 1);
    app.sel = { r: row(r, app.sel.r), c: fit(c, MAX_COLS), r2: row(r2, app.sel.r2), c2: fit(c2, MAX_COLS) };
    if (o.reveal !== false) {
      const far = o.reveal == "corner";
      app.reveal(far ? app.sel.r2 : app.sel.r, far ? app.sel.c2 : app.sel.c);
    }
    app.draw();
    saveHash();
    clearTimeout(liveDue);
    liveDue = setTimeout(() => {
      const raw = app.raw(app.sel.r, app.sel.c),
        shown = app.calc.show(app.si, app.sel.r, app.sel.c);
      app.el.live.textContent = `${a1(app.sel.r, app.sel.c)}: ${shown || "empty"}${raw[0] == "=" ? `, formula ${raw.slice(1)}` : ""}`;
    }, 200);
  };
  /** Shows another sheet. */
  app.show = (si) => {
    if (si == app.si || !app.book.sheets[si]) return;
    open(app.book.sheets[si].name, app.sheet().name);
    app.si = si;
    app.draw();
    saveHash();
  };

  // ---------------------------------------------------------------- the parts

  installGrid(app);
  installParts(app);
  installEdit(app);
  installInput(app);
  installLooks(app);
  installTable(app);
  installFind(app);
  /** Draws all that shows the state: the grid, the formula bar, the tabs. */
  app.draw = () => {
    app.render();
    app.drawParts();
    app.drawTable();
    app.drawFind();
    app.drawMirrors();
  };

  const narrow = matchMedia("(max-width: 640px)"),
    coarse = matchMedia("(hover: none) and (pointer: coarse)");
  const fitView = () => {
    const phone = narrow.matches || coarse.matches;
    if (phone == app.phone && app.root.dataset.view) return;
    app.phone = phone;
    app.root.dataset.view = phone ? "phone" : "desk";
    app.resetFont();
    if (app.calc) app.draw();
  };
  narrow.addEventListener("change", fitView);
  coarse.addEventListener("change", fitView);
  fitView();
  app.root.classList.toggle("sg-erga", erga());

  // The tables of the page changed: read them again. (Not the grid's own elements; and while a call is under way, the
  // grid is ahead of the page: it reads the page when the last call has answered.)
  const holdsSheet = (n) => n.nodeType == 1 && (n.matches("table.sheet") || !!n.querySelector("table.sheet"));
  const watch = new MutationObserver((records) => {
    const ours = (x) => {
      if (root.contains(x.target)) return false;
      const at = x.target.nodeType == 1 ? x.target : x.target.parentElement;
      return !!at?.closest("table.sheet") || [...x.addedNodes, ...x.removedNodes].some(holdsSheet);
    };
    if (records.some(ours)) reloadSoon();
  });
  watch.observe(doc.body, {
    subtree: true,
    childList: true,
    characterData: true,
    attributes: true,
    attributeFilter: ["style", "data-name", "data-widths", "data-format", "data-formats", "data-freeze", "data-order", "class"],
  });
  addEventListener("erga-editing", () => app.draw());
  // Erga's zoom keys and pinch zoom the grid, not the page's picture: the bars stay in the window.
  window.ergaZoom = (k) => app.zoomBy(k);
  // Erga's find key opens the sheet's own find: it looks in every cell, where Erga's looks in the cells in view.
  window.ergaFind = () => app.openFind(false);
  addEventListener("erga-edited", reloadSoon);
  addEventListener("hashchange", () => readHash() && (app.reveal(app.sel.r, app.sel.c), app.draw()));
  let frame = 0;
  const redraw = () => {
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      app.grow();
      app.render();
    });
  };
  app.el.scroll.addEventListener("scroll", redraw, { passive: true });
  // The grid's window changed (the window's size, a phone's keyboard): the cell that is typed in stays in view.
  new ResizeObserver(() => {
    if (app.edit && app.edit.si == app.si) app.reveal(app.edit.r, app.edit.c);
    redraw();
  }).observe(app.el.scroll);
  doc.fonts?.ready.then(() => {
    app.resetFont();
    app.render();
  });

  // On a phone the on-screen keyboard covers the window's bottom: the grid keeps to the part in view, so that the
  // formula bar stays over the keyboard. (In Erga the page's frame already ends at the keyboard.)
  const vv = window.visualViewport;
  if (vv && window.top === window) {
    const fit = () => {
      const cut = vv.scale < 1.01 && innerHeight - vv.height > 60;
      app.root.style.height = cut ? vv.height + "px" : "";
      app.root.style.transform = cut && vv.offsetTop ? `translateY(${vv.offsetTop}px)` : "";
    };
    vv.addEventListener("resize", fit);
    vv.addEventListener("scroll", fit);
  }

  // ---------------------------------------------------------------- the document's own functions

  async function loadFunctions(again = 0) {
    const fns = {},
      sigs = {};
    let error = "",
      retry = false;
    for (const file of [options.functions ?? []].flat()) {
      try {
        const url = new URL(file, doc.baseURI);
        if (again) url.searchParams.set("again", again);
        const mod = await import(url.href);
        for (const [name, f] of Object.entries(mod)) {
          if (typeof f != "function") continue;
          fns[name.toUpperCase()] = f;
          sigs[name.toUpperCase()] = signature(name.toUpperCase(), f);
        }
      } catch (e) {
        error = `${file} did not load: ${e?.message ?? e}`;
        // (A file that did not come is asked for again, two times; one that came with an error in it is not.)
        retry ||= !(e instanceof SyntaxError) && again < 2;
      }
    }
    if (retry) return setTimeout(loadFunctions, 1000 + 2000 * again, again + 1);
    Object.assign(app, { fns, sigs, fnError: error });
    cache = { names: new Set(), answers: new Map() };
    recalc();
  }

  reload();
  if (readHash()) {
    app.reveal(app.sel.r, app.sel.c);
    app.draw();
  }
  loadFunctions();
  if (doc.querySelector('meta[name="erga-api"]')?.getAttribute("content") && !erga())
    apiReady = loadApi({ doc, fallback: null }).then(
      (mod) => (api = mod),
      () => (api = null)
    );
  if (!app.phone) app.focusGrid();

  // ---------------------------------------------------------------- for scripts and agents

  const at = (ref) =>
    app.placeOf(String(ref), 0) ??
    (() => {
      throw new Error(`"${ref}" is not a cell or a range, as "B2" or "Prices!A1:C9".`);
    })();
  const plain = (v) => (isErr(v) ? v.err : v);
  const api2 = {
    /** The sheets' names. */
    sheets: () => app.book.sheets.map((s) => s.name),
    /** A cell's value: a number, a text, true or false, null (empty); an error is its text ("#DIV/0!"). */
    get: (ref) => ((p) => plain(app.calc.value(p.si, p.r1, p.c1)))(at(ref)),
    /** A cell as it shows ("$9.00"). */
    text: (ref) => ((p) => app.calc.show(p.si, p.r1, p.c1))(at(ref)),
    /** What was typed in a cell ("=B2*C2"). */
    formula: (ref) => ((p) => app.raw(p.r1, p.c1, p.si))(at(ref)),
    /** A range's values, as rows. Whole columns ("A:C") end where the sheet's content ends. */
    values(ref) {
      const p = at(ref),
        ext = app.calc.extent(p.si),
        out = [];
      const r2 = p.open ? Math.min(p.r2, ext.nr - 1) : p.r2,
        c2 = p.open ? Math.min(p.c2, ext.nc - 1) : p.c2;
      for (let r = p.r1; r <= r2; r++) {
        const row = [];
        for (let c = p.c1; c <= c2; c++) row.push(plain(app.calc.value(p.si, r, c)));
        out.push(row);
      }
      return out;
    },
    /**
     * Makes one of the page's edits (api.js), as a person's change: sheet.edit("set_cells", { at: "A1", values: [[1, 2]] }).
     * An edit of rows, columns or sheets is a step for undo.
     */
    edit: (edit, input = {}) => app.reshape(edit, input),
    /** Selects a cell or a range. */
    select(ref) {
      const p = at(ref);
      app.show(p.si);
      app.select(p.r1, p.c1, Math.min(p.r2, MAX_ROWS - 1), Math.min(p.c2, MAX_COLS - 1));
    },
  };
  window.sheet = api2;
  return api2;
}
