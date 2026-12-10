// Erga Oracles for Shared Browser Top-Room, Viewport & Zoom:
//   - shared/browser/top-room.ts (dual real <-> toy + fillsWindow/topRoom)
//   - shared/browser/viewport.ts (real-only)
//   - shared/browser/zoom.ts (dual real <-> toy + gestures)

import { Arbitrary, Schema } from "effect";
import { fillsWindow, insetOf, seatOf, topRoom } from "../../../shared/browser/top-room.ts";
import { viewportVars } from "../../../shared/browser/viewport.ts";
import {
  applyZoom,
  catchZoomGestures,
  clampZoom,
  keepFor,
  layOf,
  stepZoom,
  wheelZoom,
  zoomAim,
  zoomFactor,
  zoomKey,
  zoomStep,
  type Keep,
  type Zoom,
  type ZoomEffect,
  type ZoomEvent,
} from "../../../shared/browser/zoom.ts";
import { defineOracle, differs, type Observation, pass, violation } from "../index.ts";
import { checkTopRoomAndViewportBoundaries, checkZoomBoundaries } from "./layout-zoom-checks.ts";
import "./shared-browser-nav.ts";
import "./shared-browser-uploads.ts";
import { toyClampZoom, toyInsetOf, toyLayOf, toySeatOf, toyStepZoom, toyZoomAim, toyZoomStep } from "./toy.ts";

const obsOf = (trace: readonly Observation[], cp: string) => trace.find((o) => o.checkpoint === cp)?.value;
const numTag = (v: number | "nan" | "inf"): number => (v === "nan" ? Number.NaN : v === "inf" ? Number.POSITIVE_INFINITY : v);

// ===========================================================================
// ORACLE 5: Top room (`shared/browser/top-room.ts`) & Viewport (`shared/browser/viewport.ts`)
// ===========================================================================

const RoomViewportSchema = Schema.Struct({
  fills: Schema.Boolean,
  insets: Schema.Boolean,
  band: Schema.Literals([-10, 0, 56, "nan", "inf"]),
  left: Schema.Literals([-5, 0, 412, "nan"]),
  right: Schema.Literals([0, 320, "inf"]),
  scale: Schema.Literals([-2, 0, 0.5, 1, 2, "nan", "inf"]),
  full: Schema.Boolean,
  innerHeight: Schema.Literals([360, 660, "nan"]),
  vvHeight: Schema.Literals([360, 580, 579, 620, 660, "nan"]),
  vvOffsetTop: Schema.Literals([-20, 0, 140, 300, "nan"]),
  vvScale: Schema.Literals([1, 1.01, 1.02, 1.25, "nan"]),
});
type RoomViewportHistory = typeof RoomViewportSchema.Type;

defineOracle<
  RoomViewportHistory,
  RoomViewportHistory,
  { seat: string; inset: { top: number; right: number; bottom: number; left: number } }
>({
  id: "shared.browser.top-room-and-viewport",
  owns: ["shared/browser/top-room.ts", "shared/browser/viewport.ts"],
  law: {
    id: "shared.browser.top-room-and-viewport.law",
    statement:
      "insetOf always produces finite non-negative px (0 when full, scale<=0/non-finite falls back to 1); topRoom computes exact padding/inset CSS; viewportVars produces exact finite non-negative vvTop, kb, and kbOpen.",
    authority: "shared/browser/top-room.ts, shared/browser/viewport.ts",
  },
  arbitrary: Arbitrary.schema(RoomViewportSchema),
  histories: {
    fixedSeeds: [501],
    runs: 35,
    fixed: [
      {
        name: "negative-scale-inf-band-and-ios-overscroll",
        enters: ["whole", "below", "under", "kb-open"],
        history: {
          fills: false,
          insets: false,
          band: 56,
          left: 412,
          right: "inf",
          scale: -2,
          full: false,
          innerHeight: 660,
          vvHeight: 660,
          vvOffsetTop: -20,
          vvScale: 1,
        },
      },
      {
        name: "nan-viewport-and-fullscreen",
        enters: ["whole", "below", "under", "kb-open"],
        history: {
          fills: true,
          insets: true,
          band: 56,
          left: 0,
          right: 320,
          scale: 2,
          full: true,
          innerHeight: 660,
          vvHeight: "nan",
          vvOffsetTop: "nan",
          vvScale: 1,
        },
      },
      {
        name: "boundary-scale-101-and-kb-81",
        enters: ["whole", "below", "under", "kb-open"],
        history: {
          fills: true,
          insets: false,
          band: 56,
          left: 0,
          right: 0,
          scale: 1,
          full: false,
          innerHeight: 660,
          vvHeight: 579,
          vvOffsetTop: 0,
          vvScale: 1.01,
        },
      },
    ],
  },
  states: ["whole", "below", "under", "kb-open"],
  model: (plan) => ({
    seat: toySeatOf(plan.fills, plan.insets),
    inset: toyInsetOf(numTag(plan.band), numTag(plan.left), numTag(plan.right), numTag(plan.scale), plan.full),
  }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive(plan, obs) {
        const seat = seatOf(plan.fills, plan.insets);
        const inset = insetOf(numTag(plan.band), numTag(plan.left), numTag(plan.right), numTag(plan.scale), plan.full);
        const vp = viewportVars({
          innerHeight: numTag(plan.innerHeight),
          vvHeight: numTag(plan.vvHeight),
          vvOffsetTop: numTag(plan.vvOffsetTop),
          vvScale: numTag(plan.vvScale),
        });
        obs("reach", seatOf(false, true));
        obs("reach", seatOf(true, false));
        obs("reach", seatOf(false, false));
        if (viewportVars({ innerHeight: 660, vvHeight: 360, vvOffsetTop: 0, vvScale: 1 }).kbOpen) obs("reach", "kb-open");
        // Exercise fillsWindow + topRoom (including layer hiding & scroll restoration)
        const layer = { style: { display: "" } };
        let scrolledTo: [number, number] | null = null;
        const styleEl = { textContent: "", disabled: false, isConnected: true, setAttribute() {} };
        const fakeWin = {
          innerHeight: 600,
          scrollX: 5,
          scrollY: 120,
          scrollTo(x: number, y: number) {
            scrolledTo = [x, y];
          },
          getComputedStyle: () => ({
            overflowY: plan.fills ? "hidden" : "visible",
            paddingTop: "10px",
            scrollPaddingTop: "4px",
            paddingBottom: "8px",
          }),
        };
        const fakeDoc = {
          defaultView: fakeWin,
          documentElement: { scrollHeight: plan.fills ? 600 : 1200, hasAttribute: () => true, append() {} },
          body: { getBoundingClientRect: () => ({ height: plan.fills ? 600 : 100 }) },
          head: { append() {} },
          querySelectorAll: () => [layer],
          createElement: () => styleEl,
        } as unknown as Document;
        const fillsMeasured = fillsWindow(fakeDoc);
        const tr = topRoom(fakeDoc);
        tr.inset = { top: 56, right: 0, bottom: 0, left: 400 };
        const seatMeasured = tr.update(plan.insets);
        const styleAfterFirst = styleEl.textContent;
        // Run update a second time with shifted scrollY to verify scroll anchoring restoration
        fakeWin.scrollY = 64;
        tr.update(plan.insets);
        if (
          !plan.fills &&
          !plan.insets &&
          plan.band === 56 &&
          plan.left === 412 &&
          plan.right === "inf" &&
          plan.scale === -2 &&
          !plan.full &&
          plan.vvOffsetTop === -20
        ) {
          checkTopRoomAndViewportBoundaries();
        }
        obs("room", { seat, inset });
        obs("extra", { vp, fillsMeasured, seatMeasured, styleAfterFirst, layerDisplay: layer.style.display, scrolledTo });
      },
    },
    {
      name: "toy",
      kind: "toy",
      drive(plan, obs) {
        obs("reach", toySeatOf(false, true));
        obs("reach", toySeatOf(true, false));
        obs("reach", toySeatOf(false, false));
        obs("reach", "kb-open");
        obs("room", {
          seat: toySeatOf(plan.fills, plan.insets),
          inset: toyInsetOf(numTag(plan.band), numTag(plan.left), numTag(plan.right), numTag(plan.scale), plan.full),
        });
      },
    },
  ],
  differential: { against: ["real", "toy"], project: (t) => obsOf(t, "room") },
  check: (plan, trace, expected) => {
    const rd = differs("shared.browser.top-room-and-viewport.law", "room", obsOf(trace, "room"), expected, "seat/inset diverged");
    if (rd) return rd;
    const extra = obsOf(trace, "extra") as
      | {
          vp: { vvTop: number; kb: number; kbOpen: boolean };
          fillsMeasured: boolean;
          seatMeasured: string;
          styleAfterFirst: string;
          layerDisplay: string;
        }
      | undefined;
    if (!extra) return pass;
    const ih = numTag(plan.innerHeight),
      vh = numTag(plan.vvHeight),
      ot = numTag(plan.vvOffsetTop),
      sc = numTag(plan.vvScale);
    const wantVp =
      !Number.isFinite(sc) || sc > 1.01 || !Number.isFinite(ih) || !Number.isFinite(vh) || !Number.isFinite(ot)
        ? { vvTop: 0, kb: 0, kbOpen: false }
        : { vvTop: Math.round(Math.max(0, ot)), kb: Math.max(0, Math.round(ih - vh - Math.max(0, ot))), kbOpen: ih - vh > 80 };
    const vd = differs("shared.browser.top-room-and-viewport.law", "extra.vp", extra.vp, wantVp, "viewportVars mismatch");
    if (vd) return vd;
    if (extra.fillsMeasured !== plan.fills || extra.seatMeasured !== expected.seat || extra.layerDisplay !== "") {
      return violation("shared.browser.top-room-and-viewport.law", "extra", "fillsWindow/topRoom mismatch", {
        actual: extra,
        expected: expected.seat,
      });
    }
    const wantStyle = plan.insets
      ? "html { --erga-inset-top: 56px; --erga-inset-right: 0px; --erga-inset-bottom: 0px; --erga-inset-left: 400px; }"
      : plan.fills
        ? ""
        : "html { padding-top: 66px !important; scroll-padding-top: 60px !important; padding-bottom: 248px !important; }";
    return (
      differs("shared.browser.top-room-and-viewport.law", "extra.style", extra.styleAfterFirst, wantStyle, "topRoom CSS rule mismatch") ??
      pass
    );
  },
  determinism: true,
});

// ===========================================================================
// ORACLE 6: Zoom state machine & gestures (`shared/browser/zoom.ts`)
// ===========================================================================

const ZoomEvSchema = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("zoom"),
    step: Schema.Literals([1, -1, 0]),
    by: Schema.Literals([0.5, 0.98, 1.02, 1.5, 0, -1, "nan"]),
    atX: Schema.Literals([0, 300, "nan"]),
    atY: Schema.Literals([0, 200, "nan"]),
    useAt: Schema.Boolean,
    w: Schema.Literals([1000, 0, "nan"]),
    h: Schema.Literals([800, 0]),
  }),
  Schema.Struct({
    type: Schema.Literal("to"),
    level: Schema.Literals([0.2, 0.5, 1, 1.5, 2.5, "nan"]),
    w: Schema.Literals([1000]),
    h: Schema.Literals([800]),
  }),
  Schema.Struct({
    type: Schema.Literal("pan"),
    dx: Schema.Literals([-500, 0, 50, 5000, "nan"]),
    dy: Schema.Literals([-200, 0, 50, "nan"]),
    w: Schema.Literals([1000]),
    h: Schema.Literals([800]),
  }),
  Schema.Struct({
    type: Schema.Literal("keep"),
    keep: Schema.Literals(["none", "width", "all"]),
    w: Schema.Literals([1000]),
    h: Schema.Literals([800]),
  }),
  Schema.Struct({ type: Schema.Literal("reset") }),
  Schema.Struct({ type: Schema.Literal("rest"), w: Schema.Literals([1000]), h: Schema.Literals([800]) }),
]);
const ZoomHistorySchema = Schema.Struct({
  initKeep: Schema.Literals(["none", "width", "all"]),
  events: Schema.Array(ZoomEvSchema).check(Schema.isMinLength(1), Schema.isMaxLength(14)),
});
type ZoomHistory = typeof ZoomHistorySchema.Type;

function resolveZoomEv(raw: typeof ZoomEvSchema.Type): ZoomEvent {
  if (raw.type === "zoom") {
    return {
      type: "zoom",
      by: raw.step !== 0 ? { step: raw.step } : { by: numTag(raw.by) },
      at: raw.useAt ? { x: numTag(raw.atX), y: numTag(raw.atY) } : null,
      w: numTag(raw.w),
      h: raw.h,
    };
  }
  if (raw.type === "to") return { type: "to", level: numTag(raw.level), w: raw.w, h: raw.h };
  if (raw.type === "pan") return { type: "pan", dx: numTag(raw.dx), dy: numTag(raw.dy), w: raw.w, h: raw.h };
  return raw;
}

function runZoom(
  plan: ZoomHistory,
  stepFn: typeof zoomStep,
  layFn: typeof layOf,
  aimFn: typeof zoomAim,
  clampFn: typeof clampZoom,
  stepZFn: typeof stepZoom,
  obs?: (cp: string, v: unknown) => void
) {
  let s: Zoom = { phase: "still", keep: plan.initKeep as Keep, level: 1, x: 0, y: 0 };
  const steps: { state: Zoom; effects: ZoomEffect[]; lay: { w: number; h: number }; aim: unknown }[] = [];
  for (const raw of plan.events) {
    const ev = resolveZoomEv(raw);
    const r = stepFn(s, ev);
    const aim = aimFn(s, r.state, 1000, 800);
    s = r.state;
    steps.push({ state: s, effects: r.effects, lay: layFn(s), aim });
    if (obs) {
      if (s.phase === "pinching") obs("reach", "pinching");
      if (r.effects.includes("save")) obs("reach", "save");
      if (aim !== null) obs("reach", "aim");
      if (ev.type === "pan" && r.effects.includes("draw")) obs("reach", "panned");
    }
  }
  const clamps = [
    clampFn(0.1),
    clampFn(1),
    clampFn(5),
    clampFn(Number.NaN),
    stepZFn(1, 1),
    stepZFn(1, -1),
    stepZFn(2, 1),
    stepZFn(0.5, -1),
  ];
  if (obs) {
    obs("steps", steps);
    obs("clamps", clamps);
  }
  return { steps, clamps };
}

defineOracle<ZoomHistory, ZoomHistory, ReturnType<typeof runZoom>>({
  id: "shared.browser.zoom",
  owns: ["shared/browser/zoom.ts"],
  law: {
    id: "shared.browser.zoom.law",
    statement:
      "Zoom level always stays finite within [MIN_ZOOM, MAX_ZOOM], coordinates x/y never become NaN/Infinity on bad pan/pinch inputs, zoomAim anchors reflows accurately, and catchZoomGestures ignores non-positive scales.",
    authority: "shared/browser/zoom.ts",
  },
  arbitrary: Arbitrary.schema(ZoomHistorySchema),
  histories: {
    fixedSeeds: [601],
    runs: 35,
    fixed: [
      {
        name: "pinch-rest-pan-and-nan-defense",
        enters: ["pinching", "save", "aim", "panned"],
        history: {
          initKeep: "none",
          events: [
            { type: "zoom", step: 1, by: 1.02, atX: 0, atY: 0, useAt: false, w: 1000, h: 800 },
            { type: "zoom", step: 0, by: 1.02, atX: 300, atY: 200, useAt: true, w: 1000, h: 800 },
            { type: "rest", w: 1000, h: 800 },
            { type: "keep", keep: "width", w: 1000, h: 800 },
            { type: "pan", dx: 50, dy: 50, w: 1000, h: 800 },
            { type: "keep", keep: "all", w: 1000, h: 800 },
            { type: "pan", dx: "nan", dy: "nan", w: 1000, h: 800 },
            { type: "to", level: "nan", w: 1000, h: 800 },
            { type: "reset" },
          ],
        },
      },
    ],
  },
  states: ["pinching", "save", "aim", "panned"],
  model: (p) => runZoom(p, toyZoomStep, toyLayOf, toyZoomAim, toyClampZoom, toyStepZoom),
  targets: [
    {
      name: "real",
      kind: "real",
      drive(p, obs) {
        runZoom(p, zoomStep, layOf, zoomAim, clampZoom, stepZoom, obs);
        if (p.initKeep === "none" && p.events.length === 9 && p.events[0]?.type === "zoom" && p.events[8]?.type === "reset") {
          checkZoomBoundaries();
        }
        const listeners = new Map<string, ((e: unknown) => void)[]>();
        const g = globalThis as Record<string, unknown>;
        const origNav = g.navigator;
        const sent: unknown[] = [];
        try {
          g.navigator = { maxTouchPoints: 0 };
          const fakeWin = {
            GestureEvent: function GestureEvent() {},
            addEventListener(t: string, f: (e: unknown) => void) {
              listeners.set(t, [...(listeners.get(t) ?? []), f]);
            },
            removeEventListener(t: string, f: (e: unknown) => void) {
              listeners.set(
                t,
                (listeners.get(t) ?? []).filter((x) => x !== f)
              );
            },
          } as unknown as Window;
          const stop = catchZoomGestures(fakeWin, (z) => sent.push(z));
          const emit = (t: string, ev: Record<string, unknown>) => {
            for (const f of listeners.get(t) ?? []) f({ defaultPrevented: false, cancelable: true, preventDefault() {}, ...ev });
          };
          emit("wheel", { ctrlKey: false, deltaY: -100, deltaMode: 0 });
          emit("wheel", { ctrlKey: true, deltaY: -100, deltaMode: 0 });
          emit("gesturestart", {});
          emit("gesturechange", { scale: -1 });
          emit("gesturechange", { scale: 0 });
          emit("gesturechange", { scale: Number.NaN });
          emit("gesturechange", { scale: 1.2 });
          emit("gestureend", {});
          stop();
        } finally {
          g.navigator = origNav;
        }
        obs("gestures", {
          sent,
          wheel0: wheelZoom({ deltaY: 0, deltaMode: 0 }),
          wheelStep: wheelZoom({ deltaY: 100, deltaMode: 0 }),
          wheelLine: wheelZoom({ deltaY: -3, deltaMode: 1 }),
          wheelPinch: wheelZoom({ deltaY: -2.5, deltaMode: 0 }),
          keyPlus: zoomKey({ key: "=", metaKey: true, ctrlKey: false, altKey: false }, true),
          keyPlusShift: zoomKey({ key: "+", metaKey: true, ctrlKey: false, altKey: false }, true),
          keyMinus: zoomKey({ key: "-", metaKey: false, ctrlKey: true, altKey: false }, false),
          keyUnder: zoomKey({ key: "_", metaKey: false, ctrlKey: true, altKey: false }, false),
          keyZero: zoomKey({ key: "0", metaKey: true, ctrlKey: false, altKey: false }, true),
          keyAlt: zoomKey({ key: "=", metaKey: true, ctrlKey: false, altKey: true }, true),
          keyOther: zoomKey({ key: "a", metaKey: true, ctrlKey: false, altKey: false }, true),
          keepAll: keepFor({ fits: true, editing: true, narrow: true }),
          keepWidth: keepFor({ fits: false, editing: true, narrow: false }),
          keepNone: keepFor({ fits: false, editing: true, narrow: true }),
          factorUp: zoomFactor({ step: 1 }),
          factorDown: zoomFactor({ step: -1 }),
          factorBy: zoomFactor({ by: 1.5 }),
          applied: applyZoom(1, { step: 1 }),
        });
      },
    },
    { name: "toy", kind: "toy", drive: (p, obs) => void runZoom(p, toyZoomStep, toyLayOf, toyZoomAim, toyClampZoom, toyStepZoom, obs) },
  ],
  differential: { against: ["real", "toy"], project: (t) => ({ steps: obsOf(t, "steps"), clamps: obsOf(t, "clamps") }) },
  check: (_plan, trace, expected) => {
    const md = differs(
      "shared.browser.zoom.law",
      "trace",
      { steps: obsOf(trace, "steps"), clamps: obsOf(trace, "clamps") },
      expected,
      "zoom diverged from model"
    );
    if (md) return md;
    const gest = obsOf(trace, "gestures") as Record<string, unknown> | undefined;
    if (!gest) return pass;
    const want = {
      sent: [{ step: 1 }, { by: 1.2 }],
      wheel0: null,
      wheelStep: { step: -1 },
      wheelLine: { step: 1 },
      wheelPinch: { by: Math.exp(0.025) },
      keyPlus: 1,
      keyPlusShift: 1,
      keyMinus: -1,
      keyUnder: -1,
      keyZero: "reset",
      keyAlt: null,
      keyOther: null,
      keepAll: "all",
      keepWidth: "width",
      keepNone: "none",
      factorUp: 1.25,
      factorDown: 0.8,
      factorBy: 1.5,
      applied: 1.1,
    };
    return differs("shared.browser.zoom.law", "gestures", gest, want, "zoom gesture/helper mismatch") ?? pass;
  },
  determinism: true,
});
