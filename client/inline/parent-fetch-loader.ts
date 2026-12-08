// Public loader page served by the pages origin when parent_fetch_frames is enabled and no service worker intercepts
// the navigation (first load, shift-reload, offline cold reload from LOADER_CACHE, or opened directly in a top-level
// tab). Identical bytes for every document and holds no document content or credentials.

/** Set to true at build time by gate/build.ts (AWS always has a fixed https:// appOrigin, never localhost). */
declare const __ERGA_FIXED_ORIGIN__: boolean | undefined;

export default function parentFetchLoader(appOrigin: string, localPort: string): void {
  const fixed = typeof __ERGA_FIXED_ORIGIN__ != "undefined" && __ERGA_FIXED_ORIGIN__;
  const target = appOrigin || "*";
  const framed = window.parent != window && window.parent == window.top;
  const post = (type: string) => {
    try {
      window.parent.postMessage({ type }, target);
    } catch {}
  };
  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, text: string) =>
    Object.assign(document.createElement(tag), { textContent: text });
  const show = (title: string, body: string, link?: { href: string; label: string }) => {
    const main = document.getElementById("pf") || document.body;
    main.textContent = "";
    main.append(el("h1", title), el("p", body));
    if (link) main.append(Object.assign(el("a", link.label), { href: link.href }));
    if (framed) post("erga-pf-error");
  };
  const fail = (body: string) => show("This browser can't open documents", body);

  /** Safe back-link to this document on the Erga app origin, stripping erga-* query marks. */
  const appLink = () => {
    let origin = appOrigin;
    if (!fixed && !origin) {
      let ref = "";
      try {
        const r = document.referrer ? new URL(document.referrer) : null;
        if (r && (r.hostname == "localhost" || r.hostname == "127.0.0.1") && r.port == location.port) ref = r.origin;
      } catch {}
      origin = ref || `${location.protocol}//${location.hostname == "localhost" ? "127.0.0.1" : "localhost"}${localPort}`;
    }
    const rawPath = location.pathname;
    const path = rawPath.startsWith("/") && !rawPath.startsWith("//") && rawPath != "/erga-loader" ? rawPath : "/";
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

  if (!framed) {
    show("Open this document in Erga", "Documents open inside Erga's viewer.", { href: appLink(), label: "Open in Erga" });
    return;
  }

  // Tell viewer-frames.ts synchronously that the loader is alive so its silent-load retry timer stays quiet.
  post("erga-pf-boot");

  // Check value, not `in`: page-in-process stubs navigator.serviceWorker to undefined.
  const swc = navigator.serviceWorker;
  if (!swc) return fail("Service workers are required to open documents here.");

  // Guard against an infinite reload loop if the browser drops SW control on every reload.
  const LOOP_KEY = "erga:pf-loop";
  try {
    const prev = JSON.parse(sessionStorage.getItem(LOOP_KEY) || "null") as { url?: string; at?: number; n?: number } | null;
    const now = Date.now();
    const recent = prev && prev.url == location.href && now - (prev.at ?? 0) < 5000 ? (prev.n ?? 0) : 0;
    if (recent >= 4) {
      sessionStorage.removeItem(LOOP_KEY);
      return fail("The document service worker could not take control of this frame.");
    }
    sessionStorage.setItem(LOOP_KEY, JSON.stringify({ url: location.href, at: now, n: recent + 1 }));
  } catch {}

  const allowedParent = (origin: string): boolean => {
    if (fixed || appOrigin) return origin == appOrigin;
    try {
      const u = new URL(origin);
      return /^https?:$/.test(u.protocol) && (u.hostname == "localhost" || u.hostname == "127.0.0.1") && u.port == location.port;
    } catch {
      return false;
    }
  };

  /** Prefers an installing/waiting worker over a stale active one so deploys activate before port handoff. */
  const waitActive = (reg: ServiceWorkerRegistration): Promise<ServiceWorker | null> => {
    const w = reg.installing || reg.waiting;
    if (!w) return reg.active ? Promise.resolve(reg.active) : swc.ready.then((r) => r.active);
    return new Promise((resolve) => {
      const done = (v: ServiceWorker | null) => {
        clearTimeout(t);
        w.removeEventListener("statechange", check);
        resolve(v);
      };
      const check = () => {
        if (w.state == "activated") done(w);
        else if (w.state == "redundant") done(reg.active ?? null);
      };
      const t = setTimeout(() => done(swc.controller ?? reg.active ?? null), 4000);
      w.addEventListener("statechange", check);
      check();
    });
  };

  void (async () => {
    let sw: ServiceWorker | null = null;
    try {
      sw = await waitActive(await swc.register("/erga-sw.js", { scope: "/" }));
    } catch {
      // Offline: register() fails when /erga-sw.js cannot be fetched; reuse existing controller or active registration.
      sw = swc.controller || (await swc.getRegistration("/").catch(() => undefined))?.active || null;
      if (!sw) return fail("This browser blocked the document service worker.");
    }
    if (!sw) return fail("The document service worker failed to activate.");
    let portSentTo: ServiceWorker | null = null;
    let reloading = false;
    const announce = () => {
      if (!reloading) post("erga-pf-ready");
    };
    const onCtrl = () => {
      if (swc.controller && swc.controller != portSentTo) {
        portSentTo = null;
        reloading = false;
        announce();
      }
    };
    swc.addEventListener("controllerchange", onCtrl);
    const onMessage = (e: MessageEvent) => {
      if (e.source != window.parent || !allowedParent(e.origin) || e.data?.type != "erga-pf-port" || !e.ports?.[0]) return;
      const dest = swc.controller || sw!;
      if (reloading && dest == portSentTo) return;
      portSentTo = dest;
      reloading = true;
      clearInterval(ping);
      const ack = new MessageChannel();
      const go = () => {
        if (swc.controller && swc.controller != dest) return onCtrl();
        removeEventListener("message", onMessage);
        swc.removeEventListener("controllerchange", onCtrl);
        location.reload();
      };
      const late = setTimeout(go, 1500);
      ack.port1.onmessage = () => {
        clearTimeout(late);
        go();
      };
      dest.postMessage({ type: "erga-pf-port" }, [e.ports[0], ack.port2]);
    };
    addEventListener("message", onMessage);
    let tries = 0;
    const ping = setInterval(() => {
      if (reloading || ++tries > 20) clearInterval(ping);
      else announce();
    }, 250);
    announce();
  })();
}
