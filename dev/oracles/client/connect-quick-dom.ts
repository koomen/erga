// Lightweight mini-DOM with HTML-fragment parser shared by connect-dialog, quick-search, quick, and bars oracles.
// Pure test helper (defines no oracles).

export function checkEq(bad: string[], label: string, actual: unknown, expected: unknown): void {
  if (JSON.stringify(actual) != JSON.stringify(expected)) {
    bad.push(`${label}: got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
  }
}

export async function flush(ticks = 24): Promise<void> {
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

const toCamel = (k: string) => k.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
const toKebab = (k: string) => k.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);

export interface Ev {
  type: string;
  target?: NodeEl | null;
  key?: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
  data?: unknown;
  defaultPrevented: boolean;
  stopped: boolean;
  preventDefault(): void;
  stopPropagation(): void;
}

function makeEv(type: string, init: Partial<Ev> = {}): Ev {
  const ev: Ev = {
    type,
    defaultPrevented: false,
    stopped: false,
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

function matchAtom(el: NodeEl, atom: string): boolean {
  let s = atom.trim();
  if (!s) return false;
  const tm = /^[a-zA-Z0-9-]+/.exec(s);
  if (tm) {
    if (el.tag != tm[0].toLowerCase()) return false;
    s = s.slice(tm[0].length);
  }
  while (s.length) {
    if (s[0] == ".") {
      const m = /^\.([a-zA-Z0-9_-]+)/.exec(s)!;
      if (!el.classList.contains(m[1])) return false;
      s = s.slice(m[0].length);
    } else if (s[0] == "#") {
      const m = /^#([a-zA-Z0-9_-]+)/.exec(s)!;
      if (el.id != m[1]) return false;
      s = s.slice(m[0].length);
    } else if (s[0] == "[") {
      const m = /^\[([a-zA-Z0-9_-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]/.exec(s)!;
      const want = m[2] ?? m[3] ?? m[4];
      const got = el.getAttribute(m[1]);
      if (want === undefined ? got === null : got !== want) return false;
      s = s.slice(m[0].length);
    } else return false;
  }
  return true;
}

const VOID_TAGS = new Set(["input", "meta", "link", "br", "hr", "img", "path"]);

function parseHtmlInto(parent: NodeEl, html: string): void {
  parent.children = [];
  const stack: NodeEl[] = [parent];
  const re = /<!--[\s\S]*?-->|<\/([a-zA-Z0-9-]+)\s*>|<([a-zA-Z0-9-]+)((?:\s+[^<>]*?)?)\s*(\/?)>|([^<]+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) {
    const cur = stack.at(-1)!;
    if (m[1]) {
      const closing = m[1].toLowerCase();
      for (let i = stack.length - 1; i >= 1; i--) {
        if (stack[i].tag == closing) {
          stack.length = i;
          break;
        }
      }
    } else if (m[2]) {
      const tag = m[2].toLowerCase();
      const node = new NodeEl(tag);
      const attrSrc = m[3] ?? "";
      for (const am of attrSrc.matchAll(/([a-zA-Z0-9_:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g)) {
        const k = am[1];
        const v = am[2] ?? am[3] ?? am[4] ?? "";
        if (k == "class") node.className = v;
        else if (k == "hidden") node.hidden = true;
        else if (k == "value") node.value = v;
        else if (k == "content") node.content = v;
        else node.setAttribute(k, v);
      }
      cur.append(node);
      if (!m[4] && !VOID_TAGS.has(tag)) stack.push(node);
    } else if (m[5] && cur != parent) {
      cur.textContent += m[5];
    }
  }
}

export class NodeEl {
  tag: string;
  id = "";
  value = "";
  content = "";
  hidden = false;
  open = false;
  textContent = "";
  offsetWidth = 0;
  scrollWidth = 0;
  clientWidth = 0;
  rectLeft = 0;
  scrolledIntoView = 0;
  focused = false;
  shadowMode = "";
  host: NodeEl | null = null;
  parentElement: NodeEl | null = null;
  children: NodeEl[] = [];
  attrs = new Map<string, string>();
  classes = new Set<string>();
  styles = new Map<string, { value: string; priority: string }>();
  listeners = new Map<string, ((e: Ev) => void)[]>();
  shadowRoot: NodeEl | null = null;
  private _innerHTML = "";

  dataset: Record<string, string | undefined>;
  classList: {
    contains: (c: string) => boolean;
    add: (...cs: string[]) => void;
    remove: (...cs: string[]) => void;
    toggle: (c: string, force?: boolean) => boolean;
  };
  style: {
    setProperty: (k: string, v: string, p?: string) => void;
    getPropertyValue: (k: string) => string;
  };

  constructor(tag: string) {
    this.tag = tag.toLowerCase();
    this.dataset = new Proxy({} as Record<string, string | undefined>, {
      get: (_, p) => (typeof p == "string" ? (this.attrs.get(`data-${toKebab(p)}`) ?? undefined) : undefined),
      set: (_, p, v) => {
        if (typeof p == "string") {
          if (v === undefined) this.attrs.delete(`data-${toKebab(p)}`);
          else this.attrs.set(`data-${toKebab(p)}`, String(v));
        }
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
    this.style = {
      setProperty: (k, v, p = "") => void this.styles.set(k, { value: v, priority: p }),
      getPropertyValue: (k) => this.styles.get(k)?.value ?? "",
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
    parseHtmlInto(this, v);
  }
  get nextElementSibling(): NodeEl | null {
    if (!this.parentElement) return null;
    const i = this.parentElement.children.indexOf(this);
    return i >= 0 ? (this.parentElement.children[i + 1] ?? null) : null;
  }

  fullText(): string {
    return this.textContent + this.children.map((c) => c.fullText()).join("");
  }

  attachShadow(o: { mode: string }) {
    this.shadowMode = o.mode;
    const sr = new NodeEl("shadow-root");
    sr.host = this;
    this.shadowRoot = sr;
    return sr;
  }
  getAttribute(k: string): string | null {
    if (k == "id") return this.id || null;
    if (k == "content") return this.content || (this.attrs.get(k) ?? null);
    return this.attrs.has(k) ? this.attrs.get(k)! : null;
  }
  setAttribute(k: string, v: string) {
    if (k == "id") this.id = v;
    else if (k == "content") this.content = v;
    this.attrs.set(k, String(v));
  }
  removeAttribute(k: string) {
    this.attrs.delete(k);
  }
  append(...nodes: NodeEl[]) {
    for (const n of nodes) {
      if (n.parentElement) {
        const idx = n.parentElement.children.indexOf(n);
        if (idx >= 0) n.parentElement.children.splice(idx, 1);
      }
      n.parentElement = this;
      this.children.push(n);
    }
  }
  getBoundingClientRect() {
    return { left: this.rectLeft, top: 0, right: this.rectLeft + this.offsetWidth, bottom: 0, width: this.offsetWidth, height: 0 };
  }
  matches(sel: string) {
    return sel.split(",").some((s) => matchAtom(this, s.trim()));
  }
  closest(sel: string): NodeEl | null {
    let cur: NodeEl | null = this;
    while (cur) {
      if (cur.matches(sel)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }
  descendants(): NodeEl[] {
    const out: NodeEl[] = [];
    const walk = (n: NodeEl) => {
      for (const c of n.children) {
        out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }
  querySelectorAll(sel: string): NodeEl[] {
    const seen = new Set<NodeEl>();
    const out: NodeEl[] = [];
    for (const branch of sel.split(",").map((s) => s.trim())) {
      let cur: NodeEl[] = [this];
      for (const tok of branch.split(/\s+/)) {
        const next: NodeEl[] = [];
        for (const base of cur) for (const d of base.descendants()) if (matchAtom(d, tok) && !next.includes(d)) next.push(d);
        cur = next;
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
  querySelector(sel: string): NodeEl | null {
    return this.querySelectorAll(sel)[0] ?? null;
  }
  addEventListener(type: string, fn: (e: Ev) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }
  dispatch(type: string, init: Partial<Ev> = {}): Ev {
    const ev = makeEv(type, { target: this, ...init });
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn(ev);
    return ev;
  }
  focus() {
    this.focused = true;
  }
  scrollIntoView() {
    this.scrolledIntoView++;
  }
  showModal() {
    this.open = true;
  }
  close() {
    if (!this.open) return;
    this.open = false;
    this.dispatch("close");
  }
}

export function mk(
  tag: string,
  props: {
    id?: string;
    className?: string;
    content?: string;
    text?: string;
    hidden?: boolean;
    data?: Record<string, string>;
    attrs?: Record<string, string>;
  } = {},
  kids: NodeEl[] = []
): NodeEl {
  const n = new NodeEl(tag);
  if (props.id) n.id = props.id;
  if (props.className) n.className = props.className;
  if (props.content !== undefined) n.content = props.content;
  if (props.text !== undefined) n.textContent = props.text;
  if (props.hidden !== undefined) n.hidden = props.hidden;
  if (props.data) for (const [k, v] of Object.entries(props.data)) n.dataset[toCamel(k)] = v;
  if (props.attrs) for (const [k, v] of Object.entries(props.attrs)) n.setAttribute(k, v);
  n.append(...kids);
  return n;
}

export class FakeDocument extends NodeEl {
  documentElement = new NodeEl("html");
  head = new NodeEl("head");
  body: NodeEl | null = new NodeEl("body");
  activeElement: NodeEl | null = null;
  constructor() {
    super("document");
    this.documentElement.append(this.head, this.body!);
    this.append(this.documentElement);
  }
  getElementById(id: string) {
    return this.querySelector(`#${id}`);
  }
  createElement(tag: string) {
    return new NodeEl(tag);
  }
}
