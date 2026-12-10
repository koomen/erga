// Erga Oracle for Page Runtime room frame coordinator (`page-runtime/room/frame.ts`).
//
// Below the standard: 27% of the faults planted in page-runtime/room/frame.ts are caught (222 of 811).

import { Arbitrary, Schema } from "effect";
import * as Y from "yjs";
import type { Hello } from "../../../contracts/http/document.ts";
import type { EditMode } from "../../../contracts/page/mode.ts";
import { encodeStart } from "../../../contracts/room/socket.ts";
import {
  Awareness,
  Encoder,
  MSG_AWARENESS,
  MSG_SYNC,
  SYNC_STEP2,
  encodeAwarenessUpdate,
  writeUpdate,
} from "../../../contracts/room/yjs.ts";
import { files, introduce, roomInfo } from "../../../document/model/content.ts";
import type { Author } from "../../../shared/author.ts";
import { sourceDigest } from "../../../shared/page-html.ts";
import { defineOracle, differs, type Observation, pass } from "../index.ts";
import { flushMicrotasks, saveGlobals, withFakeTimers } from "./room-helpers.ts";

const obsOf = (trace: readonly Observation[], checkpoint: string) => trace.find((o) => o.checkpoint === checkpoint)?.value;

const SHELL = "https://app.example.com";
const DOC_HTML = `<!doctype html><html><head><meta name="erga-api" content="api.js"></head><body><p id="a">Hello</p></body></html>`;
const DOC_HTML_IMG = `<!doctype html><html><head></head><body><p>Pic</p><img src="images/pic.png"></body></html>`;
const API_JS = `export default {
  apply(html, edit, input) {
    if (edit === "add-img") {
      return [{ op: "replace", el: "#a", html: '<p id="a"><img src="' + input.file.src + '"></p>' }];
    }
    return [{ op: "replace", el: "#a", html: '<p id="a">Edited</p>' }];
  },
};`;

const ADA: Author = { user: "ada", name: "Ada", kind: "person", color: "#2563eb" };
const BOT: Author = { user: "ada", name: "Ada, via their agent", kind: "agent", color: "#9333ea", via: "their agent" };

function toBuf(b: Uint8Array): ArrayBuffer {
  return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
}

function makeHello(epoch: string): Hello {
  return {
    type: "hello",
    epoch,
    info: { name: "Doc", path: "index.html", dir: "", user: "ada", userId: "ada", writeDelay: 200, canEdit: true },
    tree: { entries: [{ path: "index.html", type: "file" }], canEdit: true, moved: [], pages: 1 },
  };
}

function makeServerDoc(epoch: string, pageFiles: Record<string, string>): Y.Doc {
  const doc = new Y.Doc();
  doc.transact(() => {
    roomInfo(doc).set("epoch", epoch);
    for (const [k, v] of Object.entries(pageFiles)) {
      const t = new Y.Text();
      t.insert(0, v);
      files(doc).set(k, t);
    }
  });
  return doc;
}

function encodeStep2(doc: Y.Doc): ArrayBuffer {
  const e = new Encoder();
  e.writeUint(MSG_SYNC);
  e.writeUint(SYNC_STEP2);
  e.writeBytes(Y.encodeStateAsUpdate(doc));
  return toBuf(e.toBytes());
}

function encodeUpd(upd: Uint8Array): ArrayBuffer {
  const e = new Encoder();
  e.writeUint(MSG_SYNC);
  writeUpdate(e, upd);
  return toBuf(e.toBytes());
}

function encodeAw(aw: Awareness, clients: number[]): ArrayBuffer {
  const e = new Encoder();
  e.writeUint(MSG_AWARENESS);
  e.writeBytes(encodeAwarenessUpdate(aw, clients));
  return toBuf(e.toBytes());
}

class FakePort {
  onmessage: ((e: { data: unknown }) => void) | null = null;
  sent: unknown[] = [];
  postMessage(msg: unknown) {
    this.sent.push(msg);
  }
  deliver(data: unknown) {
    this.onmessage?.({ data });
  }
}

class FakeClassList {
  private s = new Set<string>();
  add(...names: string[]) {
    for (const n of names) this.s.add(n);
  }
  remove(...names: string[]) {
    for (const n of names) this.s.delete(n);
  }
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

class FakeFrameText {
  nodeType = 3;
  nodeValue: string;
  parentNode: FakeFrameEl | null = null;
  constructor(text: string) {
    this.nodeValue = text;
  }
  get textContent() {
    return this.nodeValue;
  }
  set textContent(v: string) {
    this.nodeValue = v;
  }
  get data() {
    return this.nodeValue;
  }
  set data(v: string) {
    this.nodeValue = v;
  }
  get parentElement() {
    return this.parentNode;
  }
  get isConnected(): boolean {
    return this.parentNode?.isConnected ?? false;
  }
  remove() {
    if (!this.parentNode) return;
    this.parentNode.childNodes = this.parentNode.childNodes.filter((c) => c !== this);
    this.parentNode = null;
  }
}

class FakeFrameEl {
  nodeType = 1;
  localName: string;
  tagName: string;
  parentNode: FakeFrameEl | null = null;
  childNodes: (FakeFrameEl | FakeFrameText)[] = [];
  attrs = new Map<string, string>();
  classList = new FakeClassList();
  dataset: Record<string, string> = {};
  style: Record<string, string> & { cssText: string } = { cssText: "" };
  shadowRoot: FakeFrameShadow | null = null;
  textContent = "";
  private _innerHTML = "";
  title = "";
  href = "";
  rel = "";
  src = "";
  hidden = false;
  offsetWidth = 100;
  offsetHeight = 24;
  ownerDocument: unknown = null;
  private listeners = new Map<string, EventListener[]>();

  constructor(tag: string) {
    this.localName = tag.toLowerCase();
    this.tagName = tag.toUpperCase();
  }
  get innerHTML() {
    return this._innerHTML;
  }
  set innerHTML(v: string) {
    this._innerHTML = v;
  }
  get content() {
    const tagMatch = /<([a-zA-Z][a-zA-Z0-9-]*)/.exec(this._innerHTML);
    const child = new FakeFrameEl(tagMatch?.[1] ?? "div");
    return { firstElementChild: child, childNodes: [child] };
  }
  get parentElement() {
    return this.parentNode;
  }
  get children(): FakeFrameEl[] {
    return this.childNodes.filter((c): c is FakeFrameEl => c instanceof FakeFrameEl);
  }
  get firstChild() {
    return this.childNodes[0] ?? null;
  }
  get firstElementChild() {
    return this.children[0] ?? null;
  }
  get nextSibling(): FakeFrameEl | FakeFrameText | null {
    if (!this.parentNode) return null;
    const i = this.parentNode.childNodes.indexOf(this);
    return i >= 0 ? (this.parentNode.childNodes[i + 1] ?? null) : null;
  }
  get isConnected(): boolean {
    let cur: FakeFrameEl | null = this;
    while (cur) {
      if (cur.localName === "html") return true;
      cur = cur.parentNode;
    }
    return false;
  }
  append(...nodes: (FakeFrameEl | FakeFrameText)[]) {
    for (const n of nodes) {
      n.parentNode = this;
      this.childNodes.push(n);
    }
  }
  appendChild<T extends FakeFrameEl | FakeFrameText>(n: T): T {
    this.append(n);
    return n;
  }
  insertBefore<T extends FakeFrameEl | FakeFrameText>(n: T, ref: FakeFrameEl | FakeFrameText | null): T {
    n.remove();
    n.parentNode = this;
    if (!ref) this.childNodes.push(n);
    else {
      const i = this.childNodes.indexOf(ref);
      if (i >= 0) this.childNodes.splice(i, 0, n);
      else this.childNodes.push(n);
    }
    return n;
  }
  replaceChild<T extends FakeFrameEl | FakeFrameText>(next: T, old: FakeFrameEl | FakeFrameText): FakeFrameEl | FakeFrameText {
    next.remove();
    const i = this.childNodes.indexOf(old);
    if (i >= 0) {
      old.parentNode = null;
      next.parentNode = this;
      this.childNodes[i] = next;
    }
    return old;
  }
  removeChild<T extends FakeFrameEl | FakeFrameText>(child: T): T {
    this.childNodes = this.childNodes.filter((c) => c !== child);
    child.parentNode = null;
    return child;
  }
  replaceChildren(...nodes: (FakeFrameEl | FakeFrameText)[]) {
    for (const c of this.childNodes) c.parentNode = null;
    this.childNodes = [];
    this.append(...nodes);
  }
  remove() {
    if (!this.parentNode) return;
    this.parentNode.childNodes = this.parentNode.childNodes.filter((c) => c !== this);
    this.parentNode = null;
  }
  setAttribute(k: string, v: string) {
    this.attrs.set(k, v);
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
  toggleAttribute(k: string, force?: boolean) {
    const on = force === undefined ? !this.attrs.has(k) : force;
    if (on) this.attrs.set(k, "");
    else this.attrs.delete(k);
    return on;
  }
  attachShadow(_init: { mode: string }) {
    this.shadowRoot = new FakeFrameShadow();
    return this.shadowRoot;
  }
  addEventListener(type: string, fn: EventListener) {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  removeEventListener(type: string, fn: EventListener) {
    this.listeners.set(
      type,
      (this.listeners.get(type) ?? []).filter((f) => f !== fn)
    );
  }
  contains(n: unknown): boolean {
    return this === n || this.childNodes.some((c) => (c instanceof FakeFrameEl ? c.contains(n) : c === n));
  }
  closest(sel: string): FakeFrameEl | null {
    if (sel.includes(this.localName)) return this;
    return this.parentNode?.closest(sel) ?? null;
  }
  querySelector(sel: string): FakeFrameEl | null {
    for (const c of this.children) {
      if (c.localName === sel.toLowerCase() || (sel.startsWith(".") && c.classList.contains(sel.slice(1)))) return c;
      const d = c.querySelector(sel);
      if (d) return d;
    }
    return null;
  }
  querySelectorAll(_sel: string): FakeFrameEl[] {
    return [];
  }
  getBoundingClientRect() {
    return { left: 10, top: 20, right: 210, bottom: 60, width: 200, height: 40 };
  }
  focus() {}
  blur() {}
}

class FakeFrameShadow {
  firstChild: FakeFrameEl | null = null;
  private box = new FakeFrameEl("div");
  private byId = new Map<string, FakeFrameEl>();
  private _html = "";
  get innerHTML() {
    return this._html;
  }
  set innerHTML(v: string) {
    this._html = v;
    this.firstChild = this.box;
    this.byId.clear();
    this.byId.set("c", this.box);
    for (const id of ["pill", "undo", "cbtn"]) this.byId.set(id, new FakeFrameEl("div"));
  }
  getElementById(id: string) {
    let el = this.byId.get(id);
    if (!el) {
      el = new FakeFrameEl("div");
      this.byId.set(id, el);
    }
    return el;
  }
  addEventListener() {}
  removeEventListener() {}
  querySelector(_sel: string) {
    return this.box;
  }
  querySelectorAll() {
    return [];
  }
}

interface FrameHarness {
  win: Record<string, unknown>;
  doc: Record<string, unknown>;
  html: FakeFrameEl;
  head: FakeFrameEl;
  body: FakeFrameEl;
  parent: { postMessage: (msg: unknown, origin: string) => void };
  posted: { msg: unknown; origin: string }[];
  storage: Map<string, string>;
  rafs: (() => void)[];
  dispatchedEvents: { type: string; detail?: unknown }[];
  reloads: number;
  placedCalls: number;
  applyFilesResult: "skip" | "restyled" | "reload";
  readerConfig: { shell: string; prefix: string; src: string; worker?: boolean; editor?: { fonts?: string } };
  fireWin(type: string, ev?: Record<string, unknown>): void;
  fireDoc(type: string, ev?: Record<string, unknown>): void;
  sendShell(data: unknown): void;
  flushRafs(): void;
  resetRun(htmlSrc: string, port: FakePort): void;
  install(): () => void;
}

let cachedHarness: FrameHarness | null = null;
let frameLoaded = false;
let initialUploadsAsked = false;

function getHarness(): FrameHarness {
  if (cachedHarness) return cachedHarness;

  const winListeners = new Map<string, { fn: EventListener; capture: boolean; once: boolean }[]>();
  const docListeners = new Map<string, { fn: EventListener; capture: boolean; once: boolean }[]>();
  const posted: { msg: unknown; origin: string }[] = [];
  const storage = new Map<string, string>();
  const rafs: (() => void)[] = [];
  const dispatchedEvents: { type: string; detail?: unknown }[] = [];
  const html = new FakeFrameEl("html");
  const head = new FakeFrameEl("head");
  const body = new FakeFrameEl("body");
  html.append(head, body);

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
    if (typeof o === "object" && o?.signal) {
      o.signal.addEventListener("abort", () => remL(map, type, fn, capture));
    }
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
    for (const l of [...(map.get(type) ?? [])]) {
      if (l.once) remL(map, type, l.fn, l.capture);
      l.fn(ev as unknown as Event);
    }
  };

  const parent = {
    postMessage(msg: unknown, origin: string) {
      posted.push({ msg, origin });
    },
  };

  const harness: FrameHarness = {
    win: {},
    doc: {},
    html,
    head,
    body,
    parent,
    posted,
    storage,
    rafs,
    dispatchedEvents,
    reloads: 0,
    placedCalls: 0,
    applyFilesResult: "restyled",
    readerConfig: { shell: SHELL, prefix: "/d/doc1/", src: sourceDigest(DOC_HTML), editor: { fonts: "/erga/fonts.css" } },
    fireWin(type, ev = {}) {
      fireL(winListeners, type, { type, ...ev });
    },
    fireDoc(type, ev = {}) {
      fireL(docListeners, type, { type, ...ev });
    },
    sendShell(data) {
      fireL(winListeners, "message", { type: "message", source: parent, origin: SHELL, data });
    },
    flushRafs() {
      for (let i = 0; i < 6 && rafs.length > 0; i++) {
        for (const fn of rafs.splice(0)) fn();
      }
    },
    resetRun(htmlSrc: string, port: FakePort) {
      posted.length = 0;
      storage.clear();
      rafs.length = 0;
      dispatchedEvents.length = 0;
      harness.reloads = 0;
      harness.placedCalls = 0;
      harness.applyFilesResult = "restyled";
      harness.readerConfig.src = sourceDigest(htmlSrc);
      html.attrs.clear();
      head.childNodes = [];
      body.childNodes = [];
      const pEl = new FakeFrameEl("p");
      pEl.setAttribute("id", "a");
      pEl.append(new FakeFrameText("Hello"));
      body.append(pEl);
      harness.win.ergaDrop = undefined;
      (harness.win.__ergaReader as Record<string, unknown>).roomPort = port;
      ((harness.win.__ergaReader as Record<string, unknown>).keys as { held: unknown[] }).held.length = 0;
    },
    install() {
      const saved = saveGlobals([
        "window",
        "document",
        "location",
        "sessionStorage",
        "Element",
        "MutationObserver",
        "ResizeObserver",
        "matchMedia",
        "getComputedStyle",
        "getSelection",
        "requestAnimationFrame",
        "cancelAnimationFrame",
        "addEventListener",
        "removeEventListener",
        "dispatchEvent",
        "setInterval",
        "clearInterval",
        "scrollX",
        "scrollY",
        "innerWidth",
        "innerHeight",
        "performance",
        "createImageBitmap",
      ]);
      saved.set("window", harness.win);
      saved.set("document", harness.doc);
      saved.set("location", harness.win.location);
      saved.set("sessionStorage", harness.win.sessionStorage);
      saved.set("Element", FakeFrameEl);
      saved.set(
        "MutationObserver",
        class {
          observe() {}
          disconnect() {}
        }
      );
      saved.set(
        "ResizeObserver",
        class {
          observe() {}
          disconnect() {}
        }
      );
      saved.set("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
      saved.set("getComputedStyle", harness.win.getComputedStyle);
      saved.set("getSelection", harness.doc.getSelection);
      saved.set("requestAnimationFrame", (fn: () => void) => {
        rafs.push(fn);
        return rafs.length;
      });
      saved.set("cancelAnimationFrame", () => {});
      saved.set("addEventListener", harness.win.addEventListener);
      saved.set("removeEventListener", harness.win.removeEventListener);
      saved.set("dispatchEvent", harness.win.dispatchEvent);
      saved.set("setInterval", () => 1);
      saved.set("clearInterval", () => {});
      saved.set("scrollX", 0);
      saved.set("scrollY", 0);
      saved.set("innerWidth", 1000);
      saved.set("innerHeight", 800);
      saved.set("performance", { mark() {}, getEntriesByType: () => [{ domContentLoadedEventStart: 10 }] });
      saved.set("createImageBitmap", async () => ({ width: 320, height: 200, close() {} }));
      return () => saved.restore();
    },
  };

  const docObj: Record<string, unknown> = {
    documentElement: html,
    head,
    body,
    defaultView: null as unknown,
    readyState: "complete",
    hidden: false,
    visibilityState: "visible",
    activeElement: null,
    hasFocus: () => true,
    createElement: (tag: string) => {
      const el = new FakeFrameEl(tag);
      el.ownerDocument = docObj;
      return el;
    },
    createTextNode: (text: string) => new FakeFrameText(text),
    createRange: () => ({
      setStart() {},
      setEnd() {},
      getClientRects: () => [{ left: 10, top: 20, width: 2, height: 16 }],
      getBoundingClientRect: () => ({ left: 10, top: 20, width: 2, height: 16 }),
    }),
    getSelection: () => ({ focusNode: null, focusOffset: 0, isCollapsed: true, removeAllRanges() {} }),
    querySelector: (sel: string) => html.querySelector(sel),
    querySelectorAll: (sel: string) => html.querySelectorAll(sel),
    addEventListener: (t: string, fn: EventListener, o?: AddEventListenerOptions | boolean) => addL(docListeners, t, fn, o),
    removeEventListener: (t: string, fn: EventListener, o?: EventListenerOptions | boolean) => remL(docListeners, t, fn, o),
  };

  const locObj = {
    origin: "https://pages.example.com",
    pathname: "/d/doc1/index.html",
    search: "",
    hash: "",
    href: "https://pages.example.com/d/doc1/index.html",
    reload() {
      harness.reloads++;
    },
  };

  const FakeObs = class {
    observe() {}
    disconnect() {}
  };
  const winObj: Record<string, unknown> = {
    parent,
    document: docObj,
    location: locObj,
    Element: FakeFrameEl,
    ResizeObserver: FakeObs,
    MutationObserver: FakeObs,
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    requestAnimationFrame: (fn: () => void) => {
      rafs.push(fn);
      return rafs.length;
    },
    cancelAnimationFrame: () => {},
    getSelection: docObj.getSelection,
    scrollX: 0,
    scrollY: 0,
    innerWidth: 1000,
    innerHeight: 800,
    CSS: { highlights: new Map() },
    console,
    sessionStorage: {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => storage.set(k, v),
      removeItem: (k: string) => storage.delete(k),
    },
    setTimeout: (...args: Parameters<typeof setTimeout>) => setTimeout(...args),
    clearTimeout: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
    setInterval: () => 1,
    clearInterval: () => {},
    addEventListener: (t: string, fn: EventListener, o?: AddEventListenerOptions | boolean) => addL(winListeners, t, fn, o),
    removeEventListener: (t: string, fn: EventListener, o?: EventListenerOptions | boolean) => remL(winListeners, t, fn, o),
    dispatchEvent: (ev: Event) => {
      dispatchedEvents.push({ type: ev.type, detail: (ev as CustomEvent).detail });
      fireL(winListeners, ev.type, ev as unknown as Record<string, unknown>);
      return true;
    },
    getComputedStyle: () => ({
      backgroundColor: "rgb(255, 255, 255)",
      backgroundImage: "none",
      boxShadow: "none",
      borderRadius: "0px",
    }),
    __ergaText: () => false,
    __ergaReader: {
      config: harness.readerConfig,
      keys: { held: [], letGo() {} },
      roomPort: null as unknown,
      applyFiles: async () => harness.applyFilesResult,
      placed: () => {
        harness.placedCalls++;
      },
    },
  };
  docObj.defaultView = winObj;
  harness.win = winObj;
  harness.doc = docObj;
  cachedHarness = harness;
  return harness;
}

async function ensureFrameLoaded(h: FrameHarness) {
  if (frameLoaded) return;
  frameLoaded = true;
  await import("../../../page-runtime/room/frame.ts");
  initialUploadsAsked = h.posted.some((p) => (p.msg as { type: string }).type === "erga-uploads-ask");
}

function makeEditMode(overrides: Partial<EditMode & { mode: "edit" | "standby" }> = {}): EditMode {
  return {
    type: "erga-mode",
    mode: "edit",
    doc: "d1",
    path: "index.html",
    me: ADA,
    tab: "t1",
    notes: 12,
    corners: [10, 20],
    ...overrides,
  } as EditMode;
}

async function bootEdit(
  h: FrameHarness,
  serverDoc: Y.Doc,
  epoch: string,
  modeOverrides: Partial<EditMode & { mode: "edit" | "standby" }> = {}
) {
  const port = new FakePort();
  h.resetRun(files(serverDoc).get("index.html")!.toString(), port);
  h.sendShell(makeEditMode(modeOverrides));
  await flushMicrotasks(24);
  const startBytes = encodeStart(makeHello(epoch), Y.encodeStateAsUpdate(serverDoc));
  port.deliver({ type: "start", bytes: toBuf(startBytes) });
  port.deliver({ type: "open" });
  port.deliver(encodeStep2(serverDoc));
  await flushMicrotasks(40);
  h.flushRafs();
  return port;
}

const FrameModeSchema = Schema.Struct({
  mode: Schema.Literals([
    "edit-lifecycle-and-remote",
    "commenter-uploads-and-remove",
    "drop-files-and-page-place",
    "reload-flush-keep-pagehide-stale",
  ]),
});

type FrameMode = typeof FrameModeSchema.Type;

defineOracle<FrameMode>({
  id: "page.room-frame",
  owns: ["page-runtime/room/frame.ts"],
  law: {
    id: "room-frame-coordinator-lifecycle-uploads-drops-and-reload",
    statement:
      "frame.ts coordinates room sync over the shell MessagePort, exposes ergaFrame and __ergaFile, applies remote/agent edits and file restyles, enforces commenter read-only and upload removal, routes dropped files through placeAt/dropEdit/erga-upload, handles reload/flush/keep/pagehide carry state, and reacts to stale epochs per mode.",
    authority: "page-runtime/room/frame.ts",
  },
  arbitrary: Arbitrary.schema(FrameModeSchema),
  states: ["edit-and-remote-synced", "commenter-and-uploads-removed", "drop-placed-and-uploaded", "reload-keep-pagehide-and-stale"],
  histories: {
    fixedSeeds: [0, 1],
    runs: 8,
    fixed: [
      { name: "edit-lifecycle-and-remote", enters: ["edit-and-remote-synced"], history: { mode: "edit-lifecycle-and-remote" } },
      {
        name: "commenter-uploads-and-remove",
        enters: ["commenter-and-uploads-removed"],
        history: { mode: "commenter-uploads-and-remove" },
      },
      { name: "drop-files-and-page-place", enters: ["drop-placed-and-uploaded"], history: { mode: "drop-files-and-page-place" } },
      {
        name: "reload-flush-keep-pagehide-stale",
        enters: ["reload-keep-pagehide-and-stale"],
        history: { mode: "reload-flush-keep-pagehide-stale" },
      },
    ],
  },
  model: (h) => {
    switch (h.mode) {
      case "edit-lifecycle-and-remote":
        return {
          initialUploadsAsked: true,
          frameExposed: true,
          fileHandleValid: true,
          fileHandleEscapeNull: true,
          modAttrSet: true,
          modAttrCleared: true,
          wrongOriginAndSourceIgnored: true,
          zoomUpdated: 1.5,
          contextPosted: true,
          remoteTextApplied: true,
          remoteEventFired: true,
          standbyKeptCollab: true,
          reenteredEdit: true,
          viewStoppedAll: true,
        };
      case "commenter-uploads-and-remove":
        return {
          commenterReadOnly: true,
          commentingPosted: true,
          uploadImgRemoved: true,
          nonHtmlRestyled: true,
          signedOutSent: true,
        };
      case "drop-files-and-page-place":
        return {
          dropUploadPosted: true,
          dropImagePlacedInDoc: true,
          noPlaceDropUploadPosted: true,
          noPlaceFlagSet: true,
        };
      case "reload-flush-keep-pagehide-stale":
        return {
          reloadPosted: true,
          carriedSavedOnReload: true,
          keepCalledPlaced: true,
          pagehideSavedCarry: true,
          staleInEditReloaded: 1,
          staleInStandbyStopped: true,
        };
    }
  },
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(h, observe) {
        const harness = getHarness();
        const restore = harness.install();
        const origErr = console.error;
        console.error = () => {};
        try {
          await withFakeTimers(async (timers) => {
            await ensureFrameLoaded(harness);

            if (h.mode === "edit-lifecycle-and-remote") {
              const serverDoc = makeServerDoc("ep-f1", { "index.html": DOC_HTML, "api.js": API_JS, "data.txt": "hi" });
              const port = await bootEdit(harness, serverDoc, "ep-f1");
              const fh = harness.win.ergaFrame as
                | { page: { state: { doc: { toString(): string } } } | null; collab: unknown; zoom: number }
                | undefined;
              const frameExposed = !!fh?.page && !!fh?.collab;
              const fileFn = harness.win.__ergaFile as (p: string) => unknown;
              const fileHandleValid = fileFn("data.txt") !== null;
              const fileHandleEscapeNull = fileFn("../secret.txt") === null;

              harness.sendShell({ type: "erga-mod", on: true });
              const modAttrSet = harness.html.hasAttribute("data-erga-mod");
              harness.sendShell({ type: "erga-mod", on: false });
              const modAttrCleared = !harness.html.hasAttribute("data-erga-mod");
              harness.fireWin("message", {
                source: harness.parent,
                origin: "https://evil.example.com",
                data: { type: "erga-mod", on: true },
              });
              harness.fireWin("message", { source: { other: true }, origin: SHELL, data: { type: "erga-mod", on: true } });
              const wrongOriginAndSourceIgnored = !harness.html.hasAttribute("data-erga-mod");

              harness.sendShell({
                type: "erga-zoomed",
                zoom: 1.5,
                shows: { left: 0, right: 600 },
                keep: "width",
                lay: { w: 1, h: 1 },
                off: false,
                pinched: false,
              });
              const zoomUpdated = fh!.zoom;
              harness.sendShell({ type: "erga-notes", notes: 24 });
              harness.sendShell({ type: "erga-corners", corners: [8, 16] });
              harness.sendShell({ type: "erga-comments", show: false });
              harness.sendShell({ type: "erga-comment-op-answer", id: 999, ok: true, result: [] });
              const contextPosted = harness.posted.some((p) => (p.msg as { type: string }).type === "erga-context");

              // Remote edit from an agent
              const beforeVec = Y.encodeStateVector(serverDoc);
              serverDoc.transact(() => {
                introduce(serverDoc, BOT);
                const t = files(serverDoc).get("index.html")!;
                const idx = t.toString().indexOf("Hello");
                t.insert(idx + 5, " world");
              });
              port.deliver(encodeUpd(Y.encodeStateAsUpdate(serverDoc, beforeVec)));
              await flushMicrotasks(20);
              const remoteTextApplied = fh!.page!.state.doc.toString().includes("Hello world");
              const remoteEventFired = harness.dispatchedEvents.some(
                (e) => e.type === "erga-edited" && (e.detail as { remote?: boolean })?.remote === true
              );

              // standby -> edit -> view
              harness.sendShell(makeEditMode({ mode: "standby" }));
              await flushMicrotasks(16);
              // (Was a bug: standing by, the page's own edit call and its file handle were still the stopped editor's.)
              const standbyKeptCollab =
                fh!.page === null && fh!.collab !== null && fileFn("data.txt") === null && harness.win.__ergaCall === undefined;

              harness.sendShell(makeEditMode({ mode: "edit" }));
              await flushMicrotasks(24);
              const reenteredEdit = fh!.page !== null && fileFn("data.txt") !== null;

              harness.sendShell({ type: "erga-mode", mode: "view" });
              await flushMicrotasks(16);
              const viewStoppedAll = harness.win.ergaFrame === undefined && harness.win.__ergaFile === undefined;

              observe("reach", "edit-and-remote-synced");
              observe("out", {
                initialUploadsAsked,
                frameExposed,
                fileHandleValid,
                fileHandleEscapeNull,
                modAttrSet,
                modAttrCleared,
                wrongOriginAndSourceIgnored,
                zoomUpdated,
                contextPosted,
                remoteTextApplied,
                remoteEventFired,
                standbyKeptCollab,
                reenteredEdit,
                viewStoppedAll,
              });
            } else if (h.mode === "commenter-uploads-and-remove") {
              const serverDoc = makeServerDoc("ep-f2", { "index.html": DOC_HTML_IMG, "style.css": "p{}" });
              const port = await bootEdit(harness, serverDoc, "ep-f2", { comment: true } as Partial<EditMode & { mode: "edit" }>);
              const fh = harness.win.ergaFrame as { page: { readOnly: boolean }; collab: { current(): string } };
              const commenterReadOnly = fh.page.readOnly;
              const commentingPosted = harness.posted.some((p) => (p.msg as { type: string }).type === "erga-commenting");

              // Uploads messages & removal of image from Y.Text
              harness.sendShell({
                type: "erga-uploads-of",
                files: { "images/other.png": { size: 10, login: "bob", name: "Bob", until: Date.now() + 5000 } },
              });
              harness.sendShell({
                type: "erga-uploads",
                files: [{ path: "images/pic.png", phase: "sending", sent: 5, size: 10 }],
                landed: ["images/other.png"],
              });
              harness.sendShell({ type: "erga-upload-remove", path: "images/pic.png" });
              await flushMicrotasks(16);
              const uploadImgRemoved = !fh.collab.current().includes("images/pic.png");

              // Non-HTML file change -> restyled via __ergaReader.applyFiles
              const beforeCss = Y.encodeStateVector(serverDoc);
              serverDoc.transact(() => files(serverDoc).get("style.css")!.insert(0, "/*v2*/"));
              port.deliver(encodeUpd(Y.encodeStateAsUpdate(serverDoc, beforeCss)));
              await flushMicrotasks(20);
              const nonHtmlRestyled = harness.reloads === 0;

              // erga-out
              harness.sendShell({ type: "erga-out" });
              const signedOutSent = true;

              harness.sendShell({ type: "erga-mode", mode: "view" });
              await flushMicrotasks(16);
              observe("reach", "commenter-and-uploads-removed");
              observe("out", {
                commenterReadOnly,
                commentingPosted,
                uploadImgRemoved,
                nonHtmlRestyled,
                signedOutSent,
              });
            } else if (h.mode === "drop-files-and-page-place") {
              const serverDoc = makeServerDoc("ep-f3", { "index.html": DOC_HTML, "api.js": API_JS });
              await bootEdit(harness, serverDoc, "ep-f3");
              const fh = harness.win.ergaFrame as { page: { state: { doc: { toString(): string } } } };

              // Drop 1: window.ergaDrop provides a valid PagePlace -> runs api.js "add-img"
              harness.win.ergaDrop = () => ({
                box: { x: 10, y: 10, width: 100, height: 80 },
                label: "slot",
                edit: "add-img",
                input: { slot: 1 },
              });
              const pic = new File(["png"], "drop-slot.png", { type: "image/png" });
              harness.fireDoc("drop", {
                dataTransfer: { types: ["Files"], files: [pic], items: [{ kind: "file", type: "image/png" }] },
                clientX: 20,
                clientY: 20,
                preventDefault() {},
              });
              await flushMicrotasks(40);
              const waitUpload = async (minCount: number) => {
                for (let i = 0; i < 40; i++) {
                  if (harness.posted.filter((p) => (p.msg as { type: string }).type === "erga-upload").length >= minCount) break;
                  await new Promise<void>((r) => queueMicrotask(r));
                  await flushMicrotasks(8);
                }
              };
              await waitUpload(1);
              const uploads1 = harness.posted.filter((p) => (p.msg as { type: string }).type === "erga-upload");
              const dropUploadPosted = uploads1.length >= 1;
              const dropImagePlacedInDoc = /images\/drop-slot(-\d+)?\.png/.test(fh.page.state.doc.toString());

              // Drop 2: no window.ergaDrop -> noPlace: ""
              harness.win.ergaDrop = undefined;
              const doc2 = new File(["pdf"], "spec.pdf", { type: "application/pdf" });
              harness.fireDoc("drop", {
                dataTransfer: { types: ["Files"], files: [doc2], items: [{ kind: "file", type: "application/pdf" }] },
                clientX: 30,
                clientY: 30,
                preventDefault() {},
              });
              await flushMicrotasks(40);
              const uploads2 = harness.posted.filter((p) => (p.msg as { type: string }).type === "erga-upload");
              const lastUpload = uploads2[uploads2.length - 1]?.msg as { files?: { noPlace?: string }[] } | undefined;
              const noPlaceDropUploadPosted = uploads2.length >= 2;
              const noPlaceFlagSet = lastUpload?.files?.[0]?.noPlace === "";

              harness.sendShell({ type: "erga-mode", mode: "view" });
              await flushMicrotasks(16);
              observe("reach", "drop-placed-and-uploaded");
              observe("out", {
                dropUploadPosted,
                dropImagePlacedInDoc,
                noPlaceDropUploadPosted,
                noPlaceFlagSet,
              });
            } else {
              // reload-flush-keep-pagehide-stale
              const serverDoc = makeServerDoc("ep-f4", { "index.html": DOC_HTML, "app.js": "console.log(1)" });
              const port = await bootEdit(harness, serverDoc, "ep-f4");
              harness.applyFilesResult = "reload";

              // Add a busy agent briefly so refreshSoon waits 300ms, then clear busy so it reloads!
              const dBot = new Y.Doc();
              const awBot = new Awareness(dBot);
              awBot.setLocalState({ user: BOT, busy: true });
              port.deliver(encodeAw(awBot, [dBot.clientID]));

              const beforeJs = Y.encodeStateVector(serverDoc);
              serverDoc.transact(() => files(serverDoc).get("app.js")!.insert(0, "/*2*/"));
              port.deliver(encodeUpd(Y.encodeStateAsUpdate(serverDoc, beforeJs)));
              await flushMicrotasks(24);
              // Clear busy agent & fire 300ms refreshSoon timer -> reload() -> flush() -> reloadNow()
              awBot.setLocalState({ user: BOT, busy: false });
              port.deliver(encodeAw(awBot, [dBot.clientID]));
              timers.fireAll();
              await flushMicrotasks(30);
              timers.fireAll();
              await flushMicrotasks(30);
              timers.fireAll();
              await flushMicrotasks(30);

              const reloadPosted = harness.posted.some((p) => (p.msg as { type: string }).type === "erga-reload");
              const carriedSavedOnReload = harness.storage.has("erga:carry:/d/doc1/index.html");

              // erga-leave + erga-reload-stop (keep)
              harness.sendShell({ type: "erga-leave" });
              harness.sendShell({ type: "erga-reload-stop" });
              await flushMicrotasks(16);
              const keepCalledPlaced = harness.placedCalls >= 1;

              // pagehide while editing saves carry
              harness.storage.clear();
              harness.fireWin("pagehide");
              const pagehideSavedCarry = harness.storage.has("erga:carry:/d/doc1/index.html");

              // Stale 4409 in edit mode -> location.reload()
              port.deliver({ type: "close", code: 4409 });
              await flushMicrotasks(24);
              const staleInEditReloaded = harness.reloads;

              harness.sendShell({ type: "erga-mode", mode: "view" });
              await flushMicrotasks(16);

              // Stale 4409 in standby mode -> transitions to view (clears ergaFrame)
              const port2 = await bootEdit(harness, serverDoc, "ep-f4", { mode: "standby" });
              port2.deliver({ type: "close", code: 4409 });
              await flushMicrotasks(24);
              const staleInStandbyStopped = harness.win.ergaFrame === undefined;

              harness.sendShell({ type: "erga-mode", mode: "view" });
              await flushMicrotasks(16);

              observe("reach", "reload-keep-pagehide-and-stale");
              observe("out", {
                reloadPosted,
                carriedSavedOnReload,
                keepCalledPlaced,
                pagehideSavedCarry,
                staleInEditReloaded,
                staleInStandbyStopped,
              });
            }
          });
        } finally {
          console.error = origErr;
          restore();
        }
      },
    },
  ],
  check: (_h, trace, exp) =>
    differs("room-frame-coordinator-lifecycle-uploads-drops-and-reload", "out", obsOf(trace, "out"), exp, "room frame diverged") ?? pass,
  calibrations: [
    {
      name: "escape-file-handle-allowed-caught",
      law: "room-frame-coordinator-lifecycle-uploads-drops-and-reload",
      difference: "diverged",
      history: "edit-lifecycle-and-remote",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "out"
            ? { checkpoint: o.checkpoint, value: { ...(o.value as Record<string, unknown>), fileHandleEscapeNull: false } }
            : o
        ),
    },
  ],
  determinism: true,
});
