// Public loader page served by the pages origin when no service worker intercepts a frame navigation. Identical bytes
// the navigation (first load, shift-reload, offline cold reload from LOADER_CACHE, or opened directly in a top-level
// tab). Identical bytes for every document and holds no document content or credentials.

/** Set to true at build time by gate/build.ts (AWS always has a fixed https:// appOrigin, never localhost). */
declare const __ERGA_FIXED_ORIGIN__: boolean | undefined;

export default function parentFetchLoader(appOrigin: string, localPort = ""): void {
  const fixed = typeof __ERGA_FIXED_ORIGIN__ != "undefined" && __ERGA_FIXED_ORIGIN__;
  const target = appOrigin || "*";
  const loc = location;
  const doc = document;
  const post = (type: string) => {
    try {
      parent.postMessage({ type }, target);
    } catch {}
  };
  const fail = (body: string) => {
    const h = doc.createElement("h1");
    const p = doc.createElement("p");
    h.textContent = "This browser can't open documents";
    p.textContent = body;
    doc.body.replaceChildren(h, p);
    post("erga-pf-error");
  };

  if (parent == window || parent != top) {
    const origin =
      fixed || appOrigin ? appOrigin : `${loc.protocol}//${loc.hostname == "localhost" ? "127.0.0.1" : "localhost"}${localPort}`;
    const raw = loc.pathname;
    const path = raw.startsWith("/") && !raw.startsWith("//") && raw != "/erga-loader" ? raw : "/";
    const q = new URLSearchParams(loc.search);
    for (const k of [...q.keys()]) if (k.startsWith("erga-")) q.delete(k);
    const qs = q.toString();
    location.replace(`${origin}${path}${qs ? `?${qs}` : ""}${loc.hash}`);
    return;
  }

  // Tell viewer-frames.ts synchronously that the loader is alive so its silent-load retry timer stays quiet.
  post("erga-pf-boot");

  // Check value, not `in`: page-in-process stubs navigator.serviceWorker to undefined.
  const swc = navigator.serviceWorker;
  if (!swc) return fail("Service workers are required.");

  // Guard against an infinite reload loop if the browser drops SW control on every reload.
  const LOOP_KEY = "erga:pf-loop";
  try {
    const ss = sessionStorage;
    const [u, at, n] = JSON.parse(ss.getItem(LOOP_KEY) || "[]") as [string?, number?, number?];
    const now = Date.now();
    const recent = u == loc.href && now - (at || 0) < 5000 ? n || 0 : 0;
    if (recent >= 4) {
      ss.removeItem(LOOP_KEY);
      return fail("The service worker could not take control.");
    }
    ss.setItem(LOOP_KEY, JSON.stringify([loc.href, now, recent + 1]));
  } catch {}

  const allowedParent = (origin: string): boolean => {
    if (fixed || appOrigin) return origin == appOrigin;
    try {
      const u = new URL(origin);
      return /^https?:$/.test(u.protocol) && (u.hostname == "localhost" || u.hostname == "127.0.0.1") && u.port == loc.port;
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
        w.onstatechange = null;
        resolve(v);
      };
      const check = () => {
        if (w.state == "activated") done(w);
        else if (w.state == "redundant") done(reg.active ?? null);
      };
      const t = setTimeout(() => done(swc.controller ?? reg.active ?? null), 4000);
      w.onstatechange = check;
      check();
    });
  };

  void (async () => {
    let sw: ServiceWorker | null = swc.controller;
    if (sw) {
      // Already controlled: hand off the port immediately and check for SW updates in the background (onCtrl re-handshakes on deploy).
      void swc.register("/erga-sw.js").catch(() => {});
    } else {
      try {
        sw = await waitActive(await swc.register("/erga-sw.js"));
      } catch {
        // Offline: register() fails when /erga-sw.js cannot be fetched; reuse existing active registration.
        sw = (await swc.getRegistration("/").catch(() => null))?.active || null;
        if (!sw) return fail("The service worker was blocked.");
      }
    }
    if (!sw) return fail("The service worker failed to activate.");
    let portSentTo: ServiceWorker | null = null;
    let reloading = false;
    const PORT = "erga-pf-port";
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
    swc.oncontrollerchange = onCtrl;
    const onMessage = (e: MessageEvent) => {
      if (e.source != parent || !allowedParent(e.origin) || e.data?.type != PORT || !e.ports?.[0]) return;
      const dest = swc.controller || sw!;
      if (reloading && dest == portSentTo) return;
      portSentTo = dest;
      reloading = true;
      clearInterval(ping);
      const ack = new MessageChannel();
      const go = () => {
        if (swc.controller && swc.controller != dest) return onCtrl();
        removeEventListener("message", onMessage);
        swc.oncontrollerchange = null;
        loc.reload();
      };
      const late = setTimeout(go, 1500);
      ack.port1.onmessage = () => {
        clearTimeout(late);
        go();
      };
      dest.postMessage({ type: PORT }, [e.ports[0], ack.port2]);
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
