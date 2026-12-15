// keys.js: what the keys do in a source box of typeset.js, beyond what the browser does itself: a bracket comes with
// its other half, Tab moves the lines in and out, ⌘B and ⌘I put the selection in the engine's marks, and undo and
// redo are the file's. And in the open block's box:
// Enter, Backspace and the arrows go from block to block.

import { inEmptyPair, indent, indentAt, paired, typeChar, wrap } from "./text.js";

/**
 * Hears the keys of the source boxes (textarea.ta) under `root`. `pairs(ta)` gives the pairs that typing keeps in a
 * box, `marks(ta)` the engine's marks of bold and italic there ({ b, i }), and `undo` and `redo` are the file's own.
 * Answers:
 *   put1(ta, ch)                  one character into a box, as a key types it (a phone's row of keys)
 *   retext(ta, text, from, to)    a box's text after a key that a script handles itself
 *   own                           whether the change now is such a script's: a step of its own for undo
 */
export function boxKeys(root, { pairs, marks, undo, redo }) {
  const keys = { own: false, put1, retext };
  function put1(ta, ch) {
    const a = ta.selectionStart,
      r = a == ta.selectionEnd ? typeChar(ta.value, a, ch, pairs(ta)) : null;
    if (!r) ta.setRangeText(ch, a, ta.selectionEnd, "end");
    else if (r.src != ta.value) ta.setRangeText(r.src.slice(a, a + r.src.length - ta.value.length), a, a, "end");
    if (r) ta.setSelectionRange(r.sel, r.sel);
    ta.dispatchEvent(new Event("input", { bubbles: true }));
  }
  function retext(ta, text, from, to = from) {
    ta.value = text;
    ta.setSelectionRange(from, to);
    keys.own = true;
    ta.dispatchEvent(new Event("input", { bubbles: true }));
    keys.own = false;
  }
  root.addEventListener("beforeinput", (e) => {
    const ta = e.target;
    if (!ta.classList?.contains("ta")) return;
    // Undo and redo are the file's (the menu's and a phone's, too): a box's own history knows one box only.
    if (e.inputType == "historyUndo" || e.inputType == "historyRedo") {
      e.preventDefault();
      return e.inputType == "historyUndo" ? undo() : redo();
    }
    if (e.inputType != "insertText" || e.isComposing || e.data?.length != 1 || ta.selectionStart != ta.selectionEnd) return;
    if (!paired(e.data, pairs(ta))) return;
    e.preventDefault();
    put1(ta, e.data);
  });
  root.addEventListener(
    "keydown",
    (e) => {
      const ta = e.target;
      if (!ta.classList?.contains("ta") || e.isComposing) return;
      const a = ta.selectionStart,
        z = ta.selectionEnd,
        mod = e.metaKey || e.ctrlKey;
      if (mod && !e.altKey && e.key.toLowerCase() == "z") {
        e.preventDefault();
        return e.shiftKey ? redo() : undo();
      }
      if (e.ctrlKey && !e.metaKey && !e.altKey && e.key.toLowerCase() == "y") {
        e.preventDefault();
        return redo();
      }
      const mark = mod && !e.altKey && !e.shiftKey && marks(ta)?.[e.key.toLowerCase()];
      if (mark) {
        e.preventDefault();
        const r = wrap(ta.value, a, z, mark);
        return retext(ta, r.src, r.from, r.to);
      }
      // Backspace between the two halves of an empty pair takes both.
      if (e.key == "Backspace" && !mod && a == z && inEmptyPair(ta.value, a, pairs(ta))) {
        e.preventDefault();
        return retext(ta, ta.value.slice(0, a - 1) + ta.value.slice(a + 1), a - 1);
      }
      // Tab moves the lines in and out. (Esc first, to leave the box with Tab.)
      if (e.key == "Tab" && !mod && !e.altKey) {
        e.preventDefault();
        const r = indent(ta.value, a, z, e.shiftKey);
        return retext(ta, r.src, r.from, r.to);
      }
    },
    true
  );
  return keys;
}

/**
 * The keys of the open block's box under `blocksEl` (Line by line): Enter starts the next block, Backspace at the
 * box's start joins the block to the one before it, and the arrows go on into the next block. `at()`: the blocks on
 * the screen and the open one, { list, open }. `src()`: the file. `engine()`: the engine. `commit(src, sel, typed)`
 * and `go(at)` are typeset.js's own, and `keys` the boxes' keys (boxKeys).
 */
export function blockKeys(blocksEl, { at, src: file, engine, commit, go, keys }) {
  // The Enter that starts a block never also breaks a line in it.
  let entered = false;
  blocksEl.addEventListener("keyup", () => (entered = false));
  blocksEl.addEventListener("beforeinput", (e) => {
    if (entered && (e.inputType == "insertLineBreak" || e.inputType == "insertParagraph")) e.preventDefault();
  });
  blocksEl.addEventListener("keydown", (e) => {
    const ta = e.target.closest?.(".ta"),
      { list, open: i } = at(),
      b = list[i];
    if (!ta || !b || e.isComposing || e.defaultPrevented) return;
    const v = ta.value,
      a = ta.selectionStart,
      z = ta.selectionEnd,
      src = file();
    const put = (from, to, insert, sel) => commit(src.slice(0, from) + insert + src.slice(to), sel ?? from + insert.length, false);
    if (e.key == "Enter" && !e.metaKey && !e.ctrlKey && !e.altKey) {
      // In a block of one line, Enter starts the next block; in a longer one (a table, a figure), it is a new line
      // with the same indent. Shift+Enter is a new line always.
      if (e.shiftKey || v.includes("\n")) {
        const pad = indentAt(v, a);
        if (!pad) return;
        e.preventDefault();
        return keys.retext(ta, `${v.slice(0, a)}\n${pad}${v.slice(z)}`, a + 1 + pad.length);
      }
      e.preventDefault();
      entered = true;
      // (At the start of a block, the new block is before it, and the caret goes there.)
      if (a == 0 && z == 0 && v != "") return put(b.from, b.from, "\n\n", b.from);
      const next = engine()?.next(v, indentAt(src, b.from)) || { insert: "\n\n" };
      if (next.leave) return put(...(engine().leave?.(src, list, i) || [b.from, b.to, "\n", b.from + 1]));
      // (The spaces around the caret go: no block ends or starts with one.)
      let x = a,
        y = z;
      while (x > b.item && v[x - 1] == " ") x--;
      while (v[y] == " ") y++;
      return put(b.from + x, b.from + y, next.insert);
    }
    if (e.key == "Backspace" && a == 0 && z == 0 && i > 0) {
      const up = list[i - 1],
        upText = src.slice(up.from, up.to);
      if (v != "" && (v.includes("\n") || upText.includes("\n")) && !engine()?.joins?.(upText, v)) return;
      e.preventDefault();
      // An empty block goes, with one of the two blank lines around it.
      if (b.empty) {
        const next = list[i + 1];
        return put(up.to, next ? next.from : src.length, next ? "\n\n" : "\n", up.rule ? -1 : up.to);
      }
      // (A block never joins lines that only set something: they are not on the page.)
      if (up.rule) return;
      // (An item of a list joins the one before it without its marker.)
      return put(up.to, b.from + (up.item ? b.item : 0), "", up.to);
    }
    // The arrows go from block to block, past the ones that have no place on the page.
    const seen = (k, step) => {
      while (list[k]?.rule) k += step;
      return list[k];
    };
    if (e.key == "ArrowUp" && a == 0 && z == 0 && seen(i - 1, -1)) {
      e.preventDefault();
      return go(seen(i - 1, -1).to);
    }
    if (e.key == "ArrowDown" && a == v.length && z == a && seen(i + 1, 1)) {
      e.preventDefault();
      return go(seen(i + 1, 1).from);
    }
  });
}
