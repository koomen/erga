// Oracle (Part 1: harness + isolation/cache law) for client/inline/parent-fetch-sw.ts.
// Imported by dev/oracles/client/parent-fetch-offline-laws.ts.

import { Arbitrary, Schema } from "effect";
import parentFetchWorker from "../../../client/inline/parent-fetch-sw.ts";
import { LOADER_CACHE } from "../../../shared/offline.ts";
import { defineOracle, differs, pass, violation } from "../index.ts";

export const PAGES = "https://pages.example.net";
export const FOREIGN = "https://foreign.example.org";
export const LOADER_PATH = "/erga-loader";
export const BASE_NOW = 1_780_000_000_000;
export const ENC = new TextEncoder();
export const DEC = new TextDecoder();

export async function settleMicro(n = 32): Promise<void> {
  for (let i = 0; i < n; i++) await Promise.resolve();
}

const PENDING = Symbol("pending");
export async function settled<T>(p: Promise<T> | T, label: string, ticks = 48): Promise<T> {
  let val: T | typeof PENDING = PENDING;
  let err: unknown = PENDING;
  Promise.resolve(p).then(
    (v) => {
      val = v;
    },
    (e) => {
      err = e;
    }
  );
  await settleMicro(ticks);
  if (err !== PENDING) throw err;
  if (val === PENDING) throw new Error(`${label}: never settled`);
  return val;
}

export function checkEq(bad: string[], label: string, actual: unknown, expected: unknown): void {
  if (JSON.stringify(actual) != JSON.stringify(expected)) {
    bad.push(`${label}: got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
  }
}

export interface FakePort {
  readonly id: string;
  readonly sent: unknown[];
  closed: boolean;
  throwOnSend: boolean;
  onmessage: ((ev: MessageEvent) => void) | null;
  onSent?: (msg: unknown) => void;
  postMessage(msg: unknown): void;
  close(): void;
  deliver(data: unknown): void;
}

export function makeFakePort(id: string, onSent?: (msg: unknown) => void): FakePort {
  return {
    id,
    sent: [],
    closed: false,
    throwOnSend: false,
    onmessage: null,
    onSent,
    postMessage(msg: unknown) {
      if (this.throwOnSend) throw new Error("port closed");
      this.sent.push(msg);
      this.onSent?.(msg);
    },
    close() {
      this.closed = true;
    },
    deliver(data: unknown) {
      this.onmessage?.({ data } as MessageEvent);
    },
  };
}

export interface FakeClient {
  readonly id: string;
  url?: string;
  readonly posted: unknown[];
}

export interface FakeFetchInput {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  mode?: string;
  destination?: string;
  cache?: string;
  credentials?: string;
  clientId?: string;
  resultingClientId?: string;
}

export function mountParentFetchSw(
  opts: { onLine?: boolean; clients?: FakeClient[]; fetcher?: (req: Request, init?: RequestInit) => Promise<Response> } = {}
) {
  const globalKeys = ["self", "location", "fetch", "caches", "navigator", "setTimeout", "clearTimeout"] as const;
  const saved = Object.fromEntries(globalKeys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  const origDateNow = Date.now;
  let now = BASE_NOW;
  let timerSeq = 0;
  const timers = new Map<number, { due: number; fn: () => void }>();
  const fakeSetTimeout = ((fn: () => void, ms = 0) => {
    const id = ++timerSeq;
    timers.set(id, { due: now + Math.max(0, Number(ms) || 0), fn });
    return id as unknown as ReturnType<typeof setTimeout>;
  }) as typeof setTimeout;
  const fakeClearTimeout = ((id: ReturnType<typeof setTimeout>) => {
    timers.delete(id as unknown as number);
  }) as typeof clearTimeout;

  const listeners = new Map<string, ((e: unknown) => void)[]>();
  const store = new Map<string, Map<string, Response>>();
  const clients: FakeClient[] = opts.clients ?? [];
  const netFetches: { url: string; credentials?: string }[] = [];
  const matchAllOpts: unknown[] = [];
  let online = opts.onLine ?? true;
  let skipWaitingCalls = 0;
  let claimCalls = 0;
  let fetcher = opts.fetcher ?? (async (req: Request) => new Response(`net:${new URL(req.url).pathname}`, { status: 200 }));

  const swSelf = {
    addEventListener(type: string, fn: (e: unknown) => void) {
      let arr = listeners.get(type);
      if (!arr) listeners.set(type, (arr = []));
      arr.push(fn);
    },
    skipWaiting: async () => {
      skipWaitingCalls++;
    },
    clients: {
      claim: async () => {
        claimCalls++;
      },
      get: async (id: string) => {
        const c = clients.find((x) => x.id == id);
        return c ? { id: c.id, url: c.url, postMessage: (m: unknown) => c.posted.push(m) } : undefined;
      },
      matchAll: async (o?: unknown) => {
        matchAllOpts.push(o);
        return clients.map((c) => ({ id: c.id, url: c.url, postMessage: (m: unknown) => c.posted.push(m) }));
      },
    },
  };

  Object.defineProperty(globalThis, "self", { value: swSelf, configurable: true, writable: true });
  Object.defineProperty(globalThis, "location", { value: new URL(PAGES), configurable: true, writable: true });
  Object.defineProperty(globalThis, "setTimeout", { value: fakeSetTimeout, configurable: true, writable: true });
  Object.defineProperty(globalThis, "clearTimeout", { value: fakeClearTimeout, configurable: true, writable: true });
  Date.now = () => now;
  Object.defineProperty(globalThis, "fetch", {
    value: (input: RequestInfo | URL, init?: RequestInit) => {
      const req =
        typeof input == "object" && input != null && "url" in input && !(input instanceof URL)
          ? (input as Request)
          : new Request(new URL(String(input), PAGES), init);
      netFetches.push({ url: req.url, credentials: init?.credentials });
      return fetcher(req, init);
    },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "caches", {
    value: {
      open: async (name: string) => {
        let m = store.get(name);
        if (!m) store.set(name, (m = new Map()));
        return {
          put: async (k: string | Request, res: Response) => {
            m!.set(typeof k == "string" ? new URL(k, PAGES).href : k.url, res.clone());
          },
          match: async (k: string | Request) => m!.get(typeof k == "string" ? new URL(k, PAGES).href : k.url)?.clone(),
          keys: async () => [...m!.keys()].map((u) => new Request(u)),
          delete: async (k: string | Request) => m!.delete(typeof k == "string" ? new URL(k, PAGES).href : k.url),
        };
      },
      match: async (k: string | Request, o?: { cacheName?: string }) => {
        const u = typeof k == "string" ? new URL(k, PAGES).href : k.url;
        if (o?.cacheName) return store.get(o.cacheName)?.get(u)?.clone();
        for (const m of store.values()) {
          const hit = m.get(u);
          if (hit) return hit.clone();
        }
        return undefined;
      },
      delete: async (name: string) => store.delete(name),
    },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "navigator", {
    value: {
      get onLine() {
        return online;
      },
    },
    configurable: true,
    writable: true,
  });

  parentFetchWorker();

  return {
    store,
    clients,
    netFetches,
    matchAllOpts,
    get skipWaitingCalls() {
      return skipWaitingCalls;
    },
    get claimCalls() {
      return claimCalls;
    },
    setOnline: (v: boolean) => {
      online = v;
    },
    setFetcher: (fn: (req: Request, init?: RequestInit) => Promise<Response>) => {
      fetcher = fn;
    },
    advance: async (ms: number) => {
      const target = now + ms;
      for (let fired = 0; ; fired++) {
        if (fired > 500) throw new Error("virtual clock timer loop");
        let nextId = -1;
        let nextDue = Infinity;
        for (const [id, t] of timers) {
          if (t.due <= target && (t.due < nextDue || (t.due == nextDue && id < nextId))) {
            nextDue = t.due;
            nextId = id;
          }
        }
        if (nextId < 0) break;
        const entry = timers.get(nextId)!;
        timers.delete(nextId);
        now = entry.due;
        entry.fn();
        await settleMicro(16);
      }
      now = target;
      await settleMicro(16);
    },
    fire: async (type: "install" | "activate" | "message", extra: Record<string, unknown> = {}) => {
      const waited: Promise<unknown>[] = [];
      for (const fn of listeners.get(type) ?? []) fn({ ...extra, waitUntil: (p: Promise<unknown>) => waited.push(p) });
      await settled(Promise.all(waited), `fire:${type}`);
    },
    dispatchFetch: (req: FakeFetchInput) => {
      const fakeReq = {
        url: req.url,
        method: req.method ?? "GET",
        headers: new Headers(req.headers),
        mode: req.mode ?? "same-origin",
        destination: req.destination ?? "",
        cache: req.cache ?? "default",
        credentials: req.credentials ?? "same-origin",
      } as unknown as Request;
      let responded: Promise<Response> | Response | null = null;
      const waited: Promise<unknown>[] = [];
      for (const fn of listeners.get("fetch") ?? []) {
        fn({
          request: fakeReq,
          clientId: req.clientId ?? "",
          resultingClientId: req.resultingClientId ?? "",
          respondWith(p: Promise<Response> | Response) {
            responded = p;
          },
          waitUntil(p: Promise<unknown>) {
            waited.push(p);
          },
        });
      }
      return { responded: responded as Promise<Response> | Response | null, waited };
    },
    restore: () => {
      Date.now = origDateNow;
      for (const k of globalKeys) {
        const desc = saved[k];
        if (desc) Object.defineProperty(globalThis, k, desc);
        else delete (globalThis as Record<string, unknown>)[k];
      }
    },
  };
}

// ============================================================================
// Law 1: Cross-Origin Isolation, Document Scoping, LOADER_CACHE & Sign-Out Wipe
// ============================================================================

const DocScopePathSchema = Schema.Literals([
  "/ada/notes/style.css",
  "/ADA/Notes/app.js",
  "/bob/secret/data.json",
  "/_home/index.html",
  "/_erga/reader-abc.js",
  "/erga/erga.css",
  "/erga-sw.js",
  "/erga-loader",
  "/erga-clear",
  "/favicon.ico",
]);

const IsoOpSchema = Schema.Union([
  Schema.Struct({ t: Schema.Literal("install"), loaderOk: Schema.Boolean, loaderVersion: Schema.Literals(["v1", "v2"]) }),
  Schema.Struct({ t: Schema.Literal("activate") }),
  Schema.Struct({
    t: Schema.Literal("bindPort"),
    clientId: Schema.Literals(["c-ada", "c-bob", "c-home"]),
    clientUrl: Schema.Literals([`${PAGES}/ada/notes/`, `${PAGES}/BOB/Secret/`, `${PAGES}/_home/`]),
  }),
  Schema.Struct({
    t: Schema.Literal("sameOriginFetch"),
    path: DocScopePathSchema,
    mode: Schema.Literals(["same-origin", "navigate"]),
    destination: Schema.Literals(["", "iframe", "document"]),
    clientId: Schema.Literals(["", "c-ada", "c-bob", "c-unbound-ada"]),
    rogueSw: Schema.Literals(["none", "script", "ScriptSpaced", "worker"]),
    cache: Schema.Literals(["default", "only-if-cached"]),
  }),
  Schema.Struct({
    t: Schema.Literal("crossOriginFetch"),
    mode: Schema.Literals(["cors", "no-cors", "navigate"]),
    credentials: Schema.Literals(["include", "same-origin", "omit"]),
    redirected: Schema.Boolean,
    opaque: Schema.Boolean,
  }),
  Schema.Struct({ t: Schema.Literal("nonHttpFetch"), scheme: Schema.Literals(["data:text/plain,hi", "blob:https://pages.example.net/1"]) }),
  Schema.Struct({ t: Schema.Literal("setOnline"), online: Schema.Boolean }),
  Schema.Struct({ t: Schema.Literal("setLoaderNet"), ok: Schema.Boolean, version: Schema.Literals(["v1", "v2", "v3"]) }),
  Schema.Struct({ t: Schema.Literal("clear") }),
]);

const IsoHistorySchema = Schema.Struct({
  ops: Schema.Array(IsoOpSchema).check(Schema.isMinLength(1), Schema.isMaxLength(18)),
});
type IsoOp = typeof IsoOpSchema.Type;
type IsoHistory = typeof IsoHistorySchema.Type;

interface IsoStepOutcome {
  readonly idx: number;
  readonly kind: string;
  readonly intercepted: boolean;
  readonly status: number | "error" | null;
  readonly body: string | null;
  readonly routedViaPort: boolean;
  readonly netOmitCreds: boolean | null;
  readonly unwrappedRedirect: boolean | null;
  readonly loaderCached: string | null;
}

function isoStep(idx: number, kind: string, loaderCached: string | null, p: Partial<IsoStepOutcome> = {}): IsoStepOutcome {
  return {
    idx,
    kind,
    intercepted: false,
    status: null,
    body: null,
    routedViaPort: false,
    netOmitCreds: null,
    unwrappedRedirect: null,
    loaderCached,
    ...p,
  };
}

const specIsErga = (path: string) => path.startsWith("/_erga/") || path.startsWith("/erga/");
function specScopeOf(path: string): string {
  if (specIsErga(path)) return "";
  const segs = path.split("/");
  if (segs[1] == "_home") return "/_home/";
  if (segs.length >= 3 && segs[1] && segs[2]) return `/${segs[1].toLowerCase()}/${segs[2].toLowerCase()}/`;
  return "";
}

function runToyIsolation(plan: IsoHistory): IsoStepOutcome[] {
  let online = true;
  let loaderOk = true;
  let loaderVersion = "v1";
  let loaderCached: string | null = null;
  let loaderFresh = false;
  const clientPorts = new Map<string, { scope: string }>();
  const freshPorts = new Map<string, { scope: string }>();
  const windowUrls = new Map<string, string>([["c-unbound-ada", `${PAGES}/ada/notes/index.html`]]);

  const toyFetchLoader = (): { status: number; body: string } => {
    if (loaderCached != null) {
      const hit = loaderCached;
      if (!loaderFresh && online && loaderOk) {
        loaderCached = `loader:${loaderVersion}`;
        loaderFresh = true;
      }
      return { status: 200, body: hit };
    }
    if (online && loaderOk) {
      loaderCached = `loader:${loaderVersion}`;
      loaderFresh = true;
      return { status: 200, body: loaderCached };
    }
    return { status: 503, body: "Viewer unavailable." };
  };

  const out: IsoStepOutcome[] = [];
  for (let i = 0; i < plan.ops.length; i++) {
    const op = plan.ops[i]!;
    if (op.t == "setOnline") {
      online = op.online;
      out.push(isoStep(i, "setOnline", loaderCached));
    } else if (op.t == "setLoaderNet") {
      loaderOk = op.ok;
      loaderVersion = op.version;
      out.push(isoStep(i, "setLoaderNet", loaderCached));
    } else if (op.t == "install") {
      loaderOk = op.loaderOk;
      loaderVersion = op.loaderVersion;
      if (online && loaderOk) {
        loaderCached = `loader:${loaderVersion}`;
        loaderFresh = true;
      }
      out.push(isoStep(i, "install", loaderCached));
    } else if (op.t == "activate" || op.t == "nonHttpFetch") {
      out.push(isoStep(i, op.t == "activate" ? "activate" : "nonHttp", loaderCached));
    } else if (op.t == "bindPort") {
      const scope = specScopeOf(new URL(op.clientUrl).pathname);
      const p = { scope };
      // A client's second port drops its first one: the first port leaves every client that used it and its scope.
      const prev = clientPorts.get(op.clientId);
      if (prev) {
        if (prev.scope && freshPorts.get(prev.scope) == prev) freshPorts.delete(prev.scope);
        for (const [id, bound] of clientPorts) if (bound == prev) clientPorts.delete(id);
      }
      clientPorts.set(op.clientId, p);
      windowUrls.set(op.clientId, op.clientUrl);
      if (scope) freshPorts.set(scope, p);
      out.push(isoStep(i, "bindPort", loaderCached));
    } else if (op.t == "clear") {
      loaderFresh = false;
      loaderCached = null;
      clientPorts.clear();
      freshPorts.clear();
      out.push(isoStep(i, "clear", loaderCached));
    } else if (op.t == "crossOriginFetch") {
      if (op.mode == "navigate") out.push(isoStep(i, "crossOrigin", loaderCached));
      else if (op.mode == "cors" && op.credentials == "include") {
        out.push(isoStep(i, "crossOrigin", loaderCached, { intercepted: true, status: "error" }));
      } else {
        out.push(
          isoStep(i, "crossOrigin", loaderCached, {
            intercepted: true,
            status: 200,
            body: "foreign-body",
            netOmitCreds: true,
            unwrappedRedirect: op.redirected && !op.opaque,
          })
        );
      }
    } else {
      if (
        (op.cache == "only-if-cached" && op.mode != "same-origin") ||
        op.path == "/erga-sw.js" ||
        op.path == "/erga-loader" ||
        op.path == "/erga-clear"
      ) {
        out.push(isoStep(i, "sameOrigin", loaderCached));
        continue;
      }
      if (op.rogueSw == "script" || op.rogueSw == "ScriptSpaced") {
        out.push(isoStep(i, "sameOrigin", loaderCached, { intercepted: true, status: 403, body: "Forbidden" }));
        continue;
      }
      const nav = op.mode == "navigate";
      const scope = specScopeOf(op.path);
      const runtime = specIsErga(op.path);
      if (nav) {
        if (op.destination == "document") {
          out.push(isoStep(i, "sameOrigin", loaderCached));
          continue;
        }
        const bound = op.clientId ? clientPorts.get(op.clientId) : undefined;
        const navPort = bound
          ? !scope || !bound.scope || bound.scope == scope
            ? bound
            : null
          : scope
            ? (freshPorts.get(scope) ?? null)
            : null;
        if (!navPort) {
          const res = toyFetchLoader();
          out.push(isoStep(i, "sameOrigin", loaderCached, { intercepted: true, status: res.status, body: res.body }));
          continue;
        }
        if (scope && freshPorts.get(scope) == navPort) freshPorts.delete(scope);
        out.push(isoStep(i, "sameOrigin", loaderCached, { intercepted: true, status: 200, body: `port:${op.path}`, routedViaPort: true }));
        continue;
      }

      const bound = op.clientId ? clientPorts.get(op.clientId) : undefined;
      if (bound) {
        out.push(
          scope && bound.scope && bound.scope != scope
            ? isoStep(i, "sameOrigin", loaderCached, { intercepted: true, status: 403, body: "Forbidden" })
            : isoStep(i, "sameOrigin", loaderCached, { intercepted: true, status: 200, body: `port:${op.path}`, routedViaPort: true })
        );
        continue;
      }
      const winUrl = op.clientId ? windowUrls.get(op.clientId) : undefined;
      const winScope = winUrl ? specScopeOf(new URL(winUrl).pathname) : "";
      if (scope && winScope && scope != winScope) {
        out.push(isoStep(i, "sameOrigin", loaderCached, { intercepted: true, status: 403, body: "Forbidden" }));
        continue;
      }
      const effScope = scope || winScope;
      const freshHit = effScope ? freshPorts.get(effScope) : undefined;
      if (freshHit) {
        if (op.clientId) clientPorts.set(op.clientId, freshHit);
        out.push(isoStep(i, "sameOrigin", loaderCached, { intercepted: true, status: 200, body: `port:${op.path}`, routedViaPort: true }));
      } else if (runtime) {
        out.push(
          isoStep(i, "sameOrigin", loaderCached, {
            intercepted: true,
            status: online ? 200 : "error",
            body: online ? `net:${op.path}` : null,
          })
        );
      } else {
        out.push(isoStep(i, "sameOrigin", loaderCached, { intercepted: true, status: 503, body: "Viewer unavailable." }));
      }
    }
  }
  return out;
}

async function driveRealIsolation(plan: IsoHistory, observe: (cp: string, v: unknown) => void): Promise<void> {
  let online = true;
  let loaderOk = true;
  let loaderVersion = "v1";
  let crossSpec = { redirected: false, opaque: false };
  const clients: FakeClient[] = [{ id: "c-unbound-ada", url: `${PAGES}/ada/notes/index.html`, posted: [] }];

  const sw = mountParentFetchSw({
    onLine: true,
    clients,
    fetcher: async (req) => {
      const u = new URL(req.url);
      if (u.origin == FOREIGN) {
        const r = new Response("foreign-body", { status: 200, statusText: "OK", headers: { "x-cross": "1" } });
        if (crossSpec.redirected) Object.defineProperty(r, "redirected", { value: true, configurable: true });
        if (crossSpec.opaque) Object.defineProperty(r, "type", { value: "opaque", configurable: true });
        return r;
      }
      if (!online) throw new TypeError("offline");
      if (u.pathname == LOADER_PATH) {
        return loaderOk
          ? new Response(`loader:${loaderVersion}`, { status: 200, headers: { "content-type": "text/html" } })
          : new Response("err", { status: 500 });
      }
      return new Response(`net:${u.pathname}`, { status: 200 });
    },
  });

  const boundPorts: FakePort[] = [];
  const cachedLoader = async (): Promise<string | null> => {
    const hit = sw.store.get(LOADER_CACHE)?.get(`${PAGES}${LOADER_PATH}`);
    return hit ? await hit.clone().text() : null;
  };

  const out: IsoStepOutcome[] = [];
  try {
    for (let i = 0; i < plan.ops.length; i++) {
      const op = plan.ops[i]!;
      if (op.t == "setOnline") {
        online = op.online;
        sw.setOnline(op.online);
        out.push(isoStep(i, "setOnline", await cachedLoader()));
      } else if (op.t == "setLoaderNet") {
        loaderOk = op.ok;
        loaderVersion = op.version;
        out.push(isoStep(i, "setLoaderNet", await cachedLoader()));
      } else if (op.t == "install") {
        loaderOk = op.loaderOk;
        loaderVersion = op.loaderVersion;
        const beforeSkip = sw.skipWaitingCalls;
        await sw.fire("install");
        if (sw.skipWaitingCalls != beforeSkip + 1) throw new Error("install did not call skipWaiting()");
        out.push(isoStep(i, "install", await cachedLoader()));
      } else if (op.t == "activate") {
        const beforeClaim = sw.claimCalls;
        const beforePosts = clients.reduce((a, c) => a + c.posted.length, 0);
        await sw.fire("activate");
        if (sw.claimCalls != beforeClaim + 1) throw new Error("activate did not call clients.claim()");
        if (clients.reduce((a, c) => a + c.posted.length, 0) - beforePosts != clients.length) {
          throw new Error("activate did not notify all windows");
        }
        out.push(isoStep(i, "activate", await cachedLoader()));
      } else if (op.t == "bindPort") {
        let client = clients.find((c) => c.id == op.clientId);
        if (!client) clients.push((client = { id: op.clientId, url: op.clientUrl, posted: [] }));
        else client.url = op.clientUrl;
        const ackPort = makeFakePort(`ack-${i}`);
        const port = makeFakePort(`p-${i}`, (msg) => {
          const d = msg as { type?: string; id?: number; path?: string };
          if (d?.type == "erga-pf-fetch" && typeof d.id == "number") {
            port.deliver({
              type: "erga-pf-res",
              id: d.id,
              status: 200,
              statusText: "OK",
              headers: [],
              body: ENC.encode(`port:${d.path}`).buffer,
            });
          }
        });
        boundPorts.push(port);
        await sw.fire("message", {
          data: { type: "erga-pf-port" },
          source: { id: client.id, url: client.url, postMessage: (m: unknown) => client!.posted.push(m) },
          ports: [port, ackPort],
        });
        if (ackPort.sent[0] != "ok") throw new Error("erga-pf-port did not ack ok on ports[1]");
        out.push(isoStep(i, "bindPort", await cachedLoader()));
      } else if (op.t == "clear") {
        const liveBefore = boundPorts.filter((p) => !p.closed);
        await sw.fire("message", { data: { type: "erga-pf-clear" } });
        for (const p of liveBefore) {
          if (!p.closed || !p.sent.some((m) => (m as { type?: string })?.type == "erga-pf-bye")) {
            throw new Error("erga-pf-clear did not drop and bye every bound port");
          }
        }
        out.push(isoStep(i, "clear", await cachedLoader()));
      } else if (op.t == "nonHttpFetch") {
        const { responded } = sw.dispatchFetch({ url: op.scheme });
        out.push(isoStep(i, "nonHttp", await cachedLoader(), { intercepted: responded != null }));
      } else if (op.t == "crossOriginFetch") {
        crossSpec = { redirected: op.redirected, opaque: op.opaque };
        const netBefore = sw.netFetches.length;
        const { responded } = sw.dispatchFetch({ url: `${FOREIGN}/asset.js`, mode: op.mode, credentials: op.credentials });
        if (!responded) {
          out.push(isoStep(i, "crossOrigin", await cachedLoader()));
          continue;
        }
        const res = await settled(responded, "cross-origin");
        const netCall = sw.netFetches.length > netBefore ? sw.netFetches[sw.netFetches.length - 1] : null;
        if (res.type == "error") {
          if (netCall != null) throw new Error("CORS+include must refuse without calling network fetch");
          out.push(isoStep(i, "crossOrigin", await cachedLoader(), { intercepted: true, status: "error" }));
        } else {
          out.push(
            isoStep(i, "crossOrigin", await cachedLoader(), {
              intercepted: true,
              status: res.status,
              body: await settled(res.text(), "cross-origin-text"),
              netOmitCreds: netCall?.credentials == "omit",
              unwrappedRedirect: op.redirected && !res.redirected,
            })
          );
        }
      } else {
        const headers: Record<string, string> = {};
        if (op.rogueSw == "script") headers["service-worker"] = "script";
        else if (op.rogueSw == "ScriptSpaced") headers["Service-Worker"] = "  Script  ";
        else if (op.rogueSw == "worker") headers["service-worker"] = "worker";

        const portsSentBefore = boundPorts.reduce((a, p) => a + p.sent.length, 0);
        const { responded } = sw.dispatchFetch({
          url: `${PAGES}${op.path}`,
          mode: op.mode,
          destination: op.destination,
          cache: op.cache,
          clientId: op.clientId,
          headers,
        });
        if (!responded) {
          out.push(isoStep(i, "sameOrigin", await cachedLoader()));
          continue;
        }
        let done = false;
        const pRes = Promise.resolve(responded).finally(() => {
          done = true;
        });
        await settleMicro(24);
        if (!done) await sw.advance(2500);
        // (A page's own file waits 30 s for its page's port: Law 2.)
        if (!done) await sw.advance(27_500);
        const res = await settled(pRes, `same-origin:${op.path}`);
        await settleMicro(24);
        if (res.status == 403 || res.status == 503) {
          if (res.headers.get("content-type") != "text/plain" || res.headers.get("cache-control") != "no-store") {
            throw new Error(`plain(${res.status}) missing text/plain or no-store headers`);
          }
        }
        const portsSentAfter = boundPorts.reduce((a, p) => a + p.sent.length, 0);
        out.push(
          isoStep(i, "sameOrigin", await cachedLoader(), {
            intercepted: true,
            status: res.type == "error" ? "error" : res.status,
            body: res.type == "error" ? null : await settled(res.text(), "same-origin-text"),
            routedViaPort: portsSentAfter > portsSentBefore,
          })
        );
      }
    }
    observe("outcomes", out);
  } finally {
    sw.restore();
  }
}

const sof = (path: (typeof DocScopePathSchema.literals)[number], o: Partial<Extract<IsoOp, { t: "sameOriginFetch" }>> = {}): IsoOp => ({
  t: "sameOriginFetch",
  path,
  mode: "same-origin",
  destination: "",
  clientId: "",
  rogueSw: "none",
  cache: "default",
  ...o,
});

defineOracle<IsoHistory, IsoHistory, IsoStepOutcome[]>({
  id: "client.parent-fetch-sw.isolation-and-cache",
  owns: ["client/inline/parent-fetch-sw.ts"],
  law: {
    id: "client.parent-fetch-sw.isolation-and-cache.law",
    statement:
      "Pages-origin parentFetchWorker refuses credentialed cross-origin CORS fetches with Response.error(), sends all other non-navigate cross-origin fetches with credentials: omit (unwrapping redirected non-opaque responses), bypasses /erga-{sw.js,loader,clear}, non-http(s), only-if-cached non-same-origin, and top-level document navigations, refuses rogue Service-Worker: script with 403, enforces case-insensitive per-document scope isolation (403 on cross-document subresource fetches for both bound and unbound clients), falls back cleanly when no port is bound (nav -> LOADER_CACHE/network/503, /_erga/* & /erga/* -> network fetch, doc files -> 503), and wipes all ports and LOADER_CACHE on erga-pf-clear.",
    authority: "client/inline/parent-fetch-sw.ts",
  },
  arbitrary: Arbitrary.schema(IsoHistorySchema),
  histories: {
    fixedSeeds: [501, 502],
    runs: 30,
    random: true,
    fixed: [
      {
        name: "cross-origin-and-rogue-sw-boundaries",
        history: {
          ops: [
            { t: "nonHttpFetch", scheme: "data:text/plain,hi" },
            { t: "nonHttpFetch", scheme: "blob:https://pages.example.net/1" },
            { t: "crossOriginFetch", mode: "navigate", credentials: "include", redirected: false, opaque: false },
            { t: "crossOriginFetch", mode: "cors", credentials: "include", redirected: false, opaque: false },
            { t: "crossOriginFetch", mode: "cors", credentials: "same-origin", redirected: true, opaque: false },
            { t: "crossOriginFetch", mode: "no-cors", credentials: "include", redirected: true, opaque: true },
            sof("/erga-sw.js", { rogueSw: "script" }),
            sof("/erga-loader"),
            sof("/erga-clear"),
            sof("/ada/notes/style.css", { rogueSw: "ScriptSpaced" }),
            sof("/ada/notes/style.css", { mode: "navigate", destination: "document" }),
            sof("/ada/notes/style.css", { mode: "navigate", destination: "iframe", cache: "only-if-cached" }),
          ],
        },
      },
      {
        name: "cross-doc-isolation-and-clear-wipe",
        history: {
          ops: [
            { t: "install", loaderOk: true, loaderVersion: "v1" },
            { t: "activate" },
            { t: "bindPort", clientId: "c-ada", clientUrl: `${PAGES}/ada/notes/` },
            sof("/ADA/Notes/app.js", { clientId: "c-ada", rogueSw: "worker" }),
            sof("/bob/secret/data.json", { clientId: "c-ada" }),
            sof("/bob/secret/data.json", { clientId: "c-unbound-ada" }),
            sof("/_erga/reader-abc.js", { clientId: "c-ada" }),
            sof("/favicon.ico", { clientId: "c-ada" }),
            { t: "clear" },
            { t: "setOnline", online: false },
            sof("/ada/notes/style.css", { mode: "navigate", destination: "iframe", clientId: "c-ada" }),
            sof("/_erga/reader-abc.js"),
            sof("/ada/notes/style.css"),
          ],
        },
      },
      {
        name: "second-port-of-a-client-drops-its-first",
        history: {
          ops: [
            { t: "bindPort", clientId: "c-ada", clientUrl: `${PAGES}/ada/notes/` },
            sof("/ada/notes/style.css", { clientId: "c-unbound-ada" }),
            { t: "bindPort", clientId: "c-ada", clientUrl: `${PAGES}/BOB/Secret/` },
            sof("/ADA/Notes/app.js"),
            sof("/ada/notes/style.css", { clientId: "c-unbound-ada" }),
            sof("/bob/secret/data.json", { clientId: "c-ada" }),
          ],
        },
      },
      {
        name: "loader-cache-refresh-and-offline-fallback",
        history: {
          ops: [
            { t: "install", loaderOk: false, loaderVersion: "v1" },
            sof("/ada/notes/style.css", { mode: "navigate", destination: "iframe" }),
            { t: "setLoaderNet", ok: true, version: "v1" },
            sof("/ada/notes/style.css", { mode: "navigate", destination: "iframe" }),
            { t: "setLoaderNet", ok: true, version: "v2" },
            sof("/ada/notes/style.css", { mode: "navigate", destination: "iframe" }),
            { t: "clear" },
            sof("/ada/notes/style.css", { mode: "navigate", destination: "iframe" }),
            { t: "setOnline", online: false },
            sof("/_home/index.html", { mode: "navigate", destination: "iframe" }),
            { t: "setOnline", online: true },
            sof("/erga/erga.css"),
          ],
        },
      },
    ],
  },
  model: runToyIsolation,
  targets: [
    { name: "real", kind: "real", drive: driveRealIsolation },
    { name: "toy", kind: "toy", drive: async (plan, observe) => observe("outcomes", runToyIsolation(plan)) },
  ],
  differential: {
    against: ["real", "toy"],
    project: (trace) => trace.find((o) => o.checkpoint == "outcomes")?.value,
  },
  check: (_plan, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "outcomes")?.value as IsoStepOutcome[] | undefined;
    if (!actual) return violation("client.parent-fetch-sw.isolation-and-cache.law", "outcomes", "missing outcomes");
    return (
      differs("client.parent-fetch-sw.isolation-and-cache.law", "outcomes", actual, expected, "SW isolation/cache outcome diverged") ?? pass
    );
  },
  calibrations: [
    {
      name: "catches-cross-doc-403-bypass",
      law: "client.parent-fetch-sw.isolation-and-cache.law",
      difference: /diverged/,
      history: "cross-doc-isolation-and-clear-wipe",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint == "outcomes"
            ? { ...o, value: (o.value as IsoStepOutcome[]).map((s) => (s.idx == 4 ? { ...s, status: 200, routedViaPort: true } : s)) }
            : o
        ),
    },
    {
      name: "catches-cors-include-leak",
      law: "client.parent-fetch-sw.isolation-and-cache.law",
      difference: /diverged/,
      history: "cross-origin-and-rogue-sw-boundaries",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint == "outcomes"
            ? { ...o, value: (o.value as IsoStepOutcome[]).map((s) => (s.idx == 3 ? { ...s, status: 200, netOmitCreds: false } : s)) }
            : o
        ),
    },
  ],
  determinism: true,
});

// ============================================================================
// Law 2: A page's file waits for its page's port
// ============================================================================
// Why: the worker forgets every port when the browser stops it (after 30 s with no request, or at a release), and the
// page's tab answers its ask for a new one only when it is free. A tab busy for 3 s (the editor's tab of a large
// document, as its page loads again) had every file of the page refused with 503 after 2.5 s: the page's script and
// each file it fetched (Pete's plans-app.js and its 190 reports, 2026-12-13).

const WaitOpSchema = Schema.Union([
  Schema.Struct({ t: Schema.Literal("fetch"), file: Schema.Literals(["plans-app.js", "plans.json", "projects/a/report.md"]) }),
  Schema.Struct({ t: Schema.Literal("advance"), ms: Schema.Literals([1, 150, 400, 2500, 12_500, 30_000]) }),
  /** The page hands the worker a port of its tab's, which answers each file at once. */
  Schema.Struct({ t: Schema.Literal("port") }),
  /** The tab closes the page's port. */
  Schema.Struct({ t: Schema.Literal("bye") }),
]);
const WaitHistorySchema = Schema.Struct({ ops: Schema.Array(WaitOpSchema).check(Schema.isMinLength(1), Schema.isMaxLength(14)) });
type WaitHistory = typeof WaitHistorySchema.Type;
/** After each step: how often the page was asked for a port, and each file so far (its status, or that it waits). */
type WaitStep = { asks: number; files: ("waits" | 200 | 503)[] };

const WAIT_PAGE = `${PAGES}/ada/notes/index.html`;
const ROUND_MS = 2500;
const NO_PORT_MS = 30_000;

function runToyWait(plan: WaitHistory): WaitStep[] {
  let now = 0;
  let asked = Number.NEGATIVE_INFINITY;
  let asks = 0;
  let port = false;
  const files: { start: number; next: number; state: "waits" | 200 | 503 }[] = [];
  const ask = () => {
    if (now - asked > 400) {
      asked = now;
      asks++;
    }
  };
  const out: WaitStep[] = [];
  for (const op of plan.ops) {
    if (op.t == "fetch") {
      if (!port) ask();
      files.push({ start: now, next: now + ROUND_MS - (now - asked), state: port ? 200 : "waits" });
    } else if (op.t == "port") {
      port = true;
      asked = Number.NEGATIVE_INFINITY;
      for (const f of files) if (f.state == "waits") f.state = 200;
    } else if (op.t == "bye") {
      port = false;
    } else {
      const target = now + op.ms;
      for (;;) {
        const due = files.filter((f) => f.state == "waits" && f.next <= target).sort((a, b) => a.next - b.next)[0];
        if (!due) break;
        now = due.next;
        if (now >= due.start + NO_PORT_MS) due.state = 503;
        else {
          ask();
          // (Its next round: when the page is to be asked again, whoever asked it last.)
          due.next = now + Math.min(ROUND_MS - (now - asked), due.start + NO_PORT_MS - now);
        }
      }
      now = target;
    }
    out.push({ asks, files: files.map((f) => f.state) });
  }
  return out;
}

async function driveRealWait(plan: WaitHistory, observe: (cp: string, v: unknown) => void): Promise<void> {
  const page: FakeClient = { id: "c-page", url: WAIT_PAGE, posted: [] };
  const sw = mountParentFetchSw({ clients: [page] });
  const files: ("waits" | 200 | 503)[] = [];
  let port: FakePort | null = null;
  let wrong = "";
  const out: WaitStep[] = [];
  try {
    for (const op of plan.ops) {
      if (op.t == "fetch") {
        const at = files.push("waits") - 1;
        const path = `/ada/notes/${op.file}`;
        const { responded } = sw.dispatchFetch({ url: `${PAGES}${path}`, clientId: page.id });
        if (!responded) throw new Error("a page's file was not intercepted");
        void Promise.resolve(responded).then(async (res) => {
          const body = await res.text();
          if (res.status == 200 ? body != `port:${path}` : res.status != 503 || res.statusText != "No port from the viewer")
            wrong = `a page's file got ${res.status} ${res.statusText}: ${body}`;
          files[at] = res.status as 200 | 503;
        });
      } else if (op.t == "advance") {
        await sw.advance(op.ms);
      } else if (op.t == "port") {
        const made: FakePort = makeFakePort(`p-${out.length}`, (msg) => {
          const d = msg as { type?: string; id?: number; path?: string };
          if (d?.type == "erga-pf-fetch" && typeof d.id == "number")
            made.deliver({ type: "erga-pf-res", id: d.id, status: 200, headers: [], body: ENC.encode(`port:${d.path}`).buffer });
        });
        port = made;
        await sw.fire("message", {
          data: { type: "erga-pf-port" },
          source: { id: page.id, url: page.url, postMessage: (m: unknown) => page.posted.push(m) },
          ports: [made],
        });
      } else if (port) {
        port.deliver({ type: "erga-pf-bye" });
        port = null;
      }
      await settleMicro(32);
      if (wrong) throw new Error(wrong);
      if (page.posted.some((m) => JSON.stringify(m) != `{"type":"erga-pf-need-port"}`)) throw new Error("the ask is not erga-pf-need-port");
      out.push({ asks: page.posted.length, files: [...files] });
    }
    observe("steps", out);
  } finally {
    sw.restore();
  }
}

const WAIT_LAW = "client.parent-fetch-sw.page-file-waits-for-port.law";
defineOracle<WaitHistory, WaitHistory, WaitStep[]>({
  id: "client.parent-fetch-sw.page-file-waits-for-port",
  owns: ["client/inline/parent-fetch-sw.ts"],
  law: {
    id: WAIT_LAW,
    statement:
      "A page's own document file, asked while the worker holds no port for its page, is never refused while the page may still send one: the worker asks the page for a port at once and again every 2.5 s (at most once in 400 ms), answers the file from the port that comes within 30 s, and only after 30 s answers 503, whose status text says that no port came.",
    authority: "client/inline/parent-fetch-sw.ts",
  },
  arbitrary: Arbitrary.schema(WaitHistorySchema),
  histories: {
    fixedSeeds: [611, 612],
    runs: 40,
    random: true,
    fixed: [
      {
        // Pete's tab: the worker was stopped, and the tab answered the ask after 2.9 s.
        name: "a-busy-tab-sends-the-port-after-2.9-s",
        history: {
          ops: [
            { t: "fetch", file: "plans-app.js" },
            { t: "fetch", file: "plans.json" },
            { t: "advance", ms: 2500 },
            { t: "fetch", file: "projects/a/report.md" },
            { t: "advance", ms: 400 },
            { t: "port" },
            { t: "fetch", file: "plans.json" },
          ],
        },
      },
      {
        name: "no-port-in-30-s-then-one-comes",
        history: {
          ops: [
            { t: "fetch", file: "plans-app.js" },
            { t: "advance", ms: 12_500 },
            { t: "fetch", file: "plans.json" },
            { t: "advance", ms: 12_500 },
            { t: "advance", ms: 2500 },
            { t: "advance", ms: 2500 },
            { t: "port" },
            { t: "fetch", file: "plans-app.js" },
          ],
        },
      },
      {
        name: "the-tab-closes-the-port-and-the-page-is-asked-again",
        history: {
          ops: [
            { t: "port" },
            { t: "fetch", file: "plans-app.js" },
            { t: "bye" },
            { t: "fetch", file: "plans.json" },
            { t: "advance", ms: 150 },
            { t: "fetch", file: "projects/a/report.md" },
            { t: "advance", ms: 400 },
            { t: "fetch", file: "plans-app.js" },
            { t: "advance", ms: 2500 },
            { t: "port" },
          ],
        },
      },
    ],
  },
  model: runToyWait,
  targets: [
    { name: "real", kind: "real", drive: driveRealWait },
    { name: "toy", kind: "toy", drive: async (plan, observe) => observe("steps", runToyWait(plan)) },
  ],
  differential: {
    against: ["real", "toy"],
    project: (trace) => trace.find((o) => o.checkpoint == "steps")?.value,
  },
  check: (_plan, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "steps")?.value as WaitStep[] | undefined;
    if (!actual) return violation(WAIT_LAW, "steps", "missing steps");
    return differs(WAIT_LAW, "steps", actual, expected, "a page's file and its page's port diverged") ?? pass;
  },
  calibrations: [
    {
      name: "catches-a-file-refused-before-its-port",
      law: WAIT_LAW,
      difference: /diverged/,
      history: "a-busy-tab-sends-the-port-after-2.9-s",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint == "steps"
            ? { ...o, value: (o.value as WaitStep[]).map((s, i) => (i >= 2 ? { ...s, files: s.files.map(() => 503) } : s)) }
            : o
        ),
    },
  ],
  determinism: true,
});
