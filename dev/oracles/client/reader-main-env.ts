// Erga Oracle for Page-Runtime Reader Entrypoint (`page-runtime/reader/reader.ts`).

import { sourceDigest, type ReaderConfig } from "../../../shared/page-html.ts";

const READER_MODULE = "../../../page-runtime/reader/reader.ts";
let cachedReader: ((c: ReaderConfig) => void) | null = null;
export async function loadReader(): Promise<(c: ReaderConfig) => void> {
  if (!cachedReader) {
    cachedReader = ((await import(READER_MODULE)) as { default: (c: ReaderConfig) => void }).default;
  }
  return cachedReader;
}

export async function flushMicrotasks(n = 16): Promise<void> {
  for (let i = 0; i < n; i++) await Promise.resolve();
}

function saveGlobals(keys: readonly string[]) {
  const g = globalThis as Record<string, unknown>;
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const k of keys) saved.set(k, Object.getOwnPropertyDescriptor(globalThis, k));
  return {
    set(key: string, value: unknown) {
      Object.defineProperty(globalThis, key, { value, writable: true, configurable: true });
    },
    restore() {
      for (const [k, d] of saved) {
        if (d) Object.defineProperty(globalThis, k, d);
        else delete g[k];
      }
    },
  };
}

interface FakeTimer {
  id: number;
  fn: () => void;
  delay: number;
  cleared: boolean;
  fired: boolean;
}

export function withFakeTimers<T>(run: (timers: { fireByDelay: (delay: number) => boolean }) => Promise<T> | T): Promise<T> {
  const g = globalThis as Record<string, unknown>;
  const origSet = g.setTimeout;
  const origClear = g.clearTimeout;
  const entries: FakeTimer[] = [];
  let nextId = 1;
  g.setTimeout = ((fn: () => void, delay = 0) => {
    const e: FakeTimer = { id: nextId++, fn, delay: Number(delay), cleared: false, fired: false };
    entries.push(e);
    return e.id;
  }) as unknown;
  g.clearTimeout = ((id: unknown) => {
    const f = entries.find((e) => e.id === Number(id));
    if (f) f.cleared = true;
  }) as unknown;
  const api = {
    fireByDelay(delay: number) {
      let fired = false;
      for (const f of entries) {
        if (!f.cleared && !f.fired && f.delay === delay) {
          f.fired = true;
          f.fn();
          fired = true;
        }
      }
      return fired;
    },
  };
  return Promise.resolve()
    .then(() => run(api))
    .finally(() => {
      g.setTimeout = origSet;
      g.clearTimeout = origClear;
    });
}

export async function settledErr(p: Promise<unknown>): Promise<string> {
  let msg = "__UNSETTLED__";
  void p.then(
    () => {
      msg = "__RESOLVED__";
    },
    (e) => {
      msg = (e as Error).message;
    }
  );
  await flushMicrotasks(24);
  return msg;
}

export async function settledOr<T>(p: Promise<T>, fallback: T): Promise<T> {
  let done = false;
  let val = fallback;
  void p.then(
    (v) => {
      done = true;
      val = v;
    },
    () => {
      done = true;
    }
  );
  await flushMicrotasks(24);
  return done ? val : fallback;
}

class FakeClassList {
  private s = new Set<string>();
  toggle(name: string, force?: boolean) {
    const on = force === undefined ? !this.s.has(name) : force;
    if (on) this.s.add(name);
    else this.s.delete(name);
    return on;
  }
  contains(name: string) {
    return this.s.has(name);
  }
}

export class FakeReaderEl {
  nodeType = 1;
  localName: string;
  nodeName: string;
  parentElement: FakeReaderEl | null = null;
  children: FakeReaderEl[] = [];
  attrs = new Map<string, string>();
  classList = new FakeClassList();
  style: Record<string, string> & { cssText: string } = { cssText: "" };
  textContent = "";
  href = "";
  src = "";
  rel = "";
  type = "";
  crossOrigin = "";
  integrity = "";
  isContentEditable = false;
  scrollTop = 0;
  scrollLeft = 0;
  scrollHeight = 800;
  clientHeight = 600;
  scrolledIntoView = 0;
  rect = { left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600 };

  constructor(tag: string) {
    this.localName = tag.toLowerCase();
    this.nodeName = tag.toUpperCase();
  }
  get tagName() {
    return this.nodeName;
  }
  get attributes() {
    return [...this.attrs.entries()].map(([name, value]) => ({ name, value }));
  }
  get childElementCount() {
    return this.children.length;
  }
  get childNodes() {
    return this.children;
  }
  get firstChild() {
    return this.children[0] ?? null;
  }
  get nextSibling(): FakeReaderEl | null {
    if (!this.parentElement) return null;
    const i = this.parentElement.children.indexOf(this);
    return i >= 0 ? (this.parentElement.children[i + 1] ?? null) : null;
  }
  insertBefore(node: FakeReaderEl, ref: FakeReaderEl | null) {
    node.remove();
    node.parentElement = this;
    if (!ref) this.children.push(node);
    else {
      const i = this.children.indexOf(ref);
      if (i >= 0) this.children.splice(i, 0, node);
      else this.children.push(node);
    }
    return node;
  }
  replaceChild(next: FakeReaderEl, old: FakeReaderEl) {
    const i = this.children.indexOf(old);
    if (i >= 0) {
      old.parentElement = null;
      next.parentElement = this;
      this.children[i] = next;
    }
    return old;
  }
  removeChild(child: FakeReaderEl) {
    this.children = this.children.filter((c) => c !== child);
    child.parentElement = null;
    return child;
  }
  cloneNode(_deep?: boolean) {
    const c = new FakeReaderEl(this.localName);
    for (const [k, v] of this.attrs) c.setAttribute(k, v);
    c.textContent = this.textContent;
    return c;
  }
  get isConnected(): boolean {
    let cur: FakeReaderEl | null = this;
    while (cur) {
      if (cur.localName === "html") return true;
      cur = cur.parentElement;
    }
    return false;
  }
  setAttribute(k: string, v: string) {
    this.attrs.set(k, v);
    if (k === "href") this.href = v;
    if (k === "src") this.src = v;
  }
  getAttribute(k: string) {
    return this.attrs.get(k) ?? null;
  }
  hasAttribute(k: string) {
    return this.attrs.has(k);
  }
  removeAttribute(k: string) {
    this.attrs.delete(k);
  }
  append(...nodes: FakeReaderEl[]) {
    for (const n of nodes) {
      n.parentElement = this;
      this.children.push(n);
    }
  }
  remove() {
    if (!this.parentElement) return;
    this.parentElement.children = this.parentElement.children.filter((c) => c !== this);
    this.parentElement = null;
  }
  matches(sel: string): boolean {
    return sel
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .includes(this.localName);
  }
  closest(sel: string): FakeReaderEl | null {
    let cur: FakeReaderEl | null = this;
    while (cur) {
      if (sel === "a[href]" && cur.localName === "a" && cur.hasAttribute("href")) return cur;
      if (cur.matches(sel)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }
  querySelector(sel: string): FakeReaderEl | null {
    for (const c of this.children) {
      if (sel.includes("icon") && c.localName === "link" && c.rel.includes("icon")) return c;
      if (sel.includes("style") && (c.localName === "style" || c.localName === "link")) return c;
      const deep = c.querySelector(sel);
      if (deep) return deep;
    }
    return null;
  }
  querySelectorAll(sel: string): FakeReaderEl[] {
    const out: FakeReaderEl[] = [];
    for (const c of this.children) {
      if (sel === "link[rel='stylesheet']" && c.localName === "link" && c.rel === "stylesheet") out.push(c);
      if (sel === "script[src]" && c.localName === "script" && c.src) out.push(c);
      out.push(...c.querySelectorAll(sel));
    }
    return out;
  }
  getBoundingClientRect() {
    return this.rect;
  }
  getAnimations() {
    return [];
  }
  scrollIntoView() {
    this.scrolledIntoView++;
  }
}

export class FakeStyleSheet {
  text = "";
  replaceSync(v: string) {
    this.text = v;
  }
}

interface ReaderEnvOpts {
  standalone?: boolean;
  nested?: boolean;
  pathname?: string;
  search?: string;
  hash?: string;
  readyState?: DocumentReadyState;
  navEntries?: number;
  carryFocus?: boolean;
  rootBg?: string;
  rootImg?: string;
  rootSize?: string;
  rootRepeat?: string;
  rootAttach?: string;
  bodyBg?: string;
  fcpAvailable?: boolean;
  mac?: boolean;
  scrollY?: number;
  fetchImpl?: (url: string) => Promise<{ ok: boolean; text: () => Promise<string>; blob: () => Promise<Blob> }>;
}

export function makeReaderEnv(opts: ReaderEnvOpts = {}) {
  const saved = saveGlobals([
    "window",
    "parent",
    "top",
    "document",
    "location",
    "history",
    "History",
    "navigator",
    "sessionStorage",
    "Element",
    "DOMParser",
    "CSSStyleSheet",
    "MutationObserver",
    "ResizeObserver",
    "PerformanceObserver",
    "performance",
    "matchMedia",
    "getComputedStyle",
    "requestAnimationFrame",
    "addEventListener",
    "removeEventListener",
    "dispatchEvent",
    "scrollX",
    "scrollY",
    "innerWidth",
    "innerHeight",
    "scrollBy",
    "scrollTo",
    "print",
    "focus",
    "fetch",
  ]);

  const winListeners = new Map<string, { fn: EventListener; capture: boolean; once: boolean }[]>();
  const docListeners = new Map<string, { fn: EventListener; capture: boolean; once: boolean }[]>();
  const navListeners = new Map<string, EventListener[]>();
  const storage = new Map<string, string>();
  const posted: { msg: unknown; origin: string }[] = [];
  const rafs: (() => void)[] = [];
  const mutObservers: { cb: (records: unknown[]) => void; target: unknown }[] = [];
  const resizeObservers: { cb: () => void; target: unknown }[] = [];
  const perfObservers: { cb: (list: { getEntriesByName: (n: string) => unknown[] }) => void }[] = [];
  const replaceHistoryCalls: unknown[][] = [];
  const pushHistoryCalls: unknown[][] = [];
  const locReplaces: string[] = [];
  const locAssigns: string[] = [];
  const windowOpens: string[] = [];
  const scrollBys: { top: number }[] = [];
  const scrollTos: { left: number; top: number }[] = [];
  const consoleErrors: unknown[][] = [];
  let prints = 0;
  let focuses = 0;

  const html = new FakeReaderEl("html");
  const head = new FakeReaderEl("head");
  const body = new FakeReaderEl("body");
  html.append(head, body);
  const iconLink = new FakeReaderEl("link");
  iconLink.rel = "icon";
  iconLink.href = "https://pages.example.com/d/icon.png";
  head.append(iconLink);

  let curPath = opts.pathname ?? "/d/doc1/sub/note.html";
  const curSearch = opts.search ?? "";
  let curHash = opts.hash ?? "";
  const origin = "https://pages.example.com";

  if (opts.carryFocus) storage.set(`erga:carry:${curPath}`, JSON.stringify({ focus: true }));

  const loc = {
    origin,
    get pathname() {
      return curPath;
    },
    set pathname(v: string) {
      curPath = v;
    },
    get search() {
      return curSearch;
    },
    get hash() {
      return curHash;
    },
    set hash(v: string) {
      curHash = v.startsWith("#") || v === "" ? v : `#${v}`;
    },
    get href() {
      return `${origin}${curPath}${curSearch}${curHash}`;
    },
    replace(u: string) {
      locReplaces.push(u);
      const parsed = new URL(u, `${origin}${curPath}${curSearch}${curHash}`);
      curPath = parsed.pathname;
      curHash = parsed.hash;
    },
    assign(u: string) {
      locAssigns.push(u);
    },
  };

  class FakeHistory {
    length = opts.navEntries ?? 1;
    state: unknown = null;
    pushState(s: unknown, t: string, u?: string | URL | null) {
      pushHistoryCalls.push([s, t, u]);
      this.state = s;
    }
    replaceState(s: unknown, t: string, u?: string | URL | null) {
      replaceHistoryCalls.push([s, t, u]);
      this.state = s;
      if (u != null) {
        const parsed = new URL(String(u), loc.href);
        curPath = parsed.pathname;
        curHash = parsed.hash;
      }
    }
  }
  const hist = new FakeHistory();

  const addL = (
    map: Map<string, { fn: EventListener; capture: boolean; once: boolean }[]>,
    type: string,
    fn: EventListener,
    o?: AddEventListenerOptions | boolean
  ) => {
    const capture = typeof o === "boolean" ? o : !!o?.capture;
    const once = typeof o === "object" && !!o?.once;
    const list = map.get(type) ?? [];
    list.push({ fn, capture, once });
    map.set(type, list);
  };
  const remL = (
    map: Map<string, { fn: EventListener; capture: boolean; once: boolean }[]>,
    type: string,
    fn: EventListener,
    o?: EventListenerOptions | boolean
  ) => {
    const capture = typeof o === "boolean" ? o : !!o?.capture;
    const list = map.get(type) ?? [];
    map.set(
      type,
      list.filter((l) => !(l.fn === fn && l.capture === capture))
    );
  };
  const fireL = (map: Map<string, { fn: EventListener; capture: boolean; once: boolean }[]>, type: string, ev: Record<string, unknown>) => {
    const list = [...(map.get(type) ?? [])];
    for (const l of list) {
      if (l.once) remL(map, type, l.fn, l.capture);
      l.fn(ev as unknown as Event);
    }
  };

  let curScrollX = 0;
  let curScrollY = opts.scrollY ?? 0;

  const parentObj = {
    postMessage(msg: unknown, targetOrigin: string) {
      posted.push({ msg, origin: targetOrigin });
    },
  };

  const doc: Record<string, unknown> = {
    documentElement: html,
    head,
    body,
    defaultView: null as unknown,
    title: "My Page",
    readyState: opts.readyState ?? "complete",
    adoptedStyleSheets: [] as FakeStyleSheet[],
    createElement: (tag: string) => new FakeReaderEl(tag),
    importNode: (n: FakeReaderEl) => n.cloneNode(true),
    querySelector: (sel: string) => html.querySelector(sel),
    querySelectorAll: (sel: string) => html.querySelectorAll(sel),
    getElementById: (id: string) => body.children.find((c) => c.getAttribute("id") === id) ?? null,
    elementFromPoint: () => body,
    addEventListener: (t: string, fn: EventListener, o?: AddEventListenerOptions | boolean) => addL(docListeners, t, fn, o),
    removeEventListener: (t: string, fn: EventListener, o?: EventListenerOptions | boolean) => remL(docListeners, t, fn, o),
  };

  const fakeWin: Record<string, unknown> = {
    document: doc,
    location: loc,
    history: hist,
    innerWidth: 1000,
    innerHeight: 800,
    get scrollX() {
      return curScrollX;
    },
    get scrollY() {
      return curScrollY;
    },
    scrollBy(o: { top?: number }) {
      const dy = o.top ?? 0;
      curScrollY += dy;
      scrollBys.push({ top: dy });
    },
    scrollTo(o: { left?: number; top?: number } | number, y?: number) {
      if (typeof o === "number") {
        curScrollX = o;
        curScrollY = y ?? 0;
      } else {
        curScrollX = o.left ?? curScrollX;
        curScrollY = o.top ?? curScrollY;
      }
      scrollTos.push({ left: curScrollX, top: curScrollY });
    },
    print() {
      prints++;
    },
    focus() {
      focuses++;
    },
    open(u: string) {
      windowOpens.push(u);
      return null;
    },
    addEventListener: (t: string, fn: EventListener, o?: AddEventListenerOptions | boolean) => addL(winListeners, t, fn, o),
    removeEventListener: (t: string, fn: EventListener, o?: EventListenerOptions | boolean) => remL(winListeners, t, fn, o),
    dispatchEvent: (ev: Event) => {
      fireL(winListeners, ev.type, ev as unknown as Record<string, unknown>);
      return true;
    },
    navigation: {
      entries: () => Array.from({ length: opts.navEntries ?? 1 }),
      addEventListener(type: string, fn: EventListener) {
        const list = navListeners.get(type) ?? [];
        list.push(fn);
        navListeners.set(type, list);
      },
    },
    getComputedStyle(el: FakeReaderEl) {
      if (el === html) {
        return {
          backgroundColor: opts.rootBg ?? "rgb(255, 255, 255)",
          backgroundImage: opts.rootImg ?? "none",
          backgroundSize: opts.rootSize ?? "auto",
          backgroundPosition: "0% 0%",
          backgroundRepeat: opts.rootRepeat ?? "repeat",
          backgroundAttachment: opts.rootAttach ?? "scroll",
          overflowY: "visible",
          height: "auto",
          minHeight: "0px",
          paddingTop: "0px",
          paddingBottom: "0px",
        };
      }
      return {
        backgroundColor: opts.bodyBg ?? "transparent",
        backgroundImage: "none",
        backgroundSize: "auto",
        backgroundPosition: "0% 0%",
        backgroundRepeat: "repeat",
        backgroundAttachment: "scroll",
        overflowY: "visible",
        height: "auto",
        minHeight: "0px",
        paddingTop: "0px",
        paddingBottom: "0px",
      };
    },
    sessionStorage: {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => storage.set(k, v),
      removeItem: (k: string) => storage.delete(k),
    },
    PerformanceObserver: opts.fcpAvailable
      ? Object.assign(
          class {
            constructor(cb: (list: { getEntriesByName: (n: string) => unknown[] }) => void) {
              perfObservers.push({ cb });
            }
            observe() {}
            disconnect() {}
          },
          { supportedEntryTypes: ["paint"] }
        )
      : undefined,
  };

  const parentRef = opts.standalone ? fakeWin : parentObj;
  const topRef = opts.nested ? { otherTop: true } : parentRef;
  fakeWin.parent = parentRef;
  fakeWin.top = topRef;
  doc.defaultView = fakeWin;

  saved.set("window", fakeWin);
  saved.set("parent", parentRef);
  saved.set("top", topRef);
  saved.set("document", doc);
  saved.set("location", loc);
  saved.set("history", hist);
  saved.set("History", FakeHistory);
  saved.set("navigator", { platform: opts.mac ? "MacIntel" : "Linux x86_64", userAgent: opts.mac ? "Mac" : "Linux" });
  saved.set("sessionStorage", fakeWin.sessionStorage);
  saved.set("Element", FakeReaderEl);
  saved.set(
    "DOMParser",
    class {
      parseFromString() {
        const nh = new FakeReaderEl("html");
        const nhead = new FakeReaderEl("head");
        const nbody = new FakeReaderEl("body");
        nh.append(nhead, nbody);
        return {
          documentElement: nh,
          head: nhead,
          body: nbody,
          title: "Patched",
          querySelectorAll: (sel: string) => nh.querySelectorAll(sel),
        };
      }
    }
  );
  saved.set("CSSStyleSheet", FakeStyleSheet);
  saved.set(
    "MutationObserver",
    class {
      constructor(private cb: (r: unknown[]) => void) {}
      observe(target: unknown) {
        mutObservers.push({ cb: this.cb, target });
      }
      disconnect() {}
    }
  );
  saved.set(
    "ResizeObserver",
    class {
      constructor(private cb: () => void) {}
      observe(target: unknown) {
        resizeObservers.push({ cb: this.cb, target });
      }
      disconnect() {}
    }
  );
  saved.set("PerformanceObserver", fakeWin.PerformanceObserver);
  saved.set("performance", { getEntriesByName: () => [] });
  saved.set("matchMedia", () => ({ matches: false, addEventListener: () => {} }));
  saved.set("getComputedStyle", fakeWin.getComputedStyle);
  saved.set("requestAnimationFrame", (fn: () => void) => {
    rafs.push(fn);
    return rafs.length;
  });
  saved.set("addEventListener", fakeWin.addEventListener);
  saved.set("removeEventListener", fakeWin.removeEventListener);
  saved.set("dispatchEvent", fakeWin.dispatchEvent);
  Object.defineProperty(globalThis, "scrollX", { get: () => curScrollX, configurable: true });
  Object.defineProperty(globalThis, "scrollY", { get: () => curScrollY, configurable: true });
  saved.set("innerWidth", 1000);
  saved.set("innerHeight", 800);
  saved.set("scrollBy", fakeWin.scrollBy);
  saved.set("scrollTo", fakeWin.scrollTo);
  saved.set("print", fakeWin.print);
  saved.set("focus", fakeWin.focus);
  saved.set(
    "fetch",
    opts.fetchImpl ??
      (async () => ({
        ok: true,
        text: async () => "<!doctype html><html><head><title>Patched</title></head><body><p>Patched</p></body></html>",
        blob: async () => new Blob(["img"], { type: "image/png" }),
      }))
  );

  const origConsoleError = console.error;
  console.error = (...args: unknown[]) => consoleErrors.push(args);

  return {
    win: fakeWin,
    parent: parentRef,
    doc,
    html,
    head,
    body,
    loc,
    hist,
    posted,
    rafs,
    mutObservers,
    resizeObservers,
    perfObservers,
    replaceHistoryCalls,
    pushHistoryCalls,
    locReplaces,
    locAssigns,
    windowOpens,
    scrollBys,
    scrollTos,
    consoleErrors,
    getPrints: () => prints,
    getFocuses: () => focuses,
    setScrollY: (y: number) => {
      curScrollY = y;
    },
    fireWin: (type: string, ev: Record<string, unknown> = {}) => fireL(winListeners, type, { type, ...ev }),
    fireDoc: (type: string, ev: Record<string, unknown> = {}) => fireL(docListeners, type, { type, ...ev }),
    fireNav: (ev: Record<string, unknown>) => {
      for (const fn of navListeners.get("navigate") ?? []) fn(ev as unknown as Event);
    },
    flushRafs(limit = 6) {
      for (let i = 0; i < limit && rafs.length > 0; i++) {
        const batch = rafs.splice(0);
        for (const fn of batch) fn();
      }
    },
    restore() {
      console.error = origConsoleError;
      saved.restore();
    },
  };
}

export function makeConfig(overrides: Partial<ReaderConfig> = {}): ReaderConfig {
  return {
    shell: "https://app.example.com",
    prefix: "/d/doc1/",
    address: "https://app.example.com/ada/doc1",
    src: sourceDigest("<p>init</p>"),
    worker: false,
    editor: {
      src: "/erga/frame.js",
      integrity: "sha256-frame",
      preload: ["/erga/chunk.js"],
      text: ["/erga/text.js"],
      tools: { src: "/erga/tools.js", integrity: "sha256-tools", preload: [] },
      fonts: "/erga/fonts.css",
      map: { "/erga/chunk.js": "sha256-chunk", "/erga/text.js": "sha256-text" },
    },
    ...overrides,
  };
}
