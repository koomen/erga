// deck/film.js: the slides of a deck drawn small, for the deck editor (deck/editor.js).
//
// A list at the side on a desktop, a row under
// the slide on a phone. Each is a copy of its slide with the page's own styles, in a shadow root of its own, so the
// deck's look reaches the copy and nothing else. It draws them, marks the one that shows and each one with a box over
// its edge (text that will not show on stage), and drags one to a new place; the editor handles the presses and the keys.
//
// Trap: a copy is laid out 960 px wide and drawn smaller (--k), not laid out small: at a few px a line breaks at
// another word than on the slide, and the mark for text over the edge would be wrong.

import { icons } from "../controls.js";
import { isOver } from "./hands.js";

/** The list in `list` (an <ol> in the editor's shadow root `root`). `phone()` says whether the layout is a phone's. */
export function makeFilm(deck, root, list, phone) {
  const pageSheet = new CSSStyleSheet(),
    thumbSheet = new CSSStyleSheet();
  thumbSheet.replaceSync(
    ":host { display: block; } section { display: block !important; position: relative !important; left: 0 !important; top: 0 !important; width: 960px !important; margin: 0 !important; transform: scale(var(--k, .11)) !important; transform-origin: 0 0 !important; overflow: clip !important; box-shadow: none !important; }"
  );
  /** The page's own styles, for the small slides (the document's fonts reach them by themselves). */
  function readCss() {
    let text = "";
    for (const s of document.styleSheets) {
      try {
        for (const r of s.cssRules) if (!(r instanceof CSSFontFaceRule)) text += r.cssText + "\n";
      } catch {}
    }
    pageSheet.replaceSync(text);
  }
  let thumbs = [],
    shown = [];
  function draw() {
    const all = deck.slides(),
      had = !!root.activeElement?.closest(".film");
    shown = all;
    list.innerHTML =
      all
        .map(
          (_, i) =>
            `<li class="thumb" data-i="${i}"><span class="num" aria-hidden="true">${i + 1}</span><button type="button" class="pick" tabindex="-1"><span class="mini"></span></button>` +
            `<button type="button" class="more" data-act="slide-more" data-i="${i}" tabindex="-1" aria-haspopup="menu" aria-expanded="false" aria-label="Slide ${i + 1} options" title="Slide options">${icons.more}</button></li>`
        )
        .join("") +
      `<li class="addtile"><button type="button" data-act="add-slide" aria-label="New slide" title="New slide">${icons.plus}</button></li><li class="ins" role="none" aria-hidden="true"></li>`;
    thumbs = [...list.querySelectorAll(".thumb")];
    thumbs.forEach((t, i) => {
      const r = t.querySelector(".mini").attachShadow({ mode: "open" });
      r.adoptedStyleSheets = [pageSheet, thumbSheet];
      r.append(deck.clean(all[i]));
    });
    mark(true);
    if (had) focus();
  }
  function mark(scroll) {
    const n = thumbs.length;
    thumbs.forEach((t, i) => {
      const cur = i == deck.at,
        label = (shown[i]?.querySelector(".box.title, .box.heading") ?? shown[i]?.querySelector(".box"))?.textContent
          .replace(/\s+/g, " ")
          .trim();
      const pick = t.querySelector(".pick"),
        mini = t.querySelector(".mini"),
        copy = mini.shadowRoot.firstElementChild,
        r = copy?.getBoundingClientRect();
      mini.style.setProperty("--k", mini.clientWidth / 960);
      const over =
        !!r?.width &&
        [...copy.children].some((b) => {
          const q = b.getBoundingClientRect();
          return (
            b.classList.contains("box") &&
            isOver({
              x: ((q.left - r.left) / r.width) * 100,
              y: ((q.top - r.top) / r.height) * 100,
              w: (q.width / r.width) * 100,
              h: (q.height / r.height) * 100,
            })
          );
        });
      t.classList.toggle("cur", cur);
      t.classList.toggle("over", over);
      pick.setAttribute("aria-current", String(cur));
      pick.setAttribute(
        "aria-label",
        `Slide ${i + 1} of ${n}${label ? ": " + label.slice(0, 80) : ""}${over ? ". A box runs off this slide." : ""}`
      );
      // (The Tab key reaches the slide that shows, and its menu; the arrows go through the others.)
      pick.tabIndex = t.querySelector(".more").tabIndex = cur ? 0 : -1;
    });
    if (scroll) thumbs[deck.at]?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }
  const focus = () => thumbs[deck.at]?.querySelector(".pick").focus({ preventScroll: true });
  /** After a change to the deck: the list again if the slides are others, else the small slides in `dirty`. */
  function update(dirty) {
    const all = deck.slides();
    if (all.length != shown.length || all.some((s, i) => s != shown[i])) draw();
    else for (const s of dirty) thumbs[all.indexOf(s)]?.querySelector(".mini").shadowRoot.replaceChildren(deck.clean(s));
    mark();
  }
  /** Dragging slide i in the list: it goes with the pointer, a line shows where it lands, and `drop` gets its new place. */
  function reorder(i, drop) {
    const ins = list.querySelector(".ins"),
      lifted = thumbs[i];
    let slot = i,
      from = null;
    lifted.classList.add("lift");
    const done = () => {
      lifted.classList.remove("lift");
      lifted.style.transform = "";
      ins.classList.remove("on");
    };
    return {
      client: true,
      move(cx, cy) {
        const p = phone() ? cx : cy;
        from ??= p;
        lifted.style.transform = `translate${phone() ? "X" : "Y"}(${p - from}px)`;
        slot = thumbs.findIndex((t, k) => {
          // (The lifted one counts where it was, not where the pointer has it.)
          const r = t.getBoundingClientRect();
          return p < (phone() ? r.left + r.width / 2 : r.top + r.height / 2) - (k == i ? p - from : 0);
        });
        if (slot < 0) slot = thumbs.length;
        const at = thumbs[slot],
          last = thumbs.at(-1);
        ins.classList.toggle("on", slot != i && slot != i + 1);
        if (phone()) ins.style.left = (at ? at.offsetLeft - 5 : last.offsetLeft + last.offsetWidth + 5) + "px";
        else ins.style.top = (at ? at.offsetTop - 5 : last.offsetTop + last.offsetHeight + 5) + "px";
      },
      end() {
        done();
        drop(slot > i ? slot - 1 : slot);
      },
      cancel: done,
    };
  }
  return {
    readCss,
    draw,
    mark,
    focus,
    update,
    reorder,
    get count() {
      return thumbs.length;
    },
  };
}
