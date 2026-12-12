// Where the page's content is, for the viewer (erga-edges: client/viewer/zoom.ts; shared/browser/zoom.ts, Band), px of
// the page from its top left: its text, when it is one column (the outer edges of its paragraphs, headings and list
// items), and what its body shows (a deck's slide: the children of its body that show). Told at once, and again when
// they change: as it loads, the window's size, or the page's height (its root's: the editor may put another body in its
// place). A page whose text is not in its body's own paragraphs (a paper's is the engine's picture, in a shadow root:
// templates/shared/typeset/zoom.js) names its column itself: window.ergaColumn gives the elements around it (none: no
// one column now), and the event erga-edges on the window says that they changed.

type Edges = { l: number; t: number; r: number; b: number };

/** The edges around the elements (null: none shows), not those fixed to the window. */
function around(els: Iterable<Element>): Edges | null {
  let l = Infinity,
    t = Infinity,
    r = -Infinity,
    b = -Infinity;
  for (const el of els) {
    const q = el.getBoundingClientRect();
    if (!q.width || getComputedStyle(el).position == "fixed") continue;
    l = Math.min(l, q.left + scrollX);
    t = Math.min(t, q.top + scrollY);
    r = Math.max(r, q.right + scrollX);
    b = Math.max(b, q.bottom + scrollY);
  }
  const round = (n: number) => Math.round(n * 100) / 100;
  return r > l ? { l: round(l), t: round(t), r: round(r), b: round(b) } : null;
}

/** Tells the page's edges now and as they change. */
export function watchPageEdges(tell: (m: unknown) => void, root: Element): void {
  let said = "";
  const edges = () => {
    const body = document.body;
    const own = (window as Window & { ergaColumn?: unknown }).ergaColumn;
    let column: Iterable<Element> = [];
    try {
      column =
        typeof own == "function"
          ? (own() as Iterable<Element>)
          : (body?.querySelectorAll("p, li, h1, h2, h3, h4, h5, h6, blockquote, dd, dt, figcaption") ?? []);
    } catch (err) {
      console.error("window.ergaColumn threw:", err);
    }
    const text = around(column),
      // (Not Erga's own parts in it: erga-steps, the deck's editor.)
      slide = around(
        [...(body?.children ?? [])].filter((el) => !/^(erga-|deck-|script$|style$)/.test(el.localName) && !el.hasAttribute("data-erga"))
      ),
      now = JSON.stringify([text, slide]);
    if (now != said) tell({ type: "erga-edges", text, slide });
    said = now;
  };
  edges();
  addEventListener("load", edges);
  addEventListener("resize", edges);
  addEventListener("erga-edges", edges);
  new ResizeObserver(edges).observe(root);
}
