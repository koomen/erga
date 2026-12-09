// Reusable lightweight DOM harness for client/inline/* oracles.

// ------------------------------------------------------------------ compact DOM harness

export type EvFn = (e: DomEv) => void;

export interface DomEv {
  type: string;
  target?: unknown;
  key?: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
  pointerType?: string;
  clientX?: number;
  clientY?: number;
  detail?: number;
  defaultPrevented: boolean;
  stopped: boolean;
  composedPath(): unknown[];
  preventDefault(): void;
  stopPropagation(): void;
}

export function mkEv(type: string, init: Partial<DomEv> = {}): DomEv {
  const ev: DomEv = {
    type,
    defaultPrevented: false,
    stopped: false,
    composedPath() {
      const out: unknown[] = [];
      let cur = ev.target as DomEl | null | undefined;
      while (cur && typeof cur == "object") {
        out.push(cur);
        cur = cur.parentElement;
      }
      return out;
    },
    preventDefault() {
      ev.defaultPrevented = true;
    },
    stopPropagation() {
      ev.stopped = true;
    },
    ...init,
  };
  return ev;
}

export class DomClassList {
  private s = new Set<string>();
  setStr(v: string) {
    this.s = new Set(v.split(/\s+/).filter(Boolean));
  }
  add(...xs: string[]) {
    for (const x of xs) if (x) this.s.add(x);
  }
  remove(...xs: string[]) {
    for (const x of xs) this.s.delete(x);
  }
  contains(x: string) {
    return this.s.has(x);
  }
  toggle(x: string, force?: boolean) {
    const on = force !== undefined ? force : !this.s.has(x);
    if (on) this.s.add(x);
    else this.s.delete(x);
    return on;
  }
}

export class DomStyle {
  props: Record<string, string> = {};
  cssText = "";
  display = "";
  top = "";
  left = "";
  backgroundColor = "";
  overflowY = "";
  setProperty(k: string, v: string) {
    this.props[k] = v;
  }
  getPropertyValue(k: string) {
    return this.props[k] ?? "";
  }
  removeProperty(k: string) {
    delete this.props[k];
  }
}

export class DomEl {
  tagName: string;
  id = "";
  hidden = false;
  inert = false;
  open = false;
  value = "";
  textContent = "";
  innerHTMLStr = "";
  href = "";
  src = "";
  alt = "";
  name = "";
  contentProp = "";
  clientWidth = 0;
  offsetWidth = 160;
  scrollTop = 0;
  scrollHeight = 500;
  rect = { left: 100, top: 40, right: 200, bottom: 70, width: 100, height: 30 };
  classList = new DomClassList();
  style = new DomStyle();
  dataset: Record<string, string> = {};
  attrs: Record<string, string> = {};
  children: DomEl[] = [];
  parentElement: DomEl | null = null;
  shadowRoot: DomEl | null = null;
  tplContent?: DomEl;
  listeners = new Map<string, EvFn[]>();
  docRef?: DomDoc;
  constructor(tag: string, docRef?: DomDoc) {
    this.tagName = tag.toUpperCase();
    this.docRef = docRef;
    if (this.tagName == "TEMPLATE") this.tplContent = new DomEl("fragment", docRef);
  }
  get innerHTML() {
    return this.innerHTMLStr;
  }
  set innerHTML(v: string) {
    this.innerHTMLStr = v;
    if (v.includes("<dialog") && v.includes("providers")) {
      this.children = [];
      const dlg = new DomEl("dialog", this.docRef);
      const close = new DomEl("button", this.docRef);
      close.className = "close";
      const providers = new DomEl("div", this.docRef);
      providers.className = "providers";
      dlg.append(close, providers);
      this.append(dlg);
    }
  }
  get content(): unknown {
    return this.tagName == "TEMPLATE" ? this.tplContent! : this.contentProp;
  }
  set content(v: unknown) {
    if (this.tagName != "TEMPLATE") this.contentProp = String(v ?? "");
  }
  get className() {
    return "";
  }
  set className(v: string) {
    this.classList.setStr(v);
  }
  get previousElementSibling(): DomEl | null {
    if (!this.parentElement) return null;
    const i = this.parentElement.children.indexOf(this);
    return i > 0 ? this.parentElement.children[i - 1]! : null;
  }
  attachShadow(_init: { mode: string }) {
    this.shadowRoot = new DomEl("shadow", this.docRef);
    return this.shadowRoot;
  }
  append(...nodes: (DomEl | string)[]) {
    for (const n of nodes) {
      if (typeof n == "string") {
        this.textContent += n;
        continue;
      }
      if (n.tagName == "FRAGMENT") {
        for (const c of [...n.children]) this.append(c);
        continue;
      }
      if (n.parentElement) n.parentElement.children = n.parentElement.children.filter((c) => c != n);
      n.parentElement = this;
      this.children.push(n);
    }
  }
  appendChild(n: DomEl) {
    this.append(n);
    return n;
  }
  prepend(n: DomEl) {
    if (n.parentElement) n.parentElement.children = n.parentElement.children.filter((c) => c != n);
    n.parentElement = this;
    this.children.unshift(n);
  }
  remove() {
    if (!this.parentElement) return;
    this.parentElement.children = this.parentElement.children.filter((c) => c != this);
    this.parentElement = null;
  }
  setAttribute(k: string, v: string) {
    this.attrs[k] = v;
    if (k == "id") this.id = v;
    if (k == "href") this.href = v;
    if (k == "src") this.src = v;
    if (k == "name") this.name = v;
    if (k == "class") this.classList.setStr(v);
    if (k.startsWith("data-")) {
      const camel = k.slice(5).replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
      this.dataset[camel] = v;
    }
  }
  getAttribute(k: string): string | null {
    if (k in this.attrs) return this.attrs[k]!;
    if (k == "id" && this.id) return this.id;
    if (k == "href" && this.href) return this.href;
    if (k == "src" && this.src) return this.src;
    if (k == "name" && this.name) return this.name;
    if (k.startsWith("data-")) {
      const camel = k.slice(5).replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
      if (camel in this.dataset) return this.dataset[camel]!;
    }
    return null;
  }
  hasAttribute(k: string) {
    return this.getAttribute(k) !== null;
  }
  removeAttribute(k: string) {
    delete this.attrs[k];
  }
  toggleAttribute(k: string, force?: boolean) {
    const on = force !== undefined ? force : !this.hasAttribute(k);
    if (on) this.setAttribute(k, "");
    else this.removeAttribute(k);
    return on;
  }
  getBoundingClientRect() {
    return this.rect;
  }
  getClientRects() {
    return this.hidden ? [] : [this.rect];
  }
  focus() {
    if (this.docRef) this.docRef.activeElement = this;
  }
  showModal() {
    this.open = true;
  }
  close() {
    this.open = false;
  }
  contains(n: DomEl | null): boolean {
    let cur: DomEl | null = n;
    while (cur) {
      if (cur == this) return true;
      cur = cur.parentElement;
    }
    return false;
  }
  closest(sel: string): DomEl | null {
    let cur: DomEl | null = this;
    while (cur) {
      if (matchSel(cur, sel)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }
  querySelector(sel: string): DomEl | null {
    return this.querySelectorAll(sel)[0] ?? null;
  }
  querySelectorAll(sel: string): DomEl[] {
    const out: DomEl[] = [];
    const walk = (n: DomEl) => {
      for (const c of n.children) {
        if (matchSel(c, sel)) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }
  addEventListener(type: string, fn: EvFn) {
    const arr = this.listeners.get(type) ?? [];
    arr.push(fn);
    this.listeners.set(type, arr);
  }
  removeEventListener(type: string, fn: EvFn) {
    const arr = this.listeners.get(type);
    if (arr)
      this.listeners.set(
        type,
        arr.filter((f) => f != fn)
      );
  }
  dispatchEvent(ev: DomEv) {
    if (!ev.target) ev.target = this;
    for (const fn of [...(this.listeners.get(ev.type) ?? [])]) fn(ev);
    return !ev.defaultPrevented;
  }
  click(detail = 1) {
    this.dispatchEvent(mkEv("click", { target: this, detail }));
  }
}

function matchSingle(el: DomEl, s: string): boolean {
  const t = s.trim();
  if (!t) return false;
  if (t.startsWith("#")) return el.id == t.slice(1);
  if (t.startsWith(".")) return el.classList.contains(t.slice(1));
  if (t.startsWith("[") && t.endsWith("]")) {
    const inner = t.slice(1, -1);
    const eq = inner.indexOf("=");
    if (eq < 0) return el.hasAttribute(inner);
    const k = inner.slice(0, eq).trim();
    const v = inner
      .slice(eq + 1)
      .trim()
      .replace(/^["']|["']$/g, "");
    return el.getAttribute(k) == v;
  }
  const dot = t.indexOf(".");
  if (dot > 0) return el.tagName == t.slice(0, dot).toUpperCase() && el.classList.contains(t.slice(dot + 1));
  const br = t.indexOf("[");
  if (br > 0) return el.tagName == t.slice(0, br).toUpperCase() && matchSingle(el, t.slice(br));
  return el.tagName == t.toUpperCase();
}

function matchSel(el: DomEl, sel: string): boolean {
  for (const part of sel.split(",")) {
    const tokens = part.trim().split(/\s+/);
    const last = tokens[tokens.length - 1]!;
    if (!matchSingle(el, last)) continue;
    if (tokens.length == 1) return true;
    let cur = el.parentElement;
    let i = tokens.length - 2;
    while (cur && i >= 0) {
      if (matchSingle(cur, tokens[i]!)) i--;
      cur = cur.parentElement;
    }
    if (i < 0) return true;
  }
  return false;
}

export class DomDoc {
  documentElement: DomEl;
  head: DomEl;
  body: DomEl;
  currentScript: DomEl | null = null;
  activeElement: DomEl | null = null;
  listeners = new Map<string, EvFn[]>();
  constructor() {
    this.documentElement = new DomEl("html", this);
    this.head = new DomEl("head", this);
    this.body = new DomEl("body", this);
    this.documentElement.append(this.head, this.body);
  }
  createElement(tag: string) {
    return new DomEl(tag, this);
  }
  getElementById(id: string) {
    return this.documentElement.querySelector(`#${id}`);
  }
  querySelector(sel: string) {
    return this.documentElement.querySelector(sel);
  }
  querySelectorAll(sel: string) {
    return this.documentElement.querySelectorAll(sel);
  }
  addEventListener(type: string, fn: EvFn) {
    const arr = this.listeners.get(type) ?? [];
    arr.push(fn);
    this.listeners.set(type, arr);
  }
  removeEventListener(type: string, fn: EvFn) {
    const arr = this.listeners.get(type);
    if (arr)
      this.listeners.set(
        type,
        arr.filter((f) => f != fn)
      );
  }
  dispatchEvent(ev: DomEv) {
    for (const fn of [...(this.listeners.get(ev.type) ?? [])]) fn(ev);
    return !ev.defaultPrevented;
  }
}

export interface Env {
  doc: DomDoc;
  storage: Map<string, string>;
  session: Map<string, string>;
  winListeners: Map<string, EvFn[]>;
  customEvents: Array<{ type: string; detail: unknown }>;
  timers: Map<number, { fn: () => void; ms: number }>;
  rafQueue: Array<() => void>;
  resizeObservers: Array<{ cb: (entries: unknown[], obs: { disconnect(): void }) => void; disconnected: boolean }>;
  mutObservers: Array<() => void>;
  darkChangeListeners: Array<() => void>;
  darkMode: boolean;
  narrow: boolean;
  coarse: boolean;
  dispatchWindow(ev: DomEv): void;
  flushRaf(): void;
  triggerResize(): void;
  triggerMutation(): void;
  teardown(): void;
}

export function makeEnv(opts: {
  origin?: string;
  pathname?: string;
  search?: string;
  hash?: string;
  innerWidth?: number;
  clientWidth?: number;
  darkMode?: boolean;
  narrow?: boolean;
  coarse?: boolean;
  storageThrows?: boolean;
  initialStorage?: Record<string, string>;
  initialSession?: Record<string, string>;
  fetchHandler?: (url: string, init?: RequestInit) => Promise<Response>;
  docId?: string;
}): Env {
  const g = globalThis as Record<string, unknown>;
  const keys = [
    "window",
    "document",
    "location",
    "localStorage",
    "sessionStorage",
    "innerWidth",
    "innerHeight",
    "matchMedia",
    "getComputedStyle",
    "ResizeObserver",
    "MutationObserver",
    "CustomEvent",
    "requestAnimationFrame",
    "setTimeout",
    "clearTimeout",
    "addEventListener",
    "removeEventListener",
    "dispatchEvent",
    "fetch",
    "ergaLLM",
    "erga",
    "ergaAgent",
    "ergaLayoutEarly",
    "ergaFrames",
    "ergaQuickSearch",
  ];
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const k of keys) saved.set(k, Object.getOwnPropertyDescriptor(g, k));

  const doc = new DomDoc();
  doc.documentElement.clientWidth = opts.clientWidth ?? opts.innerWidth ?? 1200;
  if (opts.docId) {
    const m = doc.createElement("meta");
    m.name = "erga-doc";
    m.contentProp = opts.docId;
    doc.head.append(m);
  }

  const storage = new Map<string, string>(Object.entries(opts.initialStorage ?? {}));
  const session = new Map<string, string>(Object.entries(opts.initialSession ?? {}));
  const mkStore = (m: Map<string, string>) => ({
    getItem(k: string) {
      if (opts.storageThrows) throw new Error("blocked");
      return m.has(k) ? m.get(k)! : null;
    },
    setItem(k: string, v: string) {
      if (opts.storageThrows) throw new Error("blocked");
      m.set(k, v);
    },
    removeItem(k: string) {
      if (opts.storageThrows) throw new Error("blocked");
      m.delete(k);
    },
  });

  const winListeners = new Map<string, EvFn[]>();
  const customEvents: Array<{ type: string; detail: unknown }> = [];
  const timers = new Map<number, { fn: () => void; ms: number }>();
  let timerSeq = 0;
  const rafQueue: Array<() => void> = [];
  const resizeObservers: Array<{ cb: (entries: unknown[], obs: { disconnect(): void }) => void; disconnected: boolean }> = [];
  const mutObservers: Array<() => void> = [];
  const darkChangeListeners: Array<() => void> = [];

  const env: Env = {
    doc,
    storage,
    session,
    winListeners,
    customEvents,
    timers,
    rafQueue,
    resizeObservers,
    mutObservers,
    darkChangeListeners,
    darkMode: opts.darkMode ?? false,
    narrow: opts.narrow ?? false,
    coarse: opts.coarse ?? false,
    dispatchWindow(ev: DomEv) {
      for (const fn of [...(winListeners.get(ev.type) ?? [])]) fn(ev);
    },
    flushRaf() {
      const batch = rafQueue.splice(0);
      for (const fn of batch) fn();
    },
    triggerResize() {
      for (const ro of resizeObservers) {
        if (!ro.disconnected)
          ro.cb([], {
            disconnect() {
              ro.disconnected = true;
            },
          });
      }
    },
    triggerMutation() {
      for (const cb of mutObservers) cb();
    },
    teardown() {
      for (const k of keys) {
        const d = saved.get(k);
        if (d) Object.defineProperty(g, k, d);
        else delete g[k];
      }
    },
  };

  const origin = opts.origin ?? "https://site.example.com";
  const pathname = opts.pathname ?? "/about";
  const search = opts.search ?? "?tab=1";
  const hash = opts.hash ?? "#sec";
  const define = (k: string, v: unknown) => Object.defineProperty(g, k, { value: v, configurable: true, writable: true });
  define("window", g);
  define("document", doc);
  define("location", { origin, pathname, search, hash, href: `${origin}${pathname}${search}${hash}` });
  define("localStorage", mkStore(storage));
  define("sessionStorage", mkStore(session));
  define("innerWidth", opts.innerWidth ?? 1200);
  define("innerHeight", 800);
  define("matchMedia", (q: string) => {
    if (q.includes("prefers-color-scheme: dark"))
      return {
        get matches() {
          return env.darkMode;
        },
        addEventListener(_t: string, fn: () => void) {
          darkChangeListeners.push(fn);
        },
      };
    if (q.includes("759.98"))
      return {
        get matches() {
          return env.narrow;
        },
        addEventListener() {},
      };
    if (q.includes("pointer: coarse"))
      return {
        get matches() {
          return env.coarse;
        },
        addEventListener() {},
      };
    return { matches: false, addEventListener() {} };
  });
  define("getComputedStyle", (el?: DomEl) => ({
    paddingLeft: "0px",
    paddingRight: "0px",
    backgroundColor: el?.style?.backgroundColor ?? "",
    overflowY: el?.style?.overflowY ?? "",
  }));
  define(
    "ResizeObserver",
    class {
      private entry: { cb: (entries: unknown[], obs: { disconnect(): void }) => void; disconnected: boolean };
      constructor(cb: (entries: unknown[], obs: { disconnect(): void }) => void) {
        this.entry = { cb, disconnected: false };
        resizeObservers.push(this.entry);
      }
      observe() {}
      disconnect() {
        this.entry.disconnected = true;
      }
    }
  );
  define(
    "MutationObserver",
    class {
      constructor(cb: () => void) {
        mutObservers.push(cb);
      }
      observe() {}
      disconnect() {}
    }
  );
  define(
    "CustomEvent",
    class {
      type: string;
      detail: unknown;
      constructor(type: string, init?: { detail?: unknown }) {
        this.type = type;
        this.detail = init?.detail;
      }
    }
  );
  define("requestAnimationFrame", (fn: () => void) => {
    rafQueue.push(fn);
    return rafQueue.length;
  });
  define("setTimeout", (fn: () => void, ms = 0) => {
    const id = ++timerSeq;
    timers.set(id, { fn, ms });
    return id;
  });
  define("clearTimeout", (id?: number) => {
    if (id != null) timers.delete(id);
  });
  const addWin = (type: string, fn: EvFn) => {
    const arr = winListeners.get(type) ?? [];
    arr.push(fn);
    winListeners.set(type, arr);
  };
  const remWin = (type: string, fn: EvFn) => {
    const arr = winListeners.get(type);
    if (arr)
      winListeners.set(
        type,
        arr.filter((f) => f != fn)
      );
  };
  define("addEventListener", addWin);
  define("removeEventListener", remWin);
  define("dispatchEvent", (e: DomEv | { type: string; detail?: unknown }) => {
    if ("detail" in e) customEvents.push({ type: e.type, detail: e.detail });
    env.dispatchWindow(e as DomEv);
    return true;
  });
  if (opts.fetchHandler) define("fetch", opts.fetchHandler);
  delete g.ergaLLM;
  delete g.erga;
  delete g.ergaAgent;
  delete g.ergaLayoutEarly;
  delete g.ergaFrames;
  delete g.ergaQuickSearch;

  return env;
}
