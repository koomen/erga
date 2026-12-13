// deck/film.js: the slides of a deck drawn small, for the deck editor (deck/editor.js).
//
// A list at the side on a desktop and on a phone on its side; two wide
// under the slide on a phone upright. Each is a copy of its slide with the page's own styles, in a shadow root of its own, so the
// deck's look reaches the copy and nothing else. It draws them, marks the one that shows and each one with a box over
// its edge (text that will not show on stage), and drags one to a new place; the editor handles the presses and the keys.
//
// Trap: a copy is laid out 960 px wide and drawn smaller (--k), not laid out small: at a few px a line breaks at
// another word than on the slide, and the mark for text over the edge would be wrong.

import { icons } from "../controls.js";
import { isOver, placeIn, sortAt } from "./hands.js";

/** The list in `list` (an <ol> in the editor's shadow root `root`). `grid()` says whether it is two wide (a phone upright). */
export function makeFilm(deck, root, list, grid) {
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
      `<li class="addtile"><button type="button" data-act="add-slide" aria-label="New slide" title="New slide">${icons.plus}</button></li>`;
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
        copy = mini.shadowRoot.firstElementChild;
      // (Its scale first: the copy's rectangle and its boxes' are read at one scale.)
      mini.style.setProperty("--k", mini.clientWidth / 960);
      const r = copy?.getBoundingClientRect(),
        over = !!r?.width && [...copy.children].some((b) => b.classList.contains("box") && isOver(placeIn(r, b.getBoundingClientRect())));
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
  /**
   * Dragging slide i in the list: it goes with the pointer (along a desktop's column; both ways on a phone, where the
   * list is two wide), the others ease aside to show the gap where it lands, and `drop` gets its new place.
   */
  function reorder(i, drop) {
    const lifted = thumbs[i],
      film = list.parentElement,
      wide = grid();
    // (Each one's middle as the list is laid out: a slide that eased aside counts where it was.)
    const places = thumbs.map((t) => ({ x: t.offsetLeft + t.offsetWidth / 2, y: t.offsetTop + t.offsetHeight / 2 }));
    // (Where the list is scrolled to as the drag starts: a list that scrolls under the drag moves the slide as far along it.)
    const scroll0 = film.scrollTop;
    let to = i,
      from = null;
    lifted.classList.add("lift");
    film.classList.add("sorting");
    const done = () => {
      lifted.classList.remove("lift");
      film.classList.remove("sorting");
      for (const t of thumbs) t.style.transform = "";
    };
    return {
      client: true,
      move(cx, cy) {
        from ??= { x: cx, y: cy };
        const dx = wide ? cx - from.x : 0,
          dy = cy - from.y + film.scrollTop - scroll0;
        lifted.style.transform = `translate(${dx}px, ${dy}px)`;
        const { to: now, shifts } = sortAt(places, i, dx, dy);
        to = now;
        thumbs.forEach(
          (t, k) => k != i && (t.style.transform = shifts[k].x || shifts[k].y ? `translate(${shifts[k].x}px, ${shifts[k].y}px)` : "")
        );
      },
      end() {
        done();
        drop(to);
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
