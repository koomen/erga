// The paper's own worker. One compiler serves syntax colouring, the preview and PDF export, one job at a time.
// Trap: the bundled typst.js writes its exports to window even in an ES module. Give it a private namespace.
self.window = {};

/** The compiler's gzip: how many parts it is in (compiler.wasm.gz.0, …), and its size in bytes, for the share that has come. */
const COMPILER = { parts: 3, bytes: 10733195 };
const FONTS = [
  "LibertinusSerif-Regular.otf",
  "LibertinusSerif-Bold.otf",
  "LibertinusSerif-Italic.otf",
  "LibertinusSerif-BoldItalic.otf",
  "NewCMMath-Regular.otf",
  "DejaVuSansMono.ttf",
];
const here = new URL(".", import.meta.url);

// Request the bytes through the frame that owns the document. Only this worker loads the engine.
function request(url, cache = "default") {
  return new Promise((resolve) => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = ({ data }) => {
      port1.close();
      resolve(data);
    };
    self.postMessage({ url: url.href, cache }, [port2]);
  });
}

async function bytesOf(path) {
  for (let tries = 0; ; tries++) {
    const { bytes, status, error } = await request(new URL(path, here));
    if (bytes) return new Uint8Array(bytes);
    const late = error == "TimeoutError";
    const again = !late && (!status || status >= 500 || status == 429);
    if (!again || tries >= 2) throw new Error(`Typst did not load (${path}: ${status || (late ? "no answer" : "no connection")})`);
    await new Promise((go) => setTimeout(go, 400 * 3 ** tries));
  }
}

async function library() {
  const url = URL.createObjectURL(new Blob([await bytesOf("typst.js")], { type: "text/javascript" }));
  try {
    return await import(url);
  } finally {
    URL.revokeObjectURL(url);
  }
}

/**
 * The compiler: its parts come one after the other, and go through the browser's gunzip into the browser's compiler,
 * all while they arrive. `progress` hears how much of it has come (0 to 1).
 */
async function compilerModule(progress) {
  if (typeof DecompressionStream != "function") throw new Error("This browser is too old for the Typst engine");
  let part = 0,
    got = 0,
    failed = null;
  const packed = new ReadableStream({
    async pull(out) {
      if (part == COMPILER.parts) return out.close();
      try {
        const bytes = await bytesOf(`compiler.wasm.gz.${part++}`);
        progress(Math.min(1, (got += bytes.length) / COMPILER.bytes));
        out.enqueue(bytes);
      } catch (e) {
        out.error((failed = e));
      }
    },
  });
  const wasm = new Response(packed.pipeThrough(new DecompressionStream("gzip")), { headers: { "Content-Type": "application/wasm" } });
  try {
    return await WebAssembly.compileStreaming(wasm);
  } catch (e) {
    // (A part that did not come says why; else, what the browser's compiler says.)
    throw (
      failed ||
      new Error(
        `Typst did not load (compiler.wasm.gz: ${String(e?.message || e)
          .split(":")
          .pop()
          .trim()})`
      )
    );
  }
}

/** A file that the source names: "figure.png", "refs.bib", "chapter.typ". */
const NAMED = /"([^"\n@]+\.(?:png|jpe?g|gif|svg|webp|pdf|bib|ya?ml|json|csv|toml|xml|txt|typ|wasm))"/gi;

/**
 * The files of the document's folder that the source names (an image, a bibliography, another .typ file). Typst
 * reads a file in the middle of its work and cannot wait for it, so `prefetch` gets the files that a source names
 * before Typst starts. If the source computes a name, read that file through the same frame and compile again.
 */
function folder(root, over) {
  /** Each file's bytes, or when it was found missing: a missing file is asked for again after a moment. */
  const files = new Map(),
    asked = new Map();
  const MISS_MS = 5000;
  const url = (path) => new URL(`.${path}`, root);
  const known = (path) => {
    const f = files.get(path);
    return f instanceof Uint8Array || (typeof f == "number" && Date.now() - f < MISS_MS);
  };
  const want = (path) => {
    if (known(path)) return Promise.resolve();
    if (!asked.has(path))
      asked.set(
        path,
        request(url(path), "no-cache")
          .then(({ bytes }) => {
            files.set(path, bytes ? new Uint8Array(bytes) : Date.now());
            // Typst keeps each file that it reads by itself, for good. So a file that is here goes to Typst from here
            // (`over`): its new bytes when it changes, and nothing when it is gone.
            over(path, bytes ? files.get(path) : null);
          })
          .catch(() => files.set(path, Date.now()))
          .finally(() => asked.delete(path))
      );
    return asked.get(path);
  };
  const missing = new Set();
  const read = (path) => {
    if (!known(path)) missing.add(path);
    const f = files.get(path);
    return f instanceof Uint8Array ? f : null;
  };
  async function prefetch(src, dir = "/", depth = 0) {
    const jobs = [];
    for (const m of src.matchAll(NAMED)) {
      const path = new URL(m[1], `http://x${dir}`).pathname;
      jobs.push(
        want(path).then(() => {
          const data = files.get(path);
          if (data instanceof Uint8Array && /\.typ$/i.test(path) && depth < 4)
            return prefetch(new TextDecoder().decode(data), path.replace(/[^/]*$/, ""), depth + 1);
        })
      );
    }
    await Promise.all(jobs);
  }
  return {
    prefetch,
    async compile(run) {
      for (;;) {
        missing.clear();
        const result = await run();
        if (!missing.size) return result;
        await Promise.all([...missing].map(want));
        if (![...missing].some((p) => files.get(p) instanceof Uint8Array)) return result;
      }
    },
    /** Whether the folder has no file at `path`, as far as it was asked. */
    gone: (path) => typeof files.get(path) == "number",
    /** Files of the folder changed (their paths from the folder, "/figure.png"): they are read again. */
    forget(paths) {
      for (const p of paths) if (files.delete(p)) over(p, null);
    },
    model: {
      getMTime: (path) => (read(path) ? new Date(0) : undefined),
      isFile: () => true,
      getRealPath: (path) => path,
      readAll: (path) => read(path) || undefined,
    },
  };
}

let files = null,
  T = null,
  compiler = null,
  legend = null;

/** Loads the engine one time. `progress` hears how much of the compiler has come (0 to 1); `root` is the document's folder. */
async function load(root) {
  const progress = (value) => self.postMessage({ progress: value });
  const [module, renderer, fonts, lib] = await Promise.all([
    compilerModule(progress),
    bytesOf("renderer.wasm").then((b) => WebAssembly.compile(b)),
    Promise.all(FONTS.map((f) => bytesOf(`fonts/${f}`))),
    library(),
  ]);
  T = lib.$typst;
  const S = lib.TypstSnippet;
  T.setCompilerInitOptions({ getModule: () => ({ module_or_path: module }) });
  T.setRendererInitOptions({ getModule: () => ({ module_or_path: renderer }) });
  files = folder(root, (path, bytes) => (bytes ? compiler.mapShadow(path, bytes) : compiler.unmapShadow(path)));
  T.use(S.disableDefaultFontAssets(), S.preloadFonts(fonts), S.withAccessModel(files.model));
  compiler = await T.getCompiler();
  legend = await compiler.getSemanticTokenLegend();
}

// ------------------------------------------------------------------ typesetting

const MAIN = "/main.typ";

/** The next token from `i` that is no space and no comment (its place in `tokens`). */
function after(src, tokens, i) {
  while (tokens[i] && (tokens[i][2] == "comment" || !src.slice(tokens[i][0], tokens[i][1]).trim())) i++;
  return i;
}

/**
 * The source without its own rules for the paper's pages: each `set page(…)` is empty, with every other character
 * in its place (the screen has one page of its own width; the PDF keeps the rules). `tokens` is Typst's own reading
 * of the source (tokensOf): a rule is the keyword `set`, the function `page` and its brackets, as Typst reads them.
 * Trap: never find a rule by the text alone. The words "set page(" in prose, in a string or in a comment are no
 * rule, and a bracket in a comment closes nothing.
 */
export function withoutPageRules(src, tokens) {
  const word = (t) => (t ? src.slice(t[0], t[1]) : "");
  const next = (i) => after(src, tokens, i);
  let out = "",
    at = 0;
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i][2] != "keyword" || word(tokens[i]) != "set") continue;
    const fn = next(i + 1),
      open = next(fn + 1);
    if (tokens[fn]?.[2] != "function" || word(tokens[fn]) != "page" || tokens[open]?.[2] != "punctuation" || word(tokens[open]) != "(")
      continue;
    let depth = 0,
      k = open;
    for (; k < tokens.length; k++) {
      const c = tokens[k][2] == "punctuation" ? word(tokens[k]) : "";
      if (c && "([{".includes(c)) depth++;
      else if (c && ")]}".includes(c) && !--depth) break;
    }
    if (k == tokens.length) break;
    out += src.slice(at, tokens[open][1]) + src.slice(tokens[open][1], tokens[k][0]).replace(/[^\n]/g, " ");
    at = tokens[k][0];
    i = k;
  }
  return out + src.slice(at);
}

/**
 * The source with a stand-in for each picture whose file the folder does not have: `image("fig.png")` is
 * `ergai("fig.png")` there, a box with the file's name (SHAPE), and the rest of the paper is typeset. (A name as long
 * as `image`: every other character stays in its place.) `gone(path)`: whether the folder has no file at that path
 * ("/fig.png"). Answers { src, missing: [{ path, at }] }: each such file, and where the source names it. Only a call
 * that names its file plainly, as Typst reads it (`tokens`): a name that the source computes fails as before.
 */
export function withoutMissing(src, tokens, gone) {
  const missing = [];
  let out = src;
  tokens.forEach(([from, to, kind], i) => {
    if (kind != "function" || src.slice(from, to) != "image") return;
    const open = tokens[after(src, tokens, i + 1)],
      name = tokens[after(src, tokens, after(src, tokens, i + 1) + 1)];
    if (!open || src.slice(open[0], open[1]) != "(" || name?.[2] != "string") return;
    const path = new URL(src.slice(name[0] + 1, name[1] - 1), "http://x/").pathname;
    if (!gone(path)) return;
    out = `${out.slice(0, from)}ergai${out.slice(to)}`;
    missing.push({ path, at: name[0] });
  });
  return { src: out, missing };
}

/**
 * The screen's shape, as one line before the file: its width, no page breaks, the ink of its theme. The screen has
 * one column: a body that the file sets in columns (it holds the blocks' marks) is that body alone, and a figure
 * that floats to a page's top or bottom stays where the file has it. So each block's part of the picture is under
 * the block before it. (Columns inside one block stay columns. `columns` stays Typst's own element, for the file's
 * own set and show rules.) `ergai` is the box for a picture whose file is not there (withoutMissing).
 */
const SHAPE = (o) =>
  `#set page(width: ${o.w}pt, height: auto, margin: (x: 3pt, y: 6pt), fill: none);#set text(fill: rgb("${o.ink}"));#set table(stroke: rgb("${o.ink}"));#set line(stroke: rgb("${o.ink}"));` +
  `#let pagebreak(..args) = none;#let erga-mark(n) = [#metadata(n)<erga-b>];` +
  `#let ergai(path, ..a) = box(width: a.named().at("width", default: auto), height: a.named().at("height", default: auto), stroke: (paint: luma(50%), thickness: 0.6pt, dash: "dashed"), radius: 3pt, inset: 8pt, align(center + horizon, text(size: 0.8em, fill: luma(50%), [Missing: #text(font: "DejaVu Sans Mono", size: 0.9em, path)])));` +
  `#let erga-marked(c) = if c.func() == metadata { c.at("label", default: none) == <erga-b> } else if c.has("children") { c.children.any(erga-marked) } else if c.has("child") { erga-marked(c.child) } else { false };` +
  `#show columns: it => if erga-marked(it.body) { it.body } else { it };` +
  `#show figure: it => if it.placement == none { it } else { block(width: 100%, align(center, context if it.caption != none and it.caption.at("position", default: figure.caption.position) == top { it.caption; v(it.gap, weak: true); it.body } else { it.body; if it.caption != none { v(it.gap, weak: true); it.caption } })) }\n`;

/**
 * What the engine typesets for a screen: the line for the screen's shape, then the file as it is, without its own
 * page rules (`tokens`: Typst's reading of the file). With `marks`, each block also carries a mark that says where
 * it lands on the page. None of it is saved. Answers { text, lineOf, paged }: `lineOf(n)` is the file's own line (1 is
 * the first) for Typst's line `n` of that text (0 is the first: the line for the screen's shape); `paged`: the file
 * has page rules of its own.
 */
function forScreen(text, blocks, o, tokens) {
  const src = withoutPageRules(text, tokens);
  const lines = (s) => s.split("\n").length - 1;
  /** Typst's lines that only hold a mark. */
  const extra = [];
  let out = SHAPE(o),
    pos = 0,
    n = 1;
  if (o.marks)
    blocks.forEach((b, i) => {
      if (b.rule || b.to == b.from) return;
      const before = src.slice(pos, b.from);
      n += lines(before);
      out += before + (b.item ? `${src.slice(b.from, b.from + b.item)}#erga-mark(${i});` : `#erga-mark(${i});\n`);
      if (!b.item) extra.push(n++);
      pos = b.from + b.item;
    });
  return {
    text: `${out}${src.slice(pos)}\n\n#context [#metadata(query(<erga-b>).map(m => (m.value, m.location().position().y.pt(), m.location().page())))<erga-map>]\n`,
    lineOf: (l) => l - extra.filter((x) => x <= l).length,
    paged: src != text,
  };
}

/**
 * Typst's messages as the paper's problems, the errors first: [{ bad, message, hint, file, line }]. `bad`: an error
 * (a warning is not). `file`: the file's name in the folder ("main.typ"). `line`: its line there (1 is the first; 0:
 * Typst names none). `text` is the paper's file as Typst had it, and `lineOf` gives the file's own line for one of
 * that text's (0 is the first).
 */
export function problemsOf(diagnostics, text, lineOf) {
  const list = [],
    seen = new Set();
  for (const d of diagnostics || []) {
    const main = (d.path || MAIN) == MAIN && !d.package;
    const at = /^(\d+):(\d+)-(\d+):(\d+)/.exec(d.range || "");
    const line = at ? (main ? lineOf(Number(at[1])) : Number(at[1]) + 1) : 0;
    let [message, hint = ""] = String(d.message || "")
      .replace(/\s*\n\s*/g, " ")
      .split(/, hints?: /);
    message = message.replace(/\.$/, "");
    // The folder gives every file that it has: a file that Typst could not have is not there. (Typst's own hint is
    // of its command line.) The file's name is what the message is at.
    if (message == "failed to load file (access denied)") {
      const named = main && at && at[1] == at[3] ? text.split("\n")[Number(at[1])]?.slice(Number(at[2]), Number(at[4])) : "";
      message = "file not found";
      hint = /^"[^"]+"$/.test(named || "") ? gone(named.slice(1, -1)) : "";
    }
    // (A long list of the names that Typst expected, a paper's sizes: its first ones.)
    const names = message.match(/"[^"]*"/g) || [];
    if (/^expected "/.test(message) && names.length > 8)
      message = `expected ${names.slice(0, 4).join(", ")} or one of ${names.length - 4} more`;
    const p = {
      bad: d.severity == "error",
      message,
      hint,
      file: `${d.package || ""}${d.path || MAIN}`.replace(/^\//, ""),
      line: Math.max(0, line),
    };
    const key = `${p.file}|${p.line}|${p.message}`;
    if (!seen.has(key)) list.push(p);
    seen.add(key);
  }
  return [...list.filter((p) => p.bad), ...list.filter((p) => !p.bad)];
}
/**
 * What a PDF that was not made says: the first of `problems`, with its line when it is in the paper's own file
 * (another file's place is in the words).
 */
export function failure(problems) {
  const p = problems[0] || NONE,
    own = p.file == "main.typ";
  return Object.assign(new Error(own ? p.message : `${p.file}${p.line ? `, line ${p.line}` : ""}: ${p.message}`), {
    line: own ? p.line : 0,
    hint: p.hint,
  });
}
/** What the page says of a file that is not in the folder. */
const gone = (name) => `"${name}" is not in the paper's folder`;

/** Typst's answer for the paper's file as `text`: { problems }, with { vector, map } when it compiles. */
async function compile({ text, lineOf }) {
  compiler.addSource(MAIN, text);
  return files.compile(() =>
    compiler.runWithWorld({ mainFilePath: MAIN }, async (world) => {
      const c = await world.compile({ diagnostics: "full" });
      const problems = problemsOf(c.diagnostics, text, lineOf);
      if (c.hasError) return { problems: problems.some((p) => p.bad) ? problems : [{ ...NONE }, ...problems] };
      const v = await world.vector({ diagnostics: "none" });
      const map = await world.query({ selector: "<erga-map>", field: "value" });
      return { problems, vector: v.result, map: map?.[0] || [] };
    })
  );
}
/** The problem of a paper that fails with no message. */
const NONE = { bad: true, message: "the Typst doesn't compile", hint: "", file: "main.typ", line: 0 };

/**
 * The picture without typst.ts's own script and styles (typeset.css has the rules that the page needs). A link to a
 * place in the paper names that place's page and its height there (data-go-page, data-go-y, in the picture's
 * units), in place of a script's call.
 */
const clean = (svg) =>
  svg
    .replace(/<script[\s\S]*?<\/script>/g, "")
    .replace(/<style[\s\S]*?<\/style>/g, "")
    .replace(/ onclick="handleTypstLocation\(this, (\d+), [\d.]+, ([\d.]+)\); return false"/g, ' data-go-page="$1" data-go-y="$2"')
    .replace(/ on[a-z]+="[^"]*"/g, "");

/**
 * The page for `src` on a screen: { svg, map, marked, problems, paged }, or { problems } alone when the file does not
 * compile. `o`: the width in points (`w`) and the ink's colour (`ink`). `map` is [[block, y in points, page], …]:
 * where each block starts (a source that still makes more pages than one has them one under the other in the
 * picture: g.typst-page). If the marks themselves are what fails, the page comes without them (`marked` false), as
 * one block. `problems`: Typst's errors and warnings (problemsOf), with each picture whose file is not there.
 * `paged`: the file has page rules of its own, which only its PDF follows (check).
 */
async function typeset(src, blocks, o) {
  try {
    await files.prefetch(src);
    const tokens = await tokensOf(src);
    const shown = withoutMissing(src, tokens, files.gone);
    const lost = shown.missing.map(({ path, at }) => ({
      bad: true,
      message: "file not found",
      hint: gone(decodeURIComponent(path.slice(1))),
      file: "main.typ",
      line: src.slice(0, at).split("\n").length,
    }));
    const screen = forScreen(shown.src, blocks, { ...o, marks: true }, tokens);
    let res = await compile(screen),
      marked = true;
    if (!res.vector) {
      // The messages of the file as it is, without the marks.
      const bare = await compile(forScreen(shown.src, blocks, { ...o, marks: false }, tokens));
      if (!bare.vector) return { problems: [...lost, ...bare.problems] };
      res = bare;
      marked = false;
    }
    return {
      svg: clean(await T.svg({ vectorData: res.vector })),
      map: res.map,
      marked,
      problems: [...lost, ...res.problems],
      paged: screen.paged,
    };
  } catch (e) {
    return { problems: [{ ...NONE, message: String(e?.message || e).split("\n")[0] }] };
  }
}

/** The file's own lines, for Typst's lines of the file as it is. */
const own = (l) => l + 1;

/**
 * The problems of the file as it is, with its own page rules: what its PDF would say. (The screen's page has not the
 * file's page rules: a paper size that Typst does not know shows only here.)
 */
async function check(src) {
  await files.prefetch(src);
  compiler.addSource(MAIN, src);
  const c = await files.compile(() => compiler.runWithWorld({ mainFilePath: MAIN }, (world) => world.compile({ diagnostics: "full" })));
  return problemsOf(c.diagnostics, src, own);
}

/** The file as a true PDF with pages (bytes), as `typst compile` makes it: nothing of the screen's shape is in it. */
async function pdf(src) {
  await files.prefetch(src);
  compiler.addSource(MAIN, src);
  const out = await files.compile(() => compiler.compile({ mainFilePath: MAIN, format: 1, diagnostics: "full" }));
  if (!out.result) throw failure(problemsOf(out.diagnostics, src, own));
  return out.result;
}

// ------------------------------------------------------------------ the source's colours

// Typst's kinds of token, as typeset.js's classes: k keyword, f function, m math, s string, n number, l label,
// c comment, p punctuation, h heading, b strong, i emphasis.
const KIND = {
  comment: "c",
  string: "s",
  keyword: "k",
  operator: "p",
  number: "n",
  function: "f",
  decorator: "f",
  bool: "n",
  punctuation: "p",
  escape: "p",
  link: "l",
  raw: "s",
  label: "l",
  ref: "l",
  heading: "h",
  marker: "k",
  term: "b",
  delim: "m",
  pol: "f",
  error: "",
};

/**
 * Typst's own reading of `src`: its tokens in their order, [[from, to, kind, modifiers], …], each a part of the text
 * with Typst's kind for it (keyword, function, punctuation, string, comment, text…). The last source's reading is
 * kept: the page asks for a source's colours, and then for its page.
 */
let read = { src: null, tokens: [] };
async function tokensOf(src) {
  if (read.src === src) return read.tokens;
  compiler.addSource("/colours.typ", src);
  const data = (await compiler.getSemanticTokens({ mainFilePath: "/colours.typ" }))?.data || [];
  const starts = [0];
  for (let i = 0; i < src.length; i++) if (src[i] == "\n") starts.push(i + 1);
  const types = legend.tokenTypes,
    tokens = [];
  let line = 0,
    col = 0;
  for (let i = 0; i + 4 < data.length; i += 5) {
    line += data[i];
    col = data[i] ? data[i + 1] : col + data[i + 1];
    const from = (starts[line] ?? src.length) + col;
    tokens.push([from, from + data[i + 2], types[data[i + 3]], data[i + 4]]);
  }
  read = { src, tokens };
  return tokens;
}

/** The colours of `src`, from Typst's own reading of it: [[from, to, classes], …], a heading's whole line first. */
async function colours(src) {
  const list = [];
  for (const [from, to, type, mods] of await tokensOf(src)) {
    const kind = KIND[type];
    const c = [mods & 4 && kind != "f" ? "m" : kind && kind != "h" ? kind : "", mods & 1 ? "b" : "", mods & 2 ? "i" : ""]
      .filter(Boolean)
      .join(" ");
    if (kind == "h") list.unshift([from, to, "h"]);
    else if (c) list.push([from, to, c]);
  }
  return list;
}

const jobs = { load, colours, typeset, check, pdf };
let queue = Promise.resolve();
self.onmessage = ({ data: { job, args } }) => {
  queue = queue.then(async () => {
    if (job == "changed") return files?.forget(args[0]);
    try {
      const result = await jobs[job](...args);
      self.postMessage({ result });
    } catch (e) {
      self.postMessage({ error: { message: e.message || String(e), line: e.line, hint: e.hint } });
    }
  });
};
