// engine.js: the Typst engine for a typeset page (../typeset.js). Link it before typeset.js:
//
//   <script type="module" src="/erga/typst/engine.js"></script>
//
// Every Erga server gives this folder out at that address. A plain server does too, if it holds the folder above as
// "erga". It is Typst itself as WebAssembly (typst.ts: typst.js, compiler.wasm.gz.N, renderer.wasm) with Typst's own
// typefaces (fonts/), all from this folder: nothing comes from another server. The compiler is 28 MB, so the folder
// holds it as gzip (11 MB), in three parts of 4 MB at most, and the browser joins and unpacks them while they
// arrive. No server needs to compress it, every host takes the files, and Erga's own view of a page for agents takes
// them too: it gives a page no file over 8 MB (worker/render.ts). NOTICE.md says where each file is from. A paper
// has other typefaces from font files of its own folder, which its source names (worker.js: typefaces).
//
// An engine is a plug for typeset.js: it puts itself in the list window.ergaEngines, and sends the event erga-engine
// on the window. Its parts are at the end of this file. In short, it gives typeset.js the page for a source and a
// width (typeset), where each block of the source is on that page (the `map` of typeset), the engine's messages (an
// `error`), the source's colours, and the paper as a PDF.

// Trap: only the document frame has Erga's connection to its files and offline cache. A fetch from a
// dedicated worker waits for a connection it never gets. Return each response on the worker's own reply port.
async function sendFile(port, { url, cache, ms }) {
  try {
    const res = await fetch(url, { cache, signal: AbortSignal.timeout(ms) });
    // Trap: read an answer that is no file to its end too. Unread, its request stays open and the browser keeps no
    // record of the ask: Erga would not say when the file comes (page-runtime/reader/page-files.ts).
    const body = await res.arrayBuffer();
    const bytes = res.ok ? body : null;
    port.postMessage({ status: res.status, bytes }, bytes ? [bytes] : []);
  } catch (e) {
    port.postMessage({ error: e.name });
  }
}

// The worker handles jobs in order, including file changes and PDF requests while a preview is running.
let worker, loading, failure;
const waiting = [];
function ask(job, ...args) {
  return new Promise((resolve, reject) => {
    if (failure) return reject(failure);
    worker.postMessage({ job, args });
    waiting.push({ resolve, reject });
  });
}

function load(root, progress) {
  if (loading) return loading;
  worker = new Worker(new URL("./worker.js", import.meta.url), { type: "module" });
  worker.onmessage = ({ data, ports }) => {
    if (ports.length) return sendFile(ports[0], data);
    if (data.progress != null) return progress?.(data.progress);
    const job = waiting.shift();
    if (data.error) job.reject(Object.assign(new Error(data.error.message), data.error));
    else job.resolve(data.result);
  };
  worker.onerror = (e) => {
    failure = new Error(e.message || "The Typst worker did not load");
    worker.terminate();
    for (const job of waiting.splice(0)) job.reject(failure);
  };
  return (loading = ask("load", root.href));
}

// ------------------------------------------------------------------ the source's blocks

const ITEM = /^(?:[-+]|\d+\.)(?:[ \t]+|$)/;
const KEYWORD = /^(?:let|set|show|import|include|if|for|while|context|return)\b/;
/** A line that only sets something, with no place on the page. (#include is not one: it brings content.) */
const RULE = /^#(?:set|let|show|import)\b/;

/**
 * The file's blocks: [{ from, to, item, one, rule }], each a heading, a paragraph, an equation, an item of a list or
 * a call with all its lines. A block ends at a blank line that is outside every bracket, equation and raw block.
 * `item`: the length of a list item's marker. `one`: a block of one line always (a heading). `rule`: a block that only
 * sets something (#set, #let…), with no place on the page.
 */
function split(src) {
  const blocks = [];
  const stack = [];
  let math = false,
    raw = "",
    cmt = false,
    cur = null,
    gap = false,
    pos = 0;
  const close = () => {
    if (cur) blocks.push(cur);
    cur = null;
  };
  const scan = (line) => {
    if (raw) {
      // (A raw block ends at its fence, also after text on the same line.)
      if (line.includes(raw)) raw = "";
      return;
    }
    let expr = false,
      codeLine = false;
    for (let i = 0; i < line.length; i++) {
      const c = line[i],
        top = stack[stack.length - 1],
        code = codeLine || (top && top != "[");
      if (cmt) {
        if (c == "*" && line[i + 1] == "/") (cmt = false), i++;
        continue;
      }
      if (c == "\\") {
        i++;
        expr = false;
        continue;
      }
      if (c == "/" && line[i + 1] == "/" && line[i - 1] != ":") return;
      if (c == "/" && line[i + 1] == "*") {
        cmt = true;
        i++;
        continue;
      }
      if (c == "`") {
        let n = 1;
        while (line[i + n] == "`") n++;
        const end = n == 2 ? i : line.indexOf("`".repeat(n), i + n);
        if (end < 0) {
          if (n >= 3) raw = "`".repeat(n);
          return;
        }
        i = end + n - 1;
        expr = false;
        continue;
      }
      if (c == '"' && (code || math)) {
        for (i++; i < line.length && line[i] != '"'; i++) if (line[i] == "\\") i++;
        continue;
      }
      if (c == "$") {
        math = !math;
        expr = false;
        continue;
      }
      if (math) continue;
      if (code) {
        if ("([{".includes(c)) stack.push(c);
        else if (")]}".includes(c)) {
          stack.pop();
          expr = true;
        }
        continue;
      }
      if (c == "#") {
        const word = /^[A-Za-z_][\w-]*/.exec(line.slice(i + 1))?.[0] || "";
        if (KEYWORD.test(word)) codeLine = true;
        else expr = true;
        i += word.length;
        continue;
      }
      if (expr) {
        if ("([{".includes(c)) {
          stack.push(c);
          expr = false;
          continue;
        }
        if (/[\w.-]/.test(c)) continue;
        expr = false;
      }
      if (c == "]" && top == "[") {
        stack.pop();
        expr = true;
      }
    }
  };
  for (const line of src.split("\n")) {
    const top = !stack.length && !math && !raw && !cmt;
    if (top && !line.trim()) gap = true;
    else {
      const item = top ? ITEM.exec(line) : null,
        head = top && /^=+\s/.test(line),
        more = /^\s/.test(line);
      const rule = top && RULE.test(line);
      // An item of a list goes on over a blank line while its lines are indented. Lines that only set something are a
      // block of their own, apart from the text before and after them.
      if (top && (item || head || cur?.one || (gap && !(cur?.item && more)) || (cur?.item && !more) || (cur && cur.rule != rule))) close();
      gap = false;
      cur ||= { from: pos, to: pos, item: item ? item[0].length : 0, one: head, rule };
      cur.to = pos + line.length;
    }
    scan(line);
    pos += line.length + 1;
  }
  close();
  return blocks;
}

/**
 * What Enter does at the end of a block of one line: the text that starts the next block. A list item starts the
 * next item, and an item with no text ends its list (`leave`).
 */
function next(text) {
  const item = ITEM.exec(text);
  if (!item) return { insert: "\n\n" };
  if (text.trim() == item[0].trim()) return { leave: true };
  return { insert: `\n${/\d/.test(item[0]) ? "+ " : item[0]}` };
}

/**
 * Whether Backspace at the start of the block `text` joins it to the block `up` before it, when one of them has
 * several lines: two paragraphs do. A call, an equation or raw text of several lines stays whole.
 */
const WHOLE = /^(?:#|\$|```)/;
const joins = (up, text) => !WHOLE.test(up) && !WHOLE.test(text);

/** Whether the place `at` of `text` is in raw text (between backticks), where a dollar sign is only itself. */
function literal(text, at) {
  let open = 0;
  for (let i = 0; i < at; i++) {
    if (text[i] != "`") continue;
    let n = 1;
    while (text[i + n] == "`") n++;
    // (Two backticks are raw text with nothing in it.)
    if (open) open = n >= open ? 0 : open;
    else if (n != 2) open = n;
    i += n - 1;
  }
  return open > 0;
}

/**
 * What ⌘B and ⌘I put around a selection that starts at `at` of `text`: nothing in raw text and in math, where a star
 * and an underscore are something else.
 */
function marks(text, at) {
  let math = false;
  for (let i = 0; i < at; i++) {
    if (text[i] == "\\") i++;
    else if (text[i] == "$" && !literal(text, i)) math = !math;
  }
  return math || literal(text, at) ? null : { b: "*", i: "_" };
}

/**
 * The reference that the caret at `at` of `text` is in the name of (@smi|): { from, word }, `from` where the name
 * starts. null elsewhere, and in raw text.
 */
function ref(text, at) {
  const m = /(?:^|[^\w@\\])@([\w:.-]*)$/.exec(text.slice(Math.max(0, at - 80), at));
  return m && !literal(text, at) ? { from: at - m[1].length, word: m[1] } : null;
}

/** The paper's title, from its source: what #set document(title: …) says, or its first heading; "" with neither. */
function title(src) {
  const set = /#set\s+document\([^)]*\btitle:\s*(?:"([^"]*)"|\[([^\]]*)\])/.exec(src);
  const head = /^=\s+(.+)$/m.exec(src);
  return (set ? set[1] || set[2] : head ? head[1].replace(/<[\w:.-]+>\s*$/, "").replace(/[*_`#$\\]/g, "") : "").trim();
}

/**
 * How the source names a file of the document (its path from the paper's folder) that a person dropped or pasted. An
 * image is a figure in a paragraph of its own: { kind, line, caret }, `caret` in the line, where its caption is typed.
 * A .bib file is the paper's bibliography: such a line at the text's end (`last`), or, in a paper that has one, the
 * source with the file beside the others there: { kind, src, caret }, `caret` after the file's name. Any other file
 * has no place: null. (A bibliography in a line that is a comment is none; one in code, with no "#", is not seen.)
 */
function names(src, path) {
  const name = `"${path.replace(/[\\"]/g, "\\$&")}"`;
  if (/\.(png|jpe?g|gif|svg)$/i.test(path)) {
    const line = `#figure(image(${name}), caption: [])`;
    return { kind: "figure", line, caret: line.length - 2 };
  }
  if (!/\.bib$/i.test(path)) return null;
  const has = [...src.matchAll(/#bibliography\(\s*(\(([^()]*?),?\s*\)|"(?:[^"\\]|\\.)*")/g)].find(
    (m) => !/(^|\n)[ \t]*\/\/[^\n]*$/.test(src.slice(0, m.index))
  );
  if (!has) return { kind: "bibliography", line: `#bibliography(${name})`, caret: 0, last: true };
  const list = `(${[has[2] ?? has[1], name].filter(Boolean).join(", ")})`,
    at = has.index + has[0].length - has[1].length;
  return { kind: "bibliography", src: src.slice(0, at) + list + src.slice(at + has[1].length), caret: at + list.length };
}

/**
 * The source without what `names` put there for the file (its upload was cancelled): { src, from, cut }, the place of
 * what left and how many characters shorter the source is. Null: it is not there as it was put (a caption was typed,
 * the line was changed), and stays the person's to take out.
 */
function unnames(src, path) {
  const how = names("", path);
  if (!how) return null;
  const whole = (line) => {
    const at = `\n${src}\n`.indexOf(`\n${line}\n`);
    if (at < 0) return null;
    const head = src.slice(0, at).replace(/\s+$/, ""),
      rest = src.slice(at + line.length).replace(/^\s+/, ""),
      out = head && rest ? `${head}\n\n${rest}` : head ? `${head}\n` : rest;
    return { src: out, from: head.length, cut: src.length - out.length };
  };
  if (how.kind == "figure") return whole(how.line);
  // (A bibliography of this file alone is its whole line; put beside others, the file leaves their list.)
  const name = how.line.slice("#bibliography(".length, -1),
    i = [`, ${name}`, `${name}, `].map((s) => src.indexOf(s)).find((i) => i >= 0 && /#bibliography\(\s*\([^()]*$/.test(src.slice(0, i)));
  if (i == null) return whole(how.line);
  return { src: src.slice(0, i) + src.slice(i + name.length + 2), from: i, cut: name.length + 2 };
}

/** A paper to start from: a title, sections, math, a table, and references to each. */
const sample = `#set document(title: "A sample paper")
#set page(numbering: "1")
#set heading(numbering: "1.")
#set math.equation(numbering: "(1)")
#set par(justify: true)

#align(center)[
  #text(17pt, weight: "bold")[A sample paper]

  Ada Example · Bo Sample \\
  Example University
]

*Abstract.* One paragraph that says what the paper found, in plain words.

= Introduction <intro>

Write a paragraph here. A reference to a section: see @method. Math sits in a line, $a^2 + b^2 = c^2$, or on its own:

$ sum_(k=1)^n k = (n(n+1)) / 2 $ <sum>

= Method <method>

@sum is the sum that @results uses. A list:

- a first point,
- a second point.

= Results <results>

#figure(
  table(
    columns: 3,
    [Run], [Time (s)], [Error],
    [1], [12.4], [0.03],
    [2], [11.9], [0.02],
  ),
  caption: [Two runs of the method.],
) <runs>

@runs has the numbers.
`;

/** The plug: what typeset.js knows of this engine. */
export const engine = {
  name: "Typst",
  /** What "Use sample paper" puts in a new paper. */
  sample,
  /** The files that it typesets. */
  files: /\.typ$/i,
  /** The endings of the folder's other files that its editor takes: a chapter (`#include "chapter.typ"`), a bibliography. */
  sources: [".typ", ".bib"],
  /** The characters for the row above a phone's keyboard. */
  keys: [..."$#_*()[]=^"],
  /** Typst's own pairs, beside brackets and quotes: the dollar signs of math. */
  pairs: { $: "$" },
  /** marks(text, at): what ⌘B and ⌘I put around a selection that starts there. */
  marks,
  /** ref(text, at): the reference that the caret is in the name of, for the list of what it can name. */
  ref,
  /** literal(text, at): whether that place is in raw text, where the engine's pairs are not kept. */
  literal,
  /** prose(text): whether a block is words alone (no code, math, raw text, name or comment): the browser checks its spelling. */
  prose: (text) => !/[#$`@<>\\]|\/[/*]/.test(text),
  /** What an empty block says. */
  hint: "Typst, for example  $ a^2 + b^2 = c^2 $",
  /**
   * load(root, progress): loads the engine one time. `progress` hears how much of it has come (0 to 1); and after,
   * in words, what a typeset waits for (a large typeface), "" when it has come.
   */
  load,
  /** split(src): the source's blocks, [{ from, to, item, one, rule }]. */
  split,
  /** next(text): what Enter does at the end of a block of one line. */
  next,
  /** joins(up, text): whether Backspace joins two blocks when one has several lines. */
  joins,
  /**
   * typeset(src, blocks, { w, ink }): the page for a screen, { svg, map, marked, problems, words }, or { problems }
   * alone when the file does not compile. A problem: { bad, message, hint, file, line }. `words`: the paper's count.
   */
  typeset: (...args) =>
    ask("typeset", ...args).catch((e) => ({ problems: [{ bad: true, message: e.message, hint: "", file: "main.typ", line: 0 }] })),
  /**
   * pages(src, picture): the paper's pages as its PDF has them, with the file's own page rules: { problems, sheets,
   * svg }, or { problems } alone. `sheets`: each page's size in points; `svg`: their picture, if `picture` asks for it.
   */
  pages: (src, picture) => ask("pages", src, picture).catch(() => ({ problems: [] })),
  /** pdf(src): the paper as a PDF's bytes; it throws an error with `message` and `line`. */
  pdf: (src) => ask("pdf", src),
  /** colours(src): [[from, to, classes], …]. */
  colours: (src) => ask("colours", src),
  /** title(src): the paper's title, or "". */
  title,
  /** Files of the document's folder changed ("/figure.png"): the next page has them anew. */
  changed(paths) {
    if (worker && !failure) worker.postMessage({ job: "changed", args: [paths] });
  },
  /** names(src, path): how the source names a file of the document that came by a drop or a paste. */
  names,
  /** unnames(src, path): the source without it, when the file's upload was cancelled. */
  unnames,
  /** A file's bytes ("/images/figure.png", a File), before the document has them: the next page shows it. */
  give(path, file) {
    if (worker && !failure) worker.postMessage({ job: "give", args: [path, file] });
  },
};

(window.ergaEngines ||= []).push(engine);
window.dispatchEvent(new Event("erga-engine"));
