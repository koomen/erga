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

/**
 * The source without its own rules for the paper's pages: each `set page(…)` is empty, with every other character
 * in its place (the screen has one page of its own width; the PDF keeps the rules). `tokens` is Typst's own reading
 * of the source (tokensOf): a rule is the keyword `set`, the function `page` and its brackets, as Typst reads them.
 * Trap: never find a rule by the text alone. The words "set page(" in prose, in a string or in a comment are no
 * rule, and a bracket in a comment closes nothing.
 */
export function withoutPageRules(src, tokens) {
  const word = (t) => (t ? src.slice(t[0], t[1]) : "");
  /** The next token from `i` that is no space and no comment. */
  const next = (i) => {
    while (tokens[i] && (tokens[i][2] == "comment" || !word(tokens[i]).trim())) i++;
    return i;
  };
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
 * The screen's shape, as one line before the file: its width, no page breaks, the ink of its theme. The screen has
 * one column: a body that the file sets in columns (it holds the blocks' marks) is that body alone, and a figure
 * that floats to a page's top or bottom stays where the file has it. So each block's part of the picture is under
 * the block before it. (Columns inside one block stay columns. `columns` stays Typst's own element, for the file's
 * own set and show rules.)
 */
const SHAPE = (o) =>
  `#set page(width: ${o.w}pt, height: auto, margin: (x: 3pt, y: 6pt), fill: none);#set text(fill: rgb("${o.ink}"));#set table(stroke: rgb("${o.ink}"));#set line(stroke: rgb("${o.ink}"));` +
  `#let pagebreak(..args) = none;#let erga-mark(n) = [#metadata(n)<erga-b>];` +
  `#let erga-marked(c) = if c.func() == metadata { c.at("label", default: none) == <erga-b> } else if c.has("children") { c.children.any(erga-marked) } else if c.has("child") { erga-marked(c.child) } else { false };` +
  `#show columns: it => if erga-marked(it.body) { it.body } else { it };` +
  `#show figure: it => if it.placement == none { it } else { block(width: 100%, align(center, context if it.caption != none and it.caption.at("position", default: figure.caption.position) == top { it.caption; v(it.gap, weak: true); it.body } else { it.body; if it.caption != none { v(it.gap, weak: true); it.caption } })) }\n`;

/**
 * What the engine typesets for a screen: the line for the screen's shape, then the file as it is, without its own
 * page rules (`tokens`: Typst's reading of the file). With `marks`, each block also carries a mark that says where
 * it lands on the page. None of it is saved.
 */
function forScreen(text, blocks, o, tokens) {
  const src = withoutPageRules(text, tokens);
  let out = SHAPE(o);
  let pos = 0;
  if (o.marks)
    blocks.forEach((b, i) => {
      if (b.rule || b.to == b.from) return;
      out += src.slice(pos, b.from) + (b.item ? `${src.slice(b.from, b.from + b.item)}#erga-mark(${i});` : `#erga-mark(${i});\n`);
      pos = b.from + b.item;
    });
  return `${out}${src.slice(pos)}\n\n#context [#metadata(query(<erga-b>).map(m => (m.value, m.location().position().y.pt(), m.location().page())))<erga-map>]\n`;
}

/** Typst's first error as { message, line }: `line` is the file's own line (1 is the first), when Typst names one. */
function errorOf(diagnostics, first = 0) {
  const d = diagnostics?.find((x) => x.severity == "error") || diagnostics?.[0];
  if (!d) return { message: "The Typst doesn't compile" };
  const [message, hint = ""] = String(d.message || "")
    .split("\n")[0]
    .split(/, hints?: /);
  // Typst counts lines from 0. For the screen, line 0 is the line for the screen's shape (forScreen), so the file's
  // first line is 1 already; for the file as it is (`first` 1), one is added.
  const at = /^(\d+):(\d+)/.exec(d.range || "");
  const line = at ? Number(at[1]) + first : 0;
  // (The folder gives every file that it has: a file that Typst could not have is not there.)
  const said = message.replace(/\.$/, "").replace("failed to load file (access denied)", "file not found");
  return { message: said, hint, ...(line >= 1 && /main\.typ$/.test(d.path || MAIN) ? { line } : {}) };
}

async function compile(text) {
  compiler.addSource(MAIN, text);
  return files.compile(() =>
    compiler.runWithWorld({ mainFilePath: MAIN }, async (world) => {
      const c = await world.compile({ diagnostics: "full" });
      if (c.hasError) return { error: errorOf(c.diagnostics) };
      const v = await world.vector({ diagnostics: "none" });
      const map = await world.query({ selector: "<erga-map>", field: "value" });
      return { vector: v.result, map: map?.[0] || [] };
    })
  );
}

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
 * The page for `src` on a screen: { svg, map, marked } or { error: { message, line } }. `o`: the width in points
 * (`w`) and the ink's colour (`ink`). `map` is [[block, y in points, page], …]: where each block starts (a source
 * that still makes more pages than one has them one under the other in the picture: g.typst-page). If the marks
 * themselves are what fails, the page comes without them (`marked` false), as one block.
 */
async function typeset(src, blocks, o) {
  try {
    await files.prefetch(src);
    const tokens = await tokensOf(src);
    let res = await compile(forScreen(src, blocks, { ...o, marks: true }, tokens)),
      marked = true;
    if (res.error) {
      const bare = await compile(forScreen(src, blocks, { ...o, marks: false }, tokens));
      // The message of the file as it is, without the marks: its line is the file's own.
      if (bare.error) return bare;
      res = bare;
      marked = false;
    }
    return { svg: clean(await T.svg({ vectorData: res.vector })), map: res.map, marked };
  } catch (e) {
    return { error: { message: String(e?.message || e).split("\n")[0] } };
  }
}

/** The file as a true PDF with pages (bytes), as `typst compile` makes it: nothing of the screen's shape is in it. */
async function pdf(src) {
  await files.prefetch(src);
  compiler.addSource(MAIN, src);
  const out = await files.compile(() => compiler.compile({ mainFilePath: MAIN, format: 1, diagnostics: "full" }));
  if (!out.result) throw Object.assign(new Error("The Typst doesn't compile"), errorOf(out.diagnostics, 1));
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

const jobs = { load, colours, typeset, pdf };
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
