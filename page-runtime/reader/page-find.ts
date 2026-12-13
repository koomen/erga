// Document-only find inside a document's iframe (page-runtime/reader/reader.ts): walks visible text in
// document.body and open comment cards (<erga-comments>'s shadow root), skips non-comment editing overlays,
// paints matches non-destructively via CSS.highlights (erga-find, erga-find-current), and scrolls the active match
// into view without altering document HTML.

import { isMac } from "../../shared/browser/app-keys";
import { FIND_MAX, findOccurrences, isFindKey, isFindNextKey, normalizeSelection } from "../../shared/browser/find";

/** CSS highlight rules for document-only find (shared by the frame's stylesheet and <erga-comments>). */
export const FIND_HIGHLIGHT_CSS =
  "::highlight(erga-find) { background-color: rgba(250, 204, 21, 0.38); color: inherit; } ::highlight(erga-find-current) { background-color: #ff9632; color: #111113; }";

const SKIP_TAGS = new Set([
  "SCRIPT",
  "STYLE",
  "NOSCRIPT",
  "TEMPLATE",
  "HEAD",
  "TITLE",
  "META",
  "LINK",
  "IFRAME",
  "OBJECT",
  "AUDIO",
  "VIDEO",
  "CANVAS",
  "TEXTAREA",
  "INPUT",
  "SELECT",
  "ERGA-CONTROLS",
  "ERGA-SLASH",
  "ERGA-CARET",
  "ERGA-PEERS",
  "ERGA-NOTE",
  "ERGA-DROP-CARET",
  "ERGA-DROP-IMAGE",
  "ERGA-VIEW",
]);

interface Run {
  node: Text;
  start: number;
  end: number;
}

interface HighlightLike {
  priority: number;
}

type HighlightCtor = new (...ranges: Range[]) => HighlightLike;

function isBlock(el: Element, win: Window): boolean {
  if (el.tagName == "BR") return true;
  const d = win.getComputedStyle(el).display;
  return d != "inline" && d != "contents" && !d.startsWith("inline-");
}

function isHidden(el: Element, win: Window): boolean {
  if (el.hasAttribute("hidden")) return true;
  const cs = win.getComputedStyle(el);
  return cs.display == "none" || cs.visibility == "hidden";
}

/** Collects contiguous inline text segments under `root`, splitting on block boundaries and skipping hidden subtrees. */
function collectSegments(root: Element, win: Window): { text: string; runs: Run[] }[] {
  const segments: { text: string; runs: Run[] }[] = [];
  let text = "";
  let runs: Run[] = [];
  const flush = () => {
    if (runs.length) {
      segments.push({ text, runs });
      text = "";
      runs = [];
    }
  };
  const walk = (node: Node) => {
    if (node.nodeType == Node.TEXT_NODE) {
      const value = node.nodeValue;
      if (value) {
        const start = text.length;
        text += value;
        runs.push({ node: node as Text, start, end: text.length });
      }
      return;
    }
    if (node.nodeType != Node.ELEMENT_NODE) return;
    const el = node as Element;
    if (SKIP_TAGS.has(el.tagName) || isHidden(el, win)) return;
    const block = el != root && isBlock(el, win);
    if (block) flush();
    for (let child = el.firstChild; child; child = child.nextSibling) walk(child);
    if (el.shadowRoot && el.tagName != "ERGA-COMMENTS") {
      for (let child = el.shadowRoot.firstChild; child; child = child.nextSibling) walk(child);
    }
    if (block) flush();
  };
  walk(root);
  flush();
  return segments;
}

/** Maps a [start, end) character span inside a collected inline segment back to a live DOM Range. */
function rangeFor(doc: Document, runs: Run[], start: number, end: number): Range | null {
  let startNode: Text | null = null,
    startOffset = 0,
    endNode: Text | null = null,
    endOffset = 0;
  for (const r of runs) {
    if (!startNode && start >= r.start && start < r.end) {
      startNode = r.node;
      startOffset = start - r.start;
    }
    if (end > r.start && end <= r.end) {
      endNode = r.node;
      endOffset = end - r.start;
      break;
    }
  }
  if (!startNode || !endNode) return null;
  const range = doc.createRange();
  range.setStart(startNode, startOffset);
  range.setEnd(endNode, endOffset);
  return range;
}

/** Finds all visible matches for `query` across document.body and open comment cards inside <erga-comments>. */
export function findDocumentRanges(win: Window, query: string, limit = FIND_MAX): Range[] {
  if (!query) return [];
  const doc = win.document;
  const roots: Element[] = [];
  if (doc.body) roots.push(doc.body);
  const commentsHost = doc.querySelector("erga-comments");
  const commentsRoot = commentsHost?.shadowRoot;
  if (commentsRoot) {
    for (const card of commentsRoot.querySelectorAll(".th")) {
      if (!isHidden(card, win)) roots.push(card);
    }
  }
  const ranges: Range[] = [];
  for (const root of roots) {
    if (ranges.length >= limit) break;
    for (const seg of collectSegments(root, win)) {
      if (ranges.length >= limit) break;
      const hits = findOccurrences(seg.text, query, limit - ranges.length);
      for (const hit of hits) {
        const range = rangeFor(doc, seg.runs, hit.start, hit.end);
        if (range) ranges.push(range);
      }
    }
  }
  return ranges;
}

/** Reads a non-collapsed text selection in the document or an open comment card, normalized for pre-fill. */
export function frameSelection(win: Window): string {
  const main = win.getSelection();
  if (main && !main.isCollapsed) {
    const text = normalizeSelection(String(main));
    if (text) return text;
  }
  const commentsRoot = win.document.querySelector("erga-comments")?.shadowRoot as
    | (ShadowRoot & { getSelection?: () => Selection | null })
    | null;
  const inComments = commentsRoot?.getSelection?.();
  return inComments && !inComments.isCollapsed ? normalizeSelection(String(inComments)) : "";
}

export interface PageFind {
  isOpen(): boolean;
  selected(): string;
  search(query: string, index?: number): void;
  step(dir: 1 | -1): void;
  close(): void;
}

// Find paints highlights without moving the selection. Track the selection’s position on screen
// because a picture can grow above it while the keys are in the Find box.
function rememberPlace(win: Window) {
  const sel = win.getSelection();
  if (!sel?.rangeCount) return;
  const range = sel.getRangeAt(0).cloneRange();
  const start = range.startContainer;
  const before = range.getClientRects()[0];
  if (!before || before.bottom < 0 || before.top >= win.innerHeight) return;
  const panes: { el: HTMLElement; top: number; left: number }[] = [];
  for (let el = start.parentElement; el && el !== win.document.scrollingElement; el = el.parentElement) {
    // A pane may only start overflowing after Find opens.
    const css = win.getComputedStyle(el);
    if (css.overflowY !== "visible" || css.overflowX !== "visible") {
      const box = el.getBoundingClientRect();
      panes.push({ el, top: before.top - box.top, left: before.left - box.left });
    }
  }
  return () => {
    // Leave a newer selection alone, including a click into the page while Find is open.
    if (!start.isConnected || !sel.rangeCount) return;
    const current = sel.getRangeAt(0);
    if (
      current.startContainer !== start ||
      current.startOffset !== range.startOffset ||
      current.endContainer !== range.endContainer ||
      current.endOffset !== range.endOffset
    )
      return;
    for (const { el, top, left } of panes) {
      const now = range.getClientRects()[0];
      if (!now) return;
      const box = el.getBoundingClientRect();
      el.scrollBy({ top: now.top - box.top - top, left: now.left - box.left - left, behavior: "instant" });
    }
    const now = range.getClientRects()[0];
    if (now) win.scrollBy({ top: now.top - before.top, left: now.left - before.left, behavior: "instant" });
  };
}

/** Mounts the in-frame matcher, CSS.highlights painter, keyboard shortcuts, and parent message bridge. */
export function mountPageFind(win: Window, tell: (m: unknown) => void, shellOrigin: string): PageFind {
  const doc = win.document;
  const registry = ((win as Window & typeof globalThis).CSS as unknown as { highlights?: Map<string, HighlightLike> } | undefined)
    ?.highlights;
  const Highlight = (win as Window & { Highlight?: HighlightCtor }).Highlight;

  let open = false;
  let returnTo: (() => void) | undefined;
  let handingOff = false;
  let handoffTimer = 0;
  let query = "";
  let ranges: Range[] = [];
  let index = -1;
  let raf = 0;
  let bodyObs: MutationObserver | null = null;
  let commentsObs: MutationObserver | null = null;

  function endHandoff() {
    handingOff = false;
    if (handoffTimer) {
      win.clearTimeout(handoffTimer);
      handoffTimer = 0;
    }
  }

  function paint() {
    if (!registry || !Highlight) return;
    if (!ranges.length) {
      registry.delete("erga-find");
      registry.delete("erga-find-current");
      return;
    }
    const all = new Highlight(...ranges);
    all.priority = 1;
    registry.set("erga-find", all);
    if (index >= 0 && index < ranges.length) {
      const cur = new Highlight(ranges[index]);
      cur.priority = 2;
      registry.set("erga-find-current", cur);
    } else {
      registry.delete("erga-find-current");
    }
  }

  function reveal(range: Range | undefined) {
    if (!range) return;
    const node = range.startContainer;
    const el = node.nodeType == Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
    el?.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
  }

  function report() {
    tell({ type: "erga-find-state", query, total: ranges.length, index });
  }

  function stopWatching() {
    if (raf) {
      win.cancelAnimationFrame(raf);
      raf = 0;
    }
    bodyObs?.disconnect();
    bodyObs = null;
    commentsObs?.disconnect();
    commentsObs = null;
  }

  function queueRefresh() {
    if (!open || !query || raf) return;
    raf = win.requestAnimationFrame(() => {
      raf = 0;
      if (!open || !query) return;
      ranges = findDocumentRanges(win, query);
      index = ranges.length ? Math.min(Math.max(0, index), ranges.length - 1) : -1;
      paint();
      report();
    });
  }

  function startWatching() {
    stopWatching();
    if (!open || !query) return;
    if (doc.body) {
      bodyObs = new MutationObserver(queueRefresh);
      bodyObs.observe(doc.body, { childList: true, subtree: true, characterData: true });
    }
    const commentsRoot = doc.querySelector("erga-comments")?.shadowRoot;
    if (commentsRoot) {
      commentsObs = new MutationObserver(queueRefresh);
      commentsObs.observe(commentsRoot, { childList: true, subtree: true, characterData: true });
    }
  }

  win.addEventListener("ergaedit", queueRefresh);
  win.addEventListener("blur", endHandoff);
  win.addEventListener(
    "beforeinput",
    (e) => {
      if (!handingOff) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.data) tell({ type: "erga-find-type", text: e.data });
    },
    true
  );
  win.addEventListener(
    "keydown",
    (e) => {
      if (e.isComposing) return;
      if (isFindKey(e, isMac)) {
        // A page that finds in its own data gets the key (window.ergaFind: a spreadsheet draws only the cells in view).
        const own = (win as Window & { ergaFind?: unknown }).ergaFind;
        if (typeof own == "function") {
          e.preventDefault();
          e.stopPropagation();
          own();
          return;
        }
        const sel = frameSelection(win);
        if (!open || sel) {
          e.preventDefault();
          e.stopPropagation();
          // Forward any keys or input events arriving before focus crosses into the viewer's find input.
          handingOff = true;
          if (handoffTimer) win.clearTimeout(handoffTimer);
          handoffTimer = win.setTimeout(endHandoff, 250);
          tell({ type: "erga-find-open", ...(sel ? { selection: sel } : {}) });
        }
        return;
      }
      if (handingOff && !e.metaKey && !e.ctrlKey && !e.altKey && e.key.length == 1) {
        e.preventDefault();
        e.stopPropagation();
        tell({ type: "erga-find-type", text: e.key });
        return;
      }
      if (!open) return;
      const dir = isFindNextKey(e, isMac);
      if (dir) {
        e.preventDefault();
        e.stopPropagation();
        tell({ type: "erga-find-step", dir });
      }
    },
    true
  );
  win.addEventListener("message", (e) => {
    if (e.source != win.parent || e.origin != shellOrigin || !e.data) return;
    if (e.data.type == "erga-find" && typeof e.data.query == "string")
      search(e.data.query, typeof e.data.index == "number" ? e.data.index : 0);
    else if (e.data.type == "erga-find-step" && (e.data.dir === 1 || e.data.dir === -1)) step(e.data.dir);
    else if (e.data.type == "erga-find-close") {
      endHandoff();
      close();
    }
  });

  function search(nextQuery: string, nextIndex = 0) {
    if (!open) returnTo = rememberPlace(win);
    open = true;
    query = nextQuery;
    if (!query) {
      ranges = [];
      index = -1;
      stopWatching();
      paint();
      report();
      return;
    }
    ranges = findDocumentRanges(win, query);
    index = ranges.length ? Math.min(Math.max(0, nextIndex), ranges.length - 1) : -1;
    paint();
    reveal(ranges[index]);
    startWatching();
    report();
  }

  function step(dir: 1 | -1) {
    if (!open || !query) return;
    ranges = findDocumentRanges(win, query);
    if (!ranges.length) {
      index = -1;
      paint();
      report();
      return;
    }
    const base = index >= 0 && index < ranges.length ? index : 0;
    index = (base + dir + ranges.length) % ranges.length;
    paint();
    reveal(ranges[index]);
    report();
  }

  function close() {
    open = false;
    query = "";
    ranges = [];
    index = -1;
    stopWatching();
    paint();
    returnTo?.();
    returnTo = undefined;
  }

  return {
    isOpen: () => open,
    selected: () => frameSelection(win),
    search,
    step,
    close,
  };
}
