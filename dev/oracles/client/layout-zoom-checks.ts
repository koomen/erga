// Boundary & invariant checks for client-layout-zoom.oracle.test.ts:
// shared/browser/top-room.ts, shared/browser/viewport.ts, and shared/browser/zoom.ts.

import { BOTTOM_ROOM, fillsWindow, insetOf, seatOf, TOP_ROOM, topRoom } from "../../../shared/browser/top-room.ts";
import { viewportVars, watchViewport } from "../../../shared/browser/viewport.ts";
import {
  applyZoom,
  catchZoomGestures,
  clampZoom,
  keepFor,
  layOf,
  MAX_ZOOM,
  MIN_ZOOM,
  REST_MS,
  stepZoom,
  wheelZoom,
  zoomAim,
  zoomFactor,
  zoomKey,
  zoomStep,
  type Zoom,
} from "../../../shared/browser/zoom.ts";

function check(cond: unknown, msg: string): void {
  if (!cond) throw new Error(msg);
}

function near(a: number, b: number, eps = 1e-9): boolean {
  return Math.abs(a - b) <= eps;
}

// ============================================================================
// 1. Top-room & Viewport boundaries
// ============================================================================

export function checkTopRoomAndViewportBoundaries(): void {
  checkTopRoomBoundaries();
  checkViewportBoundaries();
}

function checkTopRoomBoundaries(): void {
  check(TOP_ROOM === 56 && BOTTOM_ROOM === 240, "TOP_ROOM / BOTTOM_ROOM constants");

  // seatOf all 4 combinations
  check(seatOf(false, false) === "under", "seatOf(false, false)");
  check(seatOf(true, false) === "below", "seatOf(true, false)");
  check(seatOf(false, true) === "whole", "seatOf(false, true)");
  check(seatOf(true, true) === "whole", "seatOf(true, true)");

  // insetOf scale, rounding, non-finite, negative, full
  const iFull = insetOf(56, 100, 200, 1, true);
  check(iFull.top === 0 && iFull.right === 0 && iFull.bottom === 0 && iFull.left === 0, "insetOf full=true zeros all");
  const iRound = insetOf(100, 1, 2, 3, false);
  check(iRound.top === 33.33 && iRound.left === 0.33 && iRound.right === 0.67 && iRound.bottom === 0, "insetOf rounds to 2 decimals");
  const iBadScale0 = insetOf(56, 10, 20, 0, false);
  check(iBadScale0.top === 56 && iBadScale0.left === 10 && iBadScale0.right === 20, "insetOf scale=0 falls back to 1");
  const iBadScaleInf = insetOf(56, -5, Number.NaN, Number.POSITIVE_INFINITY, false);
  check(iBadScaleInf.top === 56 && iBadScaleInf.left === 0 && iBadScaleInf.right === 0, "insetOf non-finite scale/edges");

  // fillsWindow: selector, layer hiding during scrollHeight read, height boundaries, root/body overflow, null body
  function runFills(opts: {
    innerHeight: number;
    scrollHeight: number;
    rootOverflow: string;
    bodyOverflow?: string;
    bodyHeight?: number;
    hasBody?: boolean;
  }): { fills: boolean; displayDuringRead: string | null; displayAfter: string; selector: string } {
    const layer = { style: { display: "" } };
    let displayDuringRead: string | null = null;
    let selector = "";
    const body =
      opts.hasBody === false
        ? null
        : {
            getBoundingClientRect: () => ({ height: opts.bodyHeight ?? 100 }),
          };
    const root = {
      get scrollHeight() {
        displayDuringRead = layer.style.display;
        return opts.scrollHeight;
      },
    };
    const doc = {
      defaultView: {
        innerHeight: opts.innerHeight,
        getComputedStyle: (el: unknown) => ({
          overflowY: el === root ? opts.rootOverflow : (opts.bodyOverflow ?? "visible"),
        }),
      },
      documentElement: root,
      body,
      querySelectorAll(sel: string) {
        selector = sel;
        return [layer];
      },
    } as unknown as Document;
    const fills = fillsWindow(doc);
    return { fills, displayDuringRead, displayAfter: layer.style.display, selector };
  }

  const fTall = runFills({ innerHeight: 600, scrollHeight: 602, rootOverflow: "hidden" });
  check(
    !fTall.fills && fTall.displayDuringRead === "none" && fTall.displayAfter === "",
    "scrollHeight > innerHeight + 1 -> false and restores layer"
  );
  check(fTall.selector === "erga-caret, erga-peers, erga-drop-caret, erga-drop-image", "fillsWindow hides exact Erga overlay selectors");
  check(
    runFills({ innerHeight: 600, scrollHeight: 601, rootOverflow: "hidden" }).fills,
    "scrollHeight === innerHeight + 1 is NOT tall (hidden -> true)"
  );
  check(runFills({ innerHeight: 600, scrollHeight: 600, rootOverflow: "clip" }).fills, "root overflowY=clip -> true");
  check(
    runFills({ innerHeight: 600, scrollHeight: 600, rootOverflow: "visible", bodyOverflow: "hidden", bodyHeight: 10 }).fills,
    "root visible delegates to body hidden"
  );
  check(
    runFills({ innerHeight: 600, scrollHeight: 600, rootOverflow: "visible", bodyOverflow: "clip", bodyHeight: 10 }).fills,
    "root visible delegates to body clip"
  );
  check(
    !runFills({ innerHeight: 600, scrollHeight: 600, rootOverflow: "auto", bodyOverflow: "hidden", bodyHeight: 10 }).fills,
    "root auto does NOT delegate to body overflow"
  );
  check(
    !runFills({ innerHeight: 600, scrollHeight: 600, rootOverflow: "visible", hasBody: false }).fills,
    "null body with visible root -> false"
  );
  check(
    runFills({ innerHeight: 600, scrollHeight: 600, rootOverflow: "auto", bodyHeight: 599 }).fills,
    "body height === innerHeight - 1 -> true"
  );
  check(
    !runFills({ innerHeight: 600, scrollHeight: 600, rootOverflow: "auto", bodyHeight: 598 }).fills,
    "body height === innerHeight - 2 -> false"
  );

  // topRoom: head vs documentElement fallback, data-erga attr, inset caching & reconnect, editing/non-editing CSS, disabled & scrollTo anchoring
  const appendedToHead: unknown[] = [];
  const appendedToRoot: unknown[] = [];
  const attrs: Record<string, string> = {};
  let textWrites = 0;
  let disabledHistory: boolean[] = [];
  let textVal = "";
  let disabledVal = false;
  let styleConnected = true;
  const styleEl = {
    get textContent() {
      return textVal;
    },
    set textContent(v: string) {
      textWrites++;
      textVal = v;
    },
    get disabled() {
      return disabledVal;
    },
    set disabled(v: boolean) {
      disabledVal = v;
      disabledHistory.push(v);
    },
    get isConnected() {
      return styleConnected;
    },
    setAttribute(k: string, v: string) {
      attrs[k] = v;
    },
  };

  let editingAttr = true;
  let scrollHeight = 1200;
  let scrollShift = 0;
  let padTop = "10px";
  let scrollPadTop = "4px";
  let padBottom = "8px";
  const scrollToCalls: [number, number][] = [];
  let disabledDuringMeasure: boolean | null = null;
  let hasHead = true;

  const fakeWin = {
    innerHeight: 600,
    scrollX: 7,
    scrollY: 120,
    scrollTo(x: number, y: number) {
      scrollToCalls.push([x, y]);
      fakeWin.scrollY = y;
    },
    getComputedStyle: () => {
      disabledDuringMeasure = styleEl.disabled;
      if (scrollShift) fakeWin.scrollY += scrollShift;
      return { overflowY: "visible", paddingTop: padTop, scrollPaddingTop: scrollPadTop, paddingBottom: padBottom };
    },
  };
  const fakeDoc = {
    defaultView: fakeWin,
    get head() {
      return hasHead ? { append: (el: unknown) => appendedToHead.push(el) } : null;
    },
    documentElement: {
      get scrollHeight() {
        return scrollHeight;
      },
      hasAttribute: (name: string) => name === "data-erga-editing" && editingAttr,
      append: (el: unknown) => appendedToRoot.push(el),
    },
    body: { getBoundingClientRect: () => ({ height: 100 }) },
    querySelectorAll: () => [],
    createElement: (tag: string) => {
      check(tag === "style", "topRoom must create style element");
      return styleEl;
    },
  } as unknown as Document;

  const tr = topRoom(fakeDoc);
  check(attrs["data-erga"] === "room", "style gets data-erga=room");
  check(appendedToHead.length === 1 && tr.room === TOP_ROOM && tr.bottom === BOTTOM_ROOM, "initial append to head & defaults");
  check(tr.inset.top === 0 && tr.inset.right === 0 && tr.inset.bottom === 0 && tr.inset.left === 0, "default inset zeros");

  // First update(false) under+editing: no disabled toggle on initial empty style, writes full rule with padding-bottom
  check(tr.update(false) === "under", "first update -> under");
  check(disabledHistory.length === 0 && scrollToCalls.length === 0, "first update with empty style skips disabled/scrollTo");
  check(
    textVal === "html { padding-top: 66px !important; scroll-padding-top: 60px !important; padding-bottom: 248px !important; }",
    "under+editing CSS exact"
  );
  check(textWrites === 1, "first update writes textContent once");

  // Second update(false) with same CSS and simulated scroll anchoring shift -> disables during measure, restores scrollY, skips redundant textContent write
  scrollShift = -56;
  check(tr.update(false) === "under", "second update -> under");
  check(
    disabledDuringMeasure === true && styleEl.disabled === false && disabledHistory.join(",") === "true,false",
    "disables style during measure then re-enables"
  );
  check(
    scrollToCalls.length === 1 && scrollToCalls[0]![0] === 7 && scrollToCalls[0]![1] === 120,
    "restores scrollTo(scrollX, oldY) on shift"
  );
  check(textWrites === 1, "unchanged CSS does not rewrite textContent");

  // Third update(false) with NO scroll shift does NOT call scrollTo
  scrollShift = 0;
  tr.update(false);
  check(scrollToCalls.length === 1, "no scroll shift -> no scrollTo call");

  // Non-numeric padding values fallback to 0; editing=false omits padding-bottom; bottom=0 omits padding-bottom
  padTop = "auto";
  scrollPadTop = "auto";
  padBottom = "auto";
  editingAttr = false;
  tr.update(false);
  check(
    textVal === "html { padding-top: 56px !important; scroll-padding-top: 56px !important; }",
    "editing=false omits padding-bottom and NaN padding falls back to 0"
  );

  editingAttr = true;
  tr.bottom = 0;
  tr.update(false);
  check(
    textVal === "html { padding-top: 56px !important; scroll-padding-top: 56px !important; }",
    "bottom=0 omits padding-bottom even when editing"
  );

  // Reconnect when disconnected (to documentElement when head is null!)
  tr.bottom = 200;
  styleConnected = false;
  hasHead = false;
  tr.update(false);
  check(
    appendedToRoot.length === 1 && textVal.includes("padding-bottom: 200px !important;"),
    "disconnected style re-appends to documentElement when head=null"
  );

  // Insets mode (update(true)): writes all 4 vars, skips redundant write, reconnects when disconnected
  tr.inset = { top: 10, right: 20, bottom: 30, left: 40 };
  styleConnected = false;
  hasHead = true;
  const writesBeforeInset = textWrites;
  check(tr.update(true) === "whole", "update(true) returns whole");
  check(
    textVal === "html { --erga-inset-top: 10px; --erga-inset-right: 20px; --erga-inset-bottom: 30px; --erga-inset-left: 40px; }",
    "insets CSS includes all 4 edges"
  );
  check(appendedToHead.length === 2, "insets mode reconnects style to head");
  styleConnected = true;
  tr.update(true);
  check(textWrites === writesBeforeInset + 1, "unchanged insets CSS does not rewrite textContent");
  check(appendedToHead.length === 2, "connected style is not re-appended in insets mode");

  // Seat === "below" clears style textContent
  scrollHeight = 600;
  const origBody = fakeDoc.body;
  (fakeDoc as unknown as { body: { getBoundingClientRect: () => { height: number } } }).body = {
    getBoundingClientRect: () => ({ height: 600 }),
  };
  check(tr.update(false) === "below" && textVal === "", "below seat clears style rule");
  (fakeDoc as unknown as { body: unknown }).body = origBody;

  // Initial topRoom creation when head is null appends to documentElement
  hasHead = false;
  const rootBefore = appendedToRoot.length;
  topRoom(fakeDoc);
  check(appendedToRoot.length === rootBefore + 1, "topRoom constructor falls back to documentElement when head=null");
}

function checkViewportBoundaries(): void {
  // Non-finite checks on each individual field
  for (const bad of [
    { innerHeight: Number.NaN, vvHeight: 500, vvOffsetTop: 0, vvScale: 1 },
    { innerHeight: 700, vvHeight: Number.POSITIVE_INFINITY, vvOffsetTop: 0, vvScale: 1 },
    { innerHeight: 700, vvHeight: 500, vvOffsetTop: Number.NaN, vvScale: 1 },
    { innerHeight: 700, vvHeight: 500, vvOffsetTop: 0, vvScale: Number.NaN },
    { innerHeight: 700, vvHeight: 500, vvOffsetTop: 0, vvScale: 1.011 },
  ]) {
    const v = viewportVars(bad);
    check(v.vvTop === 0 && v.kb === 0 && !v.kbOpen, `invalid/zoomed viewportVars must zero: ${JSON.stringify(bad)}`);
  }

  // Exact boundaries: vvScale === 1.01, kbOpen at 80 vs 81, kb clamping & rounding, kbOpen independent of offsetTop
  const vAt80 = viewportVars({ innerHeight: 700, vvHeight: 620, vvOffsetTop: -10, vvScale: 1.01 });
  check(vAt80.vvTop === 0 && vAt80.kb === 80 && !vAt80.kbOpen, "innerHeight - vvHeight === 80 -> kbOpen false, negative offsetTop clamped");
  const vAt81 = viewportVars({ innerHeight: 700, vvHeight: 619, vvOffsetTop: 0, vvScale: 1.01 });
  check(vAt81.kb === 81 && vAt81.kbOpen, "innerHeight - vvHeight === 81 -> kbOpen true at scale 1.01");
  const vFrac = viewportVars({ innerHeight: 700, vvHeight: 500.4, vvOffsetTop: 10.6, vvScale: 1 });
  check(vFrac.vvTop === 11 && vFrac.kb === 189 && vFrac.kbOpen, "fractional rounding uses unrounded offsetTop for kb");
  const vOverPan = viewportVars({ innerHeight: 700, vvHeight: 610, vvOffsetTop: 120, vvScale: 1 });
  check(
    vOverPan.vvTop === 120 && vOverPan.kb === 0 && vOverPan.kbOpen,
    "kb clamps to 0 while kbOpen still checks innerHeight - vvHeight > 80"
  );

  // watchViewport(): missing visualViewport, init sync, resize/scroll listeners, idempotence
  const g = globalThis as Record<string, unknown>;
  const origWin = g.window;
  const origDoc = g.document;
  try {
    // Missing visualViewport: no-op, does not mark watched
    const noVvWin: Record<string, unknown> = { innerHeight: 700 };
    g.window = noVvWin;
    watchViewport();
    check(!noVvWin.__ergaViewportWatched, "watchViewport without visualViewport returns early");

    const props = new Map<string, string>();
    const classes = new Map<string, boolean>();
    const vvListeners = new Map<string, (() => void)[]>();
    const winListeners = new Map<string, (() => void)[]>();
    const vv = {
      height: 500,
      offsetTop: 12,
      scale: 1,
      addEventListener(type: string, fn: () => void) {
        vvListeners.set(type, [...(vvListeners.get(type) ?? []), fn]);
      },
    };
    const fakeWin: Record<string, unknown> = {
      innerHeight: 700,
      visualViewport: vv,
      addEventListener(type: string, fn: () => void) {
        winListeners.set(type, [...(winListeners.get(type) ?? []), fn]);
      },
    };
    g.window = fakeWin;
    g.document = {
      documentElement: {
        style: { setProperty: (k: string, v: string) => void props.set(k, v) },
        classList: { toggle: (c: string, force: boolean) => void classes.set(c, force) },
      },
    };

    watchViewport();
    check(fakeWin.__ergaViewportWatched === true, "watchViewport marks window watched");
    check(
      props.get("--vv-top") === "12px" && props.get("--kb") === "188px" && classes.get("kb-open") === true,
      "initial sync sets vars & kb-open"
    );
    check(
      (vvListeners.get("resize")?.length ?? 0) === 1 &&
        (vvListeners.get("scroll")?.length ?? 0) === 1 &&
        (winListeners.get("resize")?.length ?? 0) === 1,
      "registers all 3 listeners"
    );

    // Calling watchViewport again is idempotent (no duplicate listeners)
    watchViewport();
    check(
      (vvListeners.get("resize")?.length ?? 0) === 1 && (winListeners.get("resize")?.length ?? 0) === 1,
      "second watchViewport call is idempotent"
    );

    // Trigger each listener and verify sync updates
    vv.offsetTop = 25;
    vvListeners.get("scroll")![0]!();
    check(props.get("--vv-top") === "25px" && props.get("--kb") === "175px", "vv scroll listener updates vars");

    vv.height = 680;
    vv.offsetTop = 0;
    vvListeners.get("resize")![0]!();
    check(
      props.get("--vv-top") === "0px" && props.get("--kb") === "20px" && classes.get("kb-open") === false,
      "vv resize listener closes kb-open"
    );

    fakeWin.innerHeight = 800;
    winListeners.get("resize")![0]!();
    check(props.get("--kb") === "120px" && classes.get("kb-open") === true, "window resize listener re-opens kb-open");
  } finally {
    g.window = origWin;
    g.document = origDoc;
  }
}

// ============================================================================
// 2. Zoom state machine & gestures boundaries
// ============================================================================

export function checkZoomBoundaries(): void {
  check(MIN_ZOOM === 0.5 && MAX_ZOOM === 2 && REST_MS === 160, "zoom constants");

  // clampZoom & stepZoom exact steps + 0.001 epsilon boundaries
  check(
    clampZoom(0.49) === 0.5 && clampZoom(2.01) === 2 && clampZoom(Number.POSITIVE_INFINITY) === 1 && clampZoom(Number.NaN) === 1,
    "clampZoom bounds"
  );
  const steps = [0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2];
  for (let i = 0; i < steps.length - 1; i++) {
    check(stepZoom(steps[i]!, 1) === steps[i + 1], `stepZoom(${steps[i]}, 1)`);
    check(stepZoom(steps[i + 1]!, -1) === steps[i], `stepZoom(${steps[i + 1]}, -1)`);
  }
  check(stepZoom(2, 1) === 2 && stepZoom(0.5, -1) === 0.5, "stepZoom extremes");
  check(stepZoom(1 - 0.0005, 1) === 1.1 && stepZoom(1 - 0.002, 1) === 1, "stepZoom +0.001 epsilon");
  check(stepZoom(1 + 0.0005, -1) === 0.9 && stepZoom(1 + 0.002, -1) === 1, "stepZoom -0.001 epsilon");

  // zoomKey: Mac vs non-Mac modifier isolation
  check(zoomKey({ key: "=", metaKey: false, ctrlKey: true, altKey: false }, true) === null, "Mac ignores ctrl-only");
  check(zoomKey({ key: "=", metaKey: true, ctrlKey: false, altKey: false }, false) === null, "non-Mac ignores meta-only");
  check(zoomKey({ key: "0", metaKey: false, ctrlKey: true, altKey: false }, false) === "reset", "non-Mac ctrl+0 resets");

  // wheelZoom exact boundaries: deltaMode, integer |deltaY| === 50 vs 49, clamping +/-50 on fractional
  check(wheelZoom({ deltaY: 0, deltaMode: 0 }) === null, "wheelZoom 0 -> null");
  check((wheelZoom({ deltaY: 1, deltaMode: 1 }) as { step: number }).step === -1, "wheelZoom line mode +1 -> step -1");
  check((wheelZoom({ deltaY: -1, deltaMode: 2 }) as { step: number }).step === 1, "wheelZoom page mode -1 -> step +1");
  check((wheelZoom({ deltaY: 50, deltaMode: 0 }) as { step: number }).step === -1, "wheelZoom int 50 -> step -1");
  check((wheelZoom({ deltaY: -50, deltaMode: 0 }) as { step: number }).step === 1, "wheelZoom int -50 -> step +1");
  check(near((wheelZoom({ deltaY: 49, deltaMode: 0 }) as { by: number }).by, Math.exp(-0.49)), "wheelZoom int 49 -> pinch factor");
  check(near((wheelZoom({ deltaY: -49, deltaMode: 0 }) as { by: number }).by, Math.exp(0.49)), "wheelZoom int -49 -> pinch factor");
  check(near((wheelZoom({ deltaY: 60.5, deltaMode: 0 }) as { by: number }).by, Math.exp(-0.5)), "wheelZoom fractional >50 clamped to 50");
  check(near((wheelZoom({ deltaY: -60.5, deltaMode: 0 }) as { by: number }).by, Math.exp(0.5)), "wheelZoom fractional <-50 clamped to -50");

  // applyZoom & zoomFactor
  check(applyZoom(2, { by: 2 }) === 2 && applyZoom(0.5, { by: 0.1 }) === 0.5 && near(applyZoom(1, { by: 1.5 }), 1.5), "applyZoom clamps");
  check(zoomFactor({ step: 1 }) === 1.25 && zoomFactor({ step: -1 }) === 0.8 && zoomFactor({ by: 1.3 }) === 1.3, "zoomFactor");

  // keepFor all 8 combinations
  for (const fits of [false, true]) {
    for (const editing of [false, true]) {
      for (const narrow of [false, true]) {
        const exp = fits ? "all" : editing && !narrow ? "width" : "none";
        check(keepFor({ fits, editing, narrow }) === exp, `keepFor(${fits},${editing},${narrow})`);
      }
    }
  }

  // layOf across still & pinching for all keeps
  check(
    layOf({ phase: "still", keep: "all", level: 1.5, x: 0, y: 0 }).w === 1 &&
      layOf({ phase: "still", keep: "all", level: 1.5, x: 0, y: 0 }).h === 1,
    "layOf all"
  );
  check(
    layOf({ phase: "still", keep: "width", level: 1.5, x: 0, y: 0 }).w === 1 &&
      layOf({ phase: "still", keep: "width", level: 1.5, x: 0, y: 0 }).h === 1.5,
    "layOf width"
  );
  check(
    layOf({ phase: "pinching", keep: "none", level: 1.8, lay: 1.2, x: 0, y: 0, at: { x: 0, y: 0 } }).w === 1.2,
    "layOf pinching uses lay"
  );

  // zoomStep edge transitions: pinching at MAX_ZOOM + step settles; step at MAX_ZOOM while still is no-op; zoom from non-zero s.x/s.y
  const stillMax: Zoom = { phase: "still", keep: "width", level: 2, x: -100, y: 0 };
  const stepStillMax = zoomStep(stillMax, { type: "zoom", by: { step: 1 }, at: null, w: 1000, h: 800 });
  check(stepStillMax.state === stillMax && stepStillMax.effects.length === 0, "step at MAX_ZOOM while still is no-op");

  const nonzeroStart: Zoom = { phase: "still", keep: "all", level: 1.5, x: -50, y: -30 };
  const zoomNonZero = zoomStep(nonzeroStart, { type: "zoom", by: { by: 1.2 }, at: { x: 200, y: 100 }, w: 1000, h: 800 });
  // k = 1.8 / 1.5 = 1.2 -> x = 200 - (200 - (-50))*1.2 = -100, y = 100 - (100 - (-30))*1.2 = -56
  check(
    zoomNonZero.state.phase === "pinching" && near(zoomNonZero.state.x, -100) && near(zoomNonZero.state.y, -56),
    "zoom from non-zero s.x/s.y preserves exact focal point"
  );

  // to() from non-zero s.x/s.y in keep=all verifies exact h/2 - (h/2 - s.y)*k centering
  const toFromNonZero = zoomStep({ phase: "still", keep: "all", level: 2, x: -100, y: -120 }, { type: "to", level: 1.5, w: 1000, h: 800 });
  // k = 0.75 -> x = 500 - 600*0.75 = 50 -> clamped 0; y = 400 - 520*0.75 = 10 -> clamped 0; now test zoom IN from level 1.5 -> 2:
  check(toFromNonZero.state.level === 1.5 && toFromNonZero.state.x === 0 && toFromNonZero.state.y === 0, "to() zoom-out clamps cleanly");
  const toZoomInNonZero = zoomStep(
    { phase: "still", keep: "all", level: 1.5, x: -100, y: -120 },
    { type: "to", level: 2, w: 1000, h: 800 }
  );
  // k = 4/3 -> x = 500 - (500 - (-100))*4/3 = -300, y = 400 - (400 - (-120))*4/3 = -293.333...
  check(
    near(toZoomInNonZero.state.x, -300) && near(toZoomInNonZero.state.y, 400 - 520 * (4 / 3)),
    "to() zoom-in from non-zero s.x/s.y uses exact center-anchor formula"
  );

  const pinchMax: Zoom = { phase: "pinching", keep: "width", level: 2, lay: 1, x: -100, y: -50, at: { x: 200, y: 100 } };
  const stepAtMax = zoomStep(pinchMax, { type: "zoom", by: { step: 1 }, at: null, w: 1000, h: 800 });
  check(
    stepAtMax.state.phase === "still" && stepAtMax.effects.join(",") === "draw,save,say",
    "step at MAX_ZOOM while pinching settles to still"
  );
  const pinchSame = zoomStep(pinchMax, { type: "zoom", by: { by: 1 }, at: { x: 100, y: 100 }, w: 1000, h: 800 });
  check(pinchSame.state === pinchMax && pinchSame.effects.length === 0, "pinch with unchanged level is no-op");
  const toSamePinch = zoomStep(pinchMax, { type: "to", level: 2, w: 1000, h: 800 });
  check(
    toSamePinch.state.phase === "still" && toSamePinch.effects.join(",") === "draw,save",
    "to(same level) while pinching settles to still"
  );
  const toSameStill = zoomStep(toSamePinch.state, { type: "to", level: 2, w: 1000, h: 800 });
  check(toSameStill.state === toSamePinch.state && toSameStill.effects.length === 0, "to(same level) while still is no-op");

  const pinchAt1: Zoom = { phase: "pinching", keep: "none", level: 1, lay: 1.5, x: 10, y: 10, at: { x: 50, y: 50 } };
  const resetPinch1 = zoomStep(pinchAt1, { type: "reset" });
  check(
    resetPinch1.state.phase === "still" && resetPinch1.effects.join(",") === "draw,save,say",
    "reset while pinching at level=1 settles"
  );
  const resetStill1 = zoomStep(resetPinch1.state, { type: "reset" });
  check(resetStill1.state === resetPinch1.state && resetStill1.effects.length === 0, "reset while still at level=1 is no-op");

  // rest SNAP boundary (< 0.04 snaps to 1; >= 0.04 keeps level)
  const restSnapHigh = zoomStep(
    { phase: "pinching", keep: "none", level: 1.039, lay: 1, x: 0, y: 0, at: { x: 0, y: 0 } },
    { type: "rest", w: 1000, h: 800 }
  );
  check(restSnapHigh.state.level === 1 && restSnapHigh.effects.join(",") === "draw,save", "rest within +SNAP snaps to 1");
  const restSnapLow = zoomStep(
    { phase: "pinching", keep: "none", level: 0.961, lay: 1, x: 0, y: 0, at: { x: 0, y: 0 } },
    { type: "rest", w: 1000, h: 800 }
  );
  check(restSnapLow.state.level === 1, "rest within -SNAP snaps to 1");
  const restNoSnap = zoomStep(
    { phase: "pinching", keep: "none", level: 1.04, lay: 1, x: 0, y: 0, at: { x: 0, y: 0 } },
    { type: "rest", w: 1000, h: 800 }
  );
  check(restNoSnap.state.level === 1.04, "rest at exact SNAP (1.04) does NOT snap");
  const restStill = zoomStep(restNoSnap.state, { type: "rest", w: 1000, h: 800 });
  check(restStill.state === restNoSnap.state && restStill.effects.length === 0, "rest while still is no-op");

  // pan edge cases: keep=none ignored, pinching ignored, clamping at boundary returns no-op; Infinity/negative/NaN w/h & NaN s.x/s.y sanitized
  const panKeepNone = zoomStep({ phase: "still", keep: "none", level: 1.5, x: 0, y: 0 }, { type: "pan", dx: 20, dy: 20, w: 1000, h: 800 });
  check(panKeepNone.effects.length === 0 && panKeepNone.state.x === 0, "pan in keep=none is no-op");
  const panPinching = zoomStep(pinchMax, { type: "pan", dx: 20, dy: 20, w: 1000, h: 800 });
  check(panPinching.state === pinchMax && panPinching.effects.length === 0, "pan while pinching is no-op");
  const stillAllZoomOut: Zoom = { phase: "still", keep: "all", level: 0.5, x: 250, y: 200 };
  const panZoomOut = zoomStep(stillAllZoomOut, { type: "pan", dx: 50, dy: 50, w: 1000, h: 800 });
  check(panZoomOut.state === stillAllZoomOut && panZoomOut.effects.length === 0, "pan when level < 1 stays centered (no-op)");
  const stillAllZoomIn: Zoom = { phase: "still", keep: "all", level: 1.5, x: 0, y: 0 };
  const panPast0 = zoomStep(stillAllZoomIn, { type: "pan", dx: -10, dy: -10, w: 1000, h: 800 });
  check(panPast0.state === stillAllZoomIn && panPast0.effects.length === 0, "pan past 0 clamps to 0 (no-op)");
  const panIn = zoomStep(stillAllZoomIn, { type: "pan", dx: 100, dy: 80, w: 1000, h: 800 });
  check(panIn.state.x === -100 && panIn.state.y === -80 && panIn.effects.join(",") === "draw", "pan moves x and y in keep=all");
  const panNonFiniteSize = zoomStep(stillAllZoomIn, { type: "pan", dx: 10, dy: 10, w: Number.NaN, h: -5 });
  check(panNonFiniteSize.state.x === 0 && panNonFiniteSize.state.y === 0, "pan with non-finite/negative size clamps to 0");
  const panInfSize = zoomStep(stillAllZoomIn, {
    type: "pan",
    dx: 20,
    dy: 20,
    w: Number.POSITIVE_INFINITY,
    h: Number.POSITIVE_INFINITY,
  });
  check(panInfSize.state.x === 0 && panInfSize.state.y === 0, "pan with Infinity size clamps to 0 (not Infinity)");
  const panNanState = zoomStep(
    { phase: "still", keep: "all", level: 1.5, x: Number.NaN, y: Number.NaN },
    { type: "pan", dx: 0, dy: 0, w: 1000, h: 800 }
  );
  check(panNanState.state.x === 0 && panNanState.state.y === 0, "still() sanitizes NaN x/y to 0");
  // keep & to with non-finite w/h
  const keepNaN = zoomStep(stillAllZoomIn, { type: "keep", keep: "width", w: Number.NaN, h: Number.NaN });
  check(keepNaN.state.x === 0 && keepNaN.state.y === 0 && keepNaN.effects.join(",") === "draw", "keep with NaN w/h stays finite 0");
  const keepSame = zoomStep(keepNaN.state, { type: "keep", keep: "width", w: 1000, h: 800 });
  check(keepSame.state === keepNaN.state && keepSame.effects.length === 0, "same keep is no-op");
  const toNaNSize = zoomStep(
    { phase: "still", keep: "all", level: 1, x: 0, y: 0 },
    { type: "to", level: 1.5, w: Number.NaN, h: Number.NaN }
  );
  check(toNaNSize.state.x === 0 && toNaNSize.state.y === 0, "to with NaN w/h stays finite 0");
  const zoomNaNAt = zoomStep(
    { phase: "still", keep: "all", level: 1, x: 0, y: 0 },
    { type: "zoom", by: { by: 1.2 }, at: { x: Number.NaN, y: Number.NaN }, w: 1000, h: 800 }
  );
  check(
    zoomNaNAt.state.phase === "pinching" && zoomNaNAt.state.at.x === 500 && zoomNaNAt.state.at.y === 400,
    "zoom with NaN at falls back to center"
  );
  const zoomNaNH = zoomStep(
    { phase: "still", keep: "all", level: 1, x: 0, y: 0 },
    { type: "zoom", by: { by: 1.2 }, at: null, w: Number.NaN, h: Number.NaN }
  );
  check(zoomNaNH.state.phase === "pinching" && zoomNaNH.state.at.x === 0 && zoomNaNH.state.at.y === 0, "zoom with NaN w/h falls back to 0");

  // zoomAim exact formulas & all null exits (use sNone2 where lay={2,2} != sAll2 lay={1,1} so keep=='all' guards are exercised!)
  const sNone1: Zoom = { phase: "still", keep: "none", level: 1, x: 0, y: 0 };
  const sNone2: Zoom = { phase: "still", keep: "none", level: 2, x: 0, y: 0 };
  const sAll2: Zoom = { phase: "still", keep: "all", level: 2, x: 0, y: 0 };
  check(zoomAim(sNone1, sNone1, 1000, 800) === null, "zoomAim same layout -> null");
  check(zoomAim(sNone2, sAll2, 1000, 800) === null, "zoomAim next.keep=all -> null even when lay differs");
  check(zoomAim(sAll2, sNone2, 1000, 800) === null, "zoomAim s.keep=all -> null even when lay differs");
  const aimStill = zoomAim(sNone1, sNone2, 1000, 800)!;
  check(
    aimStill.x === 500 && aimStill.y === 400 && aimStill.to === 200 && aimStill.w === 500 && aimStill.top === true,
    "zoomAim still exact"
  );
  const aimPinch = zoomAim(
    { phase: "pinching", keep: "none", level: 2, lay: 1, x: -100, y: -40, at: { x: 300, y: 200 } },
    sNone2,
    1000,
    800
  )!;
  check(
    aimPinch.x === 200 && aimPinch.y === 120 && aimPinch.to === 100 && aimPinch.w === 500 && aimPinch.top === false,
    "zoomAim pinching exact"
  );

  // catchZoomGestures: options, wheel guards, when(), Safari gesture lifecycle, maxTouchPoints/missing GestureEvent, stop()
  const g = globalThis as Record<string, unknown>;
  const origNav = g.navigator;
  try {
    // 1. Touch device or no GestureEvent -> only wheel registered
    const makeFakeWin = (withGesture: boolean) => {
      const listeners = new Map<string, { fn: (e: unknown) => void; opts?: unknown }[]>();
      const win: Record<string, unknown> = {
        addEventListener(type: string, fn: (e: unknown) => void, opts?: unknown) {
          listeners.set(type, [...(listeners.get(type) ?? []), { fn, opts }]);
        },
        removeEventListener(type: string, fn: (e: unknown) => void) {
          listeners.set(
            type,
            (listeners.get(type) ?? []).filter((x) => x.fn !== fn)
          );
        },
      };
      if (withGesture) win.GestureEvent = function GestureEvent() {};
      return { win: win as unknown as Window, listeners };
    };

    g.navigator = { maxTouchPoints: 2 };
    const touchEnv = makeFakeWin(true);
    const stopTouch = catchZoomGestures(touchEnv.win, () => {});
    check(
      !touchEnv.listeners.has("gesturestart") && (touchEnv.listeners.get("wheel")?.length ?? 0) === 1,
      "maxTouchPoints>0 skips gesture listeners"
    );
    check(
      (touchEnv.listeners.get("wheel")![0]!.opts as { passive?: boolean })?.passive === false,
      "wheel listener uses { passive: false }"
    );
    stopTouch();
    check((touchEnv.listeners.get("wheel")?.length ?? 0) === 0, "stop() removes wheel listener");

    g.navigator = { maxTouchPoints: 0 };
    const noGestEnv = makeFakeWin(false);
    const stopNoGest = catchZoomGestures(noGestEnv.win, () => {});
    check(!noGestEnv.listeners.has("gesturestart"), "missing GestureEvent skips gesture listeners");
    stopNoGest();

    // 2. Full desktop Safari: wheel guards + when() predicate + consecutive gesturechange scale/last + gesturestart reset + stop()
    const env = makeFakeWin(true);
    let allow = true;
    const seenWhen: unknown[] = [];
    const sent: { zoom: unknown; clientX: number; clientY: number }[] = [];
    const stop = catchZoomGestures(
      env.win,
      (zoom, at) => sent.push({ zoom, clientX: at.clientX, clientY: at.clientY }),
      (z) => {
        seenWhen.push(z);
        return allow;
      }
    );
    const fire = (type: string, ev: Record<string, unknown>) => {
      let prevented = false;
      const obj = {
        defaultPrevented: false,
        cancelable: true,
        clientX: 0,
        clientY: 0,
        preventDefault() {
          prevented = true;
        },
        ...ev,
      };
      for (const l of env.listeners.get(type) ?? []) l.fn(obj);
      return prevented;
    };

    // Wheel ignored cases (no preventDefault, no to())
    check(!fire("wheel", { ctrlKey: false, deltaY: -100, deltaMode: 0 }), "wheel without ctrlKey ignored");
    check(!fire("wheel", { ctrlKey: true, defaultPrevented: true, deltaY: -100, deltaMode: 0 }), "defaultPrevented wheel ignored");
    check(!fire("wheel", { ctrlKey: true, cancelable: false, deltaY: -100, deltaMode: 0 }), "non-cancelable wheel ignored");
    allow = false;
    check(!fire("wheel", { ctrlKey: true, deltaY: -100, deltaMode: 0 }), "wheel blocked by when() does not preventDefault");
    allow = true;
    check(sent.length === 0, "no zoom sent for ignored wheels");

    // Wheel with deltaY=0 calls preventDefault when allowed, does NOT call to()
    check(fire("wheel", { ctrlKey: true, deltaY: 0, deltaMode: 0 }), "ctrl+wheel deltaY=0 still calls preventDefault");
    check(sent.length === 0 && seenWhen[seenWhen.length - 1] === null, "deltaY=0 passes null to when() and does not call to()");

    // Valid ctrl+wheel calls preventDefault & to() with clientX/clientY
    check(fire("wheel", { ctrlKey: true, deltaY: -100, deltaMode: 0, clientX: 42, clientY: 99 }), "valid ctrl+wheel prevents default");
    check(sent.length === 1 && sent[0]!.clientX === 42 && sent[0]!.clientY === 99, "ctrl+wheel forwards coordinates");

    // Gesture guards: defaultPrevented & when() === false
    check(!fire("gesturestart", { defaultPrevented: true }), "defaultPrevented gesturestart ignored");
    check(!fire("gesturechange", { defaultPrevented: true, scale: 1.5 }), "defaultPrevented gesturechange ignored");
    check(!fire("gestureend", { defaultPrevented: true }), "defaultPrevented gestureend ignored");
    allow = false;
    check(!fire("gesturestart", {}), "when=false gesturestart ignored");
    check(!fire("gesturechange", { scale: 1.5 }), "when=false gesturechange ignored");
    check(!fire("gestureend", {}), "when=false gestureend ignored");
    allow = true;

    // Consecutive gesturechange computes scale / last, defaults missing clientX/clientY to 0, ignores invalid scales, gesturestart resets last=1
    check(fire("gesturestart", {}), "gesturestart prevents default");
    check(fire("gesturechange", { scale: Number.POSITIVE_INFINITY }), "Infinity scale prevents default without sending");
    check(sent.length === 1, "Infinity scale does not call to()");
    check(fire("gesturechange", { scale: 1.5, clientX: 10, clientY: 20 }), "first gesturechange");
    check(fire("gesturechange", { scale: 3.0, clientX: undefined, clientY: undefined }), "second gesturechange divides by last");
    check(fire("gestureend", {}), "gestureend prevents default");
    check(sent.length === 3, "two valid gesturechanges sent");
    check(
      near((sent[1]!.zoom as { by: number }).by, 1.5) && sent[1]!.clientX === 10 && sent[1]!.clientY === 20,
      "first gesturechange ratio & coords"
    );
    check(
      near((sent[2]!.zoom as { by: number }).by, 2.0) && sent[2]!.clientX === 0 && sent[2]!.clientY === 0,
      "second gesturechange ratio 3/1.5=2 & default 0 coords"
    );

    // New gesturestart resets last back to 1
    fire("gesturestart", {});
    fire("gesturechange", { scale: 1.25 });
    check(near((sent[3]!.zoom as { by: number }).by, 1.25), "second gesturestart resets last=1");

    // stop() removes all 4 listeners cleanly
    stop();
    check(
      !fire("wheel", { ctrlKey: true, deltaY: -100, deltaMode: 0 }) && !fire("gesturechange", { scale: 2 }),
      "stop() removes all listeners"
    );
    check(sent.length === 4, "no events delivered after stop()");
  } finally {
    g.navigator = origNav;
  }
}
