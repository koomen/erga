// Oracles for the 7 inline viewer boot scripts:
//   - client/inline/viewer-band-head.ts
//   - client/inline/viewer-band-wait.ts
//   - client/inline/viewer-frame-src.ts
//   - client/inline/viewer-style.ts
//   - client/inline/viewer-layout-early.ts
//   - client/inline/viewer-editing-head.ts
//   - client/inline/viewer-editing-body.ts
// Imported by dev/oracles/client/client-parent-fetch-offline.oracle.test.ts.

import { Arbitrary, Schema } from "effect";
import viewerBandHead from "../../../client/inline/viewer-band-head.ts";
import viewerBandWait from "../../../client/inline/viewer-band-wait.ts";
import viewerEditingBody from "../../../client/inline/viewer-editing-body.ts";
import viewerEditingHead from "../../../client/inline/viewer-editing-head.ts";
import viewerFrameSrc from "../../../client/inline/viewer-frame-src.ts";
import viewerLayoutEarly from "../../../client/inline/viewer-layout-early.ts";
import viewerStyle from "../../../client/inline/viewer-style.ts";
import { defineOracle, differs, pass } from "../index.ts";

declare global {
  interface Window {
    ergaSocket?: WebSocket & { early?: (string | ArrayBuffer)[] };
    ergaStart?: Promise<ArrayBuffer | null>;
    ergaAgent?: { show(open: boolean, opts?: { focus?: boolean; persist?: boolean }): void; open(): boolean };
  }
}

// ------------------------------------------------------------------ lightweight inline boot DOM harness

class BootClassList {
  private set = new Set<string>();
  add(...xs: string[]) {
    for (const x of xs) if (x) this.set.add(x);
  }
  remove(...xs: string[]) {
    for (const x of xs) this.set.delete(x);
  }
  contains(x: string) {
    return this.set.has(x);
  }
  toggle(x: string, force?: boolean) {
    const on = force !== undefined ? force : !this.set.has(x);
    if (on) this.set.add(x);
    else this.set.delete(x);
    return on;
  }
  list() {
    return [...this.set].sort();
  }
}

class BootStyle {
  props: Record<string, string> = {};
  cssText = "";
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

class BootEl {
  tagName: string;
  id = "";
  rel = "";
  href = "";
  name = "";
  contentProp = "";
  inert = false;
  clientWidth = 0;
  clientHeight = 0;
  classList = new BootClassList();
  style = new BootStyle();
  dataset: Record<string, string> = {};
  attrs: Record<string, string> = {};
  children: BootEl[] = [];
  parent: BootEl | null = null;
  textContent = "";
  tplContent?: BootEl;
  constructor(tag: string) {
    this.tagName = tag.toUpperCase();
    if (this.tagName == "TEMPLATE") this.tplContent = new BootEl("fragment");
  }
  get content(): unknown {
    return this.tagName == "TEMPLATE" ? this.tplContent! : this.contentProp;
  }
  set content(v: unknown) {
    if (this.tagName != "TEMPLATE") this.contentProp = String(v ?? "");
  }
  get firstElementChild(): BootEl | null {
    return this.children[0] ?? null;
  }
  set innerHTML(html: string) {
    const target = this.tagName == "TEMPLATE" ? this.tplContent! : this;
    target.children = [];
    const m = /<([a-zA-Z0-9-]+)(?:\s+id="([^"]*)")?[^>]*>([^<]*)<\/\1>/.exec(html.trim());
    if (m) {
      const child = new BootEl(m[1]!);
      if (m[2]) child.id = m[2];
      child.textContent = m[3] ?? "";
      target.append(child);
    }
  }
  setAttribute(k: string, v: string) {
    this.attrs[k] = v;
    if (k == "id") this.id = v;
    if (k == "rel") this.rel = v;
    if (k == "href") this.href = v;
    if (k == "name") this.name = v;
    if (k == "content" && this.tagName != "TEMPLATE") this.contentProp = v;
  }
  getAttribute(k: string) {
    if (k in this.attrs) return this.attrs[k]!;
    if (k == "id" && this.id) return this.id;
    if (k == "rel" && this.rel) return this.rel;
    if (k == "href" && this.href) return this.href;
    return null;
  }
  append(...nodes: BootEl[]) {
    for (const n of nodes) {
      if (n.parent) n.parent.children = n.parent.children.filter((c) => c != n);
      n.parent = this;
      this.children.push(n);
    }
  }
  after(node: BootEl) {
    if (!this.parent) return;
    const idx = this.parent.children.indexOf(this);
    node.parent = this.parent;
    this.parent.children.splice(idx + 1, 0, node);
  }
  replaceWith(node: BootEl) {
    if (!this.parent) return;
    const idx = this.parent.children.indexOf(this);
    if (idx < 0) return;
    node.parent = this.parent;
    this.parent.children.splice(idx, 1, node);
    this.parent = null;
  }
  remove() {
    if (!this.parent) return;
    this.parent.children = this.parent.children.filter((c) => c != this);
    this.parent = null;
  }
  cloneNode(deep = false): BootEl {
    const copy = new BootEl(this.tagName);
    copy.id = this.id;
    copy.rel = this.rel;
    copy.href = this.href;
    copy.name = this.name;
    copy.contentProp = this.contentProp;
    copy.textContent = this.textContent;
    copy.attrs = { ...this.attrs };
    copy.dataset = { ...this.dataset };
    if (deep) for (const c of this.children) copy.append(c.cloneNode(true));
    return copy;
  }
  querySelector(sel: string): BootEl | null {
    const walk = (root: BootEl): BootEl | null => {
      for (const c of root.children) {
        if (matches(c, sel)) return c;
        const found = walk(c);
        if (found) return found;
      }
      return null;
    };
    return walk(this);
  }
}

function matches(el: BootEl, sel: string): boolean {
  if (sel.startsWith("#")) return el.id == sel.slice(1);
  const metaMatch = /^meta\[name="([^"]+)"\]$/.exec(sel);
  if (metaMatch) return el.tagName == "META" && el.name == metaMatch[1];
  return el.tagName == sel.toUpperCase();
}

interface BootWs {
  url: string;
  readyState: number;
  binaryType: string;
  early?: (string | ArrayBuffer)[];
  onmessage: ((e: { data: string | ArrayBuffer }) => void) | null;
}

interface BootEnv {
  root: BootEl;
  head: BootEl;
  body: BootEl;
  currentScript: BootEl;
  storage: Map<string, string>;
  sessionStorage: Map<string, string>;
  timers: Array<{ fn: () => void; ms: number }>;
  booted: string[];
  sockets: BootWs[];
  fetches: string[];
  teardown(): void;
}

function createBootEnv(opts: {
  protocol?: string;
  host?: string;
  pathname?: string;
  search?: string;
  hash?: string;
  innerWidth?: number;
  innerHeight?: number;
  clientWidth?: number;
  navType?: string | null;
  timeOrigin?: number;
  docId?: string;
  base?: string;
  editing?: boolean;
  frameSrc?: string;
  storageThrows?: boolean;
  cssRejects?: Set<string>;
  noCssGlobal?: boolean;
  initialStorage?: Record<string, string>;
  initialSession?: Record<string, string>;
  agentOpen?: boolean | null;
  fetchResult?: "ok" | "fail" | "reject";
}): BootEnv {
  const g = globalThis as Record<string, unknown>;
  const keys = [
    "window",
    "document",
    "location",
    "localStorage",
    "sessionStorage",
    "innerWidth",
    "innerHeight",
    "performance",
    "CSS",
    "getComputedStyle",
    "setTimeout",
    "WebSocket",
    "fetch",
    "ergaBand",
    "ergaFrames",
    "ergaEditAddress",
    "ergaConnect",
    "ergaSocket",
    "ergaStart",
    "ergaShellStyle",
    "ergaRestored",
    "ergaControls",
    "ergaRestoreParts",
    "ergaAgent",
  ];
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const k of keys) saved.set(k, Object.getOwnPropertyDescriptor(g, k));

  const root = new BootEl("html");
  root.clientWidth = opts.clientWidth ?? opts.innerWidth ?? 1200;
  root.clientHeight = opts.innerHeight ?? 800;
  const head = new BootEl("head");
  const body = new BootEl("body");
  root.append(head, body);
  const currentScript = new BootEl("script");
  head.append(currentScript);

  const addMeta = (name: string, content: string) => {
    const m = new BootEl("meta");
    m.name = name;
    m.contentProp = content;
    head.append(m);
  };
  if (opts.docId !== undefined) addMeta("erga-doc", opts.docId);
  if (opts.base !== undefined) addMeta("erga-base", opts.base);

  const doc = {
    documentElement: root,
    head,
    body,
    currentScript,
    createElement: (tag: string) => new BootEl(tag),
    getElementById: (id: string) => root.querySelector(`#${id}`),
    querySelector: (sel: string) => root.querySelector(sel),
    importNode: (el: BootEl, deep: boolean) => el.cloneNode(deep),
  };

  const storage = new Map<string, string>(Object.entries(opts.initialStorage ?? {}));
  const sessionStorageMap = new Map<string, string>(Object.entries(opts.initialSession ?? {}));
  const makeStore = (m: Map<string, string>) => ({
    getItem(k: string) {
      if (opts.storageThrows) throw new Error("storage blocked");
      return m.has(k) ? m.get(k)! : null;
    },
    setItem(k: string, v: string) {
      if (opts.storageThrows) throw new Error("storage blocked");
      m.set(k, v);
    },
    removeItem(k: string) {
      if (opts.storageThrows) throw new Error("storage blocked");
      m.delete(k);
    },
  });

  const timers: Array<{ fn: () => void; ms: number }> = [];
  const booted: string[] = [];
  const sockets: BootWs[] = [];
  const fetches: string[] = [];

  class MockWs implements BootWs {
    url: string;
    readyState = 0;
    binaryType = "blob";
    early?: (string | ArrayBuffer)[];
    onmessage: ((e: { data: string | ArrayBuffer }) => void) | null = null;
    constructor(url: string) {
      this.url = url;
      sockets.push(this);
    }
  }

  const define = (k: string, v: unknown) => Object.defineProperty(g, k, { value: v, configurable: true, writable: true });
  const proto = opts.protocol ?? "https:";
  const host = opts.host ?? "erga.example.com";
  const pathname = opts.pathname ?? "/ada/doc";
  const search = opts.search ?? "";
  const hash = opts.hash ?? "";
  define("window", g);
  define("document", doc);
  define("location", {
    protocol: proto,
    host,
    origin: `${proto}//${host}`,
    pathname,
    search,
    hash,
    href: `${proto}//${host}${pathname}${search}${hash}`,
  });
  define("localStorage", makeStore(storage));
  define("sessionStorage", makeStore(sessionStorageMap));
  define("innerWidth", opts.innerWidth ?? 1200);
  define("innerHeight", opts.innerHeight ?? 800);
  define("performance", {
    timeOrigin: opts.timeOrigin ?? 1_700_000_000_000,
    getEntriesByType: (t: string) => (t == "navigation" && opts.navType != null ? [{ type: opts.navType }] : []),
  });
  if (opts.noCssGlobal) delete g.CSS;
  else
    define("CSS", {
      supports: (prop: string, val: string) => prop == "color" && !(opts.cssRejects?.has(val) ?? false),
    });
  define("getComputedStyle", () => ({ paddingLeft: "0px", paddingRight: "0px" }));
  define("setTimeout", (fn: () => void, ms = 0) => {
    timers.push({ fn, ms });
    return timers.length;
  });
  define("WebSocket", MockWs);
  define("fetch", async (url: string) => {
    fetches.push(String(url));
    if (opts.fetchResult == "reject") throw new Error("network down");
    if (opts.fetchResult == "fail") return { ok: false, status: 403, arrayBuffer: async () => new ArrayBuffer(0) };
    return { ok: true, status: 200, arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer };
  });
  define("ergaFrames", {
    src: () => opts.frameSrc ?? "https://pages.example.com/index.html",
    boot: (u: string) => booted.push(u),
  });
  define("ergaEditAddress", () => !!opts.editing);
  if (opts.agentOpen != null) define("ergaAgent", { open: () => opts.agentOpen });
  else delete g.ergaAgent;
  delete g.ergaSocket;
  delete g.ergaStart;
  delete g.ergaRestored;
  delete g.ergaRestoreParts;

  return {
    root,
    head,
    body,
    currentScript,
    storage,
    sessionStorage: sessionStorageMap,
    timers,
    booted,
    sockets,
    fetches,
    teardown() {
      for (const k of keys) {
        const d = saved.get(k);
        if (d) Object.defineProperty(g, k, d);
        else delete g[k];
      }
    },
  };
}

// ================================================================ 1. viewer-band-head, viewer-band-wait, viewer-frame-src, viewer-style

const HeadWaitSrcStyleSchema = Schema.Struct({
  colorMode: Schema.Literals(["dark-rgb", "light-rgb", "white-rgba", "named-non-rgb", "rejected-css", "clear"]),
  seat: Schema.Literals(["below", "whole", "under", "none"]),
  editing: Schema.Boolean,
  navType: Schema.Literals(["navigate", "reload", "back_forward", "missing"]),
  hash: Schema.Literals(["", "#slide-3"]),
  storageThrows: Schema.Boolean,
});
type HeadWaitSrcStyleHistory = typeof HeadWaitSrcStyleSchema.Type;

defineOracle({
  id: "client.inline.viewer-head-boot",
  owns: [
    "client/inline/viewer-band-head.ts",
    "client/inline/viewer-band-wait.ts",
    "client/inline/viewer-frame-src.ts",
    "client/inline/viewer-style.ts",
  ],
  law: {
    id: "viewer-inline-head-band-src-style",
    statement:
      "viewerBandHead restores/persists validated band colours and seat classes and classifies rgb luminance into page-dark/page-light/page-white; viewerBandWait hides paint for 500 ms only when --band is unset; viewerFrameSrc passes ?erga-edit and ?erga-keep=tab (on reload/back_forward) plus hash to ergaFrames.boot; viewerStyle inserts a render-blocking stylesheet immediately after currentScript.",
    authority:
      "client/inline/viewer-band-head.ts, client/inline/viewer-band-wait.ts, client/inline/viewer-frame-src.ts, client/inline/viewer-style.ts",
  },
  arbitrary: Arbitrary.schema(HeadWaitSrcStyleSchema),
  histories: {
    fixedSeeds: [3801, 3802],
    runs: 18,
    fixed: [
      {
        name: "head-dark-below-edit-reload",
        enters: ["band:dark", "wait:skipped", "src:edit-keep"],
        history: { colorMode: "dark-rgb", seat: "below", editing: true, navType: "reload", hash: "#slide-3", storageThrows: false },
      },
      {
        name: "head-white-whole-back-forward",
        enters: ["band:white", "wait:skipped", "src:keep-only"],
        history: { colorMode: "white-rgba", seat: "whole", editing: false, navType: "back_forward", hash: "", storageThrows: false },
      },
      {
        name: "head-light-under-edit-navigate",
        enters: ["band:light", "src:edit-only"],
        history: { colorMode: "light-rgb", seat: "under", editing: true, navType: "navigate", hash: "", storageThrows: false },
      },
      {
        name: "head-rejected-and-throws",
        enters: ["band:rejected", "wait:armed", "src:plain"],
        history: { colorMode: "rejected-css", seat: "none", editing: false, navType: "missing", hash: "#slide-3", storageThrows: true },
      },
      {
        name: "head-named-non-rgb-clear",
        enters: ["band:named"],
        history: { colorMode: "named-non-rgb", seat: "none", editing: false, navType: "navigate", hash: "", storageThrows: false },
      },
      {
        name: "head-clear-removes-band",
        enters: ["band:clear", "wait:armed"],
        history: { colorMode: "clear", seat: "below", editing: false, navType: "navigate", hash: "", storageThrows: false },
      },
    ],
  },
  states: [
    "band:dark",
    "band:light",
    "band:white",
    "band:named",
    "band:rejected",
    "band:clear",
    "wait:armed",
    "wait:skipped",
    "src:plain",
    "src:edit-only",
    "src:keep-only",
    "src:edit-keep",
  ],
  model: (h: HeadWaitSrcStyleHistory) => {
    const colorMap: Record<HeadWaitSrcStyleHistory["colorMode"], { bg: string; tone: string; white: boolean }> = {
      "dark-rgb": { bg: "rgb(10, 20, 30)", tone: "page-dark", white: false },
      "light-rgb": { bg: "rgb(120, 120, 120)", tone: "page-light", white: false },
      "white-rgba": { bg: "rgba(250, 250, 250, 1)", tone: "page-light", white: true },
      "named-non-rgb": { bg: "#334455", tone: "", white: false },
      "rejected-css": { bg: "", tone: "", white: false },
      clear: { bg: "", tone: "", white: false },
    };
    const c = colorMap[h.colorMode];
    const q: string[] = [];
    if (h.editing) q.push("erga-edit");
    if (h.navType == "reload" || h.navType == "back_forward") q.push("erga-keep=tab");
    const corruptBand = h.colorMode == "rejected-css";
    return {
      restoredSeatFills: !h.storageThrows && !corruptBand && h.seat == "below",
      restoredSeatWhole: !h.storageThrows && !corruptBand && h.seat == "whole",
      givenTone: c.tone,
      givenBg: c.bg,
      givenWhite: c.white,
      savedBg: h.storageThrows ? null : c.bg,
      savedTone: h.storageThrows ? null : c.tone,
      waitArmed: c.bg == "",
      waitTimerMs: c.bg == "" ? 500 : null,
      bootUrl: `https://pages.example.com/index.html${q.length ? `?${q.join("&")}` : ""}${h.hash}`,
      styleHref: "/_erga/viewer.css",
      styleBlocking: "render",
      styleRightAfterScript: true,
    };
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive: (h, observe) => {
        const initStore: Record<string, string> = {};
        if (h.seat != "none") initStore["erga:seat:v1:doc-1"] = h.seat;
        if (h.colorMode == "clear") initStore["erga:band:v1:doc-1"] = JSON.stringify({ bg: "rgb(20, 20, 20)", tone: "page-dark" });
        else if (h.colorMode == "rejected-css") initStore["erga:band:v1:doc-1"] = "{broken";
        const env = createBootEnv({
          navType: h.navType == "missing" ? null : h.navType,
          hash: h.hash,
          storageThrows: h.storageThrows,
          cssRejects: new Set(["url(https://evil.example/x.png)"]),
          initialStorage: initStore,
        });
        try {
          // 1. viewer-band-head.ts: restore call (no 2nd arg) must read seat & bg without writing storage
          viewerBandHead();
          const ergaBand = (globalThis as unknown as { ergaBand: (id: string, color?: string) => string }).ergaBand;
          const storeBeforeRestore = env.storage.get("erga:band:v1:doc-1");
          ergaBand("doc-1");
          const restoreDidNotWrite = env.storage.get("erga:band:v1:doc-1") === storeBeforeRestore;
          const restoredSeatFills = env.root.classList.contains("erga-fills");
          const restoredSeatWhole = env.root.classList.contains("erga-whole");

          // Given color call: validates via CSS.supports, classifies rgb/rgba luminance, writes storage
          const inputColor: Record<HeadWaitSrcStyleHistory["colorMode"], string> = {
            "dark-rgb": "rgb(10, 20, 30)",
            "light-rgb": "rgb(120, 120, 120)",
            "white-rgba": "rgba(250, 250, 250, 1)",
            "named-non-rgb": "#334455",
            "rejected-css": "url(https://evil.example/x.png)",
            clear: "",
          };
          const givenTone = ergaBand("doc-1", inputColor[h.colorMode]);
          const givenBg = env.root.style.getPropertyValue("--band");
          const givenWhite = env.root.classList.contains("page-white");
          const darkMatches = env.root.classList.contains("page-dark") == (givenTone == "page-dark");
          const lightMatches = env.root.classList.contains("page-light") == (givenTone == "page-light");
          const savedRaw = h.storageThrows ? null : (env.storage.get("erga:band:v1:doc-1") ?? null);
          const savedParsed = savedRaw ? (JSON.parse(savedRaw) as { bg: string; tone: string }) : null;

          observe(
            "reach",
            h.colorMode == "dark-rgb"
              ? "band:dark"
              : h.colorMode == "light-rgb"
                ? "band:light"
                : h.colorMode == "white-rgba"
                  ? "band:white"
                  : h.colorMode == "named-non-rgb"
                    ? "band:named"
                    : h.colorMode == "rejected-css"
                      ? "band:rejected"
                      : "band:clear"
          );

          // 2. viewer-band-wait.ts
          viewerBandWait();
          const waitArmed = env.root.classList.contains("erga-band-wait");
          const waitTimerMs = env.timers[0]?.ms ?? null;
          if (waitArmed) {
            observe("reach", "wait:armed");
            env.timers[0]?.fn();
          } else observe("reach", "wait:skipped");
          const waitClearedAfterTimer = !env.root.classList.contains("erga-band-wait");

          // 3. viewer-frame-src.ts
          viewerFrameSrc(h.editing);
          const bootUrl = env.booted[0] ?? "";
          const hasKeep = h.navType == "reload" || h.navType == "back_forward";
          observe("reach", h.editing && hasKeep ? "src:edit-keep" : h.editing ? "src:edit-only" : hasKeep ? "src:keep-only" : "src:plain");

          // 4. viewer-style.ts
          viewerStyle("/_erga/viewer.css");
          const idx = env.head.children.indexOf(env.currentScript);
          const linkEl = env.head.children[idx + 1];
          const styleRightAfterScript =
            restoreDidNotWrite &&
            darkMatches &&
            lightMatches &&
            waitClearedAfterTimer &&
            linkEl?.tagName == "LINK" &&
            linkEl.rel == "stylesheet";

          observe("res", {
            restoredSeatFills,
            restoredSeatWhole,
            givenTone,
            givenBg,
            givenWhite,
            savedBg: savedParsed?.bg ?? null,
            savedTone: savedParsed?.tone ?? null,
            waitArmed,
            waitTimerMs,
            bootUrl,
            styleHref: linkEl?.href ?? "",
            styleBlocking: linkEl?.getAttribute("blocking") ?? "",
            styleRightAfterScript,
          });
        } finally {
          env.teardown();
        }
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "res")?.value;
    return differs("viewer-inline-head-band-src-style", "res", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "invalid-css-band-bypass-caught",
      law: "viewer-inline-head-band-src-style",
      history: "head-rejected-and-throws",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint == "res"
            ? { ...o, value: { ...(o.value as Record<string, unknown>), givenBg: "url(https://evil.example/x.png)" } }
            : o
        ),
    },
  ],
});

// ================================================================ 2. viewer-layout-early.ts

const LayoutEarlySchema = Schema.Struct({
  width: Schema.Literals([1200, 600]),
  editing: Schema.Boolean,
  agentStored: Schema.Literals(["open", "closed"]),
  agentLive: Schema.Literals(["none", "open", "closed"]),
  storedZoom: Schema.Literals(["none", "1", "1.5", "99"]),
  agentSide: Schema.Literals(["left", "right"]),
  storageThrows: Schema.Boolean,
});
type LayoutEarlyHistory = typeof LayoutEarlySchema.Type;

defineOracle({
  id: "client.inline.viewer-layout-early",
  owns: ["client/inline/viewer-layout-early.ts"],
  law: {
    id: "viewer-layout-early-first-paint",
    statement:
      "viewerLayoutEarly applies rounded layout CSS vars, agent-open/agent-right/layout-narrow classes (closing stored agent on narrow viewports, deferring to window.ergaAgent.open() once loaded), and restores clamped per-document zoom on first paint only (keeping width with centered % --erga-x when editing on wide screens, reflowing when narrow or viewing, and never clobbering zoom once ergaAgent is loaded).",
    authority: "client/inline/viewer-layout-early.ts",
  },
  arbitrary: Arbitrary.schema(LayoutEarlySchema),
  histories: {
    fixedSeeds: [3803, 3804],
    runs: 18,
    fixed: [
      {
        name: "early-wide-editing-zoom-keep-width",
        enters: ["early:first-paint", "early:zoom-keep-width"],
        history: {
          width: 1200,
          editing: true,
          agentStored: "open",
          agentLive: "none",
          storedZoom: "1.5",
          agentSide: "right",
          storageThrows: false,
        },
      },
      {
        name: "early-narrow-editing-reflow-zoom",
        enters: ["early:narrow", "early:zoom-reflow"],
        history: {
          width: 600,
          editing: true,
          agentStored: "open",
          agentLive: "none",
          storedZoom: "99",
          agentSide: "left",
          storageThrows: false,
        },
      },
      {
        name: "early-live-agent-skips-zoom-clobber",
        enters: ["early:live-agent"],
        history: {
          width: 600,
          editing: false,
          agentStored: "closed",
          agentLive: "open",
          storedZoom: "1.5",
          agentSide: "left",
          storageThrows: false,
        },
      },
      {
        name: "early-storage-throws-safe",
        enters: ["early:throws"],
        history: {
          width: 1200,
          editing: false,
          agentStored: "open",
          agentLive: "none",
          storedZoom: "1",
          agentSide: "left",
          storageThrows: true,
        },
      },
    ],
  },
  states: ["early:first-paint", "early:narrow", "early:zoom-keep-width", "early:zoom-reflow", "early:live-agent", "early:throws"],
  model: (h: LayoutEarlyHistory) => {
    const narrow = h.width < 760;
    const hasAgent = h.agentLive != "none";
    const storedOpen = h.storageThrows ? true : h.agentStored == "open";
    const open = hasAgent ? h.agentLive == "open" : storedOpen && !narrow;
    const zRaw = h.storageThrows || hasAgent ? 1 : h.storedZoom == "1.5" ? 1.5 : h.storedZoom == "99" ? 2 : 1;
    const keepWidth = h.editing && !narrow;
    return {
      agentOpen: open,
      agentRight: !h.storageThrows && h.agentSide == "right",
      layoutNarrow: narrow,
      hasLayoutVars: true,
      zoomed: zRaw != 1,
      zoomVar: zRaw == 1 ? "" : String(zRaw),
      layW: zRaw == 1 ? "" : keepWidth ? "1" : String(zRaw),
      layH: zRaw == 1 ? "" : String(zRaw),
      xVar: zRaw != 1 && keepWidth ? `${((1 - zRaw) / 2) * 100}%` : "",
    };
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive: (h, observe) => {
        const init: Record<string, string> = {
          "erga:layout:v1": JSON.stringify({ order: h.agentSide == "right" ? ["doc", "agent"] : ["agent", "doc"] }),
        };
        init["erga:agent:v1:doc-e1"] = h.agentStored == "open" ? "open" : "closed";
        if (h.storedZoom != "none") init["erga:zoom:v1:doc-e1"] = h.storedZoom;
        const env = createBootEnv({
          docId: "doc-e1",
          innerWidth: h.width,
          clientWidth: h.width,
          storageThrows: h.storageThrows,
          initialStorage: init,
          agentOpen: h.agentLive == "none" ? null : h.agentLive == "open",
        });
        try {
          if (h.editing) env.body.classList.add("erga-editing");
          viewerLayoutEarly();

          if (h.storageThrows) observe("reach", "early:throws");
          else if (h.agentLive != "none") observe("reach", "early:live-agent");
          else {
            observe("reach", "early:first-paint");
            if (h.width < 760) observe("reach", "early:narrow");
            if (env.root.classList.contains("erga-zoomed")) {
              observe("reach", env.root.style.getPropertyValue("--erga-lay-w") == "1" ? "early:zoom-keep-width" : "early:zoom-reflow");
            }
          }

          const hasLayoutVars = Object.keys(env.root.style.props).some((k) => k.startsWith("--") && !k.startsWith("--erga-"));
          observe("early", {
            agentOpen: env.body.classList.contains("agent-open"),
            agentRight: env.body.classList.contains("agent-right"),
            layoutNarrow: env.body.classList.contains("layout-narrow"),
            hasLayoutVars,
            zoomed: env.root.classList.contains("erga-zoomed"),
            zoomVar: env.root.style.getPropertyValue("--erga-zoom"),
            layW: env.root.style.getPropertyValue("--erga-lay-w"),
            layH: env.root.style.getPropertyValue("--erga-lay-h"),
            xVar: env.root.style.getPropertyValue("--erga-x"),
          });
        } finally {
          env.teardown();
        }
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "early")?.value;
    return differs("viewer-layout-early-first-paint", "early", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "live-agent-zoom-clobber-caught",
      law: "viewer-layout-early-first-paint",
      history: "early-live-agent-skips-zoom-clobber",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint == "early" ? { ...o, value: { ...(o.value as Record<string, unknown>), zoomed: true } } : o)),
    },
  ],
});

// ================================================================ 3. viewer-editing-head.ts & viewer-editing-body.ts

const EditingBootSchema = Schema.Struct({
  editing: Schema.Boolean,
  protocol: Schema.Literals(["https:", "http:"]),
  fetchResult: Schema.Literals(["ok", "fail", "reject"]),
  restoreKind: Schema.Literals([
    "none",
    "valid-auto",
    "valid-hand-reload",
    "hand-on-navigate",
    "wrong-url",
    "wrong-size",
    "stale-old",
    "future-at",
    "used-other",
    "corrupt-json",
  ]),
});
type EditingBootHistory = typeof EditingBootSchema.Type;

defineOracle({
  id: "client.inline.viewer-editing-boot",
  owns: ["client/inline/viewer-editing-head.ts", "client/inline/viewer-editing-body.ts"],
  law: {
    id: "viewer-editing-head-and-body",
    statement:
      "viewerEditingHead installs idempotent ergaConnect (WS + early buffering + /api/start) and ergaShellStyle, and when editing opens the room socket, modulepreloads scripts, activates shell style, and restores sessionStorage shell state only when url/used/freshness/hand-reload/viewport all match; viewerEditingBody installs idempotent inert ergaControls cloning non-style template nodes, and when editing mounts controls/layout and applies restored body classes and id-checked ergaRestoreParts.",
    authority: "client/inline/viewer-editing-head.ts, client/inline/viewer-editing-body.ts",
  },
  arbitrary: Arbitrary.schema(EditingBootSchema),
  histories: {
    fixedSeeds: [3805, 3806],
    runs: 20,
    fixed: [
      {
        name: "edit-boot-valid-auto-restore-https",
        enters: ["eb:editing", "eb:restored", "eb:parts"],
        history: { editing: true, protocol: "https:", fetchResult: "ok", restoreKind: "valid-auto" },
      },
      {
        name: "edit-boot-valid-hand-reload-http",
        enters: ["eb:editing", "eb:restored"],
        history: { editing: true, protocol: "http:", fetchResult: "fail", restoreKind: "valid-hand-reload" },
      },
      {
        name: "edit-boot-not-editing-noop",
        enters: ["eb:viewing"],
        history: { editing: false, protocol: "https:", fetchResult: "reject", restoreKind: "valid-auto" },
      },
      {
        name: "edit-boot-hand-on-navigate-rejected",
        enters: ["eb:restore-rejected"],
        history: { editing: true, protocol: "https:", fetchResult: "ok", restoreKind: "hand-on-navigate" },
      },
      {
        name: "edit-boot-wrong-url-rejected",
        enters: ["eb:restore-rejected"],
        history: { editing: true, protocol: "https:", fetchResult: "ok", restoreKind: "wrong-url" },
      },
      {
        name: "edit-boot-wrong-size-rejected",
        enters: ["eb:restore-rejected"],
        history: { editing: true, protocol: "https:", fetchResult: "ok", restoreKind: "wrong-size" },
      },
      {
        name: "edit-boot-stale-rejected",
        enters: ["eb:restore-rejected"],
        history: { editing: true, protocol: "https:", fetchResult: "ok", restoreKind: "stale-old" },
      },
      {
        name: "edit-boot-future-rejected",
        enters: ["eb:restore-rejected"],
        history: { editing: true, protocol: "https:", fetchResult: "ok", restoreKind: "future-at" },
      },
      {
        name: "edit-boot-used-other-rejected",
        enters: ["eb:restore-rejected"],
        history: { editing: true, protocol: "https:", fetchResult: "ok", restoreKind: "used-other" },
      },
      {
        name: "edit-boot-corrupt-rejected",
        enters: ["eb:restore-rejected"],
        history: { editing: true, protocol: "https:", fetchResult: "ok", restoreKind: "corrupt-json" },
      },
    ],
  },
  states: ["eb:viewing", "eb:editing", "eb:restored", "eb:restore-rejected", "eb:parts"],
  model: (h: EditingBootHistory) => {
    const shouldRestore = h.editing && (h.restoreKind == "valid-auto" || h.restoreKind == "valid-hand-reload");
    return {
      wsScheme: h.protocol == "https:" ? "wss://" : "ws://",
      autoConnected: h.editing,
      preloadedCount: h.editing ? 2 : 0,
      styleActiveAuto: h.editing,
      startBytes: h.fetchResult == "ok" ? 3 : null,
      wsReuseOk: true,
      earlyBuffered: 2,
      controlsInert: true,
      controlsChildCount: 1,
      controlsIdempotent: true,
      bodyEditing: h.editing,
      restored: shouldRestore,
      restoredRootClass: shouldRestore,
      restoredBodyClasses: shouldRestore,
      partsReplacedValid: shouldRestore,
      partsKeptMismatch: true,
    };
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h, observe) => {
        const originMs = 1_700_000_000_000;
        const shellBase = {
          width: h.restoreKind == "wrong-size" ? 999 : 1200,
          height: 800,
          body: ["bars-pinned"],
          parts: {
            "part-ok": '<span id="part-ok">NEW</span>',
            "part-bad": '<span id="wrong-id">NOPE</span>',
          },
          style: "--restored-x:12px",
          html: ["html-kept"],
        };
        const initSession: Record<string, string> = {};
        if (h.restoreKind == "corrupt-json") initSession["erga:restore"] = "{nope";
        else if (h.restoreKind != "none") {
          const kept = {
            url: h.restoreKind == "wrong-url" ? "/other/doc?edit" : "/ada/doc?edit",
            at: h.restoreKind == "stale-old" ? originMs - 60_000 : h.restoreKind == "future-at" ? originMs + 1001 : originMs - 500,
            ...(h.restoreKind == "used-other" ? { used: originMs - 1 } : h.restoreKind == "valid-hand-reload" ? { used: originMs } : {}),
            ...(h.restoreKind == "valid-hand-reload" || h.restoreKind == "hand-on-navigate" ? { hand: true } : {}),
            keep: { shell: shellBase, editor: { caret: 4 } },
          };
          initSession["erga:restore"] = JSON.stringify(kept);
        }

        const env = createBootEnv({
          protocol: h.protocol,
          pathname: "/ada/doc",
          search: "?edit",
          base: "/d/doc-9",
          docId: "doc-9",
          editing: h.editing,
          innerWidth: 1200,
          innerHeight: 800,
          timeOrigin: originMs,
          navType: h.restoreKind == "valid-hand-reload" ? "reload" : "navigate",
          fetchResult: h.fetchResult,
          initialSession: initSession,
        });
        try {
          // Shell template with 1 <style> and 1 <div> child
          const tpl = new BootEl("template");
          tpl.id = "erga-shell";
          const st = new BootEl("style");
          st.textContent = ".shell{}";
          const uiDiv = new BootEl("div");
          uiDiv.id = "shell-inner";
          tpl.tplContent!.append(st, uiDiv);
          env.body.append(tpl);

          // Parts placeholders on the page for ergaRestoreParts
          const partOk = new BootEl("span");
          partOk.id = "part-ok";
          partOk.textContent = "OLD";
          const partBad = new BootEl("span");
          partBad.id = "part-bad";
          partBad.textContent = "KEEP";
          env.body.append(partOk, partBad);

          viewerEditingHead(["/_erga/a.js", "/_erga/b.js"], "erga:restore");

          const autoConnected = env.sockets.length == 1;
          const preloadedCount = env.head.children.filter((c) => c.tagName == "LINK" && c.rel == "modulepreload").length;
          const styleActiveAuto = !!env.head.querySelector("#erga-shell-style") && env.root.dataset.theme == "light";

          const g = globalThis as unknown as {
            ergaConnect: () => BootWs;
            ergaShellStyle: () => void;
            ergaStart?: Promise<ArrayBuffer | null>;
            ergaRestored?: unknown;
            ergaControls: () => BootEl;
            ergaRestoreParts?: () => void;
          };

          // Verify ergaConnect idempotence while readyState < 2, new socket when readyState == 2, early message buffering, and /api/start
          const ws1 = g.ergaConnect();
          ws1.readyState = 1;
          const ws1Again = g.ergaConnect();
          ws1.onmessage?.({ data: "hello-1" });
          ws1.onmessage?.({ data: new ArrayBuffer(2) });
          const earlyBuffered = ws1.early?.length ?? 0;
          const startBuf = await g.ergaStart;
          const startBytes = startBuf ? startBuf.byteLength : null;
          ws1.readyState = 2;
          const ws2 = g.ergaConnect();
          const wsReuseOk =
            ws1 === ws1Again &&
            ws2 !== ws1 &&
            ws1.binaryType == "arraybuffer" &&
            ws1.url.includes("/d/doc-9/api/room?events=1&shell=1&relay=1&comments=1");

          // Verify ergaShellStyle idempotence
          g.ergaShellStyle();
          g.ergaShellStyle();
          const styleCount = env.head.children.filter((c) => c.id == "erga-shell-style").length;

          // Run viewerEditingBody
          viewerEditingBody();
          const wrap1 = g.ergaControls();
          const wrap2 = g.ergaControls();
          const controlsIdempotent = wrap1 === wrap2 && styleCount == 1;
          const controlsInert = wrap1.inert === true;
          const controlsChildCount = wrap1.children.length;

          const restored = !!g.ergaRestored;
          if (!h.editing) observe("reach", "eb:viewing");
          else {
            observe("reach", "eb:editing");
            if (restored) observe("reach", "eb:restored");
            else if (h.restoreKind != "none") observe("reach", "eb:restore-rejected");
          }

          if (g.ergaRestoreParts) {
            g.ergaRestoreParts();
            observe("reach", "eb:parts");
          }
          const partsReplacedValid = env.body.querySelector("#part-ok")?.textContent == "NEW";
          const partsKeptMismatch = env.body.querySelector("#part-bad")?.textContent == "KEEP";

          observe("eb", {
            wsScheme: ws1.url.startsWith("wss://") ? "wss://" : "ws://",
            autoConnected,
            preloadedCount,
            styleActiveAuto,
            startBytes,
            wsReuseOk,
            earlyBuffered,
            controlsInert,
            controlsChildCount,
            controlsIdempotent,
            bodyEditing: env.body.classList.contains("erga-editing"),
            restored,
            restoredRootClass: env.root.classList.contains("html-kept") && env.root.style.cssText.includes("--restored-x:12px"),
            restoredBodyClasses:
              env.body.classList.contains("bars-pinned") &&
              env.body.classList.contains("erga-restored") &&
              env.body.classList.contains("erga-editor-ready") &&
              env.body.classList.contains("no-motion"),
            partsReplacedValid,
            partsKeptMismatch,
          });
        } finally {
          env.teardown();
        }
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "eb")?.value;
    return differs("viewer-editing-head-and-body", "eb", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "stale-restore-leak-caught",
      law: "viewer-editing-head-and-body",
      history: "edit-boot-stale-rejected",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint == "eb" ? { ...o, value: { ...(o.value as Record<string, unknown>), restored: true } } : o)),
    },
  ],
});
