// typeset.js: a typeset page and its editor: a paper whose source is a plain file beside the page.
//
// Link erga.css, an engine, and then this script. The page's own element names the file:
//
//   <link rel="stylesheet" href="/erga/erga.css">
//   <script type="module" src="/erga/typst/engine.js"></script>
//   <script type="module" src="/erga/typeset.js"></script>
//   <main data-typeset="main.typ"></main>
//
// Every Erga server gives these files out at those addresses. A plain server does too, if it holds this folder as
// "erga".
//
// The page fetches the file and the engine typesets it for this screen: one column with no page breaks, in the ink of
// the reader's theme. Someone who edits has four modes, in a glass bar at the bottom centre:
//   line    the typeset page; a click on a block opens that block's source under it
//   source  the whole file as text, in the engine's colours
//   side    the source and the page, side by side (a narrow window: the page over the source)
//   pages   the paper's own pages, as its PDF has them (typeset/pages.js)
// The bar counts the paper's pages and words, and gives the paper as a true PDF with pages, made in the browser. The
// mode is in the address (#mode=side).
//
// Who edits: in Erga, whoever has Erga's pencil on (ergaEditor.editing): each key is then an edit of the file itself.
// On any other server the page has a pencil of its own, and keeps the edits in the browser. Both: typeset/store.js.
// The page's editor is this one alone: it tells Erga so (ergaEditor.register), and Erga's text editor stays away.
//
// The engine is a plug. Its script puts it in the list window.ergaEngines and sends the event erga-engine on the
// window (typst/engine.js is one, and says what each part does):
//   files, name, hint, keys, pairs      which files it typesets, and what the editor shows for it
//   sources                             the folder's other files that its editor takes; plain text if not in `files`
//   load(root, progress)                loads it one time
//   split(src), next(text)              the source's blocks, and what Enter does at a block's end
//   typeset(src, blocks, { w, ink })    the page for a screen: { svg, map, marked, problems, words }, or { problems }
//   pages(src, picture)                 alone when the file does not compile; and the pages of the file's PDF
//   place(…), end(src), leave(…),       only if it needs them: its own kind of picture (typeset/layout.js), where
//   joins(up, text)                     the text ends (before the file's end), how Enter ends a list, and whether
//                                       Backspace joins two blocks when one has several lines
//   colours(src), title(src)            the source's colours, and the paper's title
//   pdf(src)                            the paper as a PDF's bytes
//   changed(paths)                      files of the folder changed
//   names(src, path), give(path, file)  only if it takes dropped files (typeset/files.js): how the source names a
//                                       file, and the file's bytes before the folder has them
// Nothing here knows Typst, and only typeset/layout.js knows the engine's picture.
//
// Trap: the page's top is under Erga's bars. Erga gives a page that defines window.ergaInset the whole window and
// says what its bars cover (--erga-inset-top…, shared/browser/top-room.ts): typeset.css keeps clear of that itself.

import { button, chooser, icons, keyRow, quiet } from "./controls.js";
import { together, topOf } from "./typeset/follow.js";
import { handsOf } from "./typeset/hands.js";
import { partsOf, place } from "./typeset/layout.js";
import { notesOf } from "./typeset/notes.js";
import { pagesFor } from "./typeset/pages.js";
import { problemsFor, sentence, words } from "./typeset/problems.js";
import { sightOf } from "./typeset/sight.js";
import { download, fileAsked, openFile, pdfExporter, pdfName } from "./typeset/store.js";
import { underZoom } from "./typeset/zoom.js";
import { blockAt, classesOf, diff, esc, lineStart, modeWord, numbered, paint, paragraphs, sum, versions } from "./typeset/text.js";

// (In Erga, for someone who may edit. Before the pencil: Erga then loads no text editor for this page.)
window.ergaEditor?.register();

/** Erga says what its bars cover (and again when that changes): the page draws itself for it. */
let insetHeard = null;
if (typeof window.ergaInset != "function") window.ergaInset = () => insetHeard?.();

/** Whether the page is in Erga's frame: Erga then says on <html> what its bars cover of the page. */
const inErgaFrame = () => getComputedStyle(document.documentElement).getPropertyValue("--erga-inset-top").trim() != "";

const here = new URL(".", import.meta.url);
const MODES = [
  { id: "line", label: "Line by line", icon: icons.line },
  { id: "source", label: "Source", icon: icons.source },
  { id: "side", label: "Side by side", icon: icons.side },
  { id: "pages", label: "Pages", icon: icons.pages },
];
/** Each mode's share of the window for the source's pane and the page's pane. */
const SHARE = { line: [0, 1], source: [1, 0], side: [0.5, 0.5], pages: [0, 1] };
/** How long the panes take to move (typeset.css), and a little more. */
const MOVE_MS = 560;

/** The engine that typesets `path`, once its script has run; an error if the page links none. */
function engineFor(path) {
  return new Promise((resolve, reject) => {
    const find = () => (window.ergaEngines || []).find((e) => e.files.test(path));
    const found = () => {
      const e = find();
      if (e) resolve(e);
      return !!e;
    };
    if (found()) return;
    window.addEventListener("erga-engine", found);
    const none = () => setTimeout(() => found() || reject(new Error(`This page links no engine for ${path}`)), 0);
    if (document.readyState == "complete") none();
    else window.addEventListener("load", none, { once: true });
  });
}

const TA = 'spellcheck="false" autocapitalize="off" autocomplete="off" autocorrect="off"';

async function mount(host) {
  const main = host.getAttribute("data-typeset"),
    mainUrl = new URL(main, document.baseURI),
    folder = new URL(".", mainUrl),
    hash = new URLSearchParams(location.hash.slice(1)),
    asked = hash.get("file");
  // Another file of the paper's folder is in the editor (#file=chapter.typ), one that the engine takes: the paper
  // is typeset from its own file all the same. (At another file the page loads anew, with every part for that file.)
  const other = asked ? fileAsked(folder, asked, (await engineFor(main).catch(() => null))?.sources) : null;
  window.addEventListener("hashchange", () => {
    if ((new URLSearchParams(location.hash.slice(1)).get("file") ?? "") != (asked ?? "")) location.reload();
  });
  const url = other || mainUrl,
    nameOf = (u) => decodeURIComponent(u.href.slice(folder.href.length)),
    path = other ? nameOf(other) : main,
    fileName = nameOf(url),
    /** The mode that a file opens in: one that is not the paper's own has no blocks on the page. */
    first = other ? "side" : "line",
    kinds = other ? MODES.filter((m) => m.id != "line") : MODES;
  const shadow = host.shadowRoot || host.attachShadow({ mode: "open" });
  const sheets = ["erga.css", "typeset.css"].map((f) =>
    Object.assign(document.createElement("link"), { rel: "stylesheet", href: new URL(f, here).href })
  );
  const styled = Promise.all(sheets.map((l) => new Promise((r) => (l.onload = l.onerror = r))));
  const root = document.createElement("div");
  root.className = "ts";
  root.hidden = true;
  root.innerHTML = `<div class="panes" data-mode="line">
  <section class="pane srcp off" aria-label="Source" inert><div class="scroll"><div class="col"><p class="fname">${esc(fileName)}</p><div class="code full"><pre class="hl" aria-hidden="true"></pre><textarea class="ta" ${TA} aria-label="${esc(fileName)}"></textarea></div></div></div></section>
  <section class="pane pagep" aria-label="Page"><div class="scroll"><div class="paper plain wait"><div class="master"></div><div class="blocks"></div></div><div class="sheets" hidden></div></div></section>
</div>
<div class="dock"><div class="news say erga-glass" role="status" aria-live="polite" hidden></div><div class="news draft erga-glass" hidden></div><div class="bar erga-glass erga-quiet" role="toolbar" aria-label="Paper" hidden></div></div>
<div class="keys"></div><div class="measure" aria-hidden="true"></div>`;
  shadow.append(...sheets, root);
  const q = (s) => root.querySelector(s);
  const panes = q(".panes"),
    srcPane = q(".srcp"),
    pagePane = q(".pagep"),
    srcScroll = q(".srcp .scroll"),
    pageScroll = q(".pagep .scroll"),
    paper = q(".paper"),
    master = q(".master"),
    blocksEl = q(".blocks"),
    fullHl = q(".code.full .hl"),
    fullTa = q(".code.full .ta"),
    dock = q(".dock"),
    newsEl = q(".news.say"),
    draftEl = q(".news.draft"),
    bar = q(".bar"),
    keysEl = q(".keys"),
    measure = q(".measure");

  const reduced = matchMedia("(prefers-reduced-motion: reduce)"),
    coarse = matchMedia("(pointer: coarse)"),
    scheme = matchMedia("(prefers-color-scheme: dark)");
  const dark = () => {
    const a = document.documentElement.getAttribute("data-theme");
    return a == "dark" || (a != "light" && scheme.matches);
  };
  /** Erga's editor, when this page is in Erga for someone who may edit: its pencil says whether someone edits. */
  const erga = () => window.ergaEditor;
  /** The page's own pencil: on a server that is not Erga. (In Erga, a person without Erga's pencil only reads.) */
  const ownPencil = () => !erga() && !inErgaFrame();
  const st = {
    editing: erga() ? !!erga().editing : ownPencil() && hash.has("edit"),
    mode: kinds.some((m) => m.id == hash.get("mode")) ? hash.get("mode") : first,
    src: "",
    /** The caret's place in the file, or -1 while nothing is open. */
    sel: -1,
  };
  /** The mode on the screen: someone who only reads has the page alone. */
  const mode = () => (st.editing ? st.mode : "line");
  /** Erga's zoom (typeset/zoom.js): the one column in the window, none side by side. */
  const zoom = underZoom(root, () => (mode() == "side" ? null : q({ line: ".paper", pages: ".sheets" }[mode()] || ".col")));
  /** The mode, and the page's own pencil, go in the address: a reload opens the same view. */
  function address() {
    const h = new URLSearchParams(location.hash.slice(1)),
      word = modeWord(
        h.get("mode"),
        kinds.map((m) => m.id),
        first,
        st.mode,
        !other
      );
    if (word == null) h.delete("mode");
    else h.set("mode", word);
    if (ownPencil() && st.editing) h.set("edit", "");
    else h.delete("edit");
    const text = h.toString().replace(/=(?=&|$)/g, "");
    if (text != location.hash.slice(1)) history.replaceState(history.state, "", text ? `#${text}` : location.pathname + location.search);
  }

  // In Erga, the comments are on the paper's own file (typeset/notes.js). (Before the first wait: Erga asks one time.)
  if (erga() && !asked) {
    const put = (from, to, text) =>
      commit(st.src.slice(0, from) + text + st.src.slice(to), st.sel < 0 ? -1 : from + text.length, false, true);
    const now = () => ({ ...shown, mode: mode(), ta: activeTa(), length: st.src.length, editing: st.editing, parts, put });
    erga().register({ comments: { file: main, ...notesOf(root, now) } });
  }

  let engine = null,
    status = "loading",
    failure = "",
    progress = 0,
    waits = "",
    store = null,
    hist = versions(),
    loaded = "",
    /** With another file in the editor: the paper's own file, its text, and the editor's text that the engine has. */
    ownStore = null,
    ownText = "",
    given = null,
    settled;
  const ready = new Promise((r) => (settled = r));

  // ---- the file's blocks, and the engine's colours for its text

  let blocks = [],
    blocksOf = null,
    /** Each block's part of the picture, as the page was drawn last. */
    parts = [];
  /** The source that is typeset: the paper's own file. */
  const paperSrc = () => (other ? ownText : st.src);
  /** The engine for the editor's text: none for a file that it does not typeset (a .bib file), which is plain text. */
  const forText = () => (engine?.files.test(path) ? engine : null);
  const parse = () => {
    if (blocksOf != st.src) (blocks = engine ? engine.split(st.src) : paragraphs(st.src)), (blocksOf = st.src);
    return blocks;
  };
  /** In the line mode, the caret can be in an empty place between two blocks: a new block there, with no text yet. */
  function view() {
    const list = parse();
    const open = blockAt(list, st.sel);
    if (mode() != "line" || st.sel < 0 || open >= 0) return { list, open: mode() == "line" ? open : -1, at: open };
    const i = list.findIndex((b) => b.from > st.sel);
    const k = i < 0 ? list.length : i;
    return { list: [...list.slice(0, k), { from: st.sel, to: st.sel, item: 0, empty: true }, ...list.slice(k)], open: k, at: k };
  }
  /** The page's blocks: the editor's own; with another file in the editor, the paper's, which no click opens. */
  let pageOf = null,
    pageList = [];
  function pageView() {
    if (!other) return shown;
    if (pageOf != ownText || !pageList.length) (pageList = engine ? engine.split(ownText) : paragraphs(ownText)), (pageOf = ownText);
    return { list: pageList, open: -1, at: -1 };
  }
  let tokens = [],
    tokensOf = "";

  // ---- typesetting: the newest source goes to the engine; its picture and each block's place come back

  let busy = false,
    done = "",
    layout = null,
    lastW = 0,
    lastMs = 0,
    lastKeyAt = 0,
    // What a reference can name in the paper: its labels and its citations' keys, as the engine said them last.
    refs = [],
    pumpTimer = 0,
    moving = false;

  /** CSS pixels for one of the engine's points: 11pt text is 16.5px in a wide window, 16px in a narrow one. */
  const scale = () => (root.classList.contains("tall") ? 16 / 11 : 1.5);
  const width = () => {
    const w = paper.clientWidth;
    if (w > 120) lastW = Math.round((w / scale()) * 10) / 10;
    return lastW || 400;
  };
  const ink = () => {
    const c = getComputedStyle(root).getPropertyValue("--ts-ink").trim();
    return /^#[0-9a-f]{6}$/i.test(c) ? c : dark() ? "#dcdce2" : "#1c1c1f";
  };

  async function pump() {
    if (busy || pumpTimer || status != "ready") return;
    const j = { src: paperSrc(), text: st.src, blocks: other ? pageView().list : parse(), o: { w: width(), ink: ink() } },
      key = `${j.o.w}|${j.o.ink}|${j.src}${other ? `|${j.text}` : ""}`;
    if (key == done || (moving && lastMs > 24 && layout)) return;
    done = key;
    busy = true;
    const t0 = performance.now();
    // (The engine has the editor's file as it is typed, before the folder does.)
    if (other && given != j.text) {
      engine.give(`/${path}`, new Blob([(given = j.text)]));
      pages.stale();
    }
    try {
      if (tokensOf != j.text) {
        tokens = (await forText()?.colours(j.text)) ?? [];
        tokensOf = j.text;
      }
    } catch {}
    let job = j;
    const res = await engine.typeset(j.src, j.blocks, j.o);
    let picture = res;
    // The source doesn't compile: the page keeps the last version that worked, typeset for the window as it is now.
    if (!res.svg && layout && layout.src != j.src && (layout.w != j.o.w || layout.ink != j.o.ink)) {
      job = { src: layout.src, blocks: engine.split(layout.src), o: j.o };
      picture = await engine.typeset(job.src, job.blocks, job.o);
    }
    busy = false;
    // A later edit or a changed figure superseded the worker's answer.
    if (st.src != j.text || done != key || pumpTimer) {
      done = "";
      return pump();
    }
    if (picture.svg) layout = (engine.place ?? place)(measure, master, picture, job, titleOf(), layout) || layout;
    lastMs = performance.now() - t0;
    if (res.svg) pages.words(res.words);
    if (res.keys) refs = res.keys;
    problems.heard(res, () => pages.proof(j.src), j.text);
    draw();
    if (res.svg) keepInView();
    void pump();
  }

  /** The paper's name: its own title, else the page's, else its file's. */
  const pageTitle = document.title;
  const titleOf = () => engine?.title?.(paperSrc()) || pageTitle || nameOf(mainUrl).replace(/\.[^.]+$/, "");
  // (The file in its document, for Erga: its address starts with what Erga's pages have before a document's files.)
  const prefix = window.__ergaReader?.config.prefix || "/",
    docDir = decodeURIComponent(folder.pathname.slice(prefix.length)),
    docPath = docDir + fileName;
  /** What the engine says is wrong (typeset/problems.js), and the problems of each block on the screen. */
  const problems = problemsFor({
    name: fileName,
    path: docPath,
    dir: docDir,
    url: mainUrl,
    editing: () => st.editing,
    // (The pages have no source: its line shows in the paper.)
    show: (p) => (mode() == "pages" && setMode(first), go(lineStart(st.src, p.line))),
    changed: () => (draw(), keepInView()),
  });
  let wrong = new Map();
  /** The window goes to where `y` of it is at the top of the part in sight: a link to a place in the paper. */
  const glide = (y) => window.scrollBy({ top: y - sight(pageScroll).top - 12, behavior: reduced.matches ? "auto" : "smooth" });
  /** The paper's own pages, and the bar's counts (typeset/pages.js). */
  const count = Object.assign(document.createElement("span"), { className: "count" });
  const pages = pagesFor({
    el: q(".sheets"),
    beside: paper,
    count,
    engine: () => engine,
    whole: () => !split(),
    glide,
  });

  // ---- drawing

  let structure = "",
    shown = { list: [], open: -1, at: -1 },
    dressed = "",
    /** The person put the caret somewhere: the box there takes the focus. */
    grab = false,
    /** An empty block came with the last change: the file before it (`before`) and with it (`after`). */
    emptied = null,
    composing = false;

  const activeTa = () => (shadow.activeElement?.classList?.contains("ta") ? shadow.activeElement : null);
  const taOf = () => (mode() == "line" ? blocksEl.querySelector(".ta") : fullTa);
  /** The caret goes where the state says, in the box that is on the screen. */
  function focusCaret(place) {
    const ta = taOf();
    if (!ta || st.sel < 0) return;
    const off = mode() == "line" ? st.sel - (shown.list[shown.open]?.from ?? 0) : st.sel;
    if (shadow.activeElement != ta) ta.focus({ preventScroll: true });
    if (place) ta.setSelectionRange(off, off);
  }
  /** An element's HTML, written only when it changes. */
  const put = (el, html) => {
    if (el.shownHtml == html) return;
    el.shownHtml = html;
    el.innerHTML = html;
  };

  function build() {
    const v = pageView();
    const box = `<div class="code"><pre class="hl" aria-hidden="true"></pre><textarea class="ta" rows="1" ${TA} aria-label="This block's source" placeholder="${esc(engine?.hint || "")}"></textarea></div>`;
    blocksEl.innerHTML =
      v.list
        .map(
          (b, i) =>
            `<div class="blk${b.rule ? " rule" : ""}" data-i="${i}"${st.editing && !other && i != v.open && !b.rule ? ' role="button" tabindex="0"' : ""}><div class="plainb"></div><div class="piece" aria-hidden="true" hidden></div>${i == v.open ? `<div class="strip">${box}<p class="err" role="status" hidden></p></div>` : ""}</div>`
        )
        .join("") + `<div class="tail"></div>`;
  }

  /** The bar's buttons, for who is here: a reader, the page's own editor, or Erga's. */
  function dress() {
    const own = ownPencil(),
      small = root.classList.contains("tall");
    const key = `${st.editing}|${own}|${small}|${!!store}`;
    if (key == dressed) return;
    dressed = key;
    const sep = Object.assign(document.createElement("span"), { className: "erga-sep", ariaHidden: "true" });
    bar.replaceChildren(
      ...(st.editing ? [modes.el, count, ...(own ? [sep, pdfBtn.el, doneBtn.el] : [])] : own ? [editBtn.el, pdfBtn.el] : [])
    );
    modes.compact(small);
    pdfBtn.label(small && st.editing ? "" : "PDF");
    doneBtn.label(small ? "" : "Done");
    bar.hidden = !store || (!st.editing && !own);
  }

  function draw() {
    // (Not before the page has its styles: nothing is measured then.)
    if (root.hidden) return;
    const m = mode(),
      v = (shown = view()),
      src = st.src,
      pv = pageView(),
      psrc = paperSrc();
    const key = `${pv.list.length}|${pv.open}|${m}|${st.editing}|${pv.list.map((b) => (b.rule ? 1 : 0)).join("")}`;
    const rebuilt = key != structure && !composing,
      typing = !!activeTa();
    if (rebuilt) {
      structure = key;
      build();
    }
    root.classList.toggle("editing", st.editing);
    root.classList.toggle("dark", dark());
    root.classList.toggle("framed", inErgaFrame());
    // (The tab has the paper's title. Not in Erga, where the page's title is the document's own.)
    if (ownPencil() && document.title != titleOf()) document.title = titleOf();
    paper.classList.toggle("plain", !layout);
    if (panes.dataset.mode != m) doors(panes.dataset.mode, m);
    panes.dataset.mode = m;
    pages.show(m == "pages", status == "ready" ? psrc : null);
    zoom.column();
    [srcPane, pagePane].forEach((el, i) => {
      el.classList.toggle("off", !SHARE[m][i]);
      el.toggleAttribute("inert", !SHARE[m][i]);
    });
    dress();

    const cls = classesOf(tokens, tokensOf, src),
      real = v.list.filter((b) => !b.empty);
    // The whole file, block by block, where it is in sight.
    if (SHARE[m][0] || moving) {
      const here = m == "line" ? -1 : blockAt(real, st.sel);
      let html = "",
        pos = 0,
        marked = false;
      // (A mark where the caret is, one time: what keeps the caret in sight looks for it.)
      const part = (from, to, last) => {
        if (marked || st.sel < from || st.sel > to || (st.sel == to && !last)) return paint(src, cls, from, to);
        marked = true;
        return `${paint(src, cls, from, st.sel)}<i class="mk"></i>${paint(src, cls, st.sel, to)}`;
      };
      real.forEach((b, i) => {
        html += `${part(pos, b.from, false)}<span class="sb${i == here ? " at" : ""}" data-i="${i}">${part(b.from, b.to, true)}</span>`;
        pos = b.to;
      });
      put(fullHl, `${numbered(html + part(pos, src.length, true))}\u200b`);
      if (fullTa.value != src && !composing) fullTa.value = src;
    }

    // The page, block by block.
    const part = (parts = partsOf(
      layout,
      pv.list.filter((b) => !b.empty).map((b) => psrc.slice(b.from, b.to)),
      psrc
    ));
    let k = 0;
    wrong = other ? new Map() : problems.by(src, v.list);
    [...blocksEl.querySelectorAll(".blk")].forEach((el, i) => {
      const b = pv.list[i];
      if (!b) return;
      const text = psrc.slice(b.from, b.to);
      const p = el.querySelector(".plainb");
      if (p.textContent != text) p.textContent = text;
      el.classList.toggle("at", i == pv.at && st.sel >= 0 && st.editing);
      el.classList.toggle("rule", !!b.rule);
      const mine = wrong.get(i),
        is = !mine ? "" : mine.some((p) => p.bad) ? "bad" : "warn";
      if ((el.dataset.is || "") != is) el.dataset.is = is;
      if (st.editing && !other && i != v.open) el.setAttribute("aria-label", `Edit: ${text.slice(0, 80) || "an empty block"}`);
      const pic = el.querySelector(".piece");
      const [y0, y1] = b.empty ? [0, 0] : part[k++] || [0, 0];
      const h = y1 - y0;
      pic.toggleAttribute("hidden", h < 0.5);
      el.classList.toggle("none", h < 0.5 && i != pv.open);
      if (h >= 0.5) layout.draw(pic, y0, y1);
      if (i != pv.open) return;
      // (A mark where the caret is: what keeps the caret in sight looks for it.)
      const mk = st.sel >= b.from && st.sel <= b.to ? st.sel : b.to;
      put(el.querySelector(".hl"), `${paint(src, cls, b.from, mk)}<i class="mk"></i>${paint(src, cls, mk, b.to)}\u200b`);
      const ta = el.querySelector(".ta");
      if (ta && ta.value != text && !composing) ta.value = text;
      // (The browser checks the spelling of a block that is words alone.)
      const plain = !!engine?.prose?.(text);
      if (ta && ta.spellcheck != plain) ta.spellcheck = plain;
      const err = el.querySelector(".err");
      const say = (mine || []).map((p) => words(p, fileName, text.includes("\n"))).join("\n");
      if (err.hidden != !mine) err.hidden = !mine;
      if (err.textContent != say) err.textContent = say;
    });

    if (st.editing && (grab || (typing && rebuilt))) focusCaret(true);
    grab = false;
    keys.kbon();
    news();
    void pump();
    if (erga()) window.dispatchEvent(new Event("ergaplaced"));
  }

  /**
   * A change of mode in a wide window. A pane that stays on the screen follows its new width, and its lines move with
   * it. A pane that comes in has the width it will have, and one that goes out keeps the width it had: like a door.
   */
  function doors(was, will) {
    if (!root.classList.contains("split")) return;
    const W = panes.clientWidth;
    [srcScroll, pageScroll].forEach((el, i) => {
      const a = SHARE[was]?.[i] ?? 0,
        b = SHARE[will][i];
      el.style.width = !root.classList.contains("wide") || (a && b) ? "" : `${b ? b * W : el.offsetWidth}px`;
    });
  }

  // ---- the panes: one in the window's own scroll, or both side by side

  let settleTimer = 0;
  const split = () => root.classList.contains("split");
  const scrollerOf = (m) => (m == "source" ? srcScroll : pageScroll);
  /** Both panes fill the window, each with its own scroll; the pane in sight keeps its place. */
  function enterSplit(was) {
    if (split()) return;
    const y = window.scrollY;
    root.classList.add("split");
    scrollerOf(was).scrollTop = y;
    void panes.offsetWidth;
  }
  /** Back to one pane in the window's own scroll, at the same place. */
  function leaveSplit() {
    if (!split()) return;
    const y = scrollerOf(mode()).scrollTop;
    root.classList.remove("split");
    for (const el of [srcScroll, pageScroll]) el.style.width = "";
    window.scrollTo(0, y);
  }
  function settle() {
    moving = false;
    if (mode() != "side") leaveSplit();
    else for (const el of [srcScroll, pageScroll]) el.style.width = "";
    void pump();
    keepInView();
    zoom.column();
  }
  /** The window's part that a pane's text can use (typeset/sight.js). */
  const sight = sightOf(root, dock, split, () => keepInView());
  dock.addEventListener("transitionend", () => keepInView());
  together([srcScroll, pageScroll], () => mode() == "side" && split() && !moving && !other, sight);
  /** The first block in sight in a pane (its index), or -1. */
  function topBlock(m) {
    const scroller = scrollerOf(m);
    return Number(topOf(scroller, m == "source" ? ".sb" : ".blk", sight(scroller).top)?.dataset.i ?? -1);
  }
  /** A pane shows the block `i` at the top of what is in sight. */
  function showBlock(m, i) {
    for (const mm of m == "side" ? ["source", "line"] : [m]) {
      const scroller = scrollerOf(mm);
      const el = scroller.querySelector(`${mm == "source" ? ".sb" : ".blk"}[data-i="${i}"]`);
      if (!el?.offsetParent) continue;
      const by = el.getBoundingClientRect().top - sight(scroller).top;
      if (split()) scroller.scrollTop += by;
      else window.scrollBy(0, by);
    }
  }
  /** The panes go from the mode `was` to the mode that the state has now. */
  function shift(was) {
    const now = mode();
    if (was == now) return draw();
    const k = st.sel < 0 && !other ? topBlock(was) : -1,
      // (Line by line and Source take turns at once, where they end: the doors were slow on a long paper.)
      doors = was == "side" || now == "side";
    if (doors) enterSplit(was);
    moving = true;
    draw();
    // (While a pane changes its width, the page is typeset again at each frame: its lines follow the pane.)
    const follow = () => moving && (void pump(), requestAnimationFrame(follow));
    if (doors) requestAnimationFrame(follow);
    if (k >= 0) showBlock(now, k);
    clearTimeout(settleTimer);
    if (doors) settleTimer = setTimeout(settle, reduced.matches ? 0 : MOVE_MS);
    keepInView();
    if (!doors) settle();
  }

  /** What the caret is in stays in sight: the open block on the page, and the caret's line in the source. */
  function keepInView() {
    if (st.sel < 0 || !st.editing || mode() == "pages") return;
    const m = mode(),
      // (At a key the page moves at once: a smooth move that each key starts again never arrives.)
      typing = performance.now() - lastKeyAt < 400;
    const show = (scroller, el, also) => {
      if (!el) return;
      const r = el.getBoundingClientRect(),
        { top, bottom } = sight(scroller),
        // (An open block's message stays in sight with the caret's line, when both fit.)
        under = also && !also.hidden ? also.getBoundingClientRect().bottom : 0,
        low = under - r.top <= bottom - top ? Math.max(under, r.bottom) : r.bottom;
      const by = low > bottom ? Math.min(low - bottom, r.top - top) : r.top < top ? r.top - top : 0;
      if (Math.abs(by) > 1)
        (split() ? scroller : window).scrollBy({ top: by, behavior: reduced.matches || moving || typing ? "auto" : "smooth" });
      // (In Source, with the line's number in the margin before it.)
      if (el.matches(".mk")) zoom.across(el, scroller == srcScroll ? parseFloat(getComputedStyle(fullHl).paddingLeft) : 0);
    };
    // (An open block: the caret's line in its source, which can be far under a tall block's picture.)
    if (m != "source")
      show(pageScroll, blocksEl.querySelector(".strip .mk") || blocksEl.querySelector(".blk.at"), blocksEl.querySelector(".strip .err"));
    if (m != "line") show(srcScroll, fullHl.querySelector(".mk") || fullHl.querySelector(".sb.at"));
  }

  // ---- changes

  /** The file gets the text `src`, with the caret at `sel`. `typed`: a key, which joins the keys before it for undo. */
  function commit(src, sel, typed = true, hold = false) {
    const before = st.src;
    if (src != st.src) {
      const d = diff(st.src, src, sel);
      // (A new line starts a step of its own for undo.)
      if (d.insert.includes("\n")) typed = false;
      st.src = src;
      store.write(src, d);
      lastKeyAt = performance.now();
      clearTimeout(pumpTimer);
      pumpTimer = setTimeout(() => {
        pumpTimer = 0;
        void pump();
      }, 150);
      quietly.typed();
      // In Erga, its own bars go quiet with this one: the page says what Erga's editor says of an edit in its text.
      // (Erga's view of a page for agents has no window around the page.)
      if (erga()?.editing && window.parent != window) window.parent?.postMessage({ type: "erga-activity", kind: "edit" }, "*");
    }
    hist.push(before, src, sel, typed);
    st.sel = sel;
    grab = !hold;
    draw();
    // An empty block that came with blank lines alone (Enter, a click under the last block): the file before it.
    if (before != src) {
      const d = diff(before, src),
        blank = !/\S/.test(d.insert + before.slice(d.from, d.to));
      emptied = blank && shown.list[shown.open]?.empty ? { before: emptied?.after == before ? emptied.before : before, after: src } : null;
    }
    keepInView();
  }
  const moveTo = (at) => {
    st.sel = at;
    grab = true;
    draw();
    keepInView();
  };
  /** The caret goes to `at`. An empty block that it leaves goes first, with its blank lines. */
  function go(at) {
    const t = withoutEmpty();
    if (!t) return moveTo(at);
    commit(t.src, at >= t.z ? at + t.delta : at, false);
  }
  /** Someone leaves the blocks (another mode, the pencil off): an empty block goes, with its blank lines. */
  function leaveEmpty() {
    const t = withoutEmpty();
    if (t) commit(t.src, -1, false);
  }
  /**
   * An empty block that someone leaves goes, with the blank lines that came with it: { src, z, delta } is the file
   * without it (`z`: where the blank lines ended; `delta`: how far the text after them moves), or null.
   */
  function withoutEmpty() {
    if (mode() != "line" || !shown.list[shown.open]?.empty) return null;
    // (The file as it was before the empty block came, when nothing was typed since.)
    if (emptied?.after == st.src) {
      const d = diff(st.src, emptied.before);
      return { src: emptied.before, z: d.to, delta: emptied.before.length - st.src.length };
    }
    let a = st.sel,
      z = st.sel;
    while (a > 0 && /\s/.test(st.src[a - 1])) a--;
    while (z < st.src.length && /\s/.test(st.src[z])) z++;
    let src = st.src.slice(0, a) + (!a ? "" : z >= st.src.length ? "\n" : "\n\n") + st.src.slice(z);
    // (The file's own last line end stays as it came.)
    if (src.trimEnd() == loaded.trimEnd()) src = loaded;
    return src == st.src ? null : { src, z, delta: src.length - st.src.length };
  }
  /** The open block closes. `back`: the focus goes to the block itself (a close by a key), for the next key. */
  function close(back = false) {
    const i = mode() == "line" ? shown.open : -1;
    activeTa()?.blur();
    const t = withoutEmpty();
    if (t) commit(t.src, -1, false);
    else {
      st.sel = -1;
      draw();
    }
    if (back === true && i >= 0)
      (blocksEl.querySelector(`.blk[data-i="${i}"]`) || blocksEl.querySelector(`.blk[data-i="${i - 1}"]`))?.focus({ preventScroll: true });
  }
  /** A step of undo or redo: the replacement `d` of the person's own characters. The caret goes to its place. */
  function stepBack(d) {
    if (!d) return;
    st.src = st.src.slice(0, d.from) + d.insert + st.src.slice(d.to);
    store.write(st.src, d);
    st.sel = d.from + d.insert.length;
    grab = true;
    draw();
    keepInView();
  }
  const undo = () => stepBack(hist.undo());
  const redo = () => stepBack(hist.redo());
  /**
   * Someone else changed the file (Erga): the page follows. The caret and the selection stay with their text, and
   * the person's own steps for undo stay theirs.
   */
  function remote(text, changes) {
    if (text == st.src) return;
    // (A word that a keyboard still composes ends here: the box takes the file's new text.)
    composing = false;
    // The change as replacements, each in the text after the ones before it. Erga says them; with none said (or
    // some that do not give this text), it is the one replacement between the two texts.
    const made = (changes || []).reduce((t, c) => t.slice(0, c.from) + c.insert + t.slice(c.to), st.src);
    const list = changes && made == text ? changes : [diff(st.src, text)];
    /** A place in the file, after one replacement: after it, moved with the text; in it, as near as it can stay. */
    const moved = (at, d) =>
      at > d.to ? at + d.insert.length - (d.to - d.from) : Math.min(at, Math.max(d.from, d.from + d.insert.length - (d.to - at)));
    const after = (at) => list.reduce(moved, at);
    const start = (ta) => (ta == fullTa ? 0 : (shown.list[shown.open]?.from ?? 0));
    const ta = activeTa();
    let sel = ta
      ? [ta.selectionStart, ta.selectionEnd].map((at) => after(start(ta) + at))
      : st.sel < 0
        ? null
        : [after(st.sel), after(st.sel)];
    const line = mode() == "line";
    st.src = text;
    // (Line by line, the caret stays in a block with a place: at the end of the one before, when its own is gone.)
    const at = sel && parse()[blockAt(parse(), sel[0])];
    if (sel && line && (!at || at.rule)) {
      const real = parse().filter((b) => !b.rule),
        to = (real.findLast((b) => b.to <= sel[0]) || real[0])?.to;
      sel = to == null ? null : [to, to];
    }
    st.sel = sel ? sel[0] : -1;
    list.forEach(hist.remote);
    draw();
    // (The box has the file's new text: its selection goes back where it was.)
    const now = activeTa();
    if (now && sel) now.setSelectionRange(Math.max(0, sel[0] - start(now)), Math.max(0, sel[1] - start(now)));
  }

  function setMode(next) {
    if (next == st.mode) return;
    leaveEmpty();
    const was = mode();
    st.mode = next;
    // (The pages take no caret.)
    if (next == "pages") activeTa()?.blur(), (st.sel = -1);
    modes.set(next);
    address();
    quietly.wake();
    grab = st.sel >= 0;
    shift(was);
  }
  function setEditing(on) {
    if (on == st.editing) return;
    leaveEmpty();
    const was = mode();
    if (!on) {
      activeTa()?.blur();
      st.sel = -1;
    }
    st.editing = on;
    // (The bar's count of pages: someone who only read had no use for it.)
    if (on && status == "ready") void pages.proof(paperSrc());
    address();
    quietly.wake();
    shift(was);
  }

  // ---- the bar, and its news

  const quietly = quiet([bar], root);
  const modes = chooser({ name: "How to edit", choices: kinds, value: st.mode, on: setMode });
  const pdfBtn = button({ icon: icons.download, label: "PDF", name: "Download PDF", on: () => savePdf() });
  const editBtn = button({ icon: icons.pencil, label: "Edit", name: "Edit this paper", on: () => setEditing(true) });
  const doneBtn = button({ icon: icons.check, label: "Done", name: "Stop editing", on: () => setEditing(false) });

  let toast = null,
    toastTimer = 0,
    newsKey = "",
    /** The file's text on its server, after someone changed it there while this browser has edits of its own. */
    theirs = null;
  /** A line that goes by itself after a moment: what a button did. `acts`: [[label, what it does], …]. */
  function say(text, bad = false, acts = []) {
    toast = { text, bad, acts };
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toast = null;
      news();
    }, 7000);
    news();
  }
  const endToast = () => {
    clearTimeout(toastTimer);
    toast = null;
  };
  function news() {
    const said = problems.say((mode() == "line" && wrong.get(shown.open)) || [], !!layout, root.classList.contains("kbon"));
    // (Someone who reads has no source in the paper's place: the paper says what it waits for, until they ask for it.)
    const stuck = status == "failed" || (done && !busy);
    paper.dataset.state = stuck
      ? "This paper is not typeset."
      : `Typesetting the paper…${progress < 1 ? ` ${Math.round(progress * 100)}%` : ""}`;
    let item = toast
      ? toast
      : status == "failed"
        ? { text: failure, bad: true, acts: [["Try again", () => location.reload()]] }
        : theirs != null
          ? {
              text: `${fileName} changed on the server.`,
              acts: [
                ["Show it", () => (commit(theirs, -1, false), (theirs = null), news())],
                ["Keep my edits", () => ((theirs = null), news())],
              ],
            }
          : store?.older() != null
            ? {
                text: `${fileName} changed on the server. Your edits in this browser are of the older file.`,
                acts: [
                  ["Use my edits", () => commit(store.forget(), -1, false)],
                  ["Drop them", () => store.forget()],
                ],
              }
            : (waits && { text: waits }) ||
              said ||
              (status == "loading" && st.editing && !paper.classList.contains("wait")
                ? { text: `Loading ${engine?.name || "the engine"}… ${Math.round(progress * 100)}%` }
                : // (A new paper, as its template made it, <main data-new="…">: its two starts.)
                  st.editing && !other && engine?.sample && sum(st.src) == host.dataset.new
                  ? {
                      text: "A new paper.",
                      acts: [
                        ["Start blank", () => (commit("", 0, false), focusCaret())],
                        ["Use sample paper", () => commit(engine.sample, -1, false)],
                      ],
                    }
                  : null);
    if (item && item != toast && stuck && !layout && !st.editing && st.src && !root.classList.contains("raw"))
      item = { ...item, acts: [...(item.acts || []), ["Show source", () => root.classList.add("raw")]] };
    const key = item ? `${item.text}|${(item.acts || []).map((a) => a[0])}` : "";
    if (key != newsKey) {
      newsKey = key;
      newsEl.hidden = !item;
      newsEl.classList.toggle("bad", !!item?.bad);
      newsEl.textContent = item?.text || "";
      for (const [label, on] of item?.acts || []) {
        const b = Object.assign(document.createElement("button"), { type: "button", className: "act", textContent: label });
        // (The press leaves a caret in its box: on a phone the line would move from under the finger.)
        b.addEventListener("mousedown", (e) => activeTa() && e.preventDefault());
        b.addEventListener("click", (e) => {
          // (The click ends here: the button goes with its line, and is no click beside the open block.)
          e.stopPropagation();
          if (item == toast) endToast();
          on();
          news();
        });
        newsEl.append(" ", b);
      }
    }
    const draft = st.editing && store?.home == "browser" && store.changed();
    // (Only when it changes: hidden again, the line is styled again, at each draw.)
    if (draftEl.hidden != !draft) draftEl.hidden = !draft;
    if (draft) {
      const small = root.classList.contains("tall");
      const kept = !store.kept()
        ? "This browser could not keep the edits: save the file before you leave."
        : small
          ? "Kept in this browser only."
          : "Edits are kept in this browser only.";
      const save = `Download${small ? "" : ` ${fileName}`}`;
      const [k, a] = [draftEl.querySelector(".kept"), draftEl.querySelector('[data-act="save"]')];
      if (k.textContent != kept) k.textContent = kept;
      if (a.textContent != save) a.textContent = save;
    }
    pdfBtn.el.disabled = status != "ready";
  }
  // Edits that have no file to go to stay in this browser: the page says so, and gives the edited file.
  draftEl.innerHTML = `<span><i class="dot"></i><span class="kept"></span></span><button type="button" class="act" data-act="save"></button><button type="button" class="act" data-act="discard">Discard</button>`;
  draftEl.addEventListener("click", (e) => {
    const act = e.target.closest("[data-act]")?.dataset.act;
    if (act == "save") {
      download(fileName, st.src, "text/plain");
      say(`Downloaded ${fileName}. Put it in the paper's folder.`);
    } else if (act == "discard") {
      commit(store.discard(), -1, false);
      say("Back to the saved file.", false, [["Undo", undo]]);
    }
  });

  const savePdf = pdfExporter({
    ready,
    button: pdfBtn.el,
    say,
    compile: async () => {
      if (status != "ready" || !engine) throw new Error(failure || "The engine is not ready.");
      return { bytes: await engine.pdf(paperSrc()), filename: pdfName(titleOf()) };
    },
  });

  // ---- the person's hands (typeset/hands.js)

  const keys = handsOf({
    ...{ root, shadow, master, blocksEl, fullTa, coarse, docPath, st, mode, parse, other },
    ...{ draw, news, keepInView, focusCaret, activeTa, close, go, commit, undo, redo, glide },
    engine: forText,
    refs: () => refs,
    layout: () => layout,
    shown: () => shown,
    store: () => store,
    composing: (on) => (composing = on),
  });

  // ---- the page around it: its theme, its width, the part of the window in sight

  scheme.addEventListener?.("change", draw);
  new MutationObserver(draw).observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  // Erga's pencil goes on or off: with it on, the file's live copy is where the edits go (typeset/store.js).
  const editor = async () => {
    if (!store) return;
    remote(await store.editor());
    // (With a chapter in the editor, the paper's own file opens after the chapter: the pencil can come between them.)
    if (ownStore) ownText = await ownStore.editor();
    setEditing(!!erga()?.editing);
    news();
  };
  window.addEventListener("erga-editing", editor);
  insetHeard = () => {
    if (!erga() && !ownPencil()) setEditing(false);
    draw();
  };
  // Erga says when files of the document changed (an agent, another person). The paper's file: the page shows it, or
  // asks first when this browser has edits of its own. A file that the paper names (a figure): it is read again.
  window.addEventListener("erga-files-changed", async (e) => {
    const paths = (e.detail?.paths || []).map((p) => String(p).replace(/^\/+/, ""));
    const named = paths.filter((p) => p != docPath && p.startsWith(docDir)).map((p) => `/${p.slice(docDir.length)}`);
    if (named.length && engine?.changed) {
      engine.changed(named);
      pages.stale();
      done = "";
      void pump();
    }
    if (other && paths.includes(docDir + main) && ownStore?.home == "browser") {
      await ownStore.refetch().catch(() => {});
      ownText = ownStore.text;
      done = "";
      void pump();
    }
    if (!paths.includes(docPath) || store?.home != "browser") return;
    try {
      const mine = store.changed(),
        text = await store.refetch();
      if (!mine) remote(text);
      else theirs = text == st.src ? null : text;
      news();
    } catch {}
  });
  let sized = 0;
  const size = () => {
    const w = host.clientWidth,
      tall = w < 700;
    if (tall != root.classList.contains("tall")) {
      root.classList.toggle("tall", tall);
      root.classList.toggle("wide", !tall);
      draw();
    }
    void pump();
  };
  // The page's own width: the window's. (In the next frame: a change of layout inside the observer's own call is an
  // error in the console. And only this element, which is near the top: WebKit says the same error when the window
  // around a frame changes its size while an observer of a deep element is told.)
  const sizes = new ResizeObserver(() => {
    cancelAnimationFrame(sized);
    sized = requestAnimationFrame(size);
  });
  // ---- start

  // (Nothing is measured before the page has its styles.)
  await styled;
  root.classList.toggle("tall", host.clientWidth < 700);
  root.classList.toggle("wide", host.clientWidth >= 700);
  sizes.observe(host);
  root.hidden = false;
  // (Only if the engine takes a while does the paper's place show a thing: the source's text, to edit, or what it waits for.)
  setTimeout(() => {
    paper.classList.remove("wait");
    news();
  }, 350);
  const fail = (e) => {
    status = "failed";
    failure = `${sentence(String(e?.message || e)).replace(/\.$/, "")}.`;
    settled();
    paper.classList.remove("wait");
    draw();
  };
  try {
    store = await openFile(url, path, remote);
    if (other)
      ownStore = await openFile(mainUrl, main, (text) => {
        ownText = text;
        done = "";
        void pump();
      });
  } catch (e) {
    return fail(e);
  }
  st.src = loaded = erga() ? await store.editor() : store.text;
  if (other) ownText = erga() ? await ownStore.editor() : ownStore.text;
  if (erga()) st.editing = !!erga().editing;
  if (st.editing && st.mode == "side") root.classList.add("split");
  draw();
  try {
    engine = await engineFor(main);
    // In Erga, a click in the file tree on a file of the paper's folder that the engine takes comes here: the
    // editor takes that file (the paper's own file: no other).
    if (engine.sources) erga()?.register({ opens: engine.sources });
    window.addEventListener("erga-open-file", (e) => {
      const file = String(e.detail?.path ?? ""),
        h = new URLSearchParams(location.hash.slice(1));
      if (!file.startsWith(docDir)) return;
      if (docDir + nameOf(mainUrl) == file) h.delete("file");
      else h.set("file", file.slice(docDir.length));
      location.hash = h.toString();
    });
    blocksOf = pageOf = null;
    keysEl.append(
      keyRow({
        keys: engine.keys || [],
        extra: [
          { icon: icons.undo, name: "Undo", on: undo },
          { icon: icons.side, name: "The page, or its source", on: () => keys.peek() },
        ],
        on: (ch) => activeTa() && keys.put1(activeTa(), ch),
        done: () => close(),
      }).el
    );
    draw();
    await engine.load(new URL(".", url), (p) => {
      // (A number: how much of the engine has come. Words: what the engine waits for now, "" when it has come.)
      if (typeof p == "string") waits = p;
      else progress = p;
      news();
    });
  } catch (e) {
    return fail(e);
  }
  status = "ready";
  settled();
  paper.classList.remove("wait");
  blocksOf = pageOf = null;
  draw();
}

const host = document.querySelector("[data-typeset]");
if (host) mount(host);
