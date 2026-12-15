// The deck (index.html): each <section class="slide"> in <body> is a 16:9 slide, shown one at a time, the slide in the
// address (#3). This script shows the slide, gives Erga its steps (window.ergaSteps: erga/steps draws back, forward
// and the list), presents (the slide alone on black: a click, a swipe or a key steps), and says where a dropped
// image lands (window.ergaDrop). The deck's editor is not here: it loads from /erga/deck/ when the pencil goes on.
//
// Who turns the pencil on: in Erga, Erga does (window.ergaEditor.editing), and full screen is Erga's own button. On a
// plain server the page has a pencil of its own (top right); what a person changes there stays in that browser
// (localStorage) until they download the deck. An empty deck opens in the editor, as there is nothing to read.
//
// Trap: nothing here or in the editor changes a slide's own elements to draw itself (no class, no hidden attribute):
// Erga's editor would never save it, and a copy of the deck would carry it. What shows is set in a style sheet of the
// script's own (document.adoptedStyleSheets).

import { button as make, icons as icon } from "../controls.js";
import { downloadHtml, storeGet, storeRemove, storeSet } from "../local.js";

/** A button, as HTML (the bars here are written as one string, and hear their clicks by data-act). */
const button = (o) => make(o).html;
const reader = window.__ergaReader;
const inErga = !!reader;
const shell = reader?.config?.shell;
// The deck has an editor of its own (the boxes, the slides), and Erga's text editor types in the boxes. Each box is a
// text of its own: no key joins it to another box, and the caret leaves it only by a click.
window.ergaEditor?.register({ text: true, scope: "body > section > *" });

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const slides = () => [...document.querySelectorAll("body > section")];
/** The slide in the address, and its part (both from 0): #3 is slide 3, #3.2 its second part. */
const hashAt = () => {
  const [, n, p] = /^#(\d+)(?:\.(\d+))?$/.exec(location.hash) ?? [];
  return [Math.max(0, (Number(n) || 1) - 1), Math.max(0, (Number(p) || 1) - 1)];
};

/** A copy of an element as the deck's file has it: without what an editor adds while it works. */
function clean(el) {
  const copy = el.cloneNode(true);
  for (const e of [copy, ...copy.querySelectorAll("*")]) {
    if (e != copy && e.localName.startsWith("erga-")) {
      e.remove();
      continue;
    }
    // What an editor puts on while it works: Erga's marks (data-erga-noedit is the page's own word, in its file: it
    // stays), and on a box, that the browser types in it.
    const box = e.parentNode == copy;
    for (const a of [...e.attributes])
      if ((a.name.startsWith("data-erga") && a.name != "data-erga-noedit") || (box && a.name == "contenteditable"))
        e.removeAttribute(a.name);
    e.classList.remove("erga-empty", "erga-locked");
    if (!e.classList.length) e.removeAttribute("class");
    // (A browser keeps a <br> in a paragraph it emptied.)
    if (e.localName == "br" && e.parentNode.childNodes.length == 1) e.remove();
  }
  return copy;
}
const sourceOf = () =>
  slides()
    .map((s) => clean(s).outerHTML)
    .join("\n");
const isEmpty = () => !slides().some((s) => s.textContent.trim() || s.querySelector("img, svg, video, canvas"));

// ---------------------------------------------------------------- what a person changed, on a plain server

const KEY = "deck:" + location.pathname;
/** The deck as the file has it (a draft is of this file: a new file drops it). */
const FILE = sourceOf();
const draft = {
  /** Whether this browser holds changes to the file, and whether the last ones were too large for it to keep. */
  has: false,
  lost: false,
  load() {
    try {
      const d = JSON.parse(storeGet(KEY) ?? "null");
      if (d?.file !== FILE || typeof d.html != "string") return;
      const t = document.createElement("template");
      t.innerHTML = d.html;
      const fresh = [...t.content.children].filter((e) => e.localName == "section");
      if (!fresh.length) return;
      const old = slides();
      old[0].before(...fresh);
      for (const s of old) s.remove();
      draft.has = true;
    } catch {}
  },
  save() {
    const html = sourceOf();
    draft.has = html != FILE;
    draft.lost = false;
    if (draft.has) {
      if (!storeSet(KEY, JSON.stringify({ file: FILE, html }))) draft.lost = true;
      else if (localEdit) storeSet(KEY + ":edit", "1");
    } else storeRemove(KEY);
    drawTop();
  },
  reset() {
    storeRemove(KEY);
    storeRemove(KEY + ":edit");
    location.reload();
  },
};
if (!inErga) draft.load();

// ---------------------------------------------------------------- the slide that shows

let [at, part] = hashAt(),
  /** The slide's element: it stays the one shown when slides come and go around it. */
  cur = null,
  /** The slide to show after the next change to the slides (the editor just added or moved one). */
  next = null,
  /** Presenting: null, or who started it ("page": a button here; "shell": Erga's full screen). */
  presenting = null,
  /** Erga's viewer shows the page over all of its window (its full screen), as it said last. */
  shellFull = false,
  /** A plain server's pencil. */
  localEdit = false,
  editor = null;

/**
 * A slide's builds: a block of it with data-step waits for its step (the talk template's word too). With a whole
 * number from 1: in the numbers' order, and blocks with the same number together. With none: together, after the
 * numbered ones. So a slide has one part more than builds, and each part is a step (3.1, 3.2). None while the deck is
 * edited: everything shows.
 */
const builds = (slide) =>
  want()
    ? []
    : [...new Set([...(slide?.querySelectorAll("[data-step]") ?? [])].map((e) => e.dataset.step))]
        .filter((v) => /^([1-9]\d*)?$/.test(v))
        .sort((a, b) => (a || Infinity) - (b || Infinity));
/** Each step's slide and its part (from 0). */
const steps = () => slides().flatMap((s, i) => [0, ...builds(s)].map((_, p) => [i, p]));
/** A style rule that keeps a slide's builds after the first `p` out of sight (their room stays). `pre`: the slide's selector. */
const waits = (slide, p, pre = "") => {
  const rest = builds(slide).slice(p);
  return rest.length ? `${rest.map((v) => `${pre}[data-step="${v}"]`).join(", ")} { visibility: hidden !important; }` : "";
};

const sheet = new CSSStyleSheet();
document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
function paint() {
  sheet.replaceSync(
    // (A slide never scrolls inside itself: a caret past its edge would move its text up, and it stayed so on stage.)
    // (A slide's notes, an <aside>, show to the one who edits, under the slide (view.js): never on it.)
    `html body > section > aside { display: none !important; }\n@media screen { html body > section { display: none !important; overflow: clip !important; }\nhtml body > section:nth-of-type(${at + 1}) { display: block !important; }\n${waits(cur, part, `html body > section:nth-of-type(${at + 1}) `)} }\n` +
      (presenting
        ? `@media screen { html, html body { background: #000 !important; }\nhtml body > section { box-shadow: none !important; }\nerga-steps { display: none !important; } }\n`
        : "") +
      // (A plain server: the list of steps opens under the page's own bar.)
      (inErga ? "" : "html { --erga-inset-top: 50px; }\n")
  );
}

/** Shows slide `i` (from 0), and only it, with the first `p` of its builds. */
function show(i, p = 0) {
  const all = slides();
  at = clamp(i, 0, Math.max(0, all.length - 1));
  cur = all[at] ?? null;
  part = clamp(p, 0, builds(cur).length);
  paint();
  const hash = `#${at + 1}${part ? `.${part + 1}` : ""}`;
  if (location.hash != hash) history.replaceState(history.state, "", hash);
  dispatchEvent(new Event("ergastep"));
  drawPres();
}
/** The step that shows, of steps(). (The slide may have lost a build since.) */
const stepAt = () => steps().findIndex(([i, p]) => i == at && p == Math.min(part, builds(cur).length));
function step(by) {
  const all = steps();
  show(...(all[clamp(stepAt() + by, 0, all.length - 1)] ?? [at]));
}

const labelOf = (slide) =>
  (slide?.querySelector(".box.title, .box.heading") ?? slide?.querySelector(".box"))?.textContent?.replace(/\s+/g, " ").trim() ?? "";

/** An image's file as a data: address (null: none that can be read, or one too large to draw small). */
const inlined = new Map();
function inline(src) {
  if (!inlined.has(src))
    inlined.set(
      src,
      fetch(src)
        .then((r) => (r.ok ? r.blob() : null))
        .then(
          (blob) =>
            blob &&
            blob.size < 2_000_000 &&
            new Promise((done) => {
              const f = new FileReader();
              f.onload = () => done(String(f.result));
              f.onerror = () => done(null);
              f.readAsDataURL(blob);
            })
        )
        .catch(() => null)
    );
  return inlined.get(src);
}
/**
 * A slide drawn small, for the list of steps: a copy of it with the page's styles, as an SVG picture. (A picture of
 * that kind loads no file: each image of the slide is in it whole, as a data: address.)
 */
async function picture(slide, { width, height }, p) {
  if (!slide) return null;
  // (As wide as the list shows it, where it is known: WebKit draws what is in a picture of this kind at the
  // picture's own size, whatever size the picture is shown at, and a larger one showed its top left corner alone.)
  const shown = document.querySelector("erga-steps")?.shadowRoot?.querySelector(".pic")?.clientWidth,
    w = shown || Math.round(Math.min(width, (height * 16) / 9)),
    h = Math.round((w * 9) / 16);
  let css = "";
  for (const s of document.styleSheets) {
    try {
      for (const r of s.cssRules) if (!(r instanceof CSSFontFaceRule)) css += r.cssText + "\n";
    } catch {}
  }
  const box = document.createElement("div"),
    style = document.createElement("style");
  style.textContent =
    css +
    `\nsection.slide { display: block !important; width: ${w}px !important; height: ${h}px !important; box-shadow: none !important; }\nsection > aside { display: none !important; }\n` +
    waits(slide, p);
  const copy = clean(slide);
  await Promise.all(
    [...copy.querySelectorAll("img[src]")].map(async (img) => {
      const src = img.src.startsWith("data:") ? null : await inline(img.src);
      if (src) img.setAttribute("src", src);
    })
  );
  box.append(style, copy);
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><foreignObject width="100%" height="100%">` +
    new XMLSerializer().serializeToString(box) +
    `</foreignObject></svg>`;
  return "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
}

// Trap: erga/steps draws each step's picture in the window's shape (a page that fills its window). A deck's slides
// are 16:9 whatever the window is: on a phone held upright the list would show tall grey slabs. So the list's
// pictures get the slide's shape, by a style sheet in the list's own shadow root.
function shapeList() {
  const list = document.querySelector("erga-steps")?.shadowRoot;
  if (!list) return false;
  const shape = new CSSStyleSheet();
  shape.replaceSync(".pic { aspect-ratio: 16 / 9 !important; }");
  list.adoptedStyleSheets = [...list.adoptedStyleSheets, shape];
  return true;
}
if (!shapeList()) addEventListener("load", shapeList, { once: true });

/** Step n's slide (its number from 0, and its element) and its part. */
const stepOf = (n) => {
  const [i, p] = steps()[n] ?? [n, 0];
  return { i, p, slide: slides()[i] };
};
window.ergaSteps = {
  count: () => steps().length,
  current: stepAt,
  go(n) {
    const { i, p } = stepOf(n);
    show(i, p);
  },
  label(n) {
    const { i, slide } = stepOf(n);
    return labelOf(slide) || `Slide ${i + 1}`;
  },
  image(n, size) {
    const { slide, p } = stepOf(n);
    return picture(slide, size, p);
  },
  // (Only where a slide has builds, as the talk's: then the list counts 3.1, 3.2 and draws a line between the slides.)
  get slide() {
    return steps().length > slides().length ? (n) => stepOf(n).i : undefined;
  },
  // A reader's Present, on the steps' bar. (The editor's own bar has one.)
  get present() {
    return editing() ? undefined : () => present(true);
  },
};

// Where a dropped image lands (Erga asks while files are dragged over the deck, and at the drop): centred on the
// pointer, a third of the slide wide, as a box of its own. On a picture of the slide (the box on top there), it takes
// the picture's place. The deck's edit add_image does either (api.js).
// `ergaDrop.pasted` is the deck editor's (store.js, which alone writes it): a pasted image comes as a drop at the
// slide's middle, and is a box of its own, also over a picture. It is true from a paste until files are dragged in.
window.ergaDrop = ({ x, y, files }) => {
  const file = files[0],
    slide = cur;
  if (file?.kind != "image" || !slide) return null;
  const on = document.elementsFromPoint(x, y).find((b) => b.parentElement == slide),
    pic = !window.ergaDrop.pasted && on?.matches("img.box") ? on : null;
  if (pic) {
    const q = pic.getBoundingClientRect();
    return {
      box: { x: q.left, y: q.top, width: q.width, height: q.height },
      into: pic,
      label: `in place of the picture on slide ${at + 1}`,
      edit: "add_image",
      input: { slide: at + 1, box: [...slide.children].indexOf(pic) + 1 },
    };
  }
  const r = slide.getBoundingClientRect(),
    ratio = (file.width ?? 3) / (file.height ?? 2);
  const w = Math.max(2, Math.min(34, (60 * ratio * 9) / 16)),
    h = ((w / ratio) * 16) / 9;
  const left = clamp(((x - r.left) / r.width) * 100 - w / 2, 0, 100 - w),
    top = clamp(((y - r.top) / r.height) * 100 - h / 2, 0, Math.max(0, 100 - h));
  const r1 = (v) => Math.round(v * 10) / 10;
  return {
    box: {
      x: r.left + (left / 100) * r.width,
      y: r.top + (top / 100) * r.height,
      width: (w / 100) * r.width,
      height: (h / 100) * r.height,
    },
    into: slide,
    label: `on slide ${at + 1}`,
    edit: "add_image",
    input: { slide: at + 1, x: r1(left), y: r1(top), w: r1(w) },
  };
};

// ---------------------------------------------------------------- the page's own controls (a shadow root on <html>)

const host = document.createElement("deck-view");
const root = host.attachShadow({ mode: "open" });
host.style.visibility = "hidden";
root.innerHTML = `<link rel="stylesheet" href="${new URL("../erga.css", import.meta.url).href}">
<style>
:host { all: initial; }
[hidden] { display: none !important; }
.top { position: fixed; z-index: 2147483600; top: 8px; right: 8px; max-width: calc(100vw - 16px); height: 42px; box-sizing: border-box; padding: 0 5px; display: flex; align-items: center; gap: 2px; }
.top .erga-btn[aria-pressed="true"] { background: color-mix(in srgb, var(--erga-caret) 14%, transparent); }
.top .erga-btn.danger { color: var(--erga-danger); }
.note { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; padding: 0 6px 0 8px; color: var(--erga-soft); font: 500 12.5px/1.3 var(--erga-ui); white-space: nowrap; }
.note.warn { color: color-mix(in srgb, #f59e0b 65%, var(--erga-ink-strong)); }
.top:has(.danger) .note { display: none; }
@media (max-width: 520px) { .note:not(.warn), .top .erga-btn:not(.danger) svg + span { display: none; } }
.pres { position: fixed; inset: 0; z-index: 2147483640; outline: none; touch-action: none; -webkit-user-select: none; user-select: none; -webkit-tap-highlight-color: transparent; }
.presbar { display: flex; align-items: center; gap: 2px; position: absolute; left: 50%; bottom: max(14px, env(safe-area-inset-bottom)); transform: translateX(-50%); padding: 3px; border-radius: 10px; transition: opacity 400ms ease; }
.presbar.still { opacity: 0; pointer-events: none; }
.presbar .at { min-width: 52px; text-align: center; font-variant-numeric: tabular-nums; }
@media (prefers-reduced-motion: reduce) { .presbar { transition: none; } }
</style>
<div class="top erga-glass" role="toolbar" aria-label="Deck" hidden></div>
<div class="pres" tabindex="-1" role="application" aria-label="Presenting. Arrow keys change the slide, Escape leaves." hidden>
<div class="presbar erga-pop" role="toolbar" aria-label="Slides">${button({ act: "back", icon: icon.back, name: "Back" })}<span class="at" aria-live="polite"></span>${button({ act: "next", icon: icon.next, name: "Forward" })}${button({ act: "exit", icon: icon.exit, name: "Stop presenting  Esc" })}</div>
</div>`;
// (Out of sight until its styles are in; in sight anyway if they never come.)
const seen = () => (host.style.visibility = "");
for (const type of ["load", "error"]) root.querySelector("link").addEventListener(type, seen);
setTimeout(seen, 3000);
document.documentElement.append(host);
const top = root.querySelector(".top"),
  pres = root.querySelector(".pres"),
  presbar = root.querySelector(".presbar");

/** A plain server's bar: the pencil, and what to do with the changes this browser holds. (Present is on the steps' bar.) */
let asked = 0;
function drawTop() {
  if (inErga) return;
  top.hidden = !!presenting;
  const sure = Date.now() < asked;
  top.innerHTML =
    (draft.has
      ? // (A reader sees only that there are changes, and what to do with them; the words show while editing.)
        (draft.lost || editor
          ? `<span class="note${draft.lost ? " warn" : ""}">${draft.lost ? "Too large to keep here: download it" : "Saved in this browser"}</span>`
          : "") +
        button({
          act: "reset",
          icon: sure ? "" : icon.reset,
          label: sure ? "Discard changes?" : editor ? "Reset" : "",
          name: sure ? "Discard every change and load the deck's file again" : "Go back to the deck's file",
          cls: sure ? "danger" : "",
        }) +
        button({
          act: "save",
          icon: icon.download,
          name: "Download the changed page (index.html): put it in the deck's folder, in place of the old one",
        })
      : "") + button({ act: "edit", icon: icon.pencil, name: localEdit ? "Stop editing" : "Edit", pressed: localEdit });
}
top.addEventListener("mousedown", (e) => e.preventDefault());
top.addEventListener("click", (e) => {
  const a = e.target.closest("[data-act]")?.dataset.act;
  if (a == "edit") setEditing(!localEdit);
  else if (a == "save") download();
  else if (a == "reset") {
    if (Date.now() < asked) return draft.reset();
    asked = Date.now() + 4000;
    drawTop();
    setTimeout(drawTop, 4100);
  }
});

/**
 * The deck's page as a file (index.html, for the deck's folder): the file as the server has it, character for
 * character, with the slides as they are now in its <body>. (If the file can't be read again: the page as the
 * browser has it.)
 */
async function download() {
  let page = "";
  try {
    const r = await fetch(location.pathname, { cache: "no-store" }),
      text = r.ok ? await r.text() : "",
      open = /<body\b[^>]*>/i.exec(text),
      end = text.toLowerCase().lastIndexOf("</body>");
    if (open && end > open.index) page = text.slice(0, open.index + open[0].length) + "\n" + sourceOf() + "\n" + text.slice(end);
  } catch {}
  if (!page) {
    const doc = document.documentElement.cloneNode(true);
    for (const e of doc.querySelectorAll("deck-view, deck-editor, erga-steps, [data-erga]")) e.remove();
    const old = [...doc.querySelectorAll("body > section")];
    old.forEach((s, i) => s.replaceWith(clean(slides()[i])));
    doc.removeAttribute("data-erga-editing");
    page = "<!doctype html>\n" + doc.outerHTML + "\n";
  }
  downloadHtml(page);
}

// ---------------------------------------------------------------- presenting

let still = 0;
function wake() {
  presbar.classList.remove("still");
  clearTimeout(still);
  still = setTimeout(
    () => presenting && !presbar.matches(":hover") && !presbar.contains(root.activeElement) && presbar.classList.add("still"),
    2000
  );
}
function drawPres() {
  if (!presenting) return;
  const n = slides().length;
  presbar.querySelector(".at").textContent = `${at + 1} / ${n}`;
  presbar.querySelector('[data-act="back"]').disabled = stepAt() <= 0;
  presbar.querySelector('[data-act="next"]').disabled = stepAt() >= steps().length - 1;
}
/** Starts or stops presenting. `by`: who asks ("page": a button here; "shell": Erga's full screen came or went). */
function present(on, by = "page") {
  if (!!presenting == on) return;
  presenting = on ? by : null;
  pres.hidden = !on;
  if (on) {
    // Nothing of the editor shows on stage: no selected words, no caret.
    document.getSelection()?.removeAllRanges();
    // Full screen. In Erga the page may not ask the browser: it asks Erga's viewer, which shows the page over all of
    // its window (a person's press on Present lets the browser allow it).
    if (by == "page" && !inErga) document.documentElement.requestFullscreen?.()?.catch?.(() => {});
    else if (by == "page" && shell) parent.postMessage({ type: "erga-full", on: true }, shell);
    wake();
  } else {
    if (shellFull && by == "page" && shell) parent.postMessage({ type: "erga-full", on: false }, shell);
    if (document.fullscreenElement && !inErga) document.exitFullscreen?.()?.catch?.(() => {});
  }
  sync();
  if (on) pres.focus({ preventScroll: true });
}
document.addEventListener("fullscreenchange", () => {
  if (!document.fullscreenElement && presenting == "page" && !inErga) present(false);
});
// Erga's full screen (client/viewer/full.ts): the page presents while it is on.
addEventListener("message", (e) => {
  if (!shell || e.source != parent || e.origin != shell || e.data?.type != "erga-full") return;
  shellFull = e.data.on === true;
  if (shellFull) present(true, "shell");
  else if (presenting) present(false, "shell");
});

let swipe = null,
  swiped = 0,
  // The last press was a finger's.
  finger = false;
// A press shows the bar again: a finger has no other way to it. A press that lands where the hidden bar is only shows
// it: the buttons a person could not see are not pressed.
let blind = false;
pres.addEventListener("pointerdown", (e) => {
  // (A second finger: a pinch, which is no swipe.)
  if (!e.isPrimary) return void (swipe = null);
  finger = e.pointerType == "touch";
  const r = presbar.getBoundingClientRect();
  blind = presbar.classList.contains("still") && e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
  wake();
  swipe = blind || e.target.closest(".presbar") ? null : { x: e.clientX, y: e.clientY };
});
pres.addEventListener("pointerup", (e) => {
  if (!swipe) return;
  const dx = e.clientX - swipe.x,
    dy = e.clientY - swipe.y;
  swipe = null;
  if (Math.abs(dx) < 40 || Math.abs(dx) < Math.abs(dy) * 1.5) return;
  swiped = Date.now();
  step(dx < 0 ? 1 : -1);
});
pres.addEventListener("pointermove", wake);
pres.addEventListener("click", (e) => {
  if (blind) return void (blind = false);
  const a = e.target.closest("[data-act]")?.dataset.act;
  if (a == "exit") return present(false);
  if (a) return step(a == "back" ? -1 : 1);
  if (e.target.closest(".presbar") || Date.now() - swiped < 400) return;
  // A link, a video or a sound under the click takes it: the link opens, the video plays or stops.
  const under = document.elementsFromPoint(e.clientX, e.clientY).find((el) => cur?.contains(el)),
    link = under?.closest("a[href]"),
    media = under?.closest("video, audio");
  if (link) return void open(link.href, link.target || "_blank", "noopener");
  if (media) return void (media.paused ? media.play() : media.pause());
  // A click goes forward. A finger's tap in the window's left third goes back, and one beside the slide (the black
  // margin) only shows the bar: a thumb that rests there, or looks for the bar, changes no slide.
  if (finger && !under) return;
  step(finger && e.clientX < innerWidth / 3 ? -1 : 1);
});

// The keys: while presenting, and for a reader. (erga/steps takes the left and right arrows; the editor has its own.)
addEventListener(
  "keydown",
  (e) => {
    if (editor || e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return;
    const t = e.composedPath()[0];
    if (!presenting && (t?.isContentEditable || /^(INPUT|TEXTAREA|SELECT|BUTTON)$/.test(t?.tagName ?? ""))) return;
    const k = e.key,
      take = () => (e.preventDefault(), e.stopPropagation());
    if (presenting && k == "Escape") return (take(), present(false));
    if (presenting && t?.closest?.(".presbar") && (k == " " || k == "Enter")) return;
    if (k == "ArrowDown" || k == "PageDown" || (k == " " && !e.shiftKey) || (presenting && k == "Enter")) take(), step(1);
    else if (k == "ArrowUp" || k == "PageUp" || (k == " " && e.shiftKey) || (presenting && k == "Backspace")) take(), step(-1);
    else if (k == "Home") take(), show(0);
    else if (k == "End") take(), show(slides().length - 1, Infinity);
    // (The left and right arrows are the steps' library's. Where it did not load, they are the deck's.)
    else if ((k == "ArrowRight" || k == "ArrowLeft") && !document.querySelector("erga-steps")) take(), step(k == "ArrowRight" ? 1 : -1);
    else return;
    if (presenting) wake();
  },
  true
);
// A reader's finger: a swipe to the side steps.
let touch = null;
addEventListener(
  "touchstart",
  (e) => (touch = !editor && !presenting && e.touches.length == 1 ? { x: e.touches[0].clientX, y: e.touches[0].clientY } : null),
  { passive: true }
);
addEventListener(
  "touchend",
  (e) => {
    const t = e.changedTouches[0];
    if (!touch || !t || editor || presenting) return;
    const dx = t.clientX - touch.x,
      dy = t.clientY - touch.y;
    touch = null;
    if (Math.abs(dx) >= 50 && Math.abs(dx) > Math.abs(dy) * 1.5) step(dx < 0 ? 1 : -1);
  },
  { passive: true }
);

// ---------------------------------------------------------------- the editor

const editing = () => (inErga ? !!window.ergaEditor?.editing : localEdit);
function setEditing(on) {
  localEdit = on;
  try {
    localStorage.setItem(KEY + ":edit", on ? "1" : "0");
  } catch {}
  sync();
}
/** What the editor needs of the deck. */
const deck = {
  inErga,
  slides,
  clean,
  get at() {
    return at;
  },
  show,
  /** The slide to show after the next change to the slides. */
  showNext: (i) => (next = i),
  present: () => present(true),
  /** A plain server: what a person changed stays in this browser. */
  changed: () => !inErga && draft.save(),
};
let loading = null,
  mounting = null;
async function mount() {
  try {
    loading ??= import("./editor.js");
    editor = await (await loading).mount(deck);
  } catch (e) {
    // (The next press of the pencil tries again.)
    loading = null;
    localEdit = false;
    console.error("The deck's editor didn't load:", e);
  }
  mounting = null;
}
const want = () => editing() && !presenting;
/** The editor where it is wanted: there when this is done (by the one mount that is under way), unless its files did not load. */
const mounted = async () => void (want() && !editor && (await (mounting ??= mount())));
/** Mounts or unmounts the editor, as the pencil and presenting say. */
async function sync() {
  // (The builds are for the stage and a reader: in the editor a slide has one part, so it starts over after it.)
  show(at, part);
  await mounted();
  if (!want() && editor) {
    editor.unmount();
    editor = null;
  }
  drawTop();
  drawPres();
}

// For an agent, which cannot see the slide (eval_in_page with editor: true): the boxes that run off their slides, as
// the deck's editor measures them (film.js, over). The editor's files may still be loading when it asks: the answer
// waits for them.
window.deckOverflow = async () => {
  await mounted();
  if (!editor)
    throw new Error(
      "deckOverflow needs the deck's editor: ask with editor: true, in a document its person may edit, while it is not presenting. (If its files did not load, the page's console says so.)"
    );
  return editor.overflow();
};

show(at, part);
// A slide added, removed or moved (by anyone): still one at a time, the same one, or the one the editor asked for.
new MutationObserver(() => {
  const i = cur ? slides().indexOf(cur) : -1;
  show(next ?? (i >= 0 ? i : at), next == null ? part : 0);
  next = null;
}).observe(document.body, { childList: true });
addEventListener("hashchange", () => show(...hashAt()));
addEventListener("erga-editing", sync);
// The slide with the caret shows after an undo or a redo in Erga's editor: the caret is where the change was.
addEventListener("erga-edited", (e) => {
  if (!e.detail?.undo) return;
  const n = document.getSelection()?.focusNode,
    slide = (n?.nodeType == 1 ? n : n?.parentElement)?.closest("body > section");
  const i = slide ? slides().indexOf(slide) : -1;
  if (i >= 0 && i != at) show(i);
});
if (!inErga) {
  let kept = null;
  try {
    kept = localStorage.getItem(KEY + ":edit");
  } catch {}
  localEdit = kept == null ? isEmpty() : kept == "1";
}
sync();
