// The document's frame, for every script on a document's page (server/pages/viewer.ts): the frame (#frame, the page
// on its pages origin `pages`), the address of the page it shows, whether a message came from it, and sending to it.
// The files that the page in it asks for are client/common/frame-files.ts's. And the page's address with ?edit or
// without (ergaWithEdit, the rest of its query kept), and whether this one has it (ergaEditAddress).
//
// Trap: #frame is not one element for the tab's life. `reload` loads the page again in a new frame, which is #frame
// from that moment (every script talks to the new page), under the old one, which shows until the new page has the
// same view (client/common/frame-swap.ts). A failed load (`retry`) also replaces #frame with a fresh clone. Code asks
// `ergaFrames.frame` each time, and keeps no copy of the element.

import { frameFiles, meta } from "../common/frame-files";
import { initial, READY_MS, RETRY_MS, step, WAIT_MS, type SwapEvent } from "../common/frame-swap";
import { ms } from "../../shared/browser/timescale";

export default function viewerFrames(pages: string): void {
  const frame = () => document.getElementById("frame") as HTMLIFrameElement | null;
  // Frames that have already spoken from `pages` (their page is up there: never postMessage to about:blank or an error
  // page).
  // Trap: keep a WeakSet, never a single `up` frame. On a reload swap the new frame sends `erga-nav` before
  // `erga-hello`; a single variable is overwritten on `erga-nav`, so `erga-hello` no longer sees that `old` had
  // spoken and skips `erga-leave`, losing keys typed while the page loads again.
  const spoke = new WeakSet<HTMLIFrameElement>();
  /** Frames currently running the public parent-fetch loader (alive, so watchLoad doesn't fire `silent`, but not yet `spoke`). */
  const pfBooted = new WeakSet<HTMLIFrameElement>();
  /** Each frame's wait for its loader's worker (READY_MS): from the loader's `erga-pf-boot` to its first answer. */
  const pfWaits = new WeakMap<HTMLIFrameElement, ReturnType<typeof setTimeout>>();
  // (A page that could not be had is no loader at work: its frame's silent load counts.)
  const files = frameFiles(pages, () => {
    const cur = frame();
    if (cur) pfBooted.delete(cur);
  });
  const stopWait = (el: HTMLIFrameElement) => {
    clearTimeout(pfWaits.get(el));
    pfWaits.delete(el);
  };
  /** The frame's loader got no worker in time. (A frame that showed a page may have another one now: client/viewer/nav.ts.) */
  const lost = (n: number) => {
    if (swap.at == "one") lastUrl = window.ergaFrames.src() + location.hash;
    act({ type: "lost", n });
  };
  const sameOrigin = (el: HTMLIFrameElement) => {
    const w = el.contentWindow;
    if (!w) return false;
    try {
      void w.location.href;
      return true;
    } catch {
      return false;
    }
  };
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  const clearRetry = () => {
    if (retryTimer !== undefined) {
      clearTimeout(retryTimer);
      retryTimer = undefined;
    }
  };
  const clearFailed = () => document.querySelector(".erga-frame-failed")?.remove();
  /** Watches a frame's `load` for a silent cross-origin error page (e.g. ERR_CONNECTION_CLOSED). */
  const watchLoad = (el: HTMLIFrameElement) => {
    el.addEventListener("load", () => {
      if (el != frame()) return;
      // Same-origin load (initial about:blank): cancel any pending retry wait.
      if (sameOrigin(el)) {
        clearRetry();
        return;
      }
      if (!spoke.has(el) && !pfBooted.has(el)) act({ type: "silent", n: swap.n });
    });
  };
  // Trap: never insert a cloned iframe with `src` still set, or set `src` before the parent has laid it out. Inside DOM
  // insertion (`replaceWith`/`before`), Blink starts navigating a cross-origin OOPIF while it still has no LayoutObject
  // (`is_display_none = true`), which can race with the parent's `is_display_none = false` IPC and leave the committed
  // page permanently blank (`body.offsetHeight == 0`, zero FCP, unclickable). Strip `src`, insert, flush parent layout
  // (`void to.offsetWidth`), attach `watchLoad`, then set `src`.
  /** Replaces `f` with a fresh clone pointing at `url` (clears any dead chrome-error:// state and spoke membership). */
  const cloneTo = (f: HTMLIFrameElement, url: string, hide: boolean) => {
    const to = f.cloneNode(false) as HTMLIFrameElement;
    to.removeAttribute("src");
    if (hide) to.style.cssText = "opacity: 0";
    f.replaceWith(to);
    void to.offsetWidth;
    watchLoad(to);
    to.src = url;
    return to;
  };
  const showFailed = () => {
    const cur = frame();
    if (!cur || swap.at != "failed") return;
    cur.style.opacity = "0";
    clearFailed();
    const note = Object.assign(document.createElement("div"), { className: "erga-frame-failed" });
    note.setAttribute("role", "alert");
    const again = Object.assign(document.createElement("button"), { type: "button", textContent: "Try again" });
    again.addEventListener("click", () => {
      clearFailed();
      act({ type: "again" });
    });
    note.append(
      Object.assign(document.createElement("p"), {
        textContent: "Erga couldn\u2019t load this page. Check your connection and try again.",
      }),
      again
    );
    document.body.append(note);
  };

  window.ergaFrames = {
    pages,
    get frame() {
      return frame()!;
    },
    from: (e) => {
      const f = frame();
      return !!e.source && !!f && e.source == f.contentWindow && e.origin == pages;
    },
    send: (m, transfer) => {
      const f = frame(),
        w = f && f.contentWindow;
      if (!w || !spoke.has(f) || sameOrigin(f)) return false;
      if (transfer?.length) w.postMessage(m, pages, transfer);
      else w.postMessage(m, pages);
      return true;
    },
    pfFetched: files.fetched,
    served: files.served,
    pfWatch: files.watch,
    // The address of the page the frame shows: the document's files (meta erga-pages) and the page (meta erga-page,
    // which client/viewer/nav.ts moves as a link in the frame goes to another page).
    src: () => meta("erga-pages") + meta("erga-page").split("/").map(encodeURIComponent).join("/"),
    scale: () => {
      const f = frame(),
        w = f && f.offsetWidth;
      return f && w ? f.getBoundingClientRect().width / w || 1 : 1;
    },
    boot: (url) => {
      const f = frame();
      if (!f) return;
      lastUrl = url;
      clearFailed();
      files.prefetch(url);
      act({ type: "boot" });
      watchLoad(f);
      f.src = url;
    },
    reload: (query) => {
      files.lock();
      files.clearPrefetch();
      key = swap.n + "-" + Date.now().toString(36);
      lastUrl = window.ergaFrames.src() + query + (query ? "&" : "?") + "erga-keep=" + key + location.hash;
      act({ type: "reload", deep }, lastUrl);
    },
    clearDocCache: files.clearCopy,
    invalidateVer: files.lock,
  };
  // The page loads again with its view kept (erga-keep: page-runtime/reader/view-keep.ts), as frame-swap.ts says.
  let swap = initial,
    // The page's frame has entries of its own in the tab's history, as the page says when it is up.
    deep = false,
    // The frame that still shows while the new one loads, its prior inline style, and the load's key/url.
    old: HTMLIFrameElement | null = null,
    oldCss = "",
    key = "",
    lastUrl = "";
  function act(e: SwapEvent, url = lastUrl) {
    const next = step(swap, e);
    if (next.state != swap) clearRetry();
    swap = next.state;
    for (const effect of next.effects) {
      const f = frame()!;
      if (effect == "replace") {
        clearFailed();
        if (old) cloneTo(f, url, true);
        else if (deep) {
          spoke.delete(f);
          f.contentWindow!.location.replace(url);
        } else cloneTo(f, url, false);
      } else if (effect == "wait") {
        const n = swap.n;
        setTimeout(() => act({ type: "timeout", n }), WAIT_MS);
      } else if (effect == "backoff") {
        clearRetry();
        const n = swap.n;
        const delay = ms(RETRY_MS[Math.min(swap.tries, RETRY_MS.length - 1)]);
        retryTimer = setTimeout(() => {
          retryTimer = undefined;
          act({ type: "retry", n });
        }, delay);
      } else if (effect == "retry") {
        files.clearPrefetch();
        cloneTo(f, lastUrl, true);
      } else if (effect == "abort") {
        if (old) {
          const keep = old;
          old = null;
          f.remove();
          keep.id = "frame";
          keep.style.cssText = oldCss;
          if (spoke.has(keep) && !sameOrigin(keep)) keep.contentWindow?.postMessage({ type: "erga-reload-stop" }, pages);
        }
      } else if (effect == "fail") {
        showFailed();
      } else if (effect == "mount") {
        // The frame that shows stays where it is on the screen, without its id: the styles and the scripts have the new
        // one, in the same place under it, unseen (a page with no background would show through).
        const cs = getComputedStyle(f),
          to = f.cloneNode(false) as HTMLIFrameElement,
          px = (n: number) => n + "px",
          fixed = {
            position: "fixed",
            left: px(f.offsetLeft),
            top: px(f.offsetTop),
            width: px(f.offsetWidth),
            height: px(f.offsetHeight),
            border: "0",
            display: "block",
            transform: cs.transform,
            transformOrigin: cs.transformOrigin,
            clipPath: cs.clipPath,
            zIndex: cs.zIndex,
            visibility: cs.visibility,
            transition: "none",
          };
        oldCss = f.style.cssText;
        Object.assign(f.style, fixed);
        f.removeAttribute("id");
        to.removeAttribute("src");
        to.style.cssText = "opacity: 0";
        f.before(to);
        void to.offsetWidth;
        watchLoad(to);
        to.src = url;
        old = f;
      } else if (effect == "show") {
        clearFailed();
        if (old) {
          const focused = document.activeElement == old;
          old.remove();
          old = null;
          f.style.opacity = "";
          if (focused) f.focus();
        } else {
          f.style.opacity = "";
        }
      }
    }
  }
  // Trap: the page has a process of its own, and as that process starts, the browser gives the tab's focus back to
  // this window. When the frame took the focus just before (the editor gives it the focus as it starts), the two
  // cross: the browser sends the keys to the page, and this window is left to believe that it has the focus itself,
  // with the frame as its active element. From then on the browser hears of no focus that moves in this window: a
  // press on the agent's box left the keys in the page (one editor in 30 on a slow machine). This window getting the
  // focus while the frame is its active element is that crossing: the frame takes the focus again, which tells the
  // browser where it is. (The page may be up already: it says hello before the browser's word comes here.)
  // Trap: leaving a focused cross-origin frame (clicking a control here, or calling f.blur() while the frame has real
  // focus) also fires `focus` on `window` before clearing `activeElement` from the frame. Ignore any blur/focus cycle
  // we trigger ourselves (`fixing`), and cancel the queued handoff if any blur ran before its task (`focusSeq`), or a
  // click that focuses the frame again (the pencil) traps the tab in an infinite blur/focus loop that drops keystrokes.
  let fixing = false,
    focusSeq = 0;
  addEventListener("blur", () => focusSeq++, true);
  addEventListener("focus", (e) => {
    if (fixing || e.target != window || document.activeElement != frame()) return;
    const seq = focusSeq;
    // (A task on: the browser takes no change of the focus while it tells of one.)
    setTimeout(() => {
      const f = frame();
      if (!f || focusSeq != seq || document.activeElement != f) return;
      fixing = true;
      try {
        f.blur();
        f.focus();
      } finally {
        fixing = false;
      }
    });
  });
  addEventListener("message", (e) => {
    if (e.origin == pages && e.source && typeof e.data?.type == "string" && e.data.type.startsWith("erga-pf-")) {
      const cur = frame();
      const fromCur = !!cur && e.source == cur.contentWindow;
      const fromOld = !!old && e.source == old.contentWindow;
      if (!fromCur && !fromOld) return;
      const el = fromCur ? cur! : old!;
      pfBooted.add(el);
      clearRetry();
      // A loader that waits for its worker past READY_MS (a fetch of /erga-sw.js that never got an answer): the frame
      // loads again, as after a load that never spoke. (Each boot of a loader in the frame, also after its page showed.)
      if (e.data.type == "erga-pf-boot") {
        stopWait(el);
        const n = swap.n;
        if (fromCur)
          pfWaits.set(
            el,
            setTimeout(() => {
              pfWaits.delete(el);
              if (frame() == el) lost(n);
            }, ms(READY_MS))
          );
      } else stopWait(el);
      if (e.data.type == "erga-pf-error") {
        files.clearPrefetch();
        if (fromCur && !old) act({ type: "settled", n: swap.n });
        return;
      }
      if (e.data.type != "erga-pf-ready") return;
      files.open(e.source as Window, e.data.ask);
      return;
    }
    if (!window.ergaFrames.from(e)) return;
    const f = frame()!;
    spoke.add(f);
    pfBooted.delete(f);
    stopWait(f);
    clearRetry();
    if (e.data?.type == "erga-hello") {
      deep = e.data.deep === true;
      // The frame has the focus, and a page came in it: the page takes it (page-runtime/reader/reader.ts). The frame took the
      // focus before the page came, and the page has a process of its own, which was not told: its document has no
      // focus, and the page's editor shows no caret. (focus() on the frame does nothing: the frame has the focus.)
      if (document.activeElement == frame()) window.ergaFrames.send({ type: "erga-focus" });
      // The new page is up: the keys are its own from now on, and the old page hands over what it holds (its editor's
      // keys typed meanwhile: page-runtime/room/frame.ts). A press goes through the old page, which still shows, to the
      // new one under it: in the old page it took the focus, and the keys after it were lost.
      if (old) {
        old.style.pointerEvents = "none";
        if (spoke.has(old)) old.contentWindow?.postMessage({ type: "erga-leave" }, pages);
        if (document.activeElement == old) frame()!.focus();
      }
      // (From now on the viewer's wait for its view runs: the old page, with its editor, stayed for as long as the load took.)
      act({ type: "up", n: swap.n });
    } else if (e.data?.type == "erga-placed" && e.data.keep === key) act({ type: "placed", n: swap.n });
    else if (e.data?.type == "erga-missing" || e.data?.type == "erga-unavailable") act({ type: "settled", n: swap.n });
  });
  window.ergaEditAddress = () => /[?&]edit(=|&|$)/.test(location.search);
  window.ergaWithEdit = (path, on) => {
    const q = location.search
      .replace(/^\?/, "")
      .split("&")
      .filter((p) => p && !/^edit(=|$)/.test(p));
    if (on) q.push("edit");
    return path + (q.length ? "?" + q.join("&") : "");
  };
}
