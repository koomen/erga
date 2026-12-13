// The editor's own controls on the page: the style bar over a selection (the text's type, bold, italic, code, link,
// clear formatting, comment), the link bar, and a note that says why something can't be done. The type button, the
// bar's first, shows the type of the selection's blocks and opens a menu of the types (Text, three headings, the
// lists, a quote, a code block): the focus goes into it, so the arrow keys and Tab move in it, Enter chooses, and
// Escape closes it. They
// draw inside the page, in a shadow root of their own on its <html> (an erga- element: the editor's, which its walks
// and its check pass by), with the editor's own look whatever the page's styles are; on a dark page, its dark look.
// Their events stay theirs: the page's own handlers and the editor's below them never see them.
//
// Where the pointer is a finger (pointer: coarse), the style bar is a row at the window's bottom instead, over the
// on-screen keyboard (the dock): above a selection there, the system's own menu and handles are in the way. It shows
// while the text has the keys, for a caret too, and has what a phone's keyboard lacks: indent and outdent (Tab), undo
// and redo, and a key that puts the keyboard away. The link bar still opens at the text.
//
// A mouse that rests on a link in the text gets the link's tooltip: its address, and the click that follows it. A
// click on a picture in the text gives it a box for its description (picture-box.ts).

import type { BlockType, InlineStyle } from "../../../../contracts/page/source";
import { NO_EDIT_ATTR } from "../../../../shared/manuscript";
import { safeLink, UNSAFE_LINK } from "../api/format";
import type { Controls, ControlsPage } from "../../../../contracts/page/editor";
import type { Place } from "../../../../contracts/page/reader";
import { linkTarget } from "../../../../shared/browser/link-target";
import { isMac } from "../../../../shared/browser/app-keys";
import { TOP_ROOM } from "../../../../shared/browser/top-room";
import { viewportVars } from "../../../../shared/browser/viewport";
import { ms } from "../../../../shared/browser/timescale";
import { APPEAR, CARD, KEPT, LOOK, NOTE } from "../../../../shared/browser/look";
import type { PictureBoxOwner } from "./picture-box";

/** The controls' look. */
const STYLE = `
:host { all: initial; }
${LOOK}
${CARD}
.fmt, .dock { transition: scale 280ms cubic-bezier(.22,.78,.2,1), opacity 210ms ease; }
:is(.fmt,.dock)[inert] { scale: .05; opacity: 0; animation: none; pointer-events: none; }
@media (prefers-reduced-motion: reduce) {
  :is(.fmt,.dock)[inert] { scale: none; }
  .fmt,.dock { transition: opacity 120ms; }
}
.fmt { padding: 4px; border-radius: 10px; transform: translate(-50%, calc(-100% - 8px)); }
.fmt.below { transform: translate(-50%, 8px); }
[hidden] { display: none !important; }
button { width: 30px; height: 28px; border: 0; border-radius: 7px; background: transparent; color: var(--chrome-hover); -webkit-tap-highlight-color: transparent;
  display: grid; place-items: center; cursor: pointer; font: inherit; padding: 0; flex: none; }
button:hover { background: color-mix(in srgb, var(--chrome) 14%, transparent); }
button[aria-pressed="true"] { background: color-mix(in srgb, var(--caret) 16%, transparent); color: var(--caret); }
button[aria-disabled="true"] { opacity: 0.35; cursor: not-allowed; }
button:focus-visible { outline: 2px solid var(--caret); outline-offset: -2px; }
button b { font-weight: 700; font-size: 14px; }
button i { font-family: Georgia, serif; font-size: 15px; }
svg { width: 16px; height: 16px; fill: none; stroke: currentColor; stroke-width: 1.7; stroke-linecap: round; stroke-linejoin: round; }
button.type { width: 44px; display: flex; align-items: center; justify-content: center; gap: 1px; padding-left: 3px; }
button.type[aria-expanded="true"] { background: color-mix(in srgb, var(--chrome) 14%, transparent); }
.t { font: 600 12.5px var(--font); letter-spacing: -0.02em; }
svg.chev { width: 11px; height: 11px; color: var(--chrome); }
.menu { position: absolute; left: -1px; top: calc(100% + 5px); width: 176px; box-sizing: border-box; padding: 4px; border-radius: 10px; overflow-y: auto;
  background: var(--bg); border: 1px solid var(--panel-border); box-shadow: var(--shadow); animation: appear 100ms ease both; }
.menu.up { top: auto; bottom: calc(100% + 5px); }
.fmt .menu button { width: 100%; height: 28px; display: flex; align-items: center; justify-content: flex-start; gap: 2px; padding: 0 8px 0 0; }
.menu .lead { color: inherit; }
.menu button[aria-checked="true"] { background: color-mix(in srgb, var(--caret) 16%, transparent); color: var(--caret); }
.sep { width: 1px; height: 16px; background: var(--rule); margin: 0 2px; flex: none; }
.panes { position: relative; }
.pane { display: flex; align-items: center; gap: 2px; }
.fmt.morphing .panes { overflow: hidden; transition: width var(--morph-ms) var(--ease), height var(--morph-ms) var(--ease); }
.fmt.morphing .pane { display: flex; position: absolute; left: 50%; bottom: 0; translate: -50% 0; }
.fmt.morphing.below .pane { bottom: auto; top: 0; }
.fmt.morphing .pane.out { opacity: 0; scale: 0.96; transition: opacity calc(var(--morph-ms) * 0.5) ease, scale var(--morph-ms) var(--ease); pointer-events: none; }
.fmt.morphing .pane.in { animation: pane-in var(--morph-ms) var(--ease) both; animation-delay: calc(var(--morph-ms) * 0.25); }
@keyframes pane-in { from { opacity: 0; scale: 0.97; } }
.fmt.appear { animation: appear 140ms ease both; }
${APPEAR}
.tip { max-width: 300px; padding: 6px 10px 7px; border-radius: 9px; font: 13px/1.3 var(--font); pointer-events: none; animation: appear 120ms ease both; }
.tip span { display: block; white-space: nowrap; color: var(--link); }
.tip span + span { margin-top: 2px; font-size: 11.5px; color: var(--soft); }
.link { flex-direction: column; align-items: stretch; gap: 0; width: 300px; }
.row { display: flex; align-items: center; gap: 2px; height: 32px; }
.row + .row { border-top: 1px solid var(--rule); }
.lead { width: 30px; height: 28px; display: grid; place-items: center; color: var(--chrome); flex: none; }
.lead.t { font: 600 13px var(--font); letter-spacing: -0.02em; }
.row input { flex: 1; min-width: 0; height: 28px; border: 0; outline: none; background: transparent; color: var(--fg); font: 13px var(--font); padding: 0 6px 0 2px; }
.row input::placeholder { color: var(--chrome); }
.row input[type=url] { color: var(--link); }
button.x { color: var(--chrome); }
button.x:hover { color: var(--chrome-hover); }
button.tab { width: 100%; height: 28px; display: flex; align-items: center; justify-content: flex-start; gap: 2px; padding: 0 6px 0 0; }
.tab .label { flex: 1; text-align: left; color: var(--soft); }
.switch { width: 28px; height: 16px; border-radius: 999px; background: var(--rule); position: relative; flex: none; transition: background 140ms ease; }
.switch::after { content: ""; position: absolute; top: 2px; left: 2px; width: 12px; height: 12px; border-radius: 50%; background: var(--bg); box-shadow: 0 1px 2px rgba(0, 0, 0, 0.25); transition: translate 160ms var(--ease); }
.tab[aria-checked="true"] .switch { background: var(--caret); }
.tab[aria-checked="true"] .switch::after { translate: 12px 0; }
.pill { left: 50%; bottom: calc(20px + var(--lift, 0px) + var(--dock-h, 0px)); transform: translateX(-50%); width: auto; height: auto; padding: 8px 14px; border-radius: 999px;
  font: 13px/1.3 var(--font); color: var(--fg); white-space: nowrap; }
.pill b { color: var(--caret); font-weight: 600; }
${NOTE}
.dock { left: 0; right: 0; bottom: 0; border-width: 1px 0 0; border-radius: 0; box-shadow: none;
  background: color-mix(in srgb, var(--bg) 86%, transparent); -webkit-backdrop-filter: blur(14px) saturate(1.8); backdrop-filter: blur(14px) saturate(1.8);
  padding-bottom: var(--dock-safe, 0px); touch-action: manipulation; -webkit-user-select: none; user-select: none; }
.dock-row { display: flex; align-items: center; gap: 1px; padding: 5px max(6px, env(safe-area-inset-right)) 5px max(6px, env(safe-area-inset-left));
  overflow-x: auto; overscroll-behavior-x: contain; scrollbar-width: none; }
.dock-row::-webkit-scrollbar { display: none; }
.dock-row > button { flex: 1 1 40px; min-width: 27px; max-width: 46px; height: 40px; border-radius: 9px; }
.dock-row > button.type { flex-basis: 52px; min-width: 40px; max-width: 58px; }
.dock svg { width: 19px; height: 19px; }
.dock svg.chev { width: 11px; height: 11px; }
.dock button b { font-size: 16px; }
.dock button i { font-size: 17px; }
.dock .t { font-size: 14px; }
.dock .grow { flex: 1 0 2px; }
.dock .menu { left: 6px; top: auto; bottom: calc(100% + 6px); width: 200px; }
.dock .menu button { width: 100%; height: 40px; display: flex; align-items: center; justify-content: flex-start; gap: 2px; padding: 0 8px 0 0; font-size: 15px; }
.dock .menu .lead { width: 38px; }
@media (pointer: coarse) {
  .fmt button { width: 38px; height: 36px; }
  .fmt button.type { width: 50px; }
  .fmt .menu button { height: 36px; }
  .row { height: 40px; }
  .fmt button.tab { width: 100%; height: 36px; }
  .link { width: min(340px, calc(100vw - 48px)); }
  .row input { font-size: 16px; }
}
@media (prefers-reduced-motion: reduce) {
  .fmt.morphing .panes { transition: none; }
  .fmt.morphing .pane.in { animation: appear 120ms ease both; }
}
`;

const ICON = {
  code: '<path d="m8.5 7.5-4.5 4.5 4.5 4.5M15.5 7.5l4.5 4.5-4.5 4.5"/>',
  link: '<path d="M10 14a4 4 0 0 0 5.66 0l3-3a4 4 0 0 0-5.66-5.66l-1 1"/><path d="M14 10a4 4 0 0 0-5.66 0l-3 3a4 4 0 0 0 5.66 5.66l1-1"/>',
  clear: '<path d="M5.5 5.5h11M11 5.5v13"/><path d="m15 14.5 5 5M20 14.5l-5 5"/>',
  comment:
    '<path d="M5.5 5h13A1.5 1.5 0 0 1 20 6.5v8.5a1.5 1.5 0 0 1-1.5 1.5H10l-4.25 3.25V16.5H5.5A1.5 1.5 0 0 1 4 15V6.5A1.5 1.5 0 0 1 5.5 5Z"/><path d="M12 8.25v5M9.5 10.75h5"/>',
  close: '<path d="M7 7l10 10M17 7 7 17"/>',
  down: '<path d="m6 9.5 6 6 6-6" stroke-width="2.4"/>',
  open: '<path d="M14 5h5v5M19 5l-8 8"/><path d="M17 14v4a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V8a1 1 0 0 1 1-1h4"/>',
  unlink:
    '<path d="M9.5 14.5 8 16a3 3 0 0 1-4.24-4.24L5.5 10"/><path d="M14.5 9.5 16 8a3 3 0 0 1 4.24 4.24L18.5 14"/><path d="M4 4l16 16"/>',
  tab: '<rect x="4" y="5" width="16" height="14" rx="2"/><path d="M4 9h16"/>',
  indent: '<path d="M4 6h16M11 12h9M4 18h16M4 9.5l3 2.5-3 2.5"/>',
  outdent: '<path d="M4 6h16M11 12h9M4 18h16M7 9.5 4 12l3 2.5"/>',
  undo: '<path d="M9 14 4.5 9.5 9 5"/><path d="M4.5 9.5H14a5.5 5.5 0 0 1 0 11h-3"/>',
  redo: '<path d="M15 14l4.5-4.5L15 5"/><path d="M19.5 9.5H10a5.5 5.5 0 0 0 0 11h3"/>',
  done: '<rect x="3.5" y="5" width="17" height="10.5" rx="2.5"/><path d="M7.5 9h.01M12 9h.01M16.5 9h.01M9 12h6" stroke-width="2"/><path d="m9.5 18.5 2.5 2.5 2.5-2.5"/>',
};
/** The keys' names in a button's label, as the person's keyboard has them. */
const KEY = isMac ? { mod: "⌘", shift: "⇧", alt: "⌥" } : { mod: "Ctrl+", shift: "Shift+", alt: "Alt+" };
const svg = (d: string, cls = "") => `<svg viewBox="0 0 24 24" aria-hidden="true"${cls && ` class="${cls}"`}>${d}</svg>`;
const letters = (t: string) => `<span class="t">${t}</span>`;

/** The types of the type menu, in its order, each with its name and its sign; then the other headings, which a page may have. */
const TYPES: { type: BlockType; label: string; sign: string; menu?: false }[] = [
  { type: "p", label: "Text", sign: letters("T") },
  { type: "h1", label: "Heading 1", sign: letters("H1") },
  { type: "h2", label: "Heading 2", sign: letters("H2") },
  { type: "h3", label: "Heading 3", sign: letters("H3") },
  {
    type: "ul",
    label: "Bulleted list",
    sign: svg('<path d="M9.5 6.5h10.5M9.5 12h10.5M9.5 17.5h10.5"/><path d="M4.75 6.5h.5M4.75 12h.5M4.75 17.5h.5" stroke-width="2.4"/>'),
  },
  {
    type: "ol",
    label: "Numbered list",
    sign: svg(
      '<path d="M10.5 6.5H20M10.5 12H20M10.5 17.5H20"/><path d="M4 5.25 5.5 4.5v4.75M3.75 15.4c.3-.9 2.7-1.1 2.7.4 0 1.2-2.6 1.9-2.8 3.7h3" stroke-width="1.4"/>'
    ),
  },
  {
    type: "todo",
    label: "Checklist",
    sign: svg('<rect x="4.5" y="4.5" width="15" height="15" rx="3.5"/><path d="m8.5 12.25 2.5 2.5 4.5-5.25"/>'),
  },
  { type: "quote", label: "Quote", sign: svg('<path d="M5.5 5v14"/><path d="M10 7.5h9.5M10 12h9.5M10 16.5h6"/>') },
  {
    type: "code",
    label: "Code block",
    sign: svg('<rect x="3.5" y="4.5" width="17" height="15" rx="3"/><path d="m9.75 9.5-2.5 2.5 2.5 2.5M14.25 9.5l2.5 2.5-2.5 2.5"/>'),
  },
  ...(["h4", "h5", "h6"] as const).map((type) => ({
    type,
    label: `Heading ${type[1]}`,
    sign: letters(type.toUpperCase()),
    menu: false as const,
  })),
];

const HTML = `
<div class="card fmt" id="fmt" hidden role="toolbar" aria-label="Text style">
  <div class="panes" id="panes">
    <div class="pane" id="style">
      <button type="button" class="type" id="type" data-act="type" aria-label="Text type" aria-haspopup="menu" aria-expanded="false"><span id="type-sign"></span>${svg(ICON.down, "chev")}</button>
      <span class="sep" aria-hidden="true"></span>
      <button type="button" data-style="strong" aria-label="Bold (${KEY.mod}B)" title="Bold  ${KEY.mod}B"><b>B</b></button>
      <button type="button" data-style="em" aria-label="Italic (${KEY.mod}I)" title="Italic  ${KEY.mod}I"><i>I</i></button>
      <button type="button" data-style="code" aria-label="Code (${KEY.mod}E)" title="Code  ${KEY.mod}E">${svg(ICON.code)}</button>
      <span class="sep" aria-hidden="true"></span>
      <button type="button" data-act="link" aria-label="Link (${KEY.mod}${KEY.shift}K)" title="Link  ${KEY.mod}${KEY.shift}K">${svg(ICON.link)}</button>
      <span class="sep" aria-hidden="true"></span>
      <button type="button" data-act="clear" aria-label="Clear formatting (${KEY.mod}\\)" title="Clear formatting  ${KEY.mod}\\">${svg(ICON.clear)}</button>
      <span class="sep" aria-hidden="true"></span>
      <button type="button" data-act="comment" aria-label="Comment (${KEY.mod}${KEY.alt}M)" title="Comment  ${KEY.mod}${KEY.alt}M">${svg(ICON.comment)}</button>
    </div>
    <div class="pane link" id="link" role="group" aria-label="Link" hidden>
      <div class="row">
        <span class="lead t" aria-hidden="true">Aa</span>
        <input id="link-text" type="text" aria-label="Link text" placeholder="Text" autocomplete="off" data-1p-ignore data-lpignore="true" data-bwignore>
        <button type="button" class="x" data-link="close" aria-label="Close the link bar (Esc)" title="Close  Esc">${svg(ICON.close)}</button>
      </div>
      <div class="row">
        <span class="lead" id="link-icon" aria-hidden="true">${svg(ICON.link)}</span>
        <input id="link-url" type="url" aria-label="Link address" placeholder="Paste a link, Enter to apply" spellcheck="false" autocomplete="off" data-1p-ignore data-lpignore="true" data-bwignore>
        <button type="button" data-link="open" aria-label="Open the link in a new tab" title="Open link in a new tab">${svg(ICON.open)}</button>
        <button type="button" data-link="remove" aria-label="Remove the link" title="Remove link">${svg(ICON.unlink)}</button>
      </div>
      <div class="row">
        <button type="button" class="tab" data-link="tab" role="switch" aria-checked="true">
          <span class="lead" aria-hidden="true">${svg(ICON.tab)}</span><span class="label">Opens in a new tab</span><span class="switch" aria-hidden="true"></span>
        </button>
      </div>
    </div>
  </div>
  <div class="menu" id="types" role="menu" aria-label="Text type" hidden>
    ${TYPES.filter((t) => t.menu != false)
      .map(
        (t) =>
          `<button type="button" role="menuitemradio" data-type="${t.type}" aria-checked="false"><span class="lead" aria-hidden="true">${t.sign}</span>${t.label}</button>`
      )
      .join("")}
  </div>
</div>
<div class="card dock" id="dock" hidden role="toolbar" aria-label="Text tools">
  <div class="dock-row" id="dock-row">
    <button type="button" class="type" id="dock-type" data-act="type" aria-label="Text type" aria-haspopup="menu" aria-expanded="false"><span id="dock-sign"></span>${svg(ICON.down, "chev")}</button>
    <button type="button" data-style="strong" aria-label="Bold"><b>B</b></button>
    <button type="button" data-style="em" aria-label="Italic"><i>I</i></button>
    <button type="button" data-act="link" aria-label="Link">${svg(ICON.link)}</button>
    <button type="button" data-act="outdent" aria-label="Outdent">${svg(ICON.outdent)}</button>
    <button type="button" data-act="indent" aria-label="Indent">${svg(ICON.indent)}</button>
    <button type="button" data-act="undo" aria-label="Undo">${svg(ICON.undo)}</button>
    <button type="button" data-act="redo" aria-label="Redo">${svg(ICON.redo)}</button>
    <span class="grow" aria-hidden="true"></span>
    <button type="button" data-act="done" aria-label="Hide the keyboard">${svg(ICON.done)}</button>
  </div>
</div>
<div class="card tip" id="tip" role="tooltip" hidden><span></span><span>${isMac ? "⌘" : "Ctrl"}-click to open</span></div>
<div class="card note" id="note" role="status" hidden></div>
<button type="button" class="card pill" id="refresh-pill" hidden></button>`;

/** How long a mouse rests on a link before its tooltip shows: a pointer that only crosses links shows none. */
const LINK_TIP_MS = 600;
/** A long address, cut in the middle: its site and its end stay. */
const shortAddress = (url: string, max = 44) =>
  url.length <= max ? url : `${url.slice(0, Math.ceil(max * 0.4))}…${url.slice(url.length - Math.floor(max * 0.6) + 1)}`;

/**
 * The controls, on the page in `win`: `place` says where links on it go (shared/browser/link-target.ts), `zoom` the
 * shell's zoom, `comment` starts a comment on the selection (comments.ts).
 */
export function mountControls(
  win: Window,
  page: ControlsPage,
  o: { place: () => Place | null; zoom: () => number; comment: () => void; writing: () => boolean }
): Controls {
  const doc = win.document;
  const host = doc.createElement("erga-controls");
  const root = host.attachShadow({ mode: "open" });
  root.innerHTML = `<style>${STYLE}</style><div class="c" id="c">${HTML}</div>`;
  doc.documentElement.append(host);
  for (const type of KEPT) root.addEventListener(type, (e) => e.stopPropagation());
  const $ = (id: string) => root.getElementById(id)!;
  const box = $("c"),
    fmt = $("fmt"),
    panes = $("panes"),
    stylePane = $("style"),
    linkPane = $("link");
  const linkText = $("link-text") as HTMLInputElement,
    linkUrl = $("link-url") as HTMLInputElement;
  const typeButton = $("type"),
    types = $("types");
  const dock = $("dock"),
    dockType = $("dock-type");
  const linkTab = fmt.querySelector<HTMLButtonElement>("[data-link=tab]")!,
    linkRemove = fmt.querySelector<HTMLButtonElement>("[data-link=remove]")!;
  const coarse = win.matchMedia("(pointer: coarse)"),
    still = win.matchMedia("(prefers-reduced-motion: reduce)");
  // Keep the selection and the bar's own placement while it folds toward the avatar.
  function header() {
    const folded = !!win.__ergaReader?.minimized;
    for (const el of [fmt, dock]) {
      if (el.inert == folded) continue;
      // Scale around the fixed anchor, before the selection bar's translate and the shell's zoom.
      if (!el.hidden) el.style.transformOrigin = win.innerWidth * o.zoom() - 30 - el.offsetLeft + "px " + (29 - el.offsetTop) + "px";
      el.inert = folded;
    }
  }
  header();
  win.addEventListener("erga-header", header);
  let pointerDown = false,
    queued = false,
    morphing = false;
  /** The link bar is open from a selection (the focus is in it), or from the caret in a link; or not open. */
  let linking: "selection" | "caret" | null = null;
  /** The link bar was closed while the caret is in a link: it stays closed until the caret leaves links, or a click. */
  let linkDismissed = false;
  /** The selection the link bar opened on: its changes go there, even after a click has moved the caret. */
  let linkSel: { anchor: number; head: number } | undefined;
  const pageSel = () => {
    const m = page.state.selection.main;
    return { anchor: m.anchor, head: m.head };
  };
  // The shell draws the page's frame zoomed (zoom.ts): the controls stay their own size.
  const unzoom = () => {
    host.style.zoom = String(1 / o.zoom());
  };
  // The picture's box, loaded at the first click on a picture (the press came first: it closed the box that was
  // open, and this click picks the picture).
  let picture: PictureBoxOwner | null = null,
    loading: Promise<PictureBoxOwner> | undefined;
  const picked = (e: MouseEvent) => {
    const t = e.target as Element;
    if (t.localName != "img") return;
    loading ??= page
      .pictures()
      .then(async (pictures) => (picture = (await import("./picture-box")).mountPictureBox(root, win, pictures, o.zoom, explain)));
    void loading.then((p) => p.pick(t));
  };
  win.document.addEventListener("click", picked, true);

  // ------------------------------------------------------------ the note

  let noteTimer = 0;
  function explain(message: string) {
    const note = $("note");
    note.textContent = message;
    note.hidden = false;
    win.clearTimeout(noteTimer);
    noteTimer = win.setTimeout(() => {
      note.hidden = true;
    }, 4000);
  }

  /** The note goes: what it said is done with. */
  function unexplain() {
    win.clearTimeout(noteTimer);
    $("note").hidden = true;
  }

  // ------------------------------------------------------------ the style bar

  function queue() {
    if (queued) return;
    queued = true;
    win.requestAnimationFrame(() => {
      queued = false;
      render();
    });
  }
  function hide() {
    closeTypes(false);
    endMorph?.();
    fmt.hidden = true;
    if (linking) markLinked(false);
    linking = null;
    stylePane.hidden = false;
    linkPane.hidden = true;
  }
  function place(rect: { left: number; top: number; width: number; bottom: number }) {
    const z = o.zoom();
    // On touch, the system's own copy and paste menu takes the space above a selection. Above the text, the bar (the
    // style bar about 46 px with its gap, the link bar about 114) must clear the shell's bars, which float over the
    // page's top: under them, a click on Bold is the shell's.
    const top = rect.top * z;
    const touch = coarse.matches;
    const high = linking ? (touch ? 134 : 114) : 46;
    // The window's part in sight, over the on-screen keyboard and the dock: on touch the bar goes below the text
    // where it fits there, else above it (never under the keyboard); with a mouse, above where it has the room.
    const floor = ((vv ? vv.offsetTop + vv.height : win.innerHeight) - (dockOn ? dock.offsetHeight : 0)) * z;
    const room = top >= TOP_ROOM + high;
    const below = touch ? rect.bottom * z + high + 8 <= floor || !room : !room;
    const half = (linking ? (touch ? Math.min(340, win.innerWidth - 48) + 10 : 310) : 290) / 2 + 6;
    const width = win.innerWidth * z;
    fmt.style.left = Math.max(half, Math.min(width - half, (rect.left + rect.width / 2) * z)) + "px";
    fmt.style.top = (below ? rect.bottom : rect.top) * z + "px";
    fmt.classList.toggle("below", below);
  }
  /** Shows one pane: at once if the bar was hidden, else changing the other into it. */
  function showPane(pane: HTMLElement) {
    const from = pane == stylePane ? linkPane : stylePane;
    if (fmt.hidden) {
      from.hidden = true;
      pane.hidden = false;
      fmt.hidden = false;
      fmt.classList.remove("appear");
      void fmt.offsetWidth;
      fmt.classList.add("appear");
    } else if (!pane.hidden && from.hidden) return;
    else morph(from, pane);
  }
  /** Ends the change of panes that runs, at once: a new one starts from where it would have ended. */
  let endMorph: (() => void) | null = null;
  function morph(from: HTMLElement, to: HTMLElement) {
    endMorph?.();
    morphing = true;
    const ms = still.matches ? 120 : 240;
    const w0 = panes.offsetWidth,
      h0 = panes.offsetHeight;
    const icon0 = to == linkPane ? fmt.querySelector("[data-act=link] svg")!.getBoundingClientRect() : null;
    from.hidden = true;
    to.hidden = false;
    const w1 = panes.offsetWidth,
      h1 = panes.offsetHeight;
    from.hidden = false;
    fmt.classList.add("morphing");
    from.classList.add("out");
    to.classList.add("in");
    panes.style.width = w0 + "px";
    panes.style.height = h0 + "px";
    void panes.offsetWidth;
    panes.style.width = w1 + "px";
    panes.style.height = h1 + "px";
    if (icon0 && !still.matches)
      win.requestAnimationFrame(() => {
        const icon = $("link-icon").querySelector("svg")!,
          icon1 = icon.getBoundingClientRect();
        icon.animate(
          [
            { transform: `translate(${icon0.left - icon1.left}px, ${icon0.top - icon1.top}px)`, color: "var(--caret)" },
            { transform: "none" },
          ],
          { duration: ms, easing: "cubic-bezier(0.65, 0, 0.35, 1)", fill: "backwards" }
        );
      });
    const timer = win.setTimeout(() => endMorph?.(), ms * 1.25);
    endMorph = () => {
      win.clearTimeout(timer);
      endMorph = null;
      from.hidden = true;
      from.classList.remove("out");
      to.classList.remove("in");
      fmt.classList.remove("morphing");
      panes.style.width = panes.style.height = "";
      morphing = false;
      queue();
    };
  }
  function render() {
    unzoom();
    picture?.draw();
    // (The shell's zoom changed, as a pinch goes on: the tooltip stays under its link.)
    if (tipAt && !tip.hidden) showTip(tipAt.a, tipAt.x, tipAt.y);
    // While a word is composed, the controls stay as they are: the page is ahead of the text that they ask about,
    // and a question then (the dock's, at each letter) made the editor lock the block.
    if (page.composing) return;
    renderDock();
    if (linking == "selection" || morphing || linkPane.contains(root.activeElement) || !types.hidden) return;
    // (While a comment's box has the keys, as while the pointer is down: no bar.)
    if (pointerDown || o.writing()) {
      hide();
      return;
    }
    const rect = page.selectionRect(),
      link = page.linkAt();
    if (!link) linkDismissed = false;
    // (A finger's selection has the dock: the system's menu and handles are where the bar would go.)
    if (rect && !coarse.matches) {
      linking = null;
      place(rect);
      const why = page.styleBlocker();
      for (const b of stylePane.querySelectorAll<HTMLButtonElement>("button")) {
        // (A comment writes nothing into the text: it works where styles can't.)
        if (b.dataset.act == "comment" || b == typeButton) continue;
        b.setAttribute("aria-disabled", String(!!why));
        b.dataset.why = why ?? "";
        if (b.dataset.style) b.setAttribute("aria-pressed", String(!why && page.hasStyle(b.dataset.style as InlineStyle)));
        if (b.dataset.act == "link") b.setAttribute("aria-pressed", String(!why && link != null));
        b.title = why ?? b.getAttribute("aria-label")!.replace(/ \((.+)\)$/, "  $1");
      }
      showType(typeButton, $("type-sign"));
      showPane(stylePane);
    } else if (link?.rect && link.inside && !linkDismissed && !rect) {
      linking = "caret";
      linkSel = pageSel();
      fillLink(link.text, link);
      place(link.rect);
      showPane(linkPane);
    } else hide();
  }
  /** The type of the selection's blocks, on a type button and in the menu. */
  function showType(button: HTMLElement, sign: HTMLElement) {
    const type = page.blockType(),
      shown = TYPES.find((t) => t.type == type);
    const name = `Text type: ${shown?.label ?? (type ? "mixed" : "none")}`;
    const none = type ? "" : "Only paragraphs, headings, list items, quotes and code blocks change their type.";
    const html = shown?.sign ?? letters(type ? "···" : "T");
    if (sign.innerHTML != html) sign.innerHTML = html;
    button.setAttribute("aria-label", name);
    button.setAttribute("aria-disabled", String(!type));
    button.dataset.why = none;
    button.title = none || name;
    for (const b of types.querySelectorAll("button")) b.setAttribute("aria-checked", String(b.dataset.type == type));
  }
  /**
   * The type menu, under the bar, or over it where it has more room there; the focus goes to the type that is on. From
   * the dock: over it, and the focus stays in the text (the keyboard stays up).
   */
  function openTypes(inDock = false) {
    (inDock ? dock : fmt).append(types);
    if (inDock) {
      // (The note is where the menu opens.)
      unexplain();
      types.hidden = false;
      dockType.setAttribute("aria-expanded", "true");
      types.classList.remove("up");
      types.style.left = `${dockType.offsetLeft}px`;
      types.style.maxHeight = `${Math.max(120, dock.getBoundingClientRect().top * o.zoom() - (win.visualViewport?.offsetTop ?? 0) - 20)}px`;
      return;
    }
    types.style.left = "";
    const z = o.zoom(),
      y = parseFloat(fmt.style.top),
      below = fmt.classList.contains("below");
    const top = below ? y + 8 : y - 8 - fmt.offsetHeight;
    const under = win.innerHeight * z - (top + fmt.offsetHeight) - 14,
      over = top - TOP_ROOM - 14;
    types.hidden = false;
    typeButton.setAttribute("aria-expanded", "true");
    const up = under < types.scrollHeight + 2 && over > under;
    types.classList.toggle("up", up);
    types.style.maxHeight = `${Math.max(100, up ? over : under)}px`;
    (types.querySelector<HTMLElement>('[aria-checked="true"]') ?? types.querySelector("button")!).focus();
  }
  /** Closes the type menu; `back`: the focus it had goes back to the text. */
  function closeTypes(back: boolean) {
    if (types.hidden) return;
    const had = types.contains(root.activeElement);
    types.hidden = true;
    typeButton.setAttribute("aria-expanded", "false");
    dockType.setAttribute("aria-expanded", "false");
    if (back && had) page.focus();
    queue();
  }
  /**
   * The text the link bar is for stays marked while the keys are in the bar (the browser's own selection goes with
   * the focus): a highlight over it (render.ts has its look), never written into the page.
   */
  type Highlights = { set(name: string, h: unknown): void; delete(name: string): void };
  const marks = (win as unknown as { CSS?: { highlights?: Highlights } }).CSS?.highlights;
  function markLinked(on: boolean) {
    const Mark = (win as unknown as { Highlight?: new (...r: Range[]) => unknown }).Highlight;
    const ranges = on && linkSel ? page.textRanges(Math.min(linkSel.anchor, linkSel.head), Math.max(linkSel.anchor, linkSel.head)) : [];
    if (!marks || !Mark) return;
    if (ranges.length) marks.set("erga-linked", new Mark(...ranges));
    else marks.delete("erga-linked");
  }
  function setLinkTab(newTab: boolean) {
    linkTab.setAttribute("aria-checked", String(newTab));
    linkTab.querySelector(".label")!.textContent = newTab ? "Opens in a new tab" : "Opens in this tab";
  }
  function fillLink(text: string, link: { href: string; self: boolean } | null) {
    linkText.value = text;
    linkUrl.value = link?.href ?? "";
    linkRemove.hidden = !link;
    setLinkTab(!link?.self);
  }
  /** The link button, or ⌘⇧K: the link bar for the selection, or the focus to the address of the caret's link. */
  function openLink() {
    if (linking) {
      linkUrl.focus();
      linkUrl.select();
      return;
    }
    const why = page.styleBlocker();
    if (why) {
      explain(page.selectionRect() ? why : "Select the text to link first.");
      return;
    }
    if (fmt.hidden && !coarse.matches) render();
    if (fmt.hidden && !coarse.matches) return;
    const link = page.linkAt();
    linking = "selection";
    linkSel = pageSel();
    fillLink(link?.text ?? page.selectedText(), link);
    const rect = page.selectionRect() ?? link?.rect;
    if (rect) place(rect);
    showPane(linkPane);
    markLinked(true);
    (link ? linkText : linkUrl).focus();
    (link ? linkText : linkUrl).select();
  }
  /** An address as typed: one with no scheme that looks like a site's gets https://. */
  function linkAddress(url: string): string {
    url = url.trim();
    if (!url || /^[a-z][a-z0-9+.-]*:/i.test(url) || /^[#/?.]/.test(url)) return url;
    return /^[\w-]+(\.[\w-]+)+(:\d+)?([/?#].*)?$/.test(url) ? "https://" + url : url;
  }
  /** Where the open button takes a link's address, read as the page reads it (shared/browser/link-target.ts). A mail address as it is. */
  function openable(href: string): string | null {
    if (!safeLink(href)) return null;
    if (/^(mailto|tel):/i.test(href)) return href;
    const p = o.place();
    let url: URL;
    try {
      url = new URL(href, win.location.href);
    } catch {
      return null;
    }
    if (!p) return url.href;
    const to = linkTarget(url, p);
    return to.kind == "page" ? to.public : to.kind == "erga" || to.kind == "out" ? to.url : to.kind == "file" ? url.href : null;
  }
  /** Leaves the link bar: back to the style bar for a selection; for a caret, closed until the caret leaves links. */
  function closeLink() {
    if (linking == "caret") linkDismissed = true;
    linking = null;
    markLinked(false);
    page.focus();
    if (linkDismissed) hide();
    queue();
  }
  function applyLink(edit: { url: string; text?: string; self?: boolean }) {
    // An address that can't be a link: the bar stays open on it, to correct it. (Closed, the keys went to the text,
    // whose selection the next one replaced.)
    if (edit.url && !safeLink(edit.url)) {
      explain(UNSAFE_LINK);
      linkUrl.focus();
      linkUrl.select();
      return;
    }
    const wasCaret = linking == "caret",
      at = linkSel;
    closeLink();
    const why = page.setLink({ ...edit, at });
    if (why) explain(why);
    else unexplain();
    if (wasCaret) linkDismissed = true;
    queue();
  }
  const applyFields = () =>
    applyLink({ url: linkAddress(linkUrl.value), text: linkText.value, self: linkTab.getAttribute("aria-checked") != "true" });
  const keepFocus = (e: Event) => {
    if (!(e.target instanceof HTMLInputElement)) e.preventDefault();
  };
  fmt.addEventListener("mousedown", keepFocus);
  dock.addEventListener("mousedown", keepFocus);
  const clicked = (e: Event) => {
    const b = (e.target as Element).closest("button");
    if (!b) return;
    if (b.dataset.why) {
      explain(b.dataset.why);
      return;
    }
    if (b.getAttribute("aria-disabled") == "true") return;
    const inDock = dock.contains(b);
    const done = (why: string | null) => {
      if (why) explain(why);
      queue();
    };
    const wasOpen = !types.hidden;
    closeTypes(true);
    if (b.dataset.type) done(page.setBlockType(b.dataset.type as BlockType));
    else if (b.dataset.act == "type") {
      if (!wasOpen) openTypes(inDock);
    } else if (b.dataset.style && inDock) done((page.styleKey(b.dataset.style as InlineStyle), null));
    else if (b.dataset.style) done(page.toggleStyle(b.dataset.style as InlineStyle));
    else if (b.dataset.act == "link") openLink();
    else if (b.dataset.act == "clear") done(page.clearStyles());
    else if (b.dataset.act == "indent" || b.dataset.act == "outdent") done((page.indentItem(b.dataset.act == "outdent"), null));
    else if (b.dataset.act == "undo") done((page.undo(), null));
    else if (b.dataset.act == "redo") done((page.redo(), null));
    else if (b.dataset.act == "done") {
      page.leaveText();
      queue();
    } else if (b.dataset.act == "comment") {
      hide();
      o.comment();
    } else if (b.dataset.link == "close") closeLink();
    else if (b.dataset.link == "remove") applyLink({ url: "" });
    else if (b.dataset.link == "open") {
      const url = linkAddress(linkUrl.value),
        go = url && openable(url);
      if (go) win.open(go, "_blank", "noopener");
      else explain(url ? "Only web, email and phone addresses open from here." : "Type an address to open it.");
    } else if (b.dataset.link == "tab") {
      const newTab = linkTab.getAttribute("aria-checked") != "true";
      setLinkTab(newTab);
      // On a link that's there, at once; a new link takes it with the rest.
      const link = page.linkAt();
      if (link) {
        const why = page.setLink({ url: link.href, self: !newTab, at: linkSel });
        explain(why ?? (newTab ? "The link opens in a new tab" : "The link opens in this tab"));
      }
    }
  };
  fmt.addEventListener("click", clicked);
  dock.addEventListener("click", clicked);

  // ------------------------------------------------------------ the dock

  let dockOn = false,
    lastHead = -1,
    lastKb = -1;
  /** A finger went to the page since the text last had the keys: the dock never shows before someone means to type. */
  let woke = false,
    hadFocus = false;
  const vv = win.visualViewport;
  /** How much of the window's bottom the on-screen keyboard takes (in a frame that stops at the keyboard: none). */
  const keyboard = () =>
    vv ? viewportVars({ innerHeight: win.innerHeight, vvHeight: vv.height, vvOffsetTop: vv.offsetTop, vvScale: vv.scale }).kb : 0;
  function renderDock() {
    const has = page.hasFocus;
    // (Not while the keys are in the link bar: they come back to the text.)
    if (hadFocus && !has && !root.activeElement) woke = false;
    hadFocus = has;
    const on = coarse.matches && !o.writing() && woke && has;
    if (on != dockOn) {
      dockOn = on;
      dock.hidden = !on;
      if (!on && types.parentElement == dock) closeTypes(false);
      lastHead = -1;
    }
    const kb = keyboard() * o.zoom();
    // (The note and the pill sit over the dock and the keyboard; so do a board's own tools, which read it here.)
    host.style.setProperty("--dock-h", `${(on ? dock.offsetHeight : 0) + kb}px`);
    if (!on) return;
    dock.style.bottom = `${kb}px`;
    // (With no keyboard over it, the row keeps clear of the phone's own bar at the bottom.)
    dock.style.setProperty("--dock-safe", kb ? "0px" : "env(safe-area-inset-bottom)");
    showType(dockType, $("dock-sign"));
    const link = page.linkAt(),
      stop = page.styleStop();
    for (const b of dock.querySelectorAll<HTMLButtonElement>("#dock-row button")) {
      const act = b.dataset.act;
      if (b.dataset.style) {
        b.setAttribute("aria-pressed", String(!stop && page.styleOn(b.dataset.style as InlineStyle)));
        b.setAttribute("aria-disabled", String(!!stop));
        b.dataset.why = stop ?? "";
      } else if (act == "link") {
        // (No link in text that takes no style: code.)
        b.setAttribute("aria-pressed", String(link != null));
        b.setAttribute("aria-disabled", String(!!stop && !link));
        b.dataset.why = (!link && stop) || "";
      } else if (act == "undo" || act == "redo") b.setAttribute("aria-disabled", String(!page.hasHistory(act == "redo")));
      else if (act == "indent" || act == "outdent") b.setAttribute("aria-disabled", String(!page.canIndent(act == "outdent")));
    }
    // The caret stays in sight over the row: when it moved, or the keyboard came or went; never against a scroll.
    const head = page.state.selection.main.head;
    if (head == lastHead && kb == lastKb) return;
    lastHead = head;
    lastKb = kb;
    const caret = page.coordsAtPos(head),
      top = dock.getBoundingClientRect().top * o.zoom();
    if (!caret || caret.bottom <= top - 12) return;
    // (A page that fills the window scrolls nothing: a board moves its surface, templates/shared/stage.js.)
    const pan = (win as Window & { ergaPan?: (dx: number, dy: number) => void }).ergaPan;
    if (pan) pan(0, top - 12 - caret.bottom);
    else win.scrollBy(0, caret.bottom - top + 12);
  }
  const watched: [EventTarget, string][] = [
    [doc, "focusin"],
    [doc, "focusout"],
    ...(vv
      ? ([
          [vv, "resize"],
          [vv, "scroll"],
        ] as [EventTarget, string][])
      : []),
  ];
  for (const [t, type] of watched) t.addEventListener(type, queue, true);
  // The type menu's keys: the arrows, Home and End move in it (Tab too, as in any row of buttons), Escape closes it.
  types.addEventListener("keydown", (e) => {
    const items = [...types.querySelectorAll("button")],
      at = items.indexOf(root.activeElement as HTMLButtonElement);
    const to = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: items.length - 1 }[e.key];
    if (to == null && e.key != "Escape") return;
    e.preventDefault();
    if (to == null) closeTypes(true);
    else items[(to + items.length) % items.length].focus();
  });
  types.addEventListener("focusout", (e) => {
    if (!types.contains(e.relatedTarget as Node | null)) closeTypes(false);
  });
  typeButton.addEventListener("keydown", (e) => {
    if (e.key == "ArrowDown" && !typeButton.dataset.why) openTypes();
  });
  for (const input of [linkText, linkUrl])
    input.addEventListener("keydown", (e) => {
      if (e.key == "Enter") {
        e.preventDefault();
        applyFields();
      }
      if (e.key == "Escape") {
        e.preventDefault();
        closeLink();
      }
    });
  // The focus leaving the link bar (a click on the page, say) applies what's in it.
  linkPane.addEventListener("focusout", (e) => {
    if (linkPane.contains(e.relatedTarget as Node | null) || !linking) return;
    applyFields();
  });

  // ------------------------------------------------------------ the link's tooltip

  // Under the link (the link bar is above the text), for a mouse only. The link that the caret is in has the link bar,
  // which shows its address: no tooltip there. A key, a press or a scroll takes it away, until the pointer moves
  // on a link again.
  const tip = $("tip");
  let tipLink: Element | null = null,
    tipTimer = 0,
    // The link that the tooltip is under, and the pointer's point on it: the tooltip goes there again as the zoom changes.
    tipAt: { a: HTMLAnchorElement; x: number; y: number } | null = null;
  const tipOff = () => {
    win.clearTimeout(tipTimer);
    tip.hidden = true;
    tipAt = null;
  };
  function showTip(a: HTMLAnchorElement, x: number, y: number) {
    const go = a.isConnected && !pointerDown && !a.contains(win.getSelection()?.anchorNode ?? null) && openable(a.href);
    if (!go) return;
    tipAt = { a, x, y };
    // (A link over several lines: under the line that the pointer is on.)
    const r = [...a.getClientRects()].find((r) => x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) ?? a.getBoundingClientRect();
    const z = o.zoom();
    unzoom();
    tip.firstElementChild!.textContent = shortAddress(go.replace(/^https?:\/\//i, ""));
    tip.hidden = false;
    const w = tip.offsetWidth,
      h = tip.offsetHeight,
      under = r.bottom * z + 6;
    tip.style.left = `${Math.max(8, Math.min(r.left * z, win.innerWidth * z - w - 8))}px`;
    tip.style.top = `${under + h <= win.innerHeight * z - 8 ? under : r.top * z - h - 6}px`;
  }
  const tipMove = (e: Event) => {
    const p = e as PointerEvent,
      a = p.pointerType == "mouse" ? (p.target as Element).closest?.<HTMLAnchorElement>("a[href]") : null,
      link = a?.isContentEditable && !a.closest(`[${NO_EDIT_ATTR}]`) ? a : null;
    if (link == tipLink) return;
    tipLink = link;
    tipOff();
    if (link) tipTimer = win.setTimeout(() => showTip(link, p.clientX, p.clientY), ms(LINK_TIP_MS));
  };
  const tipGone = () => {
    tipLink = null;
    tipOff();
  };
  const tipKey = (e: Event) => {
    if (!["Meta", "Control", "Shift", "Alt"].includes((e as KeyboardEvent).key)) tipGone();
  };
  const tipWatched: [EventTarget, string, (e: Event) => void][] = [
    [doc, "pointermove", tipMove],
    [doc, "keydown", tipKey],
    [doc, "scroll", tipGone],
    [doc.documentElement, "pointerleave", tipGone],
    [win, "blur", tipGone],
  ];
  for (const [t, type, f] of tipWatched) t.addEventListener(type, f, { capture: true, passive: true });

  // ------------------------------------------------------------ the refresh pill

  // A change the page can't show in place (a script, a stylesheet) waits while an agent works (frame.ts, refreshSoon):
  // the pill says so, and a click shows it now.
  const pill = $("refresh-pill");
  let refreshNow: (() => void) | null = null;
  pill.addEventListener("mousedown", (e) => e.preventDefault());
  pill.addEventListener("click", () => refreshNow?.());
  /** The pill, for a change that waits for `agents` (their names), or none (null). */
  function waiting(agents: string[] | null, now?: () => void) {
    pill.hidden = !agents;
    refreshNow = now ?? null;
    if (!agents) return;
    const names = agents.length ? agents.join(" and ") : "the agent";
    pill.textContent = `Page changes will show when ${names} ${agents.length > 1 ? "finish" : "finishes"} · `;
    pill.append(Object.assign(doc.createElement("b"), { textContent: "Refresh now" }));
    pill.title = `${names} changed more than text; the page re-renders when ${agents.length > 1 ? "they finish" : "it finishes"}.`;
  }

  return {
    queue,
    hide,
    openLink,
    closeLink,
    explain,
    waiting,
    /** The viewer's alerts take `px` of the window's bottom: the note and the pill sit over them. */
    lift(px: number) {
      box.style.setProperty("--lift", `${px}px`);
    },
    /** The viewer's own button takes `left` or `right` px of a bottom corner: the dock's keys stay clear of it. */
    corners(left: number, right: number) {
      const row = $("dock-row");
      row.style.paddingLeft = left ? `${left + 4}px` : "";
      row.style.paddingRight = right ? `${right + 4}px` : "";
    },
    /** The page's colours: the controls take their dark look on a dark page. */
    dark(on: boolean) {
      box.classList.toggle("dark", on);
    },
    get linking() {
      return linking;
    },
    /** The type menu is open; `closeMenu` closes it (Escape). */
    get menu() {
      return !types.hidden;
    },
    closeMenu() {
      closeTypes(true);
    },
    /** A press on the page: the link bar being filled in applies first, to its own selection (the press moves the caret). */
    pressed() {
      if (linking && linkPane.contains(root.activeElement)) applyFields();
      woke = true;
      pointerDown = true;
      linkDismissed = false;
      tipOff();
      hide();
      picture?.press();
    },
    released() {
      pointerDown = false;
      queue();
    },
    remove() {
      win.removeEventListener("erga-header", header);
      win.clearTimeout(noteTimer);
      win.clearTimeout(tipTimer);
      win.document.removeEventListener("click", picked, true);
      for (const [t, type] of watched) t.removeEventListener(type, queue, true);
      for (const [t, type, f] of tipWatched) t.removeEventListener(type, f, true);
      markLinked(false);
      host.remove();
    },
  };
}
