// Erga's parent-fetch service worker, served at /erga-sw.js on a document's pages origin when parent_fetch_frames is
// enabled (server/pages/worker.ts). Holds no cookies or document credentials: every same-origin document request is
// relayed over a MessageChannel port to the viewer shell on the app origin, which fetches /d/<id>/files/<path> with its
// first-party cookie. Cross-origin requests go straight to the network without credentials.

interface SwClient {
  readonly id: string;
  postMessage(message: unknown, transfer?: Transferable[]): void;
}
interface SwScope {
  addEventListener(type: "install" | "activate" | "fetch" | "message", f: (e: SwEvent) => void): void;
  skipWaiting(): Promise<void>;
  clients: {
    claim(): Promise<void>;
    get(id: string): Promise<SwClient | undefined>;
    matchAll(opts?: { type?: "window" | "worker" | "all"; includeUncontrolled?: boolean }): Promise<SwClient[]>;
  };
}
interface SwEvent {
  request: Request;
  clientId: string;
  source: SwClient | null;
  data?: { type?: string };
  ports?: readonly MessagePort[];
  respondWith(r: Promise<Response> | Response): void;
  waitUntil(p: Promise<unknown>): void;
}
interface PortReply {
  type?: string;
  id?: number;
  status?: number;
  statusText?: string;
  headers?: [string, string][];
  body?: ArrayBuffer | null;
  redirect?: string;
}

export default function parentFetchWorker(): void {
  const sw = self as unknown as SwScope;
  /** Per-client ports so multiple open tabs on the same document each talk to their own shell. */
  const ports = new Map<string, MessagePort>();
  /** Most recently registered live port, used for initial frame navigations before a client has its own. */
  let latestPort: MessagePort | null = null;
  /** In-flight requests awaiting a response from the shell over a port. */
  const pending = new Map<
    number,
    {
      port: MessagePort;
      acked: boolean;
      resolve: (r: PortReply) => void;
      reject: (why: string) => void;
      ackTimer: ReturnType<typeof setTimeout>;
      doneTimer: ReturnType<typeof setTimeout>;
    }
  >();
  let seq = 0;
  /** Waiters paused while the SW asks a controlled WindowClient for a fresh port after SW restart. */
  let waiters: (() => void)[] = [];
  const askedAt = new Map<string, number>();

  function dropPort(port: MessagePort, why: string): void {
    if (latestPort == port) latestPort = null;
    for (const [cid, p] of ports) if (p == port) ports.delete(cid);
    if (!latestPort) {
      for (const p of ports.values()) {
        latestPort = p;
        break;
      }
    }
    try {
      port.onmessage = null;
      port.close();
    } catch {}
    for (const [id, entry] of pending) {
      if (entry.port != port) continue;
      clearTimeout(entry.ackTimer);
      clearTimeout(entry.doneTimer);
      pending.delete(id);
      entry.reject(why);
    }
  }

  function bindPort(port: MessagePort, clientId?: string): void {
    if (clientId) {
      const prev = ports.get(clientId);
      if (prev && prev != port) dropPort(prev, "port-replaced");
      ports.set(clientId, port);
    }
    latestPort = port;
    port.onmessage = (ev: MessageEvent<PortReply>) => {
      const d = ev.data;
      if (!d) return;
      if (d.type == "erga-pf-bye") {
        dropPort(port, "port-closed");
        return;
      }
      if (d.type == "erga-pf-ack" && typeof d.id == "number") {
        const entry = pending.get(d.id);
        if (entry) {
          entry.acked = true;
          clearTimeout(entry.ackTimer);
        }
        return;
      }
      if (typeof d.id != "number") return;
      const entry = pending.get(d.id);
      if (!entry) return;
      clearTimeout(entry.ackTimer);
      clearTimeout(entry.doneTimer);
      pending.delete(d.id);
      entry.resolve(d);
    };
    if (clientId) askedAt.delete(clientId);
    askedAt.delete("");
    const wake = waiters;
    waiters = [];
    for (const fn of wake) fn();
  }

  async function requestPort(clientId: string): Promise<MessagePort | null> {
    const existing = (clientId ? ports.get(clientId) : null) || latestPort;
    if (existing) return existing;
    const key = clientId || "";
    const now = Date.now();
    if (now - (askedAt.get(key) ?? 0) > 400) {
      askedAt.set(key, now);
      const target = clientId ? await sw.clients.get(clientId) : undefined;
      if (target) target.postMessage({ type: "erga-pf-need-port" });
      else {
        const all = await sw.clients.matchAll({ type: "window", includeUncontrolled: false });
        if (!all.length) return null;
        for (const c of all) c.postMessage({ type: "erga-pf-need-port" });
      }
    }
    const ready = (clientId ? ports.get(clientId) : null) || latestPort;
    if (ready) return ready;
    await new Promise<void>((resolve) => {
      const t = setTimeout(() => {
        waiters = waiters.filter((w) => w != wake);
        resolve();
      }, 2500);
      const wake = () => {
        clearTimeout(t);
        resolve();
      };
      waiters.push(wake);
    });
    return (clientId ? ports.get(clientId) : null) || latestPort || null;
  }

  function askPort(port: MessagePort, req: Request, url: URL): Promise<PortReply> {
    const id = ++seq;
    return new Promise((resolve, reject) => {
      // A live shell replies erga-pf-ack immediately; no ack within 1200 ms means the shell tab died without pagehide.
      const ackTimer = setTimeout(() => {
        const e = pending.get(id);
        if (e && !e.acked) dropPort(port, "port-dead");
      }, 1200);
      const doneTimer = setTimeout(() => {
        if (!pending.delete(id)) return;
        clearTimeout(ackTimer);
        reject("timeout");
      }, 30_000);
      pending.set(id, { port, acked: false, resolve, reject, ackTimer, doneTimer });
      try {
        port.postMessage({
          type: "erga-pf-fetch",
          id,
          path: url.pathname,
          search: url.search,
          method: req.method,
          range: req.headers.get("range"),
          navigate: req.mode == "navigate",
          pageHeader: req.headers.get("x-erga-page") == "1",
        });
      } catch {
        dropPort(port, "port-dead");
      }
    });
  }

  async function handleSameOrigin(e: SwEvent, url: URL): Promise<Response> {
    const nav = e.request.mode == "navigate";
    for (let attempt = 0; attempt < 2; attempt++) {
      const port = await requestPort(e.clientId);
      if (!port) {
        // Cold open with no controlled window clients: fall back to the public loader so it hands over a fresh port.
        // Fetch /erga-loader rather than e.request: Firefox strips Sec-Fetch-Mode: navigate on SW fetch(e.request).
        if (nav) return fetch("/erga-loader");
        return new Response("Document viewer connection unavailable.", {
          status: 503,
          headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
        });
      }
      try {
        const reply = await askPort(port, e.request, url);
        if (reply.redirect) return Response.redirect(new URL(reply.redirect, e.request.url).href, 302);
        const headers = new Headers();
        if (Array.isArray(reply.headers)) {
          for (const [k, v] of reply.headers) {
            try {
              headers.append(k, v);
            } catch {}
          }
        }
        const status = typeof reply.status == "number" ? reply.status : 502;
        const noBody = e.request.method == "HEAD" || status == 204 || status == 304;
        return new Response(noBody ? null : (reply.body ?? null), {
          status,
          statusText: reply.statusText ?? "",
          headers,
        });
      } catch (why) {
        if ((why == "port-closed" || why == "port-dead" || why == "port-replaced") && attempt == 0) continue;
        if (nav) return fetch("/erga-loader");
        return new Response("Document fetch failed.", {
          status: 502,
          headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
        });
      }
    }
    return nav ? fetch("/erga-loader") : new Response("Document fetch failed.", { status: 502 });
  }

  sw.addEventListener("install", () => void sw.skipWaiting());
  sw.addEventListener("activate", (e) => e.waitUntil(sw.clients.claim()));

  sw.addEventListener("message", (e) => {
    if (e.data?.type == "erga-pf-port" && e.ports?.[0]) {
      bindPort(e.ports[0], e.source?.id);
      if (e.ports[1]) e.ports[1].postMessage("ok");
      return;
    }
    if (e.data?.type == "erga-pf-clear") {
      askedAt.clear();
      const all = new Set<MessagePort>(ports.values());
      if (latestPort) all.add(latestPort);
      for (const p of all) dropPort(p, "port-closed");
    }
  });

  sw.addEventListener("fetch", (e) => {
    const req = e.request;
    if (req.cache == "only-if-cached" && req.mode != "same-origin") return;
    const u = new URL(req.url);
    // Cross-origin requests go straight to the network, without credentials.
    if (u.origin != location.origin) {
      if (req.mode == "navigate") return;
      e.respondWith(fetch(req, { credentials: "omit" }));
      return;
    }
    // Erga's own service worker, loader, clear/warm pages, and public hashed/shared assets bypass parent-fetch.
    if (
      u.pathname == "/erga-sw.js" ||
      u.pathname == "/erga-loader" ||
      u.pathname == "/erga-clear" ||
      u.pathname == "/erga-warm" ||
      u.pathname.startsWith("/_erga/") ||
      u.pathname.startsWith("/erga/")
    )
      return;
    // Defense in depth: never serve a service-worker script through parent-fetch.
    if (req.headers.get("service-worker") == "script") {
      e.respondWith(new Response("A document's page can't register a service worker.", { status: 403 }));
      return;
    }
    // Top-level tab navigation on the pages origin bypasses the worker so the loader links back to Erga.
    if (req.mode == "navigate" && req.destination == "document") return;
    // Cold frame navigation with zero active ports (e.g. after pagehide on reload): let the browser fetch the public
    // loader natively with its real Sec-Fetch-Mode/Dest headers so it hands over a fresh port and reloads.
    if (req.mode == "navigate" && !latestPort && ports.size == 0) return;
    e.respondWith(handleSameOrigin(e, u));
  });
}
