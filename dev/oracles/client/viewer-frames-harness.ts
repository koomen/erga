// The fake tab of a document's viewer, for the law of client/inline/viewer-frames.ts (viewer-frames-protocol.ts and its
// histories in viewer-frames-histories.ts): the tab's globals with a #frame, timers that run when a history says so,
// the app's answers to fetch, Cache Storage with the "signed out" mark, and the page's end of a parent-fetch port.
//
// Trap: makeFakeDom sets globals (`location` and others). A history calls `restore()` in a `finally`, or the tests
// after it fail.

export const APP = "https://erga.example";
export const PAGES = "https://abcd1234-ada.pages.example";

const ENV_KEYS = [
  "window",
  "document",
  "location",
  "addEventListener",
  "fetch",
  "caches",
  "navigator",
  "indexedDB",
  "getComputedStyle",
  "setTimeout",
  "clearTimeout",
] as const;

export interface FakeEl {
  id: string;
  tag: string;
  className: string;
  textContent: string;
  type: string;
  src: string;
  /** The `src` the element had when it went into the document (null: it never did). */
  srcWhenInserted: string | null;
  attrs: Record<string, string>;
  style: Record<string, string>;
  offsetWidth: number;
  offsetHeight: number;
  offsetLeft: number;
  offsetTop: number;
  rectWidth: number;
  sameOriginFlag: boolean;
  removed: boolean;
  layoutReads: number;
  blurred: number;
  focused: number;
  replacedUrls: string[];
  posted: { msg: any; origin: string; transfer?: Transferable[] }[];
  listeners: Map<string, ((e?: any) => void)[]>;
  children: FakeEl[];
  contentWindow: any;
  cloneNode: () => FakeEl;
  removeAttribute: (name: string) => void;
  setAttribute: (name: string, val: string) => void;
  addEventListener: (type: string, fn: (e?: any) => void) => void;
  getBoundingClientRect: () => { width: number };
  replaceWith: (next: FakeEl) => void;
  before: (next: FakeEl) => void;
  remove: () => void;
  append: (...els: FakeEl[]) => void;
  blur: () => void;
  focus: () => void;
}

/** An element's inline style: `cssText` and the properties are one thing, as in a browser. */
function makeStyle(): Record<string, string> {
  const kebab = (k: string) => k.replace(/[A-Z]/g, (c) => "-" + c.toLowerCase());
  const camel = (k: string) => k.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
  return new Proxy<Record<string, string>>(
    {},
    {
      get(props, k) {
        if (typeof k != "string") return undefined;
        if (k != "cssText") return props[k] ?? "";
        return Object.entries(props)
          .filter(([, v]) => v !== "")
          .map(([p, v]) => `${kebab(p)}: ${v}`)
          .join("; ");
      },
      set(props, k, v: string) {
        if (typeof k != "string") return false;
        if (k != "cssText") props[k] = v;
        else {
          for (const p of Object.keys(props)) delete props[p];
          for (const part of v.split(";")) {
            const at = part.indexOf(":");
            if (at > 0) props[camel(part.slice(0, at).trim())] = part.slice(at + 1).trim();
          }
        }
        return true;
      },
    }
  );
}

/** The tab is at `path` on the app (the document's own address if none), with `search` and `hash`. */
export function makeFakeDom(opts: {
  metas: Record<string, string>;
  path?: string;
  search?: string;
  hash?: string;
  onFrameFocus?: (el: FakeEl) => void;
}) {
  const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  const winListeners = new Map<string, ((e?: any) => void)[]>();
  const domNodes: FakeEl[] = [];
  let activeElement: any = null;

  const makeEl = (tag: string, id = "", sameOriginFlag = false): FakeEl => {
    const el: FakeEl = {
      id,
      tag,
      className: "",
      textContent: "",
      type: "",
      src: "",
      srcWhenInserted: null,
      attrs: {},
      style: makeStyle(),
      offsetWidth: 400,
      offsetHeight: 300,
      offsetLeft: 10,
      offsetTop: 20,
      rectWidth: 200,
      sameOriginFlag,
      removed: false,
      layoutReads: 0,
      blurred: 0,
      focused: 0,
      replacedUrls: [],
      posted: [],
      listeners: new Map(),
      children: [],
      contentWindow: null,
      cloneNode() {
        const c = makeEl(el.tag, el.id, false);
        c.src = el.src;
        return c;
      },
      removeAttribute(name: string) {
        if (name == "id") el.id = "";
        if (name == "src") el.src = "";
        delete el.attrs[name];
      },
      setAttribute(name: string, val: string) {
        el.attrs[name] = val;
      },
      addEventListener(type: string, fn: (e?: any) => void) {
        const list = el.listeners.get(type) ?? [];
        list.push(fn);
        el.listeners.set(type, list);
      },
      getBoundingClientRect() {
        return { width: el.rectWidth };
      },
      replaceWith(next: FakeEl) {
        const idx = domNodes.indexOf(el);
        if (idx >= 0) domNodes.splice(idx, 1, next);
        else domNodes.push(next);
        el.removed = true;
        next.srcWhenInserted = next.src;
      },
      before(next: FakeEl) {
        const idx = domNodes.indexOf(el);
        if (idx >= 0) domNodes.splice(idx, 0, next);
        else domNodes.unshift(next);
        next.srcWhenInserted = next.src;
      },
      remove() {
        const idx = domNodes.indexOf(el);
        if (idx >= 0) domNodes.splice(idx, 1);
        el.removed = true;
      },
      append(...els: FakeEl[]) {
        el.children.push(...els);
      },
      blur() {
        el.blurred++;
      },
      focus() {
        el.focused++;
        activeElement = el;
        opts.onFrameFocus?.(el);
      },
    };
    let ow = el.offsetWidth;
    Object.defineProperty(el, "offsetWidth", {
      get() {
        el.layoutReads++;
        return ow;
      },
      set(v: number) {
        ow = v;
      },
      configurable: true,
    });
    el.contentWindow = {
      get location() {
        if (!el.sameOriginFlag) throw new DOMException("cross-origin");
        return {
          href: el.src || "about:blank",
          replace(u: string) {
            el.replacedUrls.push(u);
          },
        };
      },
      postMessage(msg: any, origin: string, transfer?: Transferable[]) {
        el.posted.push({ msg, origin, transfer });
      },
    };
    return el;
  };

  const initialFrame = makeEl("iframe", "frame", false);
  domNodes.push(initialFrame);
  const body = makeEl("body");
  body.append = (...els: FakeEl[]) => {
    for (const c of els) {
      body.children.push(c);
      domNodes.push(c);
    }
  };
  const win: Record<string, any> = {};
  const set = (k: (typeof ENV_KEYS)[number], value: unknown) =>
    Object.defineProperty(globalThis, k, { value, configurable: true, writable: true });

  set("window", win);
  set("location", new URL(`${APP}${opts.path ?? "/ada/notes"}${opts.search ?? ""}${opts.hash ?? ""}`));
  set("document", {
    get activeElement() {
      return activeElement;
    },
    set activeElement(v: any) {
      activeElement = v;
    },
    body,
    createElement: (tag: string) => makeEl(tag),
    getElementById: (id: string) => domNodes.find((n) => n.id == id) ?? null,
    querySelector: (sel: string) => {
      const m = /meta\[name="([^"]+)"\]/.exec(sel);
      if (m) return m[1]! in opts.metas ? { content: opts.metas[m[1]!] } : null;
      if (sel.startsWith(".")) {
        const cls = sel.slice(1);
        return domNodes.find((n) => n.className == cls) ?? null;
      }
      return null;
    },
  });
  set("addEventListener", (type: string, fn: (e?: any) => void) => {
    const list = winListeners.get(type) ?? [];
    list.push(fn);
    winListeners.set(type, list);
  });
  set("getComputedStyle", () => ({
    transform: "none",
    transformOrigin: "0px 0px",
    clipPath: "none",
    zIndex: "2",
    visibility: "visible",
  }));
  set("caches", {
    keys: async () => [],
    match: async () => undefined,
    open: async () => ({ match: async () => undefined, put: async () => {}, keys: async () => [], delete: async () => false }),
    delete: async () => false,
  });
  set("indexedDB", { databases: async () => [] });
  set("navigator", { serviceWorker: { controller: {} } });

  const emitWin = (type: string, ev: any = {}) => {
    for (const fn of winListeners.get(type) ?? []) fn(ev);
  };
  const emitEl = (el: FakeEl, type: string, ev: any = {}) => {
    for (const fn of el.listeners.get(type) ?? []) fn(ev);
  };

  return {
    win,
    domNodes,
    initialFrame,
    curFrame: () => domNodes.find((n) => n.id == "frame") ?? null,
    setActive: (v: any) => {
      activeElement = v;
    },
    set,
    emitWin,
    emitEl,
    /** A message to the viewer's window, as from `el`'s page on the pages origin. */
    say: (el: FakeEl, data: unknown) => emitWin("message", { origin: PAGES, source: el.contentWindow, data }),
    restore() {
      for (const k of ENV_KEYS) {
        const desc = saved[k];
        if (desc) Object.defineProperty(globalThis, k, desc);
        else delete (globalThis as Record<string, unknown>)[k];
      }
    },
  };
}
export type FakeDom = ReturnType<typeof makeFakeDom>;

export function openPortFor(dom: FakeDom, el: FakeEl): MessagePort {
  const before = el.posted.length;
  dom.emitWin("message", { origin: PAGES, source: el.contentWindow, data: { type: "erga-pf-ready" } });
  const msg = el.posted.slice(before).find((p) => p.msg?.type == "erga-pf-port");
  if (!msg?.transfer?.[0]) throw new Error("expected erga-pf-port");
  const port = msg.transfer[0] as MessagePort;
  port.start();
  return port;
}

/** Waits on the event loop until `cond` holds. The wait is bounded: a fault that never makes it true ends it. */
export async function until(cond: () => boolean): Promise<boolean> {
  for (let i = 0; i < 200 && !cond(); i++) await new Promise<void>((r) => setImmediate(r));
  return cond();
}

/** The tab's timers, which run only when the history fires them. */
export function fakeTimers(dom: FakeDom) {
  const pending = new Map<number, { fn: () => void; ms: number }>();
  let nextId = 1;
  dom.set("setTimeout", (fn: () => void, ms = 0) => {
    pending.set(nextId, { fn, ms });
    return nextId++;
  });
  dom.set("clearTimeout", (id: number) => {
    pending.delete(id);
  });
  return {
    pending,
    /** The waits that are set, in ms, oldest first. */
    waits: () => [...pending.values()].map((t) => t.ms),
    /** Runs the oldest timer; gives its wait in ms (null: none was set). */
    fire() {
      const first = pending.entries().next().value;
      if (!first) return null;
      pending.delete(first[0]);
      first[1].fn();
      return first[1].ms;
    },
  };
}

export interface Asked {
  url: string;
  init?: RequestInit;
}

/** The app's side: every fetch the viewer makes is kept, and `respond` answers it (nothing: a plain 200). */
export function fakeFetch(dom: FakeDom, respond: (name: string, asked: Asked) => Response | Promise<Response> | undefined) {
  const asked: Asked[] = [];
  dom.set("fetch", async (url: string, init?: RequestInit) => {
    asked.push({ url, init });
    const name = url.split("?")[0]!.split("/").pop()!;
    return (
      (await respond(name, { url, init })) ?? new Response(`body of ${name}`, { status: 200, headers: { "content-type": "text/plain" } })
    );
  });
  return { asked };
}

/** A fetch the viewer made, in one line: method, path, cache mode, credentials, and the headers it carried. */
export function asLine(f: Asked | undefined): string {
  if (!f) return "no fetch";
  const headers = Object.entries((f.init?.headers ?? {}) as Record<string, string>).map(([k, v]) => `${k}=${v}`);
  return [
    `${f.init?.method} ${f.url.replace(APP, "")}`,
    `cache=${f.init?.cache}`,
    `credentials=${f.init?.credentials}`,
    ...headers.sort(),
  ].join(" ");
}

/** An answer whose body the history feeds by hand. `wired`: an abort of the fetch breaks the body, as a real fetch's does. */
export function gate(asked: Asked, wired: boolean, headers: Record<string, string> = {}) {
  let ctrl!: ReadableStreamDefaultController<Uint8Array>;
  const g = {
    cancelled: false,
    push: (chunk: Uint8Array) => ctrl.enqueue(chunk),
    close: () => ctrl.close(),
    aborted: () => asked.init?.signal?.aborted === true,
    response: null as unknown as Response,
  };
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      ctrl = c;
    },
    cancel() {
      g.cancelled = true;
    },
  });
  if (wired) asked.init?.signal?.addEventListener("abort", () => ctrl.error(new DOMException("Aborted", "AbortError")));
  g.response = new Response(body, { status: 200, headers });
  return g;
}
export type Gate = ReturnType<typeof gate>;

export const text = (body: ArrayBuffer | null | undefined): string | null => (body == null ? null : new TextDecoder().decode(body));

/** The messages the viewer sent for one request, each in a word or two (its acknowledgement left out). */
export const kinds = (msgs: any[]): string[] =>
  msgs
    .filter((m) => m.type != "erga-pf-ack")
    .map((m) =>
      m.type == "erga-pf-chunk"
        ? `chunk ${m.data.byteLength}`
        : m.type == "erga-pf-head"
          ? `head ${m.status}`
          : m.type
            ? m.type.slice("erga-pf-".length)
            : m.redirect != null
              ? `redirect ${m.redirect}`
              : `answer ${m.status}${m.body ? ` ${m.body.byteLength}` : ""}`
    );

/** The page's end of a parent-fetch port: it asks, and keeps every message the viewer sends. */
export function pagePort(port: MessagePort) {
  const got: any[] = [];
  port.onmessage = (ev) => got.push(ev.data);
  let nextId = 1;
  const of = (id: number) => got.filter((m) => m?.id === id);
  const answer = (id: number) => of(id).find((m) => m.type == null);
  const send = (msg: Record<string, unknown>) => {
    const id = nextId++;
    port.postMessage({ type: "erga-pf-fetch", id, ...msg });
    return id;
  };
  /** One request and its answer (undefined: none came). */
  const ask = async (msg: Record<string, unknown>) => {
    const id = send(msg);
    await until(() => !!answer(id));
    return answer(id);
  };
  return {
    port,
    got,
    of,
    answer,
    send,
    ask,
    post: (m: unknown) => port.postMessage(m),
    /** A request that the viewer refuses at once: all that it sent on this port before is here when this returns. */
    sync: async () => {
      await ask({ method: "POST" });
    },
  };
}
export type PagePort = ReturnType<typeof pagePort>;

interface KeptAnswer {
  status: number;
  statusText: string;
  headers: [string, string][];
  body: ArrayBuffer;
}

/** The browser's Cache Storage, and the databases it lists (the "signed out" mark is one). */
export function fakeStorage(dom: FakeDom) {
  const stores = new Map<string, Map<string, KeptAnswer>>();
  const state = { puts: 0, onPut: null as (() => void) | null, databases: ["erga-replicas"], cannotList: false };
  // (As a browser: what is no request is taken as an address, in its text.)
  const urlOf = (k: string | { url: string } | null) => (typeof k == "string" ? k : (k?.url ?? String(k)));
  const read = (k: KeptAnswer | undefined) =>
    k ? new Response(k.body.slice(0), { status: k.status, statusText: k.statusText, headers: k.headers }) : undefined;
  const open = (name: string) => {
    const store = stores.get(name) ?? new Map<string, KeptAnswer>();
    stores.set(name, store);
    return {
      match: async (key: string | { url: string }) => read(store.get(urlOf(key))),
      keys: async () => [...store.keys()].map((url) => ({ url })),
      delete: async (key: string | { url: string }) => store.delete(urlOf(key)),
      put: async (key: string | { url: string }, res: Response) => {
        const body = await res.arrayBuffer();
        state.puts++;
        store.set(urlOf(key), { status: res.status, statusText: res.statusText, headers: [...res.headers], body });
        state.onPut?.();
      },
    };
  };
  dom.set("caches", {
    keys: async () => [...stores.keys()],
    open: async (name: string) => open(name),
    match: async (key: string | { url: string }, o?: { cacheName?: string }) => read(stores.get(o?.cacheName ?? "")?.get(urlOf(key))),
    delete: async (name: string) => stores.delete(name),
  });
  dom.set("indexedDB", {
    databases: async () => {
      if (state.cannotList) throw new TypeError("databases() is not supported");
      return state.databases.map((name) => ({ name }));
    },
  });
  return {
    stores,
    state,
    seed: (name: string, key: string, body: string) => {
      const store = stores.get(name) ?? new Map<string, KeptAnswer>();
      stores.set(name, store);
      store.set(key, {
        status: 200,
        statusText: "OK",
        headers: [["content-type", "text/css"]],
        body: new TextEncoder().encode(body).buffer as ArrayBuffer,
      });
    },
    kept: (name: string, key: string) => {
      const k = stores.get(name)?.get(key);
      return k ? { status: k.status, statusText: k.statusText, headers: k.headers, body: text(k.body) } : null;
    },
  };
}
