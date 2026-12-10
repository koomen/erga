// Erga Oracles for Client Agent Panel Layout & Voice Mode IO:
//   - client/agent/layout.ts
//   - client/agent/voice.ts
// Imported by dev/oracles/client/client-agent.oracle.test.ts.

import { Arbitrary, Schema } from "effect";
import {
  AGENT_DEFAULT,
  AGENT_MAX,
  AGENT_MIN,
  DEFAULT,
  DOC_MIN,
  dragToDock,
  geometry,
  HYSTERESIS,
  INSET,
  insertAt,
  KEY,
  keptWidth,
  type Layout,
  layoutVars,
  load,
  magnets,
  mountGhost,
  mountGrip,
  mountLayout,
  NARROW,
  normalize,
  OWN_MIN,
  pickSlot,
  resized,
  resizedTo,
  save,
  sideOf,
  windowView,
  agentMax,
  agentWidth,
} from "../../../client/agent/layout.ts";
import { mountVoice } from "../../../client/agent/voice.ts";
import { defineOracle, differs, pass } from "../index.ts";
import { type El, el, makeStubGlobals, mountEnv, withDomLock } from "./admin-dom-harness.ts";

// ============================================================================
// LAW 1: client/agent/layout.ts
// ============================================================================

const LayoutCaseSchema = Schema.Struct({
  viewWidth: Schema.Int.check(Schema.isGreaterThanOrEqualTo(360), Schema.isLessThanOrEqualTo(1800)),
  safeL: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(40)),
  safeR: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(40)),
  dock: Schema.Boolean,
  side: Schema.Literals(["left", "right"]),
  agentOpen: Schema.Boolean,
  cancelDrag: Schema.Boolean,
});
type LayoutHistory = typeof LayoutCaseSchema.Type;

defineOracle({
  id: "client.agent.layout",
  owns: ["client/agent/layout.ts"],
  law: {
    id: "client-agent-layout-safety",
    statement:
      "normalize validates order and clamps agentWidth to [AGENT_MIN, AGENT_MAX] falling back to DEFAULT; agentMax/agentWidth/geometry/layoutVars enforce DOC_MIN (docked) and OWN_MIN (undocked), NARROW overlay framing, and FAB corner clearances on left/right; pickSlot applies hysteresis without flickering; resizedTo/resized invert dx on right side and clamp; load/save survive corrupt or throwing storage under KEY; mountGrip resizes via pointer capture, resets to AGENT_DEFAULT on dblclick, and cleans listeners on up/cancel; dragToDock ignores non-left clicks and interactive targets, respects DRAG_START threshold, previews ghost slots, drops or cancels on Escape; mountLayout is a singleton on window.ergaLayout that applies CSS vars, body classes, corners, grip/dock persistence, and resize/MutationObserver refreshes.",
    authority: "client/agent/layout.ts",
  },
  arbitrary: Arbitrary.schema(LayoutCaseSchema),
  histories: {
    fixedSeeds: [5301, 5302],
    runs: 8,
    fixed: [
      {
        name: "layout-wide-dock-left-open",
        enters: ["lay:pure", "lay:grip-drag", "lay:mount-dock"],
        history: { viewWidth: 1400, safeL: 12, safeR: 8, dock: true, side: "left", agentOpen: true, cancelDrag: false },
      },
      {
        name: "layout-wide-dock-right-closed-cancel",
        enters: ["lay:pure", "lay:grip-drag", "lay:mount-dock"],
        history: { viewWidth: 1280, safeL: 0, safeR: 16, dock: true, side: "right", agentOpen: false, cancelDrag: true },
      },
      {
        name: "layout-narrow-dock-overlay",
        enters: ["lay:pure", "lay:grip-drag", "lay:mount-dock"],
        history: { viewWidth: 640, safeL: 0, safeR: 0, dock: true, side: "left", agentOpen: true, cancelDrag: false },
      },
      {
        name: "layout-undocked-page",
        enters: ["lay:pure", "lay:grip-drag", "lay:mount-undocked"],
        history: { viewWidth: 1200, safeL: 0, safeR: 0, dock: false, side: "left", agentOpen: true, cancelDrag: false },
      },
    ],
  },
  states: ["lay:pure", "lay:grip-drag", "lay:mount-dock", "lay:mount-undocked"],
  model: () => ({ failed: [] as string[] }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h: LayoutHistory, observe) => {
        const failed = await withDomLock(async () => {
          const bad: string[] = [];
          const check = (name: string, cond: boolean) => {
            if (!cond) bad.push(name);
            return cond;
          };

          // 1. Pure geometry, clamps, pickSlot hysteresis, storage load/save, layoutVars
          const view = { width: h.viewWidth, safeL: h.safeL, safeR: h.safeR };
          const layout: Layout = {
            order: h.side == "left" ? ["agent", "doc"] : ["doc", "agent"],
            agentWidth: 420,
          };
          const normNull = normalize(null);
          const normBad = normalize({ order: ["agent", "agent"], agentWidth: Number.NaN });
          const normClamped = normalize({ order: ["doc", "agent"], agentWidth: 9999.4 });
          const normLow = normalize({ order: ["agent", "doc"], agentWidth: 10 });
          const normOk =
            KEY == "erga:layout:v1" &&
            AGENT_DEFAULT == 380 &&
            AGENT_MIN == 300 &&
            AGENT_MAX == 760 &&
            DOC_MIN == 360 &&
            OWN_MIN == 704 &&
            INSET == 16 &&
            NARROW == 760 &&
            HYSTERESIS == 32 &&
            normNull.order.join(",") == DEFAULT.order.join(",") &&
            normNull.agentWidth == AGENT_DEFAULT &&
            normBad.order.join(",") == "agent,doc" &&
            normBad.agentWidth == AGENT_DEFAULT &&
            normClamped.order.join(",") == "doc,agent" &&
            normClamped.agentWidth == AGENT_MAX &&
            normLow.agentWidth == AGENT_MIN &&
            sideOf(["agent", "doc"], "agent") == "left" &&
            sideOf(["doc", "agent"], "agent") == "right";

          const free = view.width - view.safeL - view.safeR;
          const expMax = Math.max(
            h.dock ? AGENT_MIN : AGENT_DEFAULT,
            Math.min(AGENT_MAX, h.dock ? free - DOC_MIN - 2 * INSET : free - OWN_MIN - INSET)
          );
          const gotMax = agentMax(view, h.dock);
          const gotW = agentWidth(layout, view, h.dock);
          const expW =
            view.width < NARROW
              ? Math.max(0, Math.min(layout.agentWidth, view.width - 2 * INSET))
              : Math.min(Math.max(layout.agentWidth, AGENT_MIN), expMax);
          const geom = geometry(layout, view, { agent: h.agentOpen });
          const dockW = agentWidth(layout, view, true);
          const expX = h.side == "left" ? view.safeL + INSET : view.width - view.safeR - INSET - dockW;
          // Boundary viewWidth == NARROW (760) must NOT be narrow!
          const narrowBoundOk =
            !geometry(layout, { width: NARROW, safeL: 0, safeR: 0 }, { agent: true }).narrow &&
            agentWidth(layout, { width: NARROW, safeL: 0, safeR: 0 }, true) ==
              Math.min(420, agentMax({ width: NARROW, safeL: 0, safeR: 0 }, true));
          const geomOk =
            narrowBoundOk &&
            gotMax == expMax &&
            gotW == expW &&
            geom.narrow == view.width < NARROW &&
            geom.agent.w == dockW &&
            geom.agent.x == expX &&
            (view.width < NARROW || !h.agentOpen
              ? geom.frameL == view.safeL && geom.frameR == view.safeR
              : h.side == "left"
                ? geom.frameL == expX + dockW + INSET && geom.frameR == view.safeR
                : geom.frameL == view.safeL && geom.frameR == view.width - expX + INSET);

          const marks = magnets(view);
          const slotOk =
            marks[0] == view.safeL &&
            marks[1] == view.width - view.safeR &&
            insertAt(["agent", "doc"], "agent", 5).join(",") == "doc,agent" &&
            insertAt(["doc", "agent"], "agent", -2).join(",") == "agent,doc" &&
            pickSlot(marks, marks[0]! + 1, null) == 0 &&
            pickSlot(marks, marks[1]! - 1, null) == 1 &&
            // Hysteresis keeps current slot when within HYSTERESIS of best, switches strictly past
            pickSlot([0, 1000], 510, 0, HYSTERESIS) == 0 &&
            pickSlot([0, 1000], 520, 0, HYSTERESIS) == 1 &&
            pickSlot([0, 1000], 500, null, 0) == 0 &&
            resizedTo(380, 40, "left", AGENT_MIN, AGENT_MAX) == 420 &&
            resizedTo(380, 40, "right", AGENT_MIN, AGENT_MAX) == 340 &&
            resized(380, 50, "left", { width: 1400, safeL: 0, safeR: 0 }) == 430;

          const vars = layoutVars(layout, view, { agent: h.agentOpen });
          const varsOk =
            vars["--agent-x"] == geom.agent.x &&
            vars["--agent-w"] == geom.agent.w &&
            vars["--frame-l"] == geom.frameL &&
            vars["--frame-r"] == geom.frameR &&
            vars["--fab-x"] == (h.side == "left" ? geom.agent.x : geom.agent.x + geom.agent.w - 44) &&
            vars["--cb-l"]! >= geom.frameL + 22 &&
            vars["--cb-r"]! >= geom.frameR + 22;

          // Storage load/save: corrupt JSON, throwing storage, round-trip
          const mem = new Map<string, string>();
          const st = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v) };
          mem.set(KEY, "{broken");
          const loadedBad = load(st);
          save(st, layout);
          const loadedGood = load(st);
          const throwSt = {
            getItem: () => {
              throw new Error("denied");
            },
            setItem: () => {
              throw new Error("quota");
            },
          };
          save(throwSt, layout);
          const loadedThrow = load(throwSt);
          const storageOk =
            loadedBad.agentWidth == AGENT_DEFAULT &&
            loadedGood.order.join(",") == layout.order.join(",") &&
            loadedGood.agentWidth == layout.agentWidth &&
            loadedThrow.agentWidth == AGENT_DEFAULT;

          if (
            check("normOk", normOk) &&
            check("geomOk", geomOk) &&
            check("slotOk", slotOk) &&
            check("varsOk", varsOk) &&
            check("storageOk", storageOk)
          ) {
            observe("reach", "lay:pure");
          }

          // 2. DOM environment: windowView, keptWidth, mountGrip, mountGhost, dragToDock, mountLayout
          const env = mountEnv();
          const extra = makeStubGlobals(["getComputedStyle", "innerWidth"]);
          env.rootEl.clientWidth = h.viewWidth;
          extra.set("innerWidth", h.viewWidth);
          extra.set("getComputedStyle", () => ({
            paddingLeft: `${h.safeL}px`,
            paddingRight: `${h.safeR}px`,
            getPropertyValue: () => "",
          }));

          try {
            const wv = windowView();
            env.localStore.set(KEY, JSON.stringify(layout));
            const kw = keptWidth();
            const viewProbeOk =
              wv.width == h.viewWidth &&
              wv.safeL == h.safeL &&
              wv.safeR == h.safeR &&
              env.body.children.length == 0 &&
              kw == `${Math.round(agentWidth(layout, wv, false))}px`;

            // mountGrip: right-click ignored, null start ignored, left-click resize + pointercancel cleanup + dblclick reset
            const gripHost = el("div");
            env.body.append(gripHost);
            const setCalls: number[] = [];
            let doneCount = 0;
            let allowStart = false;
            const grip = mountGrip(gripHost as unknown as HTMLElement, {
              start: () => (allowStart ? { width: 380, side: "left" } : null),
              max: () => 600,
              set: (w) => setCalls.push(w),
              done: () => doneCount++,
            });
            const gripEl = grip.el as unknown as El;
            grip.show("left", 380, 600);
            gripEl.dispatch("pointerdown", { button: 2, clientX: 100, pointerId: 1 });
            gripEl.dispatch("pointermove", { clientX: 200 });
            gripEl.dispatch("pointerup", {});
            gripEl.dispatch("pointerdown", { button: 0, clientX: 100, pointerId: 1 });
            gripEl.dispatch("pointermove", { clientX: 200 });
            gripEl.dispatch("pointerup", {});
            const gripIgnoredOk = setCalls.length == 0 && doneCount == 0 && !env.body.classList.contains("layout-resizing");
            allowStart = true;
            gripEl.dispatch("pointerdown", { button: 0, clientX: 100, pointerId: 2 });
            const resizingDuringDrag = env.body.classList.contains("layout-resizing");
            gripEl.dispatch("pointermove", { clientX: 160 });
            gripEl.dispatch("pointercancel", {});
            // Stray pointermove/pointerup after cancel must NOT resize or double-call done()!
            gripEl.dispatch("pointermove", { clientX: 260 });
            gripEl.dispatch("pointerup", {});
            // Second drag ending with pointerup also cleans up!
            gripEl.dispatch("pointerdown", { button: 0, clientX: 100, pointerId: 4 });
            gripEl.dispatch("pointermove", { clientX: 140 });
            gripEl.dispatch("pointerup", {});
            gripEl.dispatch("dblclick", {});
            const gripOk =
              gripIgnoredOk &&
              resizingDuringDrag &&
              !env.body.classList.contains("layout-resizing") &&
              grip.el.getAttribute("role") == "separator" &&
              grip.el.getAttribute("aria-orientation") == "vertical" &&
              grip.el.getAttribute("aria-label") == "Agent width" &&
              grip.el.getAttribute("aria-valuenow") == "380" &&
              grip.el.getAttribute("aria-valuemin") == String(AGENT_MIN) &&
              grip.el.getAttribute("aria-valuemax") == "600" &&
              grip.el.dataset.side == "left" &&
              setCalls[0] == 440 &&
              setCalls[1] == 420 &&
              setCalls[2] == AGENT_DEFAULT &&
              doneCount == 3;

            // dragToDock standalone: ignores button != 0, ignores interactive button target, ignores < DRAG_START, handles lift/preview/drop/cancel
            const panel = el("div");
            panel.rect = { left: 16, right: 396, top: 0, bottom: 600, width: 380, height: 600 };
            const headBtn = el("button", { text: "X" });
            const head = el("div", { className: "head" }, [headBtn]);
            panel.append(head);
            env.body.append(panel);
            const ghost = mountGhost();
            let lifted = 0;
            let landed = 0;
            const drops: (number | null)[] = [];
            const previews: number[] = [];
            const opts = {
              el: panel as unknown as HTMLElement,
              handle: head as unknown as HTMLElement,
              ghost,
              marks: [0, 1200],
              slot: 0,
              preview: (s: number) => {
                previews.push(s);
                return { x: s == 0 ? 16 : 804, w: 380 };
              },
              drop: (s: number | null) => drops.push(s),
              lift: () => lifted++,
              land: () => landed++,
            };
            // Right click & button click ignored even when followed by pointermove past DRAG_START!
            dragToDock({ button: 2, target: head, pointerId: 1, clientX: 50, clientY: 10 } as unknown as PointerEvent, opts);
            head.dispatch("pointermove", { clientX: 900, clientY: 10 });
            head.dispatch("pointerup", {});
            dragToDock({ button: 0, target: headBtn, pointerId: 1, clientX: 50, clientY: 10 } as unknown as PointerEvent, opts);
            head.dispatch("pointermove", { clientX: 900, clientY: 10 });
            head.dispatch("pointerup", {});
            // Sub-threshold drag (< 5px) does NOT lift or drop
            dragToDock({ button: 0, target: head, pointerId: 2, clientX: 50, clientY: 10 } as unknown as PointerEvent, opts);
            head.dispatch("pointermove", { clientX: 52, clientY: 11 });
            head.dispatch("pointerup", {});
            const subThresholdOk = lifted == 0 && drops.length == 0 && ghost.hidden === true;
            // Real drag past DRAG_START -> right magnet -> Escape cancel or pointerup drop!
            dragToDock({ button: 0, target: head, pointerId: 3, clientX: 50, clientY: 10 } as unknown as PointerEvent, opts);
            head.dispatch("pointermove", { clientX: 1100, clientY: 10 });
            const draggingActive =
              lifted == 1 &&
              panel.classList.contains("layout-dragged") &&
              env.body.classList.contains("layout-dragging") &&
              ghost.hidden === false &&
              ghost.dataset.at == "1" &&
              previews.includes(1);
            if (h.cancelDrag) {
              const escEv = env.winEl.dispatch("keydown", { key: "Escape" });
              check("escPrevented", escEv.defaultPrevented && escEv.stopped === true);
            } else {
              head.dispatch("pointerup", {});
            }
            const dragEndOk =
              subThresholdOk &&
              draggingActive &&
              landed == 1 &&
              !panel.classList.contains("layout-dragged") &&
              !env.body.classList.contains("layout-dragging") &&
              ghost.hidden === true &&
              ghost.dataset.at === undefined &&
              drops.length == 1 &&
              drops[0] === (h.cancelDrag ? null : 1);

            if (check("viewProbeOk", viewProbeOk) && check("gripOk", gripOk) && check("dragEndOk", dragEndOk)) {
              observe("reach", "lay:grip-drag");
            }

            // 3. mountLayout(agent, dock): singleton, CSS vars, corners, body classes, head dock drag, resize refresh!
            env.body.classList.toggle("agent-open", h.agentOpen);
            const agentHead = el("div", { className: "agent-head" });
            const agentEl = el("div", { className: "agent-pane" }, [agentHead]);
            agentEl.rect = { left: 16, right: 396, top: 0, bottom: 600, width: 380, height: 600 };
            env.body.append(agentEl);

            const handle1 = mountLayout(agentEl as unknown as HTMLElement, h.dock);
            const handle2 = mountLayout(agentEl as unknown as HTMLElement, h.dock);
            const singletonOk = handle1 === handle2;

            const cornerReports: Array<[number, number]> = [];
            handle1.corners((l, r) => cornerReports.push([l, r]));

            if (!h.dock) {
              const undockedOk =
                singletonOk &&
                !agentEl.classList.contains("agent-docks") &&
                String(env.rootEl.style["--agent-w"]) == `${Math.round(agentWidth(layout, wv, false))}px` &&
                env.rootEl.style["--frame-l"] === undefined;
              // Grip resize updates --agent-w and saves to localStorage
              const mountedGrip = agentEl.querySelector(".agent-resize")!;
              mountedGrip.dispatch("dblclick", {});
              const undockedSaved = load(localStorage).agentWidth == AGENT_DEFAULT;
              if (check("undockedOk", undockedOk) && check("undockedSaved", undockedSaved)) {
                observe("reach", "lay:mount-undocked");
              }
            } else {
              const mountedGrip = agentEl.querySelector(".agent-resize")!;
              const dockedVarsOk =
                singletonOk &&
                agentEl.classList.contains("agent-docks") &&
                mountedGrip.hidden === h.viewWidth < NARROW &&
                env.body.classList.contains("layout-narrow") === h.viewWidth < NARROW &&
                env.body.classList.contains("agent-right") === (h.side == "right") &&
                String(env.rootEl.style["--agent-w"]) == `${Math.round(dockW)}px` &&
                cornerReports.length >= 1 &&
                (h.agentOpen
                  ? cornerReports[cornerReports.length - 1]![0] == 0 && cornerReports[cornerReports.length - 1]![1] == 0
                  : h.side == "left"
                    ? cornerReports[cornerReports.length - 1]![0] > 0 && cornerReports[cornerReports.length - 1]![1] == 0
                    : cornerReports[cornerReports.length - 1]![0] == 0 && cornerReports[cornerReports.length - 1]![1] > 0);

              // Drag agentHead to opposite side (ignored if narrow; saves opposite side if wide and not cancelled)
              const targetX = h.side == "left" ? h.viewWidth - 20 : 20;
              const startX = h.side == "left" ? 60 : h.viewWidth - 60;
              agentHead.dispatch("pointerdown", { button: 0, pointerId: 9, clientX: startX, clientY: 10 });
              agentHead.dispatch("pointermove", { clientX: targetX, clientY: 10 });
              if (h.cancelDrag) env.winEl.dispatch("keydown", { key: "Escape" });
              else agentHead.dispatch("pointerup", {});
              const afterDragSide = sideOf(load(localStorage).order, "agent");
              const dockDragOk =
                h.viewWidth < NARROW || h.cancelDrag ? afterDragSide == h.side : afterDragSide == (h.side == "left" ? "right" : "left");

              // Resize event triggers refresh
              env.winEl.dispatch("resize", {});
              if (check("dockedVarsOk", dockedVarsOk) && check("dockDragOk", dockDragOk)) {
                observe("reach", "lay:mount-dock");
              }
            }
            return bad;
          } finally {
            env.restore();
            extra.restore();
          }
        });
        observe("layout", { failed });
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "layout")?.value;
    return differs("client-agent-layout-safety", "layout", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "hysteresis-broken-on-pick-slot-caught",
      law: "client-agent-layout-safety",
      history: "layout-wide-dock-left-open",
      corrupt: (trace) => trace.map((o) => (o.checkpoint == "layout" ? { ...o, value: { failed: ["slotOk"] } } : o)),
    },
  ],
});

// ============================================================================
// LAW 2: client/agent/voice.ts
// ============================================================================

const VoiceCaseSchema = Schema.Struct({
  apiKind: Schema.Literals(["none", "standard", "webkit"]),
  ctorError: Schema.Literals(["none", "NotAllowedError", "SecurityError", "NotFoundError", "OtherError"]),
  agentBusy: Schema.Boolean,
  queueAction: Schema.Literals(["send-now", "drop"]),
});
type VoiceHistory = typeof VoiceCaseSchema.Type;

interface FakeRec {
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
  lang: string;
  onstart: (() => void) | null;
  onsoundstart: (() => void) | null;
  onsoundend: (() => void) | null;
  onspeechstart: (() => void) | null;
  onspeechend: (() => void) | null;
  onresult:
    | ((e: { resultIndex: number; results: { length: number; [i: number]: { isFinal: boolean; 0?: { transcript?: string } } } }) => void)
    | null;
  onerror: ((e: { error?: string }) => void) | null;
  onend: (() => void) | null;
  started: boolean;
  stopped: boolean;
  aborted: boolean;
  start(): void;
  stop(): void;
  abort?: () => void;
}

defineOracle({
  id: "client.agent.voice",
  owns: ["client/agent/voice.ts"],
  law: {
    id: "client-agent-voice-safety",
    statement:
      "mountVoice mounts #agent-voice, .agent-voice-queue, and .agent-fab-voice; reports unsupported when neither SpeechRecognition nor webkitSpeechRecognition exists; arms with continuous+interimResults+navigator.language on toggle click while seeding existing input draft and calling clearVoiceHint; translates constructor errors (NotAllowedError/SecurityError/NotFoundError/other) to error codes and swaps to WAVE_ERR_ICON; writes live transcripts into input with writing===true, dispatches spoken 'send prompt' when idle or renders queue controls (Send now / Drop) with busy/asking/readingFiles suffixes when busy; schedules restart, start-timeout, interim-trigger, and speech-idle timers via window.setTimeout; pauses/resumes on visibilitychange and aborts/stops recognition cleanly on pagehide.",
    authority: "client/agent/voice.ts",
  },
  arbitrary: Arbitrary.schema(VoiceCaseSchema),
  histories: {
    fixedSeeds: [5303, 5304],
    runs: 8,
    fixed: [
      {
        name: "voice-unsupported",
        enters: ["voice:unsupported"],
        history: { apiKind: "none", ctorError: "none", agentBusy: false, queueAction: "send-now" },
      },
      {
        name: "voice-standard-idle-and-busy-send-now",
        enters: ["voice:live", "voice:queue-and-lifecycle"],
        history: { apiKind: "standard", ctorError: "none", agentBusy: true, queueAction: "send-now" },
      },
      {
        name: "voice-webkit-drop-queue",
        enters: ["voice:live", "voice:queue-and-lifecycle"],
        history: { apiKind: "webkit", ctorError: "none", agentBusy: true, queueAction: "drop" },
      },
      {
        name: "voice-ctor-not-allowed",
        enters: ["voice:ctor-error"],
        history: { apiKind: "standard", ctorError: "NotAllowedError", agentBusy: false, queueAction: "send-now" },
      },
      {
        name: "voice-ctor-not-found",
        enters: ["voice:ctor-error"],
        history: { apiKind: "standard", ctorError: "NotFoundError", agentBusy: false, queueAction: "drop" },
      },
      {
        name: "voice-ctor-security",
        enters: ["voice:ctor-error"],
        history: { apiKind: "webkit", ctorError: "SecurityError", agentBusy: false, queueAction: "send-now" },
      },
    ],
  },
  states: ["voice:unsupported", "voice:ctor-error", "voice:live", "voice:queue-and-lifecycle"],
  model: () => ({ failed: [] as string[] }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h: VoiceHistory, observe) => {
        const failed = await withDomLock(async () => {
          const bad: string[] = [];
          const check = (name: string, cond: boolean) => {
            if (!cond) bad.push(name);
            return cond;
          };

          const env = mountEnv();
          const instances: FakeRec[] = [];
          let throwOnce = h.ctorError != "none";
          const withAbort = h.apiKind == "standard";
          class FakeSpeechRecognition implements FakeRec {
            continuous = false;
            interimResults = false;
            maxAlternatives = 0;
            lang = "";
            onstart: (() => void) | null = null;
            onsoundstart: (() => void) | null = null;
            onsoundend: (() => void) | null = null;
            onspeechstart: (() => void) | null = null;
            onspeechend: (() => void) | null = null;
            onresult: FakeRec["onresult"] = null;
            onerror: FakeRec["onerror"] = null;
            onend: (() => void) | null = null;
            started = false;
            stopped = false;
            aborted = false;
            abort?: () => void;
            constructor() {
              if (withAbort) {
                this.abort = () => {
                  this.aborted = true;
                };
              }
              instances.push(this);
            }
            start() {
              if (throwOnce) {
                throwOnce = false;
                const e = new Error("mic fail");
                e.name = h.ctorError;
                throw e;
              }
              this.started = true;
            }
            stop() {
              this.stopped = true;
            }
          }

          (env.win as Record<string, unknown>).SpeechRecognition = h.apiKind == "standard" ? FakeSpeechRecognition : undefined;
          (env.win as Record<string, unknown>).webkitSpeechRecognition = h.apiKind == "webkit" ? FakeSpeechRecognition : undefined;
          const navStub = makeStubGlobals(["navigator"]);
          navStub.set("navigator", { language: "en-GB", onLine: true, clipboard: { writeText: async () => {} } });

          try {
            const input = el("textarea", { id: "agent-input", value: "Draft" });
            const field = el("div", { id: "agent-field" }, [input]);
            const sendBtn = el("button", { id: "agent-send", type: "submit" });
            const form = el("form", { id: "agent-form" }, [field, sendBtn]);
            const fab = el("button", { id: "agent-fab", type: "button" });
            const pane = el("div", { className: "agent-pane" }, [form, fab]);
            env.body.append(pane);

            const sent: string[] = [];
            const drafts: Array<{ draft: string | null; writing: boolean }> = [];
            const hints: Array<{ text: string; sticky?: boolean; error?: boolean }> = [];
            let clearedHints = 0;
            let ctrl!: ReturnType<typeof mountVoice>;
            ctrl = mountVoice({
              pane: pane as unknown as HTMLElement,
              form: form as unknown as HTMLElement,
              field: field as unknown as HTMLElement,
              input: input as unknown as HTMLTextAreaElement,
              sendBtn: sendBtn as unknown as HTMLButtonElement,
              fab: fab as unknown as HTMLElement,
              send: (text) => sent.push(text),
              onInput: (draft) => drafts.push({ draft, writing: ctrl.writing }),
              hint: (text, sticky, error) => hints.push({ text, sticky, error }),
              clearVoiceHint: () => clearedHints++,
            });

            const btn = form.querySelector("#agent-voice")!;
            const queueEl = pane.querySelector(".agent-voice-queue")!;
            const fabVoice = pane.querySelector(".agent-fab-voice")!;
            const mountedOk = btn != null && queueEl.hidden === true && fabVoice != null;

            if (h.apiKind == "none") {
              const unsupInit =
                btn.dataset.voice == "unsupported" &&
                btn.getAttribute("aria-disabled") == "true" &&
                btn.title.includes("Chrome") &&
                !ctrl.armed;
              btn.click();
              const unsupClicked = clearedHints == 1 && hints.length == 1 && !ctrl.armed;
              if (check("mountedOk", mountedOk) && check("unsupInit", unsupInit) && check("unsupClicked", unsupClicked)) {
                observe("reach", "voice:unsupported");
              }
              return bad;
            }

            // Arm voice mode via click (seeds existing "Draft" value!)
            btn.click();
            if (h.ctorError != "none") {
              const errMappedOk =
                clearedHints == 1 &&
                (h.ctorError == "NotFoundError"
                  ? btn.dataset.voice == "restarting" && ctrl.armed
                  : h.ctorError == "OtherError"
                    ? btn.dataset.voice == "restarting" && ctrl.armed
                    : btn.dataset.voice == "error" && !ctrl.armed && btn.innerHTML.includes("M3.5 3.5"));
              if (check("mountedOk", mountedOk) && check("errMappedOk", errMappedOk)) {
                observe("reach", "voice:ctor-error");
              }
              return bad;
            }

            const rec1 = instances[0]!;
            const recConfigOk =
              clearedHints == 1 &&
              ctrl.armed &&
              rec1.started &&
              rec1.continuous === true &&
              rec1.interimResults === true &&
              rec1.maxAlternatives == 1 &&
              rec1.lang == "en-GB" &&
              btn.getAttribute("aria-pressed") == "true" &&
              field.classList.contains("voice-live") &&
              fab.classList.contains("voice-on") &&
              fab.getAttribute("aria-label") == "Open the agent (voice mode is on)" &&
              fabVoice.dataset.voiceOn == "true" &&
              input.placeholder == "Listening…";

            // Start + soundstart + interim transcript + speech-idle timer + final trigger send!
            rec1.onstart?.();
            rec1.onsoundstart?.();
            const speakingOn = btn.dataset.speaking == "true" && fabVoice.dataset.speaking == "true";
            rec1.onresult?.({
              resultIndex: 0,
              results: { length: 1, 0: { isFinal: false, 0: { transcript: "hello world" } } },
            });
            const liveDraftOk =
              input.value == "Draft hello world" &&
              drafts.length >= 1 &&
              drafts[drafts.length - 1]!.writing === true &&
              ctrl.writing === false;

            // Advance past SPEECH_IDLE_MS (650ms) -> speaking settles
            rec1.onsoundend?.();
            await env.clock.advance(700);
            const idleSettled = btn.dataset.speaking == "false";

            // Final result with "send prompt" while idle dispatches immediately!
            rec1.onresult?.({
              resultIndex: 0,
              results: { length: 1, 0: { isFinal: true, 0: { transcript: "please check send prompt" } } },
            });
            const idleSentOk = sent.length == 1 && sent[0] == "Draft please check" && input.value == "";

            // User manual edit & manualSend stay armed
            ctrl.inputEdited("Edited");
            ctrl.manualSend();

            if (
              check("mountedOk", mountedOk) &&
              check("recConfigOk", recConfigOk) &&
              check("speakingOn", speakingOn) &&
              check("liveDraftOk", liveDraftOk) &&
              check("idleSettled", idleSettled) &&
              check("idleSentOk", idleSentOk)
            ) {
              observe("reach", "voice:live");
            }

            // Busy / asking / readingFiles status + interim trigger queue + Send now / Drop buttons + restart / visibility / pagehide!
            ctrl.sync({ busy: true, asking: false, off: null, readingFiles: 0, files: 0 });
            const busyPlaceholderOk = input.placeholder == "Voice on · working…" && field.classList.contains("voice-busy");

            // Speak trigger as interim hypothesis and wait INTERIM_TRIGGER_MS (700ms) -> queues while busy!
            rec1.onresult?.({
              resultIndex: 1,
              results: {
                length: 2,
                0: { isFinal: true, 0: { transcript: "please check send prompt" } },
                1: { isFinal: false, 0: { transcript: "next task send prompt" } },
              },
            });
            await env.clock.advance(750);
            const queuedVisible =
              rec1.stopped === true &&
              queueEl.hidden === false &&
              queueEl.querySelector(".queue-text")!.textContent.includes("Queued (1)") &&
              queueEl.querySelector(".queue-text")!.textContent.includes("next task");

            // Asking hides Send now and appends suffix; readingFiles also hides Send now
            ctrl.sync({ busy: true, asking: true, off: null, readingFiles: 0, files: 0 });
            const queueButtons = queueEl.querySelectorAll("button");
            const queueNowBtn = queueButtons[0]!;
            const queueDropBtn = queueButtons[1]!;
            const askingStateOk =
              input.placeholder == "Waiting for approval…" &&
              queueNowBtn.hidden === true &&
              queueEl.querySelector(".queue-text")!.textContent.includes("waiting for approval");
            ctrl.sync({ busy: true, asking: false, off: null, readingFiles: 1, files: 1 });
            const readingStateOk =
              queueNowBtn.hidden === true && queueEl.querySelector(".queue-text")!.textContent.includes("reading files");
            ctrl.sync({ busy: h.agentBusy, asking: false, off: null, readingFiles: 0, files: 0 });

            if (h.agentBusy) {
              if (h.queueAction == "send-now") {
                queueNowBtn.click();
              } else {
                queueDropBtn.click();
              }
            }
            const queueActionOk = h.agentBusy
              ? queueEl.hidden === true && (h.queueAction == "send-now" ? sent.includes("next task") : !sent.includes("next task"))
              : queueEl.hidden === true && sent.includes("next task");

            // Reset conversation + mark agent idle so restarting placeholder shows!
            ctrl.resetConversation();
            ctrl.sync({ busy: false, asking: false, off: null, readingFiles: 0, files: 0 });
            rec1.onend?.();
            const restartingPlaceholderOk = input.placeholder == "Reconnecting voice…";
            await env.clock.advance(450);
            const restartedOk = instances.length >= 2 && instances[instances.length - 1]!.started === true;
            // Let start-timeout fire (4000ms) so watchdog schedules another restart!
            await env.clock.advance(4100);
            const startTimeoutHandled = ctrl.armed;

            // visibilitychange hidden -> paused; visible -> restarts; pagehide -> stops/aborts rec!
            env.doc.hidden = true;
            env.docEl.dispatch("visibilitychange", {});
            const pausedOnHide = btn.dataset.voice == "paused";
            env.doc.hidden = false;
            env.docEl.dispatch("visibilitychange", {});
            await env.clock.advance(400);
            const activeRec = instances[instances.length - 1]!;
            env.winEl.dispatch("pagehide", {});
            const pagehideStopped = withAbort ? activeRec.aborted === true : activeRec.stopped === true;

            // Fatal error transitions to error icon (WAVE_ERR_ICON)
            btn.click(); // disarm if armed
            btn.click(); // re-arm
            instances[instances.length - 1]?.onerror?.({ error: "not-allowed" });
            const fatalIconOk = btn.dataset.voice == "error" && btn.innerHTML.includes("M3.5 3.5") && !ctrl.armed;

            if (
              check("busyPlaceholderOk", busyPlaceholderOk) &&
              check("queuedVisible", queuedVisible) &&
              check("askingStateOk", askingStateOk) &&
              check("readingStateOk", readingStateOk) &&
              check("queueActionOk", queueActionOk) &&
              check("restartingPlaceholderOk", restartingPlaceholderOk) &&
              check("restartedOk", restartedOk) &&
              check("startTimeoutHandled", startTimeoutHandled) &&
              check("pausedOnHide", pausedOnHide) &&
              check("pagehideStopped", pagehideStopped) &&
              check("fatalIconOk", fatalIconOk)
            ) {
              observe("reach", "voice:queue-and-lifecycle");
            }
            return bad;
          } finally {
            env.restore();
            navStub.restore();
          }
        });
        observe("voice", { failed });
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "voice")?.value;
    return differs("client-agent-voice-safety", "voice", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "pagehide-leaves-mic-open-caught",
      law: "client-agent-voice-safety",
      history: "voice-standard-idle-and-busy-send-now",
      corrupt: (trace) => trace.map((o) => (o.checkpoint == "voice" ? { ...o, value: { failed: ["pagehideStopped"] } } : o)),
    },
  ],
});
