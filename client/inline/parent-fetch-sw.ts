// Erga's parent-fetch service worker, served at /erga-sw.js on a document's pages origin when parent_fetch_frames is
// enabled (server/pages/worker.ts). Holds no cookies, no credentials, and no document bytes: caches only the public
// /erga-loader HTML (LOADER_CACHE) so cold offline reloads still bootstrap a port to the app-origin viewer shell.
// Every same-origin document file and Erga runtime asset (/_erga/*, /erga/*) is relayed over a MessageChannel port
// (single-shot for small files, chunked streaming with backpressure and cancel for large files, preserving Range/206).
// Cross-origin requests go straight to the network without credentials.

import { LOADER_CACHE } from "../../shared/offline";

interface SwClient {
  readonly id: string;
  readonly url?: string;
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
  resultingClientId?: string;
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
const PF = "erga-pf-";

export default function parentFetchWorker(): void {
  const sw = self as unknown as SwScope;
  const ports = new Map<string, MessagePort>();
  const scopes = new Map<MessagePort, string>();
  const fresh = new Map<string, MessagePort>();
  const pending = new Map<
    number,
    {
      p: MessagePort;
      k: boolean;
      r: (v: PortReply) => void;
      j: (w: string) => void;
      a: ReturnType<typeof setTimeout>;
      d: ReturnType<typeof setTimeout>;
    }
  >();
  const streams = new Map<number, { p: MessagePort; c: ReadableStreamDefaultController<Uint8Array>; t: ReturnType<typeof setTimeout> }>();
  let seq = 0;
  let waiters: (() => void)[] = [];
  const askedAt = new Map<string, number>();

  const send = (port: MessagePort, msg: unknown) => {
    try {
      port.postMessage(msg);
    } catch {}
  };
  const plain = (status: number, body = "Viewer unavailable.") =>
    new Response(body, { status, headers: { "content-type": "text/plain", "cache-control": "no-store" } });
  const isErga = (p: string) => /^\/_?erga\//.test(p);
  const scopeOf = (p: string): string => {
    if (isErga(p)) return "";
    const m = /^(\/_home|\/[^/]+\/[^/]+)(\/|$)/.exec(p);
    return m ? `${m[1].toLowerCase()}/` : "";
  };
  const takePending = (id: number) => {
    const e = pending.get(id);
    if (e) {
      clearTimeout(e.a);
      clearTimeout(e.d);
      pending.delete(id);
    }
    return e;
  };
  const clientScope = (c?: SwClient | null): string => (c?.url ? scopeOf(new URL(c.url).pathname) : "");
  const portOf = (cid: string, scope: string, nav: boolean): MessagePort | null => {
    const p = cid ? ports.get(cid) : undefined;
    if (p) {
      const ps = scopes.get(p) ?? "";
      return !scope || !ps || ps == scope ? p : null;
    }
    return nav && scope ? (fresh.get(scope) ?? null) : null;
  };

  function endStream(id: number, err?: string): void {
    const s = streams.get(id);
    if (!s) return;
    clearTimeout(s.t);
    streams.delete(id);
    try {
      if (err) s.c.error(new Error(err));
      else s.c.close();
    } catch {}
  }

  function resetIdle(id: number): void {
    const s = streams.get(id);
    if (!s) return;
    clearTimeout(s.t);
    s.t = setTimeout(() => {
      send(s.p, { type: `${PF}cancel`, id });
      endStream(id, "timeout");
    }, 60_000);
  }

  function dropPort(port: MessagePort, notify = true): void {
    const s = scopes.get(port);
    if (s && fresh.get(s) == port) fresh.delete(s);
    scopes.delete(port);
    for (const [cid, p] of ports) if (p == port) ports.delete(cid);
    if (notify) send(port, { type: `${PF}bye` });
    try {
      port.onmessage = null;
      port.close();
    } catch {}
    for (const [id, e] of pending) if (e.p == port) takePending(id)?.j("dead");
    for (const [id, s] of [...streams]) if (s.p == port) endStream(id, "dead");
  }

  function bindPort(port: MessagePort, client?: SwClient | null): void {
    const cid = client?.id;
    const scope = clientScope(client);
    if (cid) {
      const prev = ports.get(cid);
      if (prev && prev != port) dropPort(prev);
      ports.set(cid, port);
    }
    if (scope) {
      scopes.set(port, scope);
      fresh.set(scope, port);
    }
    port.onmessage = (ev: MessageEvent<PortReply>) => {
      const d = ev.data;
      if (!d) return;
      const kind = d.type?.startsWith(PF) ? d.type.slice(PF.length) : "";
      if (kind == "bye") return dropPort(port, false);
      const id = d.id;
      if (typeof id != "number") return;
      if (kind == "ack") {
        const e = pending.get(id);
        if (e) {
          e.k = true;
          clearTimeout(e.a);
        }
        return;
      }
      if (kind == "chunk") {
        const s = streams.get(id);
        if (!s || !(d.data instanceof ArrayBuffer)) return;
        resetIdle(id);
        try {
          s.c.enqueue(new Uint8Array(d.data));
        } catch {}
        return;
      }
      if (kind == "end") return endStream(id);
      if (kind == "err") return endStream(id, "err");
      const e = takePending(id);
      if (!e) return;
      if (kind == "head") {
        const stream = new ReadableStream<Uint8Array>({
          start(c) {
            streams.set(id, { p: port, c, t: 0 as unknown as ReturnType<typeof setTimeout> });
            resetIdle(id);
          },
          pull() {
            send(port, { type: `${PF}pull`, id });
          },
          cancel() {
            const s = streams.get(id);
            if (s) clearTimeout(s.t);
            streams.delete(id);
            send(port, { type: `${PF}cancel`, id });
          },
        });
        e.r({ ...d, stream });
        return;
      }
      e.r(d);
    };
    if (cid) askedAt.delete(cid);
    if (scope) askedAt.delete(scope);
    for (const fn of waiters.splice(0)) fn();
  }

  const needMsg = { type: `${PF}need-port` };

  async function askWindows(scope = ""): Promise<number> {
    const all = await sw.clients.matchAll({ type: "window" });
    let n = 0;
    for (const c of all) {
      if (scope && clientScope(c) != scope) continue;
      c.postMessage(needMsg);
      n++;
    }
    return n;
  }

  async function requestPort(clientId: string, scope: string, nav: boolean): Promise<MessagePort | "forbidden" | null> {
    let p = portOf(clientId, scope, nav);
    if (p) return p;
    const bound = clientId ? ports.get(clientId) : undefined;
    if (bound && scope && scopes.get(bound) && scopes.get(bound) != scope) return "forbidden";
    const target = clientId ? await sw.clients.get(clientId) : undefined;
    const winScope = clientScope(target);
    if (!nav && scope && winScope && scope != winScope) return "forbidden";
    const effScope = scope || winScope;
    const find = () => {
      const hit = portOf(clientId, effScope, true);
      if (hit && !nav && clientId) ports.set(clientId, hit);
      return hit;
    };
    if ((p = find())) return p;
    const key = clientId || effScope;
    const now = Date.now();
    if (now - (askedAt.get(key) ?? 0) > 400) {
      askedAt.set(key, now);
      if (target) target.postMessage(needMsg);
      else if (!effScope || !(await askWindows(effScope))) return null;
    }
    if ((p = find())) return p;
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
    return find();
  }

  function askPort(port: MessagePort, req: Request, url: URL): Promise<PortReply> {
    const id = ++seq;
    return new Promise((r, j) => {
      const a = setTimeout(() => {
        if (!pending.get(id)?.k) dropPort(port);
      }, 2500);
      const d = setTimeout(() => {
        if (!pending.delete(id)) return;
        clearTimeout(a);
        j("timeout");
      }, 30_000);
      pending.set(id, { p: port, k: false, r, j, a, d });
      try {
        port.postMessage({
          type: `${PF}fetch`,
          id,
          path: url.pathname,
          search: url.search,
          method: req.method,
          range: req.headers.get("range"),
          navigate: req.mode == "navigate",
          pageHeader: req.headers.get("x-erga-page") == "1",
        });
      } catch {
        dropPort(port);
      }
    });
  }

  const cacheLoader = (r: Response) =>
    r.ok
      ? caches
          .open(LOADER_CACHE)
          .then((c) => c.put(LOADER, r.clone()))
          .catch(() => {})
      : Promise.resolve();

  async function fetchLoader(): Promise<Response> {
    const cached = () => caches.match(LOADER, { cacheName: LOADER_CACHE }).catch(() => undefined);
    const hit = await cached();
    if (hit) {
      if (navigator.onLine)
        void fetch(LOADER)
          .then(cacheLoader)
          .catch(() => {});
      return hit;
    }
    try {
      const r = await fetch(LOADER);
      if (r.ok) {
        void cacheLoader(r);
        return r;
      }
    } catch {}
    return plain(503);
  }

  async function handleSameOrigin(e: SwEvent, url: URL): Promise<Response> {
    const nav = e.request.mode == "navigate";
    const runtime = isErga(url.pathname);
    const scope = scopeOf(url.pathname);
    for (let attempt = 0; attempt < 2; attempt++) {
      const port = await requestPort(e.clientId, scope, nav);
      if (port == "forbidden") return plain(403, "Forbidden");
      if (!port) {
        if (nav) return fetchLoader();
        if (runtime) return fetch(e.request).catch(() => Response.error());
        return plain(503);
      }
      if (nav) {
        if (scope && fresh.get(scope) == port) fresh.delete(scope);
        if (e.resultingClientId) ports.set(e.resultingClientId, port);
      }
      try {
        const reply = await askPort(port, e.request, url);
        if (reply.redirect) return Response.redirect(new URL(reply.redirect, e.request.url).href, 302);
        const headers = new Headers();
        for (const [k, v] of reply.headers ?? []) {
          try {
            headers.append(k, v);
          } catch {}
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
        if (why != "dead" || attempt) break;
      }
    }
    return nav ? fetchLoader() : plain(502, "Fetch failed.");
  }

  sw.addEventListener("install", (e) => {
    e.waitUntil(
      fetch(LOADER)
        .then(cacheLoader)
        .catch(() => {})
    );
    void sw.skipWaiting();
  });

  sw.addEventListener("activate", (e) => e.waitUntil(sw.clients.claim().then(() => askWindows())));

  sw.addEventListener("message", (e) => {
    if (e.data?.type == `${PF}port` && e.ports?.[0]) {
      bindPort(e.ports[0], e.source);
      if (e.ports[1]) e.ports[1].postMessage("ok");
      return;
    }
    if (e.data?.type == `${PF}clear`) {
      askedAt.clear();
      for (const p of new Set<MessagePort>([...ports.values(), ...scopes.keys()])) dropPort(p);
      void caches.delete(LOADER_CACHE).catch(() => {});
    }
  });

  sw.addEventListener("fetch", (e) => {
    const req = e.request;
    if (req.cache == "only-if-cached" && req.mode != "same-origin") return;
    const u = new URL(req.url);
    if (!/^https?:$/.test(u.protocol)) return;
    if (u.origin != location.origin) {
      if (req.mode == "navigate") return;
      // Refuse credentialed cross-origin CORS fetches outright; send all other cross-origin requests with credentials: omit,
      // unwrapping redirected non-opaque responses so Firefox SW FetchEvent does not hang on 302s.
      e.respondWith(
        req.mode == "cors" && req.credentials == "include"
          ? Response.error()
          : fetch(req, { credentials: "omit" }).then((r) =>
              r.redirected && r.type != "opaque"
                ? new Response(r.body, { status: r.status, statusText: r.statusText, headers: r.headers })
                : r
            )
      );
      return;
    }
    if (/^\/erga-(sw\.js|loader|clear|warm)$/.test(u.pathname)) return;
    if (req.headers.get("service-worker")?.trim().toLowerCase() == "script") {
      e.respondWith(plain(403, "Forbidden"));
      return;
    }
    if (req.mode == "navigate" && req.destination == "document") return;
    if (req.mode == "navigate" && !portOf(e.clientId, scopeOf(u.pathname), true)) {
      e.respondWith(fetchLoader());
      return;
    }
    e.respondWith(handleSameOrigin(e, u));
  });
}
