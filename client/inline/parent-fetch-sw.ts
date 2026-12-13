// Erga's parent-fetch service worker, served at /erga-sw.js on every document's pages origin (server/pages/worker.ts).
// Holds no cookies, no credentials, and no document bytes: caches only the public /erga-loader HTML (LOADER_CACHE) so
// cold offline reloads still bootstrap a port to the app-origin viewer shell.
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
  addEventListener(type: "install" | "activate" | "fetch" | "message", listener: (event: SwEvent) => void): void;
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
  respondWith(response: Promise<Response> | Response): void;
  waitUntil(promise: Promise<unknown>): void;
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
interface PendingRequest {
  port: MessagePort;
  acked: boolean;
  resolve: (reply: PortReply) => void;
  reject: (reason: string) => void;
  ackTimer: ReturnType<typeof setTimeout>;
  deadline: ReturnType<typeof setTimeout>;
}
interface ActiveStream {
  port: MessagePort;
  controller: ReadableStreamDefaultController<Uint8Array>;
  idleTimer: ReturnType<typeof setTimeout>;
}

const LOADER_PATH = "/erga-loader";
const MSG_PREFIX = "erga-pf-";
const NEED_PORT_MSG = { type: `${MSG_PREFIX}need-port` };
/** Between two asks for a port, and how long a port has for its ack. */
const ROUND_MS = 2500;
/** How long a page's file waits: for its page's port, and then for its answer. */
const PAGE_FILE_MS = 30_000;
/** The status text of a page's file that no port came for: the browser's console shows it with the 503. */
const NO_PORT = "No port from the viewer";

export default function parentFetchWorker(): void {
  const sw = self as unknown as SwScope;
  const ports = new Map<string, MessagePort>();
  const scopes = new Map<MessagePort, string>();
  const freshPorts = new Map<string, MessagePort>();
  const pending = new Map<number, PendingRequest>();
  const streams = new Map<number, ActiveStream>();
  let nextRequestId = 0;
  let loaderFresh = false;
  let waiters: (() => void)[] = [];
  const askedAt = new Map<string, number>();
  const ignore = () => {};

  const send = (port: MessagePort, msg: unknown) => {
    try {
      port.postMessage(msg);
    } catch {}
  };
  const plain = (status: number, body = "Viewer unavailable.", statusText = "") =>
    new Response(body, { status, statusText, headers: { "content-type": "text/plain", "cache-control": "no-store" } });
  const isErgaAsset = (pathname: string) => /^\/_?erga\//.test(pathname);
  const scopeOf = (pathname: string): string => {
    if (isErgaAsset(pathname)) return "";
    const match = /^(\/_home|\/[^/]+\/[^/]+)(\/|$)/.exec(pathname);
    return match ? `${match[1].toLowerCase()}/` : "";
  };
  const takePending = (id: number) => {
    const entry = pending.get(id);
    if (entry) {
      clearTimeout(entry.ackTimer);
      clearTimeout(entry.deadline);
      pending.delete(id);
    }
    return entry;
  };
  const clientScope = (client?: SwClient | null): string => (client?.url ? scopeOf(new URL(client.url).pathname) : "");
  const portOf = (clientId: string, scope: string, isNavigate: boolean): MessagePort | null => {
    const bound = clientId ? ports.get(clientId) : undefined;
    if (bound) {
      const portScope = scopes.get(bound) ?? "";
      return !scope || !portScope || portScope == scope ? bound : null;
    }
    return isNavigate && scope ? (freshPorts.get(scope) ?? null) : null;
  };

  function endStream(id: number, errorMessage?: string): void {
    const stream = streams.get(id);
    if (!stream) return;
    clearTimeout(stream.idleTimer);
    streams.delete(id);
    try {
      if (errorMessage) stream.controller.error(new Error(errorMessage));
      else stream.controller.close();
    } catch {}
  }

  function resetIdle(id: number): void {
    const stream = streams.get(id);
    if (!stream) return;
    clearTimeout(stream.idleTimer);
    stream.idleTimer = setTimeout(() => {
      send(stream.port, { type: `${MSG_PREFIX}cancel`, id });
      endStream(id, "timeout");
    }, 60_000);
  }

  function dropPort(port: MessagePort, notify = true): void {
    const scope = scopes.get(port);
    if (scope && freshPorts.get(scope) == port) freshPorts.delete(scope);
    scopes.delete(port);
    for (const [clientId, bound] of ports) if (bound == port) ports.delete(clientId);
    if (notify) send(port, { type: `${MSG_PREFIX}bye` });
    try {
      port.onmessage = null;
      port.close();
    } catch {}
    for (const [id, entry] of pending) if (entry.port == port) takePending(id)?.reject("dead");
    for (const [id, stream] of [...streams]) if (stream.port == port) endStream(id, "dead");
  }

  function bindPort(port: MessagePort, client?: SwClient | null): void {
    const clientId = client?.id;
    const scope = clientScope(client);
    if (clientId) {
      const prev = ports.get(clientId);
      if (prev && prev != port) dropPort(prev);
      ports.set(clientId, port);
    }
    if (scope) {
      scopes.set(port, scope);
      freshPorts.set(scope, port);
    }
    port.onmessage = (event: MessageEvent<PortReply>) => {
      const reply = event.data;
      if (!reply) return;
      const kind = reply.type?.startsWith(MSG_PREFIX) ? reply.type.slice(MSG_PREFIX.length) : "";
      if (kind == "bye") return dropPort(port, false);
      const id = reply.id;
      if (typeof id != "number") return;
      if (kind == "ack") {
        const entry = pending.get(id);
        if (entry) {
          entry.acked = true;
          clearTimeout(entry.ackTimer);
        }
        return;
      }
      if (kind == "chunk") {
        const stream = streams.get(id);
        if (!stream || !(reply.data instanceof ArrayBuffer)) return;
        resetIdle(id);
        try {
          stream.controller.enqueue(new Uint8Array(reply.data));
        } catch {}
        return;
      }
      if (kind == "end" || kind == "err") return endStream(id, kind == "err" ? "err" : undefined);
      const entry = takePending(id);
      if (!entry) return;
      if (kind == "head") {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            streams.set(id, { port, controller, idleTimer: 0 as unknown as ReturnType<typeof setTimeout> });
            resetIdle(id);
          },
          pull() {
            send(port, { type: `${MSG_PREFIX}pull`, id });
          },
          cancel() {
            const active = streams.get(id);
            if (active) clearTimeout(active.idleTimer);
            streams.delete(id);
            send(port, { type: `${MSG_PREFIX}cancel`, id });
          },
        });
        entry.resolve({ ...reply, stream });
        return;
      }
      entry.resolve(reply);
    };
    if (clientId) askedAt.delete(clientId);
    if (scope) askedAt.delete(scope);
    for (const wake of waiters.splice(0)) wake();
  }

  async function askWindows(scope = ""): Promise<number> {
    let notified = 0;
    for (const client of await sw.clients.matchAll({ type: "window" })) {
      if (!scope || clientScope(client) == scope) {
        client.postMessage(NEED_PORT_MSG);
        notified++;
      }
    }
    return notified;
  }

  /**
   * The port for a request. With none, the request's page is asked for one (at most once in 400 ms), and the request
   * waits for it. A page's own file (`pageFile`: its client lives) waits as long as its answer may take, 30 s, and its
   * page is asked again each 2.5 s (the page drops an ask that comes within 150 ms of its last one): the worker forgets
   * every port when the browser stops it (30 s with no request, a release), and the page's tab hands over a new one
   * only when it is free. A tab busy for 3 s had every file of the page refused after 2.5 s: the page's script, and
   * each file that it fetched (Pete's plans-app.js, 2026-12-13). Anything else waits 2.5 s: a navigation gets the
   * loader, which brings a port, and Erga's own file the network.
   */
  async function requestPort(
    clientId: string,
    scope: string,
    isNavigate: boolean,
    pageFile: boolean
  ): Promise<MessagePort | "forbidden" | null> {
    let port = portOf(clientId, scope, isNavigate);
    if (port) return port;
    const bound = clientId ? ports.get(clientId) : undefined;
    if (bound && scope && scopes.get(bound) && scopes.get(bound) != scope) return "forbidden";
    const target = clientId ? await sw.clients.get(clientId) : undefined;
    const windowScope = clientScope(target);
    if (!isNavigate && scope && windowScope && scope != windowScope) return "forbidden";
    const effectiveScope = scope || windowScope;
    const findPort = () => {
      const hit = portOf(clientId, effectiveScope, true);
      if (hit && !isNavigate && clientId) ports.set(clientId, hit);
      return hit;
    };
    const key = clientId || effectiveScope;
    const until = Date.now() + (target && pageFile ? PAGE_FILE_MS : ROUND_MS);
    for (;;) {
      if ((port = findPort())) return port;
      const now = Date.now();
      if (now >= until) return null;
      if (now - (askedAt.get(key) ?? 0) > 400) {
        askedAt.set(key, now);
        if (target) target.postMessage(NEED_PORT_MSG);
        else if (!effectiveScope || !(await askWindows(effectiveScope))) return null;
        if ((port = findPort())) return port;
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(
          () => {
            waiters = waiters.filter((waiter) => waiter != wake);
            resolve();
          },
          // (Until the next ask is due: another page's port wakes this wait too.)
          Math.min(ROUND_MS - (Date.now() - (askedAt.get(key) ?? 0)), until - now)
        );
        const wake = () => {
          clearTimeout(timer);
          resolve();
        };
        waiters.push(wake);
      });
    }
  }

  /**
   * The request on the port, answered. No ack in 2.5 s: a navigation's port (maybe another tab's, gone) is dropped, and
   * the request goes again on another. A page's own file (`page`: its client) keeps its port, whose tab may only be busy
   * (the editor's tab of a 21 MB document took longer as the page loaded again after a save, and the page's script
   * failed to load: Pete's plans-app.js, 2026-12-12): the page is asked for a port of its own, which takes the old one's
   * place (bindPort) if it comes first.
   */
  function askPort(port: MessagePort, request: Request, url: URL, page: string): Promise<PortReply> {
    const id = ++nextRequestId;
    return new Promise((resolve, reject) => {
      const ackTimer = setTimeout(() => {
        if (pending.get(id)?.acked) return;
        if (!page) return dropPort(port);
        void sw.clients.get(page).then((c) => c?.postMessage(NEED_PORT_MSG), ignore);
      }, ROUND_MS);
      const deadline = setTimeout(() => {
        if (!pending.delete(id)) return;
        clearTimeout(ackTimer);
        reject("timeout");
      }, PAGE_FILE_MS);
      pending.set(id, { port, acked: false, resolve, reject, ackTimer, deadline });
      try {
        port.postMessage({
          type: `${MSG_PREFIX}fetch`,
          id,
          path: url.pathname,
          search: url.search,
          method: request.method,
          range: request.headers.get("range"),
          navigate: request.mode == "navigate",
          pageHeader: request.headers.get("x-erga-page") == "1",
          bypass: request.cache == "no-store" || request.cache == "reload" || request.cache == "no-cache",
        });
      } catch {
        dropPort(port);
      }
    });
  }

  const cacheLoader = (response: Response) =>
    response.ok
      ? caches
          .open(LOADER_CACHE)
          .then((cache) => cache.put(LOADER_PATH, response.clone()))
          .then(() => {
            loaderFresh = true;
          })
          .catch(ignore)
      : Promise.resolve();

  async function fetchLoader(): Promise<Response> {
    const cached = await caches.match(LOADER_PATH, { cacheName: LOADER_CACHE }).catch(() => null);
    if (cached) {
      if (!loaderFresh && navigator.onLine) void fetch(LOADER_PATH).then(cacheLoader).catch(ignore);
      return cached;
    }
    try {
      const response = await fetch(LOADER_PATH);
      if (response.ok) {
        void cacheLoader(response);
        return response;
      }
    } catch {}
    return plain(503);
  }

  async function handleSameOrigin(event: SwEvent, url: URL): Promise<Response> {
    const request = event.request;
    const isNavigate = request.mode == "navigate";
    const isRuntime = isErgaAsset(url.pathname);
    const scope = scopeOf(url.pathname);
    for (let attempt = 0; ; attempt++) {
      const port = await requestPort(event.clientId, scope, isNavigate, !isNavigate && !isRuntime);
      if (port == "forbidden") return plain(403, "Forbidden");
      if (!port)
        return isNavigate ? fetchLoader() : isRuntime ? fetch(request).catch(() => Response.error()) : plain(503, undefined, NO_PORT);
      if (isNavigate) {
        if (scope && freshPorts.get(scope) == port) freshPorts.delete(scope);
        if (event.resultingClientId) ports.set(event.resultingClientId, port);
      }
      try {
        const reply = await askPort(port, request, url, isNavigate ? "" : event.clientId);
        if (reply.redirect) return Response.redirect(new URL(reply.redirect, request.url).href, 302);
        const headers = new Headers();
        for (const [name, value] of reply.headers ?? []) {
          try {
            headers.append(name, value);
          } catch {}
        }
        const status = typeof reply.status == "number" ? reply.status : 502;
        const noBody = request.method == "HEAD" || status == 204 || status == 304;
        if (noBody && reply.stream) void reply.stream.cancel().catch(ignore);
        return new Response(noBody ? null : (reply.stream ?? reply.body ?? null), {
          status,
          statusText: reply.statusText ?? "",
          headers,
        });
      } catch (reason) {
        // Its port went ("dead"): the request goes again, one time. A page's file then goes again on each port that
        // took the dead one's place: a tab that is busy again as it hands over a port gives no ack on it, the page is
        // asked for the next port, and that one takes its place (a tab busy in bursts of 2.7 s: 502 for 200 files).
        if (reason != "dead" || (attempt && (isNavigate || !portOf(event.clientId, scope, false)))) break;
      }
    }
    return isNavigate ? fetchLoader() : plain(502, "Fetch failed.");
  }

  sw.addEventListener("install", (event) => {
    event.waitUntil(fetch(LOADER_PATH).then(cacheLoader).catch(ignore));
    void sw.skipWaiting();
  });

  sw.addEventListener("activate", (event) => event.waitUntil(sw.clients.claim().then(() => askWindows())));

  sw.addEventListener("message", (event) => {
    if (event.data?.type == `${MSG_PREFIX}port` && event.ports?.[0]) {
      bindPort(event.ports[0], event.source);
      event.ports[1]?.postMessage("ok");
      return;
    }
    if (event.data?.type == `${MSG_PREFIX}clear`) {
      loaderFresh = false;
      askedAt.clear();
      for (const port of new Set<MessagePort>([...ports.values(), ...scopes.keys()])) dropPort(port);
      void caches.delete(LOADER_CACHE).catch(ignore);
    }
  });

  sw.addEventListener("fetch", (event) => {
    const request = event.request;
    if (request.cache == "only-if-cached" && request.mode != "same-origin") return;
    const url = new URL(request.url);
    if (!/^https?:$/.test(url.protocol)) return;
    if (url.origin != location.origin) {
      if (request.mode == "navigate") return;
      // Refuse credentialed cross-origin CORS fetches outright; send all other cross-origin requests with credentials: omit,
      // unwrapping redirected non-opaque responses so Firefox SW FetchEvent does not hang on 302s.
      event.respondWith(
        request.mode == "cors" && request.credentials == "include"
          ? Response.error()
          : fetch(request, { credentials: "omit" }).then((response) =>
              response.redirected && response.type != "opaque"
                ? new Response(response.body, {
                    status: response.status,
                    statusText: response.statusText,
                    headers: response.headers,
                  })
                : response
            )
      );
      return;
    }
    if (/^\/erga-(sw\.js|loader|clear)$/.test(url.pathname)) return;
    if (request.headers.get("service-worker")?.trim().toLowerCase() == "script") return event.respondWith(plain(403, "Forbidden"));
    if (request.mode == "navigate") {
      if (request.destination == "document") return;
      if (!portOf(event.clientId, scopeOf(url.pathname), true)) return event.respondWith(fetchLoader());
    }
    event.respondWith(handleSameOrigin(event, url));
  });
}
