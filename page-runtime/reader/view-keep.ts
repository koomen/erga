// Keeps the page's view (page-runtime/reader/page-view.ts) over a load: where the window and each element are scrolled to, and its
// history.state. Kept in this tab as it changes; the page that loads in this one's place (erga-keep in its address:
// an edit that needs the load, a reload by the person) opens with it. That page is out of sight until its own
// scripts have run (a canvas's camera is where its address says), the viewer has said what its bars cover, and the
// view is there (its content may still be coming), or as far as it goes once it has loaded, or after a moment. Then
// it tells the viewer (erga-placed), which shows it in place of the old page (client/common/frame-swap.ts).
//
// Trap: the page that loads again in this one's place (its address says erga-keep) is out of sight until it shows the
// view this one had (`place`), and the viewer shows it only when it says so (erga-placed). A new wait there needs its
// end, and its event for `soon`: `check` runs on no frame without one.
//
// Trap: the view is saved only while the page shows, never as it goes (pagehide). A browser with a process for each
// site (every person's; the document's files are on another site than the viewer) says that a frame that goes is
// scrolled to 0, and that view took the kept one's place: the next load opened at the page's top.

import { goToPartOnParse, initView, keptView, showView, viewOf, type View } from "./page-view";

/** `page`: its path in the document. `keep`: the load's key (erga-keep), if this page loads in another's place. */
export function keepView(
  page: string,
  keep: string | undefined,
  on: {
    tell(m: unknown): void;
    /** What the viewer hears of the page is checked at the next frame. */
    soon(): void;
    /** The page's scripts have run, and the viewer has said what its bars cover. */
    ready(): boolean;
  }
) {
  const VIEW = "erga:view:" + page,
    moved = new Set<Element>(),
    back = keptView(window, moved),
    /** How long a page with no text or picture to paint waits before it says that it shows its view. */
    PAINT_MS = 1000;
  let keeping = keep !== undefined,
    want: View | null = initView(window, VIEW, keeping),
    placing: HTMLStyleElement | null = null;
  if (!keeping) goToPartOnParse(window);
  function placed() {
    if (!keeping) return;
    if (want) showView(window, want, moved);
    back.kept(want);
    keeping = false;
    want = null;
    placing?.remove();
    // (For the editor, which may be up already: what is out of sight takes no focus. page-runtime/room/frame.ts.)
    dispatchEvent(new Event("ergaplaced"));
    painted(() => on.tell({ type: "erga-placed", keep }));
    on.soon();
  }
  /**
   * Runs `then` when the page's view is on the screen: the browser says when the page's first text or picture is
   * there (first-contentful-paint: out of sight, the page painted none). A page that painted some before, or a
   * browser that does not say: two frames on. A page with none to paint: PAINT_MS on.
   *
   * Trap: two frames on is not "on the screen". The browser runs the second frame before it has drawn the first: the
   * viewer took the old page away up to 60 ms before this one showed, and the tab painted an empty page between.
   */
  function painted(then: () => void) {
    const FIRST = "first-contentful-paint";
    if (!window.PerformanceObserver?.supportedEntryTypes?.includes("paint") || performance.getEntriesByName(FIRST).length) {
      requestAnimationFrame(() => requestAnimationFrame(then));
      return;
    }
    const go = () => {
      clearTimeout(late);
      seen.disconnect();
      then();
    };
    const seen = new PerformanceObserver((list) => {
      if (list.getEntriesByName(FIRST).length) go();
    });
    const late = setTimeout(go, PAINT_MS);
    seen.observe({ type: "paint", buffered: true });
  }
  function place() {
    if (!keeping || !on.ready()) return;
    if (!want || showView(window, want, moved) || document.readyState == "complete") placed();
  }
  if (keeping) {
    placing = document.createElement("style");
    placing.setAttribute("data-erga", "");
    placing.textContent = "html { visibility: hidden !important; }";
    (document.head || document.documentElement).append(placing);
    setTimeout(placed, 1500);
  }
  let saving = false;
  function save() {
    saving = false;
    if (keeping) return;
    try {
      sessionStorage.setItem(VIEW, JSON.stringify(viewOf(window, moved)));
    } catch {
      /* no storage, or it is full: the next page opens at its start */
    }
  }
  function saveSoon() {
    if (saving) return;
    saving = true;
    requestAnimationFrame(save);
  }
  document.addEventListener(
    "scroll",
    (e) => {
      if (e.target instanceof Element) moved.add(e.target);
      saveSoon();
    },
    { capture: true, passive: true }
  );

  return {
    back,
    /** The page is out of sight still, until its view is there. */
    keeping: () => keeping,
    /** Shows the page now, with its view as far as it goes. */
    placed,
    /** Shows the page, if its view is there. */
    place,
    saveSoon,
  };
}
