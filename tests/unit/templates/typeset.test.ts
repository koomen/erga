// The typeset page's logic that needs no page (templates/shared/typeset/, templates/shared/typst/engine.js): the
// source's blocks, typing in pairs, undo's steps, each block's part of the page, and where an edit goes. The page
// itself, with real keys and the engine: tests/e2e/templates/templates.e2e.ts.

import { afterEach, expect, jest, test } from "bun:test";
import { FIX } from "../../../shared/browser/alerts";

type Block = { from: number; to: number; item: number; one: boolean; rule: boolean };
type Handle = { text: string; replace(from: number, to: number, insert: string): void; subscribe(l: (t: string) => void): () => void };

// (The engine's script puts itself on the window as it loads.)
const g = globalThis as unknown as { window?: unknown; localStorage?: unknown; fetch: typeof fetch };
g.window ??= { dispatchEvent: () => true };
const win = g.window as { ergaEditor?: { file(path: string): Promise<Handle | null> }; ergaEngines?: unknown[] };
const { engine } = await import("../../../templates/shared/typst/engine.js" as string);
const text = await import("../../../templates/shared/typeset/text.js" as string);
const files = await import("../../../templates/shared/typeset/files.js" as string);
const { partsOf } = await import("../../../templates/shared/typeset/layout.js" as string);
const { openFile, fileAsked } = await import("../../../templates/shared/typeset/store.js" as string);
const { problemsFor, words } = await import("../../../templates/shared/typeset/problems.js" as string);
const { sightOf } = await import("../../../templates/shared/typeset/sight.js" as string);
const { pagesFor } = await import("../../../templates/shared/typeset/pages.js" as string);

const blocksOf = (src: string) => (engine.split(src) as Block[]).map((b) => src.slice(b.from, b.to));
/** A text after one replacement (a step of undo or redo): null with none. */
const put = (t: string, d: { from: number; to: number; insert: string } | null) => d && t.slice(0, d.from) + d.insert + t.slice(d.to);

test("the engine is a plug: it is in the window's list, with each part that the editor calls", () => {
  expect(win.ergaEngines).toContain(engine);
  expect(engine.files.test("main.typ")).toBe(true);
  for (const part of ["load", "split", "next", "typeset", "pages", "pdf", "colours", "title", "changed"])
    expect(typeof engine[part]).toBe("function");
});

test("a Typst file's blocks: a heading, a paragraph, an equation, each item of a list, and a call with all its lines", () => {
  const src = "= Title\nA paragraph\nof two lines.\n\n$ a^2 $\n\n- one\n- two\n\n#table(\n  columns: 2,\n\n  [a], [b],\n)\n";
  expect(blocksOf(src)).toEqual([
    "= Title",
    "A paragraph\nof two lines.",
    "$ a^2 $",
    "- one",
    "- two",
    "#table(\n  columns: 2,\n\n  [a], [b],\n)",
  ]);
  // A blank line in a raw block or an open equation ends no block. Lines that only set something are a block apart.
  expect(blocksOf("```py\na\n\nb\n```\n\n$ x\n\n+ y $\n")).toEqual(["```py\na\n\nb\n```", "$ x\n\n+ y $"]);
  const rules = engine.split("#set text(size: 12pt)\n#let a = 1\nText.\n") as Block[];
  expect(rules.map((b) => b.rule)).toEqual([true, false]);
});

test("Backspace joins two paragraphs of several lines, and leaves a call, an equation or raw text whole", () => {
  expect(engine.joins("A paragraph\nof two lines.", "The next one.")).toBe(true);
  expect(engine.joins("#table(\n  [a],\n)", "Text.")).toBe(false);
  expect(engine.joins("Text.", "$ a\n+ b $")).toBe(false);
  expect(engine.joins("```py\nx\n```", "Text.")).toBe(false);
});

test("a dropped file in the source: an image is a figure in a paragraph of its own, a .bib file the bibliography, beside the ones that are there", () => {
  const figure = engine.names("", 'images/my "chart".png');
  expect(figure).toEqual({
    kind: "figure",
    line: '#figure(image("images/my \\"chart\\".png"), caption: [])',
    caret: figure.line.length - 2,
  });
  expect(["a.JPG", "b.jpeg", "c.gif", "d.svg"].map((p) => engine.names("", p)?.kind)).toEqual(Array(4).fill("figure"));
  expect(["notes.txt", "a.heic", "paper.typ", "data.csv"].map((p) => engine.names("", p))).toEqual(Array(4).fill(null));
  // After a block, with a blank line on each side; at the text's end, with the file's last line end.
  const src = "= Title\n\nOne.\n\nTwo.\n";
  expect(files.withLine(src, 7, "#fig")).toEqual({ src: "= Title\n\n#fig\n\nOne.\n\nTwo.\n", from: 9 });
  expect(files.withLine(src, src.length, "#fig")).toEqual({ src: "= Title\n\nOne.\n\nTwo.\n\n#fig\n", from: 21 });
  expect(files.withLine("", 0, "#fig")).toEqual({ src: "#fig\n", from: 0 });
  expect(files.withLine("One. Two.", 4, "#fig").src).toBe("One.\n\n#fig\n\n Two.");
  // (What follows a heading on the next line is a paragraph after the new one.)
  expect(files.withLine("= T\nText.\n", 3, "#fig").src).toBe("= T\n\n#fig\n\nText.\n");
  // A file joins the paper's bibliography, whose other words stay; a third joins the two. Not one in a comment.
  const one = `${src}\n// #bibliography("old.bib")\n#bibliography("refs.bib", style: "ieee")\n`;
  const two = engine.names(one, "files/more.bib");
  expect(two.src).toBe(`${src}\n// #bibliography("old.bib")\n#bibliography(("refs.bib", "files/more.bib"), style: "ieee")\n`);
  expect(engine.names(two.src, "files/third.bib").src).toContain('#bibliography(("refs.bib", "files/more.bib", "files/third.bib"), style');
});

test("a file whose upload was cancelled leaves the source as it was put there: the figure's paragraph, the bibliography's line or the file's place in its list; not a line that someone changed", () => {
  const src = "= Title\n\nOne.\n\nTwo.\n";
  const figure = engine.names("", "images/a.png").line;
  for (const at of [0, 7, 13, src.length]) {
    const put = files.withLine(src, at, figure);
    const out = engine.unnames(put.src, "images/a.png");
    // (At the text's start the paper had no blank line to keep; anywhere else the source is as it was.)
    expect([at, out.src.trim(), out.from <= put.from, put.src.length - out.src.length]).toEqual([at, src.trim(), true, out.cut]);
  }
  expect(engine.unnames(files.withLine(src, 13, figure).src, "images/a.png").src).toBe(src);
  // A caption that was typed, or another file's figure: the line stays.
  expect(engine.unnames(src + '\n#figure(image("images/a.png"), caption: [Tides])\n', "images/a.png")).toBeNull();
  expect(engine.unnames(files.withLine(src, 13, figure).src, "images/b.png")).toBeNull();
  expect(engine.unnames(src, "notes.txt")).toBeNull();
  // The paper's only bibliography leaves whole; one that joined others leaves their list.
  expect(engine.unnames(`${src}\n#bibliography("files/refs.bib")\n`, "files/refs.bib").src).toBe(src);
  const one = `${src}\n#bibliography("refs.bib", style: "ieee")\n`;
  const two = engine.names(one, "files/more.bib").src;
  expect(engine.unnames(two, "files/more.bib")).toEqual({
    src: `${src}\n#bibliography(("refs.bib"), style: "ieee")\n`,
    from: two.indexOf(', "files/more'),
    cut: 18,
  });
  // (Also the first of the list, and one in its middle.)
  expect(engine.unnames(two, "refs.bib").src).toBe(`${src}\n#bibliography(("files/more.bib"), style: "ieee")\n`);
  const three = engine.names(two, "files/last.bib").src;
  expect(engine.unnames(three, "files/more.bib").src).toBe(engine.names(one, "files/last.bib").src);
  // A list of the person's own that ends with the file's name is not a bibliography's: it stays as it is.
  const own = `#let more = ("a.bib", "files/more.bib")\n${src}`;
  expect(engine.unnames(`${own}\n#bibliography("files/more.bib")\n`, "files/more.bib").src).toBe(own);
});

test("files dropped on the paper go into its source: each image after the one before, a .bib file into the bibliography, any other file nowhere; the engine has their bytes first", () => {
  const w = g.window as {
    innerHeight?: number;
    ergaDrop?: (ask: object) => { box: object; label: string; take(f: object, bytes: unknown): unknown } | null;
    addEventListener?: (type: string, f: (e: { detail: object }) => void) => void;
  };
  w.innerHeight = 800;
  let filesChanged!: (e: { detail: object }) => void;
  w.addEventListener = (_type, f) => (filesChanged = f);
  let src = '= Title\n\nOne.\n\nTwo.\n\n#bibliography("refs.bib")\n',
    sel = -1,
    on = true;
  const given: unknown[] = [],
    puts: string[] = [];
  const rect = { left: 10, top: 20, bottom: 60, width: 300, height: 40 };
  const blk = { dataset: { i: "1" }, closest: () => blk, getBoundingClientRect: () => rect };
  let under: typeof blk | null = blk;
  let pasted!: (e: { clipboardData: { files: object[]; types: string[] }; preventDefault(): void }) => void;
  const shadow = {
    host: { getBoundingClientRect: () => rect },
    elementFromPoint: () => under,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: (_type: string, f: typeof pasted) => (pasted = f),
  };
  const typst = { names: engine.names, unnames: engine.unnames, give: (path: string, bytes: unknown) => given.push([path, bytes]) };
  const paper = {
    shadow,
    path: "main.typ",
    on: () => on,
    engine: () => typst,
    src: () => src,
    sel: () => sel,
    blocks: () => engine.split(src),
    put: (s: string, at: number, typed: boolean) => ((src = s), puts.push(s.slice(at - 1, at + 1) + (typed === false ? "" : " typed"))),
  };
  // A paper in a folder of the document takes no file: Erga keeps a dropped file where Typst does not read.
  files.filesIn({ ...paper, path: "papers/main.typ" });
  expect(w.ergaDrop).toBeUndefined();
  files.filesIn(paper);
  const image = { kind: "image", type: "image/png" };
  const ask = (list: object[], final = true) => w.ergaDrop!({ x: 50, y: 30, files: list, final });
  // Not while nobody edits; before the drop, when only kinds are known, any file may have a place.
  on = false;
  expect(ask([image])).toBe(null);
  on = true;
  expect(ask([image], false)!.label).toBe("a figure after this block");
  expect(ask([{ kind: "file", type: "" }], false)!.label).toBe("the paper’s bibliography, if it is a .bib file");
  expect(ask([{ kind: "file", type: "text/plain", name: "notes.txt" }])).toBe(null);
  // Two images and a .bib file dropped on the first paragraph, with a text file among them.
  const place = ask([
    { ...image, name: "a.png" },
    { ...image, name: "b c.png" },
    { kind: "file", type: "", name: "more.bib" },
  ])!;
  expect(place.box).toEqual({ x: 10, y: 64, width: 300, height: 100 });
  expect(place.take({ src: "images/a.png", name: "a.png" }, "A")).toBeUndefined();
  expect(place.take({ src: "files/notes.txt", name: "notes.txt" }, "N")).toBe("a paper takes images (PNG, JPEG, GIF, SVG) and .bib files");
  expect(place.take({ src: "files/more.bib", name: "more.bib" }, "M")).toBeUndefined();
  expect(place.take({ src: "images/b%20c.png", name: "b c.png" }, "B")).toBeUndefined();
  expect(src).toBe(
    '= Title\n\nOne.\n\n#figure(image("images/a.png"), caption: [])\n\n#figure(image("images/b c.png"), caption: [])\n\nTwo.\n\n#bibliography(("refs.bib", "files/more.bib"))\n'
  );
  expect(given).toEqual([
    ["/images/a.png", "A"],
    ["/files/more.bib", "M"],
    ["/images/b c.png", "B"],
  ]);
  // The caret goes into each figure's caption, and after the bibliography's new file; each is a step of its own for
  // Undo, as no key is.
  expect(puts).toEqual(["[]", "))", "[]"]);
  // The first image's upload is cancelled: its figure leaves the source, and the caret, which was in "Two.", is
  // there still. Not while nobody edits; and a file that the paper does not name changes nothing.
  sel = src.indexOf("wo.");
  on = false;
  filesChanged({ detail: { paths: ["images/a.png"], cancelled: ["images/a.png"] } });
  on = true;
  filesChanged({ detail: { paths: ["images/zz.png"], cancelled: ["images/zz.png"] } });
  filesChanged({ detail: { paths: ["images/b c.png"] } });
  expect(puts.length).toBe(3);
  filesChanged({ detail: { paths: ["images/a.png"], cancelled: ["images/a.png"] } });
  expect(src).toBe(
    '= Title\n\nOne.\n\n#figure(image("images/b c.png"), caption: [])\n\nTwo.\n\n#bibliography(("refs.bib", "files/more.bib"))\n'
  );
  expect(puts.splice(3)).toEqual(["Tw"]);
  // A caret before the figure that leaves does not move.
  sel = src.indexOf("ne.");
  filesChanged({ detail: { paths: ["images/b c.png"], cancelled: ["images/b c.png"] } });
  expect([src.includes("b c.png"), puts.splice(3)]).toEqual([false, ["On"]]);
  // With no block under the pointer the caret's block is the place; with no caret, the paper's end. A paper with no
  // bibliography gets one as its last line, wherever the file was dropped.
  src = "= Title\n\nOne.\n";
  under = null;
  sel = 3;
  const second = ask([{ ...image, name: "c.png" }])!;
  expect(second.label).toBe("a figure after the caret’s block");
  second.take({ src: "images/c.png", name: "c.png" }, "C");
  second.take({ src: "files/refs.bib", name: "refs.bib" }, "R");
  expect(src).toBe('= Title\n\n#figure(image("images/c.png"), caption: [])\n\nOne.\n\n#bibliography("files/refs.bib")\n');
  sel = -1;
  const last = ask([{ ...image, name: "d.png" }])!;
  expect(last.label).toBe("a figure at the paper’s end");
  last.take({ src: "images/d.png", name: "d.png" }, "D");
  expect(src).toEndWith('#bibliography("files/refs.bib")\n\n#figure(image("images/d.png"), caption: [])\n');
  // A .bib file and an image dropped together on the bibliography's block: the figure is after the whole block.
  src = '= Title\n\n#bibliography("refs.bib")\n';
  under = blk;
  const both = ask([
    { kind: "file", type: "", name: "more.bib" },
    { ...image, name: "e.png" },
  ])!;
  both.take({ src: "files/more.bib", name: "more.bib" }, "M");
  both.take({ src: "images/e.png", name: "e.png" }, "E");
  expect(src).toBe('= Title\n\n#bibliography(("refs.bib", "files/more.bib"))\n\n#figure(image("images/e.png"), caption: [])\n');
  // A paste that has text beside its files (cells copied from a spreadsheet) is the text's: the paper takes no file.
  let kept = 0;
  pasted({ clipboardData: { files: [{}], types: ["Files", "text/plain"] }, preventDefault: () => kept++ });
  expect(kept).toBe(0);
});

type Problem = { bad: boolean; message: string; hint: string; file: string; line: number };
const problem = (line: number, message: string, bad = true, hint = "", file = "main.typ"): Problem => ({ bad, message, hint, file, line });

/** A paper's problems as the page keeps them, on a window that hears what the page says to Erga's viewer. */
function paperProblems(erga: boolean) {
  const w = win as Record<string, unknown>,
    top = globalThis as Record<string, unknown>;
  const state = {
    editing: true,
    shown: [] as Problem[],
    changed: 0,
    sent: [] as Record<string, any>[],
    to: new Set<string>(),
    act: (_: object, _from?: string) => {},
  };
  const before = {
    addEventListener: w.addEventListener,
    parent: top.parent,
    location: top.location,
    error: console.error,
    warn: console.warn,
  };
  w.addEventListener = (_: string, on: (e: object) => void) =>
    (state.act = (data, origin = "https://app.example") => on({ source: top.parent, origin, data }));
  w.ergaEditor = erga ? { file: async () => null } : undefined;
  w.__ergaReader = erga ? { config: { shell: "https://app.example" } } : undefined;
  top.parent = { postMessage: (m: Record<string, any>, to: string) => (state.to.add(to), state.sent.push(m)) };
  top.location = { pathname: "/t/x/paper/index.html" };
  const said: string[] = [];
  console.error = console.warn = (line: string) => void said.push(line);
  const problems = problemsFor({
    name: "main.typ",
    path: "paper/main.typ",
    dir: "paper/",
    url: new URL("https://pages.example/t/x/paper/main.typ"),
    editing: () => state.editing,
    show: (p: Problem) => state.shown.push(p),
    changed: () => state.changed++,
  });
  const undo = () => {
    Object.assign(w, { addEventListener: before.addEventListener, ergaEditor: undefined, __ergaReader: undefined });
    Object.assign(top, { parent: before.parent, location: before.location });
    Object.assign(console, { error: before.error, warn: before.warn });
  };
  return { problems, state, said, undo };
}

test("a problem in words, and when it shows: a new kind after a pause in the typing, and one that is gone at once", () => {
  expect(words(problem(3, "unknown variable: foo", true, "try `f o o`"), "main.typ")).toBe("Line 3: Unknown variable: foo. Try `f o o`.");
  expect(words(problem(1, "unknown font family: nope", false), "main.typ", false)).toBe("Warning: Unknown font family: nope.");
  expect(words(problem(2, "unclosed delimiter", true, "", "chapter.typ"), "main.typ")).toBe("chapter.typ, line 2: Unclosed delimiter.");
  jest.useFakeTimers();
  const { problems, state, said, undo } = paperProblems(false);
  try {
    const blocks = [
      { from: 0, to: 3 },
      { from: 5, to: 9 },
    ];
    const src = "= T\n\n#foo\n";
    const news = () => problems.say([], true)?.text ?? null;
    const foo = problem(3, "unknown variable: foo"),
      font = problem(1, "unknown font family: nope", false);
    // An error while someone types: nothing yet, then its block has it and the news says it, with what the page shows.
    problems.heard({ problems: [foo] }, null);
    expect([news(), problems.by(src, blocks).size, state.changed]).toEqual([null, 0, 0]);
    jest.advanceTimersByTime(520);
    expect(state.changed).toBe(1);
    expect(news()).toBe("Line 3: Unknown variable: foo. The page shows the last version that worked.");
    expect([...problems.by(src, blocks)]).toEqual([[1, [foo]]]);
    // The console has it one time, with its file's address and line.
    expect(said).toEqual(["https://pages.example/t/x/paper/main.typ:3: unknown variable: foo"]);
    // Another error takes its place at once (the block's message keeps its room); a warning with it waits.
    const bar = problem(3, "unknown variable: bar");
    problems.heard({ problems: [bar, font] }, null);
    expect(news()).toBe("Line 3: Unknown variable: bar. The page shows the last version that worked.");
    jest.advanceTimersByTime(520);
    expect(news()).toBe("Line 3: Unknown variable: bar. And 1 more. The page shows the last version that worked.");
    // The open block says its own: the news has the rest. With a picture, nothing is old. Gone is gone at once.
    problems.heard({ problems: [font], svg: "<svg/>" }, null);
    expect(news()).toBe("Line 1: Warning: Unknown font family: nope.");
    expect(problems.say([font], true)).toBeNull();
    problems.heard({ problems: [], svg: "<svg/>" }, null);
    expect(news()).toBeNull();
    // Someone who only reads hears of an error at once, and of no warning.
    state.editing = false;
    problems.heard({ problems: [foo, font] }, null);
    expect(problems.say([], false)).toEqual({ text: "Line 3: Unknown variable: foo.", bad: true, acts: [] });
    problems.heard({ problems: [font], svg: "<svg/>" }, null);
    expect(news()).toBeNull();
  } finally {
    undo();
    jest.useRealTimers();
  }
});

test("a paper with page rules of its own: what its PDF would say comes after the pause, and stays while the person types on", async () => {
  jest.useFakeTimers();
  const { problems, state, undo } = paperProblems(false);
  try {
    const size = problem(1, 'expected "a4"'),
      font = problem(2, "unknown font family: nope", false);
    let asked = 0;
    const check = async () => (asked++, [size, font]);
    problems.heard({ problems: [font], svg: "<svg/>" }, check);
    jest.advanceTimersByTime(520);
    expect(asked).toBe(1);
    await Promise.resolve();
    await Promise.resolve();
    jest.advanceTimersByTime(520);
    // (The warning that both say is there one time.)
    expect(problems.say([], true)?.text).toBe('Line 1: Expected "a4". And 1 more.');
    // The next key: the page's answer has not the PDF's problem, which stays until the PDF is asked again.
    problems.heard({ problems: [font], svg: "<svg/>" }, check);
    expect(problems.say([], true)?.text).toBe('Line 1: Expected "a4". And 1 more.');
    // A paper without such rules is not asked, and has none of them.
    problems.heard({ problems: [font], svg: "<svg/>" }, null);
    expect(problems.say([], true)?.text).toBe("Line 2: Warning: Unknown font family: nope.");
    jest.advanceTimersByTime(520);
    expect(asked).toBe(1);
    expect(state.changed).toBeGreaterThan(0);
    // Someone who only reads: the PDF is asked only for a paper with page rules of its own. And for nobody when the
    // source has no picture.
    state.editing = false;
    problems.heard({ problems: [], svg: "<svg/>" }, check);
    jest.advanceTimersByTime(520);
    expect(asked).toBe(1);
    problems.heard({ problems: [], svg: "<svg/>", paged: true }, check);
    jest.advanceTimersByTime(520);
    expect(asked).toBe(2);
    await Promise.resolve();
    await Promise.resolve();
    state.editing = true;
    problems.heard({ problems: [size], paged: true }, check);
    jest.advanceTimersByTime(520);
    expect(asked).toBe(2);
  } finally {
    undo();
    jest.useRealTimers();
  }
});

test("in Erga the errors are in Erga's card, each with its place, its hint and a request for the agent; the viewer hears each for the document", () => {
  jest.useFakeTimers();
  const { problems, state, undo } = paperProblems(true);
  try {
    const foo = problem(3, "unknown variable: foo", true, "try `f o o`"),
      font = problem(1, "unknown font family: nope", false),
      lost = problem(2, "file not found", true, "", "chapter.typ");
    const alerts = () => state.sent.splice(0).filter((m) => m.type == "erga-alert");
    // While the person is in the block that the error is in, that block says it: no card.
    problems.heard({ problems: [foo, font] }, null);
    jest.advanceTimersByTime(520);
    expect(problems.say([foo], true)?.text).toBe(
      "Line 1: Warning: Unknown font family: nope. The page shows the last version that worked."
    );
    expect(state.sent.filter((m) => m.type == "erga-alert")).toEqual([]);
    // The viewer heard the error for the document (the agent that saved the file reads it), and no warning.
    expect(state.sent.splice(0)).toEqual([
      {
        type: "erga-problem",
        problem: {
          kind: "source",
          message: "unknown variable: foo (hint: try `f o o`)",
          file: "https://pages.example/t/x/paper/main.typ",
          line: 3,
        },
        base: "/t/x/paper/",
      },
    ]);
    // Out of the block: the card has each problem, the last raised first (the card shows the newest first), and the news none.
    expect(problems.say([], true)).toBeNull();
    expect(alerts()).toEqual([
      {
        type: "erga-alert",
        op: "raise",
        alert: {
          key: "problem1",
          kind: "error",
          source: "editor",
          title: "Warning: unknown font family: nope",
          detail: "paper/main.typ, line 1.",
          actions: [{ id: "show", label: "Show" }],
          fix: "The engine reports a warning in this paper's source, paper/main.typ, line 1: unknown font family: nope. Fix it there.",
        },
      },
      {
        type: "erga-alert",
        op: "raise",
        alert: {
          key: "problem0",
          kind: "error",
          source: "editor",
          title: "Unknown variable: foo",
          detail: "paper/main.typ, line 3. Try `f o o`. The page shows the last version that worked.",
          actions: [{ id: "show", label: "Show" }],
          fix: "The engine reports an error in this paper's source, paper/main.typ, line 3: unknown variable: foo (hint: try `f o o`). Fix it there.",
        },
      },
    ]);
    // Nothing changed: nothing more is said. The card's Show goes to the problem's line, when Erga's viewer says it.
    expect(problems.say([], true)).toBeNull();
    expect(alerts()).toEqual([]);
    state.act({ type: "erga-alert-act", key: "problem0", action: "show" }, "https://other.example");
    expect(state.shown).toEqual([]);
    state.act({ type: "erga-alert-act", key: "problem0", action: "show" });
    expect(state.shown).toEqual([foo]);
    const told = () => alerts().map((m) => [m.op, m.key ?? m.alert.key, ...(m.alert ? [m.alert.detail, m.alert.actions] : [])]);
    // A change: an alert that is not as it was ends, and its problem is raised anew (the same one raised again would
    // count twice). A problem in another file has that file's place, and no Show.
    problems.heard({ problems: [lost] }, null);
    expect(problems.say([lost], true)).toBeNull();
    expect(told()).toEqual([
      ["end", "problem1"],
      ["end", "problem0"],
      ["raise", "problem2", "paper/chapter.typ, line 2. The page shows the last version that worked.", undefined],
    ]);
    // One more: the alert that stays as it is is not said again.
    problems.heard({ problems: [lost, foo] }, null);
    expect(problems.say([], true)).toBeNull();
    expect(told()).toEqual([["raise", "problem3", "paper/main.typ, line 3. Try `f o o`.", [{ id: "show", label: "Show" }]]]);
    // A phone's keys are up: the card goes, and the news says the problems.
    expect(problems.say([], true, true)?.text).toBe(
      "chapter.typ, line 2: File not found. And 1 more. The page shows the last version that worked."
    );
    expect(told()).toEqual([
      ["end", "problem2"],
      ["end", "problem3"],
    ]);
    expect(problems.say([], true)).toBeNull();
    expect(alerts().map((m) => [m.op, m.alert.key])).toEqual([
      ["raise", "problem5"],
      ["raise", "problem4"],
    ]);
    // The person closed the card: its errors raise none again, also when one of them is fixed; a new one does.
    state.act({ type: "erga-alert-act", key: "problem4", action: "dismiss" });
    state.act({ type: "erga-alert-act", key: "problem5", action: "dismiss" });
    expect(problems.say([], true)).toBeNull();
    problems.heard({ problems: [foo] }, null);
    expect(problems.say([], true)).toBeNull();
    expect(alerts()).toEqual([]);
    problems.heard({ problems: [foo, lost, problem(5, "unknown variable: bar")] }, null);
    problems.say([], true);
    expect(alerts().map((m) => m.op)).toEqual(["raise", "raise", "raise"]);
    // With the last error the card ends. A warning alone is the news's, after the pause.
    problems.heard({ problems: [font], svg: "<svg/>" }, null);
    expect(problems.say([], true)).toBeNull();
    expect(alerts().map((m) => m.op)).toEqual(["end", "end", "end"]);
    jest.advanceTimersByTime(520);
    expect(problems.say([], true)?.text).toBe("Line 1: Warning: Unknown font family: nope.");
    expect(alerts()).toEqual([]);
    // Out of the editor (the pencil is off) Erga's viewer takes no alert: the news says the error, and the viewer
    // still hears it for the document. Back in the editor, the card has it.
    state.editing = false;
    problems.heard({ problems: [lost] }, null);
    expect(problems.say([], true)?.text).toBe("chapter.typ, line 2: File not found. The page shows the last version that worked.");
    expect(state.sent.splice(0).map((m) => m.type)).toEqual(["erga-problem"]);
    state.editing = true;
    expect(problems.say([], true)).toBeNull();
    const back = alerts(),
      key = back[0].alert.key;
    expect(back.map((m) => m.op)).toEqual(["raise"]);
    // "Fix with agent": Erga's viewer took the alert off and asked the agent. While the source stays as it is, the
    // error is not said again (also when the window's width changes); when the source changes and the error is still
    // there, the card has it again.
    problems.heard({ problems: [lost] }, null, "= One");
    state.act({ type: "erga-alert-act", key, action: FIX });
    problems.heard({ problems: [lost] }, null, "= One");
    expect(problems.say([], true)).toBeNull();
    expect(alerts()).toEqual([]);
    problems.heard({ problems: [lost] }, null, "= Two");
    expect(problems.say([], true)).toBeNull();
    expect(alerts().map((m) => [m.op, m.alert.key])).toEqual([["raise", key]]);
    // (It is on the card as any other from then: the next change of the source says nothing of it. So is one that
    // came back by the pencil, off and on, before the source changed.)
    problems.heard({ problems: [lost] }, null, "= Three");
    expect(problems.say([], true)).toBeNull();
    expect(alerts()).toEqual([]);
    state.act({ type: "erga-alert-act", key, action: FIX });
    state.editing = false;
    problems.say([], true);
    state.editing = true;
    problems.say([], true);
    problems.heard({ problems: [lost] }, null, "= Four");
    expect(problems.say([], true)).toBeNull();
    expect(alerts().map((m) => [m.op, m.alert.key])).toEqual([["raise", key]]);
    // (Each word to Erga's viewer went to its origin alone.)
    expect([...state.to]).toEqual(["https://app.example"]);
  } finally {
    undo();
    jest.useRealTimers();
  }
});

test("Enter at the end of a list's item starts the next one, and ends the list at an item with no text", () => {
  expect(engine.next("- one")).toEqual({ insert: "\n- " });
  expect(engine.next("3. three")).toEqual({ insert: "\n+ " });
  expect(engine.next("- ")).toEqual({ leave: true });
  expect(engine.next("Text.")).toEqual({ insert: "\n\n" });
});

test("the paper's title is its document's title, or its first heading without its marks", () => {
  expect(engine.title('#set document(title: "A study")\n= Other\n')).toBe("A study");
  expect(engine.title("Text.\n= The *bold* claim <sec>\n")).toBe("The bold claim");
  expect(engine.title("Text only.\n")).toBe("");
});

test("typing: a bracket, a quote or a dollar sign comes with its other half; the caret goes over a half that is there", () => {
  const pairs = { ...text.PAIRS, ...engine.pairs };
  expect(text.typeChar("ab", 2, "(", pairs)).toEqual({ src: "ab()", sel: 3 });
  expect(text.typeChar("ab()", 3, ")", pairs)).toEqual({ src: "ab()", sel: 4 });
  expect(text.typeChar("", 0, "$", pairs)).toEqual({ src: "$$", sel: 1 });
  expect(text.typeChar("of", 2, "$", pairs)).toEqual({ src: "of$$", sel: 3 });
  // An apostrophe in a word, and a bracket before a word, stay alone.
  expect(text.typeChar("don", 3, '"', pairs)).toEqual({ src: 'don"', sel: 4 });
  expect(text.typeChar("word", 0, "[", pairs)).toEqual({ src: "[word", sel: 1 });
  expect(text.inEmptyPair("a()", 2, pairs)).toBe(true);
});

test("Tab moves the selection's lines in and out by two spaces", () => {
  expect(text.indent("a\nb", 0, 3, false)).toEqual({ src: "  a\n  b", from: 2, to: 7 });
  expect(text.indent("  a\n b", 2, 6, true)).toEqual({ src: "a\nb", from: 0, to: 3 });
  expect(text.indent("ab", 1, 1, false)).toEqual({ src: "a  b", from: 3, to: 3 });
});

test("⌘B and ⌘I: the selection goes between two marks, and comes out of the two that are around it", () => {
  expect(text.wrap("a word", 2, 6, "*")).toEqual({ src: "a *word*", from: 3, to: 7 });
  expect(text.wrap("a *word*", 3, 7, "*")).toEqual({ src: "a word", from: 2, to: 6 });
  expect(text.wrap("a *word*", 2, 8, "*")).toEqual({ src: "a word", from: 2, to: 6 });
  expect(text.wrap("ab", 1, 1, "_")).toEqual({ src: "a__b", from: 2, to: 2 });
  // Typst has no marks in math and in raw text, where a star and an underscore are something else.
  expect(engine.marks("a $x$ b", 6)).toEqual({ b: "*", i: "_" });
  expect(engine.marks("a $x$ b", 3)).toBeNull();
  expect(engine.marks("a `$` b $x", 9)).toBeNull();
  expect(engine.marks("a `x", 3)).toBeNull();
});

test("undo: keys that follow each other are one step; a pause, another place or a change that is no key starts a new one", () => {
  const h = text.versions();
  h.push("", "a", 1, true, 1000);
  h.push("a", "ab", 2, true, 1200);
  h.push("ab", "abc", 3, true, 1300);
  h.push("abc", "abc\n\n", 5, false, 1400);
  h.push("abc\n\n", "abc\n\nd", 6, true, 3000);
  expect(put("abc\n\nd", h.undo())).toBe("abc\n\n");
  expect(put("abc\n\n", h.undo())).toBe("abc");
  expect(put("abc", h.undo())).toBe("");
  expect(h.undo()).toBeNull();
  expect(put("", h.redo())).toBe("abc");
});

test("a step is the person's own characters: a word typed before another person's like word is undone after theirs is gone", () => {
  // B has "X AAA" with the caret before A's word, and types " BBB" there: the step is " BBB" at 1, not "BBB " at 2.
  const h = text.versions();
  let t = "X AAA";
  [..." BBB"].forEach((ch, i) => {
    const now = t.slice(0, 1 + i) + ch + t.slice(1 + i);
    h.push(t, now, 2 + i, true, 1000 + i * 40);
    t = now;
  });
  // A takes its own word back, right after B's: B's step is still B's.
  h.remote({ from: 5, to: 9, insert: "" });
  expect(put("X BBB", h.undo())).toBe("X");
});

test("undo takes only the person's own text: another person's change moves the steps after it, and ends the steps that it touches", () => {
  const h = text.versions();
  h.push("one two", "one two three", 13, false, 1000);
  h.push("one two three", "one two three four", 18, false, 3000);
  // An agent writes at the start: the person's two steps are after it, and still theirs.
  h.remote({ from: 0, to: 0, insert: "zero " });
  expect(put("zero one two three four", h.undo())).toBe("zero one two three");
  expect(put("zero one two three", h.redo())).toBe("zero one two three four");
  // It changes the text of the older step: that step ends, and the newer one stays.
  h.remote({ from: 13, to: 18, insert: "3" });
  expect(put("zero one two 3 four", h.undo())).toBe("zero one two 3");
  expect(h.undo()).toBeNull();
  // A step that undo took, and a change before it by someone else: redo puts the text at its new place.
  expect(put("zero one two 3", h.redo())).toBe("zero one two 3 four");
  h.undo();
  h.remote({ from: 0, to: 5, insert: "" });
  expect(put("one two 3", h.redo())).toBe("one two 3 four");
});

test("the one replacement between two texts", () => {
  expect(text.diff("abcd", "abXd")).toEqual({ from: 2, to: 3, insert: "X" });
  expect(text.diff("aa", "aaa")).toEqual({ from: 2, to: 2, insert: "a" });
  expect(text.diff("same", "same")).toEqual({ from: 4, to: 4, insert: "" });
  // With the caret's place after the change, the change ends at the caret: a space typed before a space is that one.
  expect(text.diff("x y", "x  y", 2)).toEqual({ from: 1, to: 1, insert: " " });
  expect(text.diff("x y", "x  y")).toEqual({ from: 2, to: 2, insert: " " });
  expect(text.diff("aab", "ab", 1)).toEqual({ from: 1, to: 2, insert: "" });
  expect(text.diff("x y", "x() y", 2)).toEqual({ from: 1, to: 1, insert: "()" });
});

test("Source's painted text has a mark with its number at each line's start", () => {
  expect(text.numbered("a\n<span>b\n</span>")).toBe(
    '<i class="n" data-n="1"></i>a\n<i class="n" data-n="2"></i><span>b\n<i class="n" data-n="3"></i></span>'
  );
});

test("in raw text a dollar sign is only itself", () => {
  expect(engine.literal("a `code", 7)).toBe(true);
  expect(engine.literal("a `code` b", 10)).toBe(false);
  expect(engine.literal("```py\nx = ", 10)).toBe(true);
  expect(engine.literal("```py\nx\n``` after", 15)).toBe(false);
  expect(engine.literal("an empty `` raw", 15)).toBe(false);
});

test("while the source is ahead of the page, the blocks around the change keep their parts and the changed one has the rest", () => {
  const layout = { cuts: [0, 10, 30, 60], texts: ["= T", "old", "end"], src: "= T\n\nold\n\nend" };
  expect(partsOf(layout, ["= T", "old", "end"], layout.src)).toEqual([
    [0, 10],
    [10, 30],
    [30, 60],
  ]);
  expect(partsOf(layout, ["= T", "new", "end"], "= T\n\nnew\n\nend")).toEqual([
    [0, 10],
    [10, 30],
    [30, 60],
  ]);
  // (A new block after the changed one has no part yet.)
  expect(partsOf(layout, ["= T", "new", "more", "end"], "x")).toEqual([
    [0, 10],
    [10, 30],
    [30, 30],
    [30, 60],
  ]);
  expect(partsOf(null, ["a"], "a")).toEqual([[0, 0]]);
});

// ---- where an edit goes (store.js)

const realFetch = g.fetch;
afterEach(() => {
  g.fetch = realFetch;
  delete g.localStorage;
  delete win.ergaEditor;
});

/** A server that gives one file, and a browser's storage. */
function plainServer(file: { text: string }) {
  const kept = new Map<string, string>();
  g.fetch = (async () => new Response(file.text)) as unknown as typeof fetch;
  g.localStorage = {
    getItem: (k: string) => kept.get(k) ?? null,
    setItem: (k: string, v: string) => void kept.set(k, v),
    removeItem: (k: string) => void kept.delete(k),
  };
  return kept;
}

test("on a plain server an edit stays in the browser, over the file, until the file itself changes or the person discards it", async () => {
  const file = { text: "= A\r\n" };
  const kept = plainServer(file);
  // (Erga's address of a file starts with a pass that changes: the key is the path after it.)
  const url = new URL("https://pages.example.com/t/pass1/main.typ");
  let store = await openFile(url, "main.typ", () => {});
  expect([store.text, store.home, store.changed()]).toEqual(["= A\n", "browser", false]);
  store.write("= AB\n", { from: 3, to: 3, insert: "B" });
  expect([store.changed(), store.kept()]).toEqual([true, true]);
  expect(JSON.parse(kept.get("erga-typeset:/main.typ")!)).toEqual({ base: "= A\n", text: "= AB\n" });
  store = await openFile(new URL("https://pages.example.com/t/pass2/main.typ"), "main.typ", () => {});
  expect(store.text).toBe("= AB\n");
  expect(store.discard()).toBe("= A\n");
  expect(kept.size).toBe(0);
  // The file changed on its server: the file shows, and the edits of the older version wait for the person.
  store.write("= AB\n", { from: 3, to: 3, insert: "B" });
  file.text = "= Z\n";
  store = await openFile(url, "main.typ", () => {});
  expect([store.text, store.changed(), store.older()]).toEqual(["= Z\n", false, "= AB\n"]);
  // (A new edit, and a new load, do not drop them.)
  store.write("= Z!\n", { from: 3, to: 3, insert: "!" });
  store = await openFile(url, "main.typ", () => {});
  expect([store.text, store.older()]).toEqual(["= Z!\n", "= AB\n"]);
  expect(store.forget()).toBe("= AB\n");
  expect(store.discard()).toBe("= Z\n");
  expect([store.older(), kept.size]).toEqual([null, 0]);
});

test("in Erga's editor an edit is one replacement in the file's live copy, and another person's change is heard", async () => {
  const kept = plainServer({ text: "= A\n" });
  let live = "= A\r\nText\r\n";
  let listener: ((t: string) => void) | null = null;
  const edits: [number, number, string][] = [];
  const handle: Handle = {
    get text() {
      return live;
    },
    replace(from, to, insert) {
      edits.push([from, to, insert]);
      live = live.slice(0, from) + insert + live.slice(to);
    },
    subscribe(l) {
      listener = l;
      return () => (listener = null);
    },
  };
  const heard: string[] = [];
  const store = await openFile(new URL("https://pages.example.com/main.typ"), "main.typ", (t: string) => heard.push(t));
  store.write("= AB\n", { from: 3, to: 3, insert: "B" });
  // The editor comes on the page: the live copy is the file (its line ends become Unix ones), and the browser's edits go.
  win.ergaEditor = { file: async (path) => (path == "main.typ" ? handle : null) };
  expect(await store.editor()).toBe("= A\nText\n");
  expect([store.home, store.changed(), kept.size, live]).toEqual(["erga", false, 0, "= A\nText\n"]);
  edits.length = 0;
  store.write("= A!\nText\n", { from: 3, to: 3, insert: "!" });
  expect(edits).toEqual([[3, 3, "!"]]);
  expect(kept.size).toBe(0);
  live = "= A!\nText by an agent\n";
  listener!(live);
  expect([heard, store.text]).toEqual([[live], live]);
  // The editor leaves: the page reads again, with the text as it is.
  delete win.ergaEditor;
  expect(await store.editor()).toBe(live);
  expect([store.home, store.changed(), listener]).toEqual(["browser", false, null]);
});

test("the room over Erga's card of problems is what Erga's viewer says, as the card changes and with the editor's mode: no other window's word", () => {
  const w = win as Record<string, unknown>,
    top = globalThis as Record<string, unknown>;
  const before = { addEventListener: w.addEventListener, parent: top.parent };
  let hear = (_: object) => {};
  w.addEventListener = (_: string, on: (e: object) => void) => (hear = on);
  w.__ergaReader = { config: { shell: "https://app.example" } };
  top.parent = {};
  try {
    const set: Record<string, string> = {};
    let changed = 0;
    sightOf(
      { style: { setProperty: (k: string, v: string) => (set[k] = v) } },
      null,
      () => false,
      () => changed++
    );
    const say = (data: object, origin = "https://app.example", source = top.parent) => (
      hear({ source, origin, data }), [set["--notes"], changed]
    );
    // (The card is 12 px over what Erga says it takes; then 8 px of air.)
    expect(say({ type: "erga-notes", notes: 120 })).toEqual(["140px", 1]);
    expect(say({ type: "erga-notes", notes: 300 }, "https://other.example")).toEqual(["140px", 1]);
    expect(say({ type: "erga-notes", notes: 300 }, "https://app.example", {})).toEqual(["140px", 1]);
    expect(say({ type: "erga-mode", mode: "edit" })).toEqual(["140px", 1]);
    expect(say({ type: "erga-mode", mode: "edit", notes: 0 })).toEqual(["0px", 2]);
  } finally {
    Object.assign(w, { addEventListener: before.addEventListener, __ergaReader: undefined });
    top.parent = before.parent;
  }
});

test("the pages' answer writes the bar's count only when it changes: the same count again is no new node", async () => {
  let writes = 0,
    text = "";
  const count = {
    get textContent() {
      return text;
    },
    set textContent(t: string) {
      writes++;
      text = t;
    },
  };
  const sheet = () => ({ className: "", style: {}, setAttribute() {} });
  const kids: { className?: string }[] = [];
  const el = {
    appendChild: <K extends { className?: string }>(k: K) => (kids.push(k), k),
    querySelectorAll: () => kids.filter((k) => k.className == "sheet"),
    addEventListener() {},
  };
  const dom = globalThis as unknown as { document?: unknown; IntersectionObserver?: unknown };
  dom.document = { createElementNS: () => ({ setAttribute() {} }), createElement: sheet };
  dom.IntersectionObserver = class {
    observe() {}
    unobserve() {}
  };
  try {
    const engine = () => ({ pages: async () => ({ sheets: [[595, 842]], problems: [] }) });
    const pages = pagesFor({ el, beside: {}, count, engine, whole: () => false, glide() {} });
    pages.words(19);
    await pages.proof("= One");
    expect([text, writes]).toEqual(["1 page · 19 words", 2]);
    // The source changed and its pages and words did not: nothing is written.
    pages.words(19);
    await pages.proof("= Two");
    expect(writes).toBe(2);
    pages.words(20);
    expect([text, writes]).toEqual(["1 page · 20 words", 3]);
  } finally {
    delete dom.document;
    delete dom.IntersectionObserver;
  }
});

test("the file that the address asks for in the editor is inside the paper's folder, with an ending that the engine takes", () => {
  const folder = new URL("https://docs.example.com/d/abc/paper/"),
    at = (name: string, ends = [".typ"]) => fileAsked(folder, name, ends)?.href ?? null;
  expect([at("ch.typ"), at("parts/One two.TYP"), at("a%20b.typ")]).toEqual([
    `${folder}ch.typ`,
    `${folder}parts/One%20two.TYP`,
    `${folder}a%2520b.typ`,
  ]);
  expect([
    at("../other/ch.typ"),
    at("/ch.typ"),
    at("//evil.example/ch.typ"),
    at("parts/../../ch.typ"),
    at("refs.bib"),
    at("ch.typ", []),
    fileAsked(folder, "ch.typ"),
    at("", [""]),
  ]).toEqual(Array(8).fill(null));
  // (Another server's address is a name like any other: a file inside the folder.)
  expect(at("https://evil.example/ch.typ")).toBe(`${folder}https%3A//evil.example/ch.typ`);
});

test("a click on a typeset word lands on that word in its block's source: the second of its like is the second there", () => {
  const src = "Take *the* cat to the vet's house.",
    seen = "Take the cat\nto the vet’s house.";
  expect(text.wordAt(seen, 5, src)).toBe(6);
  expect(text.wordAt(seen, 17, src)).toBe(src.lastIndexOf("the") + 1);
  // (After a word's last letter: its end. On a mark between words, and on a word that the source has not: nowhere.)
  expect(text.wordAt(seen, 12, src)).toBe(src.indexOf("cat") + 3);
  expect(text.wordAt("a, b", 2, "a, b")).toBe(-1);
  expect(text.wordAt("1 Method", 0, "= Method")).toBe(-1);
  // (A function's name is not one of the page's words.)
  expect(text.wordAt("Use emph here.", 5, "Use #emph[emph] here.")).toBe(11);
});

test("the address keeps the paper's mode while a chapter is in the editor: back at the paper, it is as it was", () => {
  const paper = ["line", "source", "side", "pages"],
    chapter = paper.slice(1);
  // The paper: its first mode has no word, another has its own.
  expect([text.modeWord("side", paper, "line", "line", true), text.modeWord(null, paper, "line", "side", true)]).toEqual([null, "side"]);
  // A chapter opens side by side: the paper's word stays, "side" or none (line by line), when the pencil comes late.
  // (Was a flaky failure of the journey, 'expected "main.typ|line|…" to be "main.typ|side|…"': the word went.)
  expect([text.modeWord("side", chapter, "side", "side", false), text.modeWord(null, chapter, "side", "side", false)]).toEqual([
    "side",
    null,
  ]);
  // Someone's own choice in the chapter is the word, also back at the chapter's first mode.
  expect([text.modeWord(null, chapter, "side", "source", false), text.modeWord("source", chapter, "side", "side", false)]).toEqual([
    "source",
    "side",
  ]);
});

test("side by side, the other pane follows the block at the top of the scrolled one, as far through", async () => {
  const { follow } = await import("../../../templates/shared/typeset/follow.js" as string);
  // A third of the block is past in the one: a third of it is past in the other, whatever their heights.
  expect(follow({ top: -20, height: 60 }, { top: 50, height: 300 })).toBe(150);
  expect(follow({ top: -20, height: 60 }, { top: -400, height: 300 })).toBe(-300);
  // A block that starts 10 px under the top starts 10 px under it in the other.
  expect(follow({ top: 10, height: 60 }, { top: 50, height: 300 })).toBe(40);
});

test("a reference's name as it is typed, and what the list shows for it: the names that start so first", async () => {
  const { matches } = await import("../../../templates/shared/typeset/complete.js" as string);
  expect(engine.ref("See @smi", 8)).toEqual({ from: 5, word: "smi" });
  expect(engine.ref("See @", 5)).toEqual({ from: 5, word: "" });
  // (A mail address, an escaped sign and raw text are no reference.)
  expect([engine.ref("me@example.com", 14), engine.ref("\\@smi", 5), engine.ref("`@smi", 5)]).toEqual([null, null, null]);
  const names = ["plot", "smith2024", "blacksmith", "Smythe", "smi"];
  expect(matches(names, "smi")).toEqual(["smith2024", "blacksmith"]);
  expect(matches(names, "s")).toEqual(["smith2024", "Smythe", "smi", "blacksmith"]);
  expect(matches([..."abcdefgh"], "")).toHaveLength(6);
  expect(matches(names, "zz")).toEqual([]);
});

test("the browser checks the spelling of a block that is words alone: not with code, math, raw text, a name or a comment in it", () => {
  for (const words of ["= A title", "Two *bold* and _slanted_ words.", "- an item: with 3 marks (and more)!"])
    expect(engine.prose(words)).toBe(true);
  for (const more of ["#set page()", "Now $x^2$", "a `raw` word", "see @fig", "= Method <m>", "a // note", "a /* note */", "a \\$ sign"])
    expect(engine.prose(more)).toBe(false);
});
