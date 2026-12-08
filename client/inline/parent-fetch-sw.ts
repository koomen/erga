// Erga's parent-fetch service worker, served at /erga-sw.js on a document's pages origin when parent_fetch_frames is
// enabled (server/pages/worker.ts). Holds no cookies, no credentials, and no document bytes: caches only the public
// /erga-loader HTML (LOADER_CACHE) so cold offline reloads still bootstrap a port to the app-origin viewer shell.
// Every same-origin document file and Erga runtime asset (/_erga/*, /erga/*) is relayed over a MessageChannel port
// (single-shot for small files, chunked streaming with backpressure and cancel for large files, preserving Range/206).
// Cross-origin requests go straight to the network without credentials.

import { LOADER_CACHE } from "../../shared/offline";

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
  data?: ArrayBuffer;
  stream?: ReadableStream<Uint8Array>;
  redirect?: string;
}

const LOADER = "/erga-loader";

export default function parentFetchWorker(): void {
  const sw = self as unknown as SwScope;
  const ports = new Map<string, MessagePort>();
  let latestPort: MessagePort | null = null;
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
  const streams = new Map<
    number,
    { port: MessagePort; ctrl: ReadableStreamDefaultController<Uint8Array>; timer: ReturnType<typeof setTimeout> }
  >();
  let seq = 0;
  let waiters: (() => void)[] = [];
  const askedAt = new Map<string, number>();

  const send = (port: MessagePort, msg: unknown) => {
    try {
      port.postMessage(msg);
    } catch {}
  };
  const plain = (status: number, body: string) =>
    new Response(body, { status, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
  const portOf = (cid: string) => (cid ? ports.get(cid) : null) || latestPort;

  function endStream(id: number, err?: string): void {
    const s = streams.get(id);
    if (!s) return;
    clearTimeout(s.timer);
    streams.delete(id);
    try {
      if (err) s.ctrl.error(new Error(err));
      else s.ctrl.close();
    } catch {}
  }

  function resetIdle(id: number): void {
    const s = streams.get(id);
    if (!s) return;
    clearTimeout(s.timer);
    s.timer = setTimeout(() => {
      send(s.port, { type: "erga-pf-cancel", id });
      endStream(id, "timeout");
    }, 60_000);
  }

  function dropPort(port: MessagePort, why: string, notify = true): void {
    if (latestPort == port) latestPort = null;
    for (const [cid, p] of ports) if (p == port) ports.delete(cid);
    if (!latestPort) {
      for (const p of ports.values()) {
        latestPort = p;
        break;
      }
    }
    if (notify) send(port, { type: "erga-pf-bye" });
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
    for (const [id, s] of [...streams]) if (s.port == port) endStream(id, why);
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
      if (d.type == "erga-pf-bye") return dropPort(port, "port-closed", false);
      if (typeof d.id != "number") return;
      const id = d.id;
      if (d.type == "erga-pf-ack") {
        const entry = pending.get(id);
        if (entry) {
          entry.acked = true;
          clearTimeout(entry.ackTimer);
        }
        return;
      }
      if (d.type == "erga-pf-chunk") {
        const s = streams.get(id);
        if (!s || !(d.data instanceof ArrayBuffer)) return;
        resetIdle(id);
        try {
          s.ctrl.enqueue(new Uint8Array(d.data));
        } catch {}
        return;
      }
      if (d.type == "erga-pf-end") return endStream(id);
      if (d.type == "erga-pf-err") return endStream(id, "stream-failed");
      const entry = pending.get(id);
      if (!entry) return;
      clearTimeout(entry.ackTimer);
      clearTimeout(entry.doneTimer);
      pending.delete(id);
      if (d.type == "erga-pf-head") {
        const stream = new ReadableStream<Uint8Array>({
          start(ctrl) {
            streams.set(id, { port, ctrl, timer: 0 as unknown as ReturnType<typeof setTimeout> });
            resetIdle(id);
          },
          pull() {
            send(port, { type: "erga-pf-pull", id });
          },
          cancel() {
            const s = streams.get(id);
            if (s) {
              clearTimeout(s.timer);
              streams.delete(id);
            }
            send(port, { type: "erga-pf-cancel", id });
          },
        });
        entry.resolve({ ...d, stream });
        return;
      }
      entry.resolve(d);
    };
    if (clientId) askedAt.delete(clientId);
    askedAt.delete("");
    for (const fn of waiters.splice(0)) fn();
  }

  async function askWindows(): Promise<number> {
    const all = await sw.clients.matchAll({ type: "window", includeUncontrolled: false });
    for (const c of all) c.postMessage({ type: "erga-pf-need-port" });
    return all.length;
  }

  async function requestPort(clientId: string): Promise<MessagePort | null> {
    const existing = portOf(clientId);
    if (existing) return existing;
    const key = clientId || "";
    const now = Date.now();
    if (now - (askedAt.get(key) ?? 0) > 400) {
      askedAt.set(key, now);
      const target = clientId ? await sw.clients.get(clientId) : undefined;
      if (target) target.postMessage({ type: "erga-pf-need-port" });
      else if (!(await askWindows())) return null;
    }
    const ready = portOf(clientId);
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
    return portOf(clientId) || null;
  }

  function askPort(port: MessagePort, req: Request, url: URL): Promise<PortReply> {
    const id = ++seq;
    return new Promise((resolve, reject) => {
      const ackTimer = setTimeout(() => {
        if (!pending.get(id)?.acked) dropPort(port, "port-dead");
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

  async function fetchLoader(): Promise<Response> {
    const cached = () => caches.match(LOADER, { cacheName: LOADER_CACHE }).catch(() => undefined);
    if (!navigator.onLine) {
      const hit = await cached();
      if (hit) return hit;
    }
    try {
      const r = await fetch(LOADER);
      if (r.ok) {
        const clone = r.clone();
        void caches
          .open(LOADER_CACHE)
          .then((c) => c.put(LOADER, clone))
          .catch(() => {});
        return r;
      }
    } catch {}
    return (await cached()) ?? plain(503, "Document viewer connection unavailable.");
  }

  async function handleSameOrigin(e: SwEvent, url: URL): Promise<Response> {
    const nav = e.request.mode == "navigate";
    const runtime = /^\/_?erga\//.test(url.pathname);
    for (let attempt = 0; attempt < 2; attempt++) {
      const port = await requestPort(e.clientId);
      if (!port) {
        if (nav) return fetchLoader();
        if (runtime) return fetch(e.request).catch(() => Response.error());
        return plain(503, "Document viewer connection unavailable.");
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
        if (noBody && reply.stream) void reply.stream.cancel().catch(() => {});
        return new Response(noBody ? null : (reply.stream ?? reply.body ?? null), {
          status,
          statusText: reply.statusText ?? "",
          headers,
        });
      } catch (why) {
        if ((why == "port-closed" || why == "port-dead" || why == "port-replaced") && attempt == 0) continue;
        return nav ? fetchLoader() : plain(502, "Document fetch failed.");
      }
    }
    return nav ? fetchLoader() : plain(502, "Document fetch failed.");
  }

  sw.addEventListener("install", (e) => {
    e.waitUntil(
      fetch(LOADER)
        .then((r) => (r.ok ? caches.open(LOADER_CACHE).then((c) => c.put(LOADER, r)) : undefined))
        .catch(() => {})
    );
    void sw.skipWaiting();
  });

  sw.addEventListener("activate", (e) => e.waitUntil(sw.clients.claim().then(askWindows)));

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
      void caches.delete(LOADER_CACHE).catch(() => {});
    }
  });

  sw.addEventListener("fetch", (e) => {
    const req = e.request;
    if (req.cache == "only-if-cached" && req.mode != "same-origin") return;
    const u = new URL(req.url);
    if (u.origin != location.origin) {
      if (req.mode == "navigate") return;
      e.respondWith(fetch(req, { credentials: "omit" }));
      return;
    }
    if (/^\/erga-(sw\.js|loader|clear|warm)$/.test(u.pathname)) return;
    if (req.headers.get("service-worker") == "script") {
      e.respondWith(new Response("A document's page can't register a service worker.", { status: 403 }));
      return;
    }
    if (req.mode == "navigate" && req.destination == "document") return;
    if (req.mode == "navigate" && !latestPort && ports.size == 0) {
      e.respondWith(fetchLoader());
      return;
    }
    e.respondWith(handleSameOrigin(e, u));
  });
}
