// A page laid out taller (a column page zoomed below 100%: shared/browser/zoom.ts, layOf) cannot stay scrolled as far
// down as it was: the browser brings it back to its end. As it gets shorter again, it goes back to where it was, so a
// zoom back to 100% finds the text where the person left it. The place is forgotten when the window is back to the
// height it had, or as anyone scrolls (the person's wheel, key, touch or click; any scroll away from the page's end).

/** The place to go back to: where the page was scrolled (`y`), with the window's height then (`h`). */
export type Wanted = { y: number; h: number } | null;

/**
 * As the window's height changes from `wasH` to `h`: the page was scrolled to `was`, it is at `y`, and it scrolls as far
 * as `max` now. Gives the place still wanted, and where to scroll (null: stay).
 */
export function scrollBack(
  wanted: Wanted,
  was: number,
  wasH: number,
  y: number,
  h: number,
  max: number
): { wanted: Wanted; to: number | null } {
  if (!wanted) return { wanted: h > wasH && was > y && y >= max - 1 ? { y: was, h: wasH } : null, to: null };
  const to = Math.min(wanted.y, Math.max(0, max));
  return { wanted: h > wanted.h && wanted.y > max ? wanted : null, to: Math.abs(to - y) < 0.5 ? null : to };
}

export function keepScrollBack() {
  let was = scrollY,
    wasH = innerHeight,
    wanted: Wanted = null;
  const max = () => document.documentElement.scrollHeight - innerHeight;
  addEventListener(
    "scroll",
    () => {
      if (wanted && scrollY < max() - 1) wanted = null;
      if (!wanted) was = scrollY;
    },
    { passive: true }
  );
  const forget = (e: Event) => {
    // (Not a pinch, nor a zoom key: they zoom, and it is the zoom that goes back.)
    if ((e as WheelEvent | KeyboardEvent).ctrlKey || (e as KeyboardEvent).metaKey) return;
    if (e.type == "touchmove" && (e as TouchEvent).touches.length > 1) return;
    wanted = null;
    was = scrollY;
  };
  for (const type of ["wheel", "keydown", "pointerdown", "touchmove"]) addEventListener(type, forget, { capture: true, passive: true });
  addEventListener("resize", () => {
    const next = scrollBack(wanted, was, wasH, scrollY, innerHeight, max());
    wanted = next.wanted;
    wasH = innerHeight;
    if (next.to != null) scrollTo({ top: next.to, behavior: "instant" });
  });
}
