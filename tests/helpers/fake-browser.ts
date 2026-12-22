// Parts of a browser in memory, for the tests of a page's or a service worker's script: its globals, listeners and
// caches, a service worker, and the viewer's page with its frame.

/** Sets globals, and returns what gives back those of before. */
export function setGlobals(values: Record<string, unknown>) {
  const before = Object.keys(values).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)] as const);
  for (const [k, value] of Object.entries(values)) Object.defineProperty(globalThis, k, { value, configurable: true, writable: true });
  return () => {
    for (const [k, was] of before)
      if (was) Object.defineProperty(globalThis, k, was);
      else delete (globalThis as Record<string, unknown>)[k];
  };
}

/** Listeners by type. `fire` calls a type's, and returns what they gave the event's `waitUntil`. */
export function fakeEvents() {
  const heard = new Map<string, ((e: any) => void)[]>();
  return {
    addEventListener(type: string, fn: (e: any) => void) {
      heard.set(type, [...(heard.get(type) ?? []), fn]);
    },
    fire(type: string, event: Record<string, unknown> = {}) {
      const waited: Promise<unknown>[] = [];
      for (const fn of heard.get(type) ?? []) fn({ ...event, waitUntil: (p: Promise<unknown>) => waited.push(p) });
      return waited;
    },
  };
}

/** The browser's `caches`, and what they hold: each cache's answers, by address. */
export function fakeCaches(store = new Map<string, Map<string, Response>>()) {
  const at = (k: string | Request) => (typeof k == "string" ? new URL(k, location.href).href : k.url);
  const caches = {
    keys: async () => [...store.keys()],
    match: async (k: string | Request, from?: { cacheName?: string }) => {
      const held = from?.cacheName ? [store.get(from.cacheName)] : [...store.values()];
      return held
        .find((cache) => cache?.has(at(k)))
        ?.get(at(k))
        ?.clone();
    },
    open: async (name: string) => {
      const cache = store.get(name) ?? new Map<string, Response>();
      store.set(name, cache);
      return {
        match: async (k: string | Request) => cache.get(at(k))?.clone(),
        put: async (k: string | Request, answer: Response) => void cache.set(at(k), answer.clone()),
        keys: async () => [...cache.keys()].map((url) => new Request(url)),
        delete: async (k: string | Request) => cache.delete(at(k)),
      };
    },
    delete: async (name: string) => store.delete(name),
  };
  return { store, caches };
}

type AskedRequest = Omit<Partial<Request>, "headers"> & {
  url: string;
  headers?: HeadersInit;
  clientId?: string;
  resultingClientId?: string;
};

/** Runs a service worker's script (`start`) on `origin`, with its caches and windows, until `restore`. */
export function runWorker(
  origin: string,
  start: () => void,
  opts: {
    fetcher: (r: Request, init?: RequestInit) => Promise<Response>;
    /** What its caches hold at the start. */
    store?: Map<string, Map<string, Response>>;
    clients?: { id: string; url?: string; posted: unknown[] }[];
  }
) {
  const { store, caches } = fakeCaches(opts.store);
  const events = fakeEvents();
  const navigator = { onLine: true };
  const clients = (opts.clients ?? []).map((c) => ({ id: c.id, url: c.url, postMessage: (m: unknown) => c.posted.push(m) }));
  const restore = setGlobals({
    self: {
      addEventListener: events.addEventListener,
      skipWaiting: async () => {},
      clients: { claim: async () => {}, get: async (id: string) => clients.find((c) => c.id == id), matchAll: async () => clients },
    },
    location: new URL(origin),
    fetch: (input: string | URL | Request, init?: RequestInit) =>
      opts.fetcher(typeof input == "object" && "url" in input ? input : new Request(new URL(input, origin), init), init),
    caches,
    navigator,
  });
  start();
  return {
    store,
    restore,
    fire: (type: string, event?: Record<string, unknown>) => Promise.all(events.fire(type, event)),
    setOnline: (online: boolean) => void (navigator.onLine = online),
    /** Asks the worker for a file, as a page does; `responded` is null when it leaves the request to the browser. */
    dispatchFetch({ clientId = "", resultingClientId = "", ...asked }: AskedRequest) {
      const request = {
        method: "GET",
        mode: "same-origin",
        destination: "",
        cache: "default",
        credentials: "same-origin",
        referrerPolicy: "",
        ...asked,
        headers: new Headers(asked.headers),
      };
      let responded = null as Promise<Response> | Response | null;
      const respondWith = (p: Promise<Response> | Response) => void (responded = p);
      const waited = events.fire("fetch", { request, clientId, resultingClientId, respondWith });
      return { responded: responded as Promise<Response> | Response | null, waited };
    },
  };
}

/** The viewer's page of the document abcd1234 (/ada/notes at `app`) with its frame, for client/inline/viewer-frames.ts. */
export function viewerPage(app: string, pages: string, person = "") {
  const events = fakeEvents();
  const metas: Record<string, string> = {
    "erga-doc": "abcd1234",
    "erga-person": person,
    "erga-pages": `${pages}/ada/notes/`,
    "erga-page": "index.html",
  };
  /** What the page posted to its frame. */
  const posted: { msg: any; transfer?: Transferable[] }[] = [];
  const frame = {
    id: "frame",
    src: "",
    style: { cssText: "", opacity: "" },
    contentWindow: {
      get location(): never {
        throw new DOMException("cross-origin");
      },
      postMessage: (msg: any, _origin: string, transfer?: Transferable[]) => void posted.push({ msg, transfer }),
    },
    addEventListener() {},
  };
  const window: { ergaFrames?: any } = {};
  const emit = (data: unknown) => events.fire("message", { source: frame.contentWindow, origin: pages, data });
  return {
    posted,
    emit,
    frames: () => window.ergaFrames,
    globals: {
      window,
      location: new URL(`${app}/ada/notes`),
      document: {
        readyState: "complete",
        activeElement: null,
        body: { append() {} },
        getElementById: (id: string) => (id == "frame" ? frame : null),
        querySelector: (sel: string) => {
          const name = /meta\[name="([^"]+)"\]/.exec(sel)?.[1];
          return name ? { content: metas[name] ?? "" } : null;
        },
      },
      addEventListener: events.addEventListener,
    },
    /** The frame's worker takes its port: `ask` gets a file through it. */
    openPort() {
      emit({ type: "erga-pf-ready" });
      const port = posted.find((p) => p.msg?.type == "erga-pf-port")!.transfer![0] as MessagePort;
      let last = 0;
      const ask = (path: string, extra: Record<string, unknown> = {}) =>
        new Promise<{ status: number; headers: [string, string][]; text: string }>((resolve) => {
          const id = ++last;
          const hear = ({ data }: MessageEvent) => {
            if (data?.id != id || data.type == "erga-pf-ack") return;
            port.removeEventListener("message", hear);
            resolve({ status: data.status, headers: data.headers, text: data.body ? new TextDecoder().decode(data.body) : "" });
          };
          port.addEventListener("message", hear);
          port.start();
          port.postMessage({ type: "erga-pf-fetch", id, method: "GET", path, ...extra });
        });
      return { ask, close: () => port.close() };
    },
  };
}
