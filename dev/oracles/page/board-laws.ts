// Erga Oracle for the Design Board's own edits (`templates/design-board/api.js`), as Erga makes them
// (`contracts/page/ops.ts`).
// Law: any run of the board's edits leaves the board that a small model of it has: the same rows and frames, in
// their order, each with its size; an id is one element's and is given one time; an edit that the model refuses is
// refused; and no edit changes the name or the mock of a frame that it does not delete. Its failure loses a person's
// work (a frame gone with another, a mock written over) or points a link at the wrong frame.
import { readFileSync } from "node:fs";
import { Arbitrary, Schema } from "effect";
import { applyChanges, planPageOps } from "../../../contracts/page/ops.ts";
import * as M from "../../../shared/manuscript.ts";
import { defineOracle, differs, pass, violation } from "../index.ts";

const LAW = "BOARD.EDITS_KEEP_THE_BOARD";
type Api = { apply(html: string, edit: string, input: unknown): unknown };
const api: Api = (await import("../../../templates/design-board/api.js" as string)).default;
const START = readFileSync(new URL("../../../templates/design-board/index.html", import.meta.url), "utf8");

const DIMS: Record<string, { w: number; h: number }> = {
  phone: { w: 390, h: 844 },
  tablet: { w: 820, h: 1180 },
  laptop: { w: 1440, h: 900 },
};
type Frame = { id: string; size: string; w: number; h: number };
type Row = { id: string; frames: Frame[] };
type Board = { rows: Row[]; f: number; r: number };

const Pick = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 15 }));
const SizeSchema = Schema.Literals(["phone", "tablet", "laptop", "free", "none"]);
const Px = Schema.Literals([0, 300, 844, 1200]);
const StepSchema = Schema.Union([
  // (mock 13: a mock that has the id the board gives next.)
  Schema.Struct({ edit: Schema.Literal("add_frame"), row: Pick, after: Pick, size: SizeSchema, width: Px, height: Px, mock: Pick }),
  Schema.Struct({ edit: Schema.Literal("set_frame"), frame: Pick, size: SizeSchema, width: Px, height: Px }),
  Schema.Struct({ edit: Schema.Literal("move_frame"), frame: Pick, row: Pick, after: Pick }),
  Schema.Struct({ edit: Schema.Literal("delete_frame"), frame: Pick }),
  Schema.Struct({ edit: Schema.Literal("add_row"), after: Pick, size: SizeSchema }),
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
  if (s.edit == "move_frame")
    return { frame: frameAt(b, s.frame), ...(rowAt(b, s.row) ? { row: rowAt(b, s.row) } : {}), ...after(frameAt(b, s.after)) };
  if (s.edit == "delete_frame") return { frame: frameAt(b, s.frame) };
  if (s.edit == "add_row") return { ...after(rowAt(b, s.after)), ...size };
  return { row: rowAt(b, s.row) };
}

/** The model: the board after an edit, or null where the edit is refused. */
function step(b: Board, edit: string, i: Record<string, unknown>): Board | null {
  const rows = b.rows.map((r) => ({ id: r.id, frames: r.frames.map((f) => ({ ...f })) })),
    next = { rows, f: b.f, r: b.r },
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
    });
    return next;
  }
  if (edit == "set_frame") {
    const f = home(i.frame)?.frames.find((f) => f.id == i.frame);
    if (!f) return null;
    const s = sized(f.size);
    if (!s || (size == null && w == null && h == null)) return null;
    Object.assign(f, { size: s, w: s == "free" ? (w ?? f.w) : DIMS[s].w, h: h ?? (size != null && s != "free" ? DIMS[s].h : f.h) });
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
  rows.splice(at, 1);
  return next;
}
function added(b: Board, at: number, s: string): Board {
  const f = { id: `f${++b.f}`, size: s, w: s == "free" ? 800 : DIMS[s].w, h: s == "free" ? 600 : DIMS[s].h };
  b.rows.splice(at + 1, 0, { id: `r${++b.r}`, frames: [f] });
  return b;
}

const attrOf = (open: string, name: string) => new RegExp(`\\s${name}="([^"]*)"`).exec(open)?.[1] ?? "";
const kids = (el: M.ElementNode, tag: string, cls: string, src: string) =>
  el.children.filter(
    (c): c is M.ElementNode =>
      c.kind == "element" && c.tag == tag && ` ${attrOf(src.slice(c.from, c.openTo), "class")} `.includes(` ${cls} `)
  );
/** The page's board as its HTML has it, each frame with what is in it, every id of the page, and the board's data-last. */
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
      inner.set(id, src.slice(f.openTo, f.closeFrom).replace(/\s+/g, " "));
      return { id, size, w: size == "free" ? px("--w", 800) : DIMS[size].w, h: px("--h", size == "free" ? 600 : DIMS[size].h) };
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
  /** Ids that two elements have, ids given a second time, and frames whose name or mock an edit changed. */
  twice: string[];
  again: string[];
  touched: string[];
  /** The board's data-last where it is not the last numbers given. */
  last: string[];
  error: string | null;
}

defineOracle<History, History, { ok: true }>({
  id: "page.board",
  owns: ["templates/design-board/api.js"],
  law: {
    id: LAW,
    statement:
      "Any run of the Design Board's edits (add, resize, move and delete a frame; add and delete a row), with rows and frames that are there or not, leaves the rows and frames of a small model in their order and sizes, refuses what the model refuses, gives each id to one element and one time (data-last keeps the last numbers), and changes no name or mock of a frame that stays.",
    authority: "templates/design-board/api.js, templates/design-board/index.html",
  },
  arbitrary: Arbitrary.schema(HistorySchema),
  states: ["row-emptied", "id-not-given-again", "refused", "long-phone"],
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
          board: Board = { rows: read(src).rows, f: 6, r: 2 };
        const ever = new Set(read(src).ids);
        const seen: Seen = { boards: [], refusals: [], twice: [], again: [], touched: [], last: [], error: null };
        for (const s of h.steps) {
          const input = inputOf(board, s),
            answer = api.apply(src, s.edit, input),
            want = step(board, s.edit, input);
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
          const was = read(src),
            next = applyChanges(src, plan.changes),
            now = read(next);
          seen.boards.push({ real: now.rows, model: want.rows });
          seen.twice.push(...now.ids.filter((id, n) => now.ids.indexOf(id) != n));
          for (const id of now.ids) {
            if (!was.ids.includes(id) && ever.has(id)) seen.again.push(id);
            ever.add(id);
          }
          for (const [id, inner] of now.inner) if (was.inner.has(id) && was.inner.get(id) != inner) seen.touched.push(`${s.edit}: ${id}`);
          if (now.last != `f${want.f} r${want.r}`) seen.last.push(`${s.edit}: ${now.last}, not f${want.f} r${want.r}`);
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
      pass
    );
  },
});
