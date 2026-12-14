// Erga Oracle for the Design Board's own edits (`templates/design-board/api.js`), as Erga makes them
// (`contracts/page/ops.ts`).
// Law: any run of the board's edits leaves the board that a small model of it has: the same rows and frames, in
// their order, each with its size, whether its mock is dark, its note and the frames that its arrows lead to; an id is one element's and is given one time; an edit
// that the model refuses is refused; no edit changes the name of a frame, or the mock of a frame that it does not
// delete or give a new mock; a new mock is the HTML given; and a copy has the mock of the frame it copies, with its note, and its arrows lead where the frame's do, or to the copy of a frame that was copied with it. Its failure loses a person's work (a frame gone with another, a mock
// written over) or points a link at the wrong frame.
import { readFileSync } from "node:fs";
import { Arbitrary, Schema } from "effect";
import { applyChanges, planPageOps } from "../../../contracts/page/ops.ts";
import { decodeAttr } from "../../../contracts/page/source.ts";
import * as M from "../../../shared/manuscript.ts";
import { defineOracle, differs, pass, violation } from "../index.ts";

const LAW = "BOARD.EDITS_KEEP_THE_BOARD";
type Api = { apply(html: string, edit: string, input: unknown): unknown };
const api: Api = (await import("../../../templates/design-board/api.js" as string)).default;
// (One element of a mock has an id, so that a copy must give its own.)
const START = readFileSync(new URL("../../../templates/design-board/index.html", import.meta.url), "utf8").replace(
  '<p class="btn quiet" data-to="f2">',
  '<p class="btn quiet" id="go" data-to="f2">'
);
if (!START.includes('id="go"')) throw new Error("the board's sample has no quiet button with an arrow to f2");

const DIMS: Record<string, { w: number; h: number }> = {
  phone: { w: 390, h: 844 },
  tablet: { w: 820, h: 1180 },
  laptop: { w: 1440, h: 900 },
};
/** `note`: its note's paragraphs (null: it has none); `to`: the frames that the arrows of its mock lead to, in order. */
type Frame = { id: string; size: string; w: number; h: number; dark: boolean; note: string[] | null; to: string[] };
type Row = { id: string; frames: Frame[] };
/** `go`: the frame whose mock has the element with id="go", if one has. */
type Board = { rows: Row[]; f: number; r: number; go: string | null };
/** Mocks to give a frame: one that is whole (with an arrow to f2 and one to f5), one with the id "go", and four that are refused. */
const MOCKS = [
  '<h1 data-to="f5">Hi</h1>\n<p class="btn" data-to="f2">On</p>',
  '<p id="go">x</p>',
  "<p>x",
  '<p id="f1">x</p>',
  "  ",
  '<p id="a">x</p><p id="a">y</p>',
];
/** A note's text: words, two paragraphs with marks to escape among blank lines, none (the note goes), and no text. */
const NOTES: unknown[] = ["Why?", ' One & <b>"two"</b> \n\n  Three.\n', "", " \n ", 7];

const Pick = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 15 }));
const SizeSchema = Schema.Literals(["phone", "tablet", "laptop", "free", "none"]);
const Px = Schema.Literals([0, 300, 844, 1200]);
const StepSchema = Schema.Union([
  // (mock 13: a mock that has the id the board gives next.)
  Schema.Struct({ edit: Schema.Literal("add_frame"), row: Pick, after: Pick, size: SizeSchema, width: Px, height: Px, mock: Pick }),
  Schema.Struct({ edit: Schema.Literal("set_frame"), frame: Pick, size: SizeSchema, width: Px, height: Px }),
  // (shade: set_frame with dark, and a size or none.)
  Schema.Struct({ edit: Schema.Literal("shade"), frame: Pick, dark: Schema.Boolean, size: SizeSchema }),
  // (mock: set_frame with html, one of MOCKS, dark or not, and a size or none.)
  Schema.Struct({
    edit: Schema.Literal("mock"),
    frame: Pick,
    mock: Pick,
    dark: Schema.Literals(["none", "dark", "light"]),
    size: SizeSchema,
  }),
  // (note: set_note with one of NOTES.)
  Schema.Struct({ edit: Schema.Literal("note"), frame: Pick, text: Pick }),
  Schema.Struct({ edit: Schema.Literal("move_frame"), frame: Pick, row: Pick, after: Pick }),
  Schema.Struct({ edit: Schema.Literal("duplicate_frame"), frame: Pick, after: Pick }),
  Schema.Struct({ edit: Schema.Literal("delete_frame"), frame: Pick }),
  Schema.Struct({ edit: Schema.Literal("add_row"), after: Pick, size: SizeSchema }),
  Schema.Struct({ edit: Schema.Literal("move_row"), row: Pick, after: Pick }),
  Schema.Struct({ edit: Schema.Literal("duplicate_row"), row: Pick }),
  Schema.Struct({ edit: Schema.Literal("delete_row"), row: Pick }),
]);
const HistorySchema = Schema.Struct({ steps: Schema.Array(StepSchema).check(Schema.isMinLength(1), Schema.isMaxLength(12)) });
type History = typeof HistorySchema.Type;
type Step = History["steps"][number];

/** A pick names one of the board's rows or frames, counted round; the last two picks name one that is not there, and none. */
const rowAt = (b: Board, n: number) => (n == 15 ? undefined : n == 14 ? "r99" : b.rows[n % b.rows.length]?.id);
const frameAt = (b: Board, n: number) => {
  const all = b.rows.flatMap((r) => r.frames);
  return n == 15 ? undefined : n == 14 || !all.length ? "f99" : all[n % all.length].id;
};
/** The edit's input, as a tool call gives it: what a step leaves out is not there. */
function inputOf(b: Board, s: Step): Record<string, unknown> {
  const size = "size" in s && s.size != "none" ? { size: s.size } : {},
    px = "width" in s ? { ...(s.width ? { width: s.width } : {}), ...(s.height ? { height: s.height } : {}) } : {},
    after = (id: string | undefined) => (id == null ? {} : { after: id });
  if (s.edit == "add_frame")
    return {
      row: rowAt(b, s.row),
      ...after(frameAt(b, s.after)),
      ...size,
      ...px,
      ...(s.mock == 13 ? { html: `<p id="f${b.f + 1}">x</p>` } : {}),
    };
  if (s.edit == "set_frame") return { frame: frameAt(b, s.frame), ...size, ...px };
  if (s.edit == "shade") return { frame: frameAt(b, s.frame), dark: s.dark, ...size };
  if (s.edit == "mock")
    return {
      frame: frameAt(b, s.frame),
      html: MOCKS[s.mock % MOCKS.length],
      ...(s.dark == "none" ? {} : { dark: s.dark == "dark" }),
      ...size,
    };
  if (s.edit == "note") return { frame: frameAt(b, s.frame), text: NOTES[s.text % NOTES.length] };
  if (s.edit == "duplicate_frame") return { frame: frameAt(b, s.frame), ...after(frameAt(b, s.after)) };
  if (s.edit == "move_row") return { row: rowAt(b, s.row), ...after(rowAt(b, s.after)) };
  if (s.edit == "move_frame")
    return { frame: frameAt(b, s.frame), ...(rowAt(b, s.row) ? { row: rowAt(b, s.row) } : {}), ...after(frameAt(b, s.after)) };
  if (s.edit == "delete_frame") return { frame: frameAt(b, s.frame) };
  if (s.edit == "add_row") return { ...after(rowAt(b, s.after)), ...size };
  return { row: rowAt(b, s.row) };
}

/** The model: the board after an edit, or null where the edit is refused. */
function step(b: Board, edit: string, i: Record<string, unknown>): Board | null {
  const rows = b.rows.map((r) => ({ id: r.id, frames: r.frames.map((f) => ({ ...f, to: [...f.to] })) })),
    next = { rows, f: b.f, r: b.r, go: b.go },
    row = (id: unknown) => rows.find((r) => r.id == id),
    home = (id: unknown) => rows.find((r) => r.frames.some((f) => f.id == id)),
    size = i.size as string | undefined,
    w = i.width as number | undefined,
    h = i.height as number | undefined;
  /** The size that the input asks for, over the one there was; null: refused. */
  const sized = (was: string) => {
    const s = size ?? (w != null ? "free" : was);
    return s != "free" && w != null ? null : s;
  };
  if (edit == "add_frame") {
    const r = row(i.row);
    // (An id is one element's: a mock with an id of the board's kind is refused.)
    if (!r || /id="[fr]\d+"/.test(String(i.html ?? ""))) return null;
    const at = i.after == null ? r.frames.length - 1 : r.frames.findIndex((f) => f.id == i.after);
    if (i.after != null && at < 0) return null;
    const near = r.frames[at],
      s = sized(near?.size ?? "phone");
    if (!s) return null;
    const own = near?.size == "free" ? near : { w: 800, h: 600 };
    r.frames.splice(at + 1, 0, {
      id: `f${++next.f}`,
      size: s,
      w: s == "free" ? (w ?? own.w) : DIMS[s].w,
      h: h ?? (s == "free" ? own.h : DIMS[s].h),
      dark: false,
      note: null,
      to: [],
    });
    return next;
  }
  if (edit == "set_frame") {
    const f = home(i.frame)?.frames.find((f) => f.id == i.frame);
    if (!f) return null;
    const s = sized(f.size);
    if (!s || (size == null && w == null && h == null && i.dark == null && i.html == null)) return null;
    if (i.html != null) {
      // (A mock is whole, not empty, and its ids are its own: "go" may be the id of the mock that it replaces.)
      const html = String(i.html),
        ids = [...html.matchAll(/id="([^"]*)"/g)].map((m) => m[1]);
      if (!html.trim() || !/<\/p>$/.test(html) || ids.some((id, n) => /^[fr]\d+$/.test(id) || ids.indexOf(id) != n)) return null;
      if (ids.includes("go") && b.go && b.go != f.id) return null;
      next.go = ids.includes("go") ? f.id : b.go == f.id ? null : b.go;
      f.to = [...html.matchAll(/data-to="([^"]*)"/g)].map((m) => m[1]);
    }
    Object.assign(f, { size: s, w: s == "free" ? (w ?? f.w) : DIMS[s].w, h: h ?? (size != null && s != "free" ? DIMS[s].h : f.h) });
    if (i.dark != null) f.dark = i.dark as boolean;
    return next;
  }
  if (edit == "set_note") {
    const f = home(i.frame)?.frames.find((f) => f.id == i.frame);
    if (!f || typeof i.text != "string") return null;
    const lines = i.text
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    // (No words: the note goes; a frame with none has none to take away.)
    if (!lines.length && !f.note) return null;
    f.note = lines.length ? lines : null;
    return next;
  }
  /** A copy's arrows: one that led to a frame copied with it (`made`: that frame's id, and its copy's) leads to the copy. */
  const led = (f: Frame, made: Map<string, string>) => f.to.map((t) => made.get(t) ?? t);
  if (edit == "duplicate_frame") {
    const f = home(i.frame)?.frames.find((f) => f.id == i.frame),
      to = home(i.after ?? i.frame);
    if (!f || !to) return null;
    const id = `f${++next.f}`;
    to.frames.splice(to.frames.findIndex((x) => x.id == (i.after ?? i.frame)) + 1, 0, { ...f, id, to: led(f, new Map([[f.id, id]])) });
    return next;
  }
  if (edit == "move_row" || edit == "duplicate_row") {
    const at = rows.findIndex((r) => r.id == i.row);
    if (at < 0) return null;
    if (edit == "duplicate_row") {
      const made = new Map(rows[at].frames.map((f, n) => [f.id, `f${next.f + 1 + n}`]));
      rows.splice(at + 1, 0, { id: `r${++next.r}`, frames: rows[at].frames.map((f) => ({ ...f, id: `f${++next.f}`, to: led(f, made) })) });
      return next;
    }
    if (i.after == i.row || (i.after != null && !row(i.after)) || rows.length == 1) return null;
    const [r] = rows.splice(at, 1);
    rows.splice(i.after == null ? 0 : rows.findIndex((x) => x.id == i.after) + 1, 0, r);
    return next;
  }
  if (edit == "move_frame") {
    const from = home(i.frame),
      to = i.row == null ? from : row(i.row);
    if (!from || !to || i.after == i.frame || (i.after != null && !to.frames.some((f) => f.id == i.after))) return null;
    const [f] = from.frames.splice(
      from.frames.findIndex((f) => f.id == i.frame),
      1
    );
    to.frames.splice(i.after == null ? 0 : to.frames.findIndex((x) => x.id == i.after) + 1, 0, f);
    return next;
  }
  if (edit == "delete_frame") {
    const r = home(i.frame);
    if (!r) return null;
    if (b.go == i.frame) next.go = null;
    r.frames.splice(
      r.frames.findIndex((f) => f.id == i.frame),
      1
    );
    return next;
  }
  if (edit == "add_row") {
    const at = i.after == null ? rows.length - 1 : rows.findIndex((r) => r.id == i.after);
    return at < 0 ? null : added(next, at, size ?? "phone");
  }
  const at = rows.findIndex((r) => r.id == i.row);
  if (at < 0 || rows.length == 1) return null;
  if (rows[at].frames.some((f) => f.id == b.go)) next.go = null;
  rows.splice(at, 1);
  return next;
}
function added(b: Board, at: number, s: string): Board {
  const f = {
    id: `f${++b.f}`,
    size: s,
    w: s == "free" ? 800 : DIMS[s].w,
    h: s == "free" ? 600 : DIMS[s].h,
    dark: false,
    note: null,
    to: [],
  };
  b.rows.splice(at + 1, 0, { id: `r${++b.r}`, frames: [f] });
  return b;
}

const attrOf = (open: string, name: string) => new RegExp(`\\s${name}="([^"]*)"`).exec(open)?.[1] ?? "";
const kids = (el: M.ElementNode, tag: string, cls: string, src: string) =>
  el.children.filter(
    (c): c is M.ElementNode =>
      c.kind == "element" && c.tag == tag && ` ${attrOf(src.slice(c.from, c.openTo), "class")} `.includes(` ${cls} `)
  );
/**
 * The page's board as its HTML has it, each frame with what is in it (but its ids, whether it is dark, the frames that
 * its arrows name, and its note, which the frame has apart), every id of the page, and the board's data-last.
 */
function read(src: string) {
  const root = M.parseHtml(src),
    all: M.ElementNode[] = [];
  const walk = (el: M.ElementNode) => {
    for (const c of el.children) if (c.kind == "element") all.push(c), walk(c);
  };
  walk(root);
  const main = all.find((el) => ` ${attrOf(src.slice(el.from, el.openTo), "class")} `.includes(" board "))!,
    inner = new Map<string, string>();
  const rows = kids(main, "section", "row", src).map((r) => ({
    id: attrOf(src.slice(r.from, r.openTo), "id"),
    frames: kids(r, "figure", "frame", src).map((f) => {
      const open = src.slice(f.from, f.openTo),
        cls = attrOf(open, "class").split(/\s+/),
        size = ["phone", "tablet", "laptop"].find((c) => cls.includes(c)) ?? "free",
        px = (name: string, d: number) => Number(new RegExp(`${name}: (\\d+)px`).exec(attrOf(open, "style"))?.[1] ?? d),
        id = attrOf(open, "id");
      const screen = kids(f, "div", "screen", src)[0],
        dark = !!screen && attrOf(src.slice(screen.from, screen.openTo), "class").split(/\s+/).includes("dark");
      const note = kids(f, "aside", "note", src)[0],
        whole = (el: M.ElementNode) => src.slice(el.from, el.to);
      inner.set(
        id,
        (note ? src.slice(f.openTo, note.from) + src.slice(note.to, f.closeFrom) : src.slice(f.openTo, f.closeFrom))
          .replace(/\s+/g, " ")
          .replace(/ (?:id|data-to)="[^"]*"/g, "")
          .replace(/<div class="screen(?: dark)?"/, '<div class="screen"')
      );
      return {
        id,
        size,
        w: size == "free" ? px("--w", 800) : DIMS[size].w,
        h: px("--h", size == "free" ? 600 : DIMS[size].h),
        dark,
        // (A note is an aside with data-erga-apart, and its words are in paragraphs, as they were given.)
        note: note
          ? [
              ...(/^<aside class="note" data-erga-apart>/.test(whole(note)) ? [] : ["not apart"]),
              ...[...whole(note).matchAll(/<p>([^<]*)<\/p>/g)].map((m) => decodeAttr(m[1])),
            ]
          : null,
        to: screen ? [...whole(screen).matchAll(/ data-to="([^"]*)"/g)].map((m) => m[1]) : [],
      };
    }),
  }));
  const ids = all.map((el) => attrOf(src.slice(el.from, el.openTo), "id")).filter(Boolean);
  return { rows, inner, ids, last: attrOf(src.slice(main.from, main.openTo), "data-last") };
}

interface Seen {
  /** After each step: the board in the page, and the model's. */
  boards: { real: Row[]; model: Row[] }[];
  /** Steps whose refusal differs from the model's. */
  refusals: unknown[];
  /**
   * Ids that two elements have, ids given a second time, frames whose name or mock an edit changed, and copies that
   * have not the mock of their frame.
   */
  twice: string[];
  again: string[];
  touched: string[];
  copies: string[];
  /** Frames whose new mock is not the HTML given, under the name they had. */
  mocks: string[];
  /** The board's data-last where it is not the last numbers given. */
  last: string[];
  /** Edits whose answer takes the caret where it should stay, or leaves it where a new name is to type over. */
  carets: string[];
  error: string | null;
}

defineOracle<History, History, { ok: true }>({
  id: "page.board",
  owns: ["templates/design-board/api.js"],
  law: {
    id: LAW,
    statement:
      "Any run of the Design Board's edits (add, resize, shade, move, duplicate and delete a frame, give it a new mock, and give it a note, change it or take it away; add, move, duplicate and delete a row), with rows and frames that are there or not, leaves the rows and frames of a small model in their order, sizes and shades, each with its note (its lines as paragraphs, apart from the mock's text) and the frames that its mock's arrows lead to (a copy's arrow to a frame copied with it leads to that frame's copy), refuses what the model refuses (also a mock that is empty, has a tag that does not close, or an id that is another element's, two times in it, or of the board's kind; a note's text that is no string; no words for a frame with no note), gives each id to one element, and a frame's or a row's one time (data-last keeps the last numbers), changes no name, and no mock of a frame that stays but the one that gets a new mock, which is the HTML given, gives a copy the mock of its frame, and takes the caret only for a new frame or row (a copy, a move, a Delete and a note say that it stays).",
    authority: "templates/design-board/api.js, templates/design-board/index.html",
  },
  arbitrary: Arbitrary.schema(HistorySchema),
  states: [
    "row-emptied",
    "id-not-given-again",
    "refused",
    "long-phone",
    "copied",
    "mock-replaced",
    "id-of-a-mock-that-went",
    "note-set",
    "note-taken-away",
    "arrow-between-copies",
  ],
  histories: {
    fixedSeeds: [0, 1, 2, 3],
    runs: 80,
    constructed: [
      {
        name: "a-row-loses-its-frames-and-gets-one",
        enters: ["row-emptied", "id-not-given-again"],
        build: () => ({
          steps: [
            { edit: "delete_frame", frame: 0 },
            { edit: "delete_frame", frame: 0 },
            { edit: "delete_frame", frame: 0 },
            { edit: "delete_frame", frame: 2 },
            { edit: "add_frame", row: 0, after: 15, size: "none", width: 0, height: 0, mock: 0 },
            { edit: "move_frame", frame: 0, row: 1, after: 15 },
            { edit: "move_frame", frame: 2, row: 0, after: 15 },
          ],
        }),
      },
      {
        name: "what-is-not-there-is-refused",
        enters: ["refused"],
        build: () => ({
          steps: [
            { edit: "add_frame", row: 14, after: 15, size: "none", width: 0, height: 0, mock: 0 },
            { edit: "add_frame", row: 0, after: 4, size: "none", width: 0, height: 0, mock: 0 },
            { edit: "add_frame", row: 0, after: 15, size: "none", width: 0, height: 0, mock: 13 },
            { edit: "set_frame", frame: 14, size: "phone", width: 0, height: 0 },
            { edit: "set_frame", frame: 0, size: "tablet", width: 300, height: 0 },
            { edit: "set_frame", frame: 0, size: "none", width: 0, height: 0 },
            { edit: "move_frame", frame: 0, row: 15, after: 0 },
            { edit: "delete_row", row: 14 },
            { edit: "delete_row", row: 0 },
            { edit: "delete_row", row: 0 },
          ],
        }),
      },
      {
        name: "copies-of-a-frame-and-a-row-and-a-row-moved",
        enters: ["copied"],
        build: () => ({
          steps: [
            { edit: "duplicate_frame", frame: 0, after: 15 },
            { edit: "shade", frame: 1, dark: true, size: "none" },
            { edit: "duplicate_frame", frame: 1, after: 6 },
            { edit: "duplicate_row", row: 0 },
            { edit: "move_row", row: 2, after: 15 },
            { edit: "move_row", row: 0, after: 2 },
            { edit: "shade", frame: 0, dark: false, size: "tablet" },
            { edit: "move_row", row: 0, after: 0 },
            { edit: "duplicate_frame", frame: 14, after: 15 },
            { edit: "duplicate_row", row: 14 },
          ],
        }),
      },
      {
        name: "a-frame-gets-a-new-mock",
        enters: ["mock-replaced", "id-of-a-mock-that-went", "refused"],
        build: () => ({
          steps: [
            { edit: "mock", frame: 1, mock: 0, dark: "none", size: "none" },
            // (The id "go" is f1's: its own new mock may have it, another frame's may not, until f1's has it no more.)
            { edit: "mock", frame: 0, mock: 1, dark: "dark", size: "none" },
            { edit: "mock", frame: 1, mock: 1, dark: "none", size: "none" },
            { edit: "mock", frame: 0, mock: 0, dark: "light", size: "tablet" },
            { edit: "mock", frame: 1, mock: 1, dark: "none", size: "none" },
            { edit: "mock", frame: 2, mock: 2, dark: "none", size: "none" },
            { edit: "mock", frame: 2, mock: 3, dark: "none", size: "none" },
            { edit: "mock", frame: 2, mock: 4, dark: "dark", size: "none" },
            { edit: "mock", frame: 2, mock: 5, dark: "none", size: "none" },
            { edit: "mock", frame: 14, mock: 0, dark: "none", size: "none" },
            { edit: "duplicate_frame", frame: 1, after: 15 },
            { edit: "delete_frame", frame: 1 },
            { edit: "mock", frame: 4, mock: 1, dark: "none", size: "none" },
          ],
        }),
      },
      {
        name: "a-note-comes-changes-and-goes-and-arrows-go-with-their-copies",
        enters: ["note-set", "note-taken-away", "arrow-between-copies", "copied", "refused"],
        build: () => ({
          steps: [
            // (f1 has no note to take away; text that is no string.)
            { edit: "note", frame: 0, text: 2 },
            { edit: "note", frame: 0, text: 4 },
            { edit: "note", frame: 0, text: 0 },
            { edit: "note", frame: 0, text: 1 },
            { edit: "note", frame: 14, text: 0 },
            // (The row's copy: f7's arrow leads to f8, f8's to f9, and f8 has f2's note.)
            { edit: "duplicate_row", row: 0 },
            { edit: "note", frame: 0, text: 3 },
            { edit: "note", frame: 0, text: 2 },
            // (A frame's copy: its arrow leads where the frame's does. A new mock has its own arrows.)
            { edit: "duplicate_frame", frame: 1, after: 15 },
            { edit: "mock", frame: 2, mock: 0, dark: "none", size: "none" },
            { edit: "duplicate_frame", frame: 2, after: 5 },
            { edit: "move_frame", frame: 1, row: 1, after: 15 },
            { edit: "delete_frame", frame: 2 },
          ],
        }),
      },
      {
        name: "a-long-phone-and-a-wide-one",
        enters: ["long-phone"],
        build: () => ({
          steps: [
            { edit: "set_frame", frame: 0, size: "none", width: 0, height: 1200 },
            { edit: "add_frame", row: 0, after: 0, size: "none", width: 0, height: 0, mock: 0 },
            { edit: "set_frame", frame: 0, size: "none", width: 300, height: 0 },
            { edit: "set_frame", frame: 2, size: "phone", width: 0, height: 0 },
            { edit: "add_row", after: 0, size: "laptop" },
          ],
        }),
      },
    ],
  },
  model: () => ({ ok: true }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive(h, observe) {
        let src = START,
          board: Board = { rows: read(src).rows, f: 6, r: 2, go: "f1" };
        const ever = new Set(read(src).ids);
        const seen: Seen = {
          boards: [],
          refusals: [],
          twice: [],
          again: [],
          touched: [],
          copies: [],
          mocks: [],
          last: [],
          carets: [],
          error: null,
        };
        for (const s of h.steps) {
          const input = inputOf(board, s),
            edit = s.edit == "shade" || s.edit == "mock" ? "set_frame" : s.edit == "note" ? "set_note" : s.edit,
            // (The model first: an edit that changed its input would show the model the changed one.)
            want = step(board, edit, input),
            answer = api.apply(src, edit, input);
          if (!Array.isArray(answer)) {
            if (want) seen.refusals.push({ step: s, input, refused: (answer as { refused?: string }).refused });
            else observe("reach", "refused");
            continue;
          }
          if (!want) {
            seen.refusals.push({ step: s, input, made: true });
            break;
          }
          const plan = planPageOps(src, answer as never);
          if ("error" in plan) {
            seen.error = `${s.edit} ${JSON.stringify(input)}: ${plan.error}`;
            break;
          }
          // (A copy, a move and a Delete leave the caret where it is; a new frame or row takes it, to its name.)
          if (!/^(set|shade|mock)/.test(s.edit) && !!plan.still == s.edit.startsWith("add")) seen.carets.push(s.edit);
          const was = read(src),
            next = applyChanges(src, plan.changes),
            now = read(next);
          seen.boards.push({ real: now.rows, model: want.rows });
          seen.twice.push(...now.ids.filter((id, n) => now.ids.indexOf(id) != n));
          for (const id of now.ids) {
            // (A frame's or a row's id is given one time; an id in a mock's copy may be one that a deleted copy had.)
            if (!was.ids.includes(id) && ever.has(id) && /^[fr]\d+$/.test(id)) seen.again.push(id);
            ever.add(id);
          }
          // (A new mock is the HTML given, in the frame's div.screen, after the name that the frame had.)
          const given = s.edit == "mock" ? String(input.frame) : null,
            old = given ? was.inner.get(given)! : "",
            asked = `${old.slice(0, old.indexOf('<div class="screen"'))}<div class="screen"> ${String(input.html)
              .replace(/\s+/g, " ")
              .replace(/ (?:id|data-to)="[^"]*"/g, "")} </div> `;
          if (given && now.inner.get(given) != asked) seen.mocks.push(`${given}: ${now.inner.get(given)}`);
          if (given) observe("reach", "mock-replaced");
          // (An id that went with a mock is free: another frame's new mock may have it.)
          if (given && !board.go && want.go) observe("reach", "id-of-a-mock-that-went");
          for (const [id, inner] of now.inner)
            if (id != given && was.inner.has(id) && was.inner.get(id) != inner) seen.touched.push(`${s.edit}: ${id}`);
          // (A copy of a frame is named as a copy; a copy of a row has its frames as they are named.)
          const fresh = now.rows.flatMap((r) => r.frames).filter((f) => !was.inner.has(f.id)),
            from =
              s.edit == "duplicate_frame"
                ? [was.inner.get(String(input.frame))?.replace("</figcaption>", " copy</figcaption>")]
                : s.edit == "duplicate_row"
                  ? was.rows.find((r) => r.id == input.row)!.frames.map((f) => was.inner.get(f.id))
                  : null;
          if (from) {
            observe("reach", "copied");
            fresh.forEach((f, n) => now.inner.get(f.id) != from[n] && seen.copies.push(`${s.edit}: ${f.id}`));
            if (fresh.length != from.length) seen.copies.push(`${s.edit}: ${fresh.length} new frames, not ${from.length}`);
          }
          if (now.last != `f${want.f} r${want.r}`) seen.last.push(`${s.edit}: ${now.last}, not f${want.f} r${want.r}`);
          if (s.edit == "note")
            observe("reach", want.rows.some((r) => r.frames.some((f) => f.id == input.frame && f.note)) ? "note-set" : "note-taken-away");
          // (A copy with an arrow to another copy: both were frames of the row copied.)
          if (
            from &&
            fresh.some((f) => want.rows.some((r) => r.frames.some((x) => x.id == f.id && x.to.some((t) => fresh.some((y) => y.id == t)))))
          )
            observe("reach", "arrow-between-copies");
          if (want.rows.some((r) => !r.frames.length)) observe("reach", "row-emptied");
          // (An add after the frame with the last number went: the new frame has the number after it.)
          if (s.edit.startsWith("add") && board.f > Math.max(0, ...board.rows.flatMap((r) => r.frames.map((f) => Number(f.id.slice(1))))))
            observe("reach", "id-not-given-again");
          if (want.rows.some((r) => r.frames.some((f) => f.size != "free" && f.h != DIMS[f.size].h))) observe("reach", "long-phone");
          src = next;
          board = want;
        }
        observe("out", seen);
      },
    },
  ],
  check(_h, trace) {
    const out = trace.find((o) => o.checkpoint === "out")?.value as Seen | undefined;
    if (!out) return violation(LAW, "out", "missing observation");
    return (
      differs(LAW, "plan", out.error, null, "Erga could not make the edit's answer") ??
      differs(LAW, "refusals", out.refusals, [], "an edit was refused where the model makes it, or made where the model refuses it") ??
      differs(
        LAW,
        "board",
        out.boards.map((b) => b.real),
        out.boards.map((b) => b.model),
        "the page's rows and frames are not the model's"
      ) ??
      differs(
        LAW,
        "ids",
        { twice: out.twice, again: out.again },
        { twice: [], again: [] },
        "an id is two elements', or was given a second time"
      ) ??
      differs(LAW, "last", out.last, [], "data-last is not the last numbers given") ??
      differs(LAW, "mocks", out.touched, [], "an edit changed the name or the mock of a frame that stays") ??
      differs(LAW, "copies", out.copies, [], "a copy has not the name and the mock of its frame") ??
      differs(LAW, "new mocks", out.mocks, [], "a frame's new mock is not the HTML given, or its name changed") ??
      differs(LAW, "carets", out.carets, [], "a copy, a move, a Delete or a note takes the caret, or a new frame or row leaves it") ??
      pass
    );
  },
});
