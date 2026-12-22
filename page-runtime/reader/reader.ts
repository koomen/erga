// Runs before the document’s own scripts (server/pages/reader.ts). Tells the viewer about scroll, pointer,
// background, steps and page changes. Handles the viewer’s requests and routes external links through it.
// C holds the viewer origin, file addresses and, for editors, the editor scripts. What needs little of the rest is in the
// files beside this one; here is what the viewer hears and asks, the page's keys, and the room for the bars at its top.

// Trap: `check` (the colour, the canvas, the scroll, the hash) runs only after an event that `soon` hears (a DOM change,
// a size, a load, a transition's start), never on each frame. A new thing the viewer must hear of needs its event
// there. A change made only through the CSSOM (`insertRule`) reaches the viewer at the next such event.

import { sourceDigest, type ReaderConfig } from "../../shared/page-html";
import type { ToolAsk } from "../../contracts/page/reader";
import { BOTTOM_ROOM, TOP_ROOM, topRoom, type Seat } from "../../shared/browser/top-room";
import { isAppShortcut, isMac, listKey } from "../../shared/browser/app-keys";
import { holdKeys, opensInEditor } from "./held-keys";
import { keepImageBoxes } from "./image-boxes";
import { pageBackground, ready } from "./page-background";
import { FIND_HIGHLIGHT_CSS, mountPageFind } from "./page-find";
import { PAGE_PRINT_CSS, pdfMessage, printDocumentPage } from "./page-pdf";
import { watchHeader } from "./page-header";
import { mountPageFiles } from "./page-files";
import { followLinks } from "./page-links";
import { offerLlm } from "./page-llm";
import { pagePlaces } from "./page-places";
import { pageScripts } from "./page-scripts";
import { pageZoom } from "./page-zoom";
import { keepView } from "./view-keep";
import { patchDocumentHtml } from "./viewer-patch";
import { zoomKey, type ZoomAim } from "../../shared/browser/zoom";
import { makeErgaPage, prefixAt } from "../../contracts/page/address";
import { handPortToWorker, watchParentFetchPort } from "./parent-fetch";
import { watchPageEdges } from "./page-edges";
import { keepScrollBack } from "./scroll-back";
import { watchPageHead } from "./page-head";
import { tellEditing, tellReading } from "./reading";

export default function reader(C: ReaderConfig): void {
  // Only as the viewer's document: not opened by itself, nor in a frame inside the page.
  if (parent == window || parent != top) return;
  const P = parent,
    root = document.documentElement;
  // (Its own, after a rename too.)
  C.prefix = prefixAt(location.pathname, C.prefix);
  let page = location.pathname.slice(C.prefix.length);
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
  /** The viewer said edit: the editor is starting here (before data-erga-editing). */
  const editsSoon = () => {
    const mode = window.__ergaReader?.mode as { mode?: string; comment?: boolean } | undefined;
    return mode?.mode == "edit" && !mode.comment;
  };
  const llmAnswered = offerLlm(tell);
  // Viewer shortcuts pressed in the frame: print, edit toggle, zoom, quick search, and editor app shortcuts.
  addEventListener(
    "keydown",
    (e) => {
      if (e.isComposing) return;
      // Shift+8 can print "+". Leave list keys to the editor, even while its script is loading.
      const list = listKey(e) && (editing() || editsSoon());
      if ((isMac ? e.metaKey : e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() == "p") {
        e.preventDefault();
        printDocumentPage();
        return;
      }
      if ((isMac ? e.metaKey : e.ctrlKey) && e.shiftKey && !e.altKey && !list && e.key.toLowerCase() == "e") {
        e.preventDefault();
        e.stopPropagation();
        tell({ type: "erga-edit-key" });
        return;
      }
      const zoomed = !list && zoomKey(e, isMac);
      if (zoomed && !e.defaultPrevented && !zoom.said()?.off) {
        if (zoomed == "reset" && (zoom.said()?.zoom ?? 1) == 1 && !zoom.itself()) return;
        if (!(zoomed == "reset" && zoom.pinched())) e.preventDefault();
        tell({ type: "erga-zoom-key", dir: zoomed });
        return;
      }
      if (editing()) {
        const keys = { key: e.key, metaKey: e.metaKey, ctrlKey: e.ctrlKey, shiftKey: e.shiftKey, altKey: e.altKey };
        tell({ type: "erga-activity", kind: "key", ...(inField(e) ? {} : { keys }) });
        if (list || !isAppShortcut(e, isMac)) return;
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
  tellEditing(window, editing, (kind) => tell({ type: "erga-activity", kind }));
  tellReading(window, () => tell({ type: "erga-activity", kind: "read" }));
  const zoom = pageZoom(tell);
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
  window.__ergaReader = {
    config: C,
    follow: (e) => follow(e),
    keys: holdKeys(),
    applyFiles: (...a) => pageFiles.applyFiles(...a),
    took: (path) => pageFiles.took(path),
    patchPage,
    // (The editor puts the page back where it was: with its room for the bars.)
    placed: () => {
      keepRoom();
      view.placed();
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
    scripts.add(tools);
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
  // The page stops dead at its top and bottom, and a pinch on it is the document's zoom, not the browser's (page-zoom.ts).
  const still = document.createElement("style");
  still.setAttribute("data-erga", "");
  // (And the editor's own parts on the page never print.)
  still.textContent = `html { overscroll-behavior: none; touch-action: pan-x pan-y; -webkit-text-size-adjust: 100%; text-size-adjust: 100%; } html.erga-vv-pinched { touch-action: auto; } ${FIND_HIGHLIGHT_CSS} ${PAGE_PRINT_CSS}`;
  (document.head || root).append(still);
  // The room for the bars at the top of a scrolling page (shared/browser/top-room.ts), measured again when the page's
  // styles may have changed (its head, its root's attributes), as it loads, the window's size, or the room the viewer asks for (its
  // band's height at its zoom); and the page's seat, for the viewer, which places its frame by it: below the bars for a
  // fixed page, over the whole window for one that keeps clear of the bars itself (window.ergaInset,
  // which gets what they cover, and again as it changes).
  // (The load's key, which goes back to the viewer with erga-placed: it shows the page of its last load only.)
  const keep = (/[?&]erga-keep=([^&]*)/.exec(location.search) || [])[1];
  // A page loading again in the editor has its bottom room at once: a view kept down in it shows before the editor.
  const room = topRoom(document, () => editing() || (keep !== undefined && editsSoon()));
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
  styles.observe(root, { attributes: true, attributeFilter: ["style", "class", "data-theme"] });
  let observedHead: Element | null = null,
    observedBody: Element | null = null;
  const watchTargets = () => {
    if (document.head && document.head !== observedHead) {
      observedHead = document.head;
      styles.observe(observedHead, { childList: true, subtree: true, characterData: true, attributes: true });
    }
    if (document.body && document.body !== observedBody) {
      observedBody = document.body;
      styles.observe(observedBody, { attributes: true, attributeFilter: ["style", "class", "data-theme"] });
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
    const y = scrollY,
      inset = (window as Window & { ergaInset?: unknown }).ergaInset,
      seat = room.update(typeof inset == "function");
    // Hold the line still through a fold or zoom. Use the position before layout: at the bottom
    // the browser already clamps scrollY to the shorter page. A zoom with an aim keeps its own point.
    if (!view.back.again(!roomShift) && roomShift && seat == "under" && !zoom.aimed() && y > 0)
      scrollTo({ top: y + roomShift, behavior: "instant" });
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
  const view = keepView(page, keep, { tell, soon, ready: () => parsed && roomGiven });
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
  const scripts = pageScripts(C, () => parsed);
  if (opensInEditor()) scripts.loadEditor();
  const header = watchHeader(tell, editing, view.keeping, zoom.tellItself);
  const follow = followLinks(C, tell, () => editing() || editsSoon());
  document.addEventListener("click", follow);
  document.addEventListener("auxclick", follow);
  const background = pageBackground(soon);
  let band: string | null = null,
    canvasSaid = "",
    hash: string | null = null;
  const places = pagePlaces(() => {
    soon();
    view.saveSoon();
  });
  // What the viewer hears of the page: its room, its colour and canvas, where it is scrolled to and its hash. Checked
  // when something can have changed (the events below), at most once a screen frame; a page at rest checks nothing.
  function check() {
    due = false;
    try {
      keepRoom();
      view.place();
      const c = background.colour(),
        cv = c != null ? background.canvas() : null;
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
      if (c != null) header.report();
      // The page's place in its own address (#3: templates/AGENTS.md), for the tab's address.
      const push = places.pushed();
      if (location.hash != hash) {
        hash = location.hash;
        tell({ type: "erga-hash", hash, push });
      }
      // On the way to where it was scrolled, or its background changing over time: again on the next frame.
      const moving = (el: Element | null) => !!el && el.getAnimations().some((a) => a.playState == "running");
      if (view.keeping() || moving(root) || moving(document.body)) soon();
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
  keepImageBoxes();
  addEventListener("message", (e) => {
    if (e.source != P || e.origin != C.shell || !e.data) return;
    const type = e.data.type;
    if (type == "erga-llm-answer") llmAnswered(e.data.id, e.data.answer);
    else if (type == "erga-pf-port" && e.ports?.[0]) handPortToWorker(e.ports[0]);
    // The viewer's word on editing (contracts/page/mode.ts, EditMode): kept for the editor, which loads on the first edit
    // or standby.
    else if (type == "erga-mode") {
      window.__ergaReader!.mode = e.data;
      if (e.ports?.[0]) window.__ergaReader!.roomPort = e.ports[0];
      if (e.data.mode != "view") scripts.loadEditor();
      if (e.data.mode == "edit") zoom.tellItself(true);
      dirty();
    }
    // The viewer's word on the zoom (client/viewer/zoom.ts): kept for the editor, which hears it after too.
    else if (type == "erga-zoomed") {
      window.__ergaReader!.zoomed = e.data;
      root.classList.toggle("erga-vv-pinched", e.data.pinched === true);
      zoom.watchWidth();
      // (A column page keeps its room at every level: nothing in it moves.)
      const h = e.data.keep == "column" ? 1 : e.data.lay?.h;
      view.back.zoomed();
      if (typeof h == "number" && h != lay) {
        lay = h;
        zoomRoom();
      }
      dirty();
    } else if (type == "erga-zoom-aim" && [e.data.x, e.data.y, e.data.to, e.data.w].every(Number.isFinite)) {
      view.back.moved();
      zoom.watchWidth();
      zoom.aimAt(e.data as ZoomAim);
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
    } else if (type == "erga-print" || type == "erga-pdf-ask") pdfMessage(type, tell);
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
      band = seatSaid = hash = null;
      header.again();
      // (The seat is said with the room, which is measured only when it may have changed: so it is measured again. Was
      // a bug: a fixed page, up before the viewer, was asked and did not say its seat. Its frame stayed
      // under the bars, and they covered its first line.)
      roomDirty = true;
      canvasSaid = "";
      zoom.tellItself(true);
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
    else if (type == "erga-warm") scripts.loadEditor();
    else if (type == "erga-prefetch") scripts.prefetchEditor();
  });
}
