// The typeset page's logic that needs no page (templates/shared/typeset/, templates/shared/typst/engine.js): the
// source's blocks, typing in pairs, undo's steps, each block's part of the page, and where an edit goes. The page
// itself, with real keys and the engine: tests/e2e/templates/templates.e2e.ts.

import { afterEach, expect, test } from "bun:test";

type Block = { from: number; to: number; item: number; one: boolean; rule: boolean };
type Handle = { text: string; replace(from: number, to: number, insert: string): void; subscribe(l: (t: string) => void): () => void };

// (The engine's script puts itself on the window as it loads.)
const g = globalThis as unknown as { window?: unknown; localStorage?: unknown; fetch: typeof fetch };
g.window ??= { dispatchEvent: () => true };
const win = g.window as { ergaEditor?: { file(path: string): Promise<Handle | null> }; ergaEngines?: unknown[] };
const { engine } = await import("../../../templates/shared/typst/engine.js" as string);
// (The worker's own script takes `window` for the bundled typst.js: the test keeps its own.)
const own = g.window;
const worker = await import("../../../templates/shared/typst/worker.js" as string);
g.window = own;
const text = await import("../../../templates/shared/typeset/text.js" as string);
const { partsOf } = await import("../../../templates/shared/typeset/layout.js" as string);
const { openFile } = await import("../../../templates/shared/typeset/store.js" as string);

const blocksOf = (src: string) => (engine.split(src) as Block[]).map((b) => src.slice(b.from, b.to));
/** A text after one replacement (a step of undo or redo): null with none. */
const put = (t: string, d: { from: number; to: number; insert: string } | null) => d && t.slice(0, d.from) + d.insert + t.slice(d.to);

test("the engine is a plug: it is in the window's list, with each part that the editor calls", () => {
  expect(win.ergaEngines).toContain(engine);
  expect(engine.files.test("main.typ")).toBe(true);
  for (const part of ["load", "split", "next", "typeset", "pdf", "colours", "title", "changed"])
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

test("the screen takes off a paper's page rules as Typst reads them: prose, a string and a comment that only look like one stay", () => {
  // Typst's own reading of a source, as the engine says it (the journey has the engine itself): each part of the
  // text with its kind, by the kind's first letter (D: a number, N: a name).
  const KINDS: Record<string, string> = {
    K: "keyword",
    F: "function",
    P: "punctuation",
    T: "text",
    N: "pol",
    S: "string",
    C: "comment",
    O: "operator",
    D: "number",
  };
  const read = (...parts: string[]) => {
    let at = 0;
    return { src: parts.map((p) => p.slice(1)).join(""), tokens: parts.map((p) => [at, (at += p.length - 1), KINDS[p[0]], 0]) };
  };
  const args = `paper: "a4", // margin: 1in )\n  margin: (x: 1in), header: [Hi (x)]`;
  const rule = ["K#", "Kset", "T ", "Fpage", "P(", "Npaper", "P:", "T ", 'S"a4"', "P,", "T ", "C// margin: 1in )", "T\n  "];
  const margin = ["Nmargin", "P:", "T ", "P(", "Nx", "P:", "T ", "D1in", "P)", "P,", "T "];
  const header = ["Nheader", "P:", "T ", "P[", "THi", "T ", "T(x)", "P]", "P)", "T\n"];
  const string = ["K#", "Klet", "T ", "Ntip", "T ", "O=", "T ", 'S"Use #set page(paper: 1)."', "T\n"];
  const other = ["K#", "Kset", "T ", "Ftext", "P(", "Nsize", "P:", "T ", "D9pt", "P)", "T\n"];
  const { src, tokens } = read(...rule, ...margin, ...header, ...string, ...other);
  expect(src.startsWith(`#set page(${args})\n#let tip`)).toBe(true);
  // The rule is empty, with each line where it was; nothing else changed.
  expect(worker.withoutPageRules(src, tokens)).toBe(src.replace(args, args.replace(/[^\n]/g, " ")));
  // A rule that the file has not closed yet stays as it is: Typst says what is wrong with it.
  const open = read(...rule);
  expect(worker.withoutPageRules(open.src, open.tokens)).toBe(open.src);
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
