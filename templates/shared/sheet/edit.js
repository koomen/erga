// sheet/edit.js: typing in a cell of a sheet (sheet.js). Two real inputs hold the text and stay the same: the cell's own editor, over its cell,
// and the formula bar. The one with the focus is where the person types; on a phone it is the bar, which sits over
// the keyboard. While nothing is typed, the cell's editor is out of sight but keeps the focus, so that the first key
// (a dead key, an input method) starts the text as in any input.
//
// While a formula is typed, a press on a cell (or an arrow key) writes that cell's reference at the caret: `point`.
// `app.edit` is null, or { si, r, c, mode, box, point, refs, old }:
//   mode "enter": the arrows leave the cell (or point); "edit" (F2, a double click, the bar): they move the caret.
//   box "cell" or "bar": which input has the focus.

import { MAX_COLS, MAX_ROWS, a1, boxOf, cycleAbs, refsIn, sheetRef, shifted, tidy } from "./core.js";
import { FN, SIG } from "./builtins.js";
import { REF_COLORS } from "./grid.js";

/** Whether a reference or a function's name may come after a character: an operator, a comma, an open bracket. */
const opens = (ch) => !!ch && "=(,+-*/^&<>:".includes(ch);

export function installEdit(app) {
  const { el } = app;
  const src = () => (app.edit?.box == "bar" ? el.input : el.ed);
  const other = () => (app.edit?.box == "bar" ? el.ed : el.input);
  let hint = null;

  function setText(text, caret = text.length, to = caret) {
    const input = src();
    input.value = text;
    try {
      input.setSelectionRange(caret, to);
    } catch {}
    sync();
  }

  /** The grid's focus when nothing is typed: the hidden editor (keys start a text), or on a touch screen the grid itself. */
  app.focusGrid = () => {
    if (app.edit) return src().focus({ preventScroll: true });
    const target = app.touch || app.phone ? el.scroll : el.ed;
    if (document.activeElement != target) target.focus({ preventScroll: true });
  };

  /**
   * Starts a text in the active cell. o.text: what it starts with (default: the cell's own); o.box: "cell" or "bar";
   * o.select: the text is selected, so that the next key types over it.
   */
  app.startEdit = (mode, o = {}) => {
    if (app.edit) return true;
    if (!app.canEdit()) return false;
    app.closeMenu(false);
    const { r, c } = app.sel;
    const old = app.raw(r, c),
      text = o.text ?? old;
    app.edit = { si: app.si, r, c, mode, box: o.box ?? (app.phone || app.touch ? "bar" : "cell"), point: null, refs: [], old };
    el.ed.value = el.input.value = text;
    const input = src();
    if (document.activeElement != input) input.focus({ preventScroll: true });
    try {
      input.setSelectionRange(o.select ? 0 : text.length, text.length);
    } catch {}
    app.reveal(r, c);
    sync();
    return true;
  };

  /** After a change of the text: the other input, the references' colours, the hint, the editor's size. */
  function sync() {
    const e = app.edit;
    if (!e) return;
    const text = src().value;
    if (other().value != text) other().value = text;
    e.refs = [];
    if (text[0] == "=") {
      const seen = new Map();
      for (const x of refsIn(text)) {
        const sj = x.p.sheet == null ? e.si : app.book.sheets.findIndex((s) => s.name.toLowerCase() == x.p.sheet.toLowerCase());
        if (sj < 0) continue;
        const b = boxOf(x.p),
          key = `${sj}:${b.r1}:${b.c1}:${b.r2}:${b.c2}`;
        if (!seen.has(key)) seen.set(key, seen.size);
        e.refs.push({
          si: sj,
          r1: b.r1,
          c1: b.c1,
          r2: b.r2,
          c2: b.c2,
          n: seen.get(key),
          from: x.from,
          to: x.to,
          point: !!e.point && x.from == e.point.from,
        });
      }
    }
    hint = hintOf(text, src().selectionStart ?? text.length);
    app.draw();
    drawHint();
  }

  // A formula's references have the colours of their boxes in the grid (grid.js). An input's text has one colour, so
  // each input has a copy of its text over it, of the same type and at the same place, and its own text is clear.
  const mirrors = [el.input, el.ed].map((input) => {
    const m = Object.assign(document.createElement("div"), { className: "sg-mirror", hidden: true });
    m.setAttribute("aria-hidden", "true");
    input.after(m);
    for (const type of ["scroll", "keyup", "pointerup"]) input.addEventListener(type, () => (m.scrollLeft = input.scrollLeft));
    return [input, m];
  });
  app.drawMirrors = () => {
    const e = app.edit,
      text = e ? src().value : "";
    for (const [input, m] of mirrors) {
      const on = !!e?.refs.length && (input == el.input || e.si == app.si);
      input.classList.toggle("sg-mirrored", on);
      if (m.hidden == !on && !on) continue;
      m.hidden = !on;
      if (!on) continue;
      let at = 0;
      const parts = [];
      for (const x of e.refs) {
        parts.push(
          text.slice(at, x.from),
          Object.assign(document.createElement("span"), {
            className: "sg-ref-" + (x.n % REF_COLORS),
            textContent: text.slice(x.from, x.to),
          })
        );
        at = x.to;
      }
      // (WebKit keeps room for the caret after an input's text: the copy gets the same, so both scroll alike.)
      const end = Object.assign(document.createElement("i"), { style: "display:inline-block" });
      m.replaceChildren(...parts, text.slice(at), end);
      const cs = getComputedStyle(input);
      Object.assign(m.style, {
        left: input.offsetLeft + input.clientLeft + "px",
        top: input.offsetTop + input.clientTop + "px",
        width: input.clientWidth + "px",
        height: input.clientHeight + "px",
        lineHeight: input.clientHeight + "px",
        padding: `0 ${cs.paddingRight} 0 ${cs.paddingLeft}`,
        fontSize: cs.fontSize,
        fontWeight: cs.fontWeight,
      });
      end.style.width = Math.max(0, input.scrollWidth - m.scrollWidth) + "px";
      m.scrollLeft = input.scrollLeft;
    }
  };

  // ---------------------------------------------------------------- the hint: function names, or a function's arguments

  /** The text at which Escape closed the list of names: the list stays closed until the text changes. */
  let quietAt = null;
  function hintOf(text, caret) {
    if (text[0] != "=" || app.edit?.point) return null;
    if (text != quietAt) quietAt = null;
    const before = text.slice(0, caret);
    const word = /[A-Za-z_][A-Za-z0-9_.]*$/.exec(before);
    if (quietAt == null && word && !/^[A-Za-z0-9_.(]/.test(text.slice(caret)) && opens(before.slice(0, word.index).trimEnd().at(-1))) {
      const start = word[0].toUpperCase();
      // The document's own functions first, then the built-in ones; in each group the short names first (SUM before SUMIFS).
      const order = (a, b) => a.length - b.length || (a < b ? -1 : 1);
      const starts = (n) => n.startsWith(start) && n != start;
      const own = Object.keys(app.fns).filter(starts).sort(order);
      const names = own.concat(
        Object.keys(SIG)
          .filter((n) => starts(n) && !own.includes(n))
          .sort(order)
      );
      const exact = app.fns[start] || FN[start] || SIG[start];
      if (names.length || exact) {
        const list = (exact ? [start] : []).concat(names).slice(0, 7);
        return { kind: "names", list, from: word.index, to: caret, pick: Math.min(hint?.kind == "names" ? hint.pick : 0, list.length - 1) };
      }
    }
    // The call that the caret is in: its name, and which argument.
    const stack = [];
    let quote = false;
    for (let i = 0; i < before.length; i++) {
      const ch = before[i];
      if (ch == '"') quote = !quote;
      else if (quote) continue;
      else if (ch == "(") stack.push({ name: (/[A-Za-z_][A-Za-z0-9_.]*$/.exec(before.slice(0, i)) ?? [""])[0].toUpperCase(), arg: 0 });
      else if (ch == ")") stack.pop();
      else if (ch == "," && stack.length) stack.at(-1).arg++;
    }
    const call = stack.findLast((s) => s.name);
    const sig = call && (app.sigs[call.name] ?? SIG[call.name]);
    return sig ? { kind: "sig", sig, arg: call.arg } : null;
  }

  function drawHint() {
    const box = el.hint;
    if (!hint || !app.edit) {
      box.hidden = true;
      for (const input of [el.ed, el.input]) {
        input.setAttribute("aria-expanded", "false");
        input.removeAttribute("aria-activedescendant");
      }
      return;
    }
    box.innerHTML = "";
    box.className = "sg-hint erga-pop sg-hint-" + hint.kind;
    // For a screen reader: the names are a list of options of the input, and the picked one is its active option.
    const names = hint.kind == "names";
    box.setAttribute("role", names ? "listbox" : "note");
    for (const input of [el.ed, el.input]) {
      const on = names && input == src();
      input.setAttribute("aria-expanded", on);
      if (on) input.setAttribute("aria-activedescendant", "sg-option-" + hint.pick);
      else input.removeAttribute("aria-activedescendant");
    }
    if (names)
      hint.list.forEach((name, i) => {
        const b = document.createElement("button");
        b.type = "button";
        b.tabIndex = -1;
        b.id = "sg-option-" + i;
        b.setAttribute("role", "option");
        b.setAttribute("aria-selected", i == hint.pick);
        b.className = i == hint.pick ? "sg-on" : "";
        b.dataset.i = i;
        b.append(Object.assign(document.createElement("b"), { textContent: name }));
        const sig = app.sigs[name] ?? SIG[name];
        if (sig && !app.phone) b.append(Object.assign(document.createElement("span"), { textContent: sig.slice(name.length) }));
        box.append(b);
      });
    else {
      const m = /^([^(]*\()(.*)\)$/.exec(hint.sig) ?? [0, hint.sig, ""];
      const args = m[2] ? m[2].split(", ") : [];
      const at = Math.min(hint.arg, args.length - 1 - (args.at(-1) == "…" ? 1 : 0));
      box.append(m[1]);
      args.forEach((a, i) => {
        if (i) box.append(", ");
        box.append(i == at ? Object.assign(document.createElement("b"), { textContent: a }) : a);
      });
      box.append(")");
    }
    box.hidden = false;
    if (app.phone) {
      box.style.left = box.style.top = "";
      return;
    }
    // Under the input that has the focus.
    const root = app.root.getBoundingClientRect(),
      scale = root.width / app.root.offsetWidth || 1,
      at = src().getBoundingClientRect();
    const left = (at.left - root.left) / scale,
      top = (at.bottom - root.top) / scale + 4;
    box.style.left = Math.max(4, Math.min(left, app.root.clientWidth - box.offsetWidth - 4)) + "px";
    box.style.top =
      (top + box.offsetHeight > app.root.clientHeight - 4 ? Math.max(4, (at.top - root.top) / scale - box.offsetHeight - 4) : top) + "px";
  }
  /** Writes the picked function's name, with its open bracket. */
  function acceptHint(i = hint.pick) {
    const name = hint.list[i],
      text = src().value;
    const rest = text.slice(hint.to);
    setText(text.slice(0, hint.from) + name + (rest[0] == "(" ? "" : "(") + rest, hint.from + name.length + 1);
  }
  // (The focus stays in the text: the press does not take it. Only mousedown is stopped: Safari gives no click
  // after a pointerdown that was stopped.)
  el.hint.addEventListener("mousedown", (e) => e.preventDefault());
  el.hint.addEventListener("click", (e) => {
    const b = e.target.closest("button");
    if (b && hint?.kind == "names") acceptHint(+b.dataset.i);
  });

  // ---------------------------------------------------------------- pointing at cells

  /** Whether a press on a cell now writes its reference: a formula, with the caret after an operator or an open bracket. */
  app.canPoint = () => {
    const e = app.edit;
    if (!e) return false;
    const input = src(),
      text = input.value;
    if (text[0] != "=") return false;
    if (e.point) return true;
    const caret = input.selectionStart ?? text.length;
    return opens(text.slice(0, caret).trimEnd().at(-1)) && !/^[A-Za-z0-9_$"]/.test(text.slice(input.selectionEnd ?? caret));
  };
  /** Writes the reference of a cell, or of the block from (r, c) to (r2, c2), in place of the one pointed at before. */
  app.pointAt = (r, c, r2 = r, c2 = c) => {
    const e = app.edit,
      input = src();
    const fit = (v, max) => Math.max(0, Math.min(max - 1, v));
    [r, c, r2, c2] = [fit(r, MAX_ROWS), fit(c, MAX_COLS), fit(r2, MAX_ROWS), fit(c2, MAX_COLS)];
    const one = r == r2 && c == c2;
    const from = e.point ? e.point.from : (input.selectionStart ?? input.value.length),
      to = e.point ? e.point.to : (input.selectionEnd ?? from);
    // On another sheet the reference names that sheet. Not after a colon: a range names its sheet one time (Prices!A1:B9).
    const ref =
      (app.si != e.si && input.value[from - 1] != ":" ? sheetRef(app.sheet().name) : "") +
      a1(Math.min(r, r2), Math.min(c, c2)) +
      (one ? "" : ":" + a1(Math.max(r, r2), Math.max(c, c2)));
    e.point = { from, to: from + ref.length, r, c, r2, c2, si: app.si };
    if (document.activeElement != input) input.focus({ preventScroll: true });
    setText(input.value.slice(0, from) + ref + input.value.slice(to), from + ref.length);
    app.reveal(r2, c2);
    app.render();
  };

  // ---------------------------------------------------------------- the end of a text

  /** Moves the active cell one step: inside a selection of many cells, to its next cell; else to the next cell of the sheet. */
  app.step = (dr, dc) => {
    const b = app.box(),
      s = app.sel;
    if (b.r1 == b.r2 && b.c1 == b.c2) return app.select(s.r + dr, s.c + dc);
    const rows = b.r2 - b.r1 + 1,
      cols = b.c2 - b.c1 + 1,
      n = rows * cols;
    let r, c;
    if (dc) {
      const i = ((((s.r - b.r1) * cols + (s.c - b.c1) + dc) % n) + n) % n;
      r = b.r1 + Math.floor(i / cols);
      c = b.c1 + (i % cols);
    } else {
      const i = ((((s.c - b.c1) * rows + (s.r - b.r1) + dr) % n) + n) % n;
      c = b.c1 + Math.floor(i / rows);
      r = b.r1 + (i % rows);
    }
    app.sel = { r, c, r2: s.r2, c2: s.c2, box: b };
    app.reveal(r, c);
    app.draw();
  };

  /**
   * Ends the text and writes it to the cell. (dr, dc): where the active cell goes then. o.all: the text goes to every
   * selected cell (a formula's references move with each); o.stay: the active cell stays; o.blur: the keyboard closes.
   */
  app.commitEdit = (dr = 0, dc = 0, o = {}) => {
    const e = app.edit;
    if (!e) return;
    // The pencil went off while the text was typed: the text stays in its box until the pencil is on again (or Escape).
    // (The keys stay with it: Escape ends it.)
    if (!app.canEdit(true)) {
      app.toast("Read only. Turn on the pencil to keep this text, or press Escape.");
      window.focus();
      return src().focus({ preventScroll: true });
    }
    const text = tidy(src().value);
    app.edit = null;
    hint = null;
    drawHint();
    // (The text's own sheet comes back at its own scroll, a moment later: then the active cell is brought into view.)
    if (app.si != e.si) queueMicrotask(() => queueMicrotask(() => app.reveal(app.sel.r, app.sel.c)));
    app.show(e.si);
    const b = app.box();
    const cells = [];
    if (o.all && (b.r2 - b.r1 + 1) * (b.c2 - b.c1 + 1) <= 20000) {
      for (let r = b.r1; r <= b.r2; r++) for (let c = b.c1; c <= b.c2; c++) cells.push([r, c, { value: shifted(text, r - e.r, c - e.c) }]);
    } else cells.push([e.r, e.c, { value: text }]);
    if (!app.setCells(cells)) app.draw();
    if (!o.stay && !o.all && (dr || dc)) app.advance(dr, dc, o.tab ? "tab" : o.enter ? "enter" : "");
    if (o.blur) {
      el.input.blur();
      el.ed.blur();
    }
    // (On a phone, Enter goes on to the next cell: its text is selected, so that a key types over it.)
    if (o.next && app.canEdit(true)) app.startEdit("enter", { box: "bar", select: true });
    else if (!o.blur) app.focusGrid();
    app.reveal(app.sel.r, app.sel.c);
    app.draw();
  };
  app.cancelEdit = () => {
    const e = app.edit;
    if (!e) return;
    app.edit = null;
    hint = null;
    drawHint();
    app.show(e.si);
    app.reveal(app.sel.r, app.sel.c);
    app.draw();
    app.focusGrid();
  };

  /** A press on a sheet's tab: while a formula is typed, the other sheet shows and a press on its cells points at them. */
  app.tabTo = (si) => {
    // (A text that can not be written keeps its sheet: commitEdit says why.)
    if (app.edit && !app.canEdit(true)) return app.commitEdit();
    if (app.edit) {
      if (app.canPoint()) {
        // (The other sheet shows at its own place: app.show keeps each sheet's scroll and selection.)
        app.show(si);
        app.edit.point = null;
        app.draw();
        return src().focus({ preventScroll: true });
      }
      app.commitEdit(0, 0, { stay: true });
    }
    app.show(si);
    app.focusGrid();
  };

  // ---------------------------------------------------------------- the keys of a text (input.js sends them here)

  /** A key while a text is typed. Answers true if it was the grid's (the browser then does nothing with it). */
  app.editKey = (e) => {
    const ed = app.edit,
      mod = e.metaKey || e.ctrlKey,
      input = src();
    if (hint?.kind == "names" && !mod) {
      if (e.key == "ArrowDown" || e.key == "ArrowUp") {
        hint.pick = (hint.pick + (e.key == "ArrowDown" ? 1 : hint.list.length - 1)) % hint.list.length;
        drawHint();
        return true;
      }
      // (Tab or Enter takes the picked name: the text as it is would be no formula.)
      if ((e.key == "Tab" || e.key == "Enter") && !e.shiftKey && !e.altKey) return (acceptHint(), true);
    }
    if (e.key == "Enter") {
      if (e.altKey) return true;
      if (mod) app.commitEdit(0, 0, { all: true });
      else app.commitEdit(e.shiftKey ? -1 : 1, 0, { next: app.phone && ed.box == "bar" && !e.shiftKey, enter: true });
      return true;
    }
    if (e.key == "Tab") return (app.commitEdit(0, e.shiftKey ? -1 : 1, { tab: true }), true);
    if (e.key == "Escape") {
      // (The list of names goes first; the next Escape ends the text.)
      if (hint?.kind == "names") {
        quietAt = input.value;
        hint = null;
        drawHint();
      } else app.cancelEdit();
      return true;
    }
    // Home and End move the caret in the text, and Page Up and Page Down do nothing: the grid behind does not scroll.
    if (["Home", "End", "PageUp", "PageDown"].includes(e.key) && !e.altKey) {
      if (e.key == "Home" || e.key == "End") {
        const to = e.key == "Home" ? 0 : input.value.length,
          from = !e.shiftKey ? to : input.selectionDirection == "backward" ? input.selectionEnd : input.selectionStart;
        input.setSelectionRange(Math.min(from, to), Math.max(from, to), to < from ? "backward" : "forward");
        ed.point = null;
      }
      return true;
    }
    if (e.key == "F2") {
      ed.mode = ed.mode == "edit" ? "enter" : "edit";
      ed.point = null;
      return true;
    }
    if (e.key == "F4") {
      // (A range that was just pointed at turns whole; else the end that the caret is in.)
      const next = cycleAbs(input.value, input.selectionStart ?? 0, input.selectionEnd ?? 0, !!ed.point);
      if (next) {
        ed.point = null;
        setText(next.text, next.from, next.to);
      }
      return true;
    }
    if (e.key.startsWith("Arrow") && !mod && !e.altKey && ed.mode == "enter") {
      const dr = e.key == "ArrowDown" ? 1 : e.key == "ArrowUp" ? -1 : 0,
        dc = e.key == "ArrowRight" ? 1 : e.key == "ArrowLeft" ? -1 : 0;
      if (app.canPoint()) {
        const p = ed.point ?? { r: ed.si == app.si ? ed.r : 0, c: ed.si == app.si ? ed.c : 0 };
        const from = ed.point ? { r: p.r, c: p.c, r2: p.r2, c2: p.c2 } : { r: p.r, c: p.c, r2: p.r, c2: p.c };
        if (e.shiftKey && ed.point) app.pointAt(from.r, from.c, from.r2 + dr, from.c2 + dc);
        else app.pointAt(from.r2 + dr, from.c2 + dc);
        return true;
      }
      if (ed.box == "cell" && !e.shiftKey) return (app.commitEdit(dr, dc), true);
    }
    return false;
  };

  // ---------------------------------------------------------------- the inputs' own events

  for (const input of [el.ed, el.input]) {
    input.addEventListener("input", () => {
      if (app.edit) {
        app.edit.point = null;
        return sync();
      }
      // The first key in the hidden editor starts the cell's text.
      if (input == el.ed && el.ed.value) app.startEdit("enter", { text: el.ed.value, box: "cell" }) || (el.ed.value = "");
    });
    input.addEventListener("beforeinput", (e) => {
      if (!app.edit && !app.canEdit()) e.preventDefault();
    });
    input.addEventListener("compositionstart", () => {
      if (!app.edit && input == el.ed) app.startEdit("enter", { text: "", box: "cell" });
    });
    // The caret moved in the text (a click, an arrow): the hint follows, and the next press on a cell writes a new reference.
    for (const type of ["keyup", "pointerup"])
      input.addEventListener(type, () => {
        if (!app.edit || src() != input) return;
        const caret = input.selectionStart;
        if (app.edit.point && caret != app.edit.point.to) app.edit.point = null;
        const next = hintOf(input.value, caret ?? 0);
        if (JSON.stringify(next) != JSON.stringify(hint)) {
          hint = next;
          drawHint();
        }
      });
  }
  el.input.addEventListener("focus", () => {
    if (app.edit) {
      if (app.edit.box != "bar") {
        app.edit.box = "bar";
        app.edit.mode = "edit";
        app.draw();
      }
    } else if (!app.startEdit("edit", { box: "bar" })) el.input.blur();
  });
  el.ed.addEventListener("focus", () => {
    if (app.edit && app.edit.box != "cell") {
      app.edit.box = "cell";
      app.draw();
    }
  });
  // The focus left the sheet (a press outside it, or the keyboard closed): the text is written. Not when the window
  // itself lost the focus: the person comes back to the text. And not at once: a press on one of the sheet's own
  // keys or cells may take the focus for a moment (Safari), and gives it back.
  // After a press on one of the sheet's own parts the focus can be on nothing at all (the page's body: a tap on a
  // name of the list, in a frame): the text takes it back, and is not written.
  let pressed = -1e9;
  app.root.addEventListener("pointerdown", () => (pressed = performance.now()), true);
  app.root.addEventListener("focusout", () =>
    setTimeout(() => {
      if (!app.edit || !document.hasFocus() || app.root.contains(document.activeElement)) return;
      if (document.activeElement == document.body && performance.now() - pressed < 800) return src().focus({ preventScroll: true });
      if (app.canEdit(true)) app.commitEdit(0, 0, { stay: true, blur: true });
    }, 150)
  );

  /** A key of the row over a phone's keyboard (parts.js): its character goes into the text, at the caret. */
  app.typeKey = (ch) => {
    if (!app.edit) return;
    const input = src(),
      from = input.selectionStart ?? input.value.length,
      to = input.selectionEnd ?? from;
    app.edit.point = null;
    setText(input.value.slice(0, from) + ch + input.value.slice(to), from + ch.length);
    input.focus({ preventScroll: true });
  };
  // The buttons of the bar: the focus stays where the person types.
  el.bar.addEventListener("mousedown", (e) => e.target.closest("button") && e.preventDefault());
  el.bar.addEventListener("click", (e) => {
    const b = e.target.closest("button");
    if (!b) return;
    if (b.classList.contains("sg-ok")) app.commitEdit(0, 0, { stay: true, blur: app.phone });
    else if (b.classList.contains("sg-cancel")) {
      app.cancelEdit();
      if (app.phone) {
        el.input.blur();
        el.ed.blur();
      }
    } else if (b.classList.contains("sg-undo")) app.undo();
    else if (b.classList.contains("sg-redo")) app.redo();
  });
}
