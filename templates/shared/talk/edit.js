// The talk's tools in the editor (talk.js loads this file when the editor first comes on): the strip under the top
// bars, with a chip for each stop in the talk's order and the controls that add a stop and lay the stops in rows; the
// selected stop's own bar over its upper edge (its layout, its paper's tone, a copy of it, whether the talk skips it, delete); and its corners (hands.js). An image of a
// stop, or of the canvas, is an item: a press selects it, the corners and the bar are then its own. The controls are Erga's (/erga/controls.js), on Erga's glass (/erga/erga.css).
// On a plain server ("?edit") the strip also has this page's own undo and redo, a copy to keep, and the way out: there
// the talk's edits (api.js) are made on the page in this browser.

import { button, icons, menuKey, openMenu, sep } from "../controls.js";
import { applyOps, downloadHtml, editorHistory, esc, loadApi } from "../local.js";
import { snapMove } from "../place.js";
import { turn } from "../stage.js";
import { ITEM_WIDTH, LEAST } from "./api.js";
import { hands } from "./hands.js";

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

const STYLE = `
:host { all: initial; }
.c { font: 500 13px/1 var(--erga-ui); color: var(--erga-soft); }
/* (A finger types in a short window: talk.js's seat.) */
.c.fold > :is(.strip, .bar) { display: none; }
[hidden] { display: none !important; }
/* The strip: under Erga's bars, in the part of the window that they and the agent's panel leave clear. The stops'
   chips scroll when there are many; the controls beside them always show. */
.strip { position: fixed; z-index: 2147483645; top: calc(8px + var(--erga-inset-top, 0px)); left: calc(50% + (var(--erga-inset-left, 0px) - var(--erga-inset-right, 0px)) / 2);
  transform: translateX(-50%); box-sizing: border-box; max-width: calc(100% - 16px - var(--erga-inset-left, 0px) - var(--erga-inset-right, 0px));
  display: flex; align-items: center; padding: 3.5px; -webkit-user-select: none; user-select: none; }
/* (A row wider than its room scrolls: its edge fades where more of it is out of sight.) */
.row { --l: #000; --r: #000; flex: 0 1 auto; min-width: 0; display: flex; align-items: center; gap: 2px; overflow-x: auto; scrollbar-width: none; touch-action: pan-x;
  -webkit-mask-image: linear-gradient(90deg, var(--l), #000 24px, #000 calc(100% - 24px), var(--r)); mask-image: linear-gradient(90deg, var(--l), #000 24px, #000 calc(100% - 24px), var(--r)); }
.row::-webkit-scrollbar { display: none; }
.row.more-l { --l: transparent; }
.row.more-r { --r: transparent; }
.acts { flex: none; display: flex; align-items: center; gap: 2px; }
.strip.live { transition: left 560ms var(--erga-move); }
.erga-btn:focus-visible { outline-offset: -2px; }
.chip { padding: 0 7.5px 0 6px; }
.chip b { display: grid; place-items: center; box-sizing: border-box; min-width: 18px; height: 18px; padding: 0 4px; border-radius: 9px;
  background: var(--erga-hover); font-size: 11px; font-weight: 600; font-variant-numeric: tabular-nums; }
.chip span { max-width: 13ch; overflow: hidden; text-overflow: ellipsis; }
.chip[aria-current="true"] { background: color-mix(in srgb, var(--erga-caret) 14%, transparent); color: var(--erga-link); }
.chip[aria-current="true"] b { background: var(--erga-link); color: var(--erga-pop-bg); }
.chip.out { opacity: .55; }
.chip.out span { text-decoration: line-through; }
.chip.lift { z-index: 2; opacity: .9; box-shadow: var(--erga-pop-shadow); cursor: grabbing; }
.chip.gap-l { box-shadow: -3px 0 0 -1px var(--erga-caret); }
.chip.gap-r { box-shadow: 3px 0 0 -1px var(--erga-caret); }
/* The selected stop's bar, over its upper edge; its menus open in a layer over the window. */
.bar { position: fixed; z-index: 2147483645; left: 0; top: 0; display: flex; align-items: center; gap: 2px; padding: 3.5px; white-space: nowrap; -webkit-user-select: none; user-select: none; }
.menus { position: fixed; inset: 0; z-index: 2147483646; pointer-events: none; }
.menus .erga-menu { pointer-events: auto; }
.say { position: fixed; z-index: 2147483645; left: 50%; bottom: 62px; transform: translateX(-50%); max-width: calc(100% - 32px); box-sizing: border-box; padding: 9px 12px; line-height: 1.35; }
/* A stop's corners (Erga's handles: erga.css): a drag on one sizes the stop. During that drag the layer has the
   pointer: one cursor over the window. */
.layer { position: fixed; inset: 0; z-index: 2147483644; pointer-events: none; }
.layer.dragging { pointer-events: auto; }
.erga-handle { left: 0; top: 0; padding: 0; }
.erga-handle:is(:focus-visible, .held) { outline: 2px solid var(--erga-caret); outline-offset: 3px; }
/* A stop whose text runs off it has a mark on its lower edge: a press splits the stop. */
.over { position: absolute; left: 0; top: 0; pointer-events: auto; padding: 0 9px 0 7px; gap: 6px; font: 500 12px/1 var(--erga-ui); color: var(--erga-ink); white-space: nowrap; }
.over i { width: 7px; height: 7px; border-radius: 50%; background: var(--erga-danger); }
.over span { padding: 0; }
.over:disabled { opacity: 1; cursor: default; }
/* A narrow window: the chips have a row of their own, and the controls are under it. */
@media (max-width: 640px) {
  .strip { flex-wrap: wrap; justify-content: center; row-gap: 2px; width: max-content; }
  .row { flex: 0 1 100%; }
  /* (No gap: the controls are one row under the chips in a phone's width.) */
  .acts { flex-wrap: wrap; justify-content: center; max-width: 100%; gap: 0; }
  .acts > .erga-sep:first-child { display: none; }
  .chip:not([aria-current="true"]) span, .add span, .tidy span { display: none; }
}
/* (A finger needs more room than a pointer.) */
@media (pointer: coarse) {
  .erga-btn { height: 40px; min-width: 36px; }
  .say { bottom: 72px; }
}
/* On paper: the page alone. */
@media print { .c { display: none; } }
/* (A finger moves a stop in the order with the two arrows; a pointer drags its chip.) */
@media not (any-pointer: coarse) { .by-finger { display: none; } }
@media (prefers-reduced-motion: reduce) { .strip.live { transition: none; } }
`;

/** The first block of a stop that goes to a new stop: its number among the stop's children (from 1); 0 for none. */
function splitAt(el, air) {
  const all = [...el.children].filter((c) => !c.localName.startsWith("erga-")),
    text = (c) => c.localName != "img",
    flow = (c) => text(c) && getComputedStyle(c).position != "absolute",
    // (Text that starts at the stop's edge is in its middle once it fits.)
    top = all.find(flow)?.offsetTop ?? 0,
    limit = el.clientHeight - air - (top < air ? air - top : 0),
    off = all.findIndex((c) => flow(c) && c.offsetTop + c.offsetHeight > limit),
    head = all.findIndex((c) => /^h[1-6]$/.test(c.localName)),
    from = Math.max(off, head >= 0 ? head + 2 : all.findIndex(text) + 1);
  return off >= 0 && from < all.length && all.slice(from).some(text) ? from + 1 : 0;
}
/**
 * For an agent, which cannot see a stop (window.talkOverflow, talk.js): the stops whose text still runs off them, in the
 * talk's order: each one's number and id, and `from` as split_stop takes it (none: no block can go to a new stop, the
 * text is to be shorter).
 */
export const over = (talk) =>
  talk.stops().flatMap((el, i) => {
    const from = el.hasAttribute("data-over") ? splitAt(el, talk.air(el)) : -1;
    return from < 0 ? [] : [{ stop: i + 1, ...(el.id && { id: el.id }), ...(from && { from }) }];
  });

/** The editor's tools: the strip, the corners, and (on a plain server) the page's own edits. `talk`: what talk.js gives them. */
export async function makeTools(talk) {
  const { stageEl, canvas, cam, erga, TEXT, stops, box, title, show, select, edit } = talk;
  /** The stops in a stop: its zoom-ins (data-in names the stop), and theirs. They go with it. */
  const within = (el) => {
    const out = [el];
    for (let n = 0; n < out.length; n++)
      if (out[n].id) for (const s of stops()) if (s.dataset.in == out[n].id && !out.includes(s)) out.push(s);
    return out.slice(1);
  };
  const api = erga ? null : await loadApi();
  const host = document.createElement("talk-tools"),
    root = host.attachShadow({ mode: "open" });
  // (Erga's look for the controls: a shadow root needs a link of its own for the classes. The strip shows once it has come.)
  const look = document.createElement("link");
  look.rel = "stylesheet";
  look.href = new URL("../erga.css", import.meta.url).href;
  const ready = new Promise((done) => {
    look.onload = look.onerror = done;
  });
  root.innerHTML = `<style>${STYLE}</style><div class="c"><div class="strip erga-glass" role="toolbar" aria-label="Stops" hidden><div class="row"></div><div class="acts"></div></div><div class="bar erga-glass" role="toolbar" aria-label="This stop" hidden></div><div class="say erga-pop" role="status" hidden></div><div class="layer"></div><div class="menus"><div class="erga-menu erga-pop" role="menu" hidden></div></div></div>`;
  root.prepend(look);
  document.documentElement.append(host);
  await ready;
  const strip = root.querySelector(".strip"),
    row = root.querySelector(".row"),
    acts = root.querySelector(".acts"),
    bar = root.querySelector(".bar"),
    menu = root.querySelector(".erga-menu"),
    sayEl = root.querySelector(".say"),
    layer = root.querySelector(".layer");
  requestAnimationFrame(() => requestAnimationFrame(() => strip.classList.add("live")));

  // An item: an image that is a child of the canvas, or of a stop that is not turned. `item` is the selected one.
  const isImage = (el) => el.localName == "img",
    hostOf = (img) => (img.parentElement == canvas ? null : img.parentElement),
    imagesOf = (host) => [...(host ?? canvas).children].filter(isImage),
    isItem = (el) => isImage(el) && (el.parentElement == canvas || (stops().includes(el.parentElement) && !box(el.parentElement).r));
  let item = null,
    // (What tells it from the others: its stop's place in the talk, c for the canvas, and its own among the images there.)
    itemAt = "";
  /** An item's box on the canvas, as the hands have a stop's. */
  function itemBox(img) {
    const host = hostOf(img),
      b = host ? box(host) : { x: 0, y: 0 };
    return {
      x: b.x + (host?.clientLeft ?? 0) + img.offsetLeft,
      y: b.y + (host?.clientTop ?? 0) + img.offsetTop,
      w: img.offsetWidth,
      // (An image that has not come has no height yet.)
      h: img.offsetHeight || img.offsetWidth,
      r: 0,
    };
  }
  /** What the edits call an item (api.js): its stop, 0 for the canvas, and its number among the images there. */
  const itemName = (img) => ({ stop: hostOf(img) ? talk.name(hostOf(img)) : 0, item: imagesOf(hostOf(img)).indexOf(img) + 1 });
  /** Selects an item (and its stop, where it is in one), or none. */
  function pick(img) {
    const host = img && hostOf(img);
    item = img;
    itemAt = img ? `${host ? stops().indexOf(host) : "c"} ${imagesOf(host).indexOf(img)}` : "";
    if (host && host != talk.cur) select(stops().indexOf(host));
    else paintTools();
  }
  const grip = hands(cam, layer, {
    box: (el) => (isImage(el) ? itemBox(el) : box(el)),
    // (In Erga the keys stay in the page's text, where Erga's undo hears them: a pressed corner is held, not focused.)
    held: !!erga,
    // (The caret goes with the held stop: an undo then leaves it there, and the talk on that stop.)
    hold: (el) => (isImage(el) ? hostOf(el) && talk.caretTo(hostOf(el)) : talk.caretTo(el)),
    moving: () => (talk.drawPath(), seatMarks(), seatBar()),
    carry: (el) => (isImage(el) ? [] : within(el)),
    // An image's least and most width: the edit place_item's (api.js).
    range: (el) => (!isImage(el) ? null : hostOf(el) ? ITEM_WIDTH["%"].map((p) => (hostOf(el).clientWidth * p) / 100) : ITEM_WIDTH.px),
    commit(el, to, kind) {
      const i = stops().indexOf(el);
      if (i >= 0) return edit("place", "place_stop", { stop: talk.name(el), x: to.x, y: to.y, width: to.w }, i);
      if (!isImage(el)) return;
      // In a stop, an image's place is in % of the stop: of its width, and its top of its height. A move keeps its
      // width as it is; an image with no place of its own (in the stop's flow, or where a layout puts it) gets it whole.
      const host = hostOf(el),
        b = host && box(host),
        pct = (v, of) => Math.round((v / of) * 1000) / 10,
        at = host
          ? { x: pct(to.x - b.x - host.clientLeft, host.clientWidth), y: pct(to.y - b.y - host.clientTop, host.clientHeight) }
          : { x: to.x, y: to.y },
        whole = kind == "size" || !(el.style.position == "absolute" && el.style.left && el.style.top && el.style.width);
      edit(
        "item",
        "place_item",
        { ...itemName(el), ...at, ...(whole ? { width: host ? pct(to.w, host.clientWidth) : to.w } : {}) },
        talk.at
      );
    },
    tap: (el) => (isImage(el) ? pick(el) : select(stops().indexOf(el))),
    start: (el) => (isImage(el) ? pick(el) : select(stops().indexOf(el))),
    // A stop that moves falls into line with the other stops: an edge to an edge, a middle to a middle. Not a turned
    // stop, or under a turned camera; and not with Alt (or ⌘) down.
    snap(el, from, dx, dy, e) {
      if (isImage(el) || from.r || cam.cam.r || e.altKey || e.metaKey) return null;
      const mine = within(el),
        others = stops()
          .filter((s) => s != el && !mine.includes(s))
          .map(box)
          .filter((b) => !b.r);
      return snapMove(others, from, dx, dy, 6 / cam.cam.s);
    },
  });

  // A stop whose text still runs off it at its smallest size (talk.js: data-over) has a mark on its lower edge. A press
  // splits the stop: the blocks that have no room go to a new stop after it (api.js, split_stop). The stop keeps its
  // heading and a block under it: where no other block could go, there is nothing to split, and the mark only says so.
  const marks = layer.appendChild(document.createElement("div"));
  let marked = "";
  function paintMarks() {
    const html = !talk.editing()
      ? ""
      : stops()
          .map((el, i) => {
            if (!el.hasAttribute("data-over")) return "";
            const from = splitAt(el, talk.air(el));
            return from
              ? `<button type="button" class="erga-btn erga-glass over" data-stop="${i}" data-from="${from}" title="This stop has more text than it holds. Split it: what has no room goes to a new stop after it."><i></i><span>Split</span></button>`
              : `<button type="button" class="erga-btn erga-glass over" data-stop="${i}" disabled title="This stop has more text than it holds."><i></i><span>Too long</span></button>`;
          })
          .join("");
    if (html != marked) marks.innerHTML = marked = html;
    seatMarks();
  }
  /** Each mark, in the middle of its stop's lower edge, where the stop shows now. */
  function seatMarks() {
    for (const b of marks.children) {
      const el = stops()[+b.dataset.stop];
      if (!el) continue;
      const at = grip.where(el) ?? box(el),
        d = turn(0, at.h / 2, at.r),
        p = cam.screen(at.x + at.w / 2 + d.x, at.y + at.h / 2 + d.y);
      b.style.transform = `translate(${p.x}px, ${p.y}px) translate(-50%, -50%)`;
    }
  }
  marks.addEventListener("click", (e) => {
    const b = e.target.closest(".over[data-from]"),
      el = b && stops()[+b.dataset.stop];
    if (el) edit("add", "split_stop", { stop: talk.name(el), from: +b.dataset.from }, +b.dataset.stop + 1);
  });

  // The strip: a chip for each stop in the talk's order (a press goes to it, a drag moves it in the order); beside
  // them a new stop after the current one, and for a finger, which drags no chip, the current stop's earlier and
  // later. On a plain server also this page's own undo and redo, a copy to keep, and the way out. Each part is built again only when it would differ.
  let shown = "";
  function paintTools() {
    const on = talk.editing(),
      all = stops(),
      n = all.length,
      at = talk.at;
    strip.hidden = !on;
    paintMarks();
    // The selected item is of the current stop, or of the canvas.
    if (item && (!on || !isItem(item) || (hostOf(item) ?? talk.cur) != talk.cur)) item = null;
    paintBar();
    // (The stop's number tells it: the editor may write its element anew after an edit.)
    grip.select(on ? (item ?? talk.cur) : null, on ? (item ? itemAt : at) : null);
    if (!on || drag) return;
    const chips = all
      .map((el, i) => {
        const name = title(el, i);
        return `<button type="button" class="erga-btn chip${talk.skipped(el, all) ? " out" : ""}" data-i="${i}"${i == at ? ' aria-current="true" aria-keyshortcuts="Alt+ArrowLeft Alt+ArrowRight"' : ""} aria-label="Stop ${i + 1}: ${esc(name)}" title="${esc(name)}"><b>${i + 1}</b><span>${esc(name)}</span></button>`;
      })
      .join("");
    const mini = (act, name, icon, off) => button({ icon, name, act, disabled: off }).html;
    const finger = (act, name, icon, off) => button({ icon, name, act, disabled: off, cls: "by-finger" }).html;
    const controls =
      sep +
      (n
        ? finger("earlier", "Move this stop earlier", icons.back, at == 0) +
          finger("later", "Move this stop later", icons.next, at == n - 1)
        : "") +
      button({ icon: icons.plus, label: "Stop", name: "Add a stop after this one", act: "add", cls: "add" }).html +
      button({ icon: icons.rows, label: "Tidy", name: "Lay the stops in rows", act: "tidy", cls: "tidy", disabled: n < 2 }).html +
      (example() ? button({ label: "Start blank", name: "Take the example away: one empty stop", act: "blank" }).html : "") +
      (erga
        ? ""
        : sep +
          mini("undo", "Undo", icons.undo, !past.length) +
          mini("redo", "Redo", icons.redo, !future.length) +
          mini("save", "Save a copy of this page", icons.download) +
          button({ label: "Done", name: "Leave the editor", act: "done" }).html);
    if (chips + controls == shown) return;
    shown = chips + controls;
    const a = root.activeElement,
      focus = a?.dataset.act ? `[data-act="${a.dataset.act}"]` : a?.dataset.i ? `.chip[data-i="${a.dataset.i}"]` : null;
    row.innerHTML = chips;
    acts.innerHTML = controls;
    if (focus) giveKeys(focus);
    const now = row.querySelector('[aria-current="true"]');
    if (now && row.scrollWidth > row.clientWidth) row.scrollLeft = clamp(now.offsetLeft - 40, 0, row.scrollWidth);
    fade();
  }
  // The selected stop's bar: its layout and its paper's tone (a menu each), a copy of it, a zoom-in on it, skip and
  // delete. It sits over the stop's upper edge, in the window, under the strip. A selected item has the bar: its shape
  // (a menu) and its delete, over its own upper edge.
  const LAYOUT = { text: "Text", title: "Title", split: "Split", stat: "Number", quote: "Quote", blank: "Blank" },
    TONE = { paper: "Paper", soft: "Soft", accent: "Accent", ink: "Ink", open: "No paper" },
    SHAPE = { whole: "Whole", square: "Square", wide: "Wide", tall: "Tall", round: "Round" },
    MENUS = { layout: LAYOUT, tone: TONE, shape: SHAPE };
  /** An image's shape, as the edit place_item names it (api.js); "": a ratio that is none of them. */
  const shapeOf = (img) => {
    if (!img.style.aspectRatio) return "whole";
    const [a, b = 1] = img.style.aspectRatio.split("/").map(Number);
    return { 100: img.style.borderRadius == "50%" ? "round" : "square", 178: "wide", 75: "tall" }[Math.round((a / b) * 100)] ?? "";
  };
  /** A stop's look, as the edit style_stop names it (api.js). */
  const lookOf = (el) => ({
    layout: Object.keys(LAYOUT).find((c) => el.classList.contains(c)) ?? "text",
    tone: el.classList.contains("open") ? "open" : el.dataset.tone || "paper",
  });
  let barShown = "",
    barOf = null;
  function paintBar() {
    // (A menu is of one stop: it closes when another is the current one.)
    if (barOf != talk.cur) closeMenu();
    barOf = talk.cur;
    const html =
      !talk.editing() || !talk.cur
        ? ""
        : item
          ? button({ label: "Shape", name: "This image's shape", act: "shape", menu: true }).html +
            sep +
            button({ icon: icons.trash, name: "Delete this image", act: "item-delete" }).html
          : button({ label: "Layout", name: "This stop's layout", act: "layout", menu: true }).html +
            button({ label: "Tone", name: "The tone of this stop's paper", act: "tone", menu: true }).html +
            sep +
            button({ icon: icons.dup, name: "Duplicate this stop", act: "dup" }).html +
            // (A zoom-in is not turned: a turned stop has none from here.)
            button({ icon: icons.zoom, name: "Zoom in on a part of this stop", act: "zoom", disabled: !roomIn(talk.cur) }).html +
            // (Not the last stop that the talk gives; and a zoom-in goes with the stop it is in.)
            button({
              icon: icons.skip,
              name: "Skip this stop in the talk",
              act: "skip",
              pressed: talk.skipped(talk.cur),
              disabled: skips(talk.cur) ? false : talk.skipped(talk.cur) || !stays(),
            }).html +
            button({ icon: icons.trash, name: "Delete this stop", act: "delete", disabled: !stays() }).html;
    if (html != barShown) {
      const a = root.activeElement,
        focus = bar.contains(a) ? `.bar [data-act="${a.dataset.act}"]` : null;
      closeMenu();
      bar.innerHTML = barShown = html;
      bar.setAttribute("aria-label", item ? "This image" : "This stop");
      if (focus) giveKeys(focus);
    }
    seatBar();
  }
  function seatBar() {
    const el = item ?? talk.cur;
    bar.hidden = !barShown || !el;
    if (bar.hidden) return;
    const at = grip.where(el) ?? (item ? itemBox(el) : box(el)),
      edge = (side) => {
        const d = turn(0, (side * at.h) / 2, at.r);
        return cam.screen(at.x + at.w / 2 + d.x, at.y + at.h / 2 + d.y);
      },
      p = edge(-1),
      x = clamp(p.x - bar.offsetWidth / 2, 8, Math.max(8, innerWidth - bar.offsetWidth - 8)),
      least = strip.getBoundingClientRect().bottom + 6,
      over = p.y - bar.offsetHeight - 10,
      // (An image with no room over it, under the strip, has its bar under it: never on it.)
      y = item && over < least ? edge(1).y + 10 : Math.max(over, least);
    bar.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`;
  }
  function closeMenu() {
    menu.hidden = true;
    for (const b of bar.querySelectorAll('[aria-expanded="true"]')) b.setAttribute("aria-expanded", "false");
  }
  bar.addEventListener("click", (e) => {
    const b = e.target.closest("[data-act]"),
      name = b?.dataset.act;
    if (!MENUS[name]) return void (name && act(name));
    const open = b.getAttribute("aria-expanded") == "true";
    closeMenu();
    if (open) return;
    const now = name == "shape" ? shapeOf(item) : lookOf(talk.cur)[name],
      items = Object.entries(MENUS[name]).map(([id, label]) => ({
        act: "look",
        label,
        on: id == now,
        data: { kind: name, id },
      }));
    // (A menu that a key opened takes the keys: e.detail is 0 for a key's click.)
    openMenu(menu, b, items, { left: 0, top: 0, width: innerWidth, height: innerHeight }, e.detail == 0);
  });
  menu.addEventListener("click", (e) => {
    const m = e.target.closest(".erga-mi"),
      el = talk.cur;
    if (!m || !el) return;
    const from = bar.querySelector('[aria-expanded="true"]');
    closeMenu();
    from?.focus({ preventScroll: true });
    const { kind, id } = m.dataset;
    if (kind == "shape") {
      if (item && shapeOf(item) != id) edit("item", "place_item", { ...itemName(item), shape: id }, talk.at);
    } else if (lookOf(el)[kind] != id) edit("look", "style_stop", { stop: talk.name(el), [kind]: id }, talk.at);
  });
  menu.addEventListener("keydown", (e) => {
    if (menuKey(menu, e)) return void e.preventDefault();
    if (e.key != "Escape") return;
    e.preventDefault();
    e.stopPropagation();
    const from = bar.querySelector('[aria-expanded="true"]');
    closeMenu();
    from?.focus({ preventScroll: true });
  });
  // A press anywhere else closes the menu.
  addEventListener(
    "pointerdown",
    (e) => {
      const path = e.composedPath();
      if (!menu.hidden && !path.includes(menu) && !path.includes(bar)) closeMenu();
    },
    true
  );
  /** The chips' row scrolls when it has no room for them all: its edge fades where more of it is out of sight. */
  function fade() {
    row.classList.toggle("more-l", row.scrollLeft > 1);
    row.classList.toggle("more-r", row.scrollLeft < row.scrollWidth - row.clientWidth - 1);
  }
  row.addEventListener("scroll", fade, { passive: true });
  addEventListener("resize", fade);
  /**
   * The talk is still the template's example: as many stops, and as many letters in them, as the canvas says
   * (data-example="5 300"). The strip then offers to start blank.
   */
  const example = () =>
    canvas.dataset.example == `${stops().length} ${stops().reduce((n, s) => n + s.textContent.replace(/\s/g, "").length, 0)}`;
  /** The stops that stay when the current one is deleted: all but it and its zoom-ins. */
  const left = () => {
    const gone = talk.cur ? [talk.cur, ...within(talk.cur)] : [];
    return stops().filter((s) => !gone.includes(s));
  };
  /** Whether a stop takes a zoom-in from its bar: it is not turned, and a quarter of its width is a stop's width. */
  const roomIn = (el) => !box(el).r && box(el).w >= 4 * LEAST;
  /**
   * A place for a zoom-in on a stop: a quarter of its width, in the first of its corners (the lower right first, where
   * the text seldom is) that no stop in it lies on.
   */
  function partOf(el) {
    const b = box(el),
      w = b.w / 4,
      h = b.h / 4,
      taken = within(el).map(box),
      spots = [
        [0.7, 0.7],
        [0.05, 0.7],
        [0.7, 0.05],
        [0.05, 0.05],
        [0.375, 0.7],
        [0.375, 0.05],
      ].map(([fx, fy]) => ({ x: b.x + b.w * fx, y: b.y + b.h * fy })),
      free = (p) => taken.every((t) => p.x + w <= t.x || t.x + t.w <= p.x || p.y + h <= t.y || t.y + t.h <= p.y),
      at = spots.find(free) ?? spots[0];
    return { x: Math.round(at.x), y: Math.round(at.y), width: Math.round(w) };
  }
  /** Whether a stop has the class skip of its own; and whether the talk still gives a stop with the current one gone. */
  const skips = (el) => el.classList.contains("skip"),
    stays = () => left().some((s) => !talk.skipped(s));
  function act(name) {
    const n = talk.at + 1,
      all = stops(),
      count = all.length,
      me = talk.cur && talk.name(talk.cur);
    if (name == "add") edit("add", "add_stop", { after: count ? me : 0 }, count ? n : 0);
    // (The copy comes after the stop and the stops in it.)
    else if (name == "dup" && me)
      edit("copy", "duplicate_stop", { stop: me }, Math.max(...[talk.cur, ...within(talk.cur)].map((s) => all.indexOf(s))) + 1);
    // (The zoom-in comes after the stop and the stops in it, and the talk goes there.)
    else if (name == "zoom" && me && roomIn(talk.cur)) {
      const last = Math.max(...[talk.cur, ...within(talk.cur)].map((s) => all.indexOf(s)));
      edit("add", "add_stop", { after: talk.name(all[last]), ...partOf(talk.cur) }, last + 1);
    } else if (name == "blank") edit("add", "start_blank", {}, 0);
    else if (name == "tidy") edit("tidy", "tidy_stops", {}, talk.at);
    else if (name == "skip" && me) edit("look", "style_stop", { stop: me, skip: !skips(talk.cur) }, talk.at);
    else if (name == "item-delete" && item) {
      const it = itemName(item);
      pick(null);
      edit("item", "delete_item", it, talk.at);
    } else if (name == "delete" && stays()) {
      // (The talk is then at the stop before, of those that stay.)
      const stay = left(),
        before = all.slice(0, n - 1).findLast((s) => stay.includes(s));
      edit("delete", "delete_stop", { stop: me }, Math.max(0, stay.indexOf(before)));
    } else if (name == "earlier" && n > 1) edit("order", "move_stop", { stop: me, to: n - 1 }, n - 2);
    else if (name == "later" && n < count) edit("order", "move_stop", { stop: me, to: n + 1 }, n);
    else if (name == "undo") undo();
    else if (name == "redo") redo();
    else if (name == "save") save();
    else if (name == "done") leave();
  }
  // A press anywhere but on the selected item, its corners, its bar or the bar's menu lets the item go. With an item selected, Delete
  // (or Backspace) takes it out, Esc lets it go, and a key that types is the text's again.
  addEventListener(
    "pointerdown",
    (e) => {
      const path = e.composedPath();
      if (
        item &&
        !path.includes(item) &&
        !path.includes(bar) &&
        !path.includes(menu) &&
        !path.some((n) => n.classList?.contains("erga-handle"))
      )
        pick(null);
    },
    true
  );
  addEventListener(
    "keydown",
    (e) => {
      if (!item || e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || root.activeElement) return;
      const out = e.key == "Delete" || e.key == "Backspace";
      if (!out && e.key != "Escape") return void (e.key.length == 1 && pick(null));
      e.preventDefault();
      e.stopPropagation();
      if (out) act("item-delete");
      else pick(null);
    },
    true
  );
  // A press on the strip keeps the caret where it is, in the stop's text.
  host.addEventListener("mousedown", (e) => e.preventDefault());
  // In the strip and in the stop's bar, ← and → (Home and End) go from one control to the next, as in any toolbar.
  for (const tools of [strip, bar])
    tools.addEventListener("keydown", (e) => {
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key) || e.ctrlKey || e.metaKey) return;
      // With Alt, ← and → move this stop earlier and later in the talk: what a drag on its chip does, with keys.
      if (e.altKey) {
        if (!e.key.startsWith("Arrow")) return;
        e.preventDefault();
        e.stopPropagation();
        return void act(e.key == "ArrowLeft" ? "earlier" : "later");
      }
      const all = [...tools.querySelectorAll("button:not(:disabled)")].filter((b) => b.offsetParent),
        i = all.indexOf(root.activeElement);
      if (i < 0) return;
      e.preventDefault();
      e.stopPropagation();
      all[e.key == "Home" ? 0 : e.key == "End" ? all.length - 1 : clamp(i + (e.key == "ArrowLeft" ? -1 : 1), 0, all.length - 1)].focus();
    });
  let drag = null,
    dragged = false;
  strip.addEventListener("click", (e) => {
    if (dragged) return void (dragged = false);
    const chip = e.target.closest(".chip"),
      name = e.target.closest("[data-act]")?.dataset.act;
    if (chip) void show(+chip.dataset.i);
    else if (name) act(name);
  });
  // A drag on a chip (a mouse or a pen) moves its stop in the order: a line shows where it goes.
  row.addEventListener("pointerdown", (e) => {
    const chip = e.target.closest(".chip");
    if (chip && e.pointerType != "touch" && e.button == 0)
      drag = { from: +chip.dataset.i, x0: e.clientX, id: e.pointerId, to: null, on: false };
  });
  row.addEventListener("pointermove", (e) => {
    const d = drag;
    if (!d || d.id != e.pointerId) return;
    if (!d.on) {
      if (Math.abs(e.clientX - d.x0) < 6) return;
      d.on = true;
      row.setPointerCapture(e.pointerId);
    }
    const chips = [...row.querySelectorAll(".chip")];
    for (const chip of chips) chip.classList.remove("gap-l", "gap-r");
    chips[d.from].classList.add("lift");
    chips[d.from].style.translate = `${e.clientX - d.x0}px 0`;
    let to = 0;
    chips.forEach((chip, i) => {
      if (i == d.from) return;
      const b = chip.getBoundingClientRect();
      if (e.clientX > b.left + b.width / 2) to = i < d.from ? i + 1 : i;
    });
    d.to = to;
    if (to != d.from) chips[to].classList.add(to > d.from ? "gap-r" : "gap-l");
  });
  const drop = (e) => {
    const d = drag;
    if (!d || d.id != e.pointerId) return;
    drag = null;
    if (!d.on) return;
    // (The click that follows the drag is not a press on the chip.)
    dragged = true;
    setTimeout(() => (dragged = false));
    shown = "";
    paintTools();
    if (e.type == "pointerup" && d.to != null && d.to != d.from)
      edit("order", "move_stop", { stop: talk.name(stops()[d.from]), to: d.to + 1 }, d.to);
  };
  row.addEventListener("pointerup", drop);
  row.addEventListener("pointercancel", drop);
  // Esc during a drag of a chip puts the chip back (before the talk's own keys see it).
  addEventListener(
    "keydown",
    (e) => {
      const d = drag;
      if (e.key != "Escape" || !d?.on) return;
      e.preventDefault();
      e.stopPropagation();
      drag = null;
      if (row.hasPointerCapture(d.id)) row.releasePointerCapture(d.id);
      // (The click that may follow, when the hand lets go, is not a press on a chip.)
      dragged = true;
      addEventListener("pointerup", () => setTimeout(() => (dragged = false)), { once: true, capture: true });
      shown = "";
      paintTools();
    },
    true
  );

  // ---- on a plain server: the page's own edits, made on the page in this browser, with undo, redo and a copy to keep

  /** A few words to the person, for a few seconds. */
  let saying = 0;
  function say(text) {
    sayEl.textContent = text;
    sayEl.hidden = false;
    clearTimeout(saying);
    saying = setTimeout(() => (sayEl.hidden = true), 5000);
  }
  /** The stage (or a copy of the page that holds one) as the page's source has it: without what the scripts add. */
  function clean(top) {
    const s = top.matches(".stage") ? top : top.querySelector(".stage");
    s.classList.remove("overview", "editing", "dragging");
    const cv = s.querySelector(".canvas");
    cv.removeAttribute("style");
    cv.querySelector(":scope > svg.path")?.replaceChildren();
    for (const el of cv.querySelectorAll(".current")) el.classList.remove("current");
    for (const name of ["data-n", "data-fit", "data-over"]) for (const el of cv.querySelectorAll(`[${name}]`)) el.removeAttribute(name);
    for (const el of cv.querySelectorAll("[contenteditable]")) {
      el.removeAttribute("contenteditable");
      // (The browser leaves a line break in a text that was emptied.)
      if (el.childNodes.length == 1 && el.firstChild.nodeName == "BR") el.replaceChildren();
    }
    for (const el of s.querySelectorAll(":scope > [data-depth]")) {
      el.style.removeProperty("transform");
      if (!el.getAttribute("style")) el.removeAttribute("style");
    }
    return top;
  }
  const past = [],
    future = [];
  /** The canvas as it is now, and the stop the talk is at. */
  const snap = () => ({ html: clean(stageEl.cloneNode(true)).querySelector(".canvas").innerHTML, at: talk.at });
  /** Keeps the canvas as it is now, before a change to it. */
  function record() {
    const s = snap();
    if (past.at(-1)?.html != s.html) past.push(s);
    if (past.length > 200) past.shift();
    future.length = 0;
  }
  function restore(from, to) {
    if (!from.length) return;
    to.push(snap());
    const s = from.pop();
    // (The stop that the change was on is the current one again.)
    talk.backTo(s.at);
    canvas.innerHTML = s.html;
  }
  const undo = () => restore(past, future);
  const redo = () => restore(future, past);
  // An element goes with the white space before it (its line's indentation): the page's code keeps its lines, as
  // Erga writes them.
  const lead = (n) => (n?.previousSibling?.nodeType == 3 && !n.previousSibling.data.trim() ? n.previousSibling : null),
    padOf = (n) => /\n([ \t]*)$/.exec(lead(n)?.data ?? "")?.[1] ?? "";
  /** One of the talk's edits (api.js), made on the page: its operations, each on the element that its selector names. */
  function apply(name, input) {
    const ops = api.apply(clean(stageEl.cloneNode(true)).outerHTML, name, input);
    if (!Array.isArray(ops)) {
      talk.forget();
      return void say(ops?.refused ?? "The edit did nothing.");
    }
    record();
    const added = applyOps(ops, { strict: false, indent: true });
    // The caret is at the end of a new stop's first text: its empty title, or the first words of a copy.
    const first = added?.matches(".stop") ? added.querySelector(TEXT) : null;
    if (first) {
      arm();
      first.focus({ preventScroll: true });
      getSelection()?.collapse(first, first.childNodes.length);
    }
  }
  /** The stops' text takes typing (plain text). */
  const PLAIN = (() => {
    const d = document.createElement("div");
    d.setAttribute("contenteditable", "plaintext-only");
    return d.contentEditable == "plaintext-only" ? "plaintext-only" : "true";
  })();
  function arm() {
    for (const t of canvas.querySelectorAll(TEXT)) {
      if (!t.closest(".stop") || t.querySelector(TEXT)) continue;
      if (talk.own && t.getAttribute("contenteditable") != PLAIN) t.setAttribute("contenteditable", PLAIN);
      else if (!talk.own && t.hasAttribute("contenteditable")) t.removeAttribute("contenteditable");
    }
  }
  function leave() {
    talk.leave();
    arm();
  }
  /** Downloads the page as it is now: index.html, for the talk's folder. */
  function save() {
    const page = document.documentElement.cloneNode(true);
    for (const el of page.querySelectorAll("erga-steps, talk-tools")) el.remove();
    page.classList.remove("dragging", "stage-pan");
    if (!page.getAttribute("class")) page.removeAttribute("class");
    const html = clean(page)
      .outerHTML.replace(/^(<html[^>]*>)(?=<head)/, "$1\n")
      .replace(/\s*<\/body>\s*<\/html>$/, "\n</body>\n</html>");
    downloadHtml(`<!doctype html>\n${html}\n`, "index.html", 1000);
    say("Saved a copy: index.html. Put it in the talk's folder.");
  }
  if (!erga) {
    // Typing: a pause, or another block, starts a new step of undo. Enter starts a new line of text after this one;
    // Backspace in an empty one takes it out. ⌘Z and ⌘⇧Z (Ctrl elsewhere) undo and redo.
    let typed = null,
      typedAt = 0;
    canvas.addEventListener("beforeinput", (e) => {
      if (!talk.own) return;
      // (The browser's own Undo and Redo, from its menu: this page's.)
      if (e.inputType == "historyUndo" || e.inputType == "historyRedo") {
        e.preventDefault();
        return void (e.inputType == "historyUndo" ? undo() : redo());
      }
      const t = performance.now();
      if (e.target != typed || t - typedAt > 1000) record();
      typed = e.target;
      typedAt = t;
    });
    canvas.addEventListener("keydown", (e) => {
      const t = talk.own && e.target.closest?.(TEXT);
      if (!t || e.isComposing) return;
      if (e.key == "Enter" && !e.shiftKey) {
        e.preventDefault();
        record();
        const line = document.createElement(t.tagName == "LI" ? "li" : "p");
        t.after(document.createTextNode("\n" + padOf(t)), line);
        arm();
        line.focus({ preventScroll: true });
      } else if (e.key == "Backspace" && !t.textContent) {
        e.preventDefault();
        // (A stop keeps its one heading, which names it, and its last text.)
        const stop = t.closest(".stop");
        if (stop.querySelectorAll(TEXT).length < 2 || (t.matches("h1, h2, h3") && stop.querySelectorAll("h1, h2, h3").length < 2)) return;
        record();
        const all = [...t.closest(".stop").querySelectorAll(TEXT)],
          to = all[all.indexOf(t) - 1] ?? all[all.indexOf(t) + 1],
          list = t.parentElement;
        lead(t)?.remove();
        t.remove();
        // (A list with no item left goes with its last item.)
        if (list.matches("ul, ol") && !list.children.length) list.remove();
        to.focus({ preventScroll: true });
        getSelection()?.selectAllChildren(to);
        getSelection()?.collapseToEnd();
      } else if (e.key == "Escape") t.blur();
    });
    addEventListener("keydown", (e) => {
      if (!talk.own || !(e.metaKey || e.ctrlKey) || e.altKey) return;
      const k = e.key.toLowerCase();
      if (k != "z" && k != "y") return;
      e.preventDefault();
      if (k == "y" || e.shiftKey) redo();
      else undo();
    });
  } else {
    // ⌘Z and ⌘⇧Z (Ctrl elsewhere) with the keys outside the page's text (after Esc, or on a control of the strip):
    // Erga's editor undoes or redoes its last step, as it does from the text.
    addEventListener("keydown", (e) => {
      const t = e.composedPath()[0];
      if (!talk.editing() || e.defaultPrevented || e.altKey || !(e.metaKey || e.ctrlKey) || e.key.toLowerCase() != "z") return;
      if (t instanceof Element && (t.isContentEditable || t.closest("input, textarea, select"))) return;
      e.preventDefault();
      editorHistory(e.shiftKey ? "historyRedo" : "historyUndo");
    });
  }
  /**
   * The control of the tools that has the keys now (a corner, a button of the strip): what gives them back to it,
   * after an edit that put the caret in the page. None has them: null.
   */
  function focus() {
    const a = root.activeElement;
    if (!a) return null;
    const find = a.dataset.handle
      ? `.erga-handle[data-handle="${a.dataset.handle}"]`
      : a.dataset.act
        ? `[data-act="${a.dataset.act}"]`
        : // (The current stop's chip, wherever the edit takes it.)
          a.getAttribute("aria-current")
          ? '.chip[aria-current="true"]'
          : `.chip[data-i="${a.dataset.i}"]`;
    return () => giveKeys(find);
  }
  /** Gives the keys to a control of the tools. A button that is off now: the one before it that is on, else the one after. */
  function giveKeys(find) {
    const el = root.querySelector(find);
    if (!el?.disabled) return void el?.focus({ preventScroll: true });
    const all = [...acts.querySelectorAll("button")],
      i = all.indexOf(el),
      on = (b) => !b.disabled;
    (all.slice(0, i).reverse().find(on) ?? all.slice(i + 1).find(on))?.focus({ preventScroll: true });
  }
  return {
    hands: { ...grip, seat: () => (grip.seat(), seatMarks(), seatBar()) },
    paint: paintTools,
    apply,
    arm,
    focus,
    height: () => (strip.hidden ? 0 : strip.offsetHeight),
    /** The strip and the bar out of sight, while a finger types in a short window. */
    fold: (on) => void root.querySelector(".c").classList.toggle("fold", on),
    dup: () => act("dup"),
    isItem,
    itemName,
  };
}
