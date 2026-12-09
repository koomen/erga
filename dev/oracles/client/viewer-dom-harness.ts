// Reusable lightweight DOM & browser harness for client/viewer/* oracles.
// Stubs document, window, location, history, navigator, CSS, URL, localStorage, MutationObserver,
// requestAnimationFrame, and window.ergaFrames with deterministic restore on teardown.

export type Listener = (e: MockEvent) => void;

export interface MockEvent {
  type: string;
  target?: unknown;
  data?: unknown;
  source?: unknown;
  origin?: string;
  key?: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
  isComposing?: boolean;
  button?: number;
  defaultPrevented: boolean;
  stopped: boolean;
  detail?: unknown;
  preventDefault(): void;
  stopPropagation(): void;
  stopImmediatePropagation(): void;
}

export function makeEvent(type: string, init: Partial<MockEvent> = {}): MockEvent {
  const ev: MockEvent = {
    type,
    defaultPrevented: false,
    stopped: false,
    preventDefault() {
      ev.defaultPrevented = true;
    },
    stopPropagation() {
      ev.stopped = true;
    },
    stopImmediatePropagation() {
      ev.stopped = true;
    },
    ...init,
  };
  return ev;
}

export class MockClassList {
  private set = new Set<string>();
  constructor(private sync?: (v: string) => void) {}
  setFromString(s: string) {
    this.set = new Set(s.split(/\s+/).filter(Boolean));
  }
  toString() {
    return [...this.set].join(" ");
  }
  add(...names: string[]) {
    for (const n of names) if (n) this.set.add(n);
    this.sync?.(this.toString());
  }
  remove(...names: string[]) {
    for (const n of names) this.set.delete(n);
    this.sync?.(this.toString());
  }
  contains(n: string) {
    return this.set.has(n);
  }
  toggle(n: string, force?: boolean) {
    const on = force !== undefined ? force : !this.set.has(n);
    if (on) this.set.add(n);
    else this.set.delete(n);
    this.sync?.(this.toString());
    return on;
  }
}

export class MockStyle {
  private props: Record<string, string> = {};
  cssText = "";
  transform = "";
  transformOrigin = "";
  backgroundColor = "";
  backgroundImage = "";
  backgroundSize = "";
  backgroundPosition = "";
  backgroundRepeat = "";
  left = "";
  top = "";
  width = "";
  height = "";
  padding = "";
  margin = "";
  paddingBottom = "";
  transition = "";
  display = "";
  setProperty(name: string, val: string) {
    this.props[name] = val;
  }
  removeProperty(name: string) {
    delete this.props[name];
  }
  getPropertyValue(name: string) {
    return this.props[name] ?? "";
  }
}

function matchesSimple(el: MockEl, sel: string): boolean {
  const s = sel.trim();
  if (!s) return false;
  let rest = s;
  const tagMatch = /^[a-zA-Z][\w-]*/.exec(rest);
  if (tagMatch) {
    if (el.tagName.toLowerCase() != tagMatch[0].toLowerCase()) return false;
    rest = rest.slice(tagMatch[0].length);
  }
  while (rest.length) {
    if (rest[0] == "#") {
      const m = /^#([\w-]+)/.exec(rest);
      if (!m || el.id != m[1]) return false;
      rest = rest.slice(m[0].length);
    } else if (rest[0] == ".") {
      const m = /^\.([\w-]+)/.exec(rest);
      if (!m || !el.classList.contains(m[1]!)) return false;
      rest = rest.slice(m[0].length);
    } else if (rest[0] == "[") {
      const m = /^\[([\w-]+)(?:="([^"]*)")?\]/.exec(rest);
      if (!m) return false;
      const attrVal = el.getAttribute(m[1]!);
      if (m[2] !== undefined ? attrVal != m[2] : attrVal == null) return false;
      rest = rest.slice(m[0].length);
    } else {
      return false;
    }
  }
  return true;
}

function matchesSelector(el: MockEl, selector: string): boolean {
  for (const part of selector.split(",")) {
    const tokens = part.trim().split(/\s+/).filter(Boolean);
    if (!tokens.length) continue;
    if (!matchesSimple(el, tokens[tokens.length - 1]!)) continue;
    let cur: MockEl | null = el.parentElement;
    let idx = tokens.length - 2;
    while (idx >= 0 && cur) {
      if (matchesSimple(cur, tokens[idx]!)) idx--;
      cur = cur.parentElement;
    }
    if (idx < 0) return true;
  }
  return false;
}

export class MockEl {
  tagName: string;
  id = "";
  hidden = false;
  isContentEditable = false;
  offsetHeight = 56;
  offsetWidth = 800;
  dataset: Record<string, string> = {};
  attrs = new Map<string, string>();
  style = new MockStyle();
  children: MockEl[] = [];
  parentElement: MockEl | null = null;
  textContent = "";
  focused = 0;
  selected = 0;
  focusOpts: unknown = undefined;
  requestFullscreen?: () => Promise<void>;
  webkitRequestFullscreen?: () => void;
  classList: MockClassList;
  private listeners = new Map<string, Array<{ fn: Listener; capture: boolean }>>();
  private _html = "";
  private _doc?: MockDocument;

  constructor(tag: string, doc?: MockDocument) {
    this.tagName = tag.toUpperCase();
    this._doc = doc;
    this.classList = new MockClassList();
  }

  get className() {
    return this.classList.toString();
  }
  set className(v: string) {
    this.classList.setFromString(v);
  }
  get isConnected(): boolean {
    if (!this._doc) return false;
    let cur: MockEl | null = this;
    while (cur) {
      if (cur == this._doc.documentElement) return true;
      cur = cur.parentElement;
    }
    return false;
  }
  get firstElementChild(): MockEl | null {
    return this.children[0] ?? null;
  }
  get name() {
    return this.attrs.get("name") ?? "";
  }
  set name(v: string) {
    this.attrs.set("name", v);
  }
  get content() {
    return this.attrs.get("content") ?? "";
  }
  set content(v: string) {
    this.attrs.set("content", v);
  }
  get rel() {
    return this.attrs.get("rel") ?? "";
  }
  set rel(v: string) {
    this.attrs.set("rel", v);
  }
  get href() {
    return this.attrs.get("href") ?? "";
  }
  set href(v: string) {
    this.attrs.set("href", v);
  }
  get type() {
    return this.attrs.get("type") ?? "";
  }
  set type(v: string) {
    this.attrs.set("type", v);
  }

  get innerHTML() {
    return this._html;
  }
  set innerHTML(html: string) {
    this._html = html;
    this.children = [];
    const tagRe = /<(input|span|button|div|p|a|i|b)\b([^>]*)>/gi;
    for (const m of html.matchAll(tagRe)) {
      const tag = m[1]!.toLowerCase();
      const child = this._doc ? this._doc.createElement(tag) : new MockEl(tag);
      const attrStr = m[2] ?? "";
      for (const am of attrStr.matchAll(/([\w-]+)(?:="([^"]*)")?/g)) {
        const k = am[1]!;
        const v = am[2] ?? "";
        if (k == "id") child.id = v;
        else if (k == "class") child.className = v;
        else child.setAttribute(k, v);
      }
      this.appendChild(child);
    }
  }

  getAttribute(k: string): string | null {
    if (k == "id") return this.id || null;
    if (k == "class") return this.className || null;
    return this.attrs.has(k) ? this.attrs.get(k)! : null;
  }
  setAttribute(k: string, v: string) {
    if (k == "id") this.id = v;
    else if (k == "class") this.className = v;
    else this.attrs.set(k, v);
  }
  removeAttribute(k: string) {
    if (k == "id") this.id = "";
    else if (k == "class") this.className = "";
    else this.attrs.delete(k);
  }
  hasAttribute(k: string) {
    return this.getAttribute(k) != null;
  }
  appendChild<T extends MockEl>(child: T): T {
    if (child.parentElement) {
      const idx = child.parentElement.children.indexOf(child);
      if (idx >= 0) child.parentElement.children.splice(idx, 1);
    }
    child.parentElement = this;
    this.children.push(child);
    return child;
  }
  append(...nodes: MockEl[]) {
    for (const n of nodes) this.appendChild(n);
  }
  replaceChildren(...nodes: MockEl[]) {
    for (const c of this.children) c.parentElement = null;
    this.children = [];
    for (const n of nodes) this.appendChild(n);
  }
  replaceWith(node: MockEl) {
    if (!this.parentElement) return;
    const p = this.parentElement;
    const idx = p.children.indexOf(this);
    if (idx >= 0) {
      node.parentElement = p;
      p.children[idx] = node;
      this.parentElement = null;
    }
  }
  remove() {
    if (!this.parentElement) return;
    const idx = this.parentElement.children.indexOf(this);
    if (idx >= 0) this.parentElement.children.splice(idx, 1);
    this.parentElement = null;
  }
  cloneNode(): MockEl {
    const copy = this._doc ? this._doc.createElement(this.tagName.toLowerCase()) : new MockEl(this.tagName.toLowerCase());
    copy.id = this.id;
    copy.className = this.className;
    copy.textContent = this.textContent;
    for (const [k, v] of this.attrs) copy.attrs.set(k, v);
    return copy;
  }
  descendants(): MockEl[] {
    const out: MockEl[] = [];
    for (const c of this.children) {
      out.push(c);
      out.push(...c.descendants());
    }
    return out;
  }
  querySelector(sel: string): MockEl | null {
    for (const d of this.descendants()) if (matchesSelector(d, sel)) return d;
    return null;
  }
  querySelectorAll(sel: string): MockEl[] {
    return this.descendants().filter((d) => matchesSelector(d, sel));
  }
  contains(node: MockEl | null): boolean {
    let cur = node;
    while (cur) {
      if (cur == this) return true;
      cur = cur.parentElement;
    }
    return false;
  }
  closest(sel: string): MockEl | null {
    let cur: MockEl | null = this;
    while (cur) {
      if (matchesSelector(cur, sel)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }
  focus(opts?: unknown) {
    this.focused++;
    this.focusOpts = opts;
    if (this._doc) this._doc.activeElement = this;
  }
  addEventListener(type: string, fn: Listener, opts?: boolean | { capture?: boolean }) {
    const capture = typeof opts == "boolean" ? opts : !!opts?.capture;
    const arr = this.listeners.get(type) ?? [];
    arr.push({ fn, capture });
    this.listeners.set(type, arr);
  }
  removeEventListener(type: string, fn: Listener) {
    const arr = this.listeners.get(type);
    if (!arr) return;
    this.listeners.set(
      type,
      arr.filter((l) => l.fn != fn)
    );
  }
  dispatchEvent(ev: MockEvent): boolean {
    if (!ev.target) ev.target = this;
    for (const { fn } of [...(this.listeners.get(ev.type) ?? [])]) fn(ev);
    return !ev.defaultPrevented;
  }
}

export class MockInputEl extends MockEl {
  value = "";
  selectionStart: number | null = 0;
  selectionEnd: number | null = 0;
  setSelectionRange(start: number, end: number) {
    this.selectionStart = start;
    this.selectionEnd = end;
  }
  select() {
    this.selected++;
    this.selectionStart = 0;
    this.selectionEnd = this.value.length;
  }
}

export class MockTextareaEl extends MockInputEl {}

export class MockDocument {
  documentElement: MockEl;
  head: MockEl;
  body: MockEl;
  title = "Initial Title";
  activeElement: MockEl | null = null;
  hidden = false;
  readyState = "complete";
  fullscreenEnabled = true;
  fullscreenElement: MockEl | null = null;
  webkitFullscreenEnabled: boolean | undefined = undefined;
  webkitFullscreenElement: MockEl | null = null;
  exitFullscreen?: () => Promise<void>;
  webkitExitFullscreen?: () => void;
  private listeners = new Map<string, Array<{ fn: Listener; capture: boolean }>>();

  constructor() {
    this.documentElement = new MockEl("html", this);
    this.head = new MockEl("head", this);
    this.body = new MockEl("body", this);
    this.documentElement.appendChild(this.head);
    this.documentElement.appendChild(this.body);
  }

  createElement(tag: string): MockEl {
    const low = tag.toLowerCase();
    if (low == "input") return new MockInputEl("input", this);
    if (low == "textarea") return new MockTextareaEl("textarea", this);
    return new MockEl(low, this);
  }
  querySelector(sel: string): MockEl | null {
    return this.documentElement.querySelector(sel);
  }
  querySelectorAll(sel: string): MockEl[] {
    return this.documentElement.querySelectorAll(sel);
  }
  getElementById(id: string): MockEl | null {
    for (const d of this.documentElement.descendants()) if (d.id == id) return d;
    return null;
  }
  addEventListener(type: string, fn: Listener, opts?: boolean | { capture?: boolean }) {
    const capture = typeof opts == "boolean" ? opts : !!opts?.capture;
    const arr = this.listeners.get(type) ?? [];
    arr.push({ fn, capture });
    this.listeners.set(type, arr);
  }
  removeEventListener(type: string, fn: Listener) {
    const arr = this.listeners.get(type);
    if (!arr) return;
    this.listeners.set(
      type,
      arr.filter((l) => l.fn != fn)
    );
  }
  dispatchEvent(ev: MockEvent): boolean {
    const arr = [...(this.listeners.get(ev.type) ?? [])];
    for (const { fn } of arr.filter((l) => l.capture)) fn(ev);
    for (const { fn } of arr.filter((l) => !l.capture)) fn(ev);
    return !ev.defaultPrevented;
  }
}

export interface ViewerEnv {
  doc: MockDocument;
  frameEl: MockEl;
  sent: Array<{ msg: unknown; transfer?: unknown[] }>;
  reloads: string[];
  opened: Array<{ url: string; target?: string; features?: string }>;
  assigned: string[];
  historyOps: Array<{ op: "push" | "replace"; state: unknown; url: string }>;
  bandCalls: Array<{ id: string; color: string }>;
  createdUrls: string[];
  revokedUrls: string[];
  rafQueue: Array<() => void>;
  storage: Map<string, string>;
  storageThrows: boolean;
  selection: { isCollapsed: boolean; text: string };
  userActive: boolean | undefined;
  frameScale: number;
  computedPadding: { left: string; right: string };
  cssRejects: Set<string>;
  customEvents: Array<{ type: string; detail: unknown }>;
  locationObj: { origin: string; pathname: string; search: string; hash: string; href: string; assign(u: string): void };
  triggerMutation(): void;
  flushRaf(): void;
  dispatchWindow(ev: MockEvent): boolean;
  dispatchPageMessage(data: unknown, trusted?: boolean): void;
  teardown(): void;
}

export function createViewerEnv(
  opts: {
    origin?: string;
    pathname?: string;
    search?: string;
    hash?: string;
    docId?: string;
    address?: string;
    page?: string;
    title?: string;
    pagesOrigin?: string;
    initialStorage?: Record<string, string>;
    storageThrows?: boolean;
    userActive?: boolean;
    frameScale?: number;
  } = {}
): ViewerEnv {
  const g = globalThis as Record<string, unknown>;
  const savedKeys = [
    "window",
    "document",
    "location",
    "history",
    "navigator",
    "HTMLElement",
    "Element",
    "HTMLInputElement",
    "HTMLTextAreaElement",
    "CustomEvent",
    "MutationObserver",
    "localStorage",
    "CSS",
    "getComputedStyle",
    "requestAnimationFrame",
    "addEventListener",
    "removeEventListener",
    "dispatchEvent",
    "open",
    "getSelection",
    "ergaFrames",
    "ergaWithEdit",
    "ergaBand",
    "ergaPageAddress",
    "ergaShowPage",
  ];
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const k of savedKeys) saved.set(k, Object.getOwnPropertyDescriptor(g, k));
  const origCreateUrl = URL.createObjectURL;
  const origRevokeUrl = URL.revokeObjectURL;

  const doc = new MockDocument();
  const frameEl = doc.createElement("iframe");
  frameEl.id = "frame";
  doc.body.appendChild(frameEl);

  const addMeta = (name: string, content: string) => {
    const m = doc.createElement("meta");
    m.name = name;
    m.content = content;
    doc.head.appendChild(m);
    return m;
  };
  if (opts.docId !== undefined) addMeta("erga-doc", opts.docId);
  if (opts.address !== undefined) addMeta("erga-address", opts.address);
  if (opts.page !== undefined) addMeta("erga-page", opts.page);
  if (opts.title !== undefined) addMeta("erga-title", opts.title);
  if (opts.pagesOrigin !== undefined) addMeta("erga-pages", opts.pagesOrigin);

  const origin = opts.origin ?? "https://erga.example.com";
  const locationObj = {
    origin,
    pathname: opts.pathname ?? "/ada/doc",
    search: opts.search ?? "",
    hash: opts.hash ?? "",
    get href() {
      return `${locationObj.origin}${locationObj.pathname}${locationObj.search}${locationObj.hash}`;
    },
    assign(url: string) {
      env.assigned.push(url);
    },
  };

  const historyObj = {
    state: { keep: 1 } as unknown,
    pushState(state: unknown, _title: string, url: string) {
      historyObj.state = state;
      env.historyOps.push({ op: "push", state, url });
      const u = new URL(url, origin);
      locationObj.pathname = u.pathname;
      locationObj.search = u.search;
      locationObj.hash = u.hash;
    },
    replaceState(state: unknown, _title: string, url: string) {
      historyObj.state = state;
      env.historyOps.push({ op: "replace", state, url });
      const u = new URL(url, origin);
      locationObj.pathname = u.pathname;
      locationObj.search = u.search;
      locationObj.hash = u.hash;
    },
  };

  const winListeners = new Map<string, Array<{ fn: Listener; capture: boolean }>>();
  const mutObservers: Array<() => void> = [];
  let blobSeq = 0;

  const env: ViewerEnv = {
    doc,
    frameEl,
    sent: [],
    reloads: [],
    opened: [],
    assigned: [],
    historyOps: [],
    bandCalls: [],
    createdUrls: [],
    revokedUrls: [],
    rafQueue: [],
    storage: new Map(Object.entries(opts.initialStorage ?? {})),
    storageThrows: opts.storageThrows ?? false,
    selection: { isCollapsed: true, text: "" },
    userActive: opts.userActive,
    frameScale: opts.frameScale ?? 1,
    computedPadding: { left: "0px", right: "0px" },
    cssRejects: new Set<string>(),
    customEvents: [],
    locationObj,
    triggerMutation() {
      for (const cb of [...mutObservers]) cb();
    },
    flushRaf() {
      const q = env.rafQueue.splice(0);
      for (const fn of q) fn();
    },
    dispatchWindow(ev: MockEvent) {
      const arr = [...(winListeners.get(ev.type) ?? [])];
      for (const { fn } of arr.filter((l) => l.capture)) fn(ev);
      for (const { fn } of arr.filter((l) => !l.capture)) fn(ev);
      return !ev.defaultPrevented;
    },
    dispatchPageMessage(data: unknown, trusted = true) {
      env.dispatchWindow(makeEvent("message", { data, source: trusted ? "trusted-frame" : "stranger-frame" }));
    },
    teardown() {
      URL.createObjectURL = origCreateUrl;
      URL.revokeObjectURL = origRevokeUrl;
      for (const k of savedKeys) {
        const desc = saved.get(k);
        if (desc) Object.defineProperty(g, k, desc);
        else delete g[k];
      }
    },
  };

  class MockCustomEvent {
    type: string;
    detail: unknown;
    defaultPrevented = false;
    stopped = false;
    constructor(type: string, init?: { detail?: unknown }) {
      this.type = type;
      this.detail = init?.detail;
    }
    preventDefault() {
      this.defaultPrevented = true;
    }
    stopPropagation() {
      this.stopped = true;
    }
    stopImmediatePropagation() {
      this.stopped = true;
    }
  }

  class MockMutationObserver {
    constructor(cb: () => void) {
      mutObservers.push(cb);
    }
    observe() {}
    disconnect() {}
  }

  const storageObj = {
    getItem(k: string) {
      if (env.storageThrows) throw new Error("storage blocked");
      return env.storage.has(k) ? env.storage.get(k)! : null;
    },
    setItem(k: string, v: string) {
      if (env.storageThrows) throw new Error("storage blocked");
      env.storage.set(k, v);
    },
    removeItem(k: string) {
      if (env.storageThrows) throw new Error("storage blocked");
      env.storage.delete(k);
    },
  };

  const addWin = (type: string, fn: Listener, opts?: boolean | { capture?: boolean }) => {
    const capture = typeof opts == "boolean" ? opts : !!opts?.capture;
    const arr = winListeners.get(type) ?? [];
    arr.push({ fn, capture });
    winListeners.set(type, arr);
  };
  const remWin = (type: string, fn: Listener) => {
    const arr = winListeners.get(type);
    if (!arr) return;
    winListeners.set(
      type,
      arr.filter((l) => l.fn != fn)
    );
  };
  const dispWin = (ev: MockEvent) => {
    if (ev instanceof MockCustomEvent) env.customEvents.push({ type: ev.type, detail: ev.detail });
    return env.dispatchWindow(ev);
  };

  const navObj = {
    platform: navigator?.platform ?? "MacIntel",
    userAgent: navigator?.userAgent ?? "",
    get userActivation() {
      return env.userActive === undefined ? undefined : { isActive: env.userActive };
    },
  };

  const define = (k: string, value: unknown) => Object.defineProperty(g, k, { value, configurable: true, writable: true });
  define("window", g);
  define("document", doc);
  define("location", locationObj);
  define("history", historyObj);
  define("navigator", navObj);
  define("HTMLElement", MockEl);
  define("Element", MockEl);
  define("HTMLInputElement", MockInputEl);
  define("HTMLTextAreaElement", MockTextareaEl);
  define("CustomEvent", MockCustomEvent);
  define("MutationObserver", MockMutationObserver);
  define("localStorage", storageObj);
  const cssProps = new Set(["color", "background-image", "background-size", "background-position", "background-repeat"]);
  define("CSS", {
    supports(prop: string, val: string) {
      return cssProps.has(prop) && !env.cssRejects.has(`${prop}:${val}`) && !env.cssRejects.has(val);
    },
  });
  define("getComputedStyle", () => ({
    paddingLeft: env.computedPadding.left,
    paddingRight: env.computedPadding.right,
  }));
  define("requestAnimationFrame", (fn: () => void) => {
    env.rafQueue.push(fn);
    return env.rafQueue.length;
  });
  define("addEventListener", addWin);
  define("removeEventListener", remWin);
  define("dispatchEvent", dispWin);
  define("open", (url: string, target?: string, features?: string) => {
    env.opened.push({ url, target, features });
    return null;
  });
  define("getSelection", () => ({
    isCollapsed: env.selection.isCollapsed,
    toString: () => env.selection.text,
  }));
  define("ergaFrames", {
    frame: frameEl,
    pages: opts.pagesOrigin ?? "https://pages.example.com/",
    from: (e: MockEvent) => e.source == "trusted-frame",
    send: (msg: unknown, transfer?: unknown[]) => {
      env.sent.push(transfer ? { msg, transfer } : { msg });
      return true;
    },
    reload: (q: string) => {
      env.reloads.push(q);
    },
    scale: () => env.frameScale,
  });
  define("ergaWithEdit", (path: string, on: boolean) => (on ? `${path}?edit` : path));
  define("ergaBand", (id: string, color: string) => {
    env.bandCalls.push({ id, color });
  });

  URL.createObjectURL = () => {
    const u = `blob:https://erga.example.com/${++blobSeq}`;
    env.createdUrls.push(u);
    return u;
  };
  URL.revokeObjectURL = (u: string) => {
    env.revokedUrls.push(u);
  };

  return env;
}
