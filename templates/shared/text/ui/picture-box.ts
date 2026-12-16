// The box on a picture in the text, among the editor's controls (controls.ts: their shadow root, their look). A click
// on a picture picks it: a ring around it, and a small box on it with Edit description (the keys go to that button:
// Enter presses it). Its field has the picture's description, all selected, as the link bar has its link: Enter
// saves, Esc closes it with no change, and Esc again gives the keys back to the text after the picture. The states
// are api/picture.ts's (step); this owner draws them and does what they say. The controls load this file at the first
// click on a picture (controls.ts), so the editor's scripts before it takes typing don't hold it.

import type { PicturePage } from "../../../../contracts/page/editor";
import { step, type PictureBox, type PictureEvent } from "../api/picture";

/** The box's look, beside the controls' own (their .card, .row, .lead and buttons). */
const STYLE = `
.pic { padding: 4px; border-radius: 10px; display: flex; align-items: center; gap: 2px; transform: translateX(-50%); animation: appear 140ms ease both; }
.pic.field { width: 300px; box-sizing: border-box; }
.pic .row { flex: 1; min-width: 0; height: 28px; }
button.describe { width: auto; display: flex; align-items: center; gap: 2px; padding: 0 10px 0 0; font: 500 13px/1 var(--font); color: var(--fg); }
.ring { position: fixed; z-index: 2147483645; pointer-events: none; border-radius: 3px; box-shadow: 0 0 0 2px var(--bg), 0 0 0 4px var(--caret); }
@media (pointer: coarse) {
  .pic.field { width: min(340px, calc(100vw - 48px)); }
  .pic .row { height: 36px; }
}`;

const svg = (d: string) => `<svg viewBox="0 0 24 24" aria-hidden="true">${d}</svg>`;
const PICTURE = svg('<rect x="4" y="5" width="16" height="14" rx="2"/><circle cx="9" cy="10" r="1.5"/><path d="m20 16-4.5-4.5L7 19"/>');
// (The page's own trash: icons.trash, templates/shared/controls.js. The two change together.)
const TRASH = svg(
  '<path d="M5 7h14M10 7V5h4v2M7 7l.8 11.2a1.5 1.5 0 0 0 1.5 1.3h5.4a1.5 1.5 0 0 0 1.5-1.3L17 7"/><path d="M10.2 10.5V16M13.8 10.5V16"/>'
);

const HTML = `
<div class="ring" id="ring" hidden></div>
<div class="card pic" id="pic" hidden role="group" aria-label="Picture">
  <button type="button" class="describe" data-pic="edit"><span class="lead" aria-hidden="true">${PICTURE}</span>Edit description</button>
  <button type="button" class="x" data-pic="delete" aria-label="Delete picture" title="Delete picture">${TRASH}</button>
  <div class="row" id="pic-field" hidden>
    <span class="lead" aria-hidden="true">${PICTURE}</span>
    <input id="pic-alt" type="text" aria-label="Description" placeholder="Describe the picture" spellcheck="false" autocomplete="off" data-1p-ignore data-lpignore="true" data-bwignore>
    <button type="button" data-pic="save" aria-label="Save (Enter)" title="Save  Enter">${svg('<path d="M5 12.5l4.5 4.5L19 7.5"/>')}</button>
    <button type="button" class="x" data-pic="cancel" aria-label="Cancel (Esc)" title="Cancel  Esc">${svg('<path d="M7 7l10 10M17 7 7 17"/>')}</button>
  </div>
</div>`;

/** The box's owner: `pick` a picture (an <img> that isn't the text's is no picture); `draw`: it follows its picture (a scroll, the zoom, a change); `press`: a press on the page closes it, saving its field. */
export interface PictureBoxOwner {
  pick(img: Element): void;
  draw(): void;
  press(): void;
}

/** The box, put into the controls' shadow root `root` (in its `c`, their container) on the page in `win`. */
export function mountPictureBox(
  root: ShadowRoot,
  win: Window,
  page: PicturePage,
  zoom: () => number,
  explain: (message: string) => void
): PictureBoxOwner {
  root.getElementById("c")!.insertAdjacentHTML("beforeend", `<style>${STYLE}</style>${HTML}`);
  const $ = (id: string) => root.getElementById(id)!;
  const pic = $("pic"),
    ring = $("ring"),
    field = $("pic-field"),
    alt = $("pic-alt") as HTMLInputElement,
    edit = pic.querySelector<HTMLButtonElement>("[data-pic=edit]")!,
    del = pic.querySelector<HTMLButtonElement>("[data-pic=delete]")!;
  let box: PictureBox<Element> = { at: "off" };

  function event(e: PictureEvent<Element>) {
    const was = box,
      r = step(box, e);
    box = r.state;
    for (const effect of r.effects) {
      if (effect == "save" && was.at == "editing") {
        const why = page.describePicture(was.pic, alt.value);
        if (why) explain(why);
      } else if (effect == "focus-text" && was.at != "off") page.toPicture(was.pic);
    }
    draw();
    if (box.at == "off") return;
    if (r.effects.includes("focus-button")) edit.focus();
    if (r.effects.includes("focus-field")) {
      alt.value = page.pictureAt(box.pic)?.alt ?? "";
      alt.focus();
      alt.select();
    }
  }

  /** The ring around the picture, and the box on it: at its bottom where it has the room, else under it (over it at the window's end). */
  function draw() {
    let at = box.at == "off" ? null : page.pictureAt(box.pic);
    if (box.at != "off" && !at) box = step(box, { type: "gone" }).state;
    if (box.at == "off") at = null;
    // (Each key draws the controls: a box that stays hidden is left as it is, so it costs that key no style.)
    if (!at) {
      if (!pic.hidden) pic.hidden = ring.hidden = true;
      return;
    }
    pic.hidden = ring.hidden = false;
    const editing = box.at == "editing";
    edit.hidden = del.hidden = editing;
    field.hidden = !editing;
    pic.classList.toggle("field", editing);
    const z = zoom(),
      r = at.rect;
    Object.assign(ring.style, { left: `${r.left * z}px`, top: `${r.top * z}px`, width: `${r.width * z}px`, height: `${r.height * z}px` });
    // (A field narrower than its own width, down to 220 px, where that keeps it on the picture.)
    pic.style.width = "";
    const fit = r.width * z - 24;
    if (editing && fit >= 220 && fit < pic.offsetWidth) pic.style.width = `${fit}px`;
    const w = pic.offsetWidth,
      h = pic.offsetHeight;
    const inside = r.width * z >= w + 24 && r.height * z >= h + 24;
    const vv = win.visualViewport,
      floor = (vv ? vv.offsetTop + vv.height : win.innerHeight) * z;
    let top = inside ? r.bottom * z - 12 - h : r.bottom * z + 8;
    if (!inside && top + h > floor - 8) top = r.top * z - 8 - h;
    const half = w / 2 + 6;
    pic.style.left = `${Math.max(half, Math.min(win.innerWidth * z - half, (r.left + r.width / 2) * z))}px`;
    pic.style.top = `${top}px`;
  }

  // (A press on its buttons keeps the focus where it is.)
  pic.addEventListener("mousedown", (e) => {
    if (e.target != alt) e.preventDefault();
  });
  pic.addEventListener("click", (e) => {
    const act = (e.target as Element).closest("button")?.dataset.pic;
    if (act == "edit" || act == "save" || act == "cancel") event({ type: act });
    // (The picture goes from the text, and with it the box: draw sees it gone.)
    else if (act == "delete" && box.at == "picked") {
      const why = page.deletePicture(box.pic);
      if (why) explain(why);
      draw();
    }
  });
  pic.addEventListener("keydown", (e) => {
    const inField = e.target == alt;
    if (e.key == "Escape") event({ type: inField ? "cancel" : "leave" });
    else if (e.key == "Enter" && inField) event({ type: "save" });
    else return;
    e.preventDefault();
  });

  return {
    pick(img) {
      if (page.pictureAt(img)) event({ type: "pick", pic: img });
    },
    draw,
    press() {
      if (box.at != "off") event({ type: "press" });
    },
  };
}
