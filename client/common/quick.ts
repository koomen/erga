// A document's breadcrumbs' room, in the viewer (bars.ts) and in the editor (client/shell/chrome.ts) alike: the
// breadcrumbs' bar ends 8px before the buttons' bar (--nav-room). What fits is measured, the words at their full width,
// not a window's width; a pointer decides only whether the bar folds (a finger), the keys nothing. On another of the document's pages, its name (the last
// crumb, which opens the pages) comes first: the document's crumb gives up its room before it, down to a few letters,
// and then goes too (`.no-up`; its pages' first row is it): out of sight and out of the keys' way, not out of a screen
// reader's trail (client/inline/bars.css). On a phone the quick actions are always open. Where the trail does not show
// whole beside them, on a phone or under a finger, the less used ones fold into More (more.ts): the title stays readable.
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
    folds = matchMedia("(max-width: 759.98px), (pointer: coarse)"),
    body = o.on ?? document.body;
  // (On a phone the others' stack is hidden: client/styles/editor.css. Coalesced via rAF so toggling `.no-up` never
  // triggers a synchronous ResizeObserver loop in WebKit.)
  let raf = 0;
  const update = () => {
    // Once the editor's mountQuick is active (with #people stack), yield to it rather than fighting over --nav-room/.no-up.
    if (!o.stack && body.classList.contains("erga-editing") && body.classList.contains("erga-editor-ready")) return;
    // Each crumb at the width its words want (up to its own most: client/inline/bars.css), what it shows now or not.
    // (The document's crumb, on another of its pages, at its full width; while it's out of sight, as last measured.)
    const inPage = o.nav.classList.contains("erga-in-page") && !o.nav.querySelector<HTMLElement>(".erga-sub")?.hidden,
      up = inPage
        ? [...o.nav.querySelectorAll<HTMLElement>(":scope > :is(.erga-here:not(.erga-sub), .nav-title)")].find((e) => e.checkVisibility())
        : null;
    let rest = 16,
      upW = 0;
    for (const el of o.nav.children) {
      const h = el as HTMLElement;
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
    // The title readable on a phone or under a finger: where the trail does not show whole beside every button, the bar
    // folds its less used ones into More (more.ts), and the trail has that room too. (Measured unfolded each time: the
    // buttons change as one edits.) With a mouse on a wider window a long title ends in an ellipsis, and every button
    // stays where the hand knows it.
    const roomNow = () => Math.max(0, barEdge(o.bar, phone.matches ? undefined : o.stack) - navLeft(o.nav) - 8);
    o.bar.classList.remove("erga-fold");
    let room = roomNow();
    if (folds.matches && rest > room + 0.5 && o.bar.querySelector(".erga-more-button")) {
      o.bar.classList.add("erga-fold");
      room = roomNow();
    }
    o.nav.style.setProperty("--nav-room", `${room}px`);
    const noUp = !!up && rest - upW + Math.min(upW, UP_LEAST) > room + 0.5;
    o.nav.classList.toggle("no-up", noUp);
    // (A dropped crumb is out of the keys' way; a screen reader still reads it.)
    for (const t of o.nav.querySelectorAll<HTMLElement>(":scope > :is(.erga-here:not(.erga-sub), .nav-title)"))
      if (noUp && t == up) t.setAttribute("tabindex", "-1");
      else t.removeAttribute("tabindex");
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
  folds.addEventListener("change", navRoom);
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
