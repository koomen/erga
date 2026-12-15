// Other people's carets in a paper's source, in Erga. The paper says where this person's caret is in its file, and
// hears the others' (ergaEditor.file's `caret` and `carets`: Erga's page-runtime/room/file-handle.ts). It draws them
// where the file's source shows: in Source and Side by side, and in the open block. A block that shows no source has
// a line in its margin, in the colour of the person whose caret is in it.

import { rangeIn } from "./notes.js";

/**
 * `root`: the paper's element; `now()`: its mode, its blocks (`list`, each { from, to }), the open one (`open`), the
 * box that has the keys (`ta`), the file's length, and whether someone edits; `say(from, to)`: this person's caret
 * in the file (null: not in it). Answers `show(list)`, for the others' carets ([{ name, color, from, to }]), and
 * `place()`, which draws them again where the source is now.
 */
export function caretsOf(root, now, say) {
  let others = [];
  const tell = () => {
    const { ta, list, open, editing } = now();
    if (!editing || !ta) return;
    const at = ta.closest(".full") ? 0 : (list[open]?.from ?? 0);
    say(at + ta.selectionStart, at + ta.selectionEnd);
  };
  for (const type of ["select", "keyup", "pointerup", "input", "focusin"]) root.addEventListener(type, tell);
  // The keys went to another part of the page: the caret is in the file no longer. (Another window: it stays.)
  root.addEventListener("focusout", () => setTimeout(() => document.hasFocus() && !now().ta && say(null)));

  /** A mark in `box` (a box with a place), in a person's colour. */
  const mark = (box, color, style, name) => {
    const el = box.appendChild(Object.assign(document.createElement("i"), { className: "peer", ariaHidden: "true" }));
    el.style.cssText = style;
    el.style.setProperty("--c", color);
    if (name) el.appendChild(document.createElement("b")).textContent = name;
    return el;
  };
  /** The caret and the selection of `c` in the source box `code`, which shows the file from `start` to `end`. */
  function inSource(code, start, end, c) {
    const hl = code?.querySelector(".hl");
    if (!hl || c.to < start || c.to > end) return;
    const box = code.getBoundingClientRect(),
      k = box.width / (code.offsetWidth || 1) || 1,
      px = (r) => `left:${(r.left - box.left) / k}px;top:${(r.top - box.top) / k}px;height:${r.height / k}px;`;
    for (const r of rangeIn(hl, start, end, c.from, c.to)?.getClientRects() ?? [])
      if (r.width > 0) mark(code, c.color, `${px(r)}width:${r.width / k}px`).classList.add("sel");
    // (The caret stands before the character at its place; at the text's end, after the last one.)
    const last = c.to >= end && end > start,
      r = rangeIn(hl, start, end, c.to - last, c.to - last + 1)?.getClientRects()[0];
    if (r) mark(code, c.color, last ? px({ left: r.right, top: r.top, height: r.height }) : px(r), c.name);
    else if (end == start) mark(code, c.color, "left:0;top:0;height:1.6em", c.name);
  }
  function place() {
    for (const el of root.querySelectorAll(".peer")) el.remove();
    const { mode, list, open, length, editing } = now();
    if (!editing) return;
    for (const c of others) {
      if (mode == "source" || mode == "side") inSource(root.querySelector(".code.full"), 0, length, c);
      if (mode != "line") continue;
      const i = list.findIndex((b) => c.to >= b.from && c.to <= b.to),
        blk = root.querySelector(`.blocks > .blk[data-i="${i}"]`);
      if (i == open) inSource(blk?.querySelector(".code"), list[i].from, list[i].to, c);
      else if (blk) mark(blk, c.color, "", c.name).classList.add("at");
    }
  }
  return {
    show(list) {
      others = Array.isArray(list) ? list : [];
      place();
    },
    place,
  };
}
