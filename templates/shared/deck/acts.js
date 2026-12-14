// deck/acts.js: what a person does in the deck editor (deck/editor.js). Each is one of the deck's edits (its api.js,
// through the store), and where the selection and the caret go after it: the editor's buttons, keys (keys.js) and
// hands call them.
//
// `h` is the editor: its deck and store, its selection (h.sel) and what follows it, and what it says.

import { LAYOUTS, THEMES } from "./api.js";
import { alignOf, isText, roleOf } from "./bars.js";
import { clamp, endsOn, fitSize, freeSpot, linesOf, r1 } from "./hands.js";
import { countAt } from "./store.js";

export function makeActs(h) {
  const {
    deck,
    store,
    say,
    setSel,
    objectMode,
    clearSel,
    textMode,
    settle,
    flush,
    drawFrames,
    slide,
    boxes,
    placeOf,
    nOf,
    kOf,
    inText,
    caretNow,
  } = h;

  /** One of the deck's edits. Answers whether it was made. */
  async function edit(name, input) {
    endRun();
    const r = await store.edit(name, input);
    if (!r.ok && r.error) say(r.error);
    // (The small slides follow at once: what comes next may put the focus on one.)
    if (r.ok && !h.stopped) flush();
    return !!r.ok && !h.stopped;
  }

  /** A run of arrow keys on a box: the page shows each step at once, and the deck gets one edit (one step to undo) where the run ends. */
  let run = null;
  /** Ends it (unless it is on `but`: the box that stays selected). */
  function endRun(but) {
    if (!run || run.el == but) return;
    const { el, to, was, wait } = run;
    clearTimeout(wait);
    run = null;
    return act.place(el, to, was).then(() => !h.stopped && settle());
  }
  const act = {
    endRun,
    /** A new slide after the one that shows: a heading and text, or in `layout`. */
    async addSlide(layout) {
      setSel(null);
      const i = deck.at + 1;
      deck.showNext(i);
      if (!(await edit("add_slide", layout ? { after: i, layout } : { after: i }))) return deck.showNext(null);
      const first = boxes()[0];
      say(`Slide ${i + 1} of ${deck.slides().length}`);
      // A desktop: the caret is in the new slide's title, to type at once. A phone keeps its keyboard down.
      if (first && !h.touch && isText(first)) textMode(first, "end");
      else settle();
    },
    async dupSlide(i) {
      setSel(null);
      deck.showNext(i + 1);
      if (!(await edit("duplicate_slide", { slide: i + 1 }))) return deck.showNext(null);
      settle();
      say(`Slide ${i + 1} duplicated`);
    },
    async delSlide(i) {
      const n = deck.slides().length;
      if (n < 2) return say("A deck keeps at least one slide.");
      setSel(null);
      deck.showNext(deck.at > i ? deck.at - 1 : Math.min(deck.at, n - 2));
      if (!(await edit("delete_slide", { slide: i + 1 }))) return deck.showNext(null);
      settle();
      say(`Slide ${i + 1} deleted`);
    },
    async moveSlide(i, to) {
      to = clamp(to, 0, deck.slides().length - 1);
      if (to == i) return;
      setSel(null);
      const at = deck.at;
      deck.showNext(at == i ? to : i < at && to >= at ? at - 1 : i > at && to <= at ? at + 1 : at);
      if (!(await edit("move_slide", { slide: i + 1, to: to + 1 }))) return deck.showNext(null);
      settle();
      say(`Slide moved to place ${to + 1}`);
    },
    /** Another layout for slide i (from 0): it shows, and its words stay. */
    async setLayout(i, layout) {
      setSel(null);
      if (deck.at != i) deck.show(i);
      if (await edit("set_layout", { slide: i + 1, layout })) say(`Layout: ${LAYOUTS[layout].name}`);
      settle();
    },
    /** Another theme for the deck. */
    async setTheme(theme) {
      const caret = caretNow();
      if (await edit("set_theme", { theme })) say(`Theme: ${THEMES[theme].name}`);
      settle(caret);
    },
    /** A new text box: at a point of the slide (percent), or in its middle, lower if one is there. */
    async addText(at) {
      if (!slide()) return;
      setSel(null);
      const w = 30,
        p = at ? { x: r1(clamp(at.x - 1, 0, 100 - w)), y: r1(clamp(at.y - 3.5, 0, 90)) } : freeSpot(w, boxes().map(placeOf));
      if (!(await edit("add_box", { slide: deck.at + 1, x: p.x, y: p.y, w }))) return;
      const el = boxes().at(-1);
      if (el) textMode(el, "end");
    },
    async dupBox() {
      const el = h.sel?.el;
      if (!el?.isConnected) return;
      if (!(await edit("duplicate_box", { slide: nOf(el), box: kOf(el) }))) return;
      const copy = boxes().at(-1);
      if (copy) objectMode(copy);
    },
    /** A copied box (its HTML), on the slide that shows: at its place, or beside a box that is there. */
    async pasteBox(html) {
      if (!slide()) return;
      setSel(null);
      if (!(await edit("add_box", { slide: deck.at + 1, html }))) return;
      const el = boxes().at(-1);
      if (el) objectMode(el);
      say("Box pasted");
    },
    /** A copied slide (its HTML), after slide i (from 0): it shows. */
    async pasteSlide(i, html) {
      setSel(null);
      deck.showNext(i + 1);
      if (!(await edit("add_slide", { after: i + 1, html }))) return deck.showNext(null);
      settle();
      say(`Slide ${i + 2} pasted`);
    },
    async delBox() {
      const el = h.sel?.el;
      if (!el?.isConnected) return;
      h.sel = null;
      await edit("delete_box", { slide: nOf(el), box: kOf(el) });
      settle();
      say("Box deleted");
    },
    /** A box's text style or how its text lines up: the caret stays where it is. */
    async style(change) {
      const el = h.sel?.el;
      // (Not an edit that changes nothing: Erga would say it was refused.)
      if (!el?.isConnected || !isText(el) || change.role == roleOf(el) || change.align == alignOf(el)) return;
      const caret = caretNow() ?? h.kept,
        // (A new text style makes the first line's element anew: the caret comes back by its count of characters.)
        at = caret && el.contains(caret.anchor) ? [countAt(el, caret.anchor, caret.ao), countAt(el, caret.focus, caret.fo)] : null;
      h.kept = null;
      const n = nOf(el),
        k = kOf(el),
        typing = !!h.sel.text;
      await edit("set_box", { slide: n, box: k, ...change });
      // (Erga's editor may make the box's element anew with its first line: the selection goes to the new one.)
      const now = deck.slides()[n - 1]?.children[k - 1];
      if (!el.isConnected && now && !h.stopped) h.sel = { el: now, text: typing };
      settle(caret, at);
    },
    /** Puts a box where a drag or a key left it. `was`: its style before, which the page's own store edits from. */
    place(el, to, was) {
      if (!el.isConnected) return false;
      if (!store.erga) was == null ? el.removeAttribute("style") : el.setAttribute("style", was);
      return edit("set_box", { slide: nOf(el), box: kOf(el), ...to });
    },
    nudge(dx, dy, dw = 0) {
      const el = h.sel?.el;
      if (!el?.isConnected) return;
      const p = placeOf(el),
        was = el.getAttribute("style"),
        // (A strip of the box stays on the slide, as when a pointer moves it.)
        to = dw ? { w: r1(clamp(p.w + dw, 8, 100)) } : { x: r1(clamp(p.x + dx, 4 - p.w, 96)), y: r1(clamp(p.y + dy, 4 - p.h, 96)) };
      if (dw ? to.w == r1(p.w) : to.x == r1(p.x) && to.y == r1(p.y)) return;
      // (At once on the page; in the deck when the keys stop.)
      if (dw) el.style.width = to.w + "%";
      else (el.style.left = to.x + "%"), (el.style.top = to.y + "%");
      drawFrames();
      clearTimeout(run?.wait);
      run = { el, was: run ? run.was : was, to: { ...run?.to, ...to }, wait: setTimeout(() => endRun(), 400) };
    },
    /** Text too long for its place: smaller, until it ends on the slide. */
    async fit(el) {
      const s = el.parentElement.getBoundingClientRect(),
        was = el.style.fontSize,
        // (Its size as the page lays it out, over the slide's width so: a zoomed slide's rectangle is larger.)
        now = (parseFloat(getComputedStyle(el).fontSize) / el.parentElement.offsetWidth) * 100;
      const size = fitSize(now, (v) => ((el.style.fontSize = v + "cqw"), endsOn(s, el.getBoundingClientRect())));
      el.style.fontSize = was;
      if (size == null) {
        h.nofit = { el, html: el.outerHTML };
        drawFrames();
        return say("It is too long to fit: Split moves the rest to a new slide.");
      }
      const caret = caretNow();
      await edit("set_box", { slide: nOf(el), box: kOf(el), size });
      settle(caret);
    },
    /** Text too long for its place: the lines over the slide's edge go to a copy of the slide, after it. */
    async split(el) {
      const s = el.parentElement.getBoundingClientRect(),
        keep = linesOf(el).findIndex((l) => !endsOn(s, l.getBoundingClientRect()));
      if (keep < 1)
        return say(
          keep
            ? "Each line of it ends on the slide."
            : "No line of it ends on the slide: move the box up, or make its text smaller with Fit."
        );
      const n = nOf(el),
        k = kOf(el);
      setSel(null);
      if (await edit("split_box", { slide: n, box: k, keep })) say(`The rest is on slide ${n + 1}`);
      settle();
    },
    /** A picture a person dropped or pasted on a plain server (store.js reads the file): a box at that point of the slide (percent), or in its middle. */
    async addImage(img, at) {
      if (!img || !slide()) return say("That file is not an image this browser can read.");
      const ratio = img.width / img.height,
        w = r1(Math.max(2, Math.min(34, (60 * ratio * 9) / 16))),
        tall = ((w / ratio) * 16) / 9;
      setSel(null);
      const to = at
        ? { x: clamp(at.x - w / 2, 0, 100 - w), y: clamp(at.y - tall / 2, 0, Math.max(0, 100 - tall)) }
        : { x: (100 - w) / 2, y: clamp(50 - tall / 2, 4, 80) };
      if (!(await edit("add_image", { slide: deck.at + 1, file: img, x: r1(to.x), y: r1(to.y), w }))) return;
      const el = boxes().at(-1);
      if (el) objectMode(el);
    },
    undo: () => act.history("undo"),
    redo: () => act.history("redo"),
    /**
     * Undo or redo. In Erga, outside the text: the slide that the step changed shows, and the box that it brought back
     * or changed is selected, with no caret. The slide shows also when the person went on at once (a second Undo, a
     * key): only the selection is then left as it is. (A step in text shows its slide by Erga's caret, which goes to
     * the text that changed. A phone keeps its row of tools the deck's: Undo stays under the finger.)
     */
    async history(way) {
      await endRun();
      await h.flowing;
      const sign = (b) => deck.clean(b).outerHTML,
        was = store.erga && !inText() ? deck.slides().map((s) => [...s.children].map(sign)) : null,
        mine = ++h.acted;
      store[way]();
      say(way == "undo" ? "Undo" : "Redo");
      if (!store.erga) return;
      // (Erga's editor has made the step by now, and may have put its caret in the text that it changed.)
      setTimeout(() => {
        if (h.stopped) return;
        flush();
        if (!was) return;
        const now = deck.slides(),
          same = (s, i) => s.children.length == was[i]?.length && [...s.children].every((b, k) => sign(b) == was[i][k]),
          to = now.length == was.length && same(now[deck.at], deck.at) ? now.findIndex((s, i) => !same(s, i)) : -1;
        if (to >= 0) deck.show(to);
        // (The person went on, with the next Undo or elsewhere: the selection is theirs.)
        if (h.acted != mine) return;
        const el = boxes().find((b) => !was[deck.at]?.includes(sign(b)));
        if (h.phone) clearSel();
        else el ? objectMode(el) : h.sel?.el.isConnected ? objectMode(h.sel.el) : clearSel();
      });
    },
  };
  return act;
}
