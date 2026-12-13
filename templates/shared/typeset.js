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
// the reader's theme. Someone who edits has three modes, in a glass bar at the bottom centre:
//   line    the typeset page; a click on a block opens that block's source under it
//   source  the whole file as text, in the engine's colours
//   side    the source and the page, side by side (a narrow window: the page over the source)
// The bar also gives the paper as a true PDF with pages, made in the browser. The mode is in the address (#mode=side).
//
// Who edits: in Erga, whoever has Erga's pencil on (ergaEditor.editing): each key is then an edit of the file itself.
// On any other server the page has a pencil of its own, and keeps the edits in the browser. Both: typeset/store.js.
// The page's editor is this one alone: it tells Erga so (ergaEditor.register), and Erga's text editor stays away.
//
// The engine is a plug. Its script puts it in the list window.ergaEngines and sends the event erga-engine on the
// window (typst/engine.js is one, and says what each part does):
//   files, name, hint, keys, pairs      which files it typesets, and what the editor shows for it
//   load(root, progress)                loads it one time
//   split(src), next(text)              the source's blocks, and what Enter does at a block's end
//   typeset(src, blocks, { w, ink })    the page for a screen: { svg, map, marked }, or { error: { message, line } }
//   place(…), end(src), leave(…)        only if it needs them: its own kind of picture (typeset/layout.js), where
//                                       the text ends (before the file's end), and how Enter ends a list
//   colours(src), title(src)            the source's colours, and the paper's title
//   pdf(src)                            the paper as a PDF's bytes
//   changed(paths)                      files of the folder changed
// Nothing here knows Typst, and only typeset/layout.js knows the engine's picture.
//
// Trap: the page's top is under Erga's bars. Erga gives a page that defines window.ergaInset the whole window and
// says what its bars cover (--erga-inset-top…, shared/browser/top-room.ts): typeset.css keeps clear of that itself.

import { button, chooser, icons, keyRow, quiet } from "./controls.js";
import { boxKeys } from "./typeset/keys.js";
import { partsOf, place } from "./typeset/layout.js";
import { download, openFile } from "./typeset/store.js";
import { underZoom } from "./typeset/zoom.js";
import { PAIRS, blockAt, classesOf, diff, esc, indentAt, lineStart, paint, paragraphs, versions } from "./typeset/text.js";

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
];
/** Each mode's share of the window for the source's pane and the page's pane. */
const SHARE = { line: [0, 1], source: [1, 0], side: [0.5, 0.5] };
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
  const path = host.getAttribute("data-typeset");
  const url = new URL(path, document.baseURI);
  const fileName = decodeURIComponent(url.pathname.split("/").pop());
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
  <section class="pane pagep" aria-label="Page"><div class="scroll"><div class="paper plain wait"><div class="master"></div><div class="blocks"></div></div></div></section>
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
  const hash = new URLSearchParams(location.hash.slice(1));
  const st = {
    editing: erga() ? !!erga().editing : ownPencil() && hash.has("edit"),
    mode: MODES.some((m) => m.id == hash.get("mode")) ? hash.get("mode") : "line",
    src: "",
    /** The caret's place in the file, or -1 while nothing is open. */
    sel: -1,
  };
  /** The mode on the screen: someone who only reads has the page alone. */
  const mode = () => (st.editing ? st.mode : "line");
  /** Erga's zoom (typeset/zoom.js): the one column in the window, none side by side. */
  const zoom = underZoom(root, () => (mode() == "side" ? null : mode() == "line" ? paper : q(".col")));
  /** The mode, and the page's own pencil, go in the address: a reload opens the same view. */
  function address() {
    const h = new URLSearchParams(location.hash.slice(1));
    if (st.mode == "line") h.delete("mode");
    else h.set("mode", st.mode);
    if (ownPencil() && st.editing) h.set("edit", "");
    else h.delete("edit");
    const text = h.toString().replace(/=(?=&|$)/g, "");
    if (text != location.hash.slice(1)) history.replaceState(history.state, "", text ? `#${text}` : location.pathname + location.search);
  }

  /** The engine: "loading" until it can typeset, then "ready"; "failed" with `failure` when it (or the file) cannot come. */
  let engine = null,
    status = "loading",
    failure = "",
    progress = 0,
    store = null,
    hist = versions(),
    /** The file's text as it came. */
    loaded = "";

  // ---- the file's blocks, and the engine's colours for its text

  let blocks = [],
    blocksOf = null;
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
  let tokens = [],
    tokensOf = "";

  // ---- typesetting: the newest source goes to the engine; its picture and each block's place come back

  let busy = false,
    done = "",
    layout = null,
    error = null,
    shownError = null,
    errorTimer = 0,
    lastW = 0,
    lastMs = 0,
    lastKeyAt = 0,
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
    if (busy || status != "ready") return;
    const j = { src: st.src, blocks: parse(), o: { w: width(), ink: ink() } },
      key = `${j.o.w}|${j.o.ink}|${j.src}`;
    // (A long paper is not typeset at each frame of a pane's move: it comes once the panes rest. And not at each key
    // of a fast hand: it comes when the keys pause.)
    if (key == done || (moving && lastMs > 24 && layout)) return;
    if (lastMs > 120 && layout && performance.now() - lastKeyAt < 140) {
      clearTimeout(pumpTimer);
      pumpTimer = setTimeout(pump, 150);
      return;
    }
    busy = true;
    const t0 = performance.now();
    try {
      if (tokensOf != j.src) {
        tokens = await engine.colours(j.src);
        tokensOf = j.src;
      }
    } catch {}
    const res = await engine.typeset(j.src, j.blocks, j.o);
    // The source doesn't compile: the page keeps the last version that worked, typeset for the window as it is now.
    if (res.error && layout && layout.src != j.src && (layout.w != j.o.w || layout.ink != j.o.ink)) {
      const bl = engine.split(layout.src);
      const again = await engine.typeset(layout.src, bl, j.o);
      if (!again.error)
        layout = (engine.place ?? place)(measure, master, again, { src: layout.src, blocks: bl, o: j.o }, titleOf(), layout) || layout;
    }
    if (!res.error) layout = (engine.place ?? place)(measure, master, res, j, titleOf(), layout) || layout;
    lastMs = performance.now() - t0;
    busy = false;
    done = key;
    setError(res.error || null);
    draw();
    if (!res.error) keepInView();
    void pump();
  }

  /** An error shows after a pause in the typing, never in the middle of a word; the last good page stays. */
  function setError(e) {
    error = e;
    clearTimeout(errorTimer);
    if (!e) {
      shownError = null;
      return;
    }
    if (shownError || !st.editing) return void (shownError = e);
    errorTimer = setTimeout(() => {
      shownError = error;
      draw();
      keepInView();
    }, 520);
  }
  const sentence = (s) => (s ? s[0].toUpperCase() + s.slice(1) : "");
  /** The paper's name: its own title, else the page's, else its file's. */
  const pageTitle = document.title;
  const titleOf = () => engine?.title?.(st.src) || pageTitle || fileName.replace(/\.[^.]+$/, "");
  const errorText = (e, line = true) =>
    `${line && e.line ? `Line ${e.line}: ` : ""}${sentence(e.message)}.${layout ? " The page shows the last version that worked." : ""}`;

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
    const v = shown;
    const box = `<div class="code"><pre class="hl" aria-hidden="true"></pre><textarea class="ta" rows="1" ${TA} aria-label="This block's source" placeholder="${esc(engine?.hint || "")}"></textarea></div>`;
    blocksEl.innerHTML =
      v.list
        .map(
          (b, i) =>
            `<div class="blk${b.rule ? " rule" : ""}" data-i="${i}"${st.editing && i != v.open && !b.rule ? ' role="button" tabindex="0"' : ""}><div class="plainb"></div><div class="piece" aria-hidden="true" hidden></div>${i == v.open ? `<div class="strip">${box}<p class="err" role="status" hidden></p></div>` : ""}</div>`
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
      ...(st.editing ? [modes.el, sep, pdfBtn.el, ...(own ? [doneBtn.el] : [])] : [...(own ? [editBtn.el] : []), pdfBtn.el])
    );
    modes.compact(small);
    pdfBtn.label(small && st.editing ? "" : "PDF");
    doneBtn.label(small ? "" : "Done");
    bar.hidden = !store;
  }

  function draw() {
    // (Not before the page has its styles: nothing is measured then.)
    if (root.hidden) return;
    const m = mode(),
      v = (shown = view()),
      src = st.src;
    const key = `${v.list.length}|${v.open}|${m}|${st.editing}|${v.list.map((b) => (b.rule ? 1 : 0)).join("")}`;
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
    zoom.column();
    srcPane.classList.toggle("off", m == "line");
    pagePane.classList.toggle("off", m == "source");
    srcPane.toggleAttribute("inert", m == "line");
    pagePane.toggleAttribute("inert", m == "source");
    dress();

    const cls = classesOf(tokens, tokensOf, src),
      real = v.list.filter((b) => !b.empty);
    // The whole file, block by block, where it is in sight.
    if (m != "line" || moving) {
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
      put(fullHl, `${html}${part(pos, src.length, true)}\u200b`);
      if (fullTa.value != src && !composing) fullTa.value = src;
    }

    // The page, block by block.
    const part = partsOf(
      layout,
      real.map((b) => src.slice(b.from, b.to)),
      src
    );
    let k = 0;
    [...blocksEl.querySelectorAll(".blk")].forEach((el, i) => {
      const b = v.list[i];
      if (!b) return;
      const text = src.slice(b.from, b.to);
      const p = el.querySelector(".plainb");
      if (p.textContent != text) p.textContent = text;
      el.classList.toggle("at", i == v.at && st.sel >= 0 && st.editing);
      el.classList.toggle("rule", !!b.rule);
      if (st.editing && i != v.open) el.setAttribute("aria-label", `Edit: ${text.slice(0, 80) || "an empty block"}`);
      const pic = el.querySelector(".piece");
      const [y0, y1] = b.empty ? [0, 0] : part[k++] || [0, 0];
      const h = y1 - y0;
      pic.toggleAttribute("hidden", h < 0.5);
      el.classList.toggle("none", h < 0.5 && i != v.open);
      if (h >= 0.5) layout.draw(pic, y0, y1);
      if (i != v.open) return;
      // (A mark where the caret is: what keeps the caret in sight looks for it.)
      const mk = st.sel >= b.from && st.sel <= b.to ? st.sel : b.to;
      put(el.querySelector(".hl"), `${paint(src, cls, b.from, mk)}<i class="mk"></i>${paint(src, cls, mk, b.to)}\u200b`);
      const ta = el.querySelector(".ta");
      if (ta && ta.value != text && !composing) ta.value = text;
      const err = el.querySelector(".err");
      const inside = shownError?.line && lineStart(src, shownError.line) >= b.from && lineStart(src, shownError.line) <= b.to;
      const say = shownError ? errorText(shownError, !inside) : "";
      err.hidden = !shownError;
      if (err.textContent != say) err.textContent = say;
    });

    if (st.editing && (grab || (typing && rebuilt))) focusCaret(true);
    grab = false;
    root.classList.toggle("kbon", coarse.matches && !!activeTa());
    news();
    void pump();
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
  /**
   * The window's part that a pane's text can use: under Erga's bars, and over the dock (the bar with the news over
   * it; on a phone with its keyboard up, the place over the keys' row).
   */
  function sight(scroller) {
    const s = split() ? scroller.getBoundingClientRect() : { top: 0, bottom: window.visualViewport?.height ?? window.innerHeight };
    const inset = parseFloat(getComputedStyle(root).getPropertyValue("--top")) || 0;
    return { top: s.top + (s.top < inset + 30 ? inset + 14 : 12), bottom: Math.min(s.bottom, dock.getBoundingClientRect().top) - 10 };
  }
  dock.addEventListener("transitionend", () => keepInView());
  /** The first block in sight in a pane (its index), or -1. */
  function topBlock(m) {
    const scroller = scrollerOf(m),
      { top } = sight(scroller);
    for (const el of scroller.querySelectorAll(m == "source" ? ".sb" : ".blk"))
      if (el.getBoundingClientRect().bottom > top + 4) return Number(el.dataset.i);
    return -1;
  }
  /** A pane shows the block `i` at the top of what is in sight. */
  function showBlock(m, i) {
    for (const mm of m == "side" ? ["source", "line"] : [m]) {
      const scroller = scrollerOf(mm);
      const el = scroller.querySelector(`${mm == "source" ? ".sb" : ".blk"}[data-i="${i}"]`);
      if (!el) continue;
      const by = el.getBoundingClientRect().top - sight(scroller).top;
      if (split()) scroller.scrollTop += by;
      else window.scrollBy(0, by);
    }
  }
  /** The panes go from the mode `was` to the mode that the state has now. */
  function shift(was) {
    const now = mode();
    if (was == now) return draw();
    const k = st.sel < 0 ? topBlock(was) : -1,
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
    if (st.sel < 0 || !st.editing) return;
    const m = mode(),
      // (At a key the page moves at once: a smooth move that each key starts again never arrives.)
      typing = performance.now() - lastKeyAt < 400;
    const show = (scroller, el) => {
      if (!el) return;
      const r = el.getBoundingClientRect(),
        { top, bottom } = sight(scroller);
      const by = r.bottom > bottom ? Math.min(r.bottom - bottom, r.top - top) : r.top < top ? r.top - top : 0;
      if (Math.abs(by) > 1)
        (split() ? scroller : window).scrollBy({ top: by, behavior: reduced.matches || moving || typing ? "auto" : "smooth" });
      if (el.matches(".mk")) zoom.across(el);
    };
    // (An open block: the caret's line in its source, which can be far under a tall block's picture.)
    if (m != "source") show(pageScroll, blocksEl.querySelector(".strip .mk") || blocksEl.querySelector(".blk.at"));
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
  function stepBack(text) {
    if (text == null) return;
    const d = diff(st.src, text);
    st.src = text;
    store.write(text, d);
    // (The caret goes to the place of the change.)
    st.sel = Math.min(text.length, d.from + d.insert.length);
    grab = true;
    draw();
    keepInView();
  }
  const undo = () => stepBack(hist.undo(st.src));
  const redo = () => stepBack(hist.redo(st.src));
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
    address();
    quietly.wake();
    shift(was);
  }

  // ---- the bar, and its news

  const quietly = quiet([bar], root);
  const modes = chooser({ name: "How to edit", choices: MODES, value: st.mode, on: setMode });
  const pdfBtn = button({ icon: icons.download, label: "PDF", name: "Download PDF", on: savePdf });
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
    const open = mode() == "line" && shown.open >= 0;
    const item = toast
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
            : shownError && !open
              ? {
                  text: errorText(shownError),
                  bad: true,
                  acts: shownError.line && st.editing ? [["Show", () => go(lineStart(st.src, shownError.line))]] : [],
                }
              : status == "loading" && !paper.classList.contains("wait")
                ? { text: `Loading ${engine?.name || "the engine"}… ${Math.round(progress * 100)}%` }
                : null;
    const key = item ? `${item.text}|${(item.acts || []).map((a) => a[0])}` : "";
    if (key != newsKey) {
      newsKey = key;
      newsEl.hidden = !item;
      newsEl.classList.toggle("bad", !!item?.bad);
      newsEl.textContent = item?.text || "";
      for (const [label, on] of item?.acts || []) {
        const b = Object.assign(document.createElement("button"), { type: "button", className: "act", textContent: label });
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
    draftEl.hidden = !draft;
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

  /** The paper as a PDF with pages, made here by the engine. */
  async function savePdf() {
    if (status != "ready") return;
    const title =
      titleOf()
        .replace(/[\\/:*?"<>|]+/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 80) || "paper";
    pdfBtn.el.disabled = true;
    try {
      download(`${title}.pdf`, await engine.pdf(st.src), "application/pdf");
      say(`Downloaded ${title}.pdf`);
    } catch (e) {
      say(`No PDF: ${e.line ? `line ${e.line}: ` : ""}${e.message || e}.`, true);
    }
    pdfBtn.el.disabled = false;
  }

  // ---- the person's hands

  /** The pairs that typing keeps in a box: brackets and quotes, and the engine's own where its text is not literal. */
  const pairs = (ta) => (engine?.literal?.(ta.value, ta.selectionStart) ? PAIRS : { ...PAIRS, ...engine?.pairs });
  /** The keys of the source boxes: pairs, Tab, undo and redo (typeset/keys.js). */
  const keys = boxKeys(root, { pairs, undo, redo });
  root.addEventListener("compositionstart", () => (composing = true));
  root.addEventListener("compositionend", () => {
    composing = false;
    draw();
  });

  // Escape closes the open box, and the block takes the focus. (Heard first, at the window: Erga's editor takes
  // Escape for itself anywhere in the page, and would only take the focus away.)
  window.addEventListener(
    "keydown",
    (e) => {
      const ta = e.composedPath()[0];
      if (e.key != "Escape" || e.isComposing || ta?.getRootNode?.() != shadow || !ta.classList.contains("ta")) return;
      e.preventDefault();
      e.stopPropagation();
      close(true);
    },
    true
  );

  // Undo and redo with no box open (after Esc, after Discard): the file's, as in a box.
  window.addEventListener("keydown", (e) => {
    if (!st.editing || e.defaultPrevented || e.isComposing) return;
    if (e.composedPath()[0]?.matches?.("input, textarea, select, [contenteditable]:not([contenteditable='false'])")) return;
    const mod = e.metaKey || e.ctrlKey,
      k = e.key.toLowerCase();
    if (!((mod && !e.altKey && k == "z") || (e.ctrlKey && !e.metaKey && !e.altKey && k == "y"))) return;
    e.preventDefault();
    if (k == "z" && !e.shiftKey) undo();
    else redo();
  });

  root.addEventListener("click", (e) => {
    const t = e.target;
    const link = t.closest?.("[data-go-y]");
    if (link && !st.editing) {
      e.preventDefault();
      const pic = master.querySelector("svg");
      if (!pic || !layout) return;
      const r = pic.getBoundingClientRect();
      return window.scrollBy({
        top: r.top + (Number(link.dataset.goY) / layout.H) * r.height - sight(pageScroll).top - 12,
        behavior: reduced.matches ? "auto" : "smooth",
      });
    }
    if (!st.editing || t.closest(".dock, .keys, .strip, .srcp")) return;
    const blk = t.closest(".blk");
    if (blk) {
      const b = shown.list[Number(blk.dataset.i)];
      if (!b) return;
      return go(mode() == "side" ? b.from : b.to);
    }
    if (mode() != "line") return;
    if (t.closest(".tail")) {
      // (A new last block goes where the engine says that the text ends.)
      const stop = engine?.end?.(st.src) ?? st.src.length,
        end = st.src.slice(0, stop).replace(/\s+$/, "").length,
        rest = st.src.slice(stop);
      if (blockAt(parse(), st.sel) < 0 && st.sel >= end && st.sel <= stop) return focusCaret(true);
      return commit(`${end ? `${st.src.slice(0, end)}\n\n` : ""}${rest && `\n${rest}`}`, end ? end + 2 : 0, false);
    }
    if (st.sel >= 0) close();
  });
  // A block is a button for the keyboard too.
  blocksEl.addEventListener("keydown", (e) => {
    if (!e.target.classList?.contains("blk") || (e.key != "Enter" && e.key != " ")) return;
    e.preventDefault();
    e.target.click();
  });

  // The whole file's box: what is typed there is the file.
  fullTa.addEventListener("input", () => commit(fullTa.value, fullTa.selectionStart, !keys.own, true));
  for (const type of ["keyup", "pointerup", "focus", "select"])
    fullTa.addEventListener(type, () => {
      if (mode() == "line" || fullTa.selectionStart == st.sel) return;
      st.sel = fullTa.selectionStart;
      draw();
      keepInView();
    });
  fullTa.addEventListener("keydown", (e) => {
    if (e.isComposing) return;
    // Enter keeps the line's indent.
    if (e.key == "Enter" && !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey) {
      const a = fullTa.selectionStart,
        pad = indentAt(fullTa.value, a);
      if (!pad) return;
      e.preventDefault();
      keys.retext(fullTa, `${fullTa.value.slice(0, a)}\n${pad}${fullTa.value.slice(fullTa.selectionEnd)}`, a + 1 + pad.length);
    }
  });

  // The open block's box: its text is a part of the file.
  blocksEl.addEventListener("input", (e) => {
    const ta = e.target.closest?.(".ta"),
      b = shown.list[shown.open];
    if (!ta || !b) return;
    commit(st.src.slice(0, b.from) + ta.value + st.src.slice(b.to), b.from + ta.selectionStart, !keys.own, true);
  });
  // The Enter that starts a block never also breaks a line in it.
  let entered = false;
  blocksEl.addEventListener("keyup", () => (entered = false));
  blocksEl.addEventListener("beforeinput", (e) => {
    if (entered && (e.inputType == "insertLineBreak" || e.inputType == "insertParagraph")) e.preventDefault();
  });
  blocksEl.addEventListener("keydown", (e) => {
    const ta = e.target.closest?.(".ta"),
      b = shown.list[shown.open];
    if (!ta || !b || e.isComposing || e.defaultPrevented) return;
    const v = ta.value,
      a = ta.selectionStart,
      z = ta.selectionEnd,
      list = shown.list,
      i = shown.open,
      src = st.src;
    const put = (from, to, insert, sel) => commit(src.slice(0, from) + insert + src.slice(to), sel ?? from + insert.length, false);
    if (e.key == "Enter" && !e.metaKey && !e.ctrlKey && !e.altKey) {
      // In a block of one line, Enter starts the next block; in a longer one (a table, a figure), it is a new line
      // with the same indent. Shift+Enter is a new line always.
      if (e.shiftKey || v.includes("\n")) {
        const pad = indentAt(v, a);
        if (!pad) return;
        e.preventDefault();
        return keys.retext(ta, `${v.slice(0, a)}\n${pad}${v.slice(z)}`, a + 1 + pad.length);
      }
      e.preventDefault();
      entered = true;
      // (At the start of a block, the new block is before it, and the caret goes there.)
      if (a == 0 && z == 0 && v != "") return put(b.from, b.from, "\n\n", b.from);
      const next = engine?.next(v, indentAt(src, b.from)) || { insert: "\n\n" };
      if (next.leave) return put(...(engine.leave?.(src, list, i) || [b.from, b.to, "\n", b.from + 1]));
      // (The spaces around the caret go: no block ends or starts with one.)
      let x = a,
        y = z;
      while (x > b.item && v[x - 1] == " ") x--;
      while (v[y] == " ") y++;
      return put(b.from + x, b.from + y, next.insert);
    }
    if (e.key == "Backspace" && a == 0 && z == 0 && i > 0) {
      const up = list[i - 1],
        upText = src.slice(up.from, up.to);
      if (v != "" && (v.includes("\n") || upText.includes("\n"))) return;
      e.preventDefault();
      // An empty block goes, with one of the two blank lines around it.
      if (b.empty) {
        const next = list[i + 1];
        return put(up.to, next ? next.from : src.length, next ? "\n\n" : "\n", up.rule ? -1 : up.to);
      }
      // (A block never joins lines that only set something: they are not on the page.)
      if (up.rule) return;
      // (An item of a list joins the one before it without its marker.)
      return put(up.to, b.from + (up.item ? b.item : 0), "", up.to);
    }
    // The arrows go from block to block, past the ones that have no place on the page.
    const seen = (k, step) => {
      while (list[k]?.rule) k += step;
      return list[k];
    };
    if (e.key == "ArrowUp" && a == 0 && z == 0 && seen(i - 1, -1)) {
      e.preventDefault();
      return go(seen(i - 1, -1).to);
    }
    if (e.key == "ArrowDown" && a == v.length && z == a && seen(i + 1, 1)) {
      e.preventDefault();
      return go(seen(i + 1, 1).from);
    }
  });

  // A phone: a row of the engine's characters over the keyboard, with undo, and a key that puts the keyboard down.
  const kbon = () => {
    const on = coarse.matches && !!activeTa();
    if (on == root.classList.contains("kbon")) return;
    root.classList.toggle("kbon", on);
    if (on) keepInView();
  };
  root.addEventListener("focusin", kbon);
  root.addEventListener("focusout", () => setTimeout(kbon, 0));

  // ---- the page around it: its theme, its width, the part of the window in sight

  scheme.addEventListener?.("change", draw);
  new MutationObserver(draw).observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  // Erga's pencil goes on or off: with it on, the file's live copy is where the edits go (typeset/store.js).
  const editor = async () => {
    if (!store) return;
    remote(await store.editor());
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
  const docPath = url.pathname.replace(/^\/t\/[^/]+\/(?:@[^/]+\/)?/, "").replace(/^\/+/, ""),
    docDir = docPath.replace(/[^/]*$/, "");
  window.addEventListener("erga-files-changed", async (e) => {
    const paths = (e.detail?.paths || []).map((p) => String(p).replace(/^\/+/, ""));
    const named = paths.filter((p) => p != docPath && p.startsWith(docDir)).map((p) => `/${p.slice(docDir.length)}`);
    if (named.length && engine?.changed) {
      engine.changed(named);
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
  const vv = window.visualViewport;
  const sightChanged = () => {
    // (Zoomed in with two fingers, the part in sight is smaller for another reason than a keyboard.)
    const plain = !vv || vv.scale > 1.01;
    const kb = plain ? 0 : Math.max(0, window.innerHeight - vv.height - vv.offsetTop);
    root.style.setProperty("--kb", `${kb > 60 ? Math.round(kb) : 0}px`);
    root.style.setProperty("--vvh", plain || kb <= 60 ? "100%" : `${vv.height}px`);
    root.style.setProperty("--vvtop", plain || kb <= 60 ? "0px" : `${vv.offsetTop}px`);
  };
  vv?.addEventListener("resize", () => {
    sightChanged();
    keepInView();
  });
  vv?.addEventListener("scroll", sightChanged);
  sightChanged();

  // ---- start

  // (Nothing is measured before the page has its styles.)
  await styled;
  root.classList.toggle("tall", host.clientWidth < 700);
  root.classList.toggle("wide", host.clientWidth >= 700);
  sizes.observe(host);
  root.hidden = false;
  // (Only if the engine takes a while does the page show its source's text plainly.)
  setTimeout(() => {
    paper.classList.remove("wait");
    news();
  }, 350);
  const fail = (e) => {
    status = "failed";
    failure = `${sentence(String(e?.message || e)).replace(/\.$/, "")}.`;
    paper.classList.remove("wait");
    draw();
  };
  try {
    store = await openFile(url, path, remote);
  } catch (e) {
    return fail(e);
  }
  st.src = loaded = erga() ? await store.editor() : store.text;
  if (erga()) st.editing = !!erga().editing;
  if (st.editing && st.mode == "side") root.classList.add("split");
  draw();
  try {
    engine = await engineFor(path);
    blocksOf = null;
    keysEl.append(
      keyRow({
        keys: engine.keys || [],
        extra: [{ icon: icons.undo, name: "Undo", on: undo }],
        on: (ch) => activeTa() && keys.put1(activeTa(), ch),
        done: () => close(),
      }).el
    );
    draw();
    await engine.load(new URL(".", url), (p) => {
      progress = p;
      news();
    });
  } catch (e) {
    return fail(e);
  }
  status = "ready";
  paper.classList.remove("wait");
  blocksOf = null;
  draw();
}

const host = document.querySelector("[data-typeset]");
if (host) mount(host);
