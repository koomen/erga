// Public loader page served by the pages origin when parent_fetch_frames is enabled and no service worker intercepts
// the navigation (first load, shift-reload, or opened directly in a top-level tab). Identical bytes for every document
// and holds no document content or credentials.

export default function parentFetchLoader(appOrigin: string, localPort: string): void {
  const show = (title: string, body: string, link?: { href: string; label: string }) => {
    const main = document.getElementById("pf") || document.body;
    main.textContent = "";
    const h = document.createElement("h1");
    h.textContent = title;
    const p = document.createElement("p");
    p.textContent = body;
    main.append(h, p);
    if (link) {
      const a = document.createElement("a");
      a.href = link.href;
      a.textContent = link.label;
      main.append(a);
    }
  };

  /** Safe back-link to this document on the Erga app origin, stripping erga-* query marks. */
  const appLink = () => {
    let origin = appOrigin;
    if (!origin) {
      let ref = "";
      try {
        const r = document.referrer ? new URL(document.referrer) : null;
        if (r && (r.hostname == "localhost" || r.hostname == "127.0.0.1") && r.port == location.port) ref = r.origin;
      } catch {}
      origin = ref || `${location.protocol}//${location.hostname == "localhost" ? "127.0.0.1" : "localhost"}${localPort}`;
    }
    const rawPath = location.pathname;
    const path = rawPath.startsWith("/") && !rawPath.startsWith("//") ? rawPath : "/";
    const q = location.search
      .slice(1)
      .split("&")
      .filter((pair) => {
        if (!pair) return false;
        const k = pair.split("=")[0];
        if (k.startsWith("erga-")) return false;
        try {
          return !decodeURIComponent(k.replace(/\+/g, " ")).startsWith("erga-");
        } catch {
          return true;
        }
      });
    return `${origin}${path}${q.length ? `?${q.join("&")}` : ""}${location.hash}`;
  };

  // Recovery: opened directly in its own top-level tab (not framed directly by the Erga shell).
  if (window.parent == window || window.parent != window.top) {
    show("Open this document in Erga", "Documents open inside Erga's viewer.", { href: appLink(), label: "Open in Erga" });
    return;
  }

  // Recovery: browser has no Service Worker support.
  if (!("serviceWorker" in navigator)) {
    show("This browser can't open documents", "Service workers are required to open documents here.");
    return;
  }

  // Guard against an infinite reload loop if the browser drops SW control on every reload.
  const LOOP_KEY = "erga:pf-loop";
  try {
    const prev = JSON.parse(sessionStorage.getItem(LOOP_KEY) || "null") as { url?: string; at?: number; n?: number } | null;
    const now = Date.now();
    const recent = prev && prev.url == location.href && now - (prev.at ?? 0) < 5000 ? (prev.n ?? 0) : 0;
    if (recent >= 4) {
      sessionStorage.removeItem(LOOP_KEY);
      show("This browser can't open documents", "The document service worker could not take control of this frame.");
      return;
    }
    sessionStorage.setItem(LOOP_KEY, JSON.stringify({ url: location.href, at: now, n: recent + 1 }));
  } catch {}

  /** Whether `origin` is an allowed parent shell origin. */
  const allowedParent = (origin: string): boolean => {
    if (appOrigin) return origin == appOrigin;
    try {
      const u = new URL(origin);
      return (
        (u.protocol == "http:" || u.protocol == "https:") &&
        (u.hostname == "localhost" || u.hostname == "127.0.0.1") &&
        u.port == location.port
      );
    } catch {
      return false;
    }
  };

  const waitActive = (reg: ServiceWorkerRegistration): Promise<ServiceWorker | null> => {
    if (reg.active) return Promise.resolve(reg.active);
    const w = reg.installing || reg.waiting;
    if (!w) return navigator.serviceWorker.ready.then((r) => r.active);
    return new Promise((resolve) => {
      const check = () => {
        if (w.state == "activated") resolve(w);
        else if (w.state == "redundant") resolve(reg.active ?? null);
      };
      w.addEventListener("statechange", check);
      check();
    });
  };

  void (async () => {
    let sw: ServiceWorker | null = null;
    try {
      const reg = await navigator.serviceWorker.register("/erga-sw.js", { scope: "/" });
      sw = await waitActive(reg);
    } catch {
      show("This browser can't open documents", "This browser blocked the document service worker.");
      return;
    }
    if (!sw) {
      show("This browser can't open documents", "The document service worker failed to activate.");
      return;
    }
    let done = false;
    const onMessage = (e: MessageEvent) => {
      if (done || e.source != window.parent || !allowedParent(e.origin)) return;
      if (e.data?.type != "erga-pf-port" || !e.ports?.[0]) return;
      done = true;
      removeEventListener("message", onMessage);
      clearInterval(ping);
      const port = e.ports[0];
      const ack = new MessageChannel();
      const go = () => {
        // Reload the frame at the exact same path now that the SW holds the parent port.
        location.reload();
      };
      const late = setTimeout(go, 1500);
      ack.port1.onmessage = () => {
        clearTimeout(late);
        go();
      };
      (navigator.serviceWorker.controller || sw!).postMessage({ type: "erga-pf-port" }, [port, ack.port2]);
    };
    addEventListener("message", onMessage);
    const target = appOrigin || "*";
    const announce = () => {
      if (!done) window.parent.postMessage({ type: "erga-pf-ready" }, target);
    };
    let tries = 0;
    const ping = setInterval(() => {
      if (done || ++tries > 20) clearInterval(ping);
      else announce();
    }, 250);
    announce();
  })();
}
