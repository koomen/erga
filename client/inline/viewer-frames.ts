// The document's frame, for every script on a document's page (server/pages/viewer.ts): the frame (#frame, the page
// on its pages origin `pages`), the address of the page it shows, whether a message came from it, and sending to it. And the page's address with ?edit
// or without (ergaWithEdit, the rest of its query kept), and whether this one has it (ergaEditAddress).
//
// Trap: #frame is not one element for the tab's life. `reload` loads the page again in a new frame, which is #frame
// from that moment (every script talks to the new page), under the old one, which shows until the new page has the
// same view (client/common/frame-swap.ts). Code asks `ergaFrames.frame` each time, and keeps no copy of the element.

import { initial, step, WAIT_MS, type SwapEvent } from "../common/frame-swap";

export default function viewerFrames(pages: string): void {
  const frame = () => document.getElementById("frame") as HTMLIFrameElement | null;
  const meta = (name: string) => document.querySelector<HTMLMetaElement>('meta[name="' + name + '"]')?.content ?? "";
  const parentFetch = meta("erga-parent-fetch") == "1";
  const docId = meta("erga-doc");
  const userParam = new URLSearchParams(location.search).get("user");
  const userQuery = userParam ? "?user=" + encodeURIComponent(userParam) : "";
  const pfPorts = new Set<MessagePort>();
  const PF_HEADERS = [
    "content-type",
    "content-range",
    "accept-ranges",
    "content-length",
    "content-disposition",
    "etag",
    "last-modified",
    "cache-control",
    "referrer-policy",
    "x-content-type-options",
  ];
  const badRel = (rel: string): boolean => {
    if (!rel) return false;
    if (/[\\\x00-\x1f\x7f]/.test(rel)) return true;
    const check = (s: string) => s.split("/").some((seg) => seg == ".." || seg == ".");
    if (check(rel)) return true;
    try {
      const dec = decodeURIComponent(rel);
      return /[\\\x00-\x1f\x7f]/.test(dec) || check(dec);
    } catch {
      return true;
    }
  };
  async function serveParentFetch(
    port: MessagePort,
    msg: { id: number; path?: unknown; method?: unknown; range?: unknown; navigate?: unknown; pageHeader?: unknown }
  ): Promise<void> {
    const id = msg.id;
    try {
      port.postMessage({ type: "erga-pf-ack", id });
    } catch {
      return;
    }
    const fail = (status: number, text: string) => {
      const body = new TextEncoder().encode(text).buffer;
      try {
        port.postMessage({ id, status, statusText: text, headers: [["content-type", "text/plain; charset=utf-8"]], body }, [body]);
      } catch {}
    };
    const method = msg.method == "HEAD" ? "HEAD" : msg.method == "GET" ? "GET" : null;
    if (!method) return fail(405, "Method not allowed");
    if (typeof msg.path != "string" || !docId) return fail(400, "Bad request");
    let prefix = "/";
    try {
      prefix = new URL(meta("erga-pages"), location.href).pathname;
    } catch {}
    if (!prefix.endsWith("/")) prefix += "/";
    if (msg.path == prefix.slice(0, -1)) {
      try {
        port.postMessage({ id, redirect: prefix });
      } catch {}
      return;
    }
    if (!msg.path.startsWith(prefix)) return fail(404, "Not found");
    const rel = msg.path.slice(prefix.length);
    if (badRel(rel)) return fail(403, "Forbidden");
    const headers: Record<string, string> = { "X-Erga-Parent-Fetch": "1" };
    if (msg.navigate === true || msg.pageHeader === true) headers["X-Erga-Page"] = "1";
    const range = typeof msg.range == "string" && msg.range ? msg.range : null;
    if (range) headers.Range = range;
    try {
      const res = await fetch(`${location.origin}/d/${encodeURIComponent(docId)}/files/${rel}${userQuery}`, {
        method,
        credentials: "same-origin",
        cache: range ? "no-store" : "no-cache",
        headers,
      });
      const redir = res.headers.get("x-erga-redirect");
      if (redir != null) {
        port.postMessage({ id, redirect: redir });
        return;
      }
      const outHeaders: [string, string][] = [];
      for (const h of PF_HEADERS) {
        const v = res.headers.get(h);
        if (v != null) outHeaders.push([h, v]);
      }
      const frameCsp = res.headers.get("x-erga-frame-csp");
      if (frameCsp) outHeaders.push(["content-security-policy", frameCsp]);
      const noBody = method == "HEAD" || res.status == 204 || res.status == 304;
      const body = noBody ? null : await res.arrayBuffer();
      port.postMessage({ id, status: res.status, statusText: res.statusText, headers: outHeaders, body }, body ? [body] : []);
    } catch {
      fail(502, "Parent fetch failed");
    }
  }
  if (parentFetch) {
    addEventListener("pagehide", () => {
      for (const p of pfPorts) {
        try {
          p.postMessage({ type: "erga-pf-bye" });
          p.close();
        } catch {}
      }
      pfPorts.clear();
    });
  }
  // Frames that have already spoken from `pages` (their page is up there: never postMessage to about:blank, a gate
  // hand-off step on another origin, or an error page).
  // Trap: keep a WeakSet, never a single `up` frame. On a reload swap the new frame sends `erga-nav` before
  // `erga-hello`; a single variable is overwritten on `erga-nav`, so `erga-hello` no longer sees that `old` had
  // spoken and skips `erga-leave`, losing keys typed while the page loads again.
  const spoke = new WeakSet<HTMLIFrameElement>();
  window.ergaFrames = {
    pages,
    get frame() {
      return frame()!;
    },
    from: (e) => {
      const f = frame();
      return !!e.source && !!f && e.source == f.contentWindow && e.origin == pages;
    },
    send: (m) => {
      const f = frame(),
        w = f && f.contentWindow;
      if (!w || !spoke.has(f)) return;
      try {
        void w.location.href;
        return;
      } catch {
        /* the page's own origin */
      }
      w.postMessage(m, pages);
    },
    // The address of the page the frame shows: the document's files (meta erga-pages) and the page (meta erga-page,
    // which client/viewer/nav.ts moves as a link in the frame goes to another page).
    src: () => meta("erga-pages") + meta("erga-page").split("/").map(encodeURIComponent).join("/"),
    scale: () => {
      const f = frame(),
        w = f && f.offsetWidth;
      return f && w ? f.getBoundingClientRect().width / w || 1 : 1;
    },
    reload: (query) => {
      key = swap.n + "-" + Date.now().toString(36);
      act({ type: "reload", deep }, window.ergaFrames.src() + query + (query ? "&" : "?") + "erga-keep=" + key + location.hash);
    },
  };
  // The page loads again with its view kept (erga-keep: page-runtime/reader/reader.ts), as frame-swap.ts says.
  let swap = initial,
    // The page's frame has entries of its own in the tab's history, as the page says when it is up.
    deep = false,
    // The frame that still shows while the new one loads, and the new load's key, which its page says back.
    old: HTMLIFrameElement | null = null,
    key = "";
  function act(e: SwapEvent, url = "") {
    const next = step(swap, e);
    swap = next.state;
    for (const effect of next.effects) {
      const f = frame()!;
      if (effect == "replace") f.contentWindow!.location.replace(url);
      else if (effect == "wait") {
        const n = swap.n;
        setTimeout(() => act({ type: "timeout", n }), WAIT_MS);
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
        Object.assign(f.style, fixed);
        f.removeAttribute("id");
        to.style.cssText = "opacity: 0";
        // (A page that says nothing, an error's, is up when its frame's load ends.)
        to.addEventListener("load", () => act({ type: "up", n: swap.n }));
        to.src = url;
        f.before(to);
        old = f;
      } else if (old) {
        const focused = document.activeElement == old;
        old.remove();
        old = null;
        f.style.opacity = "";
        if (focused) f.focus();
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
  addEventListener("focus", (e) => {
    if (e.target != window || document.activeElement != frame()) return;
    // (A task on: the browser takes no change of the focus while it tells of one.)
    setTimeout(() => {
      const f = frame();
      if (!f || document.activeElement != f) return;
      f.blur();
      f.focus();
    });
  });
  addEventListener("message", (e) => {
    if (parentFetch && e.data?.type == "erga-pf-ready") {
      const cur = frame();
      const fromOwn = !!e.source && e.origin == pages && ((cur && e.source == cur.contentWindow) || (old && e.source == old.contentWindow));
      if (!fromOwn) return;
      const ch = new MessageChannel();
      if (pfPorts.size >= 4) {
        const oldest = pfPorts.values().next().value;
        if (oldest) {
          pfPorts.delete(oldest);
          try {
            oldest.postMessage({ type: "erga-pf-bye" });
            oldest.close();
          } catch {}
        }
      }
      pfPorts.add(ch.port1);
      ch.port1.onmessage = (ev) => {
        if (ev.data?.type == "erga-pf-fetch" && typeof ev.data.id == "number") void serveParentFetch(ch.port1, ev.data);
      };
      (e.source as Window).postMessage({ type: "erga-pf-port" }, pages, [ch.port2]);
      return;
    }
    if (!window.ergaFrames.from(e)) return;
    spoke.add(frame()!);
    if (e.data?.type == "erga-hello") {
      deep = e.data.deep === true;
      // The frame has the focus, and a page came in it: the page takes it (page-runtime/reader/reader.ts). The frame took the
      // focus before the page came, and the page has a process of its own, which was not told: its document has no
      // focus, and the page's editor shows no caret. (focus() on the frame does nothing: the frame has the focus.)
      if (document.activeElement == frame()) window.ergaFrames.send({ type: "erga-focus" });
      // The new page is up: the keys are its own from now on, and the old page hands over what it holds (its editor's
      // keys typed meanwhile: page-runtime/room/frame.ts).
      if (!old) return;
      if (spoke.has(old)) old.contentWindow?.postMessage({ type: "erga-leave" }, pages);
      if (document.activeElement == old) frame()!.focus();
      // (From now on the viewer's wait for its view runs: the old page, with its editor, stayed for as long as the load took.)
      act({ type: "up", n: swap.n });
    } else if (e.data?.type == "erga-placed" && e.data.keep === key) act({ type: "placed", n: swap.n });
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
