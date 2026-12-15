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
/**
 * The scripts that those typefaces lack, each with a typeface of its own (fonts/): [file, the script's characters,
 * all]. It comes when the paper first has a character of the script that no typeface of the paper has, one time; with
 * `all`, at any character of the script (DejaVu Sans Mono has Arabic letters, which are not for a paper's text).
 * Noto Serif for Korean, Japanese and Chinese is not in the repository (shared/fetched.ts): where the server
 * cannot get such a file, the paper says that no typeface has the text. In this order: each of them has the kana,
 * and many of the others' characters, so Japanese takes the Japanese forms and what is left takes the Chinese.
 * Trap: Typst takes the typeface that is most like the paper's own among those that have a text's first character,
 * and no other after it. So one here for Hebrew (Libertinus Serif has its letters) is never used, and the one for
 * Devanagari (New Computer Modern Math has its letters) only by a paper that names it, in `#set text(font: (…))`.
 * Noto Emoji is the one-colour one; it comes for Typst's names too (`#emoji.rocket`), which have no such character.
 */
const SCRIPTS = [
  ["NotoNaskhArabic-Regular.ttf", /[\u0600-\u06ff\u0750-\u077f\u08a0-\u08ff\ufb50-\ufdff\ufe70-\ufeff]/g, true],
  ["NotoSerifBengali-Regular.ttf", /[\u0980-\u09ff]/g],
  ["NotoSerifTamil-Regular.ttf", /[\u0b80-\u0bff]/g],
  ["NotoSerifThai-Regular.ttf", /[\u0e00-\u0e7f]/g],
  ["NotoSerifKR-Regular.otf", /\p{Script=Hangul}/gu],
  ["NotoSerifJP-Regular.otf", /[\p{Script=Hiragana}\p{Script=Katakana}]/gu],
  ["NotoSerifSC-Regular.otf", /\p{Script=Han}/gu],
  ["NotoSerifTC-Regular.otf", /\p{Script=Han}/gu],
  ["NotoSerifDevanagari-Regular.ttf", /\p{Script=Devanagari}/gu, true],
  ["NotoEmoji-Regular.ttf", /[\p{Extended_Pictographic}\p{Regional_Indicator}]|\bemoji\.[a-z]/gu],
];
const here = new URL(".", import.meta.url);

// Request the bytes through the frame that owns the document. Only this worker loads the engine. `ms`: how long the
// frame waits for them.
function request(url, cache = "default", ms = 30_000) {
  return new Promise((resolve) => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = ({ data }) => {
      port1.close();
      resolve(data);
    };
    self.postMessage({ url: url.href, cache, ms }, [port2]);
  });
}

async function bytesOf(path, ms) {
  for (let tries = 0; ; tries++) {
    const { bytes, status, error } = await request(new URL(path, here), "default", ms);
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

/**
 * A file's path from the paper's folder as Typst asks for it ("/my figure.png"), for its name in a file of the
 * folder `dir`: the name's own characters, which are no address's ("%20" is no space, "#" ends nothing). The folder
 * keeps each file under this one path.
 */
export function pathOf(name, dir = "/") {
  const parts = [];
  for (const part of (name.startsWith("/") ? name : dir + name).split("/"))
    if (part == "..") parts.pop();
    else if (part && part != ".") parts.push(part);
  return `/${parts.join("/")}`;
}

/** The address of the file at `path` in the folder at `root`. */
export const addressOf = (path, root) => new URL(`.${path.split("/").map(encodeURIComponent).join("/")}`, root);

/** A file that the source names: "figure.png", "refs.bib", "chapter.typ", "fonts/Inter-Bold.ttf". */
const NAMED = /"([^"\n@]+\.(?:png|jpe?g|gif|svg|webp|pdf|bib|ya?ml|json|csv|toml|xml|txt|typ|wasm|ttf|otf))"/gi;
/** The files that `src` names, a file of the folder `dir`: each one's path from the paper's folder. */
export const namedIn = (src, dir = "/") => [...src.matchAll(NAMED)].map((m) => pathOf(m[1], dir));
/** A typeface's file. Typst has no word for one: the source names it in a comment, and the paper has its typeface. */
const FACE = /\.(?:ttf|otf)$/i;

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
  const known = (path) => {
    const f = files.get(path);
    return f instanceof Uint8Array || (typeof f == "number" && Date.now() - f < MISS_MS);
  };
  const want = (path) => {
    if (known(path)) return Promise.resolve();
    if (!asked.has(path))
      asked.set(
        path,
        request(addressOf(path, root), "no-cache")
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
  // Typst's packages ("@preview/cetz:0.3.1"). Typst asks for a package in the middle of its work, one time, and keeps
  // the answer for good, also when the answer is "none". So each package that a source names is here before Typst
  // starts, and with it those that its own .typ files name: `unpack`. The archive comes from Erga (packages/: the
  // server fetches a package from Typst's registry one time and keeps it); Typst unpacks it into `packed`.
  const PACKAGE = /"@(preview)\/([a-z][a-z0-9-]*):(\d+\.\d+\.\d+)"/g;
  const packs = new Map(),
    coming = new Map(),
    packed = new Map();
  const typ = new TextDecoder();
  async function archive(at) {
    const { bytes } = await request(new URL(`packages/${at}.tar.gz`, here));
    if (!bytes) return;
    const plain = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
    const tar = new Uint8Array(await new Response(plain).arrayBuffer());
    const jobs = [];
    for (let i = 0; i + 512 <= tar.length && tar[i]; ) {
      const size = parseInt(typ.decode(tar.subarray(i + 124, i + 136)), 8) || 0;
      if (/\.typ$/.test(typ.decode(tar.subarray(i, i + 100)).replace(/\0.*/, "")))
        jobs.push(unpack(typ.decode(tar.subarray(i + 512, i + 512 + size)), false));
      i += 512 + Math.ceil(size / 512) * 512;
    }
    await Promise.all(jobs);
    packs.set(at, new Uint8Array(bytes));
  }
  /** Gets the packages that `src` names. `first`: not a package's own file (one that waits for itself never ends). */
  function unpack(src, first = true) {
    return Promise.all(
      [...src.matchAll(PACKAGE)].map(([, space, name, version]) => {
        const at = `${space}/${name}-${version}`;
        if (coming.has(at) || coming.size >= 64) return first && coming.get(at);
        coming.set(
          at,
          archive(at).catch(() => {})
        );
        return coming.get(at);
      })
    );
  }
  const read = (path) => {
    if (path.startsWith("/@memory/")) return packed.get(path) ?? null;
    if (!known(path)) missing.add(path);
    const f = files.get(path);
    return f instanceof Uint8Array ? f : null;
  };
  /** Gets the files that `src` names, and those that its .typ files name. Answers the paths of them all. */
  async function prefetch(src, dir = "/", depth = 0, named = new Set()) {
    const jobs = [unpack(src)];
    for (const path of namedIn(src, dir)) {
      named.add(path);
      jobs.push(
        want(path).then(() => {
          const data = files.get(path);
          if (data instanceof Uint8Array && /\.typ$/i.test(path) && depth < 4)
            return prefetch(new TextDecoder().decode(data), path.replace(/[^/]*$/, ""), depth + 1, named);
        })
      );
    }
    await Promise.all(jobs);
    return named;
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
    /** The bytes of the folder's file at `path`, if it was read. */
    bytes: (path) => (files.get(path) instanceof Uint8Array ? files.get(path) : null),
    /** Whether the folder has no file at `path`, as far as it was asked. */
    gone: (path) => typeof files.get(path) == "number",
    /** A file's bytes that the folder has not yet (a person dropped it on the paper: the document gets it after). */
    give(path, bytes) {
      files.set(path, bytes);
      over(path, bytes);
    },
    /** Files of the folder changed (their paths from the folder, "/figure.png"): they are read again. */
    forget(paths) {
      for (const p of paths) if (files.delete(p)) over(p, null);
    },
    pack: ({ namespace, name, version }) => packs.get(`${namespace}/${name}-${version}`),
    model: {
      insertFile: (path, bytes) => packed.set(path, bytes),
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
  // (A typeface's file goes to Typst as a typeface, typefaces: Typst reads it as no file.)
  files = folder(root, (path, bytes) => FACE.test(path) || (bytes ? compiler.mapShadow(path, bytes) : compiler.unmapShadow(path)));
  T.use(S.disableDefaultFontAssets(), S.withAccessModel(files.model), S.fetchPackageBy(files.model, files.pack));
  compiler = await T.getCompiler();
  legend = await compiler.getSemanticTokenLegend();
  bundled = fonts;
  await typefaces();
}

// ------------------------------------------------------------------ typefaces

let bundled = [],
  faces = null,
  /** The typefaces of SCRIPTS that have come, by file: null for one that did not come (it is not asked for again). */
  scripts = new Map(),
  /** Whether a typeface of the paper has the character (its code point). */
  has = () => false;
const unread = new Set();

/**
 * The first file of SCRIPTS that these texts ask for and that is not in `got`, with `has` of the paper's typefaces.
 * (A match of more than one character is a name of Typst's for an emoji: no typeface has that.)
 */
export function wanted(texts, has, got) {
  const lacks = (text, chars) => {
    for (const [ch] of text.matchAll(chars)) if (ch.length > 2 || !has(ch.codePointAt(0))) return true;
    return false;
  };
  return SCRIPTS.find(([file, chars, all]) => !got.has(file) && texts.some((t) => (all ? t.search(chars) >= 0 : lacks(t, chars))))?.[0];
}

/**
 * Whether a typeface has a character, for the typefaces whose characters are `covers`: each one's, as Typst counts
 * them: so many from 0 that it has not, so many that it has, so many that it has not, … Each answer is kept.
 */
export function hasIn(covers) {
  const known = new Map();
  const one = (cp) =>
    covers.some((runs) => {
      for (let i = 0, end = 0; i < runs.length; i++) if (cp < (end += runs[i])) return i % 2 == 1;
      return false;
    });
  return (cp) => known.get(cp) ?? (known.set(cp, one(cp)), known.get(cp));
}

/**
 * The paper's typefaces: Typst's own (FONTS), the document's font files among the files that the source names
 * (`named`: their paths, as prefetch answers them), and after them one for each script of SCRIPTS that the paper's
 * texts have (`src` and the .typ files named). Typst takes them all anew when they change: a file named, come,
 * changed, or named no longer. A file of SCRIPTS that is long in coming is said to the page after a second (the
 * largest is 11.6 MB: it has two minutes). Answers the problems of the files that gave no typeface (a warning each,
 * at the line of `src`, the paper's own file, that names the file: the paper is typeset without them).
 */
async function typefaces(named = [], src = "") {
  const paths = [...named].filter((p) => FACE.test(p)).sort(),
    own = paths.map(files.bytes).filter(Boolean),
    texts = [src, ...[...named].filter((p) => /\.typ$/i.test(p)).map((p) => new TextDecoder().decode(files.bytes(p) ?? new Uint8Array()))];
  /** Typst takes the typefaces anew. */
  const build = async () => {
    const resolver = await T.getFontResolver();
    // Trap: a build uses up typst.ts's builder (its pointer is 0 after). Each build needs a new one.
    if (!resolver.fontBuilder.__wbg_ptr) resolver.fontBuilder = new resolver.fontBuilderJs.TypstFontResolverBuilder();
    const covers = [];
    unread.clear();
    for (const bytes of [...bundled, ...own, ...[...scripts.values()].filter(Boolean)])
      try {
        const { info } = await resolver.getFontInfo(bytes);
        if (!info.length) throw 0;
        await resolver.addFontData(bytes);
        covers.push(...info.map((face) => face.coverage));
      } catch {
        unread.add(bytes);
      }
    await resolver.build(async (built) => compiler.setFonts(built));
    faces = own;
    has = hasIn(covers);
  };
  if (!faces || own.length != faces.length || own.some((b, i) => b != faces[i])) await build();
  for (let file; (file = wanted(texts, has, scripts)); ) {
    let told = false;
    const slow = setTimeout(() => self.postMessage({ progress: (told = "Loading a typeface for this paper's text…") }), 1000);
    scripts.set(file, await bytesOf(`fonts/${file}`, 120_000).catch(() => null));
    clearTimeout(slow);
    if (told) self.postMessage({ progress: "" });
    if (scripts.get(file)) await build();
  }
  return paths.flatMap((p) => {
    const name = p.slice(1),
      bytes = files.bytes(p);
    if (bytes && !unread.has(bytes)) return [];
    const said = bytes
      ? { message: `"${name}" is no typeface`, hint: "Typst reads TTF and OTF files" }
      : { message: "file not found", hint: gone(name) };
    const at = [...src.matchAll(NAMED)].find((m) => pathOf(m[1]) == p)?.index;
    return [{ bad: false, ...said, file: "main.typ", line: at == null ? 0 : src.slice(0, at).split("\n").length }];
  });
}

/** A character that prints nothing by itself: a space, a line's end, a joiner, what follows an emoji to choose its look. */
const SILENT = /[\p{Z}\p{C}\p{Default_Ignorable_Code_Point}]/u;

/**
 * The characters of the paper's text (prose and raw text, as Typst reads `src`: `tokens`) that no typeface has: they
 * print as boxes, or as nothing, on the page and in the PDF, and Typst says nothing. Answers { chars, line }: each
 * such character one time, and the line of the first (1 is the first); or null. `has(code point)`: a typeface has it.
 * (Not the text of a string in code, `title: "…"`: a string is as often a file's or a typeface's name.)
 */
export function lacking(src, tokens, has) {
  const chars = new Set();
  let line = 0;
  for (const [from, to, kind] of tokens) {
    if (kind != "text" && kind != "raw") continue;
    let at = from;
    for (const ch of src.slice(from, to)) {
      if (!SILENT.test(ch) && !has(ch.codePointAt(0))) {
        if (!chars.size) line = src.slice(0, at).split("\n").length;
        chars.add(ch);
      }
      at += ch.length;
    }
  }
  return chars.size ? { chars: [...chars], line } : null;
}

/** What the paper says of text that no typeface has (lacking), in the file `file` ("main.typ"). */
export function lackingProblem({ chars, line }, file) {
  const more = chars.length - 6;
  return {
    bad: false,
    message: `no typeface of this paper has ${chars.slice(0, 6).join(" ")}${more > 0 ? ` and ${more} more` : ""}`,
    hint: `${chars.length == 1 ? "it prints as a box" : "they print as boxes"} or not at all: ${fromFolder("a typeface that has them")}`,
    file,
    line,
  };
}
/** How a paper gets a typeface that Typst does not bring. */
const fromFolder = (what) =>
  `put ${what} in the paper's folder and name each file (TTF, OTF) in main.typ, in a comment: // "fonts/Name-Regular.ttf"`;

// ------------------------------------------------------------------ typesetting

const MAIN = "/main.typ";

/** The next token from `i` that is no space and no comment (its place in `tokens`). */
function after(src, tokens, i) {
  while (tokens[i] && (tokens[i][2] == "comment" || !src.slice(tokens[i][0], tokens[i][1]).trim())) i++;
  return i;
}

/**
 * The source without its own rules for the paper's pages: each `set page(…)` keeps only its `fill` (the paper's own
 * colour, which the screen shows too), with every other character in its place (the screen has one page of its own
 * width; the PDF keeps the rules). `tokens` is Typst's own reading of the source (tokensOf): a rule is the keyword
 * `set`, the function `page` and its brackets, as Typst reads them. Answers { src, filled }: `filled`, a rule gives
 * the paper a fill.
 * Trap: never find a rule by the text alone. The words "set page(" in prose, in a string or in a comment are no
 * rule, and a bracket in a comment closes nothing.
 */
export function withoutPageRules(src, tokens) {
  const word = (t) => (t ? src.slice(t[0], t[1]) : "");
  const next = (i) => after(src, tokens, i);
  const blank = (a, b) => src.slice(a, b).replace(/[^\n]/g, " ");
  let out = "",
    at = 0,
    filled = false;
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i][2] != "keyword" || word(tokens[i]) != "set") continue;
    const fn = next(i + 1),
      open = next(fn + 1);
    if (tokens[fn]?.[2] != "function" || word(tokens[fn]) != "page" || tokens[open]?.[2] != "punctuation" || word(tokens[open]) != "(")
      continue;
    let depth = 0,
      k = open,
      // The rule's argument that starts at the token `arg`, and its `fill`'s place in the source.
      arg = open + 1,
      fill = null;
    for (; k < tokens.length; k++) {
      const c = tokens[k][2] == "punctuation" ? word(tokens[k]) : "";
      if (c && "([{".includes(c)) depth++;
      else if (c && ")]}".includes(c)) depth--;
      if (depth > 1 || (depth == 1 && c != ",")) continue;
      const name = next(arg),
        colon = next(name + 1);
      if (
        word(tokens[name]) == "fill" &&
        word(tokens[colon]) == ":" &&
        !/^(none|auto)$/.test(src.slice(tokens[colon][1], tokens[k][0]).trim())
      )
        fill = [tokens[name][0], tokens[k][0]];
      arg = k + 1;
      if (!depth) break;
    }
    if (k == tokens.length) break;
    const [a, z] = [tokens[open][1], tokens[k][0]];
    out += src.slice(at, a) + (fill ? blank(a, fill[0]) + src.slice(...fill) + blank(fill[1], z) : blank(a, z));
    filled ||= !!fill;
    at = z;
    i = k;
  }
  return { src: out + src.slice(at), filled };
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
    const path = pathOf(src.slice(name[0] + 1, name[1] - 1));
    if (!gone(path)) return;
    out = `${out.slice(0, from)}ergai${out.slice(to)}`;
    missing.push({ path, at: name[0] });
  });
  return { src: out, missing };
}

/** `ergai`, the box for a picture whose file is not there (withoutMissing): the file's name, in the picture's place. */
const STAND_IN = `#let ergai(path, ..a) = box(width: a.named().at("width", default: auto), height: a.named().at("height", default: auto), stroke: (paint: luma(50%), thickness: 0.6pt, dash: "dashed"), radius: 3pt, inset: 8pt, align(center + horizon, text(size: 0.8em, fill: luma(50%), [Missing: #text(font: "DejaVu Sans Mono", size: 0.9em, path)])));`;

/**
 * A block that the screen is too narrow for keeps a width of its own, from the page's left edge: the page's
 * picture is then wider than the page there, and the page lets that part scroll sideways (typeset/layout.js). An
 * equation of its own line keeps the width it has on one line (with room for its number); a table is never narrower
 * than 56pt for each column, or than it needs with every cell on one line. (Typst would print the equation over both
 * edges and its number, and a table's cells over each other.)
 */
const WIDE =
  `#let erga-wide(w, it) = layout(s => if w(s.width) > s.width + 0.5pt { context { let a = align.alignment; block(width: 100%, align(left, block(width: w(s.width), align(a, it)))) } } else { it });` +
  `#show math.equation.where(block: true): it => context { let n = measure(math.equation(math.display(it.body))).width + if it.numbering == none { 0pt } else { (6em).to-absolute() }; erga-wide(s => n, it) };` +
  `#show table: it => context { let n = measure(it).width; erga-wide(s => calc.min(n, calc.max(s, it.columns.len() * 56pt)), it) };`;

/**
 * The screen's shape, as one line before the file: its width, no page breaks, the ink of its theme. A paper with a
 * fill of its own (`filled`) keeps it, with Typst's own ink or the file's, and a margin inside the fill. The screen
 * has one column: a body that the file sets in columns (it holds the blocks' marks) is that body alone, and a figure
 * that floats to a page's top or bottom stays where the file has it. So each block's part of the picture is under
 * the block before it. (Columns inside one block stay columns. `columns` stays Typst's own element, for the file's
 * own set and show rules.)
 */
const SHAPE = (o, filled, wide) =>
  `#set page(width: ${o.w}pt, height: auto, margin: ${filled ? "12pt" : "(x: 3pt, y: 6pt)"}, fill: none);` +
  (filled ? "" : `#set text(fill: rgb("${o.ink}"));#set table(stroke: rgb("${o.ink}"));#set line(stroke: rgb("${o.ink}"));`) +
  `#let pagebreak(..args) = none;#let erga-mark(n) = [#metadata(n)<erga-b>];` +
  STAND_IN +
  (wide ? WIDE : "") +
  `#let erga-marked(c) = if c.func() == metadata { c.at("label", default: none) == <erga-b> } else if c.has("children") { c.children.any(erga-marked) } else if c.has("child") { erga-marked(c.child) } else { false };` +
  `#show columns: it => if erga-marked(it.body) { it.body } else { it };` +
  `#show figure: it => if it.placement == none { it } else { block(width: 100%, align(center, context if it.caption != none and it.caption.at("position", default: figure.caption.position) == top { it.caption; v(it.gap, weak: true); it.body } else { it.body; if it.caption != none { v(it.gap, weak: true); it.caption } })) }\n`;

/**
 * What the engine typesets for a screen: the line for the screen's shape, then the file as it is, without its own
 * page rules (`tokens`: Typst's reading of the file). With `marks`, each block also carries a mark that says where
 * it lands on the page, and a block that the screen is too narrow for keeps its width (WIDE). None of it is saved.
 * Answers { text, lineOf, paged, filled }: `lineOf(n)` is the file's own line (1 is the first) for Typst's line `n`
 * of that text (0 is the first: the line for the screen's shape); `paged`: the file has page rules of its own, which
 * only its pages follow; `filled`: one of them gives the page a fill, which the screen has too.
 */
function forScreen(text, blocks, o, tokens) {
  const { src, filled } = withoutPageRules(text, tokens);
  const lines = (s) => s.split("\n").length - 1;
  /** Typst's lines that only hold a mark. */
  const extra = [];
  let out = SHAPE(o, filled, o.marks),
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
    filled,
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
    if (/^unknown font family: /.test(message)) hint ||= fromFolder("the typeface's files");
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
 * The page for `src` on a screen: { svg, map, marked, problems, words, paged, filled }, or { problems } alone when the file does not
 * compile. `o`: the width in points (`w`) and the ink's colour (`ink`). `map` is [[block, y in points, page], …]:
 * where each block starts (a source that still makes more pages than one has them one under the other in the
 * picture: g.typst-page). If the marks themselves are what fails, the page comes without them (`marked` false), as
 * one block. `problems`: Typst's errors and warnings (problemsOf), with each picture whose file is not there, and the
 * text that no typeface has (lacking). `words`: how many words of prose the paper has (wordsIn), with the files that
 * it includes. `paged`, `filled`: as forScreen says them.
 */
async function typeset(src, blocks, o) {
  try {
    const named = await files.prefetch(src);
    const faceless = await typefaces(named, src);
    const tokens = await tokensOf(src);
    const shown = withoutMissing(src, tokens, files.gone);
    const lost = shown.missing.map(({ path, at }) => ({
      bad: true,
      message: "file not found",
      hint: gone(path.slice(1)),
      file: "main.typ",
      line: src.slice(0, at).split("\n").length,
    }));
    const screen = forScreen(shown.src, blocks, { ...o, marks: true }, tokens);
    let res = await compile(screen),
      marked = true;
    if (!res.vector) {
      // The messages of the file as it is, without the marks and the rules for wide blocks.
      const bare = await compile(forScreen(shown.src, blocks, { ...o, marks: false }, tokens));
      if (!bare.vector) return { problems: [...lost, ...bare.problems] };
      res = bare;
      marked = false;
    }
    const texts = await textsOf(src, tokens);
    // (Text that no typeface has, in each of the paper's files.)
    const lacks = texts.flatMap((t) => {
      const l = lacking(t.src, t.tokens, has);
      return l ? [lackingProblem(l, t.file.slice(1))] : [];
    });
    return {
      svg: clean(await T.svg({ vectorData: res.vector })),
      map: res.map,
      marked,
      problems: [...lost, ...res.problems, ...faceless, ...lacks],
      words: texts.reduce((n, t) => n + wordsIn(t.src, t.tokens), 0),
      keys: keysOf(
        texts.map((t) => t.src),
        [...named].filter((p) => /\.bib$/i.test(p)).map((p) => new TextDecoder().decode(files.bytes(p) ?? new Uint8Array()))
      ),
      paged: screen.paged,
      filled: screen.filled,
    };
  } catch (e) {
    return { problems: [{ ...NONE, message: String(e?.message || e).split("\n")[0] }] };
  }
}

/** The file's own lines, for Typst's lines of the file as it is. */
const own = (l) => l + 1;

/**
 * The paper's pages as its PDF has them, from the file as it is, with its own page rules (only a picture whose file
 * is not there has its stand-in, in a line before the file): { problems, sheets, svg }, or { problems } alone when
 * the file does not compile. `problems`: what the PDF would say (the screen's page has not the file's page rules: a
 * paper size that Typst does not know shows only here). `sheets`: each page's size in points, [[w, h], …]. `svg`:
 * the pages' picture, one page under the other (g.typst-page), when `picture` asks for it.
 */
async function pages(src, picture) {
  await typefaces(await files.prefetch(src), src);
  const shown = withoutMissing(src, await tokensOf(src), files.gone);
  const res = await compile({ text: `${STAND_IN}\n${shown.src}`, lineOf: (l) => l });
  if (!res.vector) return { problems: res.problems };
  const renderer = await T.getRenderer();
  return renderer.runWithSession(async (session) => {
    renderer.manipulateData({ renderSession: session, action: "reset", data: res.vector });
    return {
      problems: res.problems,
      sheets: session.retrievePagesInfo().map((p) => [p.width, p.height]),
      svg: picture ? clean(await renderer.renderSvg({ renderSession: session })) : "",
    };
  });
}

/** The file as a true PDF with pages (bytes), as `typst compile` makes it: nothing of the screen's shape is in it. */
async function pdf(src) {
  await typefaces(await files.prefetch(src), src);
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

/** A word: letters and digits, with a mark inside them ("don't", "1,240"); each character of Chinese or Japanese. */
const WORD = /[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}]|[\p{L}\p{N}]+(?:['’.,-][\p{L}\p{N}]+)*/gu;

/**
 * How many words of prose `src` has, as Typst reads it (`tokens`): its text, with headings, captions and cells. No
 * code, math, raw text or comment is a word, and no text that the file computes.
 */
export function wordsIn(src, tokens) {
  let n = 0,
    raw = 0;
  for (const [from, to, kind, mods] of tokens) {
    if (kind == "raw") raw = to;
    else if (kind == "text" && !(mods & 4) && from >= raw) n += src.slice(from, to).match(WORD)?.length || 0;
  }
  return n;
}

/** Each file that the paper includes, as Typst read it last: { text, tokens }. */
const counted = new Map();
/**
 * The paper's texts: its file `src` as Typst reads it (`tokens`), and each file of the folder that it includes
 * (`#include "…"`), and those that they include: [{ src, tokens, file }], `file` from the folder ("/chapter.typ").
 */
async function textsOf(src, tokens, file = MAIN, depth = 0) {
  const list = [{ src, tokens, file }];
  for (let i = 0; i < tokens.length && depth < 4; i++) {
    const name = tokens[after(src, tokens, i + 1)];
    if (tokens[i][2] != "keyword" || src.slice(tokens[i][0], tokens[i][1]) != "include" || name?.[2] != "string") continue;
    const path = pathOf(src.slice(name[0] + 1, name[1] - 1), file.replace(/[^/]*$/, "")),
      bytes = files.bytes(path);
    if (!bytes) continue;
    const text = new TextDecoder().decode(bytes);
    if (counted.get(path)?.text != text) counted.set(path, { text, tokens: await tokensOf(text) });
    list.push(...(await textsOf(text, counted.get(path).tokens, path, depth + 1)));
  }
  return list;
}

/**
 * What a reference can name in the paper (@name): the labels of its texts (<name>), then the keys of the entries of
 * its .bib files. Each one time.
 */
export function keysOf(texts, bibs) {
  const out = new Set();
  for (const t of texts) for (const m of t.matchAll(/<([A-Za-z_][\w:.-]*)>/g)) out.add(m[1]);
  for (const b of bibs)
    for (const m of b.matchAll(/^[ \t]*@(?!comment|string|preamble)\w+[ \t]*\{[ \t]*([^\s,{}]+)[ \t]*,/gim)) out.add(m[1]);
  return [...out];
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

const jobs = { load, colours, typeset, pages, pdf };
let queue = Promise.resolve();
self.onmessage = ({ data: { job, args } }) => {
  queue = queue.then(async () => {
    if (job == "changed") return files?.forget(args[0]);
    // (A file that can't be read any longer is not given: the folder asks for it.)
    if (job == "give")
      return args[1].arrayBuffer().then(
        (b) => files?.give(args[0], new Uint8Array(b)),
        () => {}
      );
    try {
      const result = await jobs[job](...args);
      self.postMessage({ result });
    } catch (e) {
      self.postMessage({ error: { message: e.message || String(e), line: e.line, hint: e.hint } });
    }
  });
};
