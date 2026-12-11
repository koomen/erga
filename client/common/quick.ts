// The breadcrumbs' room, in the viewer, on the app's pages and on a published site (bars.ts) and in the editor
// (client/shell/chrome.ts) alike: the breadcrumbs' bar ends 8px before the buttons' bar (--nav-room). The trail is
// whole where it fits; where it doesn't, it drops from its start: first erga › (.erga-short), then Documents ›
// (.tight), so where you are (the document, and the page of it you're on) gets the room (client/inline/bars.css).
// What fits is measured, the words at their full width, not a window's width; a pointer or the keys change nothing.
// A dropped crumb is out of sight and out of the keys' way (the buttons' bar has Documents), not out of a screen
// reader's trail. On a phone the quick actions are always open, and `.no-sub` drops the last crumb that has no room left.
/** The breadcrumbs' least room on a phone with a page's name in them: the caret, the arrow and four letters. */
const SUB_ROOM = 100;

export function mountQuick(o: {
  /** The breadcrumbs' bar and the buttons' bar. */
  nav: HTMLElement;
  bar: HTMLElement;
  /** What carries the editing classes: the body, or a published site's controls' host. */
  on?: HTMLElement;
  /** The others' stack left of the bar (the editor's #people), if there is one. */
  stack?: HTMLElement;
}) {
  // (Once for a page's bars: a document's are mounted as the page parses, client/inline/crumbs.ts, and again by its
  // viewer, client/common/bars.ts. The editor's, with its stack, is its own.)
  if (!o.stack) {
    if (o.nav.dataset.fits != null) return;
    o.nav.dataset.fits = "";
  }
  const phone = matchMedia("(max-width: 759.98px)"),
    body = o.on ?? document.body;
  // (On a phone the others' stack is hidden: client/styles/editor.css. Coalesced via rAF so toggling `.tight` never
  // triggers a synchronous ResizeObserver loop in WebKit.)
  let raf = 0;
  const update = () => {
    // Once the editor's mountQuick is active (with #people stack), yield to it rather than fighting over --nav-room/.tight.
    if (!o.stack && body.classList.contains("erga-editing") && body.classList.contains("erga-editor-ready")) return;
    const room = Math.max(0, barEdge(o.bar, phone.matches ? undefined : o.stack) - navLeft(o.nav) - 8);
    o.nav.style.setProperty("--nav-room", `${room}px`);
    // The last crumb (a page's name: client/viewer/nav.ts) needs a few letters' room beside the document's caret: on a
    // phone, editing (the buttons leave about 70px) it has none, viewing (about 130px) some.
    o.nav.classList.toggle("no-sub", phone.matches && room < SUB_ROOM);
    const brand = o.nav.querySelector<HTMLElement>(".erga-brand, .nav-brand"),
      back = o.nav.querySelector<HTMLElement>(".erga-crumb, .nav-back");
    // Each crumb's width with its caret, kept while it shows: the full trail's width doesn't change as it drops.
    const keep = (e: HTMLElement | null, on: string, key: "brandW" | "backW") => {
      if (!e || o.nav.classList.contains(on) || !e.offsetWidth) return;
      const sep = e.nextElementSibling as HTMLElement | null;
      o.nav.dataset[key] = String(e.offsetWidth + (sep?.classList.contains("erga-sep") ? sep.offsetWidth : 0));
    };
    keep(brand, "erga-short", "brandW");
    keep(back, "tight", "backW");
    const brandW = Number(o.nav.dataset.brandW) || 0,
      backW = back && !back.hidden ? Number(o.nav.dataset.backW) || 0 : 0;
    // The rest at the width its words want (up to its own most: client/inline/bars.css), what it shows now or not.
    let rest = 16;
    for (const el of o.nav.children) {
      const h = el as HTMLElement;
      if (h == brand || h == back || h == brand?.nextElementSibling || h == back?.nextElementSibling) continue;
      const span = h.matches(".erga-here, .nav-title, .erga-sub") ? h.querySelector<HTMLElement>("span") : null;
      const more = span ? Math.max(0, span.scrollWidth - span.offsetWidth) : 0;
      rest += Math.min(h.offsetWidth + more, parseFloat(getComputedStyle(h).maxWidth) || Infinity);
    }
    const short = brandW + backW + rest > room + 0.5,
      tight = short && backW + rest > room + 0.5;
    o.nav.classList.toggle("erga-short", short);
    o.nav.classList.toggle("tight", tight);
    // (A dropped crumb is out of the keys' way; a screen reader still reads it.)
    for (const [e, off] of [
      [brand, short],
      [back, tight],
    ] as const)
      if (off) e?.setAttribute("tabindex", "-1");
      else e?.removeAttribute("tabindex");
  };
  const navRoom = () => {
    if (raf) return;
    raf = requestAnimationFrame(() => {
      raf = 0;
      update();
    });
  };
  // (A class on the body, as the agent's panel opens, at once: it comes before the frame paints.)
  new MutationObserver(update).observe(body, { attributes: true, attributeFilter: ["class"] });
  new ResizeObserver(navRoom).observe(o.bar);
  new ResizeObserver(navRoom).observe(o.nav);
  if (o.stack) new ResizeObserver(navRoom).observe(o.stack);
  addEventListener("resize", navRoom);
  o.nav.addEventListener("transitionend", navRoom);
  phone.addEventListener("change", navRoom);
  update();
}

/**
 * Where the breadcrumbs' bar starts, or will once it has slid there (as the agent's panel opens or closes: its `left`
 * moves, client/inline/app.css): so the trail drops or comes back once, as the slide starts, not squeezed on the way.
 */
function navLeft(nav: HTMLElement): number {
  const slide = nav.getAnimations().find((a) => (a as CSSTransition).transitionProperty == "left");
  const to = parseFloat(String((slide?.effect as KeyframeEffect | undefined)?.getKeyframes().at(-1)?.left));
  return Number.isFinite(to) ? to : nav.getBoundingClientRect().left;
}

/**
 * Where the buttons' bar starts, with what is left of it: the save mark, where it shows (client/inline/bars.css: 24px
 * wide, and it touches the bar), and then the others' stack at its width at rest (people.ts, data-w), 8px on, and 10px from the
 * breadcrumbs (2, and the 8 each caller leaves). The stack spread by a hover goes over the breadcrumbs for a moment,
 * and they don't move for it.
 */
export function barEdge(bar: HTMLElement, stack?: HTMLElement | null): number {
  const w = Number(stack?.dataset.w) || 0,
    mark = bar.querySelector<HTMLElement>(".save-state")?.offsetWidth ? 24 : 0;
  return bar.getBoundingClientRect().left - mark - (w ? w + (mark ? 10 : 12) : 0);
}
