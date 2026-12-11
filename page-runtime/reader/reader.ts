// The script that goes first into a document's page, before the page's own (server/pages/reader.ts, readerPage). It
// tells the viewer by postMessage what it needs: where the page is scrolled to and where the pointer is (the fade), its
// background (the band and the canvas around the frame), and which of the document's pages it shows. It follows the
// viewer's asks (the editor), and sends links that leave the
// document to the viewer, which opens them. `C`: the viewer's origin, where the document's files are, and the editor's
// half for whoever may edit.
//
// Trap: an element's load event never comes to the window, though its error event does (the browser stops a load at the
// document). A listener for an image that loads is on the document.
//
// Trap: the page that loads again in this one's place (its address says erga-keep) is out of sight until it shows the
// view this one had (`place`), and the viewer shows it only when it says so (erga-placed). A new wait there needs its
// end, and its event for `soon`: `check` runs on no frame without one.
//
// Trap: the view is saved only while the page shows, never as it goes (pagehide). A browser with a process for each
// site (every person's; the document's files are on another site than the viewer) says that a frame that goes is
// scrolled to 0, and that view took the kept one's place: the next load opened at the page's top.
//
// Trap: `check` (the colour, the canvas, the scroll, the hash) runs only after an event that `soon` hears (a DOM change,
// a size, a load, a transition's start), never on each frame. A new thing the viewer must hear of needs its event
// there. A change made only through the CSSOM (`insertRule`) reaches the viewer at the next such event.

import { sourceDigest, type ReaderConfig } from "../../shared/page-html";
import type { ToolAsk } from "../../contracts/page/reader";
import { editClick, linkTarget, placeOf } from "../../shared/browser/link-target";
import { BOTTOM_ROOM, TOP_ROOM, topRoom, type Seat } from "../../shared/browser/top-room";
import { goToPartOnParse, initView, showView, viewOf, type View } from "./page-view";
import { followMod, isAppShortcut, isMac } from "../../shared/browser/app-keys";
import { FIND_HIGHLIGHT_CSS, mountPageFind } from "./page-find";
import { mountPageFiles } from "./page-files";
import { patchDocumentHtml } from "./viewer-patch";
import { catchZoomGestures, zoomKey, type ZoomAim, type Zoomed } from "../../shared/browser/zoom";
import { makeErgaLLM, type LlmAnswer, type LlmOp } from "../../contracts/page/llm";
import { makeErgaPage } from "../../contracts/page/address";
import { handPortToWorker, watchParentFetchPort } from "./parent-fetch";
import { watchPageEdges } from "./page-edges";
import { keepScrollBack } from "./scroll-back";
import { watchPageHead } from "./page-head";

/** The person's reading (a scroll, the wheel, a touch, a press) is told to the shell at most this often. */
const READ_MS = 5000;

/** The page's canvas, as it goes to the viewer (client/viewer/band.ts draws it). */
type Canvas = {
  color: string;
  image: string;
  files: Blob[];
  urls?: string[];
  size?: string;
  position?: string;
  repeat?: string;
  tile?: boolean;
  fixed?: boolean;
  x?: number;
  y?: number;
  w?: number;
  h?: number;
};
export default function reader(C: ReaderConfig): void {
  // Only as the viewer's document: not opened by itself, nor in a frame inside the page.
  if (parent == window || parent != top) return;
  const P = parent,
    root = document.documentElement;
  let page = location.pathname.indexOf(C.prefix) == 0 ? location.pathname.slice(C.prefix.length) : "";
  try {
    page = decodeURIComponent(page);
  } catch {}
  // Synchronous frozen page contract (contracts/page/address.ts): live getters follow live slug renames (erga-address).
  window.erga = makeErgaPage(
    () => C.address || "",
    () => page || "index.html"
  );
  function tell(m: unknown) {
    try {
      P.postMessage(m, C.shell);
    } catch {}
  }
  watchParentFetchPort(tell);
  mountPageFind(window, tell, C.shell);
  const editing = () => root.hasAttribute("data-erga-editing");
  // Document LLM API (client/common/page-llm.ts): proxied via viewer (client/viewer/viewer.ts).
  let llmId = 0;
  const llmWaits = new Map<number, (a: LlmAnswer) => void>();
  window.ergaLLM = makeErgaLLM(
    (o) =>
      new Promise((done) => {
        const id = ++llmId;
        llmWaits.set(id, done);
        let m: LlmOp;
        try {
          m = JSON.parse(JSON.stringify(o));
        } catch {
          llmWaits.delete(id);
          return done({ ok: false, error: "The ask isn't plain JSON.", code: "error" });
        }
        tell({ ...m, type: "erga-llm", id });
        setTimeout(
          () => {
            if (!llmWaits.delete(id)) return;
            done(
              o.op == "ask"
                ? { ok: false, error: "Erga didn't answer.", code: "error" }
                : { ok: true, result: { on: false, model: null, signedIn: false } }
            );
          },
          o.op == "ask" ? 120_000 : 10_000
        );
      })
  );
  // Viewer shortcuts pressed in the frame: print, edit toggle, zoom, quick search, and editor app shortcuts.
  addEventListener(
    "keydown",
    (e) => {
      if (e.isComposing) return;
      if ((isMac ? e.metaKey : e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() == "p") {
        e.preventDefault();
        print();
        return;
      }
      if ((isMac ? e.metaKey : e.ctrlKey) && e.shiftKey && !e.altKey && e.key.toLowerCase() == "e") {
        e.preventDefault();
        e.stopPropagation();
        tell({ type: "erga-edit-key" });
        return;
      }
      const zoomed = zoomKey(e, isMac);
      if (zoomed && !e.defaultPrevented && !zoomedSaid()?.off) {
        if (zoomed == "reset" && (zoomedSaid()?.zoom ?? 1) == 1 && !zoomsSaid) return;
        if (!(zoomed == "reset" && pinched())) e.preventDefault();
        tell({ type: "erga-zoom-key", dir: zoomed });
        return;
      }
      if (editing()) {
        const keys = { key: e.key, metaKey: e.metaKey, ctrlKey: e.ctrlKey, shiftKey: e.shiftKey, altKey: e.altKey };
        tell({ type: "erga-activity", kind: "key", ...(inField(e) ? {} : { keys }) });
        if (!isAppShortcut(e, isMac)) return;
        if (e.key != "Escape") e.preventDefault();
        tell({ type: "erga-key", keys });
        return;
      }
      if (!(isMac ? e.metaKey : e.ctrlKey) || e.shiftKey || e.altKey || e.key.toLowerCase() != "k") return;
      e.preventDefault();
      tell({ type: "erga-quick-search" });
    },
    true
  );
  const inField = (e: Event) => e.target instanceof Element && e.target.matches("input, textarea, select");
  addEventListener(
    "beforeinput",
    (e) => {
      if (editing() && e.inputType == "insertText" && e.data && !inField(e)) tell({ type: "erga-typed", text: e.data.slice(0, 200) });
    },
    true
  );
  addEventListener("focus", () => editing() && tell({ type: "erga-activity", kind: "focus" }), true);
  // The person reads: a scroll, the wheel, a touch, a press, told at most every READ_MS (a release waits while they read).
  let readAt = 0;
  const reads = () => {
    if (Date.now() - readAt < READ_MS) return;
    readAt = Date.now();
    tell({ type: "erga-activity", kind: "read" });
  };
  for (const type of ["scroll", "wheel", "touchmove", "pointerdown"]) addEventListener(type, reads, { capture: true, passive: true });
  const zoomedSaid = () => (window.__ergaReader?.zoomed ?? null) as Zoomed | null;
  const pinched = () => zoomedSaid()?.pinched === true;
  catchZoomGestures(
    window,
    (by, e) => tell({ type: "erga-zoom", zoom: by, x: e.clientX, y: e.clientY }),
    (by) => !zoomedSaid()?.off && !(pinched() && (!by || "by" in by))
  );
  // Zoom anchor (shared/browser/zoom.ts): keep the zoomed point fixed across layout resize.
  let aim: { el: Element; part: number; to: number; w: number } | null = null;
  const view = document.createElement("erga-view");
  view.style.cssText = "all: initial; position: fixed; inset: 0; visibility: hidden; pointer-events: none";
  function aimAt(m: ZoomAim) {
    if (m.top && scrollY <= 0) return void (aim = null);
    const el = document.elementFromPoint(Math.max(0, Math.min(m.x, innerWidth - 1)), Math.max(0, Math.min(m.y, innerHeight - 1))) ?? root,
      r = el.getBoundingClientRect();
    aim = { el, part: r.height ? (m.y - r.top) / r.height : 0, to: m.to, w: m.w };
  }
  function keepAim() {
    if (!aim || Math.abs(innerWidth - aim.w) > 1) return;
    const r = aim.el.getBoundingClientRect();
    scrollBy({ top: r.top + aim.part * r.height - aim.to, behavior: "instant" });
    aim = null;
  }
  new ResizeObserver(keepAim).observe(view);
  addEventListener("resize", keepAim);
  // Panning a zoomed page that keeps all or width of its layout; a column page's picture, too, past its end.
  addEventListener(
    "wheel",
    (e) => {
      const z = zoomedSaid();
      if (e.ctrlKey || e.defaultPrevented || !z || z.keep == "none" || z.zoom == 1) return;
      const k = e.deltaMode == 1 ? 16 : 1,
        dx = (e.deltaX || (e.shiftKey ? e.deltaY : 0)) * k,
        dy = e.shiftKey ? 0 : e.deltaY * k;
      if (z.keep == "column" && Math.abs(dy) > Math.abs(dx)) {
        // (Up and down, the page scrolls; at its top or its end, its picture moves.)
        if (dy > 0 ? scrollY + innerHeight < root.scrollHeight - 1 : scrollY > 0) return;
        e.preventDefault();
        return tell({ type: "erga-pan", dx: 0, dy: Math.max(-4999, Math.min(4999, dy)) });
      }
      if (z.zoom < 1) return;
      if ((z.keep == "width" || z.keep == "column") && (!dx || Math.abs(dy) > Math.abs(dx))) return;
      e.preventDefault();
      tell({ type: "erga-pan", dx, dy: z.keep == "all" ? dy : 0 });
    },
    { passive: false, capture: true }
  );
  // Touch pinch-to-zoom and single-finger pan when zoomed. Uses transform-invariant screenX/screenY so scaling or
  // translating #frame never feeds back into the finger span or pan delta, and yields whenever the browser itself is pinched.
  let span = 0,
    finger: { x: number; y: number } | null = null;
  const apart = (t: TouchList) => Math.hypot(t[0].screenX - t[1].screenX, t[0].screenY - t[1].screenY);
  const trackTouches = (t: TouchList) => {
    span = t.length == 2 ? apart(t) : 0;
    finger = t.length == 1 ? { x: t[0].screenX, y: t[0].screenY } : null;
  };
  addEventListener("touchstart", (e) => trackTouches(e.touches), { passive: true });
  addEventListener("touchend", (e) => trackTouches(e.touches), { passive: true });
  addEventListener(
    "touchcancel",
    () => {
      span = 0;
      finger = null;
    },
    { passive: true }
  );
  addEventListener(
    "touchmove",
    (e) => {
      const z = zoomedSaid();
      if (z?.off || zoomsSaid || e.defaultPrevented || pinched()) return;
      const t = e.touches;
      if (t.length == 2 && span) {
        e.preventDefault();
        const d = apart(t);
        if (d)
          tell({ type: "erga-zoom", zoom: { by: d / span }, x: (t[0].clientX + t[1].clientX) / 2, y: (t[0].clientY + t[1].clientY) / 2 });
        span = d;
      } else if (t.length == 1 && finger && z && z.keep != "none" && z.zoom > 1) {
        if (z.keep == "all") e.preventDefault();
        tell({ type: "erga-pan", dx: finger.x - t[0].screenX, dy: z.keep == "all" ? finger.y - t[0].screenY : 0 });
        finger = { x: t[0].screenX, y: t[0].screenY };
      }
    },
    { passive: false }
  );
  // The room for the bars at the page's top (below): the band's height on the screen, in this page's px at the level
  // it is laid out for.
  let bars = TOP_ROOM,
    lay = 1;
  function zoomRoom() {
    const px = Math.round((bars / lay) * 100) / 100,
      bottom = Math.round((BOTTOM_ROOM / lay) * 100) / 100;
    if (px == room.room && bottom == room.bottom) return;
    roomShift += px - room.room;
    room.room = px;
    room.bottom = bottom;
    dirty();
    keepRoom();
  }
  let zoomsSaid: boolean | null = null;
  const zooms = (again = false) => {
    const on = typeof (window as Window & { ergaZoom?: unknown }).ergaZoom == "function";
    if (on === zoomsSaid && !again) return;
    zoomsSaid = on;
    tell({ type: "erga-zooms", on });
  };
  addEventListener("load", () => zooms());
  // The page loaded again in the editor, with the focus in its text (the editor kept that with its state:
  // page-runtime/room/frame.ts, Carry.focus). The viewer gives this page the keys when this script says that it is up, and
  // the editor's script runs later: a key pressed between the two was lost. They are held here, for the editor.
  /** The viewer opened this page in the editor. */
  const EDITS = /[?&]erga-edit(=|&|$)/;
  const keys: { key: string; shift: boolean; alt: boolean; ctrl: boolean; meta: boolean }[] = [];
  const holdKey = (e: KeyboardEvent) => {
    if (e.isComposing || e.metaKey || e.ctrlKey || e.key == "Escape") return;
    e.preventDefault();
    keys.push({ key: e.key, shift: e.shiftKey, alt: e.altKey, ctrl: e.ctrlKey, meta: e.metaKey });
  };
  try {
    if (EDITS.test(location.search) && JSON.parse(sessionStorage.getItem("erga:carry:" + location.pathname) || "null")?.focus)
      addEventListener("keydown", holdKey, true);
  } catch {
    /* no storage */
  }
  window.__ergaReader = {
    config: C,
    keys: { held: keys, letGo: () => removeEventListener("keydown", holdKey, true) },
    applyFiles: (paths: string[], files?: string) => pageFiles.applyFiles(paths, files),
    patchPage,
    // (The editor puts the page back where it was: with its room for the bars.)
    placed: () => {
      keepRoom();
      placed();
    },
    tools: (answer) => {
      toolsAnswer = answer;
      for (const ask of asks.splice(0)) answer(ask);
    },
  };
  // Erga's page tools (the agent's view_page, eval_in_page and the live page's), loaded when the viewer first asks for
  // one (only for whoever may edit: the editor's config names them); the asks wait for them meanwhile.
  let toolsAnswer: ((ask: ToolAsk) => void) | null = null,
    toolsLoading = false;
  const asks: ToolAsk[] = [];
  function askTools(ask: ToolAsk) {
    if (toolsAnswer) return toolsAnswer(ask);
    asks.push(ask);
    const tools = C.editor && C.editor.tools;
    if (toolsLoading || !tools) return;
    toolsLoading = true;
    addScript(tools);
  }
  // Which of the document's pages this is ("" for its own page), told before erga-hello so the viewer and the editor
  // agree on the page that loaded before the editor sends erga-mode to it.
  if (!page || /\.html$/i.test(page)) tell({ type: "erga-nav", path: page || "" });
  // Up. `deep`: this frame has entries of its own in the tab's history (a link to another of the document's pages was
  // followed in it), which a new frame in its place would lose: the viewer loads the page again in this one then.
  let entries = history.length;
  try {
    entries = (window as Window & { navigation?: { entries(): unknown[] } }).navigation?.entries().length ?? entries;
  } catch {
    /* as many as the tab has */
  }
  tell({ type: "erga-hello", deep: entries > 1 });
  watchPageEdges(tell, root);
  keepScrollBack();
  // The page's head, for the viewer: its title, icon and name (page-head.ts).
  const pageHead = watchPageHead(tell);
  // The page stops dead at its top and bottom, and a pinch on it is the document's zoom, not the browser's (above).
  const still = document.createElement("style");
  still.setAttribute("data-erga", "");
  // (And the editor's own parts on the page never print.)
  still.textContent = `html { overscroll-behavior: none; touch-action: pan-x pan-y; -webkit-text-size-adjust: 100%; text-size-adjust: 100%; } html.erga-vv-pinched { touch-action: auto; } ${FIND_HIGHLIGHT_CSS} @media print { erga-controls, erga-comments, erga-caret, erga-peers, erga-note, erga-drop-caret, erga-drop-image { display: none !important; } }`;
  (document.head || root).append(still);
  // The room for the bars at the top of a scrolling page (shared/browser/top-room.ts), measured again when the page's
  // styles may have changed (its head, its root's attributes), as it loads, the window's size, or the room the viewer asks for (its
  // band's height at its zoom); and the page's seat, for the viewer, which places its frame by it: below the bars for a
  // page that fills the window, over the whole window for one that keeps clear of the bars itself (window.ergaInset,
  // which gets what they cover, and again as it changes).
  const room = topRoom(document);
  let roomDirty = true,
    roomShift = 0,
    seatSaid: Seat | null = null,
    insetGiven = "",
    // The page's scripts have run (a canvas's window.ergaInset is there), and the viewer has said what its bars cover.
    parsed = false,
    roomGiven = false;
  // A check of what the viewer hears of the page (`check`, below), on the next screen frame: one for all that changed.
  let due = false;
  function soon() {
    if (due) return;
    due = true;
    requestAnimationFrame(check);
  }
  const dirty = () => {
    roomDirty = true;
    soon();
  };
  const isErga = (n: Node) => n.nodeType == 1 && (n as Element).hasAttribute("data-erga");
  const styles = new MutationObserver((records) => {
    for (const r of records) {
      if (r.type == "childList") {
        if ([...r.addedNodes, ...r.removedNodes].some((n) => !isErga(n))) return dirty();
      } else {
        const el = r.target.nodeType == 1 ? (r.target as Element) : r.target.parentElement;
        if (!el?.hasAttribute("data-erga")) return dirty();
      }
    }
  });
  styles.observe(root, { attributes: true, attributeFilter: ["style", "class"] });
  let observedHead: Element | null = null,
    observedBody: Element | null = null;
  const watchTargets = () => {
    if (document.head && document.head !== observedHead) {
      observedHead = document.head;
      styles.observe(observedHead, { childList: true, subtree: true, characterData: true, attributes: true });
    }
    if (document.body && document.body !== observedBody) {
      observedBody = document.body;
      styles.observe(observedBody, { attributes: true, attributeFilter: ["style", "class"] });
    }
  };
  watchTargets();
  addEventListener("resize", dirty);
  addEventListener("load", dirty);
  // Entering or leaving the editor adds or removes the empty space reserved at the bottom of a scrolling page.
  addEventListener("erga-editing", () => {
    dirty();
    keepRoom();
  });
  // (The page's own scripts have run: window.ergaInset is there, if the page has one. The seat is said again: the one
  // said before them was `early`, a guess that the viewer takes only for a page it never saw.)
  document.addEventListener("DOMContentLoaded", () => {
    parsed = true;
    seatSaid = null;
    watchTargets();
    dirty();
  });
  // (At once as the page is parsed, before its deferred scripts and the editor run and measure it.)
  document.addEventListener("readystatechange", () => {
    watchTargets();
    dirty();
    keepRoom();
  });
  function keepRoom() {
    if (!roomDirty || !ready()) return;
    roomDirty = false;
    watchTargets();
    const inset = (window as Window & { ergaInset?: unknown }).ergaInset,
      seat = room.update(typeof inset == "function");
    // The room got another height (the zoom): a page scrolled down stays where it is on the screen (as the zoom lays the
    // page out again, its point does: keepAim). (The browser's own scroll anchoring leaves a change of the root's padding alone.)
    if (roomShift && seat == "under" && !aim && scrollY > 0) scrollBy({ top: roomShift, behavior: "instant" });
    roomShift = 0;
    if (seat !== seatSaid) {
      seatSaid = seat;
      tell({ type: "erga-seat", seat, early: !parsed });
    }
    // (Not before the viewer's word: a canvas told "nothing covered" first would move its camera at the true one.)
    const given = JSON.stringify(room.inset);
    if (seat != "whole" || typeof inset != "function" || !roomGiven || given == insetGiven) return;
    insetGiven = given;
    try {
      inset({ ...room.inset });
    } catch (err) {
      console.error("window.ergaInset threw:", err);
    }
  }
  // The page's view (page-runtime/reader/page-view.ts): where the window and each element are scrolled to, and its
  // history.state. Kept in this tab as it changes; the page that loads in this one's place (erga-keep in its address:
  // an edit that needs the load, a reload by the person) opens with it. That page is out of sight until its own
  // scripts have run (a canvas's camera is where its address says), the viewer has said what its bars cover, and the
  // view is there (its content may still be coming), or as far as it goes once it has loaded, or after a moment. Then
  // it tells the viewer (erga-placed), which shows it in place of the old page (client/common/frame-swap.ts).
  const VIEW = "erga:view:" + page,
    moved = new Set<Element>(),
    /** How long a page with no text or picture to paint waits before it says that it shows its view. */
    PAINT_MS = 1000;
  // (The load's key, which goes back to the viewer with erga-placed: it shows the page of its last load only.)
  const keep = (/[?&]erga-keep=([^&]*)/.exec(location.search) || [])[1];
  let keeping = keep !== undefined,
    want: View | null = initView(window, VIEW, keeping),
    placing: HTMLStyleElement | null = null;
  if (!keeping) goToPartOnParse(window);
  function placed() {
    if (!keeping) return;
    if (want) showView(window, want, moved);
    keeping = false;
    want = null;
    placing?.remove();
    // (For the editor, which may be up already: what is out of sight takes no focus. page-runtime/room/frame.ts.)
    dispatchEvent(new Event("ergaplaced"));
    painted(() => tell({ type: "erga-placed", keep }));
    soon();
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
    if (!keeping || !parsed || !roomGiven) return;
    if (!want || showView(window, want, moved) || document.readyState == "complete") placed();
  }
  if (keeping) {
    placing = document.createElement("style");
    placing.setAttribute("data-erga", "");
    placing.textContent = "html { visibility: hidden !important; }";
    (document.head || root).append(placing);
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
  // Non-HTML files of the document changed (page-runtime/reader/page-files.ts): skip unused and runtime-fetched data files
  // (emitting `erga-files-changed`), hot-swap used stylesheets, or ask to reload used static scripts/media.
  const pageFiles = mountPageFiles({ prefix: () => C.prefix, dirty });
  let patching: Promise<"patched" | "reload"> = Promise.resolve("patched");
  function patchPage(targetPage: string, files = location.origin + C.prefix): Promise<"patched" | "reload"> {
    patching = patching.then(() => applyPatch(targetPage, files));
    return patching;
  }
  async function applyPatch(targetPage: string, files: string): Promise<"patched" | "reload"> {
    if (editing()) return "reload";
    const encoded = targetPage.split("/").map(encodeURIComponent).join("/");
    const html = await fetch(files + encoded, { cache: "no-store" })
      .then((r) => (r.ok ? r.text() : null))
      .catch(() => null);
    if (html == null) return "reload";
    const sx = scrollX,
      sy = scrollY;
    if (!patchDocumentHtml(document, html, pageFiles.docPath)) return "reload";
    C.src = sourceDigest(html);
    page = targetPage;
    try {
      const nextUrl = new URL(files + encoded);
      if (nextUrl.origin == location.origin) {
        const nextPrefix = new URL(files).pathname;
        if (nextPrefix != C.prefix) C.prefix = nextPrefix;
        if (nextUrl.pathname != location.pathname)
          History.prototype.replaceState.call(history, history.state, "", nextUrl.pathname + location.search + location.hash);
      }
    } catch {}
    if (scrollX != sx || scrollY != sy) scrollTo({ left: sx, top: sy, behavior: "instant" });
    pageHead.say();
    dirty();
    return "patched";
  }
  // Room sync, into this page: at once when the viewer opened the page in the editor (?erga-edit), else when it asks.
  // (Its chunks' integrity is the import map's, before this script: readerPage puts it there.) It imports the text
  // editor itself, where the page takes typing (page-runtime/room/frame.ts): the text editor's chunks are fetched beside it
  // here, so that they are there by then. A page with an editor of its own takes none, and says so as its script runs
  // (ergaEditor.register: page-editing-api.ts): once the page is parsed, its scripts have run.
  let loading = false;
  const takesText = () => (window as Window & { __ergaText?: () => boolean }).__ergaText?.() !== false;
  function load() {
    const editor = C.editor;
    if (loading || !editor) return;
    loading = true;
    addScript(editor);
    const text = () => takesText() && preload(editor.text);
    // (`parsed`: above, at DOMContentLoaded.)
    if (parsed) text();
    else document.addEventListener("DOMContentLoaded", text, { once: true });
  }
  /** Erga's chunks, fetched ahead of the script that imports them (their integrity is the import map's, before this script). */
  function preload(hrefs: string[]) {
    const head = document.head || root,
      map = C.editor ? C.editor.map : {};
    hrefs.forEach((href) => {
      const l = document.createElement("link");
      l.rel = "modulepreload";
      l.href = href;
      l.crossOrigin = "anonymous";
      l.setAttribute("data-erga", "");
      if (map[href]) l.integrity = map[href];
      head.append(l);
    });
  }
  /** One of Erga's scripts into this page, with its chunks. */
  function addScript(script: { src: string; integrity: string; preload: string[] }) {
    const head = document.head || root;
    preload(script.preload);
    const s = document.createElement("script");
    s.type = "module";
    s.crossOrigin = "anonymous";
    s.src = script.src;
    s.setAttribute("data-erga", "");
    if (script.integrity) s.integrity = script.integrity;
    head.append(s);
  }
  if (EDITS.test(location.search)) load();
  // The fade: where the page is scrolled to, and the pointer over it, at most once a frame.
  let scrolled: string | null = null,
    pointer: { x: number; y: number } | null = null;
  function report() {
    // (Out of sight, on its way to its view: the viewer hears where it is once it is there.)
    if (keeping) return;
    // (A page's camera moves as a scroll does: whether it zooms itself may have changed with it.)
    zooms();
    const at = scrollX + "," + scrollY;
    if (at !== scrolled) {
      scrolled = at;
      tell({ type: "erga-scroll", y: Math.max(0, Math.round(scrollY)), sx: scrollX, sy: scrollY });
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
          tell({ type: "erga-pointer", x: pointer!.x, y: pointer!.y });
          pointer = null;
        });
      pointer = { x: e.clientX, y: e.clientY };
    },
    { capture: true, passive: true }
  );
  // (On the window, first: the text guard, after this script, keeps a press on the text from the page's handlers.)
  addEventListener(
    "pointerdown",
    (e) => {
      if (e.pointerType != "mouse") tell({ type: "erga-pointer", x: e.clientX, y: e.clientY, tap: true });
      // Editing, a press on the page is one anywhere in the viewer: what it has open closes.
      if (editing()) tell({ type: "erga-press" });
    },
    { capture: true, passive: true }
  );
  // Links, read as Erga addresses (shared/browser/link-target.ts). To another of the document's pages: in this frame,
  // even when the link names it by its Erga address or says "_top". Out of the document: a new tab, unless the link
  // names its own target; "_self" takes the whole tab for an address of this Erga (another site: a new tab, always). A ⌘-, Ctrl- or Shift-click, or the middle button: a new tab, at
  // a page's public address (never the token's). The viewer opens new tabs and the whole tab, on the reader's click.
  // Editing, a link in the text being edited isn't followed, nor a place in the page (#id), but with ⌘ (Ctrl): in this
  // tab then, as a click in the viewer (with Shift too: a new tab). Another of the document's pages opens in the
  // editor, as the viewer goes there (erga-open).
  function follow(e: MouseEvent) {
    if (e.defaultPrevented || e.altKey || e.button != (e.type == "auxclick" ? 1 : 0)) return;
    const target = e.target as Element | null;
    const a = target && target.closest ? target.closest<HTMLAnchorElement>("a[href]") : null;
    const p = placeOf(window, C);
    if (!a || !p || a.hasAttribute("download")) return;
    let url: URL;
    try {
      url = new URL(a.href);
    } catch {
      return;
    }
    const to = linkTarget(url, p);
    const mod = followMod(e);
    const t = (a.getAttribute("target") || "").toLowerCase(),
      here = !t || t == "_self" || t == "_top" || t == "_parent";
    const mode = window.__ergaReader?.mode as { mode?: string; comment?: boolean } | undefined;
    // Editing: shared/browser/link-target.ts (editClick) says what each click does. Also while the editor is still
    // starting on this page (erga-mode arrived, before data-erga-editing attaches): route through erga-open so the
    // switch happens in place instead of creating a native frame navigation.
    if (editing() || (mode?.mode == "edit" && !mode.comment)) {
      const does = editClick(to, {
        mod,
        shift: e.shiftKey,
        aux: e.type == "auxclick",
        text: a.isContentEditable,
        target: t,
        own: a.getAttribute("href")!.charAt(0) == "#",
        mailto: /^mailto:/i.test(url.protocol),
      });
      if (!does) return;
      e.preventDefault();
      const out = to.kind == "page" ? to.public : to.kind == "erga" || to.kind == "out" ? to.url : null;
      if (does == "file") window.open(url.href, "_blank", "noopener,noreferrer");
      else if (does == "page" && to.kind == "page") {
        // A place in this page: the frame goes there itself (the viewer's swap is for another page).
        if (mod && url.hash && new URL(to.frame).pathname == location.pathname) {
          if (location.hash == url.hash) document.getElementById(decodeURIComponent(url.hash.slice(1)))?.scrollIntoView();
          else location.hash = url.hash;
        } else tell({ type: "erga-open", path: to.path || "index.html" });
      } else if (does != "stay" && out) tell({ type: "erga-go", url: out, tab: does == "tab" ? "new" : undefined });
      return;
    }
    if (to.kind == "none" || to.kind == "file") return;
    const tab = e.type == "auxclick" || e.metaKey || e.ctrlKey || e.shiftKey || t == "_blank";
    if (to.kind == "page" && !tab) {
      if (!here || (url.href == to.frame && t != "_top" && t != "_parent")) return;
      e.preventDefault();
      location.assign(to.frame);
      return;
    }
    const go = to.kind == "page" ? to.public : to.url;
    if (!go || (!tab && !here && t)) return;
    e.preventDefault();
    tell({ type: "erga-go", url: go, tab: tab || !t ? "new" : undefined });
  }
  document.addEventListener("click", follow);
  document.addEventListener("auxclick", follow);
  // The band above the page takes its background (its own colour; else a gradient's colour at the top), and the canvas
  // around the frame its background's layers: what the browser gives the canvas (the root's, or the body's when the
  // root has none), placed against the root's box. An image goes as its file, fetched here; one that can't be is left out.
  function clear(c: string) {
    return /^(transparent|rgba\([^)]*,\s*0\))$/.test(c);
  }
  function solid(cs: CSSStyleDeclaration) {
    const c = cs.backgroundColor;
    if (!clear(c)) return c;
    const img = cs.backgroundImage,
      stops = img && img != "none" && /gradient/.test(img) ? img.match(/rgba?\([^)]*\)/g) : null;
    if (stops) return /^linear-gradient\((to top|0deg|360deg)[,)]/.test(img) ? stops[stops.length - 1] : stops[0];
    return "";
  }
  function ready() {
    return !!document.body || document.readyState != "loading";
  }
  function colour() {
    if (!ready()) return null;
    let c = solid(getComputedStyle(root));
    if (!c && document.body) c = solid(getComputedStyle(document.body));
    return c;
  }
  function layers(v: string) {
    const out: string[] = [];
    let depth = 0,
      quote = "",
      from = 0;
    for (let i = 0; i < v.length; i++) {
      const ch = v[i];
      if (quote) {
        if (ch == "\\") i++;
        else if (ch == quote) quote = "";
      } else if (ch == '"' || ch == "'") quote = ch;
      else if (ch == "(") depth++;
      else if (ch == ")") depth--;
      else if (ch == "," && !depth) {
        out.push(v.slice(from, i).trim());
        from = i + 1;
      }
    }
    out.push(v.slice(from).trim());
    return out;
  }
  const pictures: Record<string, Blob | null | undefined> = {};
  function picture(u: string) {
    if (u in pictures) return pictures[u];
    pictures[u] = undefined;
    fetch(u)
      .then((r) => (r.ok ? r.blob() : null))
      .then(
        (b) => {
          pictures[u] = b && /^image\//.test(b.type) && b.size < 4e6 ? b : null;
        },
        () => {
          pictures[u] = null;
        }
      )
      .then(soon);
    return undefined;
  }
  function canvas(): Canvas | null {
    if (!ready()) return null;
    let cs = getComputedStyle(root);
    if (cs.backgroundImage == "none" && clear(cs.backgroundColor) && document.body) cs = getComputedStyle(document.body);
    const c: Canvas = { color: clear(cs.backgroundColor) ? "" : cs.backgroundColor, image: "", files: [], urls: [] };
    if (cs.backgroundImage == "none") return c;
    const images = layers(cs.backgroundImage),
      sizes = layers(cs.backgroundSize),
      repeats = layers(cs.backgroundRepeat);
    let tile = false;
    for (let i = 0; i < images.length; i++) {
      const m = /^url\("((?:[^"\\]|\\.)*)"\)$/.exec(images[i]);
      if (m) {
        const file = picture(m[1]);
        if (file === undefined) return null;
        if (!file) {
          images[i] = "none";
          continue;
        }
        images[i] = 'url("erga-file:' + c.files.length + '")';
        c.files.push(file);
        c.urls!.push(m[1]);
      } else if (!/^(repeating-)?(linear|radial|conic)-gradient\(/.test(images[i])) {
        images[i] = "none";
        continue;
      }
      const size = sizes[i % sizes.length],
        whole = /^(cover|contain|100%( 100%| auto)?|auto( 100%| auto)?)$/.test(size) && !(m && /^auto( auto)?$/.test(size));
      if ((!whole || /^repeating-/.test(images[i])) && repeats[i % repeats.length] != "no-repeat") tile = true;
    }
    if (images.every((v) => v == "none")) return c;
    const r = root.getBoundingClientRect(),
      fixed = /fixed/.test(cs.backgroundAttachment);
    c.image = images.join(", ");
    c.size = cs.backgroundSize;
    c.position = cs.backgroundPosition;
    c.repeat = cs.backgroundRepeat;
    c.tile = tile;
    c.fixed = fixed;
    c.x = fixed ? 0 : r.left + scrollX;
    c.y = fixed ? 0 : r.top + scrollY;
    c.w = fixed ? innerWidth : r.width;
    c.h = fixed ? innerHeight : r.height;
    return c;
  }
  let band: string | null = null,
    canvasSaid = "",
    hash: string | null = null,
    push = false;
  // The page's place (its #hash) behaves as at the top of the tab: a new place (location.hash =, a link to "#x",
  // pushState of a hash) is a new entry in the tab's history (client/viewer/nav.ts), and never one in the frame's, so Back
  // goes through the page's places. replaceState stays a replace.
  const doc = (u: string | URL) => new URL(String(u), location.href).href.split("#")[0];
  history.pushState = function (state: unknown, title: string, url?: string | URL | null) {
    soon();
    saveSoon();
    if (url == null || doc(url) != doc(location.href)) return History.prototype.pushState.call(this, state, title, url);
    History.prototype.replaceState.call(this, state, title, url);
    push = true;
  };
  history.replaceState = function (state: unknown, title: string, url?: string | URL | null) {
    History.prototype.replaceState.call(this, state, title, url);
    soon();
    saveSoon();
  };
  type Navigate = Event & { navigationType: string; hashChange: boolean; destination: { url: string } };
  (window as Window & { navigation?: EventTarget }).navigation?.addEventListener("navigate", (ev) => {
    const e = ev as Navigate;
    if (e.navigationType != "push" || !e.hashChange || !e.cancelable) return;
    e.preventDefault();
    push = true;
    location.replace(e.destination.url);
  });
  // What the viewer hears of the page: its room, its colour and canvas, where it is scrolled to and its hash. Checked
  // when something can have changed (the events below), at most once a screen frame; a page at rest checks nothing.
  function check() {
    due = false;
    try {
      keepRoom();
      place();
      const c = colour(),
        cv = c != null ? canvas() : null;
      if (cv) {
        const key = JSON.stringify(cv);
        delete cv.urls;
        if (key != canvasSaid) {
          canvasSaid = key;
          tell({ type: "erga-canvas", canvas: cv });
        }
      }
      if (c != null && c !== band) {
        band = c;
        tell({ type: "erga-band", color: c });
      }
      if (c != null) report();
      // The page's place in its own address (#3: agents/document/PROMPT.md, rule 11), for the tab's address.
      if (location.hash != hash) {
        hash = location.hash;
        tell({ type: "erga-hash", hash, push });
      }
      push = false;
      // On the way to where it was scrolled, or its background changing over time: again on the next frame.
      const moving = (el: Element | null) => !!el && el.getAnimations().some((a) => a.playState == "running");
      if (keeping || moving(root) || moving(document.body)) soon();
    } catch {}
  }
  // Only what can change the background, canvas or top room: style/link elements added or changed anywhere in the
  // document, or root/body/head changes (watched by `styles` above) — never characterData or unrelated body edits.
  const hasStyle = (nodes: NodeList) => {
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i];
      if (n.nodeType != 1 || isErga(n)) continue;
      const el = n as Element;
      if (el.localName == "style" || el.localName == "link" || (el.childElementCount > 0 && el.querySelector("style, link"))) return true;
    }
    return false;
  };
  new MutationObserver((records) => {
    const hadBody = !!observedBody;
    watchTargets();
    if (!hadBody && observedBody) return dirty();
    for (const r of records) {
      if ((r.target.nodeName == "STYLE" && !isErga(r.target)) || hasStyle(r.addedNodes) || hasStyle(r.removedNodes)) return dirty();
    }
  }).observe(root, { childList: true, subtree: true });
  new ResizeObserver(soon).observe(root);
  document.addEventListener("readystatechange", soon);
  document.addEventListener("load", soon, true);
  document.addEventListener("transitionrun", soon);
  document.addEventListener("animationstart", soon);
  ["load", "pageshow", "resize", "hashchange", "popstate"].forEach((type) => addEventListener(type, soon));
  matchMedia("(prefers-color-scheme: dark)").addEventListener("change", soon);
  soon();
  // A file dragged from the computer onto the page never opens in its place (the editor puts it in: its drop). A
  // page that takes the drop itself has already stopped the browser's own.
  function stopFileDrop(e: DragEvent) {
    if (!e.defaultPrevented && e.dataTransfer && e.dataTransfer.types.indexOf("Files") >= 0) {
      e.preventDefault();
      e.dataTransfer.dropEffect = "none";
    }
  }
  addEventListener("dragover", stopFileDrop);
  addEventListener("drop", stopFileDrop);
  // An image that fails to load, with a size in its element: its file may be on its way (an upload's element comes
  // before its bytes: page-runtime/room/pending.ts draws it for an editor). It keeps its place meanwhile: an empty picture
  // of that size, by a style of the page's own (never a change of its elements), until it loads after all.
  const boxes = new Map<string, string>();
  let boxSheet: CSSStyleSheet | null = null;
  const sized = (e: Event) => {
    const i = e.target as Element | null;
    if (i?.localName != "img") return;
    const src = i.getAttribute("src"),
      w = Number(i.getAttribute("width")),
      h = Number(i.getAttribute("height"));
    if (!src || /["\\\n]/.test(src)) return;
    if (e.type == "load" ? !boxes.delete(src) : !(w > 0 && h > 0)) return;
    if (e.type == "error")
      boxes.set(
        src,
        `img[src="${src}"] { content: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='${w}' height='${h}'/%3E"); background: rgba(128, 128, 128, 0.12); border-radius: 4px; }`
      );
    if (!boxSheet) document.adoptedStyleSheets = [...document.adoptedStyleSheets, (boxSheet = new CSSStyleSheet())];
    boxSheet.replaceSync([...boxes.values()].join("\n"));
  };
  // (On the document: an image's load never comes to the window, though its error does.)
  document.addEventListener("error", sized, true);
  document.addEventListener("load", sized, true);
  addEventListener("message", (e) => {
    if (e.source != P || e.origin != C.shell || !e.data) return;
    const type = e.data.type;
    const editor = C.editor;
    if (type == "erga-llm-answer" && llmWaits.has(e.data.id)) {
      const done = llmWaits.get(e.data.id)!;
      llmWaits.delete(e.data.id);
      done(e.data.answer);
    } else if (type == "erga-pf-port" && e.ports?.[0]) handPortToWorker(e.ports[0]);
    // The viewer's word on editing (contracts/page/mode.ts, EditMode): kept for the editor, which loads on the first edit
    // or standby.
    else if (type == "erga-mode") {
      window.__ergaReader!.mode = e.data;
      if (e.ports?.[0]) window.__ergaReader!.roomPort = e.ports[0];
      if (e.data.mode != "view") load();
      if (e.data.mode == "edit") zooms(true);
    }
    // The viewer's word on the zoom (client/viewer/zoom.ts): kept for the editor, which hears it after too.
    else if (type == "erga-zoomed") {
      window.__ergaReader!.zoomed = e.data;
      root.classList.toggle("erga-vv-pinched", e.data.pinched === true);
      if (!view.isConnected) root.append(view);
      // (A column page keeps its room at every level: nothing in it moves.)
      const h = e.data.keep == "column" ? 1 : e.data.lay?.h;
      if (typeof h == "number" && h != lay) {
        lay = h;
        zoomRoom();
      }
    } else if (type == "erga-zoom-aim" && [e.data.x, e.data.y, e.data.to, e.data.w].every(Number.isFinite)) {
      if (!view.isConnected) root.append(view);
      aimAt(e.data as ZoomAim);
    }
    // The viewer's word on comments (page-runtime/room/frame.ts hears it too, once it's loaded): kept for the editor.
    else if (type == "erga-comments") window.__ergaReader!.comments = e.data;
    // The viewer's zoom, for a page that zooms itself (window.ergaZoom): `by` times closer, or 0 for its own first view.
    else if (type == "erga-page-zoom" && typeof e.data.by == "number" && Number.isFinite(e.data.by)) {
      const z = (window as Window & { ergaZoom?: unknown }).ergaZoom;
      if (typeof z == "function")
        try {
          z(e.data.by);
        } catch (err) {
          console.error("window.ergaZoom threw:", err);
        }
    }
    // ⌘P in the viewer: this page prints itself.
    else if (type == "erga-print") print();
    // The viewer's frame has the focus: this page takes it (client/inline/viewer-frames.ts).
    else if (type == "erga-focus") focus();
    // The viewer says that non-HTML files changed (client/viewer/live.ts): skip if unused, hot-swap CSS, or ask to reload.
    else if (type == "erga-files" && Array.isArray(e.data.paths) && typeof e.data.files == "string") {
      const ok = e.data.files.indexOf(location.origin + "/") == 0 && e.data.paths.every((p: unknown) => typeof p == "string");
      void (ok ? pageFiles.applyFiles(e.data.paths, e.data.files) : Promise.resolve("reload" as const)).then((result) =>
        tell({ type: "erga-files-done", id: e.data.id, result })
      );
    }
    // The viewer says the active HTML page changed (client/viewer/live.ts): patch DOM/head in place, or ask to reload.
    else if (type == "erga-patch" && typeof e.data.page == "string" && typeof e.data.files == "string") {
      const ok = e.data.files.indexOf(location.origin + "/") == 0;
      void (ok ? patchPage(e.data.page, e.data.files) : Promise.resolve("reload" as const)).then((result) =>
        tell({ type: "erga-patch-done", id: e.data.id, result })
      );
    } else if (type == "erga-live") {
      if (typeof e.data.id == "number") askTools(e.data as ToolAsk);
    } else if (type == "erga-room" && typeof e.data.px == "number" && e.data.px >= 0 && e.data.px <= 400) {
      const side = (n: unknown) => (typeof n == "number" && n >= 0 && n <= 4000 ? n : 0),
        i = e.data.inset || {};
      if (bars != e.data.px) {
        bars = e.data.px;
        zoomRoom();
      }
      const next = { top: side(i.top), right: side(i.right), bottom: side(i.bottom), left: side(i.left) };
      const changed = !roomGiven || (["top", "right", "bottom", "left"] as const).some((k) => next[k] != room.inset[k]);
      room.inset = next;
      roomGiven = true;
      if (changed) dirty();
    }
    // Viewer module booted after this page started: resend visual, hash, nav and head state.
    else if (type == "erga-sync") {
      band = seatSaid = zoomsSaid = scrolled = hash = null;
      // (The seat is said with the room, which is measured only when it may have changed: so it is measured again. Was
      // a bug: a page that fills its window, up before the viewer, was asked and did not say its seat. Its frame stayed
      // under the bars, and they covered its first line.)
      roomDirty = true;
      canvasSaid = "";
      zooms(true);
      if (document.readyState != "loading") {
        pageHead.again();
        check();
      } else dirty();
    }
    // The tab's address got another hash (typed, Back, a link): the page's place follows, and the page gets its
    // hashchange. location.replace adds no entry to the frame's history, and `hash` keeps the frame from saying it back.
    else if (type == "erga-hash" && typeof e.data.hash == "string" && /^(#.{0,999})?$/s.test(e.data.hash)) {
      if (location.hash != e.data.hash) {
        hash = e.data.hash;
        location.replace(e.data.hash || "#");
      }
    }
    // The document's public address, for the links in a copy: on the viewer's origin, as the token names it.
    else if (type == "erga-address" && typeof e.data.address == "string" && e.data.address.indexOf(C.shell + "/") == 0)
      C.address = e.data.address;
    // The viewer starts its editor (the pointer came to the pencil, or a press): the editor's half loads now, beside it.
    else if (type == "erga-warm") load();
    else if (type == "erga-prefetch" && editor && !loading) {
      [editor.src].concat(editor.preload, takesText() ? editor.text : []).forEach((href) => {
        const l = document.createElement("link");
        l.rel = "prefetch";
        l.href = href;
        l.crossOrigin = "anonymous";
        l.setAttribute("data-erga", "");
        (document.head || root).append(l);
      });
    }
  });
}
