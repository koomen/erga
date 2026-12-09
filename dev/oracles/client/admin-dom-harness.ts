// Lightweight DOM + virtual clock + environment harness shared by client/admin/* oracles.
// Pure test helper (defines no oracles).

import type { SaveMark } from "../../../shared/browser/save-mark.ts";

declare global {
  interface Window {
    ergaSave?: SaveMark;
    ergaAdmin?: { go(url: string, opts?: { replace?: boolean }): Promise<void>; reload(): Promise<void> };
    ergaView?: { signal: AbortSignal; onLeave(fn: () => void): void };
  }
}

export const BASE_NOW = 1_780_000_000_000;

export function checkEq(bad: string[], label: string, actual: unknown, expected: unknown): void {
  if (JSON.stringify(actual) != JSON.stringify(expected)) {
    bad.push(`${label}: got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
  }
}

export async function flush(ticks = 20): Promise<void> {
  for (let i = 0; i < ticks; i++) await Promise.resolve();
}

export function makeStubGlobals(keys: readonly string[]) {
  const saved = Object.fromEntries(keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  return {
    set: (k: string, value: unknown) => Object.defineProperty(globalThis, k, { value, configurable: true, writable: true }),
    restore: () => {
      for (const k of keys) {
        const desc = saved[k];
        if (desc) Object.defineProperty(globalThis, k, desc);
        else delete (globalThis as Record<string, unknown>)[k];
      }
    },
  };
}

export function makeClock() {
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  const origDateNow = Date.now;
  let now = BASE_NOW;
  let seq = 0;
  const tasks = new Map<number, { due: number; fn: () => void }>();

  const fakeSetTimeout = ((fn: () => void, ms = 0) => {
    const id = ++seq;
    tasks.set(id, { due: now + Math.max(0, Number(ms) || 0), fn });
    return id as unknown as ReturnType<typeof setTimeout>;
  }) as typeof setTimeout;
  const fakeClearTimeout = ((id: ReturnType<typeof setTimeout>) => {
    tasks.delete(id as unknown as number);
  }) as typeof clearTimeout;

  globalThis.setTimeout = fakeSetTimeout;
  globalThis.clearTimeout = fakeClearTimeout;
  Date.now = () => now;

  return {
    now: () => now,
    pendingDurations: () => [...tasks.values()].map((t) => t.due - now).sort((a, b) => a - b),
    async advance(ms: number) {
      const end = now + ms;
      for (let guard = 0; guard < 200; guard++) {
        let nextId: number | null = null;
        let nextDue = Infinity;
        for (const [id, t] of tasks) {
          if (t.due <= end && t.due < nextDue) {
            nextDue = t.due;
            nextId = id;
          }
        }
        if (nextId == null) break;
        const t = tasks.get(nextId)!;
        tasks.delete(nextId);
        now = t.due;
        t.fn();
        await flush(12);
      }
      now = end;
    },
    restore() {
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
      Date.now = origDateNow;
    },
  };
}

type Listener = { fn: (e: FakeEvent) => void; once?: boolean };

export interface FakeEvent {
  type: string;
  key?: string;
  relatedTarget?: El | null;
  pointerType?: string;
  defaultPrevented: boolean;
  preventDefault(): void;
  stopPropagation(): void;
  composedPath(): El[];
}

function makeEvent(type: string, init: Partial<FakeEvent> = {}): FakeEvent {
  const ev: FakeEvent = {
    type,
    defaultPrevented: false,
    preventDefault() {
      ev.defaultPrevented = true;
    },
    stopPropagation() {},
    composedPath: () => [],
    ...init,
  };
  return ev;
}

const toCamel = (k: string) => k.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
const toKebab = (k: string) => k.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);

function matchesSimple(el: El, simple: string): boolean {
  let rest = simple.trim();
  if (!rest) return false;
  const tagMatch = /^[a-zA-Z0-9-]+/.exec(rest);
  if (tagMatch) {
    if (el.tag != tagMatch[0].toLowerCase()) return false;
    rest = rest.slice(tagMatch[0].length);
  }
  while (rest.length) {
    if (rest.startsWith(".")) {
      const m = /^\.([a-zA-Z0-9_-]+)/.exec(rest)!;
      if (!el.classList.contains(m[1])) return false;
      rest = rest.slice(m[0].length);
    } else if (rest.startsWith("#")) {
      const m = /^#([a-zA-Z0-9_-]+)/.exec(rest)!;
      if (el.id != m[1]) return false;
      rest = rest.slice(m[0].length);
    } else if (rest.startsWith("[")) {
      const m = /^\[([a-zA-Z0-9_-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]/.exec(rest)!;
      const attr = m[1];
      const want = m[2] ?? m[3] ?? m[4];
      const got = el.getAttribute(attr);
      if (want === undefined) {
        if (got === null) return false;
      } else if (got !== want) {
        return false;
      }
      rest = rest.slice(m[0].length);
    } else {
      return false;
    }
  }
  return true;
}

export class El {
  tag: string;
  id = "";
  type = "";
  name = "";
  value = "";
  checked = false;
  hidden = false;
  placeholder = "";
  action = "";
  dateTime = "";
  title = "";
  textContent = "";
  returnValue = "";
  parentElement: El | null = null;
  children: El[] = [];
  attrs = new Map<string, string>();
  classes = new Set<string>();
  listeners = new Map<string, Listener[]>();
  focused = false;
  modalOpen = false;
  private _innerHTML = "";
  private _onShowModal?: (d: El) => void;
  private _templates?: Map<string, () => El>;

  dataset: Record<string, string | undefined>;
  classList: {
    contains: (c: string) => boolean;
    add: (...cs: string[]) => void;
    remove: (...cs: string[]) => void;
    toggle: (c: string, force?: boolean) => boolean;
  };

  constructor(tag: string, opts?: { onShowModal?: (d: El) => void; templates?: Map<string, () => El> }) {
    this.tag = tag.toLowerCase();
    this._onShowModal = opts?.onShowModal;
    this._templates = opts?.templates;
    this.dataset = new Proxy({} as Record<string, string | undefined>, {
      get: (_, prop) => (typeof prop == "string" ? (this.attrs.get(`data-${toKebab(prop)}`) ?? undefined) : undefined),
      set: (_, prop, val) => {
        if (typeof prop == "string") {
          if (val === undefined) this.attrs.delete(`data-${toKebab(prop)}`);
          else this.attrs.set(`data-${toKebab(prop)}`, String(val));
        }
        return true;
      },
      deleteProperty: (_, prop) => {
        if (typeof prop == "string") this.attrs.delete(`data-${toKebab(prop)}`);
        return true;
      },
    });
    this.classList = {
      contains: (c) => this.classes.has(c),
      add: (...cs) => cs.forEach((c) => c && this.classes.add(c)),
      remove: (...cs) => cs.forEach((c) => this.classes.delete(c)),
      toggle: (c, force) => {
        const next = force === undefined ? !this.classes.has(c) : !!force;
        if (next) this.classes.add(c);
        else this.classes.delete(c);
        return next;
      },
    };
  }

  get className() {
    return [...this.classes].join(" ");
  }
  set className(v: string) {
    this.classes = new Set(v.split(/\s+/).filter(Boolean));
  }

  get innerHTML() {
    return this._innerHTML;
  }
  set innerHTML(v: string) {
    this._innerHTML = v;
    if (this.tag == "dialog" && v.includes("<p></p>")) {
      this.replaceChildren(el("h2", { id: "proceed-title", text: "Change how usernames are assigned?" }), el("p"));
    }
  }

  get content(): { firstElementChild: El | null } {
    const fn = this._templates?.get(this._innerHTML.trim());
    return { firstElementChild: fn ? fn() : null };
  }

  get isConnected(): boolean {
    let cur: El | null = this;
    while (cur.parentElement) cur = cur.parentElement;
    return cur.tag == "document" || cur.tag == "body";
  }

  get nextElementSibling(): El | null {
    if (!this.parentElement) return null;
    const i = this.parentElement.children.indexOf(this);
    return i >= 0 ? (this.parentElement.children[i + 1] ?? null) : null;
  }

  get previousElementSibling(): El | null {
    if (!this.parentElement) return null;
    const i = this.parentElement.children.indexOf(this);
    return i > 0 ? (this.parentElement.children[i - 1] ?? null) : null;
  }

  get selectedOptions(): El[] {
    if (this.tag != "select") return [];
    const found = this.children.find((o) => o.tag == "option" && o.value == this.value);
    return found ? [found] : [];
  }

  get elements() {
    const namedItem = (name: string) => this.descendants().find((d) => d.name == name) ?? null;
    return { namedItem };
  }

  getAttribute(k: string): string | null {
    if (k == "id") return this.id || null;
    if (k == "name") return this.name || null;
    if (k == "type") return this.type || null;
    if (k == "datetime") return this.dateTime || (this.attrs.get(k) ?? null);
    return this.attrs.has(k) ? this.attrs.get(k)! : null;
  }
  setAttribute(k: string, v: string) {
    if (k == "id") this.id = v;
    else if (k == "name") this.name = v;
    else if (k == "type") this.type = v;
    else if (k == "datetime") this.dateTime = v;
    this.attrs.set(k, String(v));
  }
  removeAttribute(k: string) {
    this.attrs.delete(k);
  }
  hasAttribute(k: string) {
    return this.getAttribute(k) !== null;
  }
  toggleAttribute(k: string, force?: boolean) {
    const on = force === undefined ? !this.hasAttribute(k) : !!force;
    if (on) this.setAttribute(k, "");
    else this.removeAttribute(k);
    return on;
  }

  append(...nodes: El[]) {
    for (const n of nodes) {
      if (n.parentElement) n.remove();
      n.parentElement = this;
      this.children.push(n);
    }
  }
  replaceChildren(...nodes: El[]) {
    for (const c of this.children) c.parentElement = null;
    this.children = [];
    this.append(...nodes);
  }
  remove() {
    if (!this.parentElement) return;
    const i = this.parentElement.children.indexOf(this);
    if (i >= 0) this.parentElement.children.splice(i, 1);
    this.parentElement = null;
  }
  replaceWith(node: El) {
    const p = this.parentElement;
    if (!p) return;
    if (node.parentElement) node.remove();
    const i = p.children.indexOf(this);
    if (i >= 0) {
      p.children.splice(i, 1, node);
      node.parentElement = p;
      this.parentElement = null;
    }
  }
  insertBefore(node: El, ref: El | null) {
    if (node.parentElement) node.remove();
    node.parentElement = this;
    const i = ref ? this.children.indexOf(ref) : -1;
    if (i >= 0) this.children.splice(i, 0, node);
    else this.children.push(node);
  }
  after(...nodes: El[]) {
    const p = this.parentElement;
    if (!p) return;
    let idx = p.children.indexOf(this);
    for (const n of nodes) {
      if (n.parentElement) n.remove();
      idx = p.children.indexOf(this);
      p.children.splice(idx + 1, 0, n);
      n.parentElement = p;
    }
  }

  contains(node: El | null): boolean {
    let cur = node;
    while (cur) {
      if (cur == this) return true;
      cur = cur.parentElement;
    }
    return false;
  }
  matches(sel: string): boolean {
    return sel.split(",").some((s) => matchesSimple(this, s.trim()));
  }
  closest(sel: string): El | null {
    let cur: El | null = this;
    while (cur) {
      if (cur.matches(sel)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }
  descendants(): El[] {
    const out: El[] = [];
    const walk = (n: El) => {
      for (const c of n.children) {
        out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }

  querySelectorAll(selector: string): El[] {
    const seen = new Set<El>();
    const out: El[] = [];
    for (const branch of selector.split(",").map((s) => s.trim())) {
      const tokens = branch.split(/\s+/);
      let cur: El[] = [this];
      let direct = false;
      for (const tok of tokens) {
        if (tok == ":scope") continue;
        if (tok == ">") {
          direct = true;
          continue;
        }
        const next: El[] = [];
        for (const base of cur) {
          const pool = direct ? base.children : base.descendants();
          for (const cand of pool) if (matchesSimple(cand, tok) && !next.includes(cand)) next.push(cand);
        }
        cur = next;
        direct = false;
      }
      for (const m of cur) {
        if (!seen.has(m)) {
          seen.add(m);
          out.push(m);
        }
      }
    }
    return out;
  }
  querySelector(selector: string): El | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  addEventListener(type: string, fn: (e: FakeEvent) => void, opts?: { once?: boolean; signal?: AbortSignal }) {
    if (opts?.signal?.aborted) return;
    const list = this.listeners.get(type) ?? [];
    list.push({ fn, once: opts?.once });
    this.listeners.set(type, list);
    opts?.signal?.addEventListener("abort", () => this.removeEventListener(type, fn), { once: true });
  }
  removeEventListener(type: string, fn: (e: FakeEvent) => void) {
    const list = this.listeners.get(type);
    if (!list) return;
    this.listeners.set(
      type,
      list.filter((l) => l.fn != fn)
    );
  }
  dispatch(type: string, init: Partial<FakeEvent> = {}): FakeEvent {
    const ev = makeEvent(type, init);
    for (const l of [...(this.listeners.get(type) ?? [])]) {
      if (l.once) this.removeEventListener(type, l.fn);
      l.fn(ev);
    }
    return ev;
  }

  focus() {
    this.focused = true;
  }
  showModal() {
    this.modalOpen = true;
    this._onShowModal?.(this);
  }
  close(val?: string) {
    if (val !== undefined) this.returnValue = val;
    this.modalOpen = false;
    this.dispatch("close");
  }
}

export function el(
  tag: string,
  props: {
    id?: string;
    className?: string;
    type?: string;
    name?: string;
    value?: string;
    checked?: boolean;
    hidden?: boolean;
    placeholder?: string;
    action?: string;
    dateTime?: string;
    text?: string;
    attrs?: Record<string, string>;
    data?: Record<string, string>;
  } = {},
  children: El[] = []
): El {
  const n = new El(tag);
  if (props.id) n.id = props.id;
  if (props.className) n.className = props.className;
  if (props.type) n.type = props.type;
  if (props.name) n.name = props.name;
  if (props.value !== undefined) n.value = props.value;
  if (props.checked !== undefined) n.checked = props.checked;
  if (props.hidden !== undefined) n.hidden = props.hidden;
  if (props.placeholder !== undefined) n.placeholder = props.placeholder;
  if (props.action !== undefined) n.action = props.action;
  if (props.dateTime !== undefined) n.dateTime = props.dateTime;
  if (props.text !== undefined) n.textContent = props.text;
  if (props.attrs) for (const [k, v] of Object.entries(props.attrs)) n.setAttribute(k, v);
  if (props.data) for (const [k, v] of Object.entries(props.data)) n.dataset[toCamel(k)] = v;
  n.append(...children);
  return n;
}

export function makeSaveStateEl(): El {
  return el("div", { id: "save-state", className: "save-wrap" }, [
    el("button", { className: "save-mark", type: "button" }),
    el("div", { className: "save-card" }),
  ]);
}

export const saveCardTitles = (saveEl: El): string[] => saveEl.querySelectorAll(".save-card .save-title").map((p) => p.textContent);

export interface EnvOptions {
  withView?: boolean;
  onShowModal?: (d: El) => void;
  templates?: Map<string, () => El>;
  confirm?: (msg: string) => boolean;
  fetch?: (url: string, init?: RequestInit) => Promise<Response>;
  clipboard?: { writeText(text: string): Promise<void> };
  storage?: Storage;
  withErgaAdmin?: boolean;
}

export function mountEnv(opts: EnvOptions = {}) {
  const clock = makeClock();
  const body = new El("body");
  const docEl = new El("document");
  docEl.append(body);
  const templates = opts.templates ?? new Map<string, () => El>();
  const ac = new AbortController();
  const leaveFns: (() => void)[] = [];
  const reloadCalls: string[] = [];
  const confirms: string[] = [];
  let wsInstance: { onopen?: () => void; onmessage?: (e: { data: string }) => void; close(): void } | null = null;

  const doc = {
    body,
    hidden: false,
    activeElement: null as El | null,
    getElementById: (id: string) => docEl.querySelector(`#${id}`),
    querySelector: (sel: string) => docEl.querySelector(sel),
    querySelectorAll: (sel: string) => docEl.querySelectorAll(sel),
    createElement: (tag: string) => new El(tag, { onShowModal: opts.onShowModal, templates }),
    addEventListener: (t: string, fn: (e: FakeEvent) => void, o?: { once?: boolean; signal?: AbortSignal }) =>
      docEl.addEventListener(t, fn, o),
    removeEventListener: (t: string, fn: (e: FakeEvent) => void) => docEl.removeEventListener(t, fn),
  };

  const win: Record<string, unknown> = {
    ergaLive: { connection() {}, signedOut() {} },
    ergaView: opts.withView === false ? undefined : { signal: ac.signal, onLeave: (fn: () => void) => leaveFns.push(fn) },
    ergaAdmin:
      opts.withErgaAdmin === false
        ? undefined
        : {
            go: async () => {},
            reload: async () => {
              reloadCalls.push("ergaAdmin");
            },
          },
  };

  const stubs = makeStubGlobals([
    "window",
    "document",
    "location",
    "navigator",
    "confirm",
    "fetch",
    "WebSocket",
    "CSS",
    "sessionStorage",
    "localStorage",
  ]);
  stubs.set("window", win);
  stubs.set("document", doc);
  stubs.set("CSS", { escape: (s: string) => s });
  stubs.set("location", { protocol: "https:", host: "example.com", search: "", reload: () => reloadCalls.push("location") });
  stubs.set("navigator", { onLine: true, clipboard: opts.clipboard ?? { writeText: async () => {} } });
  stubs.set("confirm", (msg: string) => {
    confirms.push(msg);
    return opts.confirm ? opts.confirm(msg) : true;
  });
  stubs.set(
    "fetch",
    opts.fetch ??
      (async () => new Response(JSON.stringify({ ok: true, rows: {} }), { status: 200, headers: { "Content-Type": "application/json" } }))
  );
  stubs.set(
    "WebSocket",
    class FakeWS {
      static OPEN = 1;
      readyState = 1;
      onopen?: () => void;
      onmessage?: (e: { data: string }) => void;
      constructor() {
        wsInstance = this;
      }
      send() {}
      close() {
        this.readyState = 3;
      }
    }
  );
  if (opts.storage) {
    stubs.set("sessionStorage", opts.storage);
  } else {
    const store = new Map<string, string>();
    stubs.set("sessionStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    });
  }

  return {
    clock,
    body,
    doc,
    win,
    templates,
    reloadCalls,
    confirms,
    ws: () => wsInstance,
    leave() {
      for (const fn of leaveFns.splice(0)) fn();
      ac.abort();
    },
    restore() {
      for (const fn of leaveFns.splice(0)) fn();
      ac.abort();
      stubs.restore();
      clock.restore();
    },
  };
}
