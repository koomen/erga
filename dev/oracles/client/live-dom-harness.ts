// Minimal deterministic DOM + virtual clock harness for client/live/live.ts oracles.
// Keeps every timer, Date.now(), EventTarget, Element subclass, and storage call in-memory
// so zero real timers or global mutations leak out of teardown().

import type { Live } from "../../../client/live/client.ts";

export type Listener = { fn: (ev: unknown) => void; once: boolean };

export class FakeEventTarget {
  listeners = new Map<string, Listener[]>();
  addEventListener(type: string, fn: (ev: unknown) => void, opts?: boolean | { once?: boolean; capture?: boolean; passive?: boolean }) {
    const once = typeof opts == "object" && !!opts?.once;
    const list = this.listeners.get(type) ?? [];
    list.push({ fn, once });
    this.listeners.set(type, list);
  }
  dispatchEvent(ev: { type: string }) {
    const list = [...(this.listeners.get(ev.type) ?? [])];
    for (const item of list) {
      if (item.once) {
        const cur = this.listeners.get(ev.type);
        if (cur) {
          const idx = cur.indexOf(item);
          if (idx >= 0) cur.splice(idx, 1);
        }
      }
      item.fn(ev);
    }
    return true;
  }
}

export class FakeElement extends FakeEventTarget {
  tagName: string;
  id = "";
  className = "";
  attrs = new Map<string, string>();
  dataset: Record<string, string> = {};
  style: Record<string, string> = { cssText: "", pointerEvents: "" };
  children: FakeElement[] = [];
  parentElement: FakeElement | null = null;
  textContent = "";
  content = "";
  href = "";
  scrollTop = 0;
  scrollLeft = 0;
  scrollHeight = 0;
  clientHeight = 0;
  offsetParent: FakeElement | null = null;
  onload: (() => void) | null = null;
  focused = false;
  focusOpts: unknown = null;
  doc: FakeDocument;

  constructor(doc: FakeDocument, tag: string) {
    super();
    this.doc = doc;
    this.tagName = tag.toUpperCase();
    this.offsetParent = this;
  }

  getAttribute(name: string): string | null {
    if (name == "id") return this.id || null;
    if (name == "href") return this.attrs.get("href") ?? (this.href || null);
    return this.attrs.get(name) ?? null;
  }

  setAttribute(name: string, val: string) {
    this.attrs.set(name, val);
    if (name == "id") this.id = val;
    if (name == "href") this.href = val;
    if (name == "content") this.content = val;
    if (name.startsWith("data-")) {
      const camel = name.slice(5).replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
      this.dataset[camel] = val;
    }
  }

  append(...nodes: (FakeElement | string)[]) {
    for (const n of nodes) {
      if (typeof n == "string") {
        this.textContent += n;
      } else {
        n.remove();
        n.parentElement = this;
        this.children.push(n);
      }
    }
  }

  replaceChildren(...nodes: (FakeElement | string)[]) {
    for (const c of this.children) c.parentElement = null;
    this.children = [];
    this.textContent = "";
    this.append(...nodes);
  }

  remove() {
    if (!this.parentElement) return;
    const idx = this.parentElement.children.indexOf(this);
    if (idx >= 0) this.parentElement.children.splice(idx, 1);
    this.parentElement = null;
  }

  after(node: FakeElement) {
    if (!this.parentElement) return;
    node.remove();
    const idx = this.parentElement.children.indexOf(this);
    node.parentElement = this.parentElement;
    this.parentElement.children.splice(idx + 1, 0, node);
  }

  cloneNode(): FakeElement {
    const copy = new FakeElement(this.doc, this.tagName);
    copy.id = this.id;
    copy.className = this.className;
    copy.attrs = new Map(this.attrs);
    copy.dataset = { ...this.dataset };
    copy.href = this.href;
    copy.content = this.content;
    return copy;
  }

  matches(sel: string): boolean {
    if (sel == "*") return true;
    if (sel == "[data-live-skip]") return this.attrs.has("data-live-skip");
    if (sel == '[data-erga-account="in"]') return this.attrs.get("data-erga-account") == "in";
    if (sel == 'meta[name="erga-build"]') return this.tagName == "META" && this.attrs.get("name") == "erga-build";
    if (sel == "script[src]") return this.tagName == "SCRIPT" && this.attrs.has("src");
    if (sel == 'link[rel="stylesheet"]') return this.tagName == "LINK" && this.attrs.get("rel") == "stylesheet";
    if (sel == "a") return this.tagName == "A";
    if (sel.startsWith("#")) return this.id == sel.slice(1).replace(/\\(.)/g, "$1");
    const m = sel.match(/^([a-z]+):nth-child\((\d+)\)$/);
    if (m) {
      if (this.tagName.toLowerCase() != m[1] || !this.parentElement) return false;
      return this.parentElement.children.indexOf(this) + 1 == Number(m[2]);
    }
    return this.tagName.toLowerCase() == sel.toLowerCase();
  }

  closest(sel: string): FakeElement | null {
    for (let e: FakeElement | null = this; e; e = e.parentElement) if (e.matches(sel)) return e;
    return null;
  }

  querySelectorAll(sel: string): FakeElement[] {
    if (sel.includes(">")) {
      const parts = sel.split(">").map((s) => s.trim());
      let cur: FakeElement[] = [];
      const first = parts[0]!;
      if (first == ":root") cur = [this.doc.documentElement];
      else cur = this.querySelectorAll(first);
      for (let i = 1; i < parts.length; i++) {
        const next: FakeElement[] = [];
        for (const p of cur) for (const c of p.children) if (c.matches(parts[i]!)) next.push(c);
        cur = next;
      }
      return cur;
    }
    const out: FakeElement[] = [];
    const walk = (el: FakeElement) => {
      for (const c of el.children) {
        if (c.matches(sel)) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }

  querySelector(sel: string): FakeElement | null {
    return this.querySelectorAll(sel)[0] ?? null;
  }

  focus(opts?: unknown) {
    this.focused = true;
    this.focusOpts = opts ?? null;
    this.doc.activeElement = this;
  }
}

export class FakeInputElement extends FakeElement {
  type: string;
  value = "";
  defaultValue = "";
  checked = false;
  defaultChecked = false;
  selectionStart: number | null = null;
  selectionEnd: number | null = null;
  selectionSet: [number, number] | null = null;
  throwOnSelection = false;

  constructor(doc: FakeDocument, type = "text") {
    super(doc, "input");
    this.type = type;
  }

  setSelectionRange(start: number, end: number) {
    if (this.throwOnSelection) throw new Error("not selectable");
    this.selectionStart = start;
    this.selectionEnd = end;
    this.selectionSet = [start, end];
  }
}

export class FakeTextAreaElement extends FakeElement {
  value = "";
  defaultValue = "";
  selectionStart: number | null = null;
  selectionEnd: number | null = null;
  selectionSet: [number, number] | null = null;

  constructor(doc: FakeDocument) {
    super(doc, "textarea");
  }

  setSelectionRange(start: number, end: number) {
    this.selectionStart = start;
    this.selectionEnd = end;
    this.selectionSet = [start, end];
  }
}

export class FakeSelectElement extends FakeElement {
  options: { value: string; selected: boolean; defaultSelected: boolean }[] = [];

  constructor(doc: FakeDocument) {
    super(doc, "select");
  }

  get value(): string {
    return this.options.find((o) => o.selected)?.value ?? "";
  }
  set value(v: string) {
    for (const o of this.options) o.selected = o.value == v;
  }
}

export class FakeDetailsElement extends FakeElement {
  open = false;
  constructor(doc: FakeDocument) {
    super(doc, "details");
  }
}

export class FakeDocument extends FakeEventTarget {
  documentElement: FakeElement;
  head: FakeElement;
  body: FakeElement;
  scrollingElement: FakeElement;
  activeElement: FakeElement | null = null;
  visibilityState: "visible" | "hidden" = "visible";
  readyState: "loading" | "interactive" | "complete" = "complete";

  constructor() {
    super();
    this.documentElement = new FakeElement(this, "html");
    this.head = new FakeElement(this, "head");
    this.body = new FakeElement(this, "body");
    this.documentElement.append(this.head, this.body);
    this.scrollingElement = this.documentElement;
    this.activeElement = this.body;
  }

  createElement(tag: string): FakeElement {
    const low = tag.toLowerCase();
    if (low == "input") return new FakeInputElement(this);
    if (low == "textarea") return new FakeTextAreaElement(this);
    if (low == "select") return new FakeSelectElement(this);
    if (low == "details") return new FakeDetailsElement(this);
    return new FakeElement(this, low);
  }

  querySelector(sel: string): FakeElement | null {
    return this.documentElement.querySelector(sel);
  }

  querySelectorAll(sel: string): FakeElement[] {
    return this.documentElement.querySelectorAll(sel);
  }

  getElementsByTagName(tag: string): FakeElement[] {
    return this.documentElement.querySelectorAll(tag);
  }
}

export interface LiveHarness {
  doc: FakeDocument;
  win: FakeEventTarget & Record<string, unknown>;
  location: { origin: string; href: string; pathname: string; search: string; hash: string; reload: () => void };
  navigator: { onLine: boolean };
  storage: Map<string, string>;
  storageRejectAbove: number;
  storageThrow: boolean;
  reloaded: number;
  scrollCalls: [number, number][];
  setWindowScroll: (x: number, y: number) => void;
  nowMs: () => number;
  advance: (ms: number) => Promise<void>;
  runIdle: () => Promise<void>;
  flushMicrotasks: (n?: number) => Promise<void>;
  api: () => Live;
  teardown: () => void;
}

let liveLock: Promise<void> = Promise.resolve();
export async function withLiveEnv<T>(
  opts: {
    url?: string;
    fetchImpl: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
    onLine?: boolean;
    readyState?: "loading" | "interactive" | "complete";
    visibility?: "visible" | "hidden";
    withIdle?: boolean;
    pollMs?: number;
    preQueue?: ((l: Live) => void)[];
  },
  fn: (h: LiveHarness) => Promise<T>
): Promise<T> {
  let release!: () => void;
  const prev = liveLock;
  liveLock = new Promise<void>((r) => {
    release = r;
  });
  await prev;

  const g = globalThis as Record<string, unknown>;
  const savedKeys = [
    "window",
    "document",
    "location",
    "navigator",
    "sessionStorage",
    "addEventListener",
    "scrollX",
    "scrollY",
    "scrollTo",
    "setTimeout",
    "clearTimeout",
    "setInterval",
    "clearInterval",
    "requestIdleCallback",
    "CSS",
    "HTMLInputElement",
    "HTMLTextAreaElement",
    "HTMLSelectElement",
    "HTMLDetailsElement",
  ];
  const prevGlobals = new Map<string, { has: boolean; val: unknown }>();
  for (const k of savedKeys) prevGlobals.set(k, { has: Object.hasOwn(g, k), val: g[k] });
  const origDateNow = Date.now;
  const origInfo = console.info;
  const origError = console.error;

  try {
    let clock = 1_700_000_000_000;
    let nextTimerId = 1;
    const timers = new Map<number, { at: number; interval: number | null; fn: () => void }>();
    const idleQueue: (() => void)[] = [];

    const vSetTimeout = (fn: () => void, delay = 0) => {
      const id = nextTimerId++;
      timers.set(id, { at: clock + Math.max(0, Number(delay) || 0), interval: null, fn });
      return id;
    };
    const vClearTimeout = (id: number) => {
      timers.delete(id);
    };
    const vSetInterval = (fn: () => void, delay = 0) => {
      const ms = Math.max(1, Number(delay) || 1);
      const id = nextTimerId++;
      timers.set(id, { at: clock + ms, interval: ms, fn });
      return id;
    };
    const vClearInterval = (id: number) => {
      timers.delete(id);
    };
    const vReqIdle = (fn: () => void) => {
      idleQueue.push(fn);
      return idleQueue.length;
    };

    const u = new URL(opts.url ?? "https://app.example.com/docs/1?edit=1#top");
    let reloaded = 0;
    const location = {
      origin: u.origin,
      href: u.href,
      pathname: u.pathname,
      search: u.search,
      hash: u.hash,
      reload: () => {
        reloaded++;
      },
    };
    const navigator = { onLine: opts.onLine ?? true };
    const doc = new FakeDocument();
    doc.readyState = opts.readyState ?? "complete";
    doc.visibilityState = opts.visibility ?? "visible";

    const storage = new Map<string, string>();
    let storageRejectAbove = Number.POSITIVE_INFINITY;
    let storageThrow = false;
    const sessionStorage = {
      getItem: (k: string) => {
        if (storageThrow) throw new Error("storage disabled");
        return storage.get(k) ?? null;
      },
      setItem: (k: string, v: string) => {
        if (storageThrow || v.length > storageRejectAbove) throw new Error("QuotaExceededError");
        storage.set(k, v);
      },
      removeItem: (k: string) => {
        if (storageThrow) throw new Error("storage disabled");
        storage.delete(k);
      },
    };

    const scrollCalls: [number, number][] = [];
    const scrollTo = (x: number, y: number) => {
      scrollCalls.push([x, y]);
      g.scrollX = x;
      g.scrollY = y;
      doc.scrollingElement.scrollLeft = x;
      doc.scrollingElement.scrollTop = y;
    };

    const winTarget = new FakeEventTarget();
    const win = Object.assign(winTarget, {
      fetch: opts.fetchImpl,
      setTimeout: vSetTimeout,
      clearTimeout: vClearTimeout,
      setInterval: vSetInterval,
      clearInterval: vClearInterval,
      ...(opts.withIdle !== false ? { requestIdleCallback: vReqIdle } : {}),
      ...(opts.pollMs !== undefined ? { __ergaLivePoll: opts.pollMs } : {}),
      ...(opts.preQueue ? { ergaLiveQueue: [...opts.preQueue] } : {}),
    }) as unknown as FakeEventTarget & Record<string, unknown>;

    Date.now = () => clock;
    console.info = () => {};
    console.error = () => {};
    g.window = win;
    g.document = doc;
    g.location = location;
    g.navigator = navigator;
    g.sessionStorage = sessionStorage;
    g.addEventListener = win.addEventListener.bind(win);
    g.scrollX = 0;
    g.scrollY = 0;
    g.scrollTo = scrollTo;
    g.setTimeout = vSetTimeout;
    g.clearTimeout = vClearTimeout;
    g.setInterval = vSetInterval;
    g.clearInterval = vClearInterval;
    if (opts.withIdle !== false) g.requestIdleCallback = vReqIdle;
    else delete g.requestIdleCallback;
    g.CSS = { escape: (s: string) => s.replace(/([^a-zA-Z0-9_-])/g, "\\$1") };
    g.HTMLInputElement = FakeInputElement;
    g.HTMLTextAreaElement = FakeTextAreaElement;
    g.HTMLSelectElement = FakeSelectElement;
    g.HTMLDetailsElement = FakeDetailsElement;

    const flushMicrotasks = async (n = 8) => {
      for (let i = 0; i < n; i++) await Promise.resolve();
    };
    const advance = async (ms: number) => {
      const end = clock + ms;
      for (let guard = 0; guard < 200; guard++) {
        let nextId: number | null = null;
        let nextAt = end + 1;
        for (const [id, t] of timers) {
          if (t.at <= end && t.at < nextAt) {
            nextAt = t.at;
            nextId = id;
          }
        }
        if (nextId == null) break;
        const t = timers.get(nextId)!;
        clock = t.at;
        if (t.interval != null) t.at += t.interval;
        else timers.delete(nextId);
        t.fn();
        await flushMicrotasks(6);
      }
      clock = end;
      await flushMicrotasks(6);
    };
    const runIdle = async () => {
      const q = idleQueue.splice(0);
      for (const cb of q) cb();
      await flushMicrotasks(8);
    };

    const harness: LiveHarness = {
      doc,
      win,
      location,
      navigator,
      storage,
      get storageRejectAbove() {
        return storageRejectAbove;
      },
      set storageRejectAbove(v: number) {
        storageRejectAbove = v;
      },
      get storageThrow() {
        return storageThrow;
      },
      set storageThrow(v: boolean) {
        storageThrow = v;
      },
      get reloaded() {
        return reloaded;
      },
      scrollCalls,
      setWindowScroll: (x, y) => {
        g.scrollX = x;
        g.scrollY = y;
      },
      nowMs: () => clock,
      advance,
      runIdle,
      flushMicrotasks,
      api: () => win.ergaLive as Live,
      teardown: () => {
        timers.clear();
        idleQueue.length = 0;
      },
    };
    try {
      return await fn(harness);
    } finally {
      harness.teardown();
    }
  } finally {
    Date.now = origDateNow;
    console.info = origInfo;
    console.error = origError;
    for (const [k, s] of prevGlobals) {
      if (s.has) g[k] = s.val;
      else delete g[k];
    }
    release();
  }
}
