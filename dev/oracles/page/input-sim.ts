// Lightweight faithful browser DOM + Selection + Event harness for driving the real Page + createTextEditor
// (`page-runtime/room/page.ts` + `templates/shared/text/ui/editor.ts`) without browser launch overhead.
// Models real WebKit/Chromium event dispatch, cancelable vs non-cancelable `beforeinput`, native DOM mutation on
// uncanceled input, `input` events, `compositionstart/update/end`, `selectionchange`, TreeWalker, and Range.

import { EditorSelection, EditorState } from "@codemirror/state";
import * as M from "../../../shared/manuscript.ts";
import { sourceDigest } from "../../../shared/page-html.ts";
import { history } from "../../../page-runtime/room/history.ts";
import { Page } from "../../../page-runtime/room/page.ts";
import { createTextEditor } from "../../../templates/shared/text/ui/editor.ts";

/** Listeners by event type: whether one hears a single event (`once`), and on the event's way down (`capture`). */
type Heard = Map<string, Map<EventListener, { once: boolean; capture: boolean }>>;
function listen(map: Heard, type: string, fn: EventListener, opts?: AddEventListenerOptions | boolean): void {
  let m = map.get(type);
  if (!m) map.set(type, (m = new Map()));
  const o = typeof opts == "object" ? opts : { capture: !!opts };
  if (!m.has(fn)) m.set(fn, { once: !!o.once, capture: !!o.capture });
  if (o.signal) o.signal.addEventListener("abort", () => map.get(type)?.delete(fn));
}
/** The listeners hear the event; with `capture`, only those of the way down (true) or of the way up (false). */
function fire(map: Heard, ev: { type: string }, capture?: boolean): void {
  const m = map.get(ev.type);
  for (const [fn, o] of [...(m ?? [])]) {
    if (!m!.has(fn) || (capture != null && o.capture != capture)) continue;
    if (o.once) m!.delete(fn);
    fn(ev as unknown as Event);
  }
}

export class SimNode {
  parentNode: SimElement | null = null;
  childNodes: SimNode[] = [];
  /** A shadow root's element (the root has no parent). */
  host: SimElement | null = null;
  heard: Heard = new Map();
  constructor(
    readonly nodeType: number,
    readonly nodeName: string,
    readonly ownerDocument: SimDocument
  ) {}
  get parentElement(): SimElement | null {
    return this.parentNode instanceof SimElement && this.parentNode.localName !== "#fragment" ? this.parentNode : null;
  }
  get firstChild(): SimNode | null {
    return this.childNodes[0] ?? null;
  }
  get lastChild(): SimNode | null {
    return this.childNodes[this.childNodes.length - 1] ?? null;
  }
  get nextSibling(): SimNode | null {
    if (!this.parentNode) return null;
    const i = this.parentNode.childNodes.indexOf(this);
    return i >= 0 ? (this.parentNode.childNodes[i + 1] ?? null) : null;
  }
  get previousSibling(): SimNode | null {
    if (!this.parentNode) return null;
    const i = this.parentNode.childNodes.indexOf(this);
    return i > 0 ? (this.parentNode.childNodes[i - 1] ?? null) : null;
  }
  get isConnected(): boolean {
    for (let cur: SimNode | null = this; cur; cur = cur.parentNode ?? cur.host) {
      if (cur === this.ownerDocument.documentElement) return true;
    }
    return false;
  }
  addEventListener(type: string, fn: EventListener, opts?: AddEventListenerOptions | boolean): void {
    listen(this.heard, type, fn, opts);
  }
  removeEventListener(type: string, fn: EventListener): void {
    this.heard.get(type)?.delete(fn);
  }
  /**
   * As a browser does: from the window down to this node for the listeners that capture, then this node's, then up
   * again if the event bubbles (in a shadow root: to the root), each with its `on<type>` handler; a listener stops it.
   */
  dispatchEvent(ev: Event): boolean {
    if (!ev.target) Object.defineProperty(ev, "target", { value: this, configurable: true });
    const path: { heard: Heard }[] = [];
    let top: SimNode = this;
    for (let cur: SimNode | null = this; cur; cur = cur.parentNode) path.push((top = cur));
    const doc = this.ownerDocument;
    if (top === doc.documentElement) path.push(doc, doc.defaultView);
    let stopped = false;
    const stop = ev.stopPropagation;
    Object.defineProperty(ev, "stopPropagation", {
      configurable: true,
      value() {
        stopped = true;
        stop?.call(ev);
      },
    });
    const here = (at: { heard: Heard }, capture?: boolean) => {
      fire(at.heard, ev, capture);
      (at as unknown as Record<string, EventListener | undefined>)[`on${ev.type}`]?.(ev);
    };
    for (let i = path.length - 1; i > 0 && !stopped; i--) fire(path[i].heard, ev, true);
    if (!stopped) here(path[0]);
    for (let i = 1; i < path.length && !stopped && ev.bubbles !== false; i++) here(path[i], false);
    return !ev.defaultPrevented;
  }
  contains(other: SimNode | null): boolean {
    for (let cur = other; cur; cur = cur.parentNode) if (cur === this) return true;
    return false;
  }
  remove(): void {
    this.parentNode?.removeChild(this);
  }
  get textContent(): string {
    if (this instanceof SimText) return this.nodeValue;
    return this.childNodes.map((n) => n.textContent).join("");
  }
}

export class SimText extends SimNode {
  nodeValue: string;
  constructor(text: string, doc: SimDocument) {
    super(3, "#text", doc);
    this.nodeValue = text;
  }
  get data(): string {
    return this.nodeValue;
  }
  set data(v: string) {
    this.nodeValue = v;
  }
  get length(): number {
    return this.nodeValue.length;
  }
}

function matchSingleSelector(el: SimElement, sel: string): boolean {
  const s = sel.trim();
  if (!s) return false;
  if (s === "*") return true;
  if (s.startsWith("#")) return el.getAttribute("id") === s.slice(1);
  if (s.startsWith("."))
    return s
      .slice(1)
      .split(".")
      .every((c) => el.classList.contains(c));
  if (s === '[contenteditable="false"]') return el.getAttribute("contenteditable") === "false";
  if (s === "[contenteditable]") return el.hasAttribute("contenteditable");
  if (s === '[contenteditable]:not([contenteditable="false"])')
    return el.hasAttribute("contenteditable") && el.getAttribute("contenteditable") !== "false";
  if (s === 'input[type="checkbox" i]') return el.localName === "input" && (el.getAttribute("type") ?? "").toLowerCase() === "checkbox";
  if (s === "a[href]") return el.localName === "a" && el.hasAttribute("href");
  if (s.startsWith("[") && s.endsWith("]")) {
    const inner = s.slice(1, -1);
    const eq = inner.indexOf("=");
    if (eq < 0) return el.hasAttribute(inner);
    const name = inner.slice(0, eq).trim();
    const val = inner
      .slice(eq + 1)
      .trim()
      .replace(/^["']|["']$/g, "");
    return el.getAttribute(name) === val;
  }
  if (s.includes("[")) {
    const [tag, rest] = s.split("[");
    return (!tag || el.localName === tag.toLowerCase()) && matchSingleSelector(el, `[${rest}`);
  }
  return el.localName === s.toLowerCase();
}

/** One selector of a list: of several steps ("a b"), the last is the element's, and each one before it an ancestor's. */
function matchSteps(el: SimElement, part: string): boolean {
  const steps = part.trim().split(/\s+(?![^[]*\])/);
  if (steps.length < 2) return matchSingleSelector(el, part);
  if (!matchSingleSelector(el, steps[steps.length - 1])) return false;
  let cur: SimNode | null = el.parentNode;
  for (let i = steps.length - 2; i >= 0; i--) {
    while (cur && !(cur instanceof SimElement && matchSingleSelector(cur, steps[i]))) cur = cur.parentNode;
    if (!cur) return false;
    cur = cur.parentNode;
  }
  return true;
}

function matchSelector(el: SimElement, selector: string): boolean {
  return selector.split(",").some((part) => matchSteps(el, part));
}

/** An element's inline style: its properties by name, as a CSSStyleDeclaration has them. */
class SimStyle {
  setProperty(name: string, value: string): void {
    (this as unknown as Record<string, string>)[name] = value;
  }
  getPropertyValue(name: string): string {
    return (this as unknown as Record<string, string>)[name] ?? "";
  }
  removeProperty(name: string): void {
    delete (this as unknown as Record<string, string>)[name];
  }
}

export class SimElement extends SimNode {
  readonly localName: string;
  private attrs = new Map<string, string>();
  style = new SimStyle() as unknown as Record<string, string>;
  rect: DOMRect | null = null;
  computedStyle: Partial<Record<string, string>> | null = null;
  checked = false;
  value = "";
  readonly classList: {
    readonly set: Set<string>;
    add: (...cs: string[]) => void;
    remove: (...cs: string[]) => void;
    contains: (c: string) => boolean;
    toggle: (c: string, force?: boolean) => boolean;
    readonly length: number;
    [Symbol.iterator]: () => IterableIterator<string>;
  };
  constructor(tag: string, doc: SimDocument) {
    super(1, tag.toUpperCase(), doc);
    this.localName = tag.toLowerCase();
    const set = new Set<string>();
    const syncClass = () => {
      if (set.size) this.attrs.set("class", [...set].join(" "));
      else this.attrs.delete("class");
    };
    this.classList = {
      set,
      add: (...cs: string[]) => {
        for (const c of cs) if (c) set.add(c);
        syncClass();
      },
      remove: (...cs: string[]) => {
        for (const c of cs) set.delete(c);
        syncClass();
      },
      contains: (c: string) => set.has(c),
      toggle: (c: string, force?: boolean) => {
        const on = force === undefined ? !set.has(c) : !!force;
        if (on) set.add(c);
        else set.delete(c);
        syncClass();
        return on;
      },
      get length() {
        return set.size;
      },
      [Symbol.iterator]: () => set.values(),
    };
  }
  shadowRoot: SimShadowRoot | null = null;
  attachShadow(_init?: unknown): SimShadowRoot {
    return (this.shadowRoot = new SimShadowRoot(this));
  }
  /** The element's children made from HTML, as the browser's parser makes them. */
  set innerHTML(html: string) {
    this.replaceChildren();
    const cleaned = dropStrayEndTags(html);
    buildDom(M.parseHtml(cleaned).children, this, cleaned, this.ownerDocument);
    normalizeText(this);
  }
  get id(): string {
    return this.getAttribute("id") ?? "";
  }
  set id(v: string) {
    this.setAttribute("id", v);
  }
  get className(): string {
    return this.getAttribute("class") ?? "";
  }
  set className(v: string) {
    this.setAttribute("class", v);
  }
  get hidden(): boolean {
    return this.hasAttribute("hidden");
  }
  set hidden(on: boolean) {
    this.toggleAttribute("hidden", !!on);
  }
  /** The element's data-* attributes, by their names in camel case. */
  get dataset(): Record<string, string | undefined> {
    const attr = (k: string) => "data-" + k.replace(/[A-Z]/g, (c) => "-" + c.toLowerCase());
    return new Proxy(
      {},
      {
        get: (_t, k) => (typeof k == "string" ? (this.getAttribute(attr(k)) ?? undefined) : undefined),
        set: (_t, k, v) => (this.setAttribute(attr(String(k)), String(v)), true),
        deleteProperty: (_t, k) => (this.removeAttribute(attr(String(k))), true),
      }
    );
  }
  /** (No layout here: an element's sizes are its box's, `rect`.) */
  get offsetWidth(): number {
    return this.getBoundingClientRect().width;
  }
  get offsetHeight(): number {
    return this.getBoundingClientRect().height;
  }
  get clientWidth(): number {
    return this.getBoundingClientRect().width;
  }
  get clientHeight(): number {
    return this.getBoundingClientRect().height;
  }
  get scrollWidth(): number {
    return this.getBoundingClientRect().width;
  }
  get scrollHeight(): number {
    return this.getBoundingClientRect().height;
  }
  getClientRects(): DOMRect[] {
    return [this.getBoundingClientRect()];
  }
  get nextElementSibling(): SimElement | null {
    for (let n = this.nextSibling; n; n = n.nextSibling) if (n instanceof SimElement) return n;
    return null;
  }
  get previousElementSibling(): SimElement | null {
    for (let n = this.previousSibling; n; n = n.previousSibling) if (n instanceof SimElement) return n;
    return null;
  }
  after(...nodes: (SimNode | string)[]): void {
    const next = this.nextSibling;
    for (const n of nodes) this.parentNode?.insertBefore(typeof n == "string" ? this.ownerDocument.createTextNode(n) : n, next);
  }
  click(): void {
    this.dispatchEvent(new Event("click", { bubbles: true, cancelable: true }));
  }
  get children(): SimElement[] {
    return this.childNodes.filter((n): n is SimElement => n.nodeType === 1);
  }
  get firstElementChild(): SimElement | null {
    return this.children[0] ?? null;
  }
  get attributes(): { name: string; value: string }[] {
    return [...this.attrs.entries()].map(([name, value]) => ({ name, value }));
  }
  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }
  hasAttribute(name: string): boolean {
    return this.attrs.has(name);
  }
  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
    if (name === "class") {
      this.classList.set.clear();
      for (const c of value.split(/\s+/)) if (c) this.classList.set.add(c);
    }
  }
  removeAttribute(name: string): void {
    this.attrs.delete(name);
    if (name === "class") this.classList.set.clear();
  }
  toggleAttribute(name: string, force?: boolean): boolean {
    const on = force === undefined ? !this.attrs.has(name) : !!force;
    if (on) this.attrs.set(name, "");
    else this.attrs.delete(name);
    return on;
  }
  get isContentEditable(): boolean {
    for (let cur: SimElement | null = this; cur; cur = cur.parentElement) {
      const v = cur.getAttribute("contenteditable");
      if (v === "false") return false;
      if (v != null) return true;
    }
    return false;
  }
  insertBefore<T extends SimNode>(node: T, before: SimNode | null): T {
    if (node.parentNode) node.parentNode.removeChild(node);
    node.parentNode = this;
    const i = before ? this.childNodes.indexOf(before) : -1;
    if (i < 0) this.childNodes.push(node);
    else this.childNodes.splice(i, 0, node);
    return node;
  }
  appendChild<T extends SimNode>(node: T): T {
    return this.insertBefore(node, null);
  }
  append(...nodes: (SimNode | string)[]): void {
    for (const n of nodes) this.appendChild(typeof n == "string" ? this.ownerDocument.createTextNode(n) : n);
  }
  before(...nodes: SimNode[]): void {
    if (!this.parentNode) return;
    for (const n of nodes) this.parentNode.insertBefore(n, this);
  }
  removeChild<T extends SimNode>(node: T): T {
    const i = this.childNodes.indexOf(node);
    if (i >= 0) {
      this.childNodes.splice(i, 1);
      node.parentNode = null;
      // The selection in a node that goes is at its parent from then on, where the node was (every browser). An
      // offset in the parent after that place stays as it was, as in WebKit: past the parent's end, if it was at the
      // end. (The other browsers count it down.)
      const sel = this.ownerDocument.getSelection();
      if (sel.anchorNode && node.contains(sel.anchorNode)) (sel.anchorNode = this), (sel.anchorOffset = i);
      if (sel.focusNode && node.contains(sel.focusNode)) (sel.focusNode = this), (sel.focusOffset = i);
    }
    return node;
  }
  remove(): void {
    this.parentNode?.removeChild(this);
  }
  replaceChildren(...nodes: (SimNode | string)[]): void {
    for (const c of [...this.childNodes]) this.removeChild(c);
    this.append(...nodes);
  }
  override get textContent(): string {
    return this.childNodes.map((n) => n.textContent).join("");
  }
  set textContent(v: string) {
    this.replaceChildren();
    if (v) this.appendChild(new SimText(v, this.ownerDocument));
  }
  matches(sel: string): boolean {
    return matchSelector(this, sel);
  }
  closest(sel: string): SimElement | null {
    for (let cur: SimElement | null = this; cur; cur = cur.parentElement) {
      if (matchSelector(cur, sel)) return cur;
    }
    return null;
  }
  querySelectorAll(sel: string): SimElement[] {
    const out: SimElement[] = [];
    const walk = (n: SimElement) => {
      for (const c of n.children) {
        if (matchSelector(c, sel)) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }
  querySelector(sel: string): SimElement | null {
    return this.querySelectorAll(sel)[0] ?? null;
  }
  /** (In a shadow tree, the focus is its root's; the document's is on the root's element.) */
  focus(): void {
    const root = this.shadowTree();
    const was = this.ownerDocument.activeElement?.shadowRoot;
    if (was && was !== root) was.activeElement = null;
    if (root) root.activeElement = this;
    this.ownerDocument.activeElement = root ? root.host : this;
  }
  blur(): void {
    const root = this.shadowTree();
    if (root?.activeElement === this) root.activeElement = null;
    if (this.ownerDocument.activeElement === (root ? root.host : this)) this.ownerDocument.activeElement = this.ownerDocument.body;
  }
  private shadowTree(): SimShadowRoot | null {
    let top: SimNode = this;
    while (top.parentNode) top = top.parentNode;
    return top instanceof SimShadowRoot ? top : null;
  }
  /** An input's text, selected: nothing shows of it here. */
  select(): void {}
  /** An animation of the element: it is over at once. */
  animate(): { cancel(): void } {
    return { cancel() {} };
  }
  getBoundingClientRect(): DOMRect {
    return this.rect ?? { left: 0, top: 0, right: 400, bottom: 24, width: 400, height: 24, x: 0, y: 0, toJSON: () => ({}) };
  }
}

class SimTemplate extends SimElement {
  content: SimElement;
  constructor(doc: SimDocument) {
    super("template", doc);
    this.content = new SimElement("#fragment", doc);
  }
  set innerHTML(html: string) {
    this.content.replaceChildren();
    // Simulate real browser HTML parser dropping stray end tags (e.g. `</h2>` inside `<p>`) and merging adjacent text.
    // In a template it makes no <html>, <head> or <body> either: their tags are dropped, and what they hold stays.
    // And an <image> is an <img> to it.
    const cleaned = dropStrayEndTags(html)
      .replace(/<\/?(?:html|head|body)(?=[\s/>])[^>]*>/gi, "")
      .replace(/<image(?=[\s/>])/gi, "<img");
    const parsed = M.parseHtml(cleaned);
    buildDom(parsed.children, this.content, cleaned, this.ownerDocument);
    normalizeText(this.content);
  }
}

class SimTextArea extends SimElement {
  constructor(doc: SimDocument) {
    super("textarea", doc);
  }
  set innerHTML(html: string) {
    this.value = M.basicDecoder(html);
  }
}

/** An element's shadow tree: its nodes are not the document's, and its events stay in it. */
export class SimShadowRoot extends SimElement {
  activeElement: SimElement | null = null;
  adoptedStyleSheets: unknown[] = [];
  constructor(host: SimElement) {
    super("#fragment", host.ownerDocument);
    this.host = host;
  }
  getElementById(id: string): SimElement | null {
    return this.querySelectorAll("*").find((el) => el.id === id) ?? null;
  }
}

/** Strips stray closing tags that do not match an open tag on the stack, mirroring browser HTML parsing. */
function dropStrayEndTags(html: string): string {
  const stack: string[] = [];
  const VOID = /^(area|base|br|col|embed|hr|img|input|link|meta|source|track|wbr)$/;
  return html.replace(/<(\/?)([a-z][a-z0-9-]*)([^>]*)>/gi, (full, slash: string, rawTag: string, rest: string) => {
    const tag = rawTag.toLowerCase();
    if (!slash) {
      if (!VOID.test(tag) && !rest.trimEnd().endsWith("/")) stack.push(tag);
      return full;
    }
    const idx = stack.lastIndexOf(tag);
    if (idx < 0) return "";
    stack.length = idx;
    return full;
  });
}

function normalizeText(el: SimElement): void {
  const out: SimNode[] = [];
  for (const c of el.childNodes) {
    if (c instanceof SimText) {
      const prev = out[out.length - 1];
      if (prev instanceof SimText) {
        prev.nodeValue += c.nodeValue;
        c.parentNode = null;
        continue;
      }
    } else if (c instanceof SimElement) {
      normalizeText(c);
    }
    out.push(c);
  }
  el.childNodes = out;
}

/**
 * Which of two points is first in the document, as the DOM orders them: -1, 0 or 1. (A point after an element's last
 * child is after each point in that child: the end of a list is after the end of its last item's text.)
 */
function comparePoints(nA: SimNode, oA: number, nB: SimNode, oB: number): number {
  const path = (n: SimNode, o: number) => {
    const p = [o];
    for (let c = n; c.parentNode; c = c.parentNode) p.unshift(c.parentNode.childNodes.indexOf(c));
    return p;
  };
  const a = path(nA, oA),
    b = path(nB, oB);
  for (let k = 0; k < a.length && k < b.length; k++) if (a[k] !== b[k]) return a[k]! < b[k]! ? -1 : 1;
  // (One is in the child that the other is before.)
  return a.length === b.length ? 0 : a.length < b.length ? -1 : 1;
}

/** A node's length, as a point in it counts: a text's characters, an element's children. */
export const sizeOf = (n: SimNode) => (n instanceof SimText ? n.length : n.childNodes.length);

/** A range refuses a point past its node's end, as every browser does (WebKit's words). */
function inNode(node: SimNode, offset: number): void {
  if (offset > sizeOf(node)) throw new DOMException("The index is not in the allowed range.", "IndexSizeError");
}

export class SimRange {
  startContainer: SimNode;
  startOffset = 0;
  endContainer: SimNode;
  endOffset = 0;
  constructor(private doc: SimDocument) {
    this.startContainer = doc.body;
    this.endContainer = doc.body;
  }
  get collapsed(): boolean {
    return this.startContainer === this.endContainer && this.startOffset === this.endOffset;
  }
  setStart(node: SimNode, offset: number): void {
    inNode(node, offset);
    this.startContainer = node;
    this.startOffset = offset;
  }
  setEnd(node: SimNode, offset: number): void {
    inNode(node, offset);
    this.endContainer = node;
    this.endOffset = offset;
  }
  comparePoint(node: SimNode, offset: number): number {
    if (!this.startContainer.isConnected || !node.isConnected) throw new Error("WrongDocumentError");
    if (comparePoints(node, offset, this.startContainer, this.startOffset) < 0) return -1;
    return comparePoints(node, offset, this.endContainer, this.endOffset) > 0 ? 1 : 0;
  }
  selectNodeContents(n: SimNode): void {
    this.setStart(n, 0);
    this.setEnd(n, sizeOf(n));
  }
  setEndBefore(n: SimNode): void {
    this.setEnd(n.parentNode!, n.parentNode!.childNodes.indexOf(n));
  }
  /** Whether a node is partly in the range: it starts before the range's end and ends after its start. */
  intersectsNode(n: SimNode): boolean {
    const p = n.parentNode;
    if (!p) return true;
    const i = p.childNodes.indexOf(n);
    return comparePoints(p, i, this.endContainer, this.endOffset) < 0 && comparePoints(p, i + 1, this.startContainer, this.startOffset) > 0;
  }
  /** A copy of what is in the range: the nodes in it, cloned, with the text cut at its ends. */
  cloneContents(): SimElement {
    const frag = new SimElement("#fragment", this.doc);
    const slice = (t: SimText) =>
      t.nodeValue.slice(t === this.startContainer ? this.startOffset : 0, t === this.endContainer ? this.endOffset : t.length);
    const into = (n: SimNode, out: SimElement) => {
      for (const c of n.childNodes) {
        if (!this.intersectsNode(c)) continue;
        if (c instanceof SimText) out.appendChild(this.doc.createTextNode(slice(c)));
        else if (c instanceof SimElement) {
          const el = out.appendChild(this.doc.createElement(c.localName));
          for (const a of c.attributes) el.setAttribute(a.name, a.value);
          into(c, el);
        }
      }
    };
    if (this.startContainer === this.endContainer && this.startContainer instanceof SimText)
      frag.appendChild(this.doc.createTextNode(slice(this.startContainer)));
    else {
      let top: SimNode = this.startContainer;
      while (!top.contains(this.endContainer)) top = top.parentNode!;
      into(top, frag);
    }
    return frag;
  }
  toString(): string {
    if (this.startContainer === this.endContainer && this.startContainer instanceof SimText) {
      return this.startContainer.nodeValue.slice(this.startOffset, this.endOffset);
    }
    const texts: SimText[] = [];
    const walk = (n: SimNode) => {
      if (n instanceof SimText) texts.push(n);
      for (const c of n.childNodes) walk(c);
    };
    walk(this.doc.documentElement);
    let out = "";
    for (const t of texts) {
      const startCmp = comparePoints(t, t.nodeValue.length, this.startContainer, this.startOffset);
      const endCmp = comparePoints(t, 0, this.endContainer, this.endOffset);
      if (startCmp <= 0 || endCmp >= 0) continue;
      const s = t === this.startContainer ? this.startOffset : 0;
      const e = t === this.endContainer ? this.endOffset : t.nodeValue.length;
      out += t.nodeValue.slice(s, e);
    }
    return out;
  }
  getClientRects(): DOMRect[] {
    return [{ left: 0, top: 0, right: 8, bottom: 16, width: 8, height: 16, x: 0, y: 0, toJSON: () => ({}) }];
  }
  getBoundingClientRect(): DOMRect {
    return this.getClientRects()[0];
  }
}

export class SimSelection {
  anchorNode: SimNode | null = null;
  anchorOffset = 0;
  focusNode: SimNode | null = null;
  focusOffset = 0;
  constructor(private doc: SimDocument) {}
  get isCollapsed(): boolean {
    return this.anchorNode === this.focusNode && this.anchorOffset === this.focusOffset;
  }
  get rangeCount(): number {
    return this.anchorNode && this.focusNode ? 1 : 0;
  }
  collapse(node: SimNode | null, offset = 0): void {
    this.anchorNode = this.focusNode = node;
    this.anchorOffset = this.focusOffset = offset;
  }
  setBaseAndExtent(aNode: SimNode, aOff: number, fNode: SimNode, fOff: number): void {
    this.anchorNode = aNode;
    this.anchorOffset = aOff;
    this.focusNode = fNode;
    this.focusOffset = fOff;
  }
  removeAllRanges(): void {
    this.anchorNode = this.focusNode = null;
    this.anchorOffset = this.focusOffset = 0;
  }
  getRangeAt(i: number): SimRange {
    if (i !== 0 || !this.anchorNode || !this.focusNode) throw new Error("No range");
    const r = this.doc.createRange();
    // An end past its node's end (removeChild, above): WebKit's range is empty then, at the other end, or at the
    // document's start when both are.
    const past = (n: SimNode, o: number) => o > sizeOf(n);
    const [a, f] = [past(this.anchorNode, this.anchorOffset), past(this.focusNode, this.focusOffset)];
    if (a || f) {
      const [node, offset] = !a
        ? [this.anchorNode, this.anchorOffset]
        : !f
          ? [this.focusNode, this.focusOffset]
          : [this.doc.documentElement, 0];
      r.setStart(node, offset);
      r.setEnd(node, offset);
      return r;
    }
    const cmp = comparePoints(this.anchorNode, this.anchorOffset, this.focusNode, this.focusOffset);
    if (cmp <= 0) {
      r.setStart(this.anchorNode, this.anchorOffset);
      r.setEnd(this.focusNode, this.focusOffset);
    } else {
      r.setStart(this.focusNode, this.focusOffset);
      r.setEnd(this.anchorNode, this.anchorOffset);
    }
    return r;
  }
  modify(): void {
    /* noop */
  }
}

export interface SimEvent {
  type: string;
  target: SimNode | null;
  cancelable: boolean;
  defaultPrevented: boolean;
  isComposing?: boolean;
  inputType?: string;
  data?: string | null;
  dataTransfer?: { getData(type: string): string } | null;
  getTargetRanges?: () => { startContainer: SimNode; startOffset: number; endContainer: SimNode; endOffset: number }[];
  key?: string;
  code?: string;
  shiftKey?: boolean;
  altKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  button?: number;
  detail?: number;
  clientX?: number;
  clientY?: number;
  preventDefault(): void;
  stopPropagation(): void;
}

class NoopObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
  takeRecords(): unknown[] {
    return [];
  }
}

export class SimWindow {
  location = { pathname: "/", origin: "https://example.com" };
  scrollX = 0;
  scrollY = 0;
  innerHeight = 800;
  MutationObserver = NoopObserver;
  ResizeObserver = NoopObserver;
  CSS = { highlights: new Map<string, unknown>() };
  Element = SimElement;
  innerWidth = 1000;
  devicePixelRatio = 1;
  heard: Heard = new Map();
  constructor(readonly document: SimDocument) {}
  addEventListener(type: string, fn: EventListener, opts?: AddEventListenerOptions | boolean): void {
    listen(this.heard, type, fn, opts);
  }
  removeEventListener(type: string, fn: EventListener): void {
    this.heard.get(type)?.delete(fn);
  }
  dispatchEvent(ev: { type: string }): boolean {
    fire(this.heard, ev);
    return true;
  }
  getSelection(): SimSelection {
    return this.document.getSelection();
  }
  focusCalls = 0;
  focus(): void {
    this.focusCalls++;
    this.document.setFocused(true);
  }
  scrollBy(): void {}
  scrollTo(): void {}
  requestAnimationFrame(cb: FrameRequestCallback): number {
    cb(0);
    return 1;
  }
  cancelAnimationFrame(): void {}
  getComputedStyle(el?: SimElement): Record<string, string> {
    return {
      position: "static",
      borderStyle: "none",
      backgroundImage: "none",
      backgroundColor: "rgba(0, 0, 0, 0)",
      cursor: "auto",
      overflowX: "visible",
      overflowY: "visible",
      display: "block",
      flexDirection: "row",
      boxShadow: "none",
      paddingTop: "0px",
      paddingBottom: "0px",
      ...(el?.computedStyle ?? {}),
    };
  }
}

export class SimDocument {
  documentElement: SimElement;
  head: SimElement;
  body: SimElement;
  activeElement: SimElement | null = null;
  readonly defaultView: SimWindow;
  private selection: SimSelection;
  heard: Heard = new Map();
  private focused = true;

  constructor(src: string) {
    this.documentElement = new SimElement("html", this);
    this.head = new SimElement("head", this);
    this.body = new SimElement("body", this);
    this.selection = new SimSelection(this);
    this.defaultView = new SimWindow(this);
    const browserHtml = dropStrayEndTags(src);
    const root = M.parseHtml(browserHtml);
    const htmlNode = root.children.find((c): c is M.ElementNode => c.kind === "element" && c.tag === "html");
    const headNode = (htmlNode ?? root).children.find((c): c is M.ElementNode => c.kind === "element" && c.tag === "head");
    const bodyNode = (htmlNode ?? root).children.find((c): c is M.ElementNode => c.kind === "element" && c.tag === "body");
    if (headNode) {
      copyAttrs(browserHtml.slice(headNode.from, headNode.openTo), this.head);
      this.documentElement.appendChild(this.head);
      buildDom(headNode.children, this.head, browserHtml, this);
    }
    this.documentElement.appendChild(this.body);
    if (bodyNode) {
      copyAttrs(browserHtml.slice(bodyNode.from, bodyNode.openTo), this.body);
      buildDom(bodyNode.children, this.body, browserHtml, this);
    } else {
      buildDom(root.children, this.body, browserHtml, this);
    }
    normalizeText(this.body);
    this.activeElement = this.body;
  }

  hasFocus(): boolean {
    return this.focused;
  }
  setFocused(on: boolean): void {
    this.focused = on;
  }
  getSelection(): SimSelection {
    return this.selection;
  }
  createElement(tag: string): SimElement {
    const t = tag.toLowerCase();
    if (t === "template") return new SimTemplate(this);
    if (t === "textarea") return new SimTextArea(this);
    return new SimElement(t, this);
  }
  createTextNode(text: string): SimText {
    return new SimText(text, this);
  }
  createRange(): SimRange {
    return new SimRange(this);
  }
  createTreeWalker(root: SimNode, whatToShow: number, filter?: { acceptNode: (n: SimNode) => number }) {
    const flat: SimNode[] = [];
    const walk = (n: SimNode) => {
      for (const c of n.childNodes) {
        const show = (c.nodeType === 1 && (whatToShow & 1) !== 0) || (c.nodeType === 3 && (whatToShow & 4) !== 0);
        const verdict = show ? (filter ? filter.acceptNode(c) : 1) : 3;
        if (verdict === 1) flat.push(c);
        if (verdict !== 2) walk(c);
      }
    };
    walk(root);
    let idx = 0;
    return {
      nextNode: () => (idx < flat.length ? flat[idx++]! : null),
    };
  }
  querySelectorAll(sel: string): SimElement[] {
    return this.documentElement.querySelectorAll(sel);
  }
  querySelector(sel: string): SimElement | null {
    return this.documentElement.querySelector(sel);
  }
  addEventListener(type: string, fn: EventListener, opts?: AddEventListenerOptions | boolean): void {
    listen(this.heard, type, fn, opts);
  }
  removeEventListener(type: string, fn: EventListener): void {
    this.heard.get(type)?.delete(fn);
  }
  dispatchEvent(ev: { type: string }): boolean {
    fire(this.heard, ev);
    return true;
  }
  dispatch(ev: Omit<SimEvent, "defaultPrevented" | "preventDefault" | "stopPropagation">): SimEvent {
    const full: SimEvent = {
      ...ev,
      defaultPrevented: false,
      preventDefault() {
        if (this.cancelable) this.defaultPrevented = true;
      },
      stopPropagation() {},
    };
    fire(this.heard, full);
    return full;
  }
}

function copyAttrs(openTag: string, el: SimElement): void {
  const m = /^<[a-z0-9-]+([\s\S]*?)\/?>$/i.exec(openTag);
  if (!m) return;
  for (const a of m[1].matchAll(/([a-zA-Z_:][\w:.-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g)) {
    el.setAttribute(a[1].toLowerCase(), a[2] ?? a[3] ?? a[4] ?? "");
  }
}

function buildDom(nodes: M.SourceNode[], parent: SimElement, src: string, doc: SimDocument): void {
  for (const n of nodes) {
    if (n.kind === "text") {
      const { text } = M.decodeText(src, n.from, n.to, false, M.basicDecoder);
      if (text) parent.appendChild(doc.createTextNode(text));
    } else if (n.tag !== "#comment" && !n.tag.startsWith("!")) {
      const el = doc.createElement(n.tag);
      copyAttrs(src.slice(n.from, n.openTo), el);
      parent.appendChild(el);
      buildDom(n.children, el, src, doc);
    }
  }
}

// Provide global NodeFilter constants if Bun runtime doesn't define them.
if (typeof globalThis.NodeFilter === "undefined") {
  (globalThis as unknown as Record<string, unknown>).NodeFilter = {
    SHOW_ELEMENT: 1,
    SHOW_TEXT: 4,
    FILTER_ACCEPT: 1,
    FILTER_REJECT: 2,
    FILTER_SKIP: 3,
  };
}
if (typeof globalThis.Event === "undefined") {
  (globalThis as unknown as Record<string, unknown>).Event = class {
    constructor(readonly type: string) {}
  };
}

export interface MountedSim {
  readonly doc: SimDocument;
  readonly win: SimWindow;
  readonly page: Page;
  readonly notices: string[];
  readonly reloads: string[];
  /** Performs a browser-accurate beforeinput -> (if not prevented or not cancelable) native DOM mutation + input event. */
  browserInput(opts: {
    inputType: string;
    data: string | null;
    dataTransferText?: string;
    cancelable?: boolean;
    isComposing?: boolean;
    range?: { node: SimText; start: number; end: number };
    mutateDom?: () => void;
  }): void;
}

/** What a browser does with one input: beforeinput, then (if nothing prevented it) its own change to the DOM, and input. */
export function browserInput(doc: SimDocument, opts: Parameters<MountedSim["browserInput"]>[0]): void {
  const cancelable = opts.cancelable ?? true;
  const sel = doc.getSelection();
  const targetRange = opts.range
    ? [
        {
          startContainer: opts.range.node,
          startOffset: opts.range.start,
          endContainer: opts.range.node,
          endOffset: opts.range.end,
        },
      ]
    : sel.anchorNode && sel.focusNode
      ? [
          {
            startContainer: sel.anchorNode,
            startOffset: sel.anchorOffset,
            endContainer: sel.focusNode,
            endOffset: sel.focusOffset,
          },
        ]
      : [];
  const dataTransfer =
    opts.dataTransferText !== undefined ? { getData: (t: string) => (t === "text/plain" ? opts.dataTransferText! : "") } : null;
  const ev = doc.dispatch({
    type: "beforeinput",
    target: doc.body,
    cancelable,
    isComposing: opts.isComposing ?? false,
    inputType: opts.inputType,
    data: opts.data,
    dataTransfer,
    getTargetRanges: () => targetRange,
  });
  if (!ev.defaultPrevented) {
    if (opts.mutateDom) {
      opts.mutateDom();
    } else {
      const text = opts.data ?? opts.dataTransferText ?? "";
      const r = opts.range;
      if (r && r.node.isConnected) {
        const s = Math.min(r.start, r.node.nodeValue.length);
        const e = Math.min(Math.max(s, r.end), r.node.nodeValue.length);
        r.node.nodeValue = r.node.nodeValue.slice(0, s) + text + r.node.nodeValue.slice(e);
        sel.collapse(r.node, s + text.length);
      } else if (sel.anchorNode instanceof SimText && sel.anchorNode.isConnected) {
        const t = sel.anchorNode;
        const s = Math.min(sel.anchorOffset, t.nodeValue.length);
        const e = sel.focusNode === t ? Math.min(sel.focusOffset, t.nodeValue.length) : s;
        const lo = Math.min(s, e);
        const hi = Math.max(s, e);
        if (opts.inputType.startsWith("delete") && lo === hi && lo > 0) {
          t.nodeValue = t.nodeValue.slice(0, lo - 1) + t.nodeValue.slice(lo);
          sel.collapse(t, lo - 1);
        } else {
          t.nodeValue = t.nodeValue.slice(0, lo) + text + t.nodeValue.slice(hi);
          sel.collapse(t, lo + text.length);
        }
      }
    }
    doc.dispatch({
      type: "input",
      target: doc.body,
      cancelable: false,
      isComposing: opts.isComposing ?? false,
      inputType: opts.inputType,
      data: opts.data,
      dataTransfer,
    });
  }
}

/** Mounts the real `Page` + `createTextEditor` onto a `SimDocument` with full `attach()` + `bind()`. */
export function mountSimEditor(html: string, beforeAttach?: (doc: SimDocument) => void): MountedSim {
  const doc = new SimDocument(html);
  beforeAttach?.(doc);
  const win = doc.defaultView;
  const notices: string[] = [];
  const reloads: string[] = [];
  const state = EditorState.create({ doc: html, selection: EditorSelection.cursor(0), extensions: [history()] });
  const page = new Page(
    {
      win: win as unknown as Window,
      source: sourceDigest(html),
      state,
      base: "/",
      headless: false,
      onNotice: (msg) => notices.push(msg),
      onReload: (_view, reason) => reloads.push(reason ?? "reload"),
    },
    createTextEditor
  );
  // Put focus + caret at the end of the first editable unit, as when a person clicks into a paragraph.
  const first = page.core.units.find((u) => u.runs.some((r) => r.editable));
  if (first) {
    const pos = M.textEnd(first);
    page.state = page.state.update({ selection: EditorSelection.cursor(pos) }).state;
    page.editor!.focus();
  }

  return { doc, win, page, notices, reloads, browserInput: (opts) => browserInput(doc, opts) };
}
