// A page's view, which Erga keeps when the page loads again in its place (an edit that needs it, a reload by the
// person): where the window and each element that scrolls are scrolled to, and the page's history.state. The page's
// first script (page-runtime/reader/reader.ts) writes it in this tab's storage as it changes, and the page that loads in its
// place (its address says erga-keep) has it before its first paint. The page's place in its address (#3, a canvas's
// camera) goes with the address itself. A view that only the page's script holds (in a variable) is lost: the page
// keeps it in its address (agents/document/PROMPT.md), which Erga and every browser bring back.
//
// Trap: a parent-fetch load reloads the frame from /erga-loader (scroll 0) via location.reload(). With default
// history.scrollRestoration = "auto", the browser restores the loader's (0, 0) at the page's load event: it wipes out
// `showView`, and any place that a script set before then (the page's own, a find, a link to a part; a picture or a
// web font holds the load event back for seconds). Only input that scrolls stops it. So every page is "manual": the
// loader's place is never worth restoring, and Erga keeps a page's place itself (erga-keep).

/** Where an element is scrolled to: its path from <html> (each step a child's index), its tag, left and top. */
type Scrolled = [path: string, tag: string, left: number, top: number];

export interface View {
  x: number;
  y: number;
  els: Scrolled[];
  /** history.state, when it is plain JSON. */
  state?: unknown;
}

/** At most this many elements' scroll is kept, and a history.state of at most this many characters. */
const MOST = 40,
  STATE_MOST = 100_000;

function pathOf(el: Element): string | null {
  const steps: number[] = [];
  for (let e = el; e.parentElement; e = e.parentElement) steps.unshift([...e.parentElement.children].indexOf(e));
  return el.isConnected ? steps.join("/") : null;
}

function at(d: Document, path: string, tag: string): Element | null {
  let e: Element | undefined = d.documentElement;
  for (const i of path ? path.split("/") : []) e = e?.children[Number(i)];
  return e && e.tagName == tag ? e : null;
}

/**
 * The view now: the window's scroll, and that of each of `scrolled` (the elements that have scrolled; those no longer
 * on the page go from the set) that is not at its start.
 */
export function viewOf(w: Window, scrolled: Set<Element>): View {
  const els: Scrolled[] = [];
  for (const el of scrolled) {
    const path = pathOf(el);
    if (path == null) scrolled.delete(el);
    else if ((el.scrollLeft || el.scrollTop) && els.length < MOST) els.push([path, el.tagName, el.scrollLeft, el.scrollTop]);
  }
  const view: View = { x: w.scrollX, y: w.scrollY, els };
  try {
    const state = w.history.state,
      text = state == null ? "" : JSON.stringify(state);
    if (text && text.length < STATE_MOST) view.state = JSON.parse(text);
  } catch {
    /* not plain JSON: the page keeps it itself */
  }
  return view;
}

/**
 * Scrolls the window and the elements to where `v` says, as far as the page is there yet, and adds the elements to
 * `scrolled`. False while a place is still out of reach (the page's content is still coming).
 */
export function showView(w: Window, v: View, scrolled: Set<Element>): boolean {
  const near = (a: number, b: number) => Math.abs(a - b) < 2;
  if (!near(w.scrollX, v.x) || !near(w.scrollY, v.y)) w.scrollTo(v.x, v.y);
  let there = near(w.scrollX, v.x) && near(w.scrollY, v.y);
  for (const [path, tag, left, top] of v.els) {
    const el = at(w.document, path, tag);
    if (el && (!near(el.scrollLeft, left) || !near(el.scrollTop, top))) el.scrollTo(left, top);
    if (el) scrolled.add(el);
    there &&= !!el && near(el.scrollLeft, left) && near(el.scrollTop, top);
  }
  return there;
}

/** How long after its load a page's view waits for the viewer's word on the zoom, at the most. */
export const KEPT_MS = 1000;

/**
 * The view a page loaded again with (`kept`), until it is there at the zoom the page had all along, or the person moves
 * the page. The viewer says the zoom after the page's hello, and the frame takes its size and the bars' room at it
 * then: `again` puts the view back where it was at that zoom; false when there is none to put back. (A reload of a
 * zoomed page was at the top, or 5 px off at 110%: the re-render oracle's bug hunt, 2026-12-11.) The viewer may say the
 * zoom twice as the page loads (for its width, then for its column), each with its own room, and before the view is
 * kept or after: the view stays until a look with no change of the room finds it there, after a word that came since
 * it was kept, or KEPT_MS after (seed 9010 of the hunt: 5 px off after a second zoomed reload).
 */
export function keptView(w: Window, scrolled: Set<Element>, now = () => Date.now()) {
  let v: View | null = null,
    zoomed = false,
    at = 0;
  for (const type of ["wheel", "keydown", "pointerdown", "touchstart"])
    w.addEventListener(type, () => (v = null), { capture: true, passive: true });
  return {
    kept: (view: View | null) => void ((v = view), (zoomed = false), (at = now())),
    zoomed: () => void (zoomed = true),
    moved: () => void (v = null),
    /** `settled`: the room did not change just now. */
    again(settled: boolean): boolean {
      if (!v) return false;
      if (showView(w, v, scrolled) && settled && (zoomed || now() - at >= KEPT_MS)) v = null;
      return true;
    },
  };
}

/** `v` from storage's text, or null if it isn't one. */
export function readView(text: string | null): View | null {
  try {
    const v = JSON.parse(text ?? "null") as View | null;
    const n = (x: unknown) => typeof x == "number" && Number.isFinite(x);
    if (!v || !n(v.x) || !n(v.y) || !Array.isArray(v.els) || v.els.length > MOST) return null;
    if (!v.els.every((e) => Array.isArray(e) && typeof e[0] == "string" && typeof e[1] == "string" && n(e[2]) && n(e[3]))) return null;
    return v;
  } catch {
    return null;
  }
}

/**
 * Prepares view restoration on load: switches `history.scrollRestoration` to `"manual"` so the parent-fetch
 * `location.reload()` from `/erga-loader` cannot reset scroll to 0 at the load event (see the Trap above); for
 * `erga-keep`, reads the kept `View` from `sessionStorage` and restores `history.state`; otherwise clears any stale kept
 * view.
 */
export function initView(w: Window, key: string, keeping: boolean): View | null {
  try {
    try {
      if ("scrollRestoration" in w.history) w.history.scrollRestoration = "manual";
    } catch {
      /* read-only or restricted history */
    }
    if (!keeping) {
      w.sessionStorage.removeItem(key);
      return null;
    }
    const want = readView(w.sessionStorage.getItem(key));
    if (want && want.state !== undefined) {
      const replace = (w as Window & { History?: typeof History }).History?.prototype?.replaceState ?? w.history.replaceState;
      replace.call(w.history, want.state, "", w.location.href);
    }
    return want;
  } catch {
    return null;
  }
}

/**
 * A link to a part of the page (#s3): the browser does not go there on the loader's reload (the Trap above), so the
 * page does, once it is parsed, unless something has moved it already. Not for a page that loads again in its place
 * (erga-keep): it has its own view.
 */
export function goToPartOnParse(w: Window): void {
  if (w.location.hash.length < 2) return;
  const go = () => {
    if (w.scrollX || w.scrollY) return;
    let id = w.location.hash.slice(1);
    try {
      id = decodeURIComponent(id);
    } catch {
      /* the hash as it is */
    }
    (w.document.getElementById(id) ?? w.document.getElementsByName(id)[0])?.scrollIntoView();
  };
  if (w.document.readyState == "loading") w.document.addEventListener("DOMContentLoaded", go, { once: true });
  else go();
}
