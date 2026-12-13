// Lightweight DOM + virtual clock + environment harness shared by client/admin/* oracles.
// Pure test helper (defines no oracles).

// Trap: shared/browser/app-keys.ts reads `navigator` one time, at its first import. It is imported here, before any
// stub: a first import under a stubbed navigator makes isMac false for every oracle after it in the same process.
import "../../../shared/browser/app-keys.ts";
import type { SaveMark } from "../../../shared/browser/save-mark.ts";

declare global {
  interface Window {
    ergaSave?: SaveMark;
    ergaAdmin?: { go(url: string, opts?: { replace?: boolean }): Promise<void>; reload(): Promise<void> };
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

let domLock: Promise<unknown> = Promise.resolve();
export function withDomLock<T>(fn: () => Promise<T>): Promise<T> {
  const next = domLock.then(fn, fn);
  domLock = next.catch(() => {});
  return next;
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
  const origSetInterval = globalThis.setInterval;
  const origClearInterval = globalThis.clearInterval;
  const origDateNow = Date.now;
  let now = BASE_NOW;
  let seq = 0;
  const tasks = new Map<number, { due: number; interval: number | null; fn: () => void }>();

  const fakeSetTimeout = ((fn: () => void, ms = 0) => {
    const id = ++seq;
    tasks.set(id, { due: now + Math.max(0, Number(ms) || 0), interval: null, fn });
    return id as unknown as ReturnType<typeof setTimeout>;
  }) as typeof setTimeout;
  const fakeClearTimeout = ((id: ReturnType<typeof setTimeout>) => {
    tasks.delete(id as unknown as number);
  }) as typeof clearTimeout;
  const fakeSetInterval = ((fn: () => void, ms = 1) => {
    const period = Math.max(1, Number(ms) || 1);
    const id = ++seq;
    tasks.set(id, { due: now + period, interval: period, fn });
    return id as unknown as ReturnType<typeof setInterval>;
  }) as typeof setInterval;
  const fakeClearInterval = ((id: ReturnType<typeof setInterval>) => {
    tasks.delete(id as unknown as number);
  }) as typeof clearInterval;

  globalThis.setTimeout = fakeSetTimeout;
  globalThis.clearTimeout = fakeClearTimeout;
  globalThis.setInterval = fakeSetInterval;
  globalThis.clearInterval = fakeClearInterval;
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
        if (t.interval != null) t.due += t.interval;
        else tasks.delete(nextId);
        now = t.due - (t.interval ?? 0);
        t.fn();
        await flush(12);
      }
      now = end;
    },
    restore() {
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
      globalThis.setInterval = origSetInterval;
      globalThis.clearInterval = origClearInterval;
      Date.now = origDateNow;
    },
  };
}

type Listener = { fn: (e: FakeEvent) => void; once?: boolean; capture?: boolean };

export interface FakeEvent {
  type: string;
  target?: El | null;
  currentTarget?: El | null;
  key?: string;
  relatedTarget?: El | null;
  pointerType?: string;
  pointerId?: number;
  button?: number;
  isPrimary?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
  clientX?: number;
  clientY?: number;
  screenX?: number;
  screenY?: number;
  deltaY?: number;
  isTrusted?: boolean;
  isComposing?: boolean;
  touches?: Array<{ clientY: number }>;
  storageArea?: unknown;
  newValue?: string | null;
  detail?: unknown;
  dataTransfer?: {
    types: string[];
    setData(k: string, v: string): void;
    effectAllowed?: string;
    dropEffect?: string;
  };
  defaultPrevented: boolean;
  stopped?: boolean;
  immediateStopped: boolean;
  preventDefault(): void;
  stopPropagation(): void;
  stopImmediatePropagation(): void;
  composedPath(): El[];
}

export function makeEvent(type: string, init: Partial<FakeEvent> = {}): FakeEvent {
  const ev: FakeEvent = {
    type,
    defaultPrevented: false,
    immediateStopped: false,
    preventDefault() {
      ev.defaultPrevented = true;
    },
    stopPropagation() {
      ev.stopped = true;
    },
    stopImmediatePropagation() {
      ev.stopped = true;
      ev.immediateStopped = true;
    },
    composedPath: () => {
      const path: El[] = [];
      let cur: El | null = ev.target ?? null;
      while (cur) {
        path.push(cur);
        cur = cur.parentElement;
      }
      return path;
    },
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
    } else if (rest.startsWith(":disabled")) {
      if (!el.disabled) return false;
      rest = rest.slice(":disabled".length);
    } else if (rest.startsWith(":popover-open")) {
      if (!el.popoverOpen) return false;
      rest = rest.slice(":popover-open".length);
    } else if (rest.startsWith(":modal")) {
      if (!el.modalOpen) return false;
      rest = rest.slice(":modal".length);
    } else if (rest.startsWith(":not(")) {
      const end = rest.indexOf(")");
      if (end < 0) return false;
      if (matchesSimple(el, rest.slice(5, end))) return false;
      rest = rest.slice(end + 1);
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

function matchesCompound(el: El, branch: string): boolean {
  const parts = branch.trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return false;
  if (!matchesSimple(el, parts[parts.length - 1]!)) return false;
  let cur = el.parentElement;
  for (let i = parts.length - 2; i >= 0; i--) {
    const tok = parts[i]!;
    if (tok == ">") {
      const parentTok = parts[--i]!;
      if (!cur || !matchesSimple(cur, parentTok)) return false;
      cur = cur.parentElement;
      continue;
    }
    while (cur && !matchesSimple(cur, tok)) cur = cur.parentElement;
    if (!cur) return false;
    cur = cur.parentElement;
  }
  return true;
}

const VOID_TAGS = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"]);

function unescHtml(s: string): string {
  return s
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

export function parseHtml(
  html: string,
  opts?: { onShowModal?: (d: El) => void; onFocus?: (el: El) => void; templates?: Map<string, () => El> }
): El[] {
  const root = new El("fragment", opts);
  const stack: El[] = [root];
  const re = /<!--[\s\S]*?-->|<\/([a-zA-Z0-9-]+)\s*>|<([a-zA-Z0-9-]+)((?:\s+[^<>]*?)?)(\/?)>|([^<]+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) {
    const top = stack[stack.length - 1]!;
    if (m[1]) {
      const closing = m[1].toLowerCase();
      for (let i = stack.length - 1; i > 0; i--) {
        if (stack[i]!.tag == closing) {
          if (closing == "select" && !stack[i]!.value && stack[i]!.options[0]) stack[i]!.value = stack[i]!.options[0]!.value;
          stack.length = i;
          break;
        }
      }
    } else if (m[2]) {
      const tag = m[2].toLowerCase();
      const node = new El(tag, opts);
      const attrStr = m[3] ?? "";
      const attrRe = /([a-zA-Z0-9_:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
      let a: RegExpExecArray | null;
      while ((a = attrRe.exec(attrStr))) {
        const k = a[1]!.toLowerCase();
        const v = unescHtml(a[2] ?? a[3] ?? a[4] ?? "");
        if (k == "class") node.className = v;
        else if (k == "hidden") node.hidden = true;
        else if (k == "disabled") node.disabled = true;
        else if (k == "checked") node.checked = true;
        else if (k == "required") node.required = true;
        else if (k == "value") {
          node.value = v;
          node.setAttribute(k, v);
        } else if (k == "title") node.title = v;
        else if (k == "placeholder") node.placeholder = v;
        else if (k == "action") node.action = v;
        else if (k == "href") {
          node.href = v;
          node.setAttribute(k, v);
        } else if (k == "target") {
          node.target = v;
          node.setAttribute(k, v);
        } else node.setAttribute(k, v);
      }
      top.append(node);
      if (!m[4] && !VOID_TAGS.has(tag)) stack.push(node);
    } else if (m[5]) {
      const txt = unescHtml(m[5]);
      top._appendText(txt);
      if (top.tag == "textarea") top.value += txt;
    }
  }
  return root.children;
}

export class El {
  tag: string;
  id = "";
  type = "";
  name = "";
  value = "";
  href = "";
  target = "";
  checked = false;
  disabled = false;
  required = false;
  valid = true;
  hidden = false;
  insertedHtml: string[] = [];
  placeholder = "";
  action = "";
  dateTime = "";
  title = "";
  private _text = "";
  returnValue = "";
  private _tabIndex: number | null = null;
  offsetWidth = 180;
  offsetHeight = 120;
  offsetTop = 0;
  clientWidth = 1024;
  draggable = false;
  rel = "";
  spellcheck = false;
  autocomplete = "";
  scrollTop = 0;
  clientHeight = 100;
  scrollHeight = 100;
  scrolledIntoView = 0;
  popoverOpen = false;
  parentElement: El | null = null;
  children: El[] = [];
  attrs = new Map<string, string>();
  classes = new Set<string>();
  listeners = new Map<string, Listener[]>();
  focused = false;
  selected = false;
  modalOpen = false;
  inert = false;
  scrollWidth = 80;
  referrerPolicy = "";
  alt = "";
  src = "";
  /** A dialog shown, or a <details> with its `open` attribute. */
  get open() {
    return this.modalOpen || this.hasAttribute("open");
  }
  get childElementCount() {
    return this.children.length;
  }
  get firstElementChild(): El | null {
    return this.children[0] ?? null;
  }
  get firstChild(): El | null {
    return this.children[0] ?? null;
  }
  get lastElementChild(): El | null {
    return this.children[this.children.length - 1] ?? null;
  }
  get nextSibling(): El | null {
    return this.nextElementSibling;
  }
  isEqualNode(other: El | null): boolean {
    if (!other || this.tag != other.tag || this.className != other.className || this.hidden != other.hidden) return false;
    if (this._text != other._text || this.children.length != other.children.length) return false;
    return this.children.every((c, i) => c.isEqualNode(other.children[i] ?? null));
  }
  get outerHTML(): string {
    return `<${this.tag}${this.id ? ` id="${this.id}"` : ""}>${this._text}</${this.tag}>`;
  }
  getAnimations(): unknown[] {
    return [];
  }
  attachShadow(): El {
    const sr = new El("shadow-root");
    sr.parentElement = this;
    return sr;
  }
  style: Record<string, unknown> & { setProperty: (k: string, v: string) => void; getPropertyValue: (k: string) => string } = {
    setProperty(k: string, v: string) {
      (this as Record<string, unknown>)[k] = v;
    },
    getPropertyValue(k: string) {
      return String((this as Record<string, unknown>)[k] ?? "");
    },
  };
  rect = { top: 0, left: 0, right: 120, bottom: 40, width: 120, height: 40 };
  private _innerHTML = "";
  private _onShowModal?: (d: El) => void;
  private _onFocus?: (el: El) => void;
  private _templates?: Map<string, () => El>;

  dataset: Record<string, string | undefined>;
  classList: {
    contains: (c: string) => boolean;
    add: (...cs: string[]) => void;
    remove: (...cs: string[]) => void;
    replace: (oldC: string, newC: string) => boolean;
    toggle: (c: string, force?: boolean) => boolean;
  };

  constructor(tag: string, opts?: { onShowModal?: (d: El) => void; onFocus?: (el: El) => void; templates?: Map<string, () => El> }) {
    this.tag = tag.toLowerCase();
    this._onShowModal = opts?.onShowModal;
    this._onFocus = opts?.onFocus;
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
      replace: (oldC, newC) => {
        if (!this.classes.has(oldC)) return false;
        this.classes.delete(oldC);
        if (newC) this.classes.add(newC);
        return true;
      },
      toggle: (c, force) => {
        const next = force === undefined ? !this.classes.has(c) : !!force;
        if (next) this.classes.add(c);
        else this.classes.delete(c);
        return next;
      },
    };
  }

  get textContent() {
    return this._text;
  }
  set textContent(v: string) {
    for (const c of this.children) c.parentElement = null;
    this.children = [];
    this._text = String(v);
  }
  _appendText(v: string) {
    this._text += v;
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
    if (this.tag == "template") return;
    if (this.tag == "dialog" && v.includes("<p></p>")) {
      this.replaceChildren(el("h2", { id: "proceed-title", text: "Change how usernames are assigned?" }), el("p"));
      return;
    }
    const tmpl = this._templates?.get(v.trim());
    if (tmpl) {
      this.replaceChildren(tmpl());
      return;
    }
    if (v.includes("<")) {
      this.textContent = "";
      this.replaceChildren(...parseHtml(v, { onShowModal: this._onShowModal, onFocus: this._onFocus, templates: this._templates }));
      if (this.tag == "select" && this.options[0] && !this.options.some((o) => o.value == this.value)) this.value = this.options[0].value;
    } else {
      this.replaceChildren();
      this.textContent = v;
    }
  }
  set outerHTML(v: string) {
    const parsed = parseHtml(v, { onShowModal: this._onShowModal, onFocus: this._onFocus, templates: this._templates });
    if (parsed[0]) this.replaceWith(parsed[0]);
  }

  get childNodes(): El[] {
    if (this.children.length) return this.children;
    if (this.textContent) {
      const t = new El("#text");
      t.textContent = this.textContent;
      return [t];
    }
    return [];
  }

  cloneNode(deep = false): El {
    const copy = new El(this.tag, { onShowModal: this._onShowModal, templates: this._templates });
    copy.id = this.id;
    copy.type = this.type;
    copy.name = this.name;
    copy.value = this.value;
    copy.href = this.href;
    copy.target = this.target;
    copy.checked = this.checked;
    copy.disabled = this.disabled;
    copy.required = this.required;
    copy.valid = this.valid;
    copy.hidden = this.hidden;
    copy.placeholder = this.placeholder;
    copy.action = this.action;
    copy.dateTime = this.dateTime;
    copy.title = this.title;
    copy.textContent = this.textContent;
    copy.tabIndex = this.tabIndex;
    for (const [k, v] of this.attrs) copy.attrs.set(k, v);
    for (const c of this.classes) copy.classes.add(c);
    if (deep) copy.append(...this.children.map((c) => c.cloneNode(true)));
    return copy;
  }

  showPopover() {
    this.popoverOpen = true;
  }
  hidePopover() {
    this.popoverOpen = false;
  }
  scrollIntoView() {
    this.scrolledIntoView++;
  }
  getBoundingClientRect() {
    return this.rect;
  }

  get options(): El[] {
    return this.descendants().filter((d) => d.tag == "option");
  }

  get tabIndex(): number {
    return this._tabIndex ?? 0;
  }
  set tabIndex(v: number) {
    this._tabIndex = v;
    this.attrs.set("tabindex", String(v));
  }
  get offsetParent(): El | null {
    return this.isConnected && !this.hidden ? this.parentElement : null;
  }

  get content(): { firstElementChild: El | null } {
    if (this.tag == "meta") return (this.getAttribute("content") ?? "") as unknown as { firstElementChild: El | null };
    const fn = this._templates?.get(this._innerHTML.trim());
    if (fn) return { firstElementChild: fn() };
    if (this._innerHTML.includes("<")) {
      const parsed = parseHtml(this._innerHTML, { onShowModal: this._onShowModal, onFocus: this._onFocus, templates: this._templates });
      return { firstElementChild: parsed[0] ?? null };
    }
    return { firstElementChild: null };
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
    if (k == "href") return this.attrs.get("href") ?? (this.href || null);
    if (k == "target") return this.attrs.get("target") ?? (this.target || null);
    if (k == "datetime") return this.dateTime || (this.attrs.get(k) ?? null);
    return this.attrs.has(k) ? this.attrs.get(k)! : null;
  }
  setAttribute(k: string, v: string) {
    if (k == "id") this.id = v;
    else if (k == "name") this.name = v;
    else if (k == "type") this.type = v;
    else if (k == "href") this.href = v;
    else if (k == "target") this.target = v;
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

  append(...nodes: (El | string)[]) {
    for (const n of nodes) {
      if (typeof n == "string") {
        this._text += n;
        continue;
      }
      if (n.parentElement) n.remove();
      n.parentElement = this;
      this.children.push(n);
    }
  }
  replaceChildren(...nodes: (El | string)[]) {
    for (const c of this.children) c.parentElement = null;
    this.children = [];
    this._text = "";
    for (const n of nodes) {
      if (typeof n == "string") this._text += n;
      else if (n.tag == "#text") this._text += n.textContent;
      else this.append(n);
    }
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
  before(...nodes: El[]) {
    const p = this.parentElement;
    if (!p) return;
    for (const n of nodes) {
      if (n.parentElement) n.remove();
      const idx = p.children.indexOf(this);
      p.children.splice(idx, 0, n);
      n.parentElement = p;
    }
  }
  prepend(...nodes: (El | string)[]) {
    let at = 0;
    for (const n of nodes) {
      if (typeof n == "string") {
        this._text = n + this._text;
        continue;
      }
      if (n.parentElement) n.remove();
      n.parentElement = this;
      this.children.splice(at++, 0, n);
    }
  }
  getRootNode(): El {
    let cur: El = this;
    while (cur.parentElement) cur = cur.parentElement;
    return cur;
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
    return sel.split(",").some((s) => matchesCompound(this, s));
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
  getElementById(id: string): El | null {
    return this.querySelector(`#${id}`);
  }

  addEventListener(type: string, fn: (e: FakeEvent) => void, opts?: boolean | { once?: boolean; capture?: boolean; signal?: AbortSignal }) {
    const o = typeof opts == "boolean" ? { capture: opts } : opts;
    if (o?.signal?.aborted) return;
    const list = this.listeners.get(type) ?? [];
    list.push({ fn, once: o?.once, capture: !!o?.capture });
    this.listeners.set(type, list);
    o?.signal?.addEventListener("abort", () => this.removeEventListener(type, fn), { once: true });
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
    const ev = makeEvent(type, { target: this, ...init });
    return this.dispatchEvent(ev);
  }
  dispatchEvent(ev: FakeEvent): FakeEvent {
    if (!ev.target) {
      try {
        ev.target = this;
      } catch {
        // Native Event instances have a readonly target getter.
      }
    }
    try {
      ev.currentTarget = this;
    } catch {
      // Native Event instances may have readonly currentTarget.
    }
    for (const l of [...(this.listeners.get(ev.type) ?? [])]) {
      if (ev.immediateStopped) break;
      if (l.once) this.removeEventListener(ev.type, l.fn);
      l.fn(ev);
    }
    return ev;
  }

  checkValidity() {
    return this.valid;
  }
  requestSubmit() {
    this.dispatch("submit");
  }
  reset() {
    for (const f of this.descendants()) {
      if (f.tag == "input" || f.tag == "textarea") f.value = "";
      else if (f.tag == "select") f.value = f.options[0]?.value ?? "";
    }
  }
  setPointerCapture(_id: number) {}
  insertAdjacentHTML(position: string, html: string) {
    this.insertedHtml.push(`${position}:${html}`);
    if (html.includes("<time")) {
      for (const m of html.matchAll(/<time[^>]*datetime="([^"]+)"[^>]*>/g)) {
        this.append(el("li", {}, [el("time", { dateTime: m[1]!, text: "raw" })]));
      }
    } else if (html.includes("<")) {
      this.append(...parseHtml(html, { onShowModal: this._onShowModal, onFocus: this._onFocus, templates: this._templates }));
    }
  }
  focus() {
    this.focused = true;
    this._onFocus?.(this);
  }
  select() {
    this.selected = true;
  }
  setSelectionRange(_start: number, _end: number) {}
  bubble(type: string, init: Partial<FakeEvent> = {}): FakeEvent {
    const ev = makeEvent(type, { target: this, ...init });
    const chain: El[] = [];
    let cur: El | null = this;
    while (cur) {
      chain.push(cur);
      cur = cur.parentElement;
    }
    // Capture phase: outermost ancestor down to parent
    for (let i = chain.length - 1; i >= 1 && !ev.stopped; i--) {
      const node = chain[i]!;
      ev.currentTarget = node;
      for (const l of [...(node.listeners.get(ev.type) ?? [])]) {
        if (!l.capture) continue;
        if (ev.immediateStopped) break;
        if (l.once) node.removeEventListener(ev.type, l.fn);
        l.fn(ev);
      }
    }
    // Target + bubble phase: target up to outermost ancestor
    for (let i = 0; i < chain.length && !ev.stopped; i++) {
      const node = chain[i]!;
      ev.currentTarget = node;
      for (const l of [...(node.listeners.get(ev.type) ?? [])]) {
        if (i > 0 && l.capture) continue;
        if (ev.immediateStopped) break;
        if (l.once) node.removeEventListener(ev.type, l.fn);
        l.fn(ev);
      }
    }
    return ev;
  }
  click(init: Partial<FakeEvent> = {}) {
    if (this.disabled) return;
    this.bubble("click", init);
  }
  blur() {
    this.focused = false;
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
    disabled?: boolean;
    required?: boolean;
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
  if (props.disabled !== undefined) n.disabled = props.disabled;
  if (props.required !== undefined) n.required = props.required;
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
  localStorage?: Storage;
  withErgaAdmin?: boolean;
  elementFromPoint?: (x: number, y: number) => El | null;
  matchMedia?: (q: string) => {
    matches: boolean;
    addEventListener?: (t: string, fn: () => void) => void;
    removeEventListener?: (t: string, fn: () => void) => void;
  };
  pathname?: string;
  search?: string;
  hash?: string;
}

export function mountEnv(opts: EnvOptions = {}) {
  const clock = makeClock();
  const rootEl = new El("html");
  const head = new El("head");
  const body = new El("body");
  rootEl.append(head, body);
  const docEl = new El("document");
  docEl.append(rootEl);
  const templates = opts.templates ?? new Map<string, () => El>();
  const ac = new AbortController();
  const leaveFns: (() => void)[] = [];
  const rafQueue: (() => void)[] = [];
  const reloadCalls: string[] = [];
  const navCalls: Array<{ kind: "assign" | "replace" | "open"; url: string; target?: string; features?: string }> = [];
  const historyCalls: Array<{ kind: "push" | "replace"; state: unknown; url?: string }> = [];
  const confirms: string[] = [];
  let wsInstance: { onopen?: () => void; onmessage?: (e: { data: string }) => void; close(): void } | null = null;
  const winEl = new El("window");
  let perfNow = 1000;
  const pathname = opts.pathname ?? "/d/doc-1/";
  const search = opts.search ?? "";
  const hash = opts.hash ?? "";
  const loc = {
    protocol: "https:",
    host: "example.com",
    origin: "https://example.com",
    pathname,
    search,
    hash,
    get href() {
      return `${loc.origin}${loc.pathname}${loc.search}${loc.hash}`;
    },
    reload: () => reloadCalls.push("location"),
    assign: (url: string) => navCalls.push({ kind: "assign", url }),
    replace: (url: string) => navCalls.push({ kind: "replace", url }),
  };
  const applyUrl = (url?: string | URL | null) => {
    if (url == null) return;
    const u = new URL(String(url), loc.href);
    loc.pathname = u.pathname;
    loc.search = u.search;
    loc.hash = u.hash;
  };
  const historyObj = {
    state: null as unknown,
    replaceState(state: unknown, _title: string, url?: string | URL | null) {
      historyObj.state = state;
      if (url != null) applyUrl(url);
      historyCalls.push({ kind: "replace", state, url: url == null ? undefined : String(url) });
    },
    pushState(state: unknown, _title: string, url?: string | URL | null) {
      historyObj.state = state;
      if (url != null) applyUrl(url);
      historyCalls.push({ kind: "push", state, url: url == null ? undefined : String(url) });
    },
  };
  class FakeMouseEvent {
    type: string;
    defaultPrevented = false;
    immediateStopped = false;
    [key: string]: unknown;
    constructor(type: string, init: Record<string, unknown> = {}) {
      this.type = type;
      Object.assign(this, init);
    }
    preventDefault() {
      this.defaultPrevented = true;
    }
    stopPropagation() {}
    stopImmediatePropagation() {
      this.immediateStopped = true;
    }
    composedPath() {
      return [];
    }
  }
  class FakeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  class FakeCSSTransition {
    transitionProperty = "";
  }
  class FakeDialogElement extends El {}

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
    performance: { now: () => perfNow, mark: () => {}, timeOrigin: BASE_NOW },
    history: historyObj,
    innerWidth: 1024,
    innerHeight: 768,
    open: (url: string, target?: string, features?: string) => {
      navCalls.push({ kind: "open", url, target, features });
      return null;
    },
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    setInterval: globalThis.setInterval,
    clearInterval: globalThis.clearInterval,
    MouseEvent: FakeMouseEvent,
    addEventListener: (t: string, fn: (e: FakeEvent) => void, o?: boolean | { once?: boolean; capture?: boolean; signal?: AbortSignal }) =>
      winEl.addEventListener(t, fn, o),
    removeEventListener: (t: string, fn: (e: FakeEvent) => void) => winEl.removeEventListener(t, fn),
    dispatchEvent: (ev: FakeEvent) => winEl.dispatchEvent(ev),
  };

  const doc = {
    documentElement: rootEl,
    head,
    body,
    title: "",
    readyState: "complete",
    defaultView: win,
    hidden: false,
    activeElement: null as El | null,
    contains: (node: El | null) => docEl.contains(node),
    elementFromPoint: (x: number, y: number) => (opts.elementFromPoint ? opts.elementFromPoint(x, y) : null),
    getElementById: (id: string) => docEl.querySelector(`#${id}`),
    querySelector: (sel: string) => docEl.querySelector(sel),
    querySelectorAll: (sel: string) => docEl.querySelectorAll(sel),
    createElement: (tag: string) =>
      new El(tag, {
        onShowModal: opts.onShowModal,
        onFocus: (el) => {
          doc.activeElement = el;
        },
        templates,
      }),
    importNode: (node: El, deep?: boolean) => node.cloneNode(deep),
    addEventListener: (t: string, fn: (e: FakeEvent) => void, o?: boolean | { once?: boolean; capture?: boolean; signal?: AbortSignal }) =>
      docEl.addEventListener(t, fn, o),
    removeEventListener: (t: string, fn: (e: FakeEvent) => void) => docEl.removeEventListener(t, fn),
  };

  const stubs = makeStubGlobals([
    "window",
    "document",
    "location",
    "history",
    "navigator",
    "confirm",
    "fetch",
    "WebSocket",
    "CSS",
    "sessionStorage",
    "localStorage",
    "requestAnimationFrame",
    "getComputedStyle",
    "innerWidth",
    "innerHeight",
    "matchMedia",
    "performance",
    "addEventListener",
    "removeEventListener",
    "dispatchEvent",
    "MutationObserver",
    "ResizeObserver",
    "MouseEvent",
    "CSSTransition",
    "HTMLDialogElement",
  ]);
  stubs.set("window", win);
  stubs.set("document", doc);
  stubs.set("location", loc);
  stubs.set("history", historyObj);
  stubs.set("CSS", { escape: (s: string) => s, supports: () => false });
  stubs.set("innerWidth", 1024);
  stubs.set("innerHeight", 768);
  stubs.set("performance", { now: () => perfNow, mark: () => {}, timeOrigin: BASE_NOW });
  stubs.set("matchMedia", (q: string) => {
    if (!opts.matchMedia) return { matches: false, addEventListener() {}, removeEventListener() {} };
    const res = opts.matchMedia(q);
    if (!res.addEventListener) res.addEventListener = () => {};
    if (!res.removeEventListener) res.removeEventListener = () => {};
    return res;
  });
  stubs.set("addEventListener", win.addEventListener);
  stubs.set("removeEventListener", win.removeEventListener);
  stubs.set("dispatchEvent", win.dispatchEvent);
  stubs.set("MutationObserver", FakeObserver);
  stubs.set("ResizeObserver", FakeObserver);
  stubs.set("MouseEvent", FakeMouseEvent);
  stubs.set("CSSTransition", FakeCSSTransition);
  stubs.set("HTMLDialogElement", FakeDialogElement);
  stubs.set("getComputedStyle", (el: El) => ({
    getPropertyValue: (k: string) => String(el.style?.[k] ?? ""),
  }));
  stubs.set("navigator", { onLine: true, clipboard: opts.clipboard ?? { writeText: async () => {} } });
  stubs.set("requestAnimationFrame", (fn: () => void) => {
    rafQueue.push(fn);
    return rafQueue.length;
  });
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
  const localStore = new Map<string, string>();
  if (opts.localStorage) {
    stubs.set("localStorage", opts.localStorage);
  } else {
    stubs.set("localStorage", {
      getItem: (k: string) => localStore.get(k) ?? null,
      setItem: (k: string, v: string) => void localStore.set(k, v),
      removeItem: (k: string) => void localStore.delete(k),
    });
  }

  return {
    clock,
    rootEl,
    head,
    body,
    doc,
    docEl,
    win,
    winEl,
    loc,
    history: historyObj,
    historyCalls,
    templates,
    localStore,
    reloadCalls,
    navCalls,
    confirms,
    setPerfNow: (ms: number) => {
      perfNow = ms;
    },
    flushRaf() {
      for (const fn of rafQueue.splice(0)) fn();
    },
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
