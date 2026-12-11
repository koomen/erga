// The breadcrumbs folded (server/pages/bars.ts, after the bar; its look: client/inline/bars.css, .erga-fold): the trail
// before where you are (erga › Documents ›) is out of sight, and the bar's glass starts at the crumb of where you are,
// until the pointer or the keys come to the bar. The crumbs keep their places, so nothing moves as the trail comes and
// goes: this script measures where the glass starts (--crumbs-cut) and keeps it, as the bar's words change (the editor's
// title for the viewer's, a font that loads). It runs as the page parses, so the first paint is folded.
//
// Trap: not CSS's :hover. A pointer that goes from the bar straight onto a document's page (its frame, another site's
// process) leaves the bar :hover for good: the viewer hears no event at all. So the pointer's moves on the bar say
// it is there (.erga-over), and its leave or a move on the page (erga-pointer: client/viewer/nav.ts) that it is gone.

export default function crumbs(): void {
  const nav = document.currentScript?.previousElementSibling as HTMLElement | null;
  if (!nav?.matches(".erga-crumbs")) return;
  let raf = 0;
  const measure = () => {
    raf = 0;
    // Where you are: the document's crumb (editing, the editor's title in its place), or an app page's own.
    const here = [...nav.querySelectorAll<HTMLElement>(":scope > .erga-here, :scope > #doc-title")].find((e) => e.getClientRects().length);
    const cut = here ? here.getBoundingClientRect().left - nav.getBoundingClientRect().left - 6 : 0;
    nav.classList.toggle("erga-fold", cut > 0);
    nav.style.setProperty("--crumbs-cut", `${cut}px`);
  };
  const later = () => (raf ||= requestAnimationFrame(measure));
  const sizes = new ResizeObserver(later);
  sizes.observe(nav);
  for (const e of nav.children) sizes.observe(e);
  new MutationObserver(later).observe(document.body, { attributes: true, attributeFilter: ["class"] });
  new MutationObserver(later).observe(nav, { attributes: true, subtree: true, attributeFilter: ["hidden", "class"] });
  const over = (on: boolean) => (e: PointerEvent) => e.pointerType == "mouse" && nav.classList.toggle("erga-over", on);
  nav.addEventListener("pointermove", over(true), { passive: true });
  nav.addEventListener("pointerleave", over(false), { passive: true });
  measure();
}
