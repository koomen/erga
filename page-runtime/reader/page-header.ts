// The viewer needs scroll and pointer events even over a cross-origin document.
export function watchHeader(tell: (message: unknown) => void, editing: () => boolean, keeping: () => boolean, zooms: () => void) {
  // The fade: where the page is scrolled to, and the pointer over it, at most once a frame.
  let scrolled: string | null = null,
    pointer: { x: number; y: number; toolbar: boolean } | null = null;
  // A page can scroll inside a pane. Only its depth affects the bars, never the canvas offsets.
  const panes = new Set<Element>();
  document.addEventListener(
    "scroll",
    (e) => {
      const pane = e.target;
      if (!(pane instanceof Element)) return;
      if (pane.scrollTop > 0) panes.add(pane);
      else panes.delete(pane);
      report();
    },
    { capture: true, passive: true }
  );
  const toolbar = (e: PointerEvent) => e.composedPath().some((el) => el instanceof Element && el.matches("erga-controls"));
  function report() {
    // (Out of sight, on its way to its view: the viewer hears where it is once it is there.)
    if (keeping()) return;
    // (A page's camera moves as a scroll does: whether it zooms itself may have changed with it.)
    zooms();
    for (const el of panes) if (!el.isConnected || el.scrollTop <= 0) panes.delete(el);
    const y = Math.max(panes.size ? 1 : 0, Math.ceil(scrollY));
    const at = scrollX + "," + scrollY + "," + y;
    if (at !== scrolled) {
      scrolled = at;
      tell({ type: "erga-scroll", y, sx: scrollX, sy: scrollY });
    }
  }
  addEventListener("scroll", report, { passive: true });
  document.addEventListener("scroll", () => zooms(), { passive: true });
  document.addEventListener(
    "pointermove",
    (e) => {
      if (e.pointerType != "mouse") return;
      if (!pointer)
        requestAnimationFrame(() => {
          tell({ type: "erga-pointer", ...pointer! });
          pointer = null;
        });
      pointer = { x: e.clientX, y: e.clientY, toolbar: toolbar(e) };
    },
    { capture: true, passive: true }
  );
  // (On the window, first: the text guard, after this script, keeps a press on the text from the page's handlers.)
  window.addEventListener(
    "pointerdown",
    (e) => {
      if (e.pointerType != "mouse") tell({ type: "erga-pointer", x: e.clientX, y: e.clientY, tap: true, toolbar: toolbar(e) });
      // Editing, a press on the page is one anywhere in the viewer: what it has open closes.
      if (editing()) tell({ type: "erga-press" });
    },
    { capture: true, passive: true }
  );
  // Escape that the page did not take asks the viewer to leave its full screen (client/viewer/full.ts: the browser's
  // own full screen takes the key itself).
  window.addEventListener("keydown", (e) => {
    if (e.key == "Escape" && !e.isComposing && !editing()) setTimeout(() => e.defaultPrevented || tell({ type: "erga-full", on: false }));
  });
  return { report, again: () => (scrolled = null) };
}
