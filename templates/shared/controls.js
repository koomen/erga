// controls.js: the small controls that a page draws for itself, in Erga's look: buttons, a switch, a menu, a phone's row of keys.
//
// Import it from a module script, and link erga.css, which has their look:
//
//   import { button, chooser, icons } from "/erga/controls.js";
//   <link rel="stylesheet" href="/erga/erga.css">
//
// Every Erga server gives this file out at that address. A plain server does too, if it holds this folder as "erga".
// The address always gives the newest version. A page that needs to change this file, or to keep one version of it,
// copies the file into its own folder and imports the copy.
//
// Put the controls on a surface of erga.css: a glass bar (class erga-glass) or a tool bar (class erga-pop). Controls
// in a shadow root need a link to erga.css in that root.
//
//   icons                                     Erga's icons, as SVG text: icons.plus, icons.undo, …
//   button({ icon, label, name, act, cls, menu, pressed, disabled, on })
//                                             a button. Answers { el, label(text), html }.
//   sep                                       a thin line between two groups of buttons, as HTML.
//   chooser({ name, choices, value, on })     a switch between a few choices. Answers { el, set(id), compact(on) }.
//   keyRow({ keys, on, extra, done })         a row of keys above a phone's keyboard. Answers { el }.
//   quiet(els, within)                        controls that go pale while someone types. Answers { typed(), wake() }.
//   openMenu(menu, anchor, items, bounds, focus)   fills a menu and opens it at a button.
//   menuKey(menu, event)                      the arrow keys of an open menu. Answers whether it took the key.

import { esc } from "./local.js";

const svg = (inner) => `<svg viewBox="0 0 24 24" aria-hidden="true">${inner}</svg>`;
const dots = (r, ...at) =>
  svg(`<g fill="currentColor" stroke="none">${at.map(([x, y]) => `<circle cx="${x}" cy="${y}" r="${r}"/>`).join("")}</g>`);

/** Erga's icons, as SVG text: a 24px box, drawn in the colour of the text around it. */
export const icons = {
  plus: svg('<path d="M12 5.5v13M5.5 12h13"/>'),
  close: svg('<path d="m7 7 10 10M17 7 7 17"/>'),
  check: svg('<path d="m5.5 12.5 4.25 4.25L18.5 7.5"/>'),
  pencil: svg('<path d="M4.75 19.25l1-4L15.6 5.4a1.4 1.4 0 0 1 2 0l1 1a1.4 1.4 0 0 1 0 2L8.75 18.25zM13.75 7.25l3 3"/>'),
  undo: svg('<path d="M9 14 4.5 9.5 9 5"/><path d="M4.5 9.5H14a5.5 5.5 0 0 1 0 11h-3"/>'),
  redo: svg('<path d="m15 14 4.5-4.5L15 5"/><path d="M19.5 9.5H10a5.5 5.5 0 0 0 0 11h3"/>'),
  reset: svg('<path d="M4.5 12a7.5 7.5 0 1 0 2.2-5.3"/><path d="M4.5 4.5v3.75h3.75"/>'),
  download: svg('<path d="M12 4.75v10M7.75 10.75 12 15l4.25-4.25M5.25 19.25h13.5"/>'),
  dup: svg(
    '<rect x="8.5" y="8.5" width="11" height="11" rx="2"/><path d="M15.5 8.5v-2a2 2 0 0 0-2-2h-7a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h2"/>'
  ),
  // (The picture box's too: TRASH, text/ui/picture-box.ts. The two change together.)
  trash: svg(
    '<path d="M5 7h14M10 7V5h4v2M7 7l.8 11.2a1.5 1.5 0 0 0 1.5 1.3h5.4a1.5 1.5 0 0 0 1.5-1.3L17 7"/><path d="M10.2 10.5V16M13.8 10.5V16"/>'
  ),
  // (The text bar's own: ICON.comment, text/ui/controls.ts. The two change together.)
  comment: svg(
    '<path d="M5.5 5h13A1.5 1.5 0 0 1 20 6.5v8.5a1.5 1.5 0 0 1-1.5 1.5H10l-4.25 3.25V16.5H5.5A1.5 1.5 0 0 1 4 15V6.5A1.5 1.5 0 0 1 5.5 5Z"/><path d="M12 8.25v5M9.5 10.75h5"/>'
  ),
  more: dots(1.6, [6, 12], [12, 12], [18, 12]),
  grip: dots(1.5, [9, 6.5], [15, 6.5], [9, 12], [15, 12], [9, 17.5], [15, 17.5]),
  // Arrows: to the last one, to the next one, and down (a menu's button, and the key that puts the keyboard down).
  back: svg('<path d="M14.5 6.5 9 12l5.5 5.5"/>'),
  next: svg('<path d="M9.5 6.5 15 12l-5.5 5.5"/>'),
  down: svg('<path d="m7 10 5 5 5-5"/>'),
  // Text: a text box, and its lines to the left, in the centre and to the right.
  text: svg('<path d="M5.5 7.5v-2h13v2M12 5.5v13M9.25 18.5h5.5"/>'),
  left: svg('<path d="M5 6.5h14M5 10.5h8M5 14.5h14M5 18.5h8"/>'),
  center: svg('<path d="M5 6.5h14M8 10.5h8M5 14.5h14M8 18.5h8"/>'),
  right: svg('<path d="M5 6.5h14M11 10.5h8M5 14.5h14M11 18.5h8"/>'),
  // A picture: a frame with a sun over a hill.
  image: svg(
    '<rect x="4" y="5" width="16" height="14" rx="2.5"/><circle cx="9" cy="10" r="1.4"/><path d="M4.5 16.5l4.5-4 3.5 3 2.5-2 4.5 4"/>'
  ),
  // A presentation: start it, and leave it.
  present: svg('<path d="M8.5 6v12l9.5-6z" fill="currentColor"/>'),
  exit: svg(
    '<path d="M9.25 4.75v3.5a1 1 0 0 1-1 1h-3.5M19.25 9.25h-3.5a1 1 0 0 1-1-1v-3.5"/>' +
      '<path d="M14.75 19.25v-3.5a1 1 0 0 1 1-1h3.5M4.75 14.75h3.5a1 1 0 0 1 1 1v3.5"/>'
  ),
  // An animation: stop it for a moment, and play it again at its end.
  pause: svg('<path d="M7.5 6h3v12h-3zM13.5 6h3v12h-3z" fill="currentColor" stroke="none"/>'),
  loop: svg('<path d="m16.5 4.5 3 3-3 3M4.5 11v-.5a3 3 0 0 1 3-3h12M7.5 19.5l-3-3 3-3M19.5 13v.5a3 3 0 0 1-3 3h-12"/>'),
  // A part of a thing, to look at closer (a frame in a frame's corner).
  zoom: svg('<rect x="4.25" y="5.25" width="15.5" height="13.5" rx="2.5"/><rect x="11.25" y="11.25" width="5.5" height="4.5" rx="1"/>'),
  // A page with a source: edit it line by line, as source, or side by side; and its own pages.
  line: svg('<path d="M5 6.25h14M5 17.75h9"/><rect x="4.25" y="9.5" width="15.5" height="5" rx="1.75"/>'),
  source: svg('<path d="m8.25 8-4 4 4 4M15.75 8l4 4-4 4M13.5 6.25l-3 11.5"/>'),
  side: svg('<rect x="4.25" y="5.25" width="15.5" height="13.5" rx="2.5"/><path d="M12 5.25v13.5"/>'),
  pages: svg('<rect x="5.75" y="3.75" width="12.5" height="16.5" rx="2"/><path d="M9 8.5h6M9 12h6M9 15.5h3.5"/>'),
};

const el = (html) => {
  const t = document.createElement("template");
  t.innerHTML = html.trim();
  return t.content.firstElementChild;
};
const reduced = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

/**
 * A button: `icon` (one of icons), `label` (its words), or both. `name` is its name for a screen reader and its
 * tooltip, where the label does not say it already; after two spaces come its keys ("Undo  ⌘Z"), which only the
 * tooltip shows. `act` names it for a script that hears the clicks of the whole bar (data-act). `cls` adds classes.
 * `menu` marks one that opens a menu. `pressed` (true or false) makes it a button that stays on or off. `on` hears a
 * click on `el`.
 * Answers { el, label(text), html }. `label` changes the label ("" leaves the icon alone). `html` is the button as
 * HTML, for a bar that a script writes as one string: `on` does not come with it.
 */
export function button({ icon = "", label = "", name = "", act, cls = "", menu = false, pressed, disabled = false, on } = {}) {
  const b = el(`<button type="button" class="erga-btn">${icon}<span></span>${menu ? `<i class="chev">${icons.down}</i>` : ""}</button>`);
  const span = b.querySelector("span");
  const said = name.replace(/\s{2,}.*$/, "");
  const attr = (key, value) => (value == null || value === "" ? b.removeAttribute(key) : b.setAttribute(key, value));
  const set = (text) => {
    span.textContent = text;
    span.hidden = !text;
    attr("aria-label", said == text ? "" : said);
    attr("title", name == text ? "" : name);
  };
  set(label);
  if (cls) b.className += ` ${cls}`;
  attr("data-act", act);
  if (menu) {
    attr("aria-haspopup", "menu");
    attr("aria-expanded", "false");
  }
  if (pressed != null) attr("aria-pressed", String(!!pressed));
  b.disabled = disabled;
  if (on) b.addEventListener("click", on);
  return {
    el: b,
    label: set,
    get html() {
      return b.outerHTML;
    },
  };
}

/** A thin line between two groups of buttons, as HTML. */
export const sep = '<span class="erga-sep" aria-hidden="true"></span>';

/**
 * A switch between a few choices: `name` says what it chooses (for a screen reader), `choices` is
 * [{ id, label, icon }], `value` the chosen id, and `on(id)` hears a choice. The switch does not change by itself:
 * the page calls `set(id)`, and the highlight slides to that choice. With `compact(true)` only the chosen one shows
 * its label (a phone).
 * Answers { el, set(id), compact(on) }.
 */
export function chooser({ name, choices, value, on }) {
  const choice = (c) =>
    `<button type="button" role="radio" class="erga-choice" data-id="${esc(c.id)}" aria-checked="false" tabindex="-1"` +
    ` aria-label="${esc(c.label)}">${c.icon || ""}<span><b>${esc(c.label)}</b></span></button>`;
  const root = el(
    `<div class="erga-switch" role="radiogroup" aria-label="${esc(name)}"><i class="erga-switch-thumb"></i>` +
      choices.map(choice).join("") +
      "</div>"
  );
  const thumb = root.firstElementChild,
    buttons = [...root.querySelectorAll(".erga-choice")];
  let chosen = null,
    small = false,
    placed = "";
  const check = (id) =>
    buttons.forEach((b) => {
      b.setAttribute("aria-checked", String(b.dataset.id == id));
      b.tabIndex = b.dataset.id == id ? 0 : -1;
    });
  /**
   * The highlight goes to the chosen one. Its place is measured as it will be once the labels have their new widths;
   * then the labels and the highlight move there together.
   */
  function place() {
    const key = `${chosen}|${small}`;
    if (key == placed || !root.isConnected) return;
    const [from, was] = placed.split("|");
    const glide = !!from && from != chosen && was == String(small) && !reduced() && root.offsetWidth > 0;
    placed = key;
    root.classList.add("still");
    check(chosen);
    const b = buttons.find((x) => x.dataset.id == chosen);
    const x = b.offsetLeft,
      w = b.offsetWidth;
    if (glide) {
      check(from);
      void root.offsetWidth;
      root.classList.remove("still");
      void root.offsetWidth;
      check(chosen);
    }
    thumb.style.transform = `translateX(${x}px)`;
    thumb.style.width = `${w}px`;
    if (!glide) requestAnimationFrame(() => root.classList.remove("still"));
  }
  const set = (id) => {
    chosen = id;
    place();
  };
  root.addEventListener("click", (e) => {
    const b = e.target.closest(".erga-choice");
    if (b && b.dataset.id != chosen) on?.(b.dataset.id);
  });
  // The arrow keys choose, as in a group of radio buttons.
  root.addEventListener("keydown", (e) => {
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
    if (!step) return;
    e.preventDefault();
    const i = buttons.findIndex((b) => b.dataset.id == chosen);
    const next = buttons[(i + step + buttons.length) % buttons.length];
    on?.(next.dataset.id);
    next.focus();
  });
  // (Its size is known only once it is on the page, and again when its typeface has come.)
  // (In the next frame: a change of layout inside the observer's own call is an error in the console.)
  let frame = 0;
  new ResizeObserver(() => {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => {
      placed = "";
      place();
    });
  }).observe(root);
  chosen = value;
  check(value);
  return {
    el: root,
    set,
    compact(on) {
      if (small == !!on) return;
      small = !!on;
      root.classList.toggle("compact", small);
      place();
    },
  };
}

/**
 * A row of keys above a phone's keyboard: `keys` is a list of characters, and `on(character)` hears a key. `extra` is
 * a list of { icon, name, on } before the characters (undo), and `done` hears the key that puts the keyboard down.
 * A press never takes the focus from the text. Answers { el }.
 */
export function keyRow({ keys, on, extra = [], done }) {
  const plain = (mark, name, icon) =>
    `<button type="button" class="erga-key erga-key-plain" tabindex="-1" ${mark} aria-label="${esc(name)}">${icon}</button>`;
  const row = el(
    '<div class="erga-keys" role="toolbar" aria-label="Keys">' +
      extra.map((x, i) => plain(`data-extra="${i}"`, x.name, x.icon)).join("") +
      keys.map((c) => `<button type="button" class="erga-key" tabindex="-1" data-key="${esc(c)}">${esc(c)}</button>`).join("") +
      plain("data-done", "Hide the keyboard", icons.down) +
      "</div>"
  );
  const press = (e) => {
    const k = e.target.closest(".erga-key");
    if (!k) return;
    if (k.hasAttribute("data-done")) done?.();
    else if (k.dataset.extra) extra[Number(k.dataset.extra)].on?.();
    else on?.(k.dataset.key);
  };
  // A press goes no further than the row: the text keeps the focus and the keyboard stays up. The key acts as the
  // finger leaves it, if the finger stayed on it. (Some browsers send no click after such a press; a click from a real
  // keyboard still counts.)
  let down = null;
  row.addEventListener("pointerdown", (e) => {
    e.preventDefault();
    down = { key: e.target.closest(".erga-key"), x: e.clientX, y: e.clientY };
  });
  row.addEventListener("pointerup", (e) => {
    const d = down;
    down = null;
    if (!d?.key || d.key != e.target.closest(".erga-key") || Math.hypot(e.clientX - d.x, e.clientY - d.y) >= 10) return;
    // The click that the browser sends after this press, at the same place, is no click: a key that hides the row
    // would leave it to what is under the row.
    const eat = (click) => {
      if (Math.hypot(click.clientX - e.clientX, click.clientY - e.clientY) >= 10) return;
      click.stopPropagation();
      click.preventDefault();
    };
    window.addEventListener("click", eat, { capture: true, once: true });
    setTimeout(() => window.removeEventListener("click", eat, { capture: true }), 400);
    press(e);
  });
  row.addEventListener("pointercancel", () => (down = null));
  row.addEventListener("mousedown", (e) => e.preventDefault());
  row.addEventListener("click", (e) => e.detail == 0 && press(e));
  return { el: row };
}

/**
 * Erga's quiet controls: `els` (each with the class erga-quiet) go pale while someone types, and a deliberate move of
 * the pointer brings them back, with the timing of Erga's own bars: a move of more than 30px within 400ms, at least
 * 600ms after the last key. `within` is where the keys and the moves are heard (the window, or a shadow root's
 * element). Answers { typed(), wake() }: call `typed` at each edit, and `wake` to bring them back at once.
 */
export function quiet(els, within = window) {
  const WAKE_PX = 30,
    WAKE_MS = 400,
    TYPING_GRACE_MS = 600;
  let hidden = false,
    anchor = null,
    lastKeyAt = 0;
  const show = (on) => {
    hidden = !on;
    for (const e of els) e.classList.toggle("is-quiet", hidden);
  };
  within.addEventListener("keydown", () => (lastKeyAt = performance.now()), true);
  within.addEventListener(
    "mousemove",
    (e) => {
      if (!hidden) return;
      const now = performance.now();
      if (now - lastKeyAt < TYPING_GRACE_MS) return void (anchor = null);
      if (!anchor || now - anchor.t > WAKE_MS) return void (anchor = { x: e.clientX, y: e.clientY, t: now });
      if (Math.hypot(e.clientX - anchor.x, e.clientY - anchor.y) > WAKE_PX) show(true);
    },
    { passive: true }
  );
  return {
    typed() {
      lastKeyAt = performance.now();
      anchor = null;
      show(false);
    },
    wake: () => show(true),
  };
}

/**
 * Fills a menu with items and opens it under `anchor` (the button that opens it), or over it where there is no room.
 * `menu` is an element with the classes erga-menu and erga-pop, in the same positioned box as the anchor. An item is
 * { act, label, on (it has a check), key (its keys, shown), danger, data ({ name: value } for data-name), html (a
 * drawing before its label, as the page's own script wrote it) }: the
 * page's script hears the clicks, by data-act. `bounds` is the box that the menu stays in, as that positioned box's
 * rectangle in the window: { width, height, left, top }. `focus`: the first item takes the focus (for a menu that a
 * key opened; a pointer leaves the focus where it is). To close it, the page hides the menu (hidden) and sets the
 * anchor's aria-expanded to "false".
 */
export function openMenu(menu, anchor, items, bounds, focus = true) {
  const item = (m) =>
    `<button type="button" class="erga-mi${m.danger ? " danger" : ""}" role="menuitem" data-act="${esc(m.act)}"` +
    Object.entries(m.data ?? {})
      .map(([k, v]) => ` data-${k}="${esc(v)}"`)
      .join("") +
    `>${m.html ?? ""}${esc(m.label)}${m.on ? icons.check : m.key ? `<kbd>${esc(m.key)}</kbd>` : ""}</button>`;
  menu.innerHTML = items.map(item).join("");
  menu.hidden = false;
  const a = anchor.getBoundingClientRect();
  const left = Math.max(8, Math.min(a.left - bounds.left, bounds.width - menu.offsetWidth - 8));
  let top = a.bottom - bounds.top + 6;
  if (top + menu.offsetHeight > bounds.height - 8) top = a.top - bounds.top - menu.offsetHeight - 6;
  menu.style.left = `${left}px`;
  menu.style.top = `${Math.max(8, top)}px`;
  anchor.setAttribute("aria-expanded", "true");
  if (focus) menu.querySelector(".erga-mi")?.focus({ preventScroll: true });
}

/** The keys of an open menu: the arrows, Home and End move in it. Answers whether it took the key. */
export function menuKey(menu, e) {
  if (menu.hidden || !["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return false;
  const items = [...menu.querySelectorAll(".erga-mi")],
    i = items.indexOf(menu.getRootNode().activeElement);
  const to = e.key == "Home" ? 0 : e.key == "End" ? items.length - 1 : (i + (e.key == "ArrowDown" ? 1 : -1) + items.length) % items.length;
  items[to]?.focus({ preventScroll: true });
  return true;
}
