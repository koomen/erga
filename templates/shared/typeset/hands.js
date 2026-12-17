// typeset/hands.js: what a person's keys, clicks and files do in a typeset page's editor (typeset.js). The page gives
// its parts and what it can do (`c`; `other`: the editor has a file that is not the paper's own); the mutable ones are calls: engine(), layout(), shown(), store(), and
// composing(on), which says that a keyboard composes a word. Answers the source boxes' keys (typeset/keys.js).

import { completion } from "./complete.js";
import { blockKeys, boxKeys } from "./keys.js";
import { filesIn } from "./files.js";
import { wordsAt } from "./layout.js";
import { PAIRS, blockAt, indentAt, wordAt } from "./text.js";

/** Three lines of a phone's source, px. */
const LINES = 78;

export function handsOf(c) {
  const {
    root,
    shadow,
    master,
    blocksEl,
    fullTa,
    coarse,
    docPath,
    st,
    mode,
    engine,
    layout,
    shown,
    store,
    parse,
    other,
    refs,
    composing,
    draw,
    news,
    keepInView,
    focusCaret,
    activeTa,
    close,
    go,
    moveTo,
    commit,
    undo,
    redo,
    glide,
  } = c;

  /** The pairs that typing keeps in a box: brackets and quotes, and the engine's own where its text is not literal. */
  const pairs = (ta) => (engine()?.literal?.(ta.value, ta.selectionStart) ? PAIRS : { ...PAIRS, ...engine()?.pairs });
  /** The keys of the source boxes: pairs, Tab, ⌘B and ⌘I, undo and redo (typeset/keys.js). */
  const keys = boxKeys(root, { pairs, marks: (ta) => engine()?.marks(ta.value, ta.selectionStart), undo, redo });
  // The list of what a reference can name (typeset/complete.js). (First: its keys are heard before Escape's, below.)
  completion(root, {
    ref: (ta) => engine()?.ref?.(ta.value, ta.selectionStart),
    names: refs,
    put: keys.retext,
  });
  root.addEventListener("compositionstart", () => composing(true));
  root.addEventListener("compositionend", () => {
    composing(false);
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
      if (!pic || !layout()) return;
      const r = pic.getBoundingClientRect();
      return glide(r.top + (Number(link.dataset.goY) / layout().H) * r.height);
    }
    if (!st.editing || t.closest(".dock, .keys, .strip, .srcp")) return;
    const blk = t.closest(".blk");
    // (With another file in the editor, the page's blocks are the paper's: no click opens one.)
    if (blk && other) return;
    if (blk) {
      const b = shown().list[Number(blk.dataset.i)];
      if (!b) return;
      // The caret goes to the word under the click, where the source has it; else to the block's start or end.
      const w = wordsAt(blk, e.clientX, e.clientY),
        at = w ? wordAt(w.seen, w.at, st.src.slice(b.from, b.to)) : -1;
      // In Line by line a pointer opens the source in place. A keyboard click (detail 0) still reveals it.
      return go(at >= 0 ? b.from + at : mode() == "side" ? b.from : b.to, mode() == "line" && e.detail ? "pointer" : undefined);
    }
    if (mode() != "line") return;
    if (t.closest(".tail")) {
      // (A new last block goes where the engine says that the text ends.)
      const stop = engine()?.end?.(st.src) ?? st.src.length,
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
  fullTa.addEventListener("input", () => commit(fullTa.value, fullTa.selectionStart, !keys.own, "hold"));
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
      b = shown().list[shown().open];
    if (!ta || !b) return;
    commit(st.src.slice(0, b.from) + ta.value + st.src.slice(b.to), b.from + ta.selectionStart, !keys.own, "hold");
  });
  blockKeys(blocksEl, { at: shown, src: () => st.src, engine, commit, go, keys });
  // Within the block the browser moves the caret. Follow its new position, keeping any selection.
  blocksEl.addEventListener("keyup", (e) => {
    if (e.isComposing || !/^(Arrow(Left|Right|Up|Down)|Home|End|PageUp|PageDown)$/.test(e.key)) return;
    const ta = e.target.closest?.(".ta"),
      b = shown().list[shown().open];
    if (ta && b) moveTo(b.from + (ta.selectionDirection == "backward" ? ta.selectionStart : ta.selectionEnd), "hold");
  });
  // A file dropped on the paper or pasted into it, in Erga. (Not with another file in the editor: the block under
  // the pointer is the paper's, and its line would go in that file.)
  filesIn({
    shadow,
    path: docPath,
    on: () => !other && st.editing && store()?.home == "erga",
    engine,
    src: () => st.src,
    sel: () => st.sel,
    blocks: () => shown().list,
    put: (src, sel, typed) => commit(src, mode() == "pages" ? -1 : sel, typed),
  });

  // A phone: a row of the engine's characters over the keyboard, with undo, and a key that puts the keyboard down.
  const kbon = () => {
    const on = coarse.matches && !!activeTa();
    if (on != root.classList.contains("kbon")) {
      root.classList.toggle("kbon", on);
      // (In Erga the agent's round button is where the row is: it steps aside for that time.)
      window.ergaEditor?.keys(on);
      news();
      if (on) keepInView();
    }
    one();
  };
  // Side by side in a narrow window, one pane over the other, with no room for three lines of each (a small phone
  // with its keyboard up): one pane, the source, and a key of the row shows the page in its place, and the source
  // again (.one, .peek: typeset.css). The source keeps the keys all the while.
  const [panes, row] = [".panes", ".keys"].map((s) => root.querySelector(s));
  const one = () => {
    const over = Math.max(parseFloat(getComputedStyle(root).getPropertyValue("--top")) || 0, row.offsetHeight),
      short = st.editing && mode() == "side" && root.classList.contains("tall") && panes.clientHeight / 2 - over < LINES;
    if (short == root.classList.contains("one")) return;
    root.classList.toggle("one", short);
    root.classList.remove("peek");
    keepInView();
  };
  const peek = () => {
    root.classList.toggle("peek");
    keepInView();
  };
  root.addEventListener("focusin", kbon);
  root.addEventListener("focusout", () => setTimeout(kbon, 0));
  window.visualViewport?.addEventListener("resize", one);
  // (The caret's line is in sight in the pane as it is when it has its height.)
  panes.addEventListener("transitionend", (e) => e.propertyName == "flex-grow" && keepInView());
  // (And typeset.js, as it draws: a box that it gave the keys, or took away, and another mode.)
  return Object.assign(keys, { kbon, peek });
}
