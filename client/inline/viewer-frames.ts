// The document's frame, for every script on a document's page (server/pages/viewer.ts): the frame (#frame, the page
// on its pages origin `pages`), the address of the page it shows, whether a message came from it, and sending to it. And the page's address with ?edit
// or without (ergaWithEdit, the rest of its query kept), and whether this one has it (ergaEditAddress).
//
// Trap: #frame is not one element for the tab's life. `reload` loads the page again in a new frame, which is #frame
// from that moment (every script talks to the new page), under the old one, which shows until the new page has the
// same view (client/common/frame-swap.ts). Code asks `ergaFrames.frame` each time, and keeps no copy of the element.

import { BOOT_PATH } from "../../shared/offline";
import { initial, step, WAIT_MS, type SwapEvent } from "../common/frame-swap";

type PassResult = { ok: true; pass: string } | { ok: false; auth: boolean };

/** Reads the unix-ms expiry (`e`) from an unsigned base64url pass payload, or 0 if unreadable. */
function passExpiry(tok: string): number {
  try {
    const p = tok.split(".")[0];
    if (!p) return 0;
    const json = JSON.parse(atob(p.replace(/-/g, "+").replace(/_/g, "/"))) as { e?: unknown };
    return typeof json.e == "number" ? json.e * 1000 : 0;
  } catch {
    return 0;
  }
}

export default function viewerFrames(pages: string): void {
  const frame = () => document.getElementById("frame") as HTMLIFrameElement | null;
  const meta = (name: string) => document.querySelector<HTMLMetaElement>('meta[name="' + name + '"]')?.content ?? "";
  // Frames that have already spoken from `pages` (their page is up there: never postMessage to about:blank, a gate
  // hand-off step on another origin, or an error page).
  // Trap: keep a WeakSet, never a single `up` frame. On a reload swap the new frame sends `erga-nav` before
  // `erga-hello`; a single variable is overwritten on `erga-nav`, so `erga-hello` no longer sees that `old` had
  // spoken and skips `erga-leave`, losing keys typed while the page loads again.
  const spoke = new WeakSet<HTMLIFrameElement>();
  const NO_COOKIE = "erga:no-cookie";
  const REFRESH_MS = 45 * 60_000;
  let noCookieKnown = false;
  try {
    noCookieKnown = sessionStorage.getItem(NO_COOKIE) == "1";
  } catch {
    /* private mode */
  }
  let wasOffline = false,
    passAt = Date.now(),
    initialPass = "",
    initialExp = 0,
    booting = false,
    pendingPass: Promise<PassResult> | null = null,
    refreshing: Promise<boolean> | null = null;

  const userQuery = () => {
    const u = new URLSearchParams(location.search).get("user");
    return u ? "?user=" + encodeURIComponent(u) : "";
  };

  function freshPass(): Promise<PassResult> {
    if (pendingPass) return pendingPass;
    const docId = meta("erga-doc");
    if (!docId) return Promise.resolve({ ok: false, auth: false });
    pendingPass = fetch(`/d/${docId}/api/pass${userQuery()}`, { method: "POST", credentials: "same-origin" })
      .then(async (r): Promise<PassResult> => {
        if (r.status == 401 || r.status == 403) return { ok: false, auth: true };
        if (!r.ok) return { ok: false, auth: false };
        const data = (await r.json().catch(() => null)) as { pass?: unknown } | null;
        if (typeof data?.pass != "string" || !data.pass) return { ok: false, auth: false };
        passAt = Date.now();
        return { ok: true, pass: data.pass };
      })
      .catch((): PassResult => ({ ok: false, auth: false }))
      .finally(() => {
        pendingPass = null;
      });
    return pendingPass;
  }

  function bootUrl(pass: string, toUrl: string | null, silent = false): string {
    if (silent) return `${pages}${BOOT_PATH}?erga-pass=${encodeURIComponent(pass)}&silent=1${noCookieKnown ? "" : "&cookie=1"}`;
    const u = new URL(toUrl ?? window.ergaFrames.src());
    u.searchParams.delete("erga-pass");
    const to = u.pathname + u.search;
    return `${pages}${BOOT_PATH}?erga-pass=${encodeURIComponent(pass)}&to=${encodeURIComponent(to)}${u.hash}`;
  }

  function silentRefresh(): Promise<boolean> {
    if (refreshing) return refreshing;
    refreshing = (async () => {
      const got = await freshPass();
      if (!got.ok) return false;
      const h = document.createElement("iframe");
      h.hidden = true;
      h.setAttribute("sandbox", "allow-scripts allow-same-origin");
      return await new Promise<boolean>((resolve) => {
        const done = (ok: boolean) => {
          removeEventListener("message", onMsg);
          clearTimeout(timer);
          h.remove();
          if (ok) passAt = Date.now();
          resolve(ok);
        };
        const onMsg = (e: MessageEvent) => {
          if (e.source != h.contentWindow || e.origin != pages) return;
          if (e.data?.type == "erga-boot-ready") done(true);
          else if (e.data?.type == "erga-boot-failed") done(false);
        };
        const timer = setTimeout(() => done(false), 5000);
        addEventListener("message", onMsg);
        h.src = bootUrl(got.pass, null, true);
        (document.body || document.documentElement).append(h);
      });
    })().finally(() => {
      refreshing = null;
    });
    return refreshing;
  }

  function takeInitialPass(): string | null {
    const tok = initialPass;
    const exp = initialExp;
    initialPass = "";
    initialExp = 0;
    return tok && (exp == 0 || exp > Date.now() + 10_000) ? tok : null;
  }

  window.ergaFrames = {
    pages,
    get frame() {
      return frame()!;
    },
    get wasOffline() {
      return wasOffline;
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
    boot: (token, editing, offline) => {
      wasOffline = offline;
      const how = (performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined)?.type,
        baseQuery = [
          ...(editing ? ["erga-edit"] : []),
          ...(offline ? ["erga-offline"] : []),
          ...(how == "reload" || how == "back_forward" ? ["erga-keep=tab"] : []),
        ],
        targetWith = (q: string[]) => window.ergaFrames.src() + (q.length ? "?" + q.join("&") : "") + location.hash;
      const f = frame()!;
      if (offline) {
        f.src = targetWith([...(token ? ["erga-pass=" + encodeURIComponent(token)] : []), ...baseQuery]);
        return;
      }
      const go = (tok: string) => {
        initialPass = tok;
        initialExp = passExpiry(tok);
        passAt = Date.now();
        if (noCookieKnown && tok) {
          booting = true;
          f.src = bootUrl(tok, targetWith(baseQuery));
        } else {
          f.src = targetWith([...(tok ? ["erga-pass=" + encodeURIComponent(tok)] : []), ...baseQuery]);
        }
      };
      const exp = token ? passExpiry(token) : 0;
      if (!token || exp == 0 || exp > Date.now() + 5000) go(token);
      else void freshPass().then((r) => go(r.ok ? r.pass : token));
    },
    reload: (query) => {
      key = swap.n + "-" + Date.now().toString(36);
      const target = window.ergaFrames.src() + query + (query ? "&" : "?") + "erga-keep=" + key + location.hash;
      if (noCookieKnown) {
        if (Date.now() - passAt > 30_000) void silentRefresh().then(() => act({ type: "reload", deep }, target));
        else act({ type: "reload", deep }, target);
      } else if (Date.now() - passAt > REFRESH_MS) {
        void freshPass().then((r) => {
          const u = new URL(target);
          if (r.ok) u.searchParams.set("erga-pass", r.pass);
          act({ type: "reload", deep }, u.href);
        });
      } else {
        act({ type: "reload", deep }, target);
      }
    },
    open: (url) => {
      const go = (to: string) => frame()?.contentWindow?.location.replace(to);
      if (noCookieKnown) {
        if (Date.now() - passAt > 30_000) void silentRefresh().then(() => go(url));
        else go(url);
      } else if (Date.now() - passAt > REFRESH_MS) {
        void freshPass().then((r) => {
          const u = new URL(url);
          if (r.ok) u.searchParams.set("erga-pass", r.pass);
          go(u.href);
        });
      } else {
        go(url);
      }
    },
    recover: async (refusedPath) => {
      const got = await freshPass();
      if (!got.ok) return got.auth ? "reload" : "offline";
      let target = window.ergaFrames.src() + (window.ergaEditAddress() ? "?erga-edit" : "") + location.hash;
      const base = meta("erga-pages");
      if (refusedPath && base) {
        try {
          const basePath = new URL(base).pathname;
          const u = new URL(refusedPath, pages);
          u.searchParams.delete("erga-pass");
          if (u.origin == pages && u.pathname.startsWith(basePath)) target = u.href;
        } catch {}
      }
      const f = frame()!;
      if (noCookieKnown) {
        booting = true;
        f.src = bootUrl(got.pass, target);
      } else {
        const u = new URL(target);
        u.searchParams.set("erga-pass", got.pass);
        f.src = u.href;
      }
      return "recovered";
    },
  };
  if (typeof document.addEventListener == "function") {
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden && (noCookieKnown || Date.now() - passAt > REFRESH_MS)) void silentRefresh();
    });
    setInterval(() => {
      if (!document.hidden && Date.now() - passAt > REFRESH_MS) void silentRefresh();
    }, 5 * 60_000);
  }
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
    if (e.origin == pages && e.data?.type == "erga-need-pass" && (window.ergaFrames.from(e) || (old && e.source == old.contentWindow))) {
      noCookieKnown = true;
      try {
        sessionStorage.setItem(NO_COOKIE, "1");
      } catch {}
      void silentRefresh();
      return;
    }
    if (!window.ergaFrames.from(e)) return;
    spoke.add(frame()!);
    if (e.data?.type == "erga-no-cookie") {
      noCookieKnown = true;
      try {
        sessionStorage.setItem(NO_COOKIE, "1");
      } catch {
        /* private mode */
      }
      if (booting) return;
      booting = true;
      const target = window.ergaFrames.src() + (window.ergaEditAddress() ? "?erga-edit" : "") + location.hash;
      const tok = takeInitialPass();
      if (tok) {
        frame()!.src = bootUrl(tok, target);
      } else {
        void freshPass().then((r) => {
          if (r.ok) frame()!.src = bootUrl(r.pass, target);
          else {
            booting = false;
            window.ergaFrames.send({ type: "erga-sw-failed" });
          }
        });
      }
      return;
    }
    if (e.data?.type == "erga-boot-failed") {
      booting = false;
      return;
    }
    if (e.data?.type == "erga-hello") {
      booting = false;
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
