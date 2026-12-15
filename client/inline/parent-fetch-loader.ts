// Public loader page served by the pages origin when no service worker intercepts a frame navigation. Identical bytes
// for every navigation (first load, shift-reload, offline cold reload from LOADER_CACHE, or opened directly in a top-level
// tab). Holds no document content or credentials.

/** Set to true at build time by gate/build.ts (AWS always has a fixed https:// appOrigin, never localhost). */
declare const __ERGA_FIXED_ORIGIN__: boolean | undefined;

export default function parentFetchLoader(appOrigin: string, localPort = ""): void {
  const fixedOrigin = typeof __ERGA_FIXED_ORIGIN__ != "undefined" && __ERGA_FIXED_ORIGIN__;
  const targetOrigin = appOrigin || "*";
  const postToParent = (type: string, ask?: number) => {
    try {
      parent.postMessage(ask == null ? { type } : { type, ask }, targetOrigin);
    } catch {}
  };
  const showError = (body: string) => {
    const heading = document.createElement("h1");
    const paragraph = document.createElement("p");
    heading.textContent = "This browser can't open documents";
    paragraph.textContent = body;
    document.body.replaceChildren(heading, paragraph);
    postToParent("erga-pf-error");
  };

  if (parent == window || parent != top) {
    const origin =
      fixedOrigin || appOrigin
        ? appOrigin
        : `${location.protocol}//${location.hostname == "localhost" ? "127.0.0.1" : "localhost"}${localPort}`;
    const rawPath = location.pathname;
    const path = rawPath.startsWith("/") && !rawPath.startsWith("//") && rawPath != "/erga-loader" ? rawPath : "/";
    const query = new URLSearchParams(location.search);
    for (const key of [...query.keys()]) if (key.startsWith("erga-")) query.delete(key);
    const search = query.toString();
    location.replace(`${origin}${path}${search ? `?${search}` : ""}${location.hash}`);
    return;
  }

  // Tell viewer-frames.ts synchronously that the loader is alive so its silent-load retry timer stays quiet.
  postToParent("erga-pf-boot");

  // Check value, not `in`: page-in-process stubs navigator.serviceWorker to undefined.
  const serviceWorker = navigator.serviceWorker;
  if (!serviceWorker) return showError("Service workers are required.");

  // Guard against an infinite reload loop if the browser drops SW control on every reload.
  const LOOP_KEY = "erga:pf-loop";
  try {
    const [savedUrl, savedAt, savedCount] = JSON.parse(sessionStorage.getItem(LOOP_KEY) || "[]") as [string?, number?, number?];
    const now = Date.now();
    const recent = savedUrl == location.href && now - (savedAt || 0) < 5000 ? savedCount || 0 : 0;
    if (recent >= 4) {
      sessionStorage.removeItem(LOOP_KEY);
      return showError("The service worker could not take control.");
    }
    sessionStorage.setItem(LOOP_KEY, JSON.stringify([location.href, now, recent + 1]));
  } catch {}

  const allowedParent = (origin: string): boolean => {
    if (fixedOrigin || appOrigin) return origin == appOrigin;
    try {
      const parsed = new URL(origin);
      return (
        /^https?:$/.test(parsed.protocol) &&
        (parsed.hostname == "localhost" || parsed.hostname == "127.0.0.1") &&
        parsed.port == location.port
      );
    } catch {
      return false;
    }
  };

  /** Prefers an installing/waiting worker over a stale active one so deploys activate before port handoff. */
  const waitActive = (registration: ServiceWorkerRegistration): Promise<ServiceWorker | null> => {
    const worker = registration.installing || registration.waiting;
    if (!worker) return registration.active ? Promise.resolve(registration.active) : serviceWorker.ready.then((ready) => ready.active);
    return new Promise((resolve) => {
      const finish = (active: ServiceWorker | null) => {
        clearTimeout(timer);
        worker.onstatechange = null;
        resolve(active);
      };
      const checkState = () => {
        if (worker.state == "activated") finish(worker);
        else if (worker.state == "redundant") finish(registration.active ?? null);
      };
      // (The tests' timescale: shared/browser/timescale.ts, which this page doesn't import, for its size.)
      const timer = setTimeout(
        () => finish(serviceWorker.controller ?? registration.active ?? null),
        4000 * ((window as { __ergaTimescale?: number }).__ergaTimescale ?? 1)
      );
      worker.onstatechange = checkState;
      checkState();
    });
  };

  void (async () => {
    let activeWorker: ServiceWorker | null = serviceWorker.controller;
    if (activeWorker) {
      // Already controlled: hand off the port immediately and check for SW updates in the background (onControllerChange re-handshakes on deploy).
      void serviceWorker.register("/erga-sw.js").catch(() => {});
    } else {
      try {
        activeWorker = await waitActive(await serviceWorker.register("/erga-sw.js"));
      } catch {
        // Offline: register() fails when /erga-sw.js cannot be fetched; reuse existing active registration.
        activeWorker = (await serviceWorker.getRegistration("/").catch(() => null))?.active || null;
        if (!activeWorker) return showError("The service worker was blocked.");
      }
    }
    // No worker yet (its install is slower than waitActive's wait, or failed): the window loads the frame again (a
    // `silent` load, client/common/frame-swap.ts), and after its retries shows Erga's recovery UI. The browser's install
    // goes on meanwhile. This said "The service worker failed to activate" for good (release-check, 2026-12-15: an
    // install of 4.03 s).
    if (!activeWorker) return postToParent("erga-pf-retry");
    let portSentTo: ServiceWorker | null = null;
    let reloading = false;
    const PORT_MSG = "erga-pf-port";
    // What this page asks for, by a number of its own: every repeat of an ask (the ping below) says the same number, and
    // the viewer answers an ask one time (client/inline/viewer-frames.ts). A new worker is a new ask.
    let ask = Math.floor(Math.random() * 1e12);
    const announce = () => {
      if (!reloading) postToParent("erga-pf-ready", ask);
    };
    const onControllerChange = () => {
      if (serviceWorker.controller && serviceWorker.controller != portSentTo) {
        portSentTo = null;
        reloading = false;
        ask++;
        announce();
      }
    };
    serviceWorker.oncontrollerchange = onControllerChange;
    const onMessage = (event: MessageEvent) => {
      if (event.source != parent || !allowedParent(event.origin) || event.data?.type != PORT_MSG || !event.ports?.[0]) return;
      const targetWorker = serviceWorker.controller || activeWorker!;
      if (reloading && targetWorker == portSentTo) return;
      portSentTo = targetWorker;
      reloading = true;
      clearInterval(pingTimer);
      const ackChannel = new MessageChannel();
      const reloadPage = () => {
        if (serviceWorker.controller && serviceWorker.controller != targetWorker) return onControllerChange();
        removeEventListener("message", onMessage);
        serviceWorker.oncontrollerchange = null;
        location.reload();
      };
      const fallbackTimer = setTimeout(reloadPage, 1500);
      ackChannel.port1.onmessage = () => {
        clearTimeout(fallbackTimer);
        reloadPage();
      };
      targetWorker.postMessage({ type: PORT_MSG }, [event.ports[0], ackChannel.port2]);
    };
    addEventListener("message", onMessage);
    let attempts = 0;
    const pingTimer = setInterval(() => {
      if (reloading || ++attempts > 20) clearInterval(pingTimer);
      else announce();
    }, 250);
    announce();
  })();
}
