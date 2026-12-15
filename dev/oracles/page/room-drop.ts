// Erga Oracle for Page Runtime room drag/drop signs (`page-runtime/room/drop.ts`): which files a drag carries, what
// the page's own place (`window.ergaDrop`) is asked and what of its answer is kept, the sign a person sees (its kind,
// icon and words), who gets a drop (the page before the text, else the document's files), what `onDropFiles` is
// called with, a drop while the page loads again (refused, with the message), a drop with no file (nothing), and the
// page's own edit for a dropped file.
// Imported by dev/oracles/page/runtime-laws.ts.
//
// Survivors: 302 of the 328 faults that gaps.ts plants in drop.ts are caught.
//   - `part(…) + chip(…)` at lines 195, 205 and 213 (3): the tool counts a `+` only between numbers, and these join
//     two strings.
//   - Where the sign is drawn (18): the outline's one pixel inside what takes the file (4, line 177); the limits by
//     which a place's label goes under, beside or over its box (5, line 188: the three histories are far from them);
//     a neighbour that touches the block exactly and a block exactly 186px from the left (3, lines 143, 144, 203);
//     the "no place" label's offset from the pointer (2, line 197: the history's pointer is in the window's corner,
//     where the label is held inside the window); the link label's place by its bar (4, lines 211 and 213: the
//     histories read the bar, not that label's place).
//   - `return` of a call that gives nothing, lines 209, 295 and 301 (3): the call is made either way, and no caller
//     reads what a listener or showDropSign returns.
//   - `files.length || draggedFiles(e)` (1): differs only for a drag with no items, 0 for 1, and every label asks
//     only whether the count is above 1.
//   - `"input.drop"` (1): the name only keeps the window from scrolling to the caret and holds the page's scroll
//     (change.ts), which need a drawn page; the histories' pages are not drawn.

import { EditorState } from "@codemirror/state";
import { Arbitrary } from "effect";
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
import {
  chipOf,
  darkBeforeTold,
  type DropScenario,
  DropScenarioSchema,
  dragTypesOf,
  FakeDropElement,
  kindsOf,
  makeFakeDropEnv,
  makeFile,
  signShown,
} from "./room-drop-page.ts";
import { flushMicrotasks } from "./room-timers.ts";

const obsOf = (trace: readonly Observation[], checkpoint: string) => trace.find((o) => o.checkpoint === checkpoint)?.value;

defineOracle<DropScenario>({
  id: "page.room-drop",
  owns: ["page-runtime/room/drop.ts"],
  law: {
    id: "room-drop-ask-signs-bind-and-edit",
    statement:
      "hasFiles/draggedImages/draggedFiles classify drags; askPage validates and clamps window.ergaDrop answers (the page's edit, or its function that takes the file), and the page's console has why one is refused; partsLayer attaches shadow host with KEPT stopPropagation; showDropSign renders and positions place/none/spot/range signs (kind, icon, words) and dark mode, light until the page is said to be dark; bindDrops wires dragover/dragleave/drop honoring readOnly, rendering, placeAt, text.dropAt, and folder async drops: the page is asked first with the files' kinds, then the text, a drop of no file does nothing, one while the page loads again is refused, and onDropFiles gets the files and their place; dropEdit applies atomic input.drop edits and triggers reload when stale/unshown.",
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
        name: "range-window-corner-page-before-text",
        enters: ["ask-valid-and-invalid", "sign-range", "sign-cleared", "bind-drag-and-drop", "drop-edit-applied"],
        history: {
          signMode: "range-window-corner",
          dark: false,
          count: 3,
          images: false,
          readOnly: false,
          rendering: false,
          dropTarget: "page-and-text",
          dropEditMode: "ok-changes",
        },
      },
      {
        name: "range-element-fallback-text-while-loading-again",
        enters: ["ask-valid-and-invalid", "sign-range", "sign-cleared", "bind-drag-and-drop", "drop-edit-applied"],
        history: {
          signMode: "range-element-fallback",
          dark: true,
          count: 1,
          images: true,
          readOnly: false,
          rendering: true,
          dropTarget: "page-and-text",
          dropEditMode: "ok-empty",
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
        intoRadius: "12px",
        ghostIcon: h.images ? "image" : "link",
        chipIcon: h.images ? "image" : "link",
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
        intoRadius: "",
        ghostIcon: h.images ? "image" : "link",
        chipIcon: h.images ? "image" : "link",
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
        intoRadius: "",
        ghostIcon: h.images ? "image" : "link",
        chipIcon: h.images ? "image" : "link",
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
        outlineInWindow: true,
        chipIcon: "folder",
        chipText: "To this document’s files",
        chipSub: "this page has no place for it",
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
        chipIcon: "image",
        chipText: h.count > 1 ? `${h.count} images` : "Image",
        chipSub: "as wide as the text",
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
        chipIcon: "image",
        chipText: h.count > 1 ? `${h.count} images` : "Image",
        chipSub: "as wide as the text",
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
        chipIcon: "image",
        chipText: h.count > 1 ? `${h.count} images` : "Image",
        chipSub: "as wide as the text",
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
        chipIcon: "image",
        chipText: h.count > 1 ? `${h.count} images` : "Image",
        chipSub: "as wide as the text",
        dedupedSecondWrite: true,
      };
    } else if (h.signMode === "range-client-rect") {
      // rect: left=50, top=80, height=20 -> bar left=49+10, top=80+20, height=20; chip x=min(116, 580)=116, top=108+20
      expectedSign = {
        removed: false,
        dark: h.dark,
        barLeft: px(50 - 1 + scrollX),
        barTop: px(80 + scrollY),
        barHeight: "height:20px",
        chipIcon: "link",
        chipText: h.count > 1 ? `Links to ${h.count} files` : "Link to the file",
        chipSub: "in this line",
        dedupedSecondWrite: true,
      };
    } else if (h.signMode === "range-bounding-zero-h") {
      // The range has no rects; its bounding rect: left=0, top=80, height=0 -> there, with the fallback height 16
      expectedSign = {
        removed: false,
        dark: h.dark,
        barLeft: px(0 - 1 + scrollX),
        barTop: px(80 + scrollY),
        barHeight: "height:16px",
        chipIcon: "link",
        chipText: h.count > 1 ? `Links to ${h.count} files` : "Link to the file",
        chipSub: "in this line",
        dedupedSecondWrite: true,
      };
    } else if (h.signMode === "range-parent-fallback") {
      // text node parentElement rect: left=10, top=20, height=40 -> min(40, 24) = 24
      expectedSign = {
        removed: false,
        dark: h.dark,
        barLeft: px(10 - 1 + scrollX),
        barTop: px(20 + scrollY),
        barHeight: "height:24px",
        chipIcon: "link",
        chipText: h.count > 1 ? `Links to ${h.count} files` : "Link to the file",
        chipSub: "in this line",
        dedupedSecondWrite: true,
      };
    } else if (h.signMode === "range-window-corner") {
      // rect: left=0, top=0, height=20 (a caret in the window's corner): the bar is there, not at the element's box
      expectedSign = {
        removed: false,
        dark: h.dark,
        barLeft: px(0 - 1 + scrollX),
        barTop: px(0 + scrollY),
        barHeight: "height:20px",
        chipIcon: "link",
        chipText: h.count > 1 ? `Links to ${h.count} files` : "Link to the file",
        chipSub: "in this line",
        dedupedSecondWrite: true,
      };
    } else if (h.signMode === "range-element-fallback") {
      // a range with no box at an element (not a text node): the element's rect, left=30, top=40, height=10
      expectedSign = {
        removed: false,
        dark: h.dark,
        barLeft: px(30 - 1 + scrollX),
        barTop: px(40 + scrollY),
        barHeight: "height:10px",
        chipIcon: "link",
        chipText: h.count > 1 ? `Links to ${h.count} files` : "Link to the file",
        chipSub: "in this line",
        dedupedSecondWrite: true,
      };
    } else {
      // range-null-clears
      expectedSign = { removed: true };
    }

    // The drag and the drop. The page is asked first (not while it loads again: then nobody asks it), then the text;
    // a page with neither has no place, and the files go to the document's files (the point).
    const types = dragTypesOf(h),
      kinds = kindsOf(types),
      images = types.every((t) => t.startsWith("image/"));
    const pageTakes = (h.dropTarget === "page" || h.dropTarget === "page-and-text") && !h.rendering;
    const textTakes = (h.dropTarget === "text" || h.dropTarget === "page-and-text") && !pageTakes;
    const shown = (imgs: boolean, n: number) =>
      h.readOnly
        ? null
        : pageTakes
          ? {
              kind: "place",
              icon: imgs ? "image" : "link",
              text: imgs ? (n > 1 ? `${n} images` : "Image") : n > 1 ? `${n} files` : "File",
              sub: "slot",
            }
          : textTakes
            ? imgs
              ? { kind: "spot", icon: "image", text: n > 1 ? `${n} images` : "Image", sub: "as wide as the text" }
              : { kind: "range", icon: "link", text: n > 1 ? `Links to ${n} files` : "Link to the file", sub: "in this line" }
            : { kind: "none", icon: "folder", text: "To this document’s files", sub: "this page has no place for it" };
    const goesIn = !h.readOnly && !h.rendering;
    // A drag that tells no items, the drag twice, the drop: each asks once.
    const asked = [
      { x: 5, y: 6, files: [], final: false },
      { x: 25, y: 35, files: kinds, final: false },
      { x: 25, y: 35, files: kinds, final: false },
      { x: 40, y: 50, files: kinds, final: false },
    ];
    const expectedDrop = {
      pageAsked: goesIn ? asked : [],
      textAsked: h.readOnly || !textTakes ? [] : h.rendering ? [false, images, images] : [false, images, images, images],
      dropped: goesIn
        ? [
            {
              names: h.dropTarget === "folder" ? ["a.png", "b.png"] : types.map((_, i) => `f${i}`),
              folders: h.dropTarget === "folder" ? ["dir/", "dir/"] : types.map(() => null),
              to: textTakes ? { at: 3 } : { point: { x: 40, y: 50 } },
            },
          ]
        : [],
      refused: !h.readOnly && h.rendering ? [LOADING_AGAIN] : [],
    };

    const editAsked = { html: "<p>hello</p>", edit: "put", input: { a: 1 } };
    const expectedEdit =
      h.dropEditMode === "no-fn"
        ? { err: "this editor can't make the page's own edits", doc: "<p>hello</p>", reloaded: null, asked: null, heard: 0 }
        : h.dropEditMode === "error"
          ? { err: "bad edit", doc: "<p>hello</p>", reloaded: null, asked: editAsked, heard: 0 }
          : h.dropEditMode === "changed-in-flight"
            ? { err: "the page changed while its edit was made", doc: "<p>drifted</p>", reloaded: null, asked: editAsked, heard: 0 }
            : h.dropEditMode === "ok-empty"
              ? { err: null, doc: "<p>hello</p>", reloaded: null, asked: editAsked, heard: 0 }
              : h.dropEditMode === "ok-stale"
                ? { err: null, doc: "<p>updated</p>", reloaded: "drop", asked: editAsked, heard: 1 }
                : { err: null, doc: "<p>updated</p>", reloaded: null, asked: editAsked, heard: 1 };

    return {
      constantsOk: PARTS.includes(LOOK) && ICON.image.includes("<svg") && ICON.link.includes("<svg") && ICON.folder.includes("<svg"),
      dragChecks: {
        hasFilesYes: true,
        hasFilesNo: false,
        hasFilesNull: false,
        imgsOnly: 2,
        imgsMixed: 0,
        imgsEmpty: 0,
        imgsNoTransfer: 0,
        filesCount: 2,
        filesFallback: 1,
        filesNoTransfer: 1,
      },
      askChecks: {
        noHook: null,
        nullAnswer: null,
        quietErrCount: 0,
        badBoxErrCount: 6,
        badBoxSaysWhy: true,
        throwErrCount: 1,
        throwSays: ["window.ergaDrop:", "boom"],
        validEditLen: 80,
        validLabelLen: 80,
        validHasInto: true,
        validInput: { k: 1 },
        invalidIntoOmitted: true,
        nonObjInputDefault: {},
        nonStrLabelDefault: "",
        takeKept: true,
      },
      partsLayerKeptStopped: KEPT.length,
      partsLayerReused: true,
      sign: expectedSign,
      signLightUntilTold: true,
      clearedHost: true,
      bindChecks: {
        nonFileIgnored: true,
        bareDragSign: shown(false, 1),
        dragoverEffect: h.readOnly ? "none" : "copy",
        dragoverSign: shown(images, types.length),
        dragleaveWithRelatedKept: !h.readOnly,
        dragleaveNullCleared: true,
        nonFileDropIgnored: true,
        signKeptAtNonFileDrop: !h.readOnly,
        emptyDropPrevented: true,
        signClearedAtDrop: true,
        drop: expectedDrop,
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
          // (A drag event with no dataTransfer carries nothing: no images, and the count's floor of one.)
          imgsNoTransfer: draggedImages({} as DragEvent),
          filesNoTransfer: draggedFiles({} as DragEvent),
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
        // A page with no hook, or one that says "not here", is no error: its console stays empty.
        const quietErrCount = env.consoleErrors.length;
        env.consoleErrors.length = 0;
        const badAnswers: unknown[] = [
          { box: { x: 0, y: 0, width: 0, height: 10 }, edit: "e" },
          { box: { x: 0, y: 0, width: 10, height: 0 }, edit: "e" },
          { box: { x: Number.NaN, y: 0, width: 10, height: 10 }, edit: "e" },
          { box: { x: 0, y: 0, width: 10, height: 10 }, edit: "" },
          { edit: "e" },
          { box: { x: 0, y: 0, width: 10, height: 10 }, take: "no function" },
        ];
        for (const bad of badAnswers) {
          env.win.ergaDrop = () => bad;
          if (askPage(env.win as unknown as Window, askArg) !== null) throw new Error("expected null for bad answer");
        }
        const badBoxErrCount = env.consoleErrors.length;
        // The page's console has why: the hook's name, and the answer it must give.
        const badBoxSaysWhy = env.consoleErrors.every(
          ([name, e]) => name === "window.ergaDrop:" && e instanceof Error && e.message.includes("{ box: { x, y, width, height }")
        );
        env.consoleErrors.length = 0;
        env.win.ergaDrop = () => {
          throw new Error("boom");
        };
        if (askPage(env.win as unknown as Window, askArg) !== null) throw new Error("expected null on throw");
        const throwErrCount = env.consoleErrors.length;
        const throwSays = [env.consoleErrors[0]?.[0], (env.consoleErrors[0]?.[1] as Error | undefined)?.message];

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
        // A page that takes the file itself: its function is kept, with no edit beside it.
        const take = () => null;
        env.win.ergaDrop = () => ({ box: { x: 1, y: 2, width: 30, height: 40 }, edit: "put", take });
        const valid3 = askPage(env.win as unknown as Window, askArg)!;
        if (!("edit" in valid1 && "edit" in valid2)) throw new Error("expected an edit");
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
              getBoundingClientRect: () => ({ left: 0, top: 80, height: 0 }),
              startContainer: { nodeType: 1, getBoundingClientRect: () => ({ left: 300, top: 300, height: 30 }) },
            };
          } else if (h.signMode === "range-parent-fallback") {
            const parent = new FakeDropElement("p", { left: 10, top: 20, right: 110, bottom: 60, width: 100, height: 40 });
            fakeRange = {
              getClientRects: () => [],
              getBoundingClientRect: () => ({ left: 0, top: 0, height: 0 }),
              startContainer: { nodeType: 3, parentElement: parent },
            };
          } else if (h.signMode === "range-window-corner") {
            fakeRange = {
              getClientRects: () => [{ left: 0, top: 0, height: 20 }],
              getBoundingClientRect: () => ({ left: 0, top: 0, height: 20 }),
              startContainer: { nodeType: 1, getBoundingClientRect: () => ({ left: 300, top: 300, height: 30 }) },
            };
          } else if (h.signMode === "range-element-fallback") {
            fakeRange = {
              getClientRects: () => [],
              getBoundingClientRect: () => ({ left: 0, top: 0, height: 0 }),
              startContainer: { nodeType: 1, getBoundingClientRect: () => ({ left: 30, top: 40, height: 10 }) },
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
          const chip = chipOf(html);
          if (h.signMode.startsWith("place-")) {
            // The outline of what takes the file has that thing's own corners only if it has a look of its own; the
            // box where the file will show has the picture's icon in it.
            const ghost = /<div class="ghost"[^>]*>(.*?)<\/div>/.exec(html)?.[1];
            signObs = {
              removed: false,
              dark: box.classList.contains("dark"),
              hasInto: html.includes('class="into"'),
              intoRadius: /<div class="into" style="[^"]*border-radius:([^;"]*)/.exec(html)?.[1] ?? "",
              ghostIcon: Object.entries(ICON).find(([, svg]) => svg === ghost)?.[0] ?? "",
              chipIcon: chip.icon,
              chipText: chip.text,
              escapedLabel: chip.sub,
              chipLeft: chipEl?.style.left ?? "",
              chipTop: chipEl?.style.top ?? "",
              dedupedSecondWrite,
            };
          } else if (h.signMode === "none") {
            // The outline that says "nowhere on this page" is all inside the window.
            const [l = -1, t = -1, w = 0, ht = 0] = (
              /<div class="into" style="left:([-\d.]+)px;top:([-\d.]+)px;width:([-\d.]+)px;height:([-\d.]+)px/.exec(html)?.slice(1) ?? []
            ).map(Number);
            const left = l - env.win.scrollX,
              top = t - env.win.scrollY;
            signObs = {
              removed: false,
              dark: box.classList.contains("dark"),
              outlineInWindow:
                left >= 0 && top >= 0 && w > 0 && ht > 0 && left + w <= env.win.innerWidth && top + ht <= env.win.innerHeight,
              chipIcon: chip.icon,
              chipText: chip.text,
              chipSub: chip.sub,
              chipLeft: chipEl?.style.left ?? "",
              chipTop: chipEl?.style.top ?? "",
              dedupedSecondWrite,
            };
          } else if (h.signMode.startsWith("spot-")) {
            const lineM = /class="line" style="left:[^;]+;top:([^;]+);/.exec(html);
            const chipPosM = /class="chip" style="left:([^;]+);top:([^;]+);/.exec(html);
            signObs = {
              removed: false,
              dark: box.classList.contains("dark"),
              lineTop: lineM?.[1] ?? "",
              chipLeft: chipPosM?.[1] ?? "",
              chipTop: chipPosM?.[2] ?? "",
              chipIcon: chip.icon,
              chipText: chip.text,
              chipSub: chip.sub,
              dedupedSecondWrite,
            };
          } else {
            // The bar is the caret where the link goes: at the range's own place.
            const barM = /class="bar" style="left:([^;]+);top:([^;]+);(height:[^;"]+)/.exec(html);
            signObs = {
              removed: false,
              dark: box.classList.contains("dark"),
              barLeft: barM?.[1] ?? "",
              barTop: barM?.[2] ?? "",
              barHeight: barM?.[3] ?? "",
              chipIcon: chip.icon,
              chipText: chip.text,
              chipSub: chip.sub,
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
        // The page's hook: it places the files itself, or says "not here" (null). What it is asked is kept.
        const pagePlaces = h.dropTarget === "page" || h.dropTarget === "page-and-text";
        const pageAsked: unknown[] = [];
        bindEnv.win.ergaDrop = (ask: unknown) => {
          pageAsked.push(ask);
          return pagePlaces ? { box: { x: 10, y: 10, width: 80, height: 60 }, label: "slot", edit: "put-img", input: {} } : null;
        };
        // The text's half: images go between blocks, other files in the line. What it is asked (`images`) is kept.
        const textAsked: boolean[] = [];
        const dropAt = (_e: DragEvent, images: boolean) => {
          textAsked.push(images);
          return {
            pos: 3,
            sign: images
              ? { spot: { el: new FakeDropElement("p") as unknown as Element, side: "before" as const, pos: 3 } }
              : { range: { getClientRects: () => [{ left: 50, top: 80, height: 20 }] } as unknown as Range },
          };
        };
        const refused: string[] = [];
        const droppedCalls: { names: string[]; folders: (string | null)[]; to: unknown }[] = [];
        const ed = createCore(
          {
            state: EditorState.create({ doc: "<p>hello</p>" }),
            win: bindEnv.win as unknown as Window,
            onDropFiles(files, to) {
              droppedCalls.push({ names: files.map((f) => f.name), folders: files.map((f) => (f as { rel?: string }).rel ?? null), to });
            },
            onDropRefused(why) {
              refused.push(why);
            },
          },
          h.dropTarget === "text" || h.dropTarget === "page-and-text" ? ({ dropAt } as unknown as EditorCore["text"]) : null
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
        // A drag that tells no items at all still gets a sign, for one file.
        bindEnv.doc.dispatch("dragover", {
          dataTransfer: { types: ["Files"], dropEffect: "" },
          clientX: 5,
          clientY: 6,
          preventDefault() {},
        });
        const bareDragSign = signShown(bindEnv.doc);
        const types = dragTypesOf(h);
        const dtOver = {
          types: ["Files"],
          items: types.map((type) => ({ kind: "file", type })),
          dropEffect: "",
        };
        const over = { dataTransfer: dtOver, clientX: 25, clientY: 35, preventDefault() {} };
        bindEnv.doc.dispatch("dragover", over);
        const dragoverSign = signShown(bindEnv.doc);
        bindEnv.doc.dispatch("dragleave", { dataTransfer: dtOver, relatedTarget: {} });
        const dragleaveWithRelatedKept = bindEnv.doc.querySelector("erga-drop") !== null;
        bindEnv.doc.dispatch("dragleave", { dataTransfer: dtOver, relatedTarget: null });
        const dragleaveNullCleared = bindEnv.doc.querySelector("erga-drop") === null;

        // A drop that carries no files (dragged text) is not the editor's: the browser and the page keep it, and the
        // sign stays. A drop of files is always taken from the browser, which would open one; the sign goes. With
        // no file in it, nobody hears of it.
        bindEnv.doc.dispatch("dragover", over);
        let nonFileDropPrevented = false;
        bindEnv.doc.dispatch("drop", {
          dataTransfer: { types: ["text/plain"], files: [], items: [] },
          clientX: 40,
          clientY: 50,
          preventDefault() {
            nonFileDropPrevented = true;
          },
        });
        const signKeptAtNonFileDrop = bindEnv.doc.querySelector("erga-drop") !== null;
        let emptyDropPrevented = false;
        bindEnv.doc.dispatch("drop", {
          dataTransfer: { types: ["Files"], files: [], items: [] },
          clientX: 40,
          clientY: 50,
          preventDefault() {
            emptyDropPrevented = true;
          },
        });
        const signClearedAtDrop = bindEnv.doc.querySelector("erga-drop") === null;

        // The drop: the files as the browser gives them, or a folder (one entry with no type, its two files read after).
        const inFolder = [makeFile("a.png", "image/png"), makeFile("b.png", "image/png")];
        const dropDt =
          h.dropTarget === "folder"
            ? {
                types: ["Files"],
                files: [makeFile("dir", "")],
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
                            ok(
                              inFolder.map((f) => ({
                                isFile: true,
                                isDirectory: false,
                                name: f.name,
                                file: (cb: (f: File) => void) => cb(f),
                              }))
                            );
                          },
                        };
                      },
                    }),
                  },
                ],
              }
            : {
                types: ["Files"],
                files: types.map((type, i) => makeFile(`f${i}`, type)),
                items: types.map((type) => ({ kind: "file", type })),
              };
        bindEnv.doc.dispatch("drop", {
          dataTransfer: dropDt,
          clientX: 40,
          clientY: 50,
          preventDefault() {},
        });
        await flushMicrotasks(20);
        for (const fn of ed.cleanup) fn();
        const cleanedUp = [...bindEnv.docListeners.values()].reduce((n, l) => n + l.length, 0);
        observe("reach", "bind-drag-and-drop");

        // 6. dropEdit
        let reloadedReason: string | null = null;
        // What the page's edit is asked, and how many changes the page's listeners hear of. (The core is not headless:
        // one that is never asks for a reload, so it could not tell an edit on a page that is up to date from a stale one.)
        let editAsked: unknown = null;
        let heard = 0;
        const editCore = createCore(
          {
            state: EditorState.create({ doc: "<p>hello</p>" }),
            onReload(_view, reason) {
              reloadedReason = reason ?? null;
            },
            onUpdate() {
              heard++;
            },
            pageEdit:
              h.dropEditMode === "no-fn"
                ? undefined
                : async (html, edit, input) => {
                    editAsked = { html, edit, input };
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
            quietErrCount,
            badBoxErrCount,
            badBoxSaysWhy,
            throwErrCount,
            throwSays,
            validEditLen: valid1.edit.length,
            validLabelLen: valid1.label.length,
            validHasInto: valid1.into === (intoEl as unknown as Element),
            validInput: valid1.input,
            invalidIntoOmitted: !("into" in valid2),
            nonObjInputDefault: valid2.input,
            nonStrLabelDefault: valid2.label,
            takeKept: "take" in valid3 && valid3.take === take && !("edit" in valid3),
          },
          partsLayerKeptStopped: stopped,
          partsLayerReused: layer1 === layer2,
          sign: signObs,
          signLightUntilTold: !darkBeforeTold(),
          clearedHost,
          bindChecks: {
            nonFileIgnored: !nonFilePrevented,
            bareDragSign,
            dragoverEffect: dtOver.dropEffect,
            dragoverSign,
            dragleaveWithRelatedKept,
            dragleaveNullCleared,
            nonFileDropIgnored: !nonFileDropPrevented,
            signKeptAtNonFileDrop,
            emptyDropPrevented,
            signClearedAtDrop,
            drop: { pageAsked, textAsked, dropped: droppedCalls, refused },
            cleanedUp,
          },
          dropEdit: {
            err: editErr,
            doc: editCore.state.doc.toString(),
            reloaded: reloadedReason,
            asked: editAsked,
            heard,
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
