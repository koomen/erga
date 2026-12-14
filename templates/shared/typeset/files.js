// files.js: a file that a person drops on the paper or pastes into it, in Erga's editor. Erga keeps the file with the
// document (an image in images/, any other file in files/) and asks the page where it goes (window.ergaDrop). The paper
// names the file in its source, in the engine's own words (engine.names: an image as a figure, a .bib file as the
// bibliography), and shows it at once from the bytes that it was handed: they reach the document after. A file of any
// other kind has no place in the paper; Erga says so, and keeps it with the document all the same.
//
// When the file's upload is cancelled, that line leaves the source again (engine.unnames), unless it was changed.
//
// The paper has no control for this: a drop and a paste are the whole of it. An agent writes the file and the line.

import { dropFiles } from "../local.js";
import { blockAt } from "./text.js";

/** `src` with `line` as a paragraph of its own after the place `at` (a block's end, the text's end): { src, from }. */
export function withLine(src, at, line) {
  const head = src.slice(0, at).replace(/\s+$/, ""),
    rest = src.slice(at),
    from = head ? head.length + 2 : 0;
  // (What follows is a paragraph of its own too: after a blank line, also where the source has only a line end.)
  const after = /^\n\s*\n/.test(rest) || !rest.trim() ? rest || "\n" : `\n\n${rest.replace(/^\n/, "")}`;
  return { src: `${head && `${head}\n\n`}${line}${after}`, from };
}

/**
 * Says to Erga where a file goes (window.ergaDrop) and takes it, and hears a paste of files.
 *   path            the paper's file in the document
 *   on()            whether Erga's editor is on the paper
 *   engine()        the engine, whose `names(src, path)` says how the source names a file, and `give(path, file)` has
 *                   its bytes before the document does
 *   src(), sel()    the source, and the caret's place in it (-1: none)
 *   blocks()        the paper's blocks as they are drawn: each `.blk` has its number among them
 *   put(src, sel, typed)  the source's new text, with the caret's place; `typed` is false: no key, so a step of its
 *                   own for Undo
 */
export function filesIn({ shadow, path, on, engine, src, sel, blocks, put }) {
  // Erga keeps a dropped file in the document's folder, and the engine reads only the paper's: a paper in a folder of
  // the document takes none (Erga says that the page has no place for it).
  if (path.includes("/")) return;
  /** The place in the source of the next file of a drop. */
  let next = -1;
  function take(file, bytes) {
    const e = engine(),
      // (Its address from the page, whose folder is the document's: its path there.)
      path = decodeURIComponent(file.src),
      now = src(),
      how = e.names(now, path);
    if (!how) return "a paper takes images (PNG, JPEG, GIF, SVG) and .bib files";
    e.give(`/${path}`, bytes);
    if (how.src != null) {
      // (A change of the source before the next file's place moves that place: `caret` is at the change's end.)
      const more = how.src.length - now.length;
      if (how.caret - more <= next) next += more;
      return void put(how.src, how.caret, false);
    }
    const end = e.end?.(now) ?? now.length,
      to = withLine(now, how.last || next < 0 ? end : Math.min(next, end), how.line);
    if (!how.last) next = to.from + how.line.length;
    put(to.src, to.from + how.caret, false);
  }
  window.ergaDrop = ({ x, y, files, final }) => {
    const e = engine();
    if (!on() || !e?.names) return null;
    // (Before the drop the browser tells only a file's kind: any file that is no image may be a bibliography.)
    const kinds = files.map((f) => (f.name ? e.names("", f.name)?.kind : f.kind == "image" ? "figure" : "bibliography"));
    if (!kinds.some(Boolean)) return null;
    const list = blocks(),
      el = shadow.elementFromPoint(x, y)?.closest?.(".blk"),
      at = el ? Number(el.dataset.i) : blockAt(list, sel()),
      figure = kinds.includes("figure");
    next = list[at]?.to ?? -1;
    // Where it will show: under its block; a bibliography, and a figure with no block to follow, under the last one.
    // (In Source and in Pages no block is drawn: the sign is at the foot of the paper's part of the window.)
    const seen = (e) => (e?.getBoundingClientRect().width ? e.getBoundingClientRect() : null),
      after = figure && next >= 0 ? seen(el || shadow.querySelector(".blk.at")) : null,
      r = after || seen([...shadow.querySelectorAll(".blk")].at(-1)) || shadow.host.getBoundingClientRect(),
      h = figure ? Math.min(120, r.width / 3) : 28;
    return {
      box: { x: r.left, y: Math.max(r.top, Math.min(r.bottom + 4, window.innerHeight - h - 96)), width: r.width, height: h },
      label: !figure
        ? "the paper’s bibliography, if it is a .bib file"
        : next < 0
          ? "a figure at the paper’s end"
          : el
            ? "a figure after this block"
            : "a figure after the caret’s block",
      take,
    };
  };
  // A file's upload was cancelled (Erga says which): what the paper put in its source for it leaves the source, as
  // it was put. (Left there, the paper names a file that will never come, and says so for good.)
  window.addEventListener("erga-files-changed", (ev) => {
    for (const p of on() ? ev.detail?.cancelled || [] : []) {
      const out = engine()?.unnames?.(src(), p),
        at = sel();
      if (out) put(out.src, at <= out.from ? at : Math.max(out.from, at - out.cut), false);
    }
  });
  // A paste of files in the paper goes the way of a drop (Erga takes files that are dropped on the page), at the box
  // that has the caret: the open block's, or the whole source's, which is in no block.
  shadow.addEventListener("paste", (e) => {
    const files = [...(e.clipboardData?.files ?? [])];
    // (Cells and slides copied from another program come as text with a picture of them beside it: the text is pasted.)
    if (!files.length || e.clipboardData.types.includes("text/plain") || !on()) return;
    e.preventDefault();
    const r = (shadow.activeElement || shadow.host).getBoundingClientRect();
    dropFiles(files, r.left + r.width / 2, r.top + r.height / 2);
  });
}
