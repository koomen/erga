// The Typst engine's worker, where it needs no engine (templates/shared/typst/worker.js): what it does to a source
// before Typst has it, and what it makes of Typst's answers. The engine itself, on a page: tests/e2e/templates/.

import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

// (The worker's own script takes `window` for the bundled typst.js: the test keeps its own.)
const g = globalThis as unknown as { window?: unknown };
const own = g.window;
const worker = await import("../../../templates/shared/typst/worker.js" as string);
g.window = own;

// Typst's own reading of a source, as the engine says it (the journey has the engine itself): each part of the text
// with its kind, by the kind's first letter (D: a number, N: a name).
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

test("the screen takes off a paper's page rules as Typst reads them: prose, a string and a comment that only look like one stay", () => {
  const args = `paper: "a4", // margin: 1in )\n  margin: (x: 1in), header: [Hi (x)]`;
  const rule = ["K#", "Kset", "T ", "Fpage", "P(", "Npaper", "P:", "T ", 'S"a4"', "P,", "T ", "C// margin: 1in )", "T\n  "];
  const margin = ["Nmargin", "P:", "T ", "P(", "Nx", "P:", "T ", "D1in", "P)", "P,", "T "];
  const header = ["Nheader", "P:", "T ", "P[", "THi", "T ", "T(x)", "P]", "P)", "T\n"];
  const string = ["K#", "Klet", "T ", "Ntip", "T ", "O=", "T ", 'S"Use #set page(paper: 1)."', "T\n"];
  const other = ["K#", "Kset", "T ", "Ftext", "P(", "Nsize", "P:", "T ", "D9pt", "P)", "T\n"];
  const { src, tokens } = read(...rule, ...margin, ...header, ...string, ...other);
  expect(src.startsWith(`#set page(${args})\n#let tip`)).toBe(true);
  // The rule is empty, with each line where it was; nothing else changed.
  const blank = (t: string) => t.replace(/[^\n]/g, " ");
  expect(worker.withoutPageRules(src, tokens)).toEqual({ src: src.replace(args, blank(args)), filled: false });
  // A rule that the file has not closed yet stays as it is: Typst says what is wrong with it.
  const open = read(...rule);
  expect(worker.withoutPageRules(open.src, open.tokens).src).toBe(open.src);
  // The paper's own fill stays, where it was: the screen shows it too. A rule that takes the fill off has none.
  const fill = ["Nfill", "P:", "T ", "Frgb", "P(", 'S"#102030"', "P,", "T ", "D50%", "P)"];
  const dark = read(
    "K#",
    "Kset",
    "T ",
    "Fpage",
    "P(",
    "Nflipped",
    "P:",
    "T ",
    "Ntrue",
    "P,",
    "T ",
    ...fill,
    "P,",
    "T\n  ",
    "Nmargin",
    "P:",
    "T ",
    "D1cm",
    "P)"
  );
  expect(worker.withoutPageRules(dark.src, dark.tokens)).toEqual({
    src: `#set page(${blank("flipped: true, ")}fill: rgb("#102030", 50%)${blank(",\n  margin: 1cm")})`,
    filled: true,
  });
  const none = read("K#", "Kset", "T ", "Fpage", "P(", "Nfill", "P:", "T ", "Nnone", "P)");
  expect(worker.withoutPageRules(none.src, none.tokens)).toEqual({ src: "#set page(          )", filled: false });
});

test("the paper's words are its prose as Typst reads it: no code, math, raw text or comment", () => {
  const src = "= A *bold* head\nDon't count 1,240 marks // not these\n$ sum $\n```py\ncode words\n```\n東京 end.";
  const at = (text: string) => [src.indexOf(text), src.indexOf(text) + text.length];
  const tokens = [
    [...at("= A *bold* head"), "heading", 0],
    [...at("A"), "text", 0],
    [...at("bold"), "text", 1],
    [...at("head"), "text", 0],
    [...at("Don't count 1,240 marks"), "text", 0],
    [...at("// not these"), "comment", 0],
    // (Math: text with the mark of it.)
    [...at("sum"), "text", 4],
    [...at("```py\ncode words\n```"), "raw", 0],
    [...at("code words"), "text", 0],
    [...at("東京"), "text", 0],
    [...at("end."), "text", 0],
  ];
  // A, bold, head; Don't, count, 1,240, marks; two characters of Japanese; end.
  expect(worker.wordsIn(src, tokens)).toBe(10);
});

test("the folder keeps a file under the path that Typst asks for, and asks for it at its address", () => {
  // A name's characters are its own: no address's. From a chapter's folder, and from the paper's.
  expect(worker.pathOf("my fig.jpg")).toBe("/my fig.jpg");
  expect(worker.pathOf("50%20#1.png")).toBe("/50%20#1.png");
  expect(worker.pathOf("../images/./a.png", "/chapters/")).toBe("/images/a.png");
  expect(worker.pathOf("/refs.bib", "/chapters/")).toBe("/refs.bib");
  expect(worker.pathOf("fig.png", "/chapters/")).toBe("/chapters/fig.png");
  expect(worker.addressOf("/my figs/50%#1?.png", "http://x/d/doc/").href).toBe("http://x/d/doc/my%20figs/50%25%231%3F.png");
});

test("a picture whose file is not in the folder has a stand-in, in the same place; one that is there, a name in prose and a computed name stay", () => {
  const { src, tokens } = read(
    ...["K#", "Ffigure", "P(", "Fimage", "P(", 'S"gone.png"', "P,", "T ", "Nwidth", "P:", "T ", "D50%", "P)", "P)", "T\n"],
    ...["K#", "Fimage", "P(", "T ", 'S"here.png"', "P)", "T\n"],
    ...["TAn image", "T(", 'T"gone.png"', "T) in prose.\n"],
    ...["K#", "Fimage", "P(", "Ndir", "T ", "O+", "T ", 'S"gone.png"', "P)", "T\n"],
    ...["K#", "Fimage", "P(", 'S"my fig.jpg"', "P)"]
  );
  const out = worker.withoutMissing(src, tokens, (path: string) => path == "/gone.png" || path == "/my fig.jpg");
  expect(out.src).toBe(src.replace('image("gone.png", width', 'ergai("gone.png", width').replace('image("my fig', 'ergai("my fig'));
  expect(out.missing).toEqual([
    { path: "/gone.png", at: src.indexOf('"gone.png"') },
    { path: "/my fig.jpg", at: src.indexOf('"my fig.jpg"') },
  ]);
});

const FROM_FOLDER = (what: string) =>
  `put ${what} in the paper's folder and name each file (TTF, OTF) in main.typ, in a comment: // "fonts/Name-Regular.ttf"`;

test("text that no typeface has is a warning with its first line: prose and raw text, each character one time; no code, comment, space or joiner", () => {
  const at = (src: string, part: string, kind: string, from = 0) => [
    src.indexOf(part, from),
    src.indexOf(part, from) + part.length,
    kind,
    0,
  ];
  const src = '// 한국어\n= Title 你好\n\nPlain \u3000 text, 好 again 👍\u{1f3fd}\u200d\ufe0f #text(font: "宋体")[x] `a\n日本`\n';
  const tokens = [
    at(src, "// 한국어", "comment"),
    at(src, "Title 你好", "text"),
    at(src, "Plain \u3000 text, 好 again 👍\u{1f3fd}\u200d\ufe0f ", "text"),
    at(src, '"宋体"', "string"),
    at(src, "x", "text", src.indexOf("[x]")),
    at(src, "`a\n日本`", "raw"),
  ];
  // Two typefaces, as Typst counts each one's characters: 32 that it has not, 95 that it has, …
  const latin = worker.hasIn([
    [32, 95, 33, 432],
    [0x3a9, 1],
  ]);
  expect([31, 32, 126, 127, 159, 160, 591, 592, 0x3a8, 0x3a9, 0x3aa, 0x4f60].map(latin).join()).toBe(
    "false,true,true,false,false,true,true,false,false,true,false,false"
  );
  expect(worker.lacking(src, tokens, latin)).toEqual({ chars: ["你", "好", "👍", "\u{1f3fd}", "日", "本"], line: 2 });
  expect(worker.lacking(src, tokens.slice(2), latin)?.line).toBe(4);
  expect(worker.lacking(src, tokens.slice(3), latin)).toEqual({ chars: ["日", "本"], line: 5 });
  expect(worker.lacking(src, tokens, () => true)).toBeNull();
  // The typefaces that a paper's text asks for, each by its file: Devanagari's at any of its letters (a typeface of
  // the paper has some), the emoji's at an emoji that no typeface has, typed or by Typst's name for it.
  const asks = (text: string, has: (cp: number) => boolean = latin) => {
    const got = new Map<string, null>();
    for (let file: string; (file = worker.wanted([text], has, got)); ) got.set(file, null);
    return [...got.keys()].map((file) => file.replace(/-Regular\.\w+$/, "")).join();
  };
  expect(asks("Plain text, © and emoji. No more.")).toBe("");
  expect(asks("हिन्दी 🙂", () => true)).toBe("NotoSerifDevanagari");
  expect(asks("A flag 🇫🇷")).toBe("NotoEmoji");
  expect(asks("#emoji.rocket", () => true)).toBe("NotoEmoji");
  // In words: the first six, and how they print; one character alone.
  expect(worker.lackingProblem({ chars: [..."你好日本語文字"], line: 2 }, "chapter.typ")).toEqual({
    bad: false,
    message: "no typeface of this paper has 你 好 日 本 語 文 and 1 more",
    hint: `they print as boxes or not at all: ${FROM_FOLDER("a typeface that has them")}`,
    file: "chapter.typ",
    line: 2,
  });
  expect(worker.lackingProblem({ chars: ["你"], line: 1 }, "main.typ")).toMatchObject({
    message: "no typeface of this paper has 你",
    hint: expect.stringMatching(/^it prints as a box or not at all: /),
  });
});

test("Typst's messages are the paper's problems: errors first, each with its hint, its file and the file's own line", () => {
  const d = (severity: string, range: string, message: string, path = "/main.typ") => ({ package: "", path, range, severity, message });
  const text = 'shape\n= T\n#mark\n#include "chapter.typ"\n$ foo $';
  // (Typst's line 2 only holds a mark: the lines after it are one less in the file.)
  const lineOf = (l: number) => (l >= 2 ? l - 1 : l);
  const list = worker.problemsOf(
    [
      d("warning", "1:2-1:3", "unknown font family: nope"),
      d("error", "4:2-4:5", 'unknown variable: foo, hints: try adding spaces: `f o o`, or try quotes:\n`"foo"`'),
      d("error", "4:2-4:5", 'unknown variable: foo, hints: try adding spaces: `f o o`, or try quotes:\n`"foo"`'),
      d("error", "3:9-3:22", "failed to load file (access denied), hints: cannot read file outside of project root"),
      d("error", "0:4-0:9", "unclosed delimiter.", "/chapter.typ"),
      d("error", "1:0-1:1", `expected ${Array.from({ length: 12 }, (_, i) => `"a${i}"`).join(", ")}, or "b"`),
    ],
    text,
    lineOf
  );
  expect(list).toEqual([
    { bad: true, message: "unknown variable: foo", hint: 'try adding spaces: `f o o`, or try quotes: `"foo"`', file: "main.typ", line: 3 },
    { bad: true, message: "file not found", hint: `"chapter.typ" is not in the paper's folder`, file: "main.typ", line: 2 },
    { bad: true, message: "unclosed delimiter", hint: "", file: "chapter.typ", line: 1 },
    { bad: true, message: 'expected "a0", "a1", "a2", "a3" or one of 9 more', hint: "", file: "main.typ", line: 1 },
    // (A family that Typst does not know: how the paper gets it.)
    { bad: false, message: "unknown font family: nope", hint: FROM_FOLDER("the typeface's files"), file: "main.typ", line: 1 },
  ]);
  // A PDF that was not made says the first: with its line in the paper's own file, and another file's place in words.
  const says = (e: Error & { line?: number }) => [e.message, e.line];
  expect(says(worker.failure(list))).toEqual(["unknown variable: foo", 3]);
  expect(says(worker.failure(list.slice(2)))).toEqual(["chapter.typ, line 1: unclosed delimiter", 0]);
  expect(says(worker.failure([]))).toEqual(["the Typst doesn't compile", 0]);
});

test("what a reference can name: the labels of the paper's texts, then the keys of its .bib files, each one time", () => {
  const bib = `@article{kirk1994,\n  author = {Kirk},\n}\n@string{jan = "January"}\n  @Book { smith-2024 ,\n title = {T}}\n`;
  expect(worker.keysOf(["= Intro <intro>\n$ a < b $ and <plot>", "== Method <intro>\n#figure([]) <fig:one>"], [bib])).toEqual([
    "intro",
    "plot",
    "fig:one",
    "kirk1994",
    "smith-2024",
  ]);
});

test("the template's page names its new paper's text: the paper offers its two starts while its file is that text", async () => {
  const { sum } = await import("../../../templates/shared/typeset/text.js" as string);
  const file = (name: string) => readFileSync(new URL(`../../../templates/typst/${name}`, import.meta.url), "utf8");
  expect(file("index.html")).toContain(`data-new="${sum(file("main.typ"))}"`);
  expect(sum("ab")).not.toBe(sum("ba"));
});
