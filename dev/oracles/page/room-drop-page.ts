// The fake page that the drop law (./room-drop.ts) plays on, the shape of its scenarios, and how a sign is read as a
// person sees it.

import { Schema } from "effect";
import { ICON } from "../../../page-runtime/room/drop.ts";

// A copy of drop.ts that only this file loads: nothing tells it the page's tone, and no history's signsDark is in it.
const DROP = "../../../page-runtime/room/drop.ts";
const untold = (await import(`${DROP}?untold`)) as typeof import("../../../page-runtime/room/drop.ts");

export function makeFile(name: string, type: string, rel?: string): File {
  const f = new File(["data"], name, { type });
  if (rel) Object.defineProperty(f, "rel", { value: rel, configurable: true });
  return f;
}

class FakeClassList {
  private s = new Set<string>();
  toggle(name: string, force?: boolean): boolean {
    const on = force === undefined ? !this.s.has(name) : force;
    if (on) this.s.add(name);
    else this.s.delete(name);
    return on;
  }
  contains(name: string): boolean {
    return this.s.has(name);
  }
}

export class FakeDropElement {
  nodeType = 1;
  tagName: string;
  parentElement: FakeDropElement | null = null;
  children: FakeDropElement[] = [];
  shadowRoot: FakeShadowRoot | null = null;
  dataset: Record<string, string> = {};
  classList = new FakeClassList();
  style: Record<string, string> = {};
  offsetWidth = 140;
  offsetHeight = 24;
  innerHTMLWrites = 0;
  private _html = "";
  private rect = { left: 100, top: 100, right: 300, bottom: 140, width: 200, height: 40 };
  previousElementSibling: FakeDropElement | null = null;
  nextElementSibling: FakeDropElement | null = null;

  constructor(tag: string, rect?: { left: number; top: number; right: number; bottom: number; width: number; height: number }) {
    this.tagName = tag.toUpperCase();
    if (rect) this.rect = rect;
  }
  get innerHTML() {
    return this._html;
  }
  set innerHTML(v: string) {
    this.innerHTMLWrites++;
    this._html = v;
  }
  appendChild(child: FakeDropElement) {
    child.parentElement = this;
    this.children.push(child);
    return child;
  }
  remove() {
    if (!this.parentElement) return;
    this.parentElement.children = this.parentElement.children.filter((c) => c !== this);
    this.parentElement = null;
  }
  // (As a browser: a mode that is neither "open" nor "closed" is a TypeError, and a closed root is not on its host.)
  attachShadow(init: { mode: string }) {
    if (init.mode !== "open" && init.mode !== "closed") throw new TypeError(`attachShadow: no mode ${JSON.stringify(init.mode)}`);
    const root = new FakeShadowRoot();
    if (init.mode === "open") this.shadowRoot = root;
    return root;
  }
  getBoundingClientRect() {
    return this.rect;
  }
  querySelector(sel: string): FakeDropElement | null {
    if (sel === ".chip" && this._html.includes('class="chip"')) {
      if (!this.children.find((c) => c.tagName === "CHIP")) {
        const chip = new FakeDropElement("chip");
        chip.offsetWidth = 140;
        chip.offsetHeight = 24;
        this.children.push(chip);
      }
      return this.children.find((c) => c.tagName === "CHIP") ?? null;
    }
    return this.children.find((c) => c.tagName === sel.toUpperCase()) ?? null;
  }
}

class FakeShadowRoot {
  firstChild: FakeDropElement | null = null;
  listeners: Map<string, ((e: { stopPropagation: () => void }) => void)[]> = new Map();
  private box: FakeDropElement | null = null;
  private _html = "";
  get innerHTML() {
    return this._html;
  }
  set innerHTML(v: string) {
    this._html = v;
    this.box = new FakeDropElement("div");
    this.firstChild = this.box;
  }
  addEventListener(type: string, fn: (e: { stopPropagation: () => void }) => void) {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  querySelector(sel: string) {
    return sel === ".c" ? this.box : null;
  }
}

export function makeFakeDropEnv(winOpts: { innerWidth: number; innerHeight: number; scrollX: number; scrollY: number }) {
  const docEl = new FakeDropElement("html");
  const docListeners = new Map<string, { fn: EventListener; capture: boolean }[]>();
  const consoleErrors: unknown[][] = [];
  const computedStyles = new WeakMap<object, { boxShadow: string; backgroundColor: string; borderRadius: string }>();

  const win = {
    Element: FakeDropElement,
    scrollX: winOpts.scrollX,
    scrollY: winOpts.scrollY,
    innerWidth: winOpts.innerWidth,
    innerHeight: winOpts.innerHeight,
    ergaDrop: undefined as unknown,
    console: {
      error(...args: unknown[]) {
        consoleErrors.push(args);
      },
    },
    getComputedStyle(el: object) {
      return computedStyles.get(el) ?? { boxShadow: "none", backgroundColor: "transparent", borderRadius: "0px" };
    },
  };

  const doc = {
    documentElement: docEl,
    defaultView: win,
    createElement(tag: string) {
      return new FakeDropElement(tag);
    },
    querySelector(sel: string) {
      return docEl.children.find((c) => c.tagName === sel.toUpperCase()) ?? null;
    },
    addEventListener(type: string, fn: EventListener, capture?: boolean) {
      const list = docListeners.get(type) ?? [];
      list.push({ fn, capture: !!capture });
      docListeners.set(type, list);
    },
    removeEventListener(type: string, fn: EventListener, capture?: boolean) {
      const list = docListeners.get(type) ?? [];
      docListeners.set(
        type,
        list.filter((l) => !(l.fn === fn && l.capture === !!capture))
      );
    },
    dispatch(type: string, event: Record<string, unknown>) {
      for (const l of [...(docListeners.get(type) ?? [])]) l.fn(event as unknown as Event);
    },
  };

  return { win, doc, docEl, docListeners, consoleErrors, computedStyles };
}

export const DropScenarioSchema = Schema.Struct({
  signMode: Schema.Literals([
    "place-below-own",
    "place-beside-clear",
    "place-above-files",
    "none",
    "spot-margin-before-sib",
    "spot-narrow-after-nosib",
    "spot-before-nosib",
    "spot-after-sib",
    "range-client-rect",
    "range-bounding-zero-h",
    "range-parent-fallback",
    "range-window-corner",
    "range-element-fallback",
    "range-null-clears",
  ]),
  dark: Schema.Boolean,
  count: Schema.Literals([1, 3]),
  images: Schema.Boolean,
  readOnly: Schema.Boolean,
  rendering: Schema.Boolean,
  dropTarget: Schema.Literals(["page", "text", "page-and-text", "none", "folder"]),
  dropEditMode: Schema.Literals(["no-fn", "error", "changed-in-flight", "ok-changes", "ok-empty", "ok-stale"]),
});

export type DropScenario = typeof DropScenarioSchema.Type;

/** The types of the files a scenario drags and drops: a folder is one entry with no type; else `count` files, images only or a PDF first. */
export const dragTypesOf = (h: DropScenario): string[] =>
  h.dropTarget === "folder" ? [""] : Array.from({ length: h.count }, (_, i) => (h.images || i > 0 ? "image/png" : "application/pdf"));
export const kindsOf = (types: readonly string[]) => types.map((type) => ({ kind: type.startsWith("image/") ? "image" : "file", type }));

/** A sign's label as a person reads it: which icon, the words, and the soft words after them. */
export function chipOf(html: string): { icon: string; text: string; sub: string } {
  const m = /<div class="chip"[^>]*>(<svg.*?<\/svg>)([^<]*)<span>([^<]*)<\/span><\/div>/.exec(html);
  return { icon: Object.entries(ICON).find(([, svg]) => svg === m?.[1])?.[0] ?? "", text: m?.[2] ?? "", sub: m?.[3] ?? "" };
}

/** The sign the page shows now: which kind and its label, or null (no sign). */
export function signShown(doc: { querySelector(sel: string): FakeDropElement | null }) {
  const html = doc.querySelector("erga-drop")?.shadowRoot?.querySelector(".c")?.innerHTML;
  if (html == null) return null;
  const kind = html.includes('class="ghost"')
    ? "place"
    : html.includes('class="line"')
      ? "spot"
      : html.includes('class="bar"')
        ? "range"
        : "none";
  return { kind, ...chipOf(html) };
}

/** Whether a sign is dark before anything says the page's tone (frame.ts says it, once it has read the page). */
export function darkBeforeTold(): boolean {
  const env = makeFakeDropEnv({ innerWidth: 800, innerHeight: 600, scrollX: 0, scrollY: 0 });
  untold.showDropSign(env.doc as unknown as Document, { none: { x: 10, y: 10 }, count: 1 });
  return env.doc.querySelector("erga-drop")!.shadowRoot!.querySelector(".c")!.classList.contains("dark");
}
