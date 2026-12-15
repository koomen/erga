// Comments in a paper, in Erga. Erga draws them: its cards, and its highlights over the source (the CSS highlights
// erga-comment and erga-comment-on, which typeset.css styles). The paper says where its selection is in its file,
// and which ranges show a part of the file (Erga's side: page-runtime/room/comments-file.ts). A typeset block has no
// text to highlight: one with a thread has a bar in its margin, beside its last line (Erga's card and its button for
// a comment stand under it, clear of the block): a space that Erga highlights as it does text. Erga opens a thread
// by the click's place. A bar in a block takes no click itself; a bar beside the picture takes the press (a finger's
// press would go to the paper next to it), and one whose thread is gone, with no highlight, lets the block be picked.
// Erga asks again when the paper says that its text moved (the window's event ergaplaced, after each draw).

/**
 * The range over the file's text from `from` to `to` in a painted layer `hl` that holds the file from `start` to
 * `end`; null when the layer shows none of it.
 */
export function rangeIn(hl, start, end, from, to) {
  const a = Math.max(from, start) - start,
    b = Math.min(to, end) - start;
  if (!hl || b <= a) return null;
  const walk = document.createTreeWalker(hl, NodeFilter.SHOW_TEXT),
    range = document.createRange();
  let at = 0,
    begun = false;
  for (let n; (n = walk.nextNode()); at += n.data.length) {
    const len = n.data.length;
    if (!begun && a < at + len) (begun = true), range.setStart(n, a - at);
    if (begun && b <= at + len) return (range.setEnd(n, b - at), range);
  }
  return null;
}

/**
 * What a paper says to Erga for its comments. `root`: the paper's element; `now()`: its mode, its blocks (`list`,
 * each { from, to }), the open one (`open`), the box that has the keys (`ta`), the file's length, whether someone
 * edits, and each block's part of the picture (`parts`: [top, bottom]).
 *
 * Someone who does not edit sees the picture alone, with no source to select: a click on a block's part of it picks
 * the block, and a comment is then on that block's source. A block with a thread has its bar beside its part.
 */
export function notesOf(root, now) {
  const said = () => window.dispatchEvent(new Event("ergaplaced"));
  // (A selection in a box: not every browser says its change to the document, where Erga listens.)
  for (const type of ["select", "keyup", "pointerup"]) root.addEventListener(type, said);
  const paper = root.querySelector(".paper"),
    master = root.querySelector(".master"),
    layer = paper.appendChild(Object.assign(document.createElement("div"), { className: "notes" })),
    pick = layer.appendChild(Object.assign(document.createElement("div"), { className: "pick", hidden: true }));
  let picked = -1;
  /** The picture's height, in its own units. */
  const height = () => master.querySelector("svg")?.viewBox.baseVal.height || 0;
  /** Where the block `i` is in the paper, px: [top, height]; null when it has no part of the picture. */
  const band = (i) => {
    const [y0, y1] = now().parts[i] || [0, 0],
      k = master.offsetHeight / (height() || 1);
    return height() && y1 - y0 >= 0.5 ? [master.offsetTop + y0 * k, (y1 - y0) * k] : null;
  };
  const range = (el) => {
    const r = document.createRange();
    r.selectNodeContents(el);
    return r;
  };
  const bar = (parent, i) => {
    const el = parent.querySelector(`:scope > .note[data-i="${i}"]`) || parent.appendChild(document.createElement("i"));
    if (!el.className) Object.assign(el, { className: "note", ariaHidden: "true", textContent: "\u00a0" }).dataset.i = i;
    return el;
  };
  /** The picked block's band, where the block is now. */
  const place = () => {
    const at = now().editing || picked < 0 ? null : band(picked);
    pick.hidden = !at;
    if (at) Object.assign(pick.style, { top: `${at[0]}px`, height: `${at[1]}px` });
  };
  // (The keys go to Erga's box, for the comment: the block is picked no longer.)
  window.addEventListener("blur", () => ((picked = -1), place(), said()));
  paper.addEventListener("click", (e) => {
    // (A press on a thread's bar is for the thread, which Erga opens. A bar whose thread is gone has no highlight.)
    const bar = e.target.closest?.(".note"),
      lit = (name) => [...(CSS.highlights?.get(name) ?? [])].some((r) => r.intersectsNode(bar));
    if (bar && (lit("erga-comment") || lit("erga-comment-on"))) return;
    // (Only where Erga has its comments: for someone who may comment.)
    if (now().editing || !document.querySelector("erga-comments") || e.target.closest?.("a")) return;
    const box = master.getBoundingClientRect(),
      y = ((e.clientY - box.top) / (box.height || 1)) * height(),
      i = now().parts.findIndex(([y0, y1]) => y1 - y0 >= 0.5 && y >= y0 && y < y1);
    picked = i == picked ? -1 : i;
    place();
    said();
  });
  return {
    selection() {
      const { ta, list, open, editing } = now(),
        b = list[picked];
      if (!editing) return b ? { from: b.from, to: b.to } : { from: 0, to: 0 };
      if (!ta) return { from: 0, to: 0 };
      const at = ta.closest(".full") ? 0 : (list[open]?.from ?? 0);
      return { from: at + ta.selectionStart, to: at + ta.selectionEnd };
    },
    ranges(from, to) {
      const { mode, list, open, length, editing } = now(),
        out = [];
      place();
      if (editing && mode != "line" && mode != "pages") out.push(rangeIn(root.querySelector(".code.full .hl"), 0, length, from, to));
      // (Beside the source, the source alone has the marks: the comment's button stands at the selection's end.)
      if (mode == "line")
        for (const el of root.querySelectorAll(".blocks > .blk")) {
          const i = Number(el.dataset.i),
            b = list[i];
          if (!b || b.to <= from || b.from >= to) continue;
          if (!editing) {
            const at = band(i);
            if (at) out.push(range(Object.assign(bar(layer, i), { style: `top: ${at[0] + at[1]}px` })));
          } else if (i == open) out.push(rangeIn(el.querySelector(".hl"), b.from, b.to, from, to));
          else out.push(range(bar(el, i)));
        }
      return out.filter(Boolean);
    },
    /** A suggestion that the person takes: `insert` over the file's text, a step of their own that Undo takes back. With nothing to change, it only says whether they edit. */
    replace(from, to, insert) {
      const { editing, put } = now();
      if (editing && (from < to || insert)) put(from, to, insert);
      return editing;
    },
  };
}
