// deck/editor.js: the editor of a deck of slides (the slides template): the list of slides, the bars, and hands on the boxes of a slide.
//
// A deck's own script loads it when the pencil goes on, and gives it the deck (templates/shared/deck/slides.js):
//
//   const editor = await (await import("/erga/deck/editor.js")).mount(deck);   // later: editor.unmount()
//
// Every Erga server gives this file out at that address, with the files beside it (bars.js, film.js, hands.js,
// keys.js, store.js, editor.css). A plain server does too, if it holds this folder as "erga/deck". It shows the slides at the side, the
// deck's bar, and hands on the boxes of the slide that shows (select, type, move, set the width, snap, nudge,
// duplicate, delete). On a phone the same tools sit in one row under the slide, a tap selects a box and a second tap
// types in it.
//
// It draws only in a shadow root of its own on <html> (editor.css), over the slide: the outlines, handles and hints
// are not in the deck. A box over the slide's edge keeps its mark, selected or not, and so does its slide in the
// list: what is over the edge does not show on stage. Every change is one of the deck's own edits (its api.js), made through a store (store.js):
// Erga's editor, or the page itself on a plain server. Text is typed in the page: Erga's text editor has it there, the
// browser on a plain server.
//
// Trap: each deck holds its own copy of slides.js, and loads this file at its newest. What mount takes from the
// deck (inErga, slides(), clean(el), at, show(i), showNext(i), present(), changed()) and what a deck's page is
// (templates/slides/index.html, api.js) must keep working for the decks that people have made: add, never rename.
//
// Trap: in Erga, a press that starts on a box's text never comes here (Erga's text guard keeps it for the text
// editor), and each edit puts Erga's caret in the text. So the text mode follows the caret (selectionchange), and
// after an edit the focus goes back where this editor's state says it is (settle).

import { openMenu } from "../controls.js";
import { FILM, fitSize, flowTop, freeSpot, isLong, isOver, moveBox, panTo, resizeBox, slidePlace, snapLines, under } from "./hands.js";
import { bars, hintLook, isText, ROLE, roleOf, slideItems } from "./bars.js";
import { makeFilm } from "./film.js";
import { onKey } from "./keys.js";
import { countAt, makeStore, pointAt } from "./store.js";

const ALIGNS = ["left", "center", "right"];
/** The slide's margins, where a box snaps: percent of its width, and of its height. */
const MARGIN = { x: 6, y: 10 };
const mac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const r1 = (v) => Math.round(v * 10) / 10;
const FRAME =
  '<div class="fr"><div class="hint" aria-hidden="true"></div><i class="grab"></i><i class="edge n"></i><i class="edge s"></i><i class="edge w"></i><i class="edge e"></i>' +
  '<i class="h" data-side="w"></i><i class="h" data-side="e"></i><span class="flag">Off the slide' +
  '<button type="button" data-act="fit" title="Make its text smaller, until it fits">Fit</button>' +
  '<button type="button" data-act="split" title="Move what is over the edge to a new slide">Split</button></span></div>';

const emptyText = (el) => !el.textContent.trim() && !el.querySelector("img, svg, video, canvas, table");
const alignOf = (el) => {
  const a = getComputedStyle(el).textAlign;
  return a == "center" ? "center" : a == "right" || a == "end" ? "right" : "left";
};

export async function mount(deck) {
  const host = document.createElement("deck-editor"),
    root = host.attachShadow({ mode: "open" });
  const css = ["../erga.css", "editor.css"].map((f) => new URL(f, import.meta.url).href);
  root.innerHTML =
    css.map((href) => `<link rel="stylesheet" href="${href}">`).join("") +
    `<div class="ed desktop" tabindex="-1" role="application" aria-label="Deck editor" hidden>
<div class="curtains"></div>
<nav class="film" aria-label="Slides"><ol></ol></nav>
<div class="stagewin"><div class="shield"></div><div class="frames"></div><div class="guides"></div></div>
<div class="boxbar erga-pop bar" role="toolbar" aria-label="Box" hidden></div>
<div class="deckbar erga-pop bar" role="toolbar" aria-label="Deck"></div>
<div class="dock erga-pop bar" role="toolbar" aria-label="Deck"></div>
<div class="menu erga-menu erga-pop" role="menu" hidden></div>
<div class="sr" aria-live="polite"></div>
</div>`;
  const $ = (s) => root.querySelector(s);
  const ed = $(".ed"),
    filmEl = $(".film"),
    filmList = $(".film ol"),
    stagewin = $(".stagewin"),
    shield = $(".shield"),
    frames = $(".frames"),
    guides = $(".guides"),
    curtains = $(".curtains"),
    deckbar = $(".deckbar"),
    dock = $(".dock"),
    boxbar = $(".boxbar"),
    menu = $(".menu"),
    live = $(".sr");
  const offs = [];
  const on = (target, type, fn, opts) => {
    target.addEventListener(type, fn, opts);
    offs.push(() => target.removeEventListener(type, fn, opts));
  };
  const say = (text) => (live.textContent = text);

  /** The selection: none, a box (keys move it), or a box's text (keys type). */
  let sel = null,
    /** The layout is a phone's (the tools in a row under the slide), and the pointer is a finger (a tap selects first). */
    phone = false,
    touch = false,
    /** The room at the window's top that the page's own bar takes (a plain server), or none (in Erga). */
    topRoom = 8,
    /** The caret as it was when the text style's menu opened: the style goes on, and the caret comes back. */
    kept = null,
    /** The slide's place in the window. */
    geo = { x: 0, y: 0, w: 0, h: 0 },
    /** A phone, typing: how the slide is zoomed ({ s, x, y }), so the text is easy to read. */
    zoom = null,
    hoverEl = null,
    /** A count of the person's presses and keys: what waits a moment to follow a step lets go when it has changed. */
    acted = 0,
    stopped = false;

  const store = await makeStore(deck, {
    selection: () => (sel?.el.isConnected ? { k: kOf(sel.el), text: sel.text } : null),
    restored: (s) => {
      sel = null;
      const el = s && slide()?.children[s.k - 1];
      film.draw();
      if (el && s.text && isText(el) && !touch) textMode(el, "end");
      else if (el) objectMode(el);
      else clearSel();
    },
  });

  // ------------------------------------------------------------------ the deck's elements
  const slide = () => deck.slides()[deck.at] ?? null;
  /** The boxes of the slide that shows: what a person may move. */
  const boxes = () => [...(slide()?.children ?? [])].filter((el) => el.classList.contains("box"));
  const kOf = (el) => [...el.parentElement.children].indexOf(el) + 1;
  const nOf = (el) => deck.slides().indexOf(el.parentElement) + 1;
  /** A box's place, in percent of its slide. */
  function placeOf(el) {
    const s = el.parentElement.getBoundingClientRect(),
      r = el.getBoundingClientRect();
    return {
      x: ((r.left - s.left) / s.width) * 100,
      y: ((r.top - s.top) / s.height) * 100,
      w: (r.width / s.width) * 100,
      h: (r.height / s.height) * 100,
    };
  }
  const textFocused = (el) =>
    store.erga
      ? document.body.isContentEditable && document.activeElement == document.body
      : el.isContentEditable && document.activeElement == el;
  const inText = () => !!sel?.text && textFocused(sel.el);

  // ------------------------------------------------------------------ the layout
  const sheet = new CSSStyleSheet();
  document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
  function layout() {
    const W = innerWidth,
      H = innerHeight,
      top = deck.inErga ? 8 : 58;
    ({ phone, ...geo } = slidePlace(W, H, top));
    const { x, y, w } = geo;
    touch = matchMedia("(pointer: coarse)").matches;
    topRoom = top;
    ed.className = `ed ${phone ? "phone" : "desktop"}${touch ? " touch" : ""}${W < 780 ? " tight" : ""}`;
    ed.style.setProperty("--top", top + "px");
    ed.style.setProperty("--dock-top", geo.y + geo.h + 10 + "px");
    ed.style.setProperty("--film-top", geo.y + geo.h + 68 + "px");
    Object.assign(
      stagewin.style,
      phone
        ? { inset: "auto", left: x + "px", top: y + "px", width: w + "px", height: geo.h + "px" }
        : { inset: "0", left: FILM + "px", top: "", width: "", height: "" }
    );
    // A phone: what the zoomed slide would cover around its window is covered instead, in the page's own colour.
    const desk = getComputedStyle(document.body).backgroundColor;
    curtains.innerHTML = phone
      ? [
          `left:0;top:0;right:0;height:${y}px`,
          `left:0;top:${y + geo.h}px;right:0;bottom:0`,
          `left:0;top:${y}px;width:${x}px;height:${geo.h}px`,
          `right:0;top:${y}px;width:${x}px;height:${geo.h}px`,
        ]
          .map((s) => `<i style="${s};background:${desk}"></i>`)
          .join("")
      : "";
    applyZoom();
  }
  function paint() {
    const z = phone ? zoom : null;
    sheet.replaceSync(
      `erga-steps { display: none !important; }
body > section > .box:focus { outline: none; }
@media screen { html body > section { position: fixed !important; left: ${geo.x}px !important; top: ${geo.y}px !important; width: ${geo.w}px !important; margin: 0 !important;
  overflow: ${phone && !z ? "clip" : "visible"} !important;${phone ? "" : ` clip-path: inset(-200vh -200vw -200vh ${FILM - geo.x}px);`} transform-origin: 0 0; transform: ${z ? `translate(${z.x.toFixed(1)}px, ${z.y.toFixed(1)}px) scale(${z.s.toFixed(3)})` : "none"};${phone ? " transition: transform 260ms cubic-bezier(.3, 0, .15, 1);" : ""} } }
@media (prefers-reduced-motion: reduce) { html body > section { transition: none !important; } }`
    );
    drawFrames();
    // (The frames follow the slide while it zooms.)
    if (phone) for (const t of [90, 180, 280, 340]) setTimeout(() => !stopped && drawFrames(), t);
  }

  // A phone, typing: the slide zooms until the text is 16 px, and follows the caret.
  function applyZoom() {
    const el = phone && sel?.text && sel.el.isConnected ? sel.el : null;
    if (!el) {
      zoom = null;
      return paint();
    }
    const f = parseFloat(getComputedStyle(el).fontSize) || 12,
      s = clamp(16 / f, 1, 3),
      bw = el.offsetWidth * s;
    // (The same box at the same size keeps its place: where the caret, or a tap, last put it.)
    if (zoom?.el != el || zoom.s != s)
      zoom = { el, s, x: bw <= geo.w - 16 ? (geo.w - bw) / 2 - el.offsetLeft * s : 10 - el.offsetLeft * s, y: 14 - el.offsetTop * s };
    followCaret(true);
  }
  function caretRect() {
    const s = document.getSelection();
    if (s?.rangeCount && sel.el.contains(s.focusNode)) {
      const range = s.getRangeAt(0).cloneRange();
      range.collapse(false);
      const r = range.getClientRects()[0];
      if (r?.height) return r;
      const n = s.focusNode,
        at = (n.nodeType == 1 ? n : n.parentElement).getBoundingClientRect();
      const a = alignOf(sel.el);
      return { left: a == "center" ? at.left + at.width / 2 : a == "right" ? at.right : at.left, top: at.top, bottom: at.bottom };
    }
    const r = sel.el.getBoundingClientRect();
    return { left: r.left, top: r.top, bottom: r.bottom };
  }
  /** The zoomed slide follows the caret. `tapped`: a tap put the caret there (no key did): it goes to the window's middle, and shows what is beside it. */
  function followCaret(always, tapped) {
    if (!zoom || !sel?.el.isConnected) return;
    const sr = sel.el.parentElement.getBoundingClientRect(),
      k = sr.width / geo.w || 1,
      c = caretRect(),
      before = `${zoom.x},${zoom.y}`;
    // (The caret's place on the unzoomed slide.)
    panTo(zoom, geo, { x: (c.left - sr.left) / k, top: (c.top - sr.top) / k, bottom: (c.bottom - sr.top) / k }, tapped);
    if (always || before != `${zoom.x},${zoom.y}`) paint();
  }

  // ------------------------------------------------------------------ over the slide: frames, hints, guides, bars
  function drawFrames() {
    const list = boxes();
    while (frames.children.length > list.length) frames.lastChild.remove();
    while (frames.children.length < list.length) frames.insertAdjacentHTML("beforeend", FRAME);
    const o = stagewin.getBoundingClientRect();
    list.forEach((el, i) => {
      const fr = frames.children[i],
        r = el.getBoundingClientRect(),
        here = sel?.el == el;
      fr._el = el;
      fr.style.transform = `translate(${(r.left - o.left).toFixed(1)}px, ${(r.top - o.top).toFixed(1)}px)`;
      fr.style.width = r.width + "px";
      fr.style.height = r.height + "px";
      const p = placeOf(el),
        over = isOver(p);
      fr.className =
        "fr" +
        (here ? " sel" : "") +
        (here && sel.text ? " text" : "") +
        (hoverEl == el ? " hover" : "") +
        (over ? " over" : "") +
        (over && isText(el) && isLong(p) ? " long" : "") +
        (nofit?.el == el && nofit.html == el.outerHTML ? " nofit" : "");
      // (A handle, or the mark, at the window's edge moves in: it stays in sight and in reach.)
      const b = phone ? o : { left: FILM, right: innerWidth, top: topRoom, bottom: innerHeight };
      if (here) {
        // An edge that is far out of sight has no handle: a handle is on its edge, or nowhere.
        const out = touch ? 5.5 : 5,
          [west, east] = fr.querySelectorAll(".h");
        west.style.left = Math.max(-out, b.left - r.left) + "px";
        east.style.right = Math.max(-out, r.right - b.right) + "px";
        west.hidden = b.left - r.left > 14;
        east.hidden = r.right - b.right > 14;
      }
      if (over) {
        // The mark: in the box's upper right corner, or as near to it as is in sight.
        const flag = fr.lastChild;
        const c = fr.classList;
        flag.firstChild.data = !c.contains("long") ? "Off the slide" : c.contains("nofit") ? "Too long to fit" : "Too long";
        flag.style.left = Math.max(b.left - r.left + 4, Math.min(r.width - 4, b.right - r.left - 4) - flag.offsetWidth) + "px";
        flag.style.top = Math.max(b.top - r.top + 4, Math.min(4, b.bottom - r.top - flag.offsetHeight - 4)) + "px";
      }
      const hint = fr.firstChild,
        words = isText(el) && emptyText(el) ? (el.dataset.hint ?? "Text") : "";
      if (hint.textContent != words) hint.textContent = words;
      if (words) {
        Object.assign(hint.style, hintLook(el, r.width / el.offsetWidth || 1, alignOf(el)));
      }
    });
    shield.classList.toggle("on", touch && !sel?.text);
    placeBoxbar();
  }
  function showGuides(g) {
    const o = stagewin.getBoundingClientRect(),
      s = slide()?.getBoundingClientRect();
    guides.innerHTML =
      !g || !s
        ? ""
        : (g.v == null
            ? ""
            : `<i class="erga-guide" style="left:${Math.round(s.left - o.left + (g.v / 100) * s.width)}px;top:${s.top - o.top - 8}px;width:1px;height:${s.height + 16}px"></i>`) +
          (g.h == null
            ? ""
            : `<i class="erga-guide" style="top:${Math.round(s.top - o.top + (g.h / 100) * s.height)}px;left:${s.left - o.left - 8}px;height:1px;width:${s.width + 16}px"></i>`);
  }
  let barKey = "";
  function drawBars() {
    const el = sel?.el,
      text = el && isText(el),
      role = text ? roleOf(el) : "",
      align = text ? alignOf(el) : "";
    const key = [phone, el ? "box" : "", sel?.text, role, align, store.canUndo(), store.canRedo(), deck.slides().length].join("|");
    if (key != barKey) {
      barKey = key;
      // (A button that a key pressed keeps the focus through the bars' new HTML.)
      const had = root.activeElement,
        bar = had?.closest(".boxbar, .deckbar, .dock");
      const html = bars({ box: !!el, text, typing: !!sel?.text, role, align, undo: store.canUndo(), redo: store.canRedo() });
      deckbar.innerHTML = html.deck;
      boxbar.innerHTML = html.box;
      dock.innerHTML = html.dock;
      if (bar) (bar.querySelector(`[data-act="${had.dataset.act}"]`) ?? ed).focus({ preventScroll: true });
    }
    boxbar.hidden = phone || !el;
    placeBoxbar();
  }
  /** The box's bar: over its box, or under it where there is no room; it goes with the box. */
  function placeBoxbar() {
    if (boxbar.hidden || !sel?.el.isConnected) return;
    const r = sel.el.getBoundingClientRect(),
      bw = boxbar.offsetWidth,
      bh = boxbar.offsetHeight,
      floor = innerHeight - bh - 66;
    // Under the box while words are selected in Erga: its own bar for them (bold, a link) shows over the words.
    // (And never under the page's own bar at the top.)
    let top = r.top - bh - 9;
    if (top < topRoom || (store.erga && sel.text && !document.getSelection()?.isCollapsed)) top = Math.min(r.bottom + 9, floor);
    boxbar.style.transform = `translate(${Math.round(clamp(r.left - 1, FILM, innerWidth - bw - 8))}px, ${Math.round(clamp(top, topRoom, Math.max(topRoom, floor)))}px)`;
  }
  /** Everything that follows the selection. */
  function draw() {
    applyZoom();
    drawBars();
  }

  // ------------------------------------------------------------------ the slides at the side
  const film = makeFilm(deck, root, filmList, () => phone);

  // The deck changed (a person typed, an edit, an agent, an undo): the small slides, the frames and the bars follow.
  let dirty = new Set(),
    waiting = 0;
  function flush() {
    cancelAnimationFrame(waiting);
    waiting = 0;
    if (stopped) return;
    film.update(dirty);
    dirty = new Set();
    if (sel && (!sel.el.isConnected || sel.el.parentElement != slide())) sel = null;
    flowLook();
    draw();
  }

  // The boxes under a box whose text grows keep their distance from it (hands.js, under and flowTop): on the page at
  // once, and in the deck when the typing in that box is over (each box that moved is an edit, and an undo, of its own).
  let flow = null,
    /** Their edits, on the way to the deck: an Undo waits for them. */
    flowing = null,
    /** The box that Fit could not make fit, as it was then: its mark says so, and offers Split alone. */
    nofit = null;
  function flowLook() {
    const el = sel?.text && sel.el.isConnected ? sel.el : null,
      look = () => {
        const p = placeOf(flow.el);
        for (const b of flow.below) {
          const top = flowTop(p.y + p.h, b);
          if (b.el.isConnected && Math.abs(top - placeOf(b.el).y) >= 0.3) b.el.style.top = top + "%";
        }
      };
    if (flow && flow.el != el) {
      // (A last look: the typing may have ended in the frame it began in.)
      if (flow.el.isConnected) look();
      const moved = flow.below.filter((b) => b.el.isConnected && Math.abs(placeOf(b.el).y - b.home) >= 0.3);
      flow = null;
      // (After this event, when the caret is where the person put it: Erga's editor selects the text after an edit,
      // and what is typed next would take its place. The caret goes back.)
      if (moved.length)
        flowing = new Promise((r) => setTimeout(r)).then(async () => {
          const caret = caretNow(),
            box = sel?.el,
            at = caret && box?.contains(caret.anchor) ? [countAt(box, caret.anchor, caret.ao), countAt(box, caret.focus, caret.fo)] : null;
          await Promise.all(moved.map((b) => act.place(b.el, { y: r1(placeOf(b.el).y) }, b.was)));
          if (!stopped) settle(caret, at);
        });
    }
    if (!el) return;
    if (flow) return look();
    const others = boxes().filter((b) => b != el);
    flow = {
      el,
      below: under(placeOf(el), others.map(placeOf)).map((u) => ({ ...u, el: others[u.i], was: others[u.i].getAttribute("style") })),
    };
  }
  const watch = new MutationObserver((records) => {
    for (const m of records) {
      const el = m.target.nodeType == 1 ? m.target : m.target.parentElement,
        s = el?.closest?.("body > section");
      if (s) dirty.add(s);
    }
    waiting ||= requestAnimationFrame(flush);
  });
  watch.observe(document.body, {
    subtree: true,
    childList: true,
    characterData: true,
    attributes: true,
    attributeFilter: ["style", "class", "src", "href", "width", "height", "data-hint"],
  });
  const styles = new MutationObserver(() => {
    film.readCss();
    layout();
  });
  styles.observe(document.head, { subtree: true, childList: true, characterData: true, attributes: true });

  // ------------------------------------------------------------------ the selection
  /** The focus on this editor (not in the page's text): its keys work, and no caret shows. */
  function focusChrome() {
    store.leaveText();
    // (A bar's button keeps the focus that a key gave it; the list of slides gives it up: its keys are the slides'.)
    const has = root.activeElement;
    if (!has?.closest(".boxbar, .deckbar, .dock, .erga-menu")) ed.focus({ preventScroll: true });
    document.getSelection()?.removeAllRanges();
  }
  /** Selects a box, or none. An empty box with no hint, when a person leaves it, goes away. */
  function setSel(next) {
    const prev = sel;
    sel = next;
    if (prev && prev.el != next?.el && prev.el.isConnected && isText(prev.el) && emptyText(prev.el) && !prev.el.dataset.hint) {
      const n = nOf(prev.el),
        k = kOf(prev.el);
      // (In Erga the edit moves the caret: it goes back where the person put it.)
      const caret = caretNow();
      if (n > 0) void store.edit("delete_box", { slide: n, box: k }, { quiet: true }).then(() => !stopped && store.erga && settle(caret));
    }
    if (run && run.el != next?.el) endRun();
    flowLook();
    draw();
  }
  function objectMode(el) {
    setSel({ el, text: false });
    focusChrome();
  }
  function clearSel() {
    setSel(null);
    focusChrome();
  }
  /** Puts the caret in a box's text: at its end, over all of it ("all"), or at a point of the window. */
  function textMode(el, where) {
    const s = document.getSelection();
    const ok = store.enterText(el, () => {
      const units = store.erga ? [...el.querySelectorAll("[data-erga-text]")] : [el];
      const first = units[0],
        last = units.at(-1);
      if (!first) return;
      if (where == "all") return s.setBaseAndExtent(first, 0, last, last.childNodes.length);
      if (where && typeof where == "object") {
        // (The point is under this editor's own layer: it steps aside for the look.)
        ed.style.visibility = "hidden";
        const p = document.caretPositionFromPoint?.(where.x, where.y),
          r = p ? null : document.caretRangeFromPoint?.(where.x, where.y);
        ed.style.visibility = "";
        const node = p?.offsetNode ?? r?.startContainer,
          offset = p?.offset ?? r?.startOffset;
        if (node && el.contains(node) && node != el) return s.collapse(node, offset);
      }
      let end = last;
      while (end.lastElementChild && /^(P|UL|OL|LI|H[1-6]|DIV|BLOCKQUOTE|PRE)$/.test(end.lastElementChild.tagName))
        end = end.lastElementChild;
      s.selectAllChildren(end);
      s.collapseToEnd();
    });
    if (!ok) return objectMode(el);
    setSel({ el, text: true });
  }
  /** After an edit: the focus and the caret go where the selection says (Erga's editor puts its caret in the text). */
  function settle(caret, at) {
    if (sel && !sel.el.isConnected) sel = null;
    if (!sel?.text) focusChrome();
    else if (caret?.anchor.isConnected && caret.focus.isConnected)
      store.enterText(sel.el, () => document.getSelection().setBaseAndExtent(caret.anchor, caret.ao, caret.focus, caret.fo));
    else if (at) {
      // (Erga's editor takes a moment to know a new line as text: the caret goes in when it does.)
      const put = (tries) => {
        if (stopped || !sel?.text || !sel.el.isConnected) return;
        const ok = store.enterText(sel.el, () =>
          document.getSelection().setBaseAndExtent(...pointAt(sel.el, at[0]), ...pointAt(sel.el, at[1]))
        );
        if (!ok && tries) setTimeout(() => put(tries - 1), 30);
      };
      put(10);
    } else textMode(sel.el, "end");
    draw();
  }
  const caretNow = () => {
    const s = document.getSelection();
    return inText() && s?.anchorNode ? { anchor: s.anchorNode, ao: s.anchorOffset, focus: s.focusNode, fo: s.focusOffset } : null;
  };
  /** One of the deck's edits. Answers whether it was made. */
  async function edit(name, input) {
    if (run) endRun();
    const r = await store.edit(name, input);
    if (!r.ok && r.error) say(r.error);
    // (The small slides follow at once: what comes next may put the focus on one.)
    if (r.ok && !stopped) flush();
    return !!r.ok && !stopped;
  }

  // ------------------------------------------------------------------ what a person does
  /** A run of arrow keys on a box: the page shows each step at once, and the deck gets one edit (one step to undo) where the run ends. */
  let run = null;
  function endRun() {
    const { el, to, was, wait } = run;
    clearTimeout(wait);
    run = null;
    return act.place(el, to, was).then(() => !stopped && settle());
  }
  const act = {
    async addSlide() {
      setSel(null);
      const i = deck.at + 1;
      deck.showNext(i);
      if (!(await edit("add_slide", { after: i }))) return deck.showNext(null);
      const first = boxes()[0];
      say(`Slide ${i + 1} of ${deck.slides().length}`);
      // A desktop: the caret is in the new slide's title, to type at once. A phone keeps its keyboard down.
      if (first && !touch && isText(first)) textMode(first, "end");
      else settle();
    },
    async dupSlide(i) {
      setSel(null);
      deck.showNext(i + 1);
      if (!(await edit("duplicate_slide", { slide: i + 1 }))) return deck.showNext(null);
      settle();
      say(`Slide ${i + 1} duplicated`);
    },
    async delSlide(i) {
      const n = deck.slides().length;
      if (n < 2) return say("A deck keeps at least one slide.");
      setSel(null);
      deck.showNext(deck.at > i ? deck.at - 1 : Math.min(deck.at, n - 2));
      if (!(await edit("delete_slide", { slide: i + 1 }))) return deck.showNext(null);
      settle();
      say(`Slide ${i + 1} deleted`);
    },
    async moveSlide(i, to) {
      to = clamp(to, 0, deck.slides().length - 1);
      if (to == i) return;
      setSel(null);
      const at = deck.at;
      deck.showNext(at == i ? to : i < at && to >= at ? at - 1 : i > at && to <= at ? at + 1 : at);
      if (!(await edit("move_slide", { slide: i + 1, to: to + 1 }))) return deck.showNext(null);
      settle();
      say(`Slide moved to place ${to + 1}`);
    },
    /** A new text box: at a point of the slide (percent), or in its middle, lower if one is there. */
    async addText(at) {
      if (!slide()) return;
      setSel(null);
      const w = 30,
        p = at ? { x: r1(clamp(at.x - 1, 0, 100 - w)), y: r1(clamp(at.y - 3.5, 0, 90)) } : freeSpot(w, boxes().map(placeOf));
      if (!(await edit("add_box", { slide: deck.at + 1, x: p.x, y: p.y, w }))) return;
      const el = boxes().at(-1);
      if (el) textMode(el, "end");
    },
    async dupBox() {
      const el = sel?.el;
      if (!el?.isConnected) return;
      if (!(await edit("duplicate_box", { slide: nOf(el), box: kOf(el) }))) return;
      const copy = boxes().at(-1);
      if (copy) objectMode(copy);
    },
    async delBox() {
      const el = sel?.el;
      if (!el?.isConnected) return;
      sel = null;
      await edit("delete_box", { slide: nOf(el), box: kOf(el) });
      settle();
      say("Box deleted");
    },
    /** A box's text style or how its text lines up: the caret stays where it is. */
    async style(change) {
      const el = sel?.el;
      // (Not an edit that changes nothing: Erga would say it was refused.)
      if (!el?.isConnected || !isText(el) || change.role == roleOf(el) || change.align == alignOf(el)) return;
      const caret = caretNow() ?? kept,
        // (A new text style makes the first line's element anew: the caret comes back by its count of characters.)
        at = caret && el.contains(caret.anchor) ? [countAt(el, caret.anchor, caret.ao), countAt(el, caret.focus, caret.fo)] : null;
      kept = null;
      const n = nOf(el),
        k = kOf(el),
        typing = !!sel.text;
      await edit("set_box", { slide: n, box: k, ...change });
      // (Erga's editor may make the box's element anew with its first line: the selection goes to the new one.)
      const now = deck.slides()[n - 1]?.children[k - 1];
      if (!el.isConnected && now && !stopped) sel = { el: now, text: typing };
      settle(caret, at);
    },
    /** Puts a box where a drag or a key left it. `was`: its style before, which the page's own store edits from. */
    place(el, to, was) {
      if (!el.isConnected) return false;
      if (!store.erga) was == null ? el.removeAttribute("style") : el.setAttribute("style", was);
      return edit("set_box", { slide: nOf(el), box: kOf(el), ...to });
    },
    nudge(dx, dy, dw = 0) {
      const el = sel?.el;
      if (!el?.isConnected) return;
      const p = placeOf(el),
        was = el.getAttribute("style"),
        // (A strip of the box stays on the slide, as when a pointer moves it.)
        to = dw ? { w: r1(clamp(p.w + dw, 8, 100)) } : { x: r1(clamp(p.x + dx, 4 - p.w, 96)), y: r1(clamp(p.y + dy, 4 - p.h, 96)) };
      if (dw ? to.w == r1(p.w) : to.x == r1(p.x) && to.y == r1(p.y)) return;
      // (At once on the page; in the deck when the keys stop.)
      if (dw) el.style.width = to.w + "%";
      else (el.style.left = to.x + "%"), (el.style.top = to.y + "%");
      drawFrames();
      clearTimeout(run?.wait);
      run = { el, was: run ? run.was : was, to: { ...run?.to, ...to }, wait: setTimeout(endRun, 400) };
    },
    /** Text too long for its place: smaller, until it ends on the slide. */
    async fit(el) {
      const s = el.parentElement.getBoundingClientRect(),
        was = el.style.fontSize,
        // (Its size as the page lays it out, over the slide's width so: a zoomed slide's rectangle is larger.)
        now = (parseFloat(getComputedStyle(el).fontSize) / el.parentElement.offsetWidth) * 100;
      const size = fitSize(now, (v) => ((el.style.fontSize = v + "cqw"), el.getBoundingClientRect().bottom <= s.bottom + 1));
      el.style.fontSize = was;
      if (size == null) {
        nofit = { el, html: el.outerHTML };
        drawFrames();
        return say("It is too long to fit: Split moves the rest to a new slide.");
      }
      const caret = caretNow();
      await edit("set_box", { slide: nOf(el), box: kOf(el), size });
      settle(caret);
    },
    /** Text too long for its place: the lines over the slide's edge go to a copy of the slide, after it. */
    async split(el) {
      const s = el.parentElement.getBoundingClientRect(),
        // (Its lines, as split_box counts them: api.js.)
        lines = [...el.children]
          .filter((c) => !/^(STYLE|SCRIPT)$/.test(c.tagName))
          .flatMap((c) => (/^(UL|OL)$/.test(c.tagName) ? [...c.children].filter((li) => li.tagName == "LI") : [c])),
        keep = lines.findIndex((l) => l.getBoundingClientRect().bottom > s.bottom + 1);
      if (keep < 1) return say("No line of it ends on the slide: move the box up, or make its text smaller with Fit.");
      const n = nOf(el),
        k = kOf(el);
      setSel(null);
      if (await edit("split_box", { slide: n, box: k, keep })) say(`The rest is on slide ${n + 1}`);
      settle();
    },
    undo: () => act.history("undo"),
    redo: () => act.history("redo"),
    /**
     * Undo or redo. In Erga, outside the text: the slide that the step changed shows (else the one that showed,
     * where it is now: Erga's caret goes to a text of its choice), and the box that the step brought back or changed
     * is selected, with no caret. (A phone keeps its row of tools the deck's: Undo stays under the finger.)
     */
    async history(way) {
      if (run) await endRun();
      await flowing;
      const sign = (b) => deck.clean(b).outerHTML,
        was = store.erga && !inText() ? { boxes: boxes().map(sign), slides: deck.slides().map(sign), at: deck.at } : null,
        mine = ++acted;
      store[way]();
      say(way == "undo" ? "Undo" : "Redo");
      if (!store.erga) return;
      // (Erga's editor has made the step by now, and may have put its caret in the text that it changed.)
      setTimeout(() => {
        if (stopped) return;
        flush();
        if (!was || acted != mine) return;
        const now = deck.slides().map(sign),
          changed = now.findIndex((h) => !was.slides.includes(h)),
          same = now.indexOf(was.slides[was.at]);
        if ((changed >= 0 ? changed : same) >= 0) deck.show(changed >= 0 ? changed : same);
        const el = boxes().find((b) => !was.boxes.includes(sign(b)));
        if (phone) clearSel();
        else el ? objectMode(el) : sel?.el.isConnected ? objectMode(sel.el) : clearSel();
      });
    },
  };

  // ------------------------------------------------------------------ moving and sizing a box, with guides
  const lines = (el) =>
    snapLines(
      MARGIN,
      boxes()
        .filter((b) => b != el)
        .map(placeOf)
    );
  function beginMove(el) {
    const from = placeOf(el),
      was = el.getAttribute("style"),
      snap = lines(el);
    let to = null;
    const back = () => (was == null ? el.removeAttribute("style") : el.setAttribute("style", was), showGuides(null), drawFrames());
    return {
      move(dx, dy, e) {
        const s = slide().getBoundingClientRect();
        // Shift keeps it on one line; the modifier key lets it go where no line is.
        if (e.shiftKey) Math.abs(dx) > Math.abs(dy) ? (dy = 0) : (dx = 0);
        to = moveBox(from, (dx / s.width) * 100, (dy / s.height) * 100, snap, s.width / s.height, mac ? e.metaKey : e.ctrlKey);
        el.style.left = to.x + "%";
        el.style.top = to.y + "%";
        showGuides(to.guides);
        drawFrames();
      },
      async end() {
        showGuides(null);
        if (!to || (to.x == r1(from.x) && to.y == r1(from.y))) return back();
        if (!(await act.place(el, { x: to.x, y: to.y }, was))) back();
        settle();
      },
      cancel: back,
    };
  }
  function beginResize(el, side) {
    const from = placeOf(el),
      was = el.getAttribute("style"),
      snap = lines(el),
      caret = caretNow();
    let to = null;
    const back = () => (was == null ? el.removeAttribute("style") : el.setAttribute("style", was), showGuides(null), drawFrames());
    return {
      move(dx, _dy, e) {
        const s = slide().getBoundingClientRect();
        to = resizeBox(from, side, (dx / s.width) * 100, snap, mac ? e.metaKey : e.ctrlKey);
        el.style.left = to.x + "%";
        el.style.width = to.w + "%";
        showGuides(to.guides);
        drawFrames();
        followCaret();
      },
      async end() {
        showGuides(null);
        if (!to || (to.x == r1(from.x) && to.w == r1(from.w))) return back();
        if (!(await act.place(el, side == "e" ? { w: to.w } : { x: to.x, w: to.w }, was))) back();
        settle(caret);
      },
      cancel: back,
    };
  }

  // ------------------------------------------------------------------ menus
  function closeMenu(back) {
    if (menu.hidden) return;
    menu.hidden = true;
    const opener = root.querySelector('[aria-expanded="true"]');
    opener?.setAttribute("aria-expanded", "false");
    if (back) opener?.focus({ preventScroll: true });
  }
  const bounds = () => ({ left: 0, top: 0, width: innerWidth, height: innerHeight });
  function slideMenu(i, anchor, keyed) {
    openMenu(menu, anchor, slideItems(i, deck.slides().length, phone), bounds(), keyed);
  }

  // ------------------------------------------------------------------ a person's hands
  let drag = null,
    tapOn = null,
    hold = 0;
  function startDrag(e, h, tap) {
    drag = { h, id: e.pointerId, sx: e.clientX, sy: e.clientY, moved: false, tap };
    try {
      ed.setPointerCapture(e.pointerId);
    } catch {}
  }
  const boxAt = (x, y) =>
    boxes()
      .reverse()
      .find((el) => {
        const r = el.getBoundingClientRect();
        return x >= r.left - 4 && x <= r.right + 4 && y >= r.top - 4 && y <= r.bottom + 4;
      }) ?? null;
  // Keeps the caret in the text while a press lands on a bar, a handle or an edge.
  on(ed, "mousedown", (e) => !e.target.closest(".thumb") && e.preventDefault());
  on(ed, "pointerdown", (e) => {
    if (e.button) return;
    const t = e.target,
      el = t.closest(".fr")?._el;
    if (!t.closest(".menu, [aria-haspopup]")) closeMenu();
    if (t.closest("[data-grip]") && sel) {
      objectMode(sel.el);
      return startDrag(e, beginMove(sel.el));
    }
    if (t.closest(".h") && el) {
      if (sel?.el != el) objectMode(el);
      return startDrag(e, beginResize(el, t.closest(".h").dataset.side));
    }
    if (t.closest(".edge") && el) {
      objectMode(el);
      return startDrag(e, beginMove(el));
    }
    if (t.closest(".grab") && el) return startDrag(e, beginMove(el), () => isText(el) && textMode(el, { x: e.clientX, y: e.clientY }));
    // (Beside the slide's window on a phone, over what the zoomed slide would show there: a press lets go.)
    if (t.closest(".curtains")) return void (sel?.text ? objectMode(sel.el) : clearSel());
    if (t.closest(".shield")) return void (tapOn = { box: boxAt(e.clientX, e.clientY), x: e.clientX, y: e.clientY });
    const th = t.closest(".thumb");
    if (th && !t.closest(".more")) {
      const i = +th.dataset.i;
      tapOn = { thumb: i, x: e.clientX, y: e.clientY, id: e.pointerId };
      // A finger scrolls the list; held still a moment, it takes the slide.
      if (e.pointerType == "touch") hold = setTimeout(() => tapOn?.thumb == i && beginThumbDrag(e), 330);
    }
  });
  function beginThumbDrag(e) {
    const i = tapOn.thumb;
    tapOn = null;
    drag = {
      h: film.reorder(i, (to) => act.moveSlide(i, to).then(film.focus)),
      id: e.pointerId,
      sx: e.clientX,
      sy: e.clientY,
      moved: true,
    };
    try {
      ed.setPointerCapture(e.pointerId);
    } catch {}
  }
  // A press on the page: a box that is not text moves; text takes the caret; the empty slide lets go of the selection.
  on(
    document,
    "pointerdown",
    (e) => {
      if (e.button || e.composedPath().includes(host)) return;
      closeMenu();
      const t = e.target.nodeType == 1 ? e.target : e.target.parentElement,
        el = t?.closest?.("body > section > .box");
      if (el && el.parentElement == slide()) {
        if (!isText(el)) {
          e.preventDefault();
          objectMode(el);
          return startDrag(e, beginMove(el));
        }
        // On a plain server the box takes the focus now, and the browser puts the caret where the press is.
        if (!store.erga) store.enterText(el, () => {}), setSel({ el, text: true });
        else if (!t.closest("[data-erga-text]")) e.preventDefault(), textMode(el, { x: e.clientX, y: e.clientY });
        return;
      }
      if (t == document.documentElement || t?.closest?.("body")) clearSel();
    },
    true
  );
  // (In Erga the whole page is text to type in: a press beside the boxes would put the caret in the nearest one.)
  on(
    document,
    "mousedown",
    (e) => {
      const t = e.target.nodeType == 1 ? e.target : e.target.parentElement;
      if (!store.erga || e.button || e.composedPath().includes(host) || t?.closest?.("body > section > .box, erga-steps")) return;
      e.preventDefault();
      e.stopPropagation();
    },
    true
  );
  on(
    window,
    "pointermove",
    (e) => {
      if (tapOn?.thumb != null && Math.hypot(e.clientX - tapOn.x, e.clientY - tapOn.y) > 6) {
        clearTimeout(hold);
        if (e.pointerType == "touch") tapOn = null;
        else beginThumbDrag(e);
      }
      if (!drag || e.pointerId != drag.id) {
        // (The box under the pointer shows its outline.)
        const el =
          drag || touch
            ? null
            : e.composedPath().includes(host)
              ? (e.composedPath()[0].closest?.(".fr")?._el ?? null)
              : (e.target.closest?.("body > section > .box") ?? null);
        if (el != hoverEl) (hoverEl = el), drawFrames();
        return;
      }
      // (A release that never came here, outside the window say: the drag ends where it is.)
      if (e.pointerType == "mouse" && e.buttons == 0) {
        const d = drag;
        drag = null;
        return void (d.moved ? d.h.end() : d.h.cancel());
      }
      const dx = e.clientX - drag.sx,
        dy = e.clientY - drag.sy;
      if (!drag.moved && Math.hypot(dx, dy) < 4) return;
      drag.moved = true;
      if (drag.h.client) drag.h.move(e.clientX, e.clientY);
      else drag.h.move(dx, dy, e);
    },
    true
  );
  const endPointer = (e) => {
    clearTimeout(hold);
    if (drag && e.pointerId == drag.id) {
      const d = drag;
      drag = null;
      if (e.type == "pointercancel" || !d.moved) d.h.cancel();
      else d.h.end();
      if (e.type == "pointerup" && !d.moved) d.tap?.();
    } else if (tapOn && e.type == "pointerup" && Math.hypot(e.clientX - tapOn.x, e.clientY - tapOn.y) < 10) {
      if ("box" in tapOn) tapOn.box ? objectMode(tapOn.box) : clearSel();
      else {
        setSel(null);
        deck.show(tapOn.thumb);
        film.focus();
      }
    }
    tapOn = null;
  };
  on(window, "pointerup", endPointer, true);
  on(window, "pointercancel", endPointer, true);
  on(filmEl, "touchmove", (e) => drag?.h.client && e.preventDefault(), { passive: false });
  // Two clicks on the empty slide: a text box there.
  on(document, "dblclick", (e) => {
    const s = slide(),
      r = s?.getBoundingClientRect();
    if (
      touch ||
      !s ||
      e.target.closest?.(".box") ||
      !e.target.closest?.("body") ||
      e.clientX < r.left ||
      e.clientX > r.right ||
      e.clientY < r.top ||
      e.clientY > r.bottom
    )
      return;
    act.addText({ x: ((e.clientX - r.left) / r.width) * 100, y: ((e.clientY - r.top) / r.height) * 100 });
  });
  let typedAt = 0;
  on(document, "beforeinput", () => (typedAt = Date.now()), true);
  on(document, "keydown", () => (typedAt = Date.now()), true);
  on(window, "pointerdown", () => acted++, true);
  // The caret says which box is typed in (a click in a text, Erga's own caret after an edit or an undo).
  // (Also at a key: one that comes at once after a click is before the browser's word of the new caret.)
  const caretBox = (key) => {
    const n = document.getSelection()?.focusNode,
      el = (n?.nodeType == 1 ? n : n?.parentElement)?.closest?.("body > section > .box");
    if (el && el.parentElement == slide() && textFocused(el)) {
      if (!(sel?.text && sel.el == el)) setSel({ el, text: true });
      else if (!key) followCaret(false, Date.now() - typedAt > 150), placeBoxbar();
    }
  };
  on(document, "selectionchange", () => caretBox());
  on(document, "focusout", (e) => {
    const el = e.target.closest?.("body > section > .box");
    if (!el || store.erga) return;
    setTimeout(() => {
      // (Not when the focus is on one of this editor's own controls: a menu's item, a bar's button.)
      if (!stopped && sel?.text && sel.el == el && document.activeElement != el && document.activeElement != host)
        setSel(el.isConnected && document.hasFocus() ? { el, text: false } : sel);
    });
  });

  /** A picture a person dropped or pasted on a plain server (store.js reads the file): a box at that point of the slide (percent), or in its middle. */
  async function addImage(img, at) {
    if (!img || !slide()) return say("That file is not an image this browser can read.");
    const ratio = img.width / img.height,
      w = r1(Math.max(2, Math.min(34, (60 * ratio * 9) / 16))),
      h = ((w / ratio) * 16) / 9;
    setSel(null);
    const to = at
      ? { x: clamp(at.x - w / 2, 0, 100 - w), y: clamp(at.y - h / 2, 0, Math.max(0, 100 - h)) }
      : { x: (100 - w) / 2, y: clamp(50 - h / 2, 4, 80) };
    if (!(await edit("add_image", { slide: deck.at + 1, file: img, x: r1(to.x), y: r1(to.y), w }))) return;
    const el = boxes().at(-1);
    if (el) objectMode(el);
  }
  store.listen(on, { undo: () => act.undo(), redo: () => act.redo(), addImage, slide });

  on(ed, "click", (e) => {
    // A slide in the list, pressed without a pointer (a screen reader): it shows. (A pointer's press is taken above.)
    const pick = e.detail === 0 && e.target.closest(".pick");
    if (pick) return (setSel(null), deck.show(+pick.closest(".thumb").dataset.i), film.focus());
    const b = e.target.closest("[data-act]");
    if (!b || b.disabled) return;
    const a = b.dataset.act,
      i = +b.dataset.i,
      // (Pressed with a key, or by a screen reader: the focus goes with it. A pointer leaves the caret in the text.)
      keyed = e.detail === 0,
      open = b.getAttribute("aria-expanded") == "true";
    closeMenu(keyed && a.startsWith("role-"));
    if (a == "add-slide") act.addSlide();
    else if (a == "add-text") act.addText();
    else if (a == "undo") act.undo();
    else if (a == "redo") act.redo();
    else if (a == "present") setSel(null), deck.present();
    else if (a == "edit-text") textMode(sel.el, "end");
    else if (a == "done") sel?.text ? objectMode(sel.el) : clearSel();
    else if (a == "fit" || a == "split") act[a](b.closest(".fr")._el);
    else if (a == "dup-box") act.dupBox();
    else if (a == "del-box") act.delBox();
    else if (a == "align") act.style({ align: ALIGNS[(ALIGNS.indexOf(alignOf(sel.el)) + 1) % 3] });
    else if (a == "role") {
      if (open) return;
      const now = roleOf(sel.el);
      kept = caretNow();
      openMenu(
        menu,
        b,
        Object.keys(ROLE).map((k) => ({ label: ROLE[k], act: "role-" + k, on: k == now })),
        bounds(),
        keyed
      );
    } else if (a.startsWith("role-")) act.style({ role: a.slice(5) });
    else if (a == "slide-more") open || slideMenu(i, b, keyed);
    else if (a == "slide-dup") act.dupSlide(i).then(film.focus);
    else if (a == "slide-del") act.delSlide(i).then(film.focus);
    else if (a == "slide-up") act.moveSlide(i, i - 1).then(film.focus);
    else if (a == "slide-down") act.moveSlide(i, i + 1).then(film.focus);
  });

  /** What the keys work on (keys.js). */
  const hands = {
    root,
    ed,
    menu,
    boxbar,
    deckbar,
    store,
    deck,
    film,
    act,
    boxes,
    inText,
    setSel,
    objectMode,
    clearSel,
    textMode,
    closeMenu,
    say,
    get sel() {
      return sel;
    },
    get phone() {
      return phone;
    },
    get drag() {
      return drag;
    },
    set drag(d) {
      drag = d;
    },
  };
  on(
    window,
    "keydown",
    (e) => {
      if (e.isComposing) return;
      acted++;
      caretBox(true);
      onKey(e, hands);
    },
    true
  );

  // ------------------------------------------------------------------ start, and stop
  on(window, "ergastep", () => {
    if (sel && sel.el.parentElement != slide()) setSel(null);
    film.mark(true);
    draw();
  });
  on(window, "ergaedit", () => (waiting ||= requestAnimationFrame(flush)));
  // The look changed (the system's, or Erga's own switch): what is drawn in the page's colours follows.
  on(matchMedia("(prefers-color-scheme: dark)"), "change", () => layout());
  const looks = new MutationObserver(() => layout());
  looks.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "class", "style"] });
  on(window, "resize", () => (layout(), film.mark(true), drawBars()));
  if (window.visualViewport) on(visualViewport, "resize", () => followCaret());
  document.documentElement.append(host);
  await Promise.all(
    [...root.querySelectorAll("link")].map(
      (l) =>
        new Promise((done) =>
          l.sheet ? done() : (l.addEventListener("load", done), l.addEventListener("error", done), setTimeout(done, 3000))
        )
    )
  );
  film.readCss();
  ed.hidden = false;
  layout();
  film.draw();
  draw();
  // Where the caret already is (Erga's editor was typing as the pencil went on). On a plain server an empty deck
  // gets it in its first box: there is nothing to do but type.
  document.dispatchEvent(new Event("selectionchange"));
  const first = boxes()[0];
  if (!store.erga && !touch && first && isText(first) && !deck.slides().some((x) => x.textContent.trim())) textMode(first, "end");

  return {
    unmount() {
      // (What a run of keys and the typing moved goes into the deck first.)
      if (run) endRun();
      sel = null;
      flowLook();
      stopped = true;
      clearTimeout(hold);
      cancelAnimationFrame(waiting);
      drag?.h.cancel();
      watch.disconnect();
      styles.disconnect();
      looks.disconnect();
      for (const off of offs) off();
      store.stop();
      document.adoptedStyleSheets = document.adoptedStyleSheets.filter((s) => s != sheet);
      host.remove();
      deck.changed();
    },
  };
}
