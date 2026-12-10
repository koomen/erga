// Erga Oracle for Page Runtime room drag/drop signs (`page-runtime/room/drop.ts`).

import { EditorState } from "@codemirror/state";
import { Arbitrary, Schema } from "effect";
import { createCore, type EditorCore } from "../../../page-runtime/room/core.ts";
import {
  askPage,
  bindDrops,
  draggedFiles,
  draggedImages,
  dropEdit,
  hasFiles,
  ICON,
  LOADING_AGAIN,
  PARTS,
  partsLayer,
  placeAt,
  showDropSign,
  signsDark,
  type DropFile,
  type DropSign,
} from "../../../page-runtime/room/drop.ts";
import { KEPT, LOOK } from "../../../shared/browser/look.ts";
import { defineOracle, differs, type Observation, pass } from "../index.ts";
import { flushMicrotasks } from "./room-helpers.ts";

const obsOf = (trace: readonly Observation[], checkpoint: string) => trace.find((o) => o.checkpoint === checkpoint)?.value;

function makeFile(name: string, type: string, rel?: string): File {
  const f = new File(["data"], name, { type });
  if (rel) Object.defineProperty(f, "rel", { value: rel, configurable: true });
  return f;
}

// ===========================================================================
// ORACLE 2: `drop.ts` (drag inspection, askPage, drop signs, bindDrops, dropEdit)
// ===========================================================================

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

class FakeDropElement {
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
  attachShadow(_init: { mode: string }) {
    this.shadowRoot = new FakeShadowRoot();
    return this.shadowRoot;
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

function makeFakeDropEnv(winOpts: { innerWidth: number; innerHeight: number; scrollX: number; scrollY: number }) {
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

const DropScenarioSchema = Schema.Struct({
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
    "range-null-clears",
  ]),
  dark: Schema.Boolean,
  count: Schema.Literals([1, 3]),
  images: Schema.Boolean,
  readOnly: Schema.Boolean,
  rendering: Schema.Boolean,
  dropTarget: Schema.Literals(["page", "text", "none", "folder"]),
  dropEditMode: Schema.Literals(["no-fn", "error", "changed-in-flight", "ok-changes", "ok-empty", "ok-stale"]),
});

type DropScenario = typeof DropScenarioSchema.Type;

defineOracle<DropScenario>({
  id: "page.room-drop",
  owns: ["page-runtime/room/drop.ts"],
  law: {
    id: "room-drop-ask-signs-bind-and-edit",
    statement:
      "hasFiles/draggedImages/draggedFiles classify drags; askPage validates and clamps window.ergaDrop answers; partsLayer attaches shadow host with KEPT stopPropagation; showDropSign renders and positions place/none/spot/range signs and dark mode; bindDrops wires dragover/dragleave/drop honoring readOnly, rendering, placeAt, text.dropAt, and folder async drops; dropEdit applies atomic input.drop edits and triggers reload when stale/unshown.",
    authority: "page-runtime/room/drop.ts",
  },
  arbitrary: Arbitrary.schema(DropScenarioSchema),
  states: [
    "ask-valid-and-invalid",
    "sign-place",
    "sign-none",
    "sign-spot",
    "sign-range",
    "sign-cleared",
    "bind-drag-and-drop",
    "drop-edit-applied",
    "drop-edit-rejected",
    "drop-edit-reloaded",
  ],
  histories: {
    fixedSeeds: [0, 1],
    runs: 30,
    fixed: [
      {
        name: "place-below-own-page-drop-ok-changes",
        enters: ["ask-valid-and-invalid", "sign-place", "sign-cleared", "bind-drag-and-drop", "drop-edit-applied"],
        history: {
          signMode: "place-below-own",
          dark: true,
          count: 1,
          images: true,
          readOnly: false,
          rendering: false,
          dropTarget: "page",
          dropEditMode: "ok-changes",
        },
      },
      {
        name: "place-beside-clear-text-drop-stale",
        enters: ["ask-valid-and-invalid", "sign-place", "sign-cleared", "bind-drag-and-drop", "drop-edit-applied", "drop-edit-reloaded"],
        history: {
          signMode: "place-beside-clear",
          dark: false,
          count: 3,
          images: false,
          readOnly: false,
          rendering: false,
          dropTarget: "text",
          dropEditMode: "ok-stale",
        },
      },
      {
        name: "place-above-files-readonly-no-fn",
        enters: ["ask-valid-and-invalid", "sign-place", "sign-cleared", "bind-drag-and-drop", "drop-edit-rejected"],
        history: {
          signMode: "place-above-files",
          dark: true,
          count: 3,
          images: false,
          readOnly: true,
          rendering: false,
          dropTarget: "none",
          dropEditMode: "no-fn",
        },
      },
      {
        name: "none-rendering-refused-error",
        enters: ["ask-valid-and-invalid", "sign-none", "sign-cleared", "bind-drag-and-drop", "drop-edit-rejected"],
        history: {
          signMode: "none",
          dark: false,
          count: 1,
          images: true,
          readOnly: false,
          rendering: true,
          dropTarget: "none",
          dropEditMode: "error",
        },
      },
      {
        name: "spot-margin-before-sib-folder-changed",
        enters: ["ask-valid-and-invalid", "sign-spot", "sign-cleared", "bind-drag-and-drop", "drop-edit-rejected"],
        history: {
          signMode: "spot-margin-before-sib",
          dark: false,
          count: 3,
          images: true,
          readOnly: false,
          rendering: false,
          dropTarget: "folder",
          dropEditMode: "changed-in-flight",
        },
      },
      {
        name: "spot-narrow-after-nosib-ok-empty",
        enters: ["ask-valid-and-invalid", "sign-spot", "sign-cleared", "bind-drag-and-drop", "drop-edit-applied"],
        history: {
          signMode: "spot-narrow-after-nosib",
          dark: true,
          count: 1,
          images: true,
          readOnly: false,
          rendering: false,
          dropTarget: "text",
          dropEditMode: "ok-empty",
        },
      },
      {
        name: "spot-before-nosib-case",
        enters: ["ask-valid-and-invalid", "sign-spot", "sign-cleared", "bind-drag-and-drop", "drop-edit-applied"],
        history: {
          signMode: "spot-before-nosib",
          dark: false,
          count: 1,
          images: true,
          readOnly: false,
          rendering: false,
          dropTarget: "none",
          dropEditMode: "ok-changes",
        },
      },
      {
        name: "spot-after-sib-case",
        enters: ["ask-valid-and-invalid", "sign-spot", "sign-cleared", "bind-drag-and-drop", "drop-edit-applied"],
        history: {
          signMode: "spot-after-sib",
          dark: false,
          count: 3,
          images: true,
          readOnly: false,
          rendering: false,
          dropTarget: "none",
          dropEditMode: "ok-changes",
        },
      },
      {
        name: "range-client-rect-case",
        enters: ["ask-valid-and-invalid", "sign-range", "sign-cleared", "bind-drag-and-drop", "drop-edit-applied"],
        history: {
          signMode: "range-client-rect",
          dark: false,
          count: 1,
          images: false,
          readOnly: false,
          rendering: false,
          dropTarget: "text",
          dropEditMode: "ok-changes",
        },
      },
      {
        name: "range-bounding-zero-h-case",
        enters: ["ask-valid-and-invalid", "sign-range", "sign-cleared", "bind-drag-and-drop", "drop-edit-applied"],
        history: {
          signMode: "range-bounding-zero-h",
          dark: false,
          count: 3,
          images: false,
          readOnly: false,
          rendering: false,
          dropTarget: "text",
          dropEditMode: "ok-changes",
        },
      },
      {
        name: "range-parent-fallback-case",
        enters: ["ask-valid-and-invalid", "sign-range", "sign-cleared", "bind-drag-and-drop", "drop-edit-applied"],
        history: {
          signMode: "range-parent-fallback",
          dark: false,
          count: 1,
          images: false,
          readOnly: false,
          rendering: false,
          dropTarget: "text",
          dropEditMode: "ok-changes",
        },
      },
      {
        name: "range-null-clears-case",
        enters: ["ask-valid-and-invalid", "sign-range", "sign-cleared", "bind-drag-and-drop", "drop-edit-applied"],
        history: {
          signMode: "range-null-clears",
          dark: false,
          count: 1,
          images: false,
          readOnly: false,
          rendering: false,
          dropTarget: "text",
          dropEditMode: "ok-changes",
        },
      },
    ],
  },
  model: (h) => {
    const px = (n: number) => `${Math.round(n * 100) / 100}px`;
    const scrollX = 10,
      scrollY = 20;

    let expectedSign: Record<string, unknown>;
    if (h.signMode === "place-below-own") {
      // box: x=100, y=100, width=200, height=100 -> below: x=100+100-70=130, y=210
      expectedSign = {
        removed: false,
        dark: h.dark,
        hasInto: true,
        hasBorderRadius: true,
        hasGhost: true,
        chipText: h.images ? (h.count > 1 ? `${h.count} images` : "Image") : h.count > 1 ? `${h.count} files` : "File",
        escapedLabel: "A &#60;b&#62; &#38; &#34;c&#34;",
        chipLeft: px(130 + scrollX),
        chipTop: px(210 + scrollY),
        dedupedSecondWrite: true,
      };
    } else if (h.signMode === "place-beside-clear") {
      // box: x=100, y=420, width=200, height=100 -> y+h+10+24 = 554 > 510; beside: 100+200+12+140=452 <= 788 -> x=312, y=458
      expectedSign = {
        removed: false,
        dark: h.dark,
        hasInto: true,
        hasBorderRadius: false,
        hasGhost: true,
        chipText: h.images ? (h.count > 1 ? `${h.count} images` : "Image") : h.count > 1 ? `${h.count} files` : "File",
        escapedLabel: "plain",
        chipLeft: px(312 + scrollX),
        chipTop: px(458 + scrollY),
        dedupedSecondWrite: true,
      };
    } else if (h.signMode === "place-above-files") {
      // box: x=500, y=450, width=200, height=100 -> below>510, beside: 500+200+12+140=852 > 788 -> above: x=530, y=416
      expectedSign = {
        removed: false,
        dark: h.dark,
        hasInto: false,
        hasBorderRadius: false,
        hasGhost: true,
        chipText: h.images ? (h.count > 1 ? `${h.count} images` : "Image") : h.count > 1 ? `${h.count} files` : "File",
        escapedLabel: "top",
        chipLeft: px(530 + scrollX),
        chipTop: px(416 + scrollY),
        dedupedSecondWrite: true,
      };
    } else if (h.signMode === "none") {
      // none: x=750, y=590 -> clamped x = min(816, 648) = 648, y = min(602, 564) = 564
      expectedSign = {
        removed: false,
        dark: h.dark,
        hasInto: true,
        hasFolderIcon: true,
        hasNoPlaceText: true,
        chipLeft: px(648 + scrollX),
        chipTop: px(564 + scrollY),
        dedupedSecondWrite: true,
      };
    } else if (h.signMode === "spot-margin-before-sib") {
      // el: left=200, top=100, bottom=140, width=300; prev: bottom=80, height=20 -> y=(80+100)/2 = 90; inMargin: 200>=186 -> chip at (22, 78)
      expectedSign = {
        removed: false,
        dark: h.dark,
        lineTop: px(90 - 1 + scrollY),
        chipLeft: px(200 - 178 + scrollX),
        chipTop: px(90 - 12 + scrollY),
        chipText: h.count > 1 ? `${h.count} images` : "Image",
        dedupedSecondWrite: true,
      };
    } else if (h.signMode === "spot-narrow-after-nosib") {
      // el: left=40, top=100, bottom=140, width=300; no next -> y=146; !inMargin -> chip at (52, 155)
      expectedSign = {
        removed: false,
        dark: h.dark,
        lineTop: px(146 - 1 + scrollY),
        chipLeft: px(40 + 12 + scrollX),
        chipTop: px(146 + 9 + scrollY),
        chipText: h.count > 1 ? `${h.count} images` : "Image",
        dedupedSecondWrite: true,
      };
    } else if (h.signMode === "spot-before-nosib") {
      // el: left=200, top=100 -> y=94
      expectedSign = {
        removed: false,
        dark: h.dark,
        lineTop: px(94 - 1 + scrollY),
        chipLeft: px(200 - 178 + scrollX),
        chipTop: px(94 - 12 + scrollY),
        chipText: h.count > 1 ? `${h.count} images` : "Image",
        dedupedSecondWrite: true,
      };
    } else if (h.signMode === "spot-after-sib") {
      // el: left=40, top=100, bottom=140; next: top=160, height=20 -> y=150
      expectedSign = {
        removed: false,
        dark: h.dark,
        lineTop: px(150 - 1 + scrollY),
        chipLeft: px(40 + 12 + scrollX),
        chipTop: px(150 + 9 + scrollY),
        chipText: h.count > 1 ? `${h.count} images` : "Image",
        dedupedSecondWrite: true,
      };
    } else if (h.signMode === "range-client-rect") {
      // rect: left=50, top=80, height=20 -> bar left=49+10, top=80+20, height=20; chip x=min(116, 580)=116, top=108+20
      expectedSign = {
        removed: false,
        dark: h.dark,
        barHeight: "height:20px",
        chipText: h.count > 1 ? `Links to ${h.count} files` : "Link to the file",
        dedupedSecondWrite: true,
      };
    } else if (h.signMode === "range-bounding-zero-h") {
      // bounding rect: left=50, top=80, height=0 -> fallback height=16
      expectedSign = {
        removed: false,
        dark: h.dark,
        barHeight: "height:16px",
        chipText: h.count > 1 ? `Links to ${h.count} files` : "Link to the file",
        dedupedSecondWrite: true,
      };
    } else if (h.signMode === "range-parent-fallback") {
      // text node parentElement rect: left=10, top=20, height=40 -> min(40, 24) = 24
      expectedSign = {
        removed: false,
        dark: h.dark,
        barHeight: "height:24px",
        chipText: h.count > 1 ? `Links to ${h.count} files` : "Link to the file",
        dedupedSecondWrite: true,
      };
    } else {
      // range-null-clears
      expectedSign = { removed: true };
    }

    const expectedDropResult = h.readOnly
      ? { refused: null, filesCount: 0, toKind: "none" }
      : h.rendering
        ? { refused: LOADING_AGAIN, filesCount: 0, toKind: "none" }
        : h.dropTarget === "page"
          ? { refused: null, filesCount: 1, toKind: "point" }
          : h.dropTarget === "text"
            ? { refused: null, filesCount: 1, toKind: "at" }
            : h.dropTarget === "folder"
              ? { refused: null, filesCount: 2, toKind: "point" }
              : { refused: null, filesCount: 1, toKind: "point" };

    const expectedEdit =
      h.dropEditMode === "no-fn"
        ? { err: "this editor can't make the page's own edits", doc: "<p>hello</p>", reloaded: null }
        : h.dropEditMode === "error"
          ? { err: "bad edit", doc: "<p>hello</p>", reloaded: null }
          : h.dropEditMode === "changed-in-flight"
            ? { err: "the page changed while its edit was made", doc: "<p>drifted</p>", reloaded: null }
            : h.dropEditMode === "ok-empty"
              ? { err: null, doc: "<p>hello</p>", reloaded: null }
              : h.dropEditMode === "ok-stale"
                ? { err: null, doc: "<p>updated</p>", reloaded: "drop" }
                : { err: null, doc: "<p>updated</p>", reloaded: null };

    return {
      constantsOk: PARTS.includes(LOOK) && ICON.image.includes("<svg") && ICON.link.includes("<svg") && ICON.folder.includes("<svg"),
      dragChecks: {
        hasFilesYes: true,
        hasFilesNo: false,
        hasFilesNull: false,
        imgsOnly: 2,
        imgsMixed: 0,
        imgsEmpty: 0,
        filesCount: 2,
        filesFallback: 1,
      },
      askChecks: {
        noHook: null,
        nullAnswer: null,
        badBoxErrCount: 4,
        throwErrCount: 1,
        validEditLen: 80,
        validLabelLen: 80,
        validHasInto: true,
        validInput: { k: 1 },
        invalidIntoOmitted: true,
        nonObjInputDefault: {},
        nonStrLabelDefault: "",
      },
      partsLayerKeptStopped: KEPT.length,
      partsLayerReused: true,
      sign: expectedSign,
      clearedHost: true,
      bindChecks: {
        nonFileIgnored: true,
        dragoverEffect: h.readOnly ? "none" : "copy",
        dragoverSignShown: !h.readOnly,
        dragleaveWithRelatedKept: !h.readOnly,
        dragleaveNullCleared: true,
        dropResult: expectedDropResult,
        cleanedUp: 0,
      },
      dropEdit: expectedEdit,
    };
  },
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(h, observe) {
        const constantsOk =
          PARTS.includes(LOOK) && ICON.image.includes("<svg") && ICON.link.includes("<svg") && ICON.folder.includes("<svg");

        // 1. hasFiles / draggedImages / draggedFiles
        const mkEv = (types: string[], items: { kind: string; type: string }[]) =>
          ({ dataTransfer: { types, items } }) as unknown as DragEvent;
        const dragChecks = {
          hasFilesYes: hasFiles(mkEv(["Files"], [])),
          hasFilesNo: hasFiles(mkEv(["text/plain"], [])),
          hasFilesNull: hasFiles({} as DragEvent),
          imgsOnly: draggedImages(
            mkEv(
              ["Files"],
              [
                { kind: "file", type: "image/png" },
                { kind: "file", type: "image/jpeg" },
              ]
            )
          ),
          imgsMixed: draggedImages(
            mkEv(
              ["Files"],
              [
                { kind: "file", type: "image/png" },
                { kind: "file", type: "application/pdf" },
              ]
            )
          ),
          imgsEmpty: draggedImages(mkEv(["Files"], [])),
          filesCount: draggedFiles(
            mkEv(
              ["Files"],
              [
                { kind: "file", type: "image/png" },
                { kind: "string", type: "text/plain" },
                { kind: "file", type: "text/plain" },
              ]
            )
          ),
          filesFallback: draggedFiles(mkEv(["Files"], [{ kind: "string", type: "text/plain" }])),
        };

        // 2. askPage
        const env = makeFakeDropEnv({ innerWidth: 800, innerHeight: 600, scrollX: 10, scrollY: 20 });
        const askArg = { x: 10, y: 20, files: [{ kind: "image", type: "image/png" }] as DropFile[], final: false };
        const noHook = askPage(env.win as unknown as Window, askArg);
        env.win.ergaDrop = () => null;
        const nullAnswer = askPage(env.win as unknown as Window, askArg);
        env.consoleErrors.length = 0;
        const badAnswers: unknown[] = [
          { box: { x: 0, y: 0, width: 0, height: 10 }, edit: "e" },
          { box: { x: Number.NaN, y: 0, width: 10, height: 10 }, edit: "e" },
          { box: { x: 0, y: 0, width: 10, height: 10 }, edit: "" },
          { edit: "e" },
        ];
        for (const bad of badAnswers) {
          env.win.ergaDrop = () => bad;
          if (askPage(env.win as unknown as Window, askArg) !== null) throw new Error("expected null for bad answer");
        }
        const badBoxErrCount = env.consoleErrors.length;
        env.consoleErrors.length = 0;
        env.win.ergaDrop = () => {
          throw new Error("boom");
        };
        if (askPage(env.win as unknown as Window, askArg) !== null) throw new Error("expected null on throw");
        const throwErrCount = env.consoleErrors.length;

        const intoEl = new FakeDropElement("div");
        env.win.ergaDrop = () => ({
          box: { x: 1, y: 2, width: 30, height: 40 },
          into: intoEl,
          label: "L".repeat(120),
          edit: "E".repeat(120),
          input: { k: 1 },
        });
        const valid1 = askPage(env.win as unknown as Window, askArg)!;
        env.win.ergaDrop = () => ({
          box: { x: 1, y: 2, width: 30, height: 40 },
          into: { notAnElement: true },
          label: 123,
          edit: "put",
          input: "not-obj",
        });
        const valid2 = askPage(env.win as unknown as Window, askArg)!;
        observe("reach", "ask-valid-and-invalid");

        // 3. partsLayer
        const layer1 = partsLayer(env.doc as unknown as Document, "erga-test-parts", ".x{}");
        const layer2 = partsLayer(env.doc as unknown as Document, "erga-test-parts", ".x{}");
        const shadow = env.doc.querySelector("erga-test-parts")!.shadowRoot!;
        let stopped = 0;
        for (const t of KEPT) {
          for (const fn of shadow.listeners.get(t) ?? []) {
            fn({
              stopPropagation() {
                stopped++;
              },
            });
          }
        }
        env.doc.querySelector("erga-test-parts")!.remove();

        // 4. signsDark + showDropSign
        signsDark(h.dark);
        let signInput: DropSign;
        if (h.signMode === "place-below-own") {
          const into = new FakeDropElement("div", { left: 50, top: 60, right: 350, bottom: 260, width: 300, height: 200 });
          env.computedStyles.set(into, { boxShadow: "0 2px 4px #000", backgroundColor: "transparent", borderRadius: "12px" });
          signInput = {
            place: {
              box: { x: 100, y: 100, width: 200, height: 100 },
              into: into as unknown as Element,
              label: `A <b> & "c"`,
              edit: "add",
              input: {},
            },
            images: h.images,
            count: h.count,
          };
          observe("reach", "sign-place");
        } else if (h.signMode === "place-beside-clear") {
          const into = new FakeDropElement("div", { left: 50, top: 400, right: 350, bottom: 550, width: 300, height: 150 });
          env.computedStyles.set(into, { boxShadow: "none", backgroundColor: "rgba(0, 0, 0, 0)", borderRadius: "8px" });
          signInput = {
            place: {
              box: { x: 100, y: 420, width: 200, height: 100 },
              into: into as unknown as Element,
              label: "plain",
              edit: "add",
              input: {},
            },
            images: h.images,
            count: h.count,
          };
          observe("reach", "sign-place");
        } else if (h.signMode === "place-above-files") {
          signInput = {
            place: {
              box: { x: 500, y: 450, width: 200, height: 100 },
              label: "top",
              edit: "add",
              input: {},
            },
            images: h.images,
            count: h.count,
          };
          observe("reach", "sign-place");
        } else if (h.signMode === "none") {
          signInput = { none: { x: 750, y: 590 }, count: h.count };
          observe("reach", "sign-none");
        } else if (h.signMode.startsWith("spot-")) {
          const left = h.signMode === "spot-margin-before-sib" || h.signMode === "spot-before-nosib" ? 200 : 40;
          const el = new FakeDropElement("p", { left, top: 100, right: left + 300, bottom: 140, width: 300, height: 40 });
          if (h.signMode === "spot-margin-before-sib") {
            el.previousElementSibling = new FakeDropElement("p", { left, top: 60, right: left + 300, bottom: 80, width: 300, height: 20 });
          }
          if (h.signMode === "spot-after-sib") {
            el.nextElementSibling = new FakeDropElement("p", { left, top: 160, right: left + 300, bottom: 180, width: 300, height: 20 });
          }
          const side = h.signMode === "spot-margin-before-sib" || h.signMode === "spot-before-nosib" ? "before" : "after";
          signInput = { spot: { el: el as unknown as Element, side }, count: h.count };
          observe("reach", "sign-spot");
        } else {
          let fakeRange: Record<string, unknown>;
          if (h.signMode === "range-client-rect") {
            fakeRange = {
              getClientRects: () => [{ left: 50, top: 80, height: 20 }],
              getBoundingClientRect: () => ({ left: 0, top: 0, height: 0 }),
              startContainer: { nodeType: 1, getBoundingClientRect: () => ({ left: 0, top: 0, height: 0 }) },
            };
          } else if (h.signMode === "range-bounding-zero-h") {
            fakeRange = {
              getClientRects: () => [],
              getBoundingClientRect: () => ({ left: 50, top: 80, height: 0 }),
              startContainer: { nodeType: 1, getBoundingClientRect: () => ({ left: 0, top: 0, height: 0 }) },
            };
          } else if (h.signMode === "range-parent-fallback") {
            const parent = new FakeDropElement("p", { left: 10, top: 20, right: 110, bottom: 60, width: 100, height: 40 });
            fakeRange = {
              getClientRects: () => [],
              getBoundingClientRect: () => ({ left: 0, top: 0, height: 0 }),
              startContainer: { nodeType: 3, parentElement: parent },
            };
          } else {
            fakeRange = {
              getClientRects: () => [],
              getBoundingClientRect: () => ({ left: 0, top: 0, height: 0 }),
              startContainer: { nodeType: 3, parentElement: null },
            };
          }
          signInput = { range: fakeRange as unknown as Range, count: h.count };
          observe("reach", "sign-range");
        }

        showDropSign(env.doc as unknown as Document, signInput);
        const host = env.doc.querySelector("erga-drop");
        let signObs: Record<string, unknown>;
        if (!host) {
          signObs = { removed: true };
        } else {
          const box = host.shadowRoot!.querySelector(".c")!;
          const writesBefore = box.innerHTMLWrites;
          showDropSign(env.doc as unknown as Document, signInput);
          const dedupedSecondWrite = box.innerHTMLWrites === writesBefore;
          const chipEl = box.querySelector(".chip");
          const html = box.innerHTML;
          if (h.signMode.startsWith("place-")) {
            const m = /<div class="chip"[^>]*>.*?<\/svg>([^<]*)<span>([^<]*)<\/span>/.exec(html);
            signObs = {
              removed: false,
              dark: box.classList.contains("dark"),
              hasInto: html.includes('class="into"'),
              hasBorderRadius: html.includes("border-radius:12px"),
              hasGhost: html.includes('class="ghost"'),
              chipText: m?.[1] ?? "",
              escapedLabel: m?.[2] ?? "",
              chipLeft: chipEl?.style.left ?? "",
              chipTop: chipEl?.style.top ?? "",
              dedupedSecondWrite,
            };
          } else if (h.signMode === "none") {
            signObs = {
              removed: false,
              dark: box.classList.contains("dark"),
              hasInto: html.includes('class="into"'),
              hasFolderIcon: html.includes(ICON.folder),
              hasNoPlaceText: html.includes("To this document’s files"),
              chipLeft: chipEl?.style.left ?? "",
              chipTop: chipEl?.style.top ?? "",
              dedupedSecondWrite,
            };
          } else if (h.signMode.startsWith("spot-")) {
            const lineM = /class="line" style="left:[^;]+;top:([^;]+);/.exec(html);
            const chipPosM = /class="chip" style="left:([^;]+);top:([^;]+);/.exec(html);
            const textM = /class="chip"[^>]*>.*?<\/svg>([^<]*)<span>/.exec(html);
            signObs = {
              removed: false,
              dark: box.classList.contains("dark"),
              lineTop: lineM?.[1] ?? "",
              chipLeft: chipPosM?.[1] ?? "",
              chipTop: chipPosM?.[2] ?? "",
              chipText: textM?.[1] ?? "",
              dedupedSecondWrite,
            };
          } else {
            const barM = /class="bar" style="[^"]*(height:\d+px)/.exec(html);
            const textM = /class="chip"[^>]*>.*?<\/svg>([^<]*)<span>/.exec(html);
            signObs = {
              removed: false,
              dark: box.classList.contains("dark"),
              barHeight: barM?.[1] ?? "",
              chipText: textM?.[1] ?? "",
              dedupedSecondWrite,
            };
          }
        }
        showDropSign(env.doc as unknown as Document, null);
        const clearedHost = env.doc.querySelector("erga-drop") === null;
        observe("reach", "sign-cleared");
        signsDark(false);

        // 5. bindDrops + placeAt
        const bindEnv = makeFakeDropEnv({ innerWidth: 800, innerHeight: 600, scrollX: 0, scrollY: 0 });
        if (h.dropTarget === "page") {
          bindEnv.win.ergaDrop = () => ({
            box: { x: 10, y: 10, width: 80, height: 60 },
            label: "slot",
            edit: "put-img",
            input: {},
          });
        }
        let dropRefused: string | null = null;
        let droppedGot: { count: number; toKind: string } = { count: 0, toKind: "none" };
        const ed = createCore(
          {
            state: EditorState.create({ doc: "<p>hello</p>" }),
            win: bindEnv.win as unknown as Window,
            onDropFiles(files, to) {
              droppedGot = { count: files.length, toKind: "at" in to ? "at" : "point" };
            },
            onDropRefused(why) {
              dropRefused = why;
            },
          },
          h.dropTarget === "text"
            ? ({
                dropAt: () => ({
                  pos: 3,
                  sign: { spot: { el: new FakeDropElement("p") as unknown as Element, side: "before" as const, pos: 3 } },
                }),
              } as unknown as EditorCore["text"])
            : null
        );
        ed.doc = bindEnv.doc as unknown as Document;
        ed.readOnly = h.readOnly;
        ed.rendering = h.rendering;

        // Verify placeAt returns null when rendering
        if (h.rendering && placeAt(ed, 10, 10, [], false) !== null) throw new Error("placeAt must be null while rendering");

        bindDrops(ed);

        let nonFilePrevented = false;
        bindEnv.doc.dispatch("dragover", {
          dataTransfer: { types: ["text/plain"], items: [], dropEffect: "" },
          preventDefault() {
            nonFilePrevented = true;
          },
        });
        const dtOver = {
          types: ["Files"],
          items: [{ kind: "file", type: "image/png" }],
          dropEffect: "",
        };
        bindEnv.doc.dispatch("dragover", {
          dataTransfer: dtOver,
          clientX: 25,
          clientY: 35,
          preventDefault() {},
        });
        const dragoverSignShown = bindEnv.doc.querySelector("erga-drop") !== null;
        bindEnv.doc.dispatch("dragleave", { dataTransfer: dtOver, relatedTarget: {} });
        const dragleaveWithRelatedKept = bindEnv.doc.querySelector("erga-drop") !== null;
        bindEnv.doc.dispatch("dragleave", { dataTransfer: dtOver, relatedTarget: null });
        const dragleaveNullCleared = bindEnv.doc.querySelector("erga-drop") === null;

        const file1 = makeFile("a.png", "image/png");
        const file2 = makeFile("b.png", "image/png");
        const dropDt =
          h.dropTarget === "folder"
            ? {
                types: ["Files"],
                files: [file1],
                items: [
                  {
                    kind: "file",
                    type: "",
                    webkitGetAsEntry: () => ({
                      isFile: false,
                      isDirectory: true,
                      name: "dir",
                      createReader() {
                        let done = false;
                        return {
                          readEntries(ok: (entries: unknown[]) => void) {
                            if (done) return ok([]);
                            done = true;
                            ok([
                              { isFile: true, isDirectory: false, name: "a.png", file: (cb: (f: File) => void) => cb(file1) },
                              { isFile: true, isDirectory: false, name: "b.png", file: (cb: (f: File) => void) => cb(file2) },
                            ]);
                          },
                        };
                      },
                    }),
                  },
                ],
              }
            : {
                types: ["Files"],
                files: [file1],
                items: [{ kind: "file", type: "image/png" }],
              };
        bindEnv.doc.dispatch("drop", {
          dataTransfer: dropDt,
          clientX: 25,
          clientY: 35,
          preventDefault() {},
        });
        await flushMicrotasks(20);
        for (const fn of ed.cleanup) fn();
        const cleanedUp = [...bindEnv.docListeners.values()].reduce((n, l) => n + l.length, 0);
        observe("reach", "bind-drag-and-drop");

        // 6. dropEdit
        let reloadedReason: string | null = null;
        const editCore = createCore(
          {
            state: EditorState.create({ doc: "<p>hello</p>" }),
            headless: h.dropEditMode !== "ok-stale",
            onReload(_view, reason) {
              reloadedReason = reason ?? null;
            },
            pageEdit:
              h.dropEditMode === "no-fn"
                ? undefined
                : async () => {
                    if (h.dropEditMode === "error") return { error: "bad edit" };
                    if (h.dropEditMode === "changed-in-flight") {
                      editCore.state = EditorState.create({ doc: "<p>drifted</p>" });
                      editCore.srcOf = null;
                      return { changes: [{ from: 3, to: 8, insert: "nope" }] };
                    }
                    if (h.dropEditMode === "ok-empty") return { changes: [] };
                    return { changes: [{ from: 3, to: 8, insert: "updated" }] };
                  },
          },
          null
        );
        if (h.dropEditMode === "ok-stale") editCore.staleSince = "1";
        const editErr = await dropEdit(editCore, "put", { a: 1 });
        if (editErr) observe("reach", "drop-edit-rejected");
        else observe("reach", "drop-edit-applied");
        if (reloadedReason) observe("reach", "drop-edit-reloaded");

        observe("out", {
          constantsOk,
          dragChecks,
          askChecks: {
            noHook,
            nullAnswer,
            badBoxErrCount,
            throwErrCount,
            validEditLen: valid1.edit.length,
            validLabelLen: valid1.label.length,
            validHasInto: valid1.into === (intoEl as unknown as Element),
            validInput: valid1.input,
            invalidIntoOmitted: !("into" in valid2),
            nonObjInputDefault: valid2.input,
            nonStrLabelDefault: valid2.label,
          },
          partsLayerKeptStopped: stopped,
          partsLayerReused: layer1 === layer2,
          sign: signObs,
          clearedHost,
          bindChecks: {
            nonFileIgnored: !nonFilePrevented,
            dragoverEffect: dtOver.dropEffect,
            dragoverSignShown,
            dragleaveWithRelatedKept,
            dragleaveNullCleared,
            dropResult: { refused: dropRefused, filesCount: droppedGot.count, toKind: droppedGot.toKind },
            cleanedUp,
          },
          dropEdit: {
            err: editErr,
            doc: editCore.state.doc.toString(),
            reloaded: reloadedReason,
          },
        });
      },
    },
  ],
  check: (_h, trace, exp) => differs("room-drop-ask-signs-bind-and-edit", "out", obsOf(trace, "out"), exp, "room drop diverged") ?? pass,
  calibrations: [
    {
      name: "readonly-drop-effect-copy-caught",
      law: "room-drop-ask-signs-bind-and-edit",
      difference: "diverged",
      history: "place-above-files-readonly-no-fn",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "out"
            ? {
                checkpoint: o.checkpoint,
                value: {
                  ...(o.value as Record<string, unknown>),
                  bindChecks: {
                    ...((o.value as Record<string, unknown>).bindChecks as Record<string, unknown>),
                    dragoverEffect: "copy",
                  },
                },
              }
            : o
        ),
    },
  ],
  determinism: true,
});
