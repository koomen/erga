// The breadcrumbs' room, in the viewer, on the app's pages and on a published site (bars.ts) and in the editor
// (client/shell/chrome.ts) alike: the breadcrumbs' bar ends 8px before the buttons' bar (--nav-room). The trail is
// whole where it fits; where it doesn't, it drops from its start: first erga › (.erga-short), then Documents ›
// (.tight), so where you are (the document, and the page of it you're on) gets the room (client/inline/bars.css).
// What fits is measured, the words at their full width, not a window's width; a pointer or the keys change nothing.
// On another of the document's pages, its name (the last crumb, which opens the pages) comes first: the document's
// crumb gives up its room before it, down to a few letters, and then goes too (`.no-up`; its pages' first row is it).
// A dropped crumb is out of sight and out of the keys' way (the buttons' bar has Documents), not out of a screen
// reader's trail. On a phone the quick actions are always open.
/** The document's crumb at its least, on another of its pages: four letters and the ellipsis (client/inline/bars.css). */
const UP_LEAST = 64;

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
    // (The document's crumb, on another of its pages, at its full width; while it's out of sight, as last measured.)
    const inPage = o.nav.classList.contains("erga-in-page") && !o.nav.querySelector<HTMLElement>(".erga-sub")?.hidden,
      up = inPage
        ? [...o.nav.querySelectorAll<HTMLElement>(":scope > :is(.erga-here:not(.erga-sub), .nav-title)")].find((e) => e.checkVisibility())
        : null;
    let rest = 16,
      upW = 0;
    for (const el of o.nav.children) {
      const h = el as HTMLElement;
      if (h == brand || h == back || h == brand?.nextElementSibling || h == back?.nextElementSibling) continue;
      const span = h.matches(".erga-here, .nav-title, .erga-sub") ? h.querySelector<HTMLElement>("span") : null;
      const more = span ? Math.max(0, span.scrollWidth - span.offsetWidth) : 0;
      let w = Math.min(h.offsetWidth + more, parseFloat(getComputedStyle(h).maxWidth) || Infinity);
      if (h == up) {
        if (o.nav.classList.contains("no-up")) w = Number(o.nav.dataset.upW) || w;
        else o.nav.dataset.upW = String(w);
        upW = w;
      }
      rest += w;
    }
    const short = brandW + backW + rest > room + 0.5,
      tight = short && backW + rest > room + 0.5,
      noUp = tight && !!up && rest - upW + Math.min(upW, UP_LEAST) > room + 0.5;
    o.nav.classList.toggle("erga-short", short);
    o.nav.classList.toggle("tight", tight);
    o.nav.classList.toggle("no-up", noUp);
    // (A dropped crumb is out of the keys' way; a screen reader still reads it.)
    for (const [e, off] of [
      [brand, short],
      [back, tight],
      ...[...o.nav.querySelectorAll<HTMLElement>(":scope > :is(.erga-here:not(.erga-sub), .nav-title)")].map(
        (t) => [t, noUp && t == up] as const
      ),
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
  // (The last crumb, as it shows, goes or takes another name (client/viewer/nav.ts), at once too: a frame later, the
  // document's crumb kept its room for that frame, and on a phone the page's name showed a few letters in, then moved.)
  const sub = o.nav.querySelector(".erga-sub");
  if (sub) new MutationObserver(update).observe(sub, { attributeFilter: ["hidden"], childList: true, subtree: true, characterData: true });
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
  return Number.isFinite(to) ? to : parseFloat(getComputedStyle(nav).left);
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
