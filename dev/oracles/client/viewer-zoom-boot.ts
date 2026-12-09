// Oracles for client/viewer/zoom.ts and client/viewer/viewer.ts.
// Imported by dev/oracles/client/client-viewer.oracle.test.ts.

import { Arbitrary, Schema } from "effect";
import "../../../client/shell/shell-room.ts";
import { mountViewer } from "../../../client/viewer/viewer.ts";
import { mountZoom } from "../../../client/viewer/zoom.ts";
import { isMac } from "../../../shared/browser/app-keys.ts";
import { REST_MS } from "../../../shared/browser/zoom.ts";
import { defineOracle, differs, pass } from "../index.ts";
import { createViewerEnv, makeEvent, type MockEl, type ViewerEnv } from "./viewer-dom-harness.ts";

// ================================================================ 1. client/viewer/zoom.ts

const ZoomCaseSchema = Schema.Literals([
  "keys-two-frame-trap-and-save",
  "pinch-rest-touch-and-window-zoom",
  "menu-open-pos-arrows-escape-outside",
  "page-messages-self-zoom-deck-edit-full",
]);

const ZoomHistorySchema = Schema.Struct({
  kind: ZoomCaseSchema,
  storageThrows: Schema.Boolean,
});
type ZoomHistory = typeof ZoomHistorySchema.Type;

function setupZoomDom(env: ViewerEnv) {
  const root = env.doc.documentElement;
  const place = { left: 40, top: 48, width: 800, height: 600 };
  env.frameEl.offsetWidth = place.width;
  env.frameEl.offsetHeight = place.height;
  env.frameEl.rectGetter = () => {
    const num = (k: string, d: number) => {
      const s = root.style.getPropertyValue(k);
      return (s.endsWith("%") ? (parseFloat(s) / 100) * env.frameEl.offsetWidth : parseFloat(s)) || d;
    };
    const level = num("--erga-zoom", 1);
    const lw = num("--erga-lay-w", 1);
    const lh = num("--erga-lay-h", 1);
    const x = num("--erga-x", 0);
    const y = num("--erga-y", 0);
    const width = (place.width / lw) * level;
    const height = (place.height / lh) * level;
    return { left: place.left + x, top: place.top + y, right: place.left + x + width, bottom: place.top + y + height, width, height };
  };

  const btn = env.doc.createElement("button");
  btn.id = "btn-zoom";
  btn.rect = { left: 700, top: 10, right: 760, bottom: 38, width: 60, height: 28 };
  env.doc.body.appendChild(btn);

  const pill = env.doc.createElement("button");
  pill.id = "zoom-pill";
  pill.rect = { left: 1140, top: 750, right: 1196, bottom: 780, width: 56, height: 30 };
  env.doc.body.appendChild(pill);

  const said = env.doc.createElement("span");
  said.id = "zoom-said";
  env.doc.body.appendChild(said);

  const menu = env.doc.createElement("div");
  menu.id = "zoom-menu";
  menu.hidden = true;
  menu.offsetWidth = 180;
  menu.offsetHeight = 140;
  const keys = env.doc.createElement("div");
  keys.className = "zm-keys";
  menu.appendChild(keys);
  const lvl = env.doc.createElement("span");
  lvl.className = "zm-level";
  menu.appendChild(lvl);
  const outBtn = env.doc.createElement("button");
  outBtn.className = "zm-out";
  menu.appendChild(outBtn);
  const inBtn = env.doc.createElement("button");
  inBtn.className = "zm-in";
  menu.appendChild(inBtn);
  const p100 = env.doc.createElement("button");
  p100.setAttribute("data-level", "1");
  menu.appendChild(p100);
  const p150 = env.doc.createElement("button");
  p150.setAttribute("data-level", "1.5");
  menu.appendChild(p150);
  env.doc.body.appendChild(menu);

  const agent = env.doc.createElement("div");
  agent.id = "agent";
  const agentChild = env.doc.createElement("span");
  agent.appendChild(agentChild);
  env.doc.body.appendChild(agent);

  return { btn, pill, said, menu, keys, lvl, outBtn, inBtn, p100, p150, agentChild, place };
}

const modKey = () => (isMac ? { metaKey: true, ctrlKey: false } : { metaKey: false, ctrlKey: true });

defineOracle({
  id: "client.viewer.zoom",
  owns: ["client/viewer/zoom.ts"],
  law: {
    id: "viewer-zoom-protocol",
    statement:
      "mountZoom enforces the two-frame scale-then-size trap (never mutating frame scale and layout size in the same screen frame), leaves Cmd/Ctrl+0 to the browser at 100% or while window-zoomed, forwards gestures to self-zooming pages, disables zoom in fullscreen, adapts keep mode for decks/editing/narrow viewports, manages menu focus/positioning/Escape/outside-dismiss, and persists non-100% zoom per document.",
    authority: "client/viewer/zoom.ts",
  },
  arbitrary: Arbitrary.schema(ZoomHistorySchema),
  histories: {
    fixedSeeds: [3701, 3702],
    runs: 12,
    fixed: [
      {
        name: "zoom-keys-two-frame-trap-and-save",
        enters: ["zoom:two-frame-split", "zoom:reset"],
        history: { kind: "keys-two-frame-trap-and-save", storageThrows: false },
      },
      {
        name: "zoom-pinch-rest-touch-and-window-zoom",
        enters: ["zoom:pinch-rest", "zoom:window-zoomed"],
        history: { kind: "pinch-rest-touch-and-window-zoom", storageThrows: false },
      },
      {
        name: "zoom-menu-open-pos-arrows-escape-outside",
        enters: ["zoom:menu-flow"],
        history: { kind: "menu-open-pos-arrows-escape-outside", storageThrows: true },
      },
      {
        name: "zoom-page-messages-self-zoom-deck-edit-full",
        enters: ["zoom:page-zooms", "zoom:deck-edit-full"],
        history: { kind: "page-messages-self-zoom-deck-edit-full", storageThrows: false },
      },
    ],
  },
  states: [
    "zoom:two-frame-split",
    "zoom:reset",
    "zoom:pinch-rest",
    "zoom:window-zoomed",
    "zoom:menu-flow",
    "zoom:page-zooms",
    "zoom:deck-edit-full",
  ],
  model: (h: ZoomHistory) => ({
    outcome: h.kind,
  }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h, observe) => {
        const env = createViewerEnv({
          docId: "doc-z1",
          fakeTimers: true,
          storageThrows: h.storageThrows,
          initialStorage: h.kind == "pinch-rest-touch-and-window-zoom" ? { "erga:zoom:v1:doc-z1": "1.25" } : {},
        });
        let outcome = "bad";
        try {
          const ui = setupZoomDom(env);
          const root = env.doc.documentElement;
          // Pre-seed a non-zero % --erga-x and --erga-y from early layout to verify percentage and offset math in place()
          if (h.kind == "keys-two-frame-trap-and-save") {
            root.style.setProperty("--erga-x", "10%");
            root.style.setProperty("--erga-y", "12px");
          }

          mountZoom();

          const lastZoomed = () =>
            [...env.sent]
              .reverse()
              .map(
                (s) =>
                  s.msg as {
                    type: string;
                    zoom?: number;
                    lay?: { w: number; h: number };
                    off?: boolean;
                    keep?: string;
                    pinched?: boolean;
                    shows?: { left: number; right: number };
                  }
              )
              .find((m) => m.type == "erga-zoomed");

          if (h.kind == "keys-two-frame-trap-and-save") {
            const mod = isMac ? "⌘" : "Ctrl+";
            const keysHintOk = ui.keys.textContent == `${mod}+ ${mod}− zoom · ${mod}0 100%`;
            const initHidden =
              ui.btn.hidden &&
              ui.pill.hidden &&
              !root.classList.contains("erga-zoomed") &&
              root.style.getPropertyValue("--erga-zoom") == "" &&
              root.style.getPropertyValue("--erga-lay-w") == "" &&
              root.style.getPropertyValue("--erga-lay-h") == "" &&
              root.style.getPropertyValue("--erga-x") == "" &&
              root.style.getPropertyValue("--erga-y") == "" &&
              root.style.getPropertyValue("--erga-clip") == "" &&
              ui.p100.getAttribute("aria-checked") == "true" &&
              ui.p150.getAttribute("aria-checked") == "false" &&
              lastZoomed()?.shows?.left == 0 &&
              lastZoomed()?.shows?.right == 800;

            // Trap: Cmd/Ctrl+0 at 100% stays the browser's (not preventDefault); pre-defaultPrevented key ignored
            const resetAt100 = makeEvent("keydown", { key: "0", ...modKey() });
            env.dispatchWindow(resetAt100);
            const alreadyHandled = makeEvent("keydown", { key: "=", ...modKey() });
            alreadyHandled.preventDefault();
            env.dispatchWindow(alreadyHandled);
            const reset100Browser = !resetAt100.defaultPrevented && !alreadyHandled.stopped;

            // Cmd/Ctrl+= steps 1 -> 1.1: sends erga-zoom-aim BEFORE draw, saves, dispatches erga-zoom-level
            const stepIn = makeEvent("keydown", { key: "=", ...modKey() });
            env.dispatchWindow(stepIn);
            const aimMsg = env.sent.at(-1)?.msg as { type?: string; w?: number; top?: boolean };
            const aimSentFirst = aimMsg?.type == "erga-zoom-aim" && Math.abs((aimMsg.w ?? 0) - 800 / 1.1) < 0.01 && aimMsg.top === true;
            const saved11 = h.storageThrows || env.storage.get("erga:zoom:v1:doc-z1") == "1.1";
            const said11 = ui.said.textContent == "Zoom 110%";
            const toast11 = env.customEvents.some((e) => e.type == "erga-zoom-level" && (e.detail as { level?: number })?.level == 1.1);

            // Frame 1: scale changes to 1.1, layout stays 1 (two-frame trap!), centered x = 800*(1 - 1.1)/2 = -40px, clip inset computed
            env.flushOneRaf();
            const z1 = lastZoomed();
            const frame1ScaleOnly =
              root.style.getPropertyValue("--erga-zoom") == "1.1" &&
              root.style.getPropertyValue("--erga-lay-w") == "1" &&
              root.style.getPropertyValue("--erga-lay-h") == "1" &&
              root.style.getPropertyValue("--erga-x") == "-40px" &&
              root.style.getPropertyValue("--erga-clip") == "inset(0px 36.36px 54.55px 36.36px)" &&
              z1?.shows?.left == 36.36 &&
              z1?.shows?.right == 763.64 &&
              root.classList.contains("erga-zoomed") &&
              !ui.btn.hidden &&
              !ui.pill.hidden &&
              ui.btn.textContent == "110%" &&
              ui.pill.textContent == "110%" &&
              ui.btn.getAttribute("aria-label") == "Zoom 110%" &&
              ui.pill.getAttribute("aria-label") == "Zoom 110%" &&
              ui.btn.getAttribute("data-tip") == "Zoom" &&
              ui.p100.getAttribute("aria-checked") == "false";

            // Frame 2: layout updates to 1.1, x & clip cleared, transition temporarily "none"
            env.flushOneRaf();
            const frame2Size =
              root.style.getPropertyValue("--erga-lay-w") == "1.1" &&
              root.style.getPropertyValue("--erga-lay-h") == "1.1" &&
              root.style.getPropertyValue("--erga-x") == "" &&
              root.style.getPropertyValue("--erga-clip") == "" &&
              env.frameEl.style.transition == "none";
            // Frame 3: transition restored to ""
            env.flushOneRaf();
            const frame3TransCleared = env.frameEl.style.transition == "";

            // Cmd/Ctrl+0 while zoomed resets to 100%, removes storage key, hides buttons
            const resetZoomed = makeEvent("keydown", { key: "0", ...modKey() });
            env.dispatchWindow(resetZoomed);
            env.flushRaf();
            env.flushRaf();
            const resetDone =
              resetZoomed.defaultPrevented &&
              resetZoomed.stopped &&
              root.style.getPropertyValue("--erga-zoom") == "" &&
              root.style.getPropertyValue("--erga-lay-w") == "" &&
              root.style.getPropertyValue("--erga-lay-h") == "" &&
              !root.classList.contains("erga-zoomed") &&
              ui.btn.hidden &&
              ui.pill.hidden &&
              ui.said.textContent == "Zoom 100%" &&
              (h.storageThrows || !env.storage.has("erga:zoom:v1:doc-z1"));

            if (
              keysHintOk &&
              initHidden &&
              reset100Browser &&
              stepIn.defaultPrevented &&
              aimSentFirst &&
              saved11 &&
              said11 &&
              toast11 &&
              frame1ScaleOnly &&
              frame2Size &&
              frame3TransCleared &&
              resetDone
            ) {
              outcome = h.kind;
              observe("reach", "zoom:two-frame-split");
              observe("reach", "zoom:reset");
            }
          } else if (h.kind == "pinch-rest-touch-and-window-zoom") {
            // Loaded initial 1.25 from storage (or 1 when storageThrows)
            env.flushRaf();
            env.flushRaf();
            const startLevel = h.storageThrows ? 1 : 1.25;
            const initLoadedOk = lastZoomed()?.zoom == startLevel;

            // Boundary: visualViewport.scale == 1.01 is NOT window-zoomed
            env.setViewportScale(1.01);
            const boundaryNotPinched = !root.classList.contains("erga-vv-pinched") && lastZoomed()?.pinched === false;

            // Ctrl+wheel pinch over frame (anchors to pointer -> non-zero x/y) vs over bars (centered)
            env.doc.pointTarget = env.frameEl;
            const wheelEv = makeEvent("wheel", { ctrlKey: true, deltaY: -20, deltaMode: 0, cancelable: true, clientX: 160, clientY: 168 });
            env.dispatchWindow(wheelEv);
            const xAfterFramePinch = parseFloat(root.style.getPropertyValue("--erga-x") || "0");
            const yAfterFramePinch = parseFloat(root.style.getPropertyValue("--erga-y") || "0");
            const pinchingNow =
              wheelEv.defaultPrevented && root.classList.contains("erga-zooming") && xAfterFramePinch < 0 && yAfterFramePinch < 0;
            // Pinch over bars uses null (centered)
            env.doc.pointTarget = env.doc.body;
            const wheelBars = makeEvent("wheel", { ctrlKey: true, deltaY: -10, deltaMode: 0, cancelable: true, clientX: 10, clientY: 10 });
            env.dispatchWindow(wheelBars);
            env.advanceTimers(REST_MS);
            env.flushRaf();
            env.flushRaf();
            const settledAfterRest =
              wheelBars.defaultPrevented && !root.classList.contains("erga-zooming") && (lastZoomed()?.zoom ?? 0) > startLevel;

            // Touch pinch over frame zooms; 1-finger / touchend / touchcancel / #agent / defaultPrevented ignored
            env.doc.pointTarget = env.frameEl;
            const lvlBeforeTouch = lastZoomed()?.zoom ?? 1;
            env.dispatchWindow(
              makeEvent("touchstart", {
                target: env.frameEl,
                touches: [{ screenX: 0, screenY: 0, clientX: 100, clientY: 100 }],
              })
            );
            const tmOne = makeEvent("touchmove", {
              target: env.frameEl,
              touches: [{ screenX: 10, screenY: 0, clientX: 110, clientY: 100 }],
            });
            env.dispatchWindow(tmOne);
            env.dispatchWindow(
              makeEvent("touchstart", {
                target: env.frameEl,
                touches: [
                  { screenX: 0, screenY: 0, clientX: 100, clientY: 100 },
                  { screenX: 100, screenY: 0, clientX: 200, clientY: 100 },
                ],
              })
            );
            const tmPrev = makeEvent("touchmove", {
              target: env.frameEl,
              touches: [
                { screenX: 0, screenY: 0, clientX: 100, clientY: 100 },
                { screenX: 110, screenY: 0, clientX: 210, clientY: 100 },
              ],
            });
            tmPrev.preventDefault();
            env.dispatchWindow(tmPrev);
            const tm = makeEvent("touchmove", {
              target: env.frameEl,
              touches: [
                { screenX: 0, screenY: 0, clientX: 100, clientY: 100 },
                { screenX: 120, screenY: 0, clientX: 220, clientY: 100 },
              ],
            });
            env.dispatchWindow(tm);
            const touchZoomed = !tmOne.defaultPrevented && tm.defaultPrevented && (lastZoomed()?.zoom ?? 0) > lvlBeforeTouch;
            // touchend drops to 1 finger -> clears touchSpan
            env.dispatchWindow(
              makeEvent("touchend", { target: env.frameEl, touches: [{ screenX: 0, screenY: 0, clientX: 100, clientY: 100 }] })
            );
            const tmAfterEnd = makeEvent("touchmove", {
              target: env.frameEl,
              touches: [
                { screenX: 0, screenY: 0, clientX: 100, clientY: 100 },
                { screenX: 140, screenY: 0, clientX: 240, clientY: 100 },
              ],
            });
            env.dispatchWindow(tmAfterEnd);
            // touchcancel clears touchSpan too; touch inside #agent is ignored
            env.dispatchWindow(
              makeEvent("touchstart", {
                target: env.frameEl,
                touches: [
                  { screenX: 0, screenY: 0, clientX: 10, clientY: 10 },
                  { screenX: 100, screenY: 0, clientX: 110, clientY: 10 },
                ],
              })
            );
            env.dispatchWindow(makeEvent("touchcancel", { touches: [] }));
            const tmAfterCancel = makeEvent("touchmove", {
              target: env.frameEl,
              touches: [
                { screenX: 0, screenY: 0, clientX: 10, clientY: 10 },
                { screenX: 140, screenY: 0, clientX: 150, clientY: 10 },
              ],
            });
            env.dispatchWindow(tmAfterCancel);
            env.dispatchWindow(
              makeEvent("touchstart", {
                target: ui.agentChild,
                touches: [
                  { screenX: 0, screenY: 0, clientX: 10, clientY: 10 },
                  { screenX: 100, screenY: 0, clientX: 110, clientY: 10 },
                ],
              })
            );
            const tmAgent = makeEvent("touchmove", {
              target: ui.agentChild,
              touches: [
                { screenX: 0, screenY: 0, clientX: 10, clientY: 10 },
                { screenX: 150, screenY: 0, clientX: 160, clientY: 10 },
              ],
            });
            env.dispatchWindow(tmAgent);
            const agentIgnored = !tmAfterEnd.defaultPrevented && !tmAfterCancel.defaultPrevented && !tmAgent.defaultPrevented;
            env.advanceTimers(REST_MS);
            env.flushRaf();
            env.flushRaf();

            // visualViewport.scale > 1.01 -> erga-vv-pinched, wheel & touch pinches left to browser, Cmd+0 passes through to browser
            env.setViewportScale(1.5);
            const vvClassOn = root.classList.contains("erga-vv-pinched") && lastZoomed()?.pinched === true;
            const vvWheel = makeEvent("wheel", { ctrlKey: true, deltaY: -10, deltaMode: 0, cancelable: true, clientX: 200, clientY: 200 });
            env.dispatchWindow(vvWheel);
            env.dispatchWindow(
              makeEvent("touchstart", {
                target: env.frameEl,
                touches: [
                  { screenX: 0, screenY: 0, clientX: 10, clientY: 10 },
                  { screenX: 100, screenY: 0, clientX: 110, clientY: 10 },
                ],
              })
            );
            const vvTouch = makeEvent("touchmove", {
              target: env.frameEl,
              touches: [
                { screenX: 0, screenY: 0, clientX: 10, clientY: 10 },
                { screenX: 140, screenY: 0, clientX: 150, clientY: 10 },
              ],
            });
            env.dispatchWindow(vvTouch);
            const vvReset = makeEvent("keydown", { key: "0", ...modKey() });
            env.dispatchWindow(vvReset);
            env.flushRaf();
            const vvGuardsOk =
              vvClassOn && !vvWheel.defaultPrevented && !vvTouch.defaultPrevented && !vvReset.defaultPrevented && lastZoomed()?.zoom == 1;

            if (initLoadedOk && boundaryNotPinched && pinchingNow && settledAfterRest && touchZoomed && agentIgnored && vvGuardsOk) {
              outcome = h.kind;
              observe("reach", "zoom:pinch-rest");
              observe("reach", "zoom:window-zoomed");
            }
          } else if (h.kind == "menu-open-pos-arrows-escape-outside") {
            // Zoom to 110% first so button is visible
            env.dispatchWindow(makeEvent("keydown", { key: "=", ...modKey() }));
            env.flushRaf();
            env.flushRaf();
            // Click #btn-zoom (top=10 < 400 -> below; left = 760-180 = 580px) and verify stopPropagation
            const openClick = makeEvent("click", { target: ui.btn });
            ui.btn.dispatchEvent(openClick);
            const openedBelow =
              openClick.stopped &&
              !ui.menu.hidden &&
              ui.btn.getAttribute("aria-expanded") == "true" &&
              ui.menu.style.top == "46px" &&
              ui.menu.style.left == "580px";
            // Clicking same opener toggles closed and resets aria-expanded
            ui.btn.click();
            const toggledClosed = ui.menu.hidden && ui.btn.getAttribute("aria-expanded") == "false";
            ui.btn.click();
            // Clicking non-button inside menu does nothing; pointerdown inside menu/opener does NOT close
            ui.menu.dispatchEvent(makeEvent("click", { target: ui.lvl }));
            env.doc.dispatchEvent(makeEvent("pointerdown", { target: ui.inBtn }));
            env.doc.dispatchEvent(makeEvent("pointerdown", { target: ui.btn }));
            const stayedOpenInside = !ui.menu.hidden;
            // Click .zm-in inside menu -> zooms to 125% and keeps menu open
            ui.menu.dispatchEvent(makeEvent("click", { target: ui.inBtn }));
            env.flushRaf();
            env.flushRaf();
            const inSteppedOpen = !ui.menu.hidden && ui.lvl.textContent == "125%";
            // Click .zm-out inside menu -> steps back to 110% and keeps menu open
            ui.menu.dispatchEvent(makeEvent("click", { target: ui.outBtn }));
            env.flushRaf();
            env.flushRaf();
            const outSteppedOpen = !ui.menu.hidden && ui.lvl.textContent == "110%";
            // ArrowDown / ArrowUp cycle buttons (including wrap from 0 -> last) & stopImmediatePropagation; unrelated key ignored
            ui.outBtn.focus();
            const auWrap = makeEvent("keydown", { key: "ArrowUp" });
            env.dispatchWindow(auWrap);
            const wrappedLast = auWrap.defaultPrevented && env.doc.activeElement == ui.p150;
            const adWrap = makeEvent("keydown", { key: "ArrowDown" });
            env.dispatchWindow(adWrap);
            const ad = makeEvent("keydown", { key: "ArrowDown" });
            env.dispatchWindow(ad);
            const downMoved = ad.defaultPrevented && ad.immediateStopped && env.doc.activeElement == ui.inBtn;
            const au = makeEvent("keydown", { key: "ArrowUp" });
            env.dispatchWindow(au);
            const upMoved = au.defaultPrevented && env.doc.activeElement == ui.outBtn;
            const otherKey = makeEvent("keydown", { key: "a" });
            env.dispatchWindow(otherKey);
            const otherIgnored = !otherKey.defaultPrevented && !ui.menu.hidden;
            // Escape closes menu and returns focus to opener (#btn-zoom)
            const esc = makeEvent("keydown", { key: "Escape" });
            env.dispatchWindow(esc);
            const escClosed =
              esc.defaultPrevented &&
              esc.immediateStopped &&
              ui.menu.hidden &&
              ui.btn.getAttribute("aria-expanded") == "false" &&
              env.doc.activeElement == ui.btn;
            // Click #zoom-pill (top=750 > 400 -> above; right=1196 clamped to innerWidth-180-12 = 808px)
            ui.pill.click();
            const openedAbove = !ui.menu.hidden && ui.menu.style.top == "602px" && ui.menu.style.left == "808px";
            // Outside pointerdown closes menu
            env.doc.dispatchEvent(makeEvent("pointerdown", { target: env.doc.body }));
            const outsideClosed = ui.menu.hidden;
            // Reopen and pick [data-level="1.5"] -> closes menu, sets 150%, marks aria-checked, focuses frame
            ui.btn.click();
            ui.menu.dispatchEvent(makeEvent("click", { target: ui.p150 }));
            env.flushRaf();
            env.flushRaf();
            const picked150 =
              ui.menu.hidden &&
              ui.lvl.textContent == "150%" &&
              ui.p150.getAttribute("aria-checked") == "true" &&
              env.doc.activeElement == env.frameEl;
            // Reopening focuses the aria-checked item (p150), then Cmd+0 resets & auto-closes menu
            ui.btn.click();
            const focusedChecked = env.doc.activeElement == ui.p150;
            env.dispatchWindow(makeEvent("keydown", { key: "0", ...modKey() }));
            env.flushRaf();
            env.flushRaf();
            const autoClosedAt100 = ui.menu.hidden && ui.btn.hidden;

            if (
              openedBelow &&
              toggledClosed &&
              stayedOpenInside &&
              inSteppedOpen &&
              outSteppedOpen &&
              wrappedLast &&
              adWrap.defaultPrevented &&
              downMoved &&
              upMoved &&
              otherIgnored &&
              escClosed &&
              openedAbove &&
              outsideClosed &&
              picked150 &&
              focusedChecked &&
              autoClosedAt100
            ) {
              outcome = h.kind;
              observe("reach", "zoom:menu-flow");
            }
          } else {
            // Untrusted & malformed page messages ignored
            const countBefore = env.sent.length;
            env.dispatchPageMessage({ type: "erga-zooms", on: true }, false);
            env.dispatchPageMessage({ type: "not-a-valid-msg" }, true);
            const untrustedIgnored = !root.classList.contains("erga-page-zooms") && env.sent.length == countBefore;

            // Self-zooming page (erga-zooms: true): draws at 100%, forwards step & reset as erga-page-zoom, skips erga-zoom-aim
            env.dispatchPageMessage({ type: "erga-zooms", on: true }, true);
            const selfZoomClass = root.classList.contains("erga-page-zooms") && lastZoomed()?.zoom == 1;
            env.dispatchWindow(makeEvent("keydown", { key: "=", ...modKey() }));
            const fwdStep =
              (env.sent.at(-1)?.msg as { type?: string; by?: number })?.type == "erga-page-zoom" &&
              (env.sent.at(-1)?.msg as { by?: number })?.by == 1.25;
            const selfReset = makeEvent("keydown", { key: "0", ...modKey() });
            env.dispatchWindow(selfReset);
            const fwdReset =
              selfReset.defaultPrevented &&
              (env.sent.at(-1)?.msg as { type?: string; by?: number })?.type == "erga-page-zoom" &&
              (env.sent.at(-1)?.msg as { by?: number })?.by == 0;

            // erga-hello clears zoomsItself & fits, re-observes frame, resets dedup so erga-zoomed is re-sent
            const beforeHello = env.sent.length;
            env.dispatchPageMessage({ type: "erga-hello" }, true);
            const afterHello = env.sent.length;
            // Duplicate draw without state change is deduplicated (erga-full event when not fullscreen)
            env.dispatchWindow(makeEvent("erga-full"));
            const helloResetOk = !root.classList.contains("erga-page-zooms") && afterHello > beforeHello && env.sent.length == afterHello;

            // Deck mode (erga-steps: true) + erga-zoom-key + erga-zoom with (x,y) + erga-pan + clip inset
            env.dispatchPageMessage({ type: "erga-steps", on: true }, true);
            env.dispatchPageMessage({ type: "erga-zoom-key", dir: 1 }, true);
            env.dispatchPageMessage({ type: "erga-zoom", zoom: { step: 1 }, x: 100, y: 120 }, true);
            const xBeforePan = parseFloat(root.style.getPropertyValue("--erga-x") || "0");
            const yBeforePan = parseFloat(root.style.getPropertyValue("--erga-y") || "0");
            env.dispatchPageMessage({ type: "erga-pan", dx: 20, dy: 15 }, true);
            const xAfterPan = parseFloat(root.style.getPropertyValue("--erga-x") || "0");
            const yAfterPan = parseFloat(root.style.getPropertyValue("--erga-y") || "0");
            const deckOk =
              lastZoomed()?.keep == "all" &&
              xAfterPan != xBeforePan &&
              yAfterPan != yBeforePan &&
              root.style.getPropertyValue("--erga-clip").startsWith("inset(");
            // erga-zoom without x,y and erga-zoom-key dir -1
            env.dispatchPageMessage({ type: "erga-zoom", zoom: { step: -1 } }, true);
            env.dispatchPageMessage({ type: "erga-zoom-key", dir: -1 }, true);
            env.flushRaf();
            env.flushRaf();

            // Exit deck mode, enter editing mode -> keep == "width" on wide screen, "none" on narrow phone
            env.dispatchPageMessage({ type: "erga-steps", on: false }, true);
            env.doc.body.classList.add("erga-editing");
            env.triggerMutation();
            env.flushRaf();
            env.flushRaf();
            const editWideOk = lastZoomed()?.keep == "width";
            env.setNarrow(true);
            env.flushRaf();
            env.flushRaf();
            const editNarrowOk = lastZoomed()?.keep == "none";
            env.setNarrow(false);
            env.doc.body.classList.add("erga-closing");
            env.triggerMutation();
            env.flushRaf();
            env.flushRaf();
            const closingReflowsOk = lastZoomed()?.keep == "none";

            // Window resize & ResizeObserver coalesce into one sizeRaf
            ui.place.width = 900;
            env.dispatchWindow(makeEvent("resize"));
            env.triggerResize();
            env.flushRaf();
            const resizedOk = lastZoomed()?.shows?.right == 900;

            // Fullscreen disables zoom (clears x/y/zoom, keep="none"), ignores keys & wheel
            env.dispatchWindow(makeEvent("keydown", { key: "=", ...modKey() }));
            env.flushRaf();
            env.flushRaf();
            root.classList.add("erga-full");
            env.dispatchWindow(makeEvent("erga-full"));
            const fullKey = makeEvent("keydown", { key: "=", ...modKey() });
            env.dispatchWindow(fullKey);
            const fullWheel = makeEvent("wheel", {
              ctrlKey: true,
              deltaY: -20,
              deltaMode: 0,
              cancelable: true,
              clientX: 200,
              clientY: 200,
            });
            env.dispatchWindow(fullWheel);
            const fullOk =
              lastZoomed()?.off === true &&
              lastZoomed()?.zoom == 1 &&
              lastZoomed()?.keep == "none" &&
              root.style.getPropertyValue("--erga-x") == "" &&
              root.style.getPropertyValue("--erga-y") == "" &&
              !fullKey.defaultPrevented &&
              !fullWheel.defaultPrevented;

            if (
              untrustedIgnored &&
              selfZoomClass &&
              fwdStep &&
              fwdReset &&
              helloResetOk &&
              deckOk &&
              editWideOk &&
              editNarrowOk &&
              closingReflowsOk &&
              resizedOk &&
              fullOk
            ) {
              outcome = h.kind;
              observe("reach", "zoom:page-zooms");
              observe("reach", "zoom:deck-edit-full");
            }
          }
        } finally {
          env.teardown();
        }

        observe("zoom", { outcome });
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "zoom")?.value;
    return differs("viewer-zoom-protocol", "zoom", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "two-frame-split-violation-caught",
      law: "viewer-zoom-protocol",
      history: "zoom-keys-two-frame-trap-and-save",
      corrupt: (trace) => trace.map((o) => (o.checkpoint == "zoom" ? { ...o, value: { outcome: "bad" } } : o)),
    },
  ],
});

// ================================================================ 2. client/viewer/viewer.ts

const BootCaseSchema = Schema.Literals(["full-config-boot-print-llm-select", "minimal-boot-no-config-no-ver"]);
const BootHistorySchema = Schema.Struct({
  kind: BootCaseSchema,
});
type BootHistory = typeof BootHistorySchema.Type;

defineOracle({
  id: "client.viewer.boot",
  owns: ["client/viewer/viewer.ts"],
  law: {
    id: "viewer-boot-and-bridges",
    statement:
      "viewer.ts mounts all viewer subsystems from #erga-viewer data-config, sends erga-sync on boot, delegates Cmd/Ctrl+P to erga-print, bridges trusted erga-llm messages to llmFetch with optional erga-llm-token, manages shell-selecting on primary mouse drag and clears selection on blur into #frame, and calls ergaLayoutEarly on resize only before ergaLayout loads.",
    authority: "client/viewer/viewer.ts",
  },
  arbitrary: Arbitrary.schema(BootHistorySchema),
  histories: {
    fixedSeeds: [],
    runs: 1,
    fixed: [
      {
        name: "viewer-boot-full-config-print-llm-select",
        enters: ["boot:synced", "boot:print", "boot:llm", "boot:select"],
        history: { kind: "full-config-boot-print-llm-select" },
      },
      {
        name: "viewer-boot-minimal",
        enters: ["boot:synced"],
        history: { kind: "minimal-boot-no-config-no-ver" },
      },
    ],
  },
  states: ["boot:synced", "boot:print", "boot:llm", "boot:select"],
  model: (h: BootHistory) => ({
    outcome: h.kind,
  }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h, observe) => {
        const llmCalls: Array<{ url: string; body: Record<string, unknown> | null }> = [];
        const env = createViewerEnv({
          docId: "doc-77",
          address: "/ada/doc-77",
          base: "/d/doc-77",
          pagesOrigin: "https://pages.example.com",
          page: "index.html",
          search: "?q=1",
          hash: "#top",
          ver: h.kind == "full-config-boot-print-llm-select" ? "v1" : undefined,
          llmToken: h.kind == "full-config-boot-print-llm-select" ? "pub-llm-tok" : undefined,
          fakeTimers: true,
          mockWs: true,
          fetchHandler: async (url, init) => {
            if (url.includes("/api/llm")) {
              const parsed = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
              llmCalls.push({ url, body: parsed });
              return Response.json({ text: "hello from model" });
            }
            return new Response("ok", { status: 200 });
          },
        });
        let outcome = "bad";
        try {
          const bar = env.doc.createElement("div");
          bar.id = "bar";
          bar.className = "erga-view-buttons";
          env.doc.body.appendChild(bar);
          const iconEl = env.doc.createElement("link");
          iconEl.setAttribute("rel", "icon");
          iconEl.setAttribute("href", "/default.ico");
          env.doc.head.appendChild(iconEl);
          const btnEdit = env.doc.createElement("a");
          btnEdit.className = "erga-edit-button";
          btnEdit.href = "https://erga.example.com/ada/doc-77?edit";
          env.doc.body.appendChild(btnEdit);
          const btnTree = env.doc.createElement("button");
          btnTree.className = "erga-tree-btn";
          env.doc.body.appendChild(btnTree);
          const cardTree = env.doc.createElement("div");
          cardTree.id = "erga-tree";
          cardTree.hidden = true;
          env.doc.body.appendChild(cardTree);
          const room = env.doc.createElement("div");
          room.className = "erga-canvas";
          room.appendChild(env.doc.createElement("div"));
          env.doc.body.appendChild(room);
          const band = env.doc.createElement("div");
          band.id = "band";
          env.doc.body.appendChild(band);
          const canvas = env.doc.createElement("div");
          canvas.id = "canvas";
          env.doc.body.appendChild(canvas);
          if (h.kind == "full-config-boot-print-llm-select") {
            const cfgEl = env.doc.createElement("div");
            cfgEl.id = "erga-viewer";
            cfgEl.setAttribute(
              "data-config",
              JSON.stringify({
                iconBase: "/d/doc-77/raw",
                edit: { scripts: ["/edit.js"], built: { "edit.js": "/edit.js" } },
                commenter: { name: "Ada" },
                tree: { script: "/tree.js", address: "/ada/doc-77", query: "" },
              })
            );
            env.doc.body.appendChild(cfgEl);
          }

          let earlyCalls = 0;
          const g = globalThis as Record<string, unknown>;
          g.ergaLayoutEarly = () => {
            earlyCalls++;
          };

          mountViewer();

          const synced = env.sent.some((s) => (s.msg as { type?: string })?.type == "erga-sync");
          if (synced) observe("reach", "boot:synced");

          if (h.kind == "minimal-boot-no-config-no-ver") {
            // Minimal boot: no WS from live, no edit/tree actions on click, no token passed on llm ask
            env.doc.dispatchEvent(makeEvent("click", { target: btnEdit, button: 0 }));
            btnTree.click();
            env.dispatchPageMessage({ type: "erga-llm", id: 2, op: "ask", messages: [{ role: "user", content: "ping" }] }, true);
            for (let i = 0; i < 6; i++) await Promise.resolve();
            const minLlm = llmCalls.length == 1 && llmCalls[0]?.body?.token === undefined && llmCalls[0]?.body?.document == "doc-77";
            if (synced && env.sockets.length == 0 && !env.doc.body.classList.contains("erga-editing") && cardTree.hidden && minLlm)
              outcome = h.kind;
          } else {
            // Let mountComment's dynamic import of shell-room settle while env is live
            for (let i = 0; i < 20 && !env.sockets.some((s) => s.url.includes("comments=1")); i++) await Promise.resolve();
            // Verify optional subsystems mounted from data-config & erga-ver:
            const liveWsOk = env.sockets.some((s) => s.url.includes("/d/doc-77") && !s.url.includes("comments=1"));
            const commentWsOk = env.sockets.some((s) => s.url.includes("/d/doc-77/api/room") && s.url.includes("comments=1"));
            env.dispatchPageMessage({ type: "erga-head", title: "Page", icon: "https://pages.example.com/fav.png" }, true);
            const navIconOk = iconEl.href == "/d/doc-77/raw/fav.png";
            env.doc.dispatchEvent(makeEvent("click", { target: btnEdit, button: 0 }));
            const editMountedOk = env.doc.body.classList.contains("erga-editing");
            btnTree.click();
            const treeMountedOk = !cardTree.hidden && btnTree.getAttribute("aria-expanded") == "true";
            env.dispatchPageMessage({ type: "erga-commenting" }, true);
            const commentMountedOk = commentWsOk && env.doc.body.classList.contains("erga-commenting");

            // Resize calls ergaLayoutEarly only when !window.ergaLayout
            env.dispatchWindow(makeEvent("resize"));
            const earlyBefore = earlyCalls == 1;
            g.ergaLayout = { active: true };
            env.dispatchWindow(makeEvent("resize"));
            const earlyStoppedAfter = earlyCalls == 1;

            // Cmd/Ctrl+P sends erga-print; Shift/Alt/wrong-key/wrong-mod ignored
            const printEv = makeEvent("keydown", { key: "P", ...modKey(), shiftKey: false, altKey: false });
            env.dispatchWindow(printEv);
            const printShiftEv = makeEvent("keydown", { key: "p", ...modKey(), shiftKey: true, altKey: false });
            env.dispatchWindow(printShiftEv);
            const printAltEv = makeEvent("keydown", { key: "p", ...modKey(), shiftKey: false, altKey: true });
            env.dispatchWindow(printAltEv);
            const printNoModEv = makeEvent("keydown", { key: "p", metaKey: false, ctrlKey: false, shiftKey: false, altKey: false });
            env.dispatchWindow(printNoModEv);
            const printOtherEv = makeEvent("keydown", { key: "k", ...modKey(), shiftKey: false, altKey: false });
            env.dispatchWindow(printOtherEv);
            const printCount = env.sent.filter((s) => (s.msg as { type?: string })?.type == "erga-print").length;
            const printOk =
              printEv.defaultPrevented &&
              !printShiftEv.defaultPrevented &&
              !printAltEv.defaultPrevented &&
              !printNoModEv.defaultPrevented &&
              !printOtherEv.defaultPrevented &&
              printCount == 1;
            if (printOk) observe("reach", "boot:print");

            // mountLlm: untrusted ignored, non-llm ignored, trusted calls llmFetch with token, replies erga-llm-answer
            env.dispatchPageMessage({ type: "erga-llm", id: 1, op: "ask", messages: [{ role: "user", content: "no" }] }, false);
            env.dispatchPageMessage({ type: "erga-press" }, true);
            env.dispatchPageMessage({ type: "erga-llm", id: 7, op: "ask", messages: [{ role: "user", content: "hi" }] }, true);
            for (let i = 0; i < 6; i++) await Promise.resolve();
            const llmReply = env.sent.find(
              (s) => (s.msg as { type?: string; id?: number })?.type == "erga-llm-answer" && (s.msg as { id?: number })?.id == 7
            )?.msg as { answer?: { ok?: boolean; result?: { text?: string } } } | undefined;
            const llmOk =
              llmCalls.length == 1 &&
              llmCalls[0]?.body?.token == "pub-llm-tok" &&
              llmCalls[0]?.body?.document == "doc-77" &&
              llmReply?.answer?.ok === true &&
              llmReply?.answer?.result?.text == "hello from model";
            if (llmOk) observe("reach", "boot:llm");

            // mountSelect: primary mouse on selectable adds shell-selecting; userSelect=none/right-click/touch ignored; pointerup/pointercancel/blur remove; blur into #frame clears selection
            const selectable = env.doc.createElement("p");
            const unselectable = env.doc.createElement("span");
            unselectable.style.userSelect = "none";
            env.dispatchWindow(makeEvent("pointerdown", { button: 2, pointerType: "mouse", target: selectable }));
            const rightIgnored = !env.doc.body.classList.contains("shell-selecting");
            env.dispatchWindow(makeEvent("pointerdown", { button: 0, pointerType: "touch", target: selectable }));
            const touchIgnored = !env.doc.body.classList.contains("shell-selecting");
            env.dispatchWindow(makeEvent("pointerdown", { button: 0, pointerType: "mouse", target: unselectable }));
            const noneIgnored = !env.doc.body.classList.contains("shell-selecting");
            env.dispatchWindow(makeEvent("pointerdown", { button: 0, pointerType: "mouse", target: selectable }));
            const dragAdded = env.doc.body.classList.contains("shell-selecting");
            env.dispatchWindow(makeEvent("pointerup"));
            const upRemoved = !env.doc.body.classList.contains("shell-selecting");
            env.dispatchWindow(makeEvent("pointerdown", { button: 0, pointerType: "mouse", target: selectable }));
            env.dispatchWindow(makeEvent("pointercancel"));
            const cancelRemoved = !env.doc.body.classList.contains("shell-selecting");
            env.dispatchWindow(makeEvent("pointerdown", { button: 0, pointerType: "mouse", target: selectable }));
            env.doc.activeElement = selectable as MockEl;
            env.dispatchWindow(makeEvent("blur"));
            const blurNoClear = !env.doc.body.classList.contains("shell-selecting") && env.selectionCleared == 0;
            env.doc.activeElement = env.frameEl;
            env.dispatchWindow(makeEvent("blur"));
            const blurFrameCleared = env.selectionCleared == 1;
            const selectOk =
              rightIgnored && touchIgnored && noneIgnored && dragAdded && upRemoved && cancelRemoved && blurNoClear && blurFrameCleared;
            if (selectOk) observe("reach", "boot:select");

            const checks = {
              synced,
              liveWsOk,
              navIconOk,
              editMountedOk,
              treeMountedOk,
              commentMountedOk,
              earlyBefore,
              earlyStoppedAfter,
              printOk,
              llmOk,
              selectOk,
            };
            const failed = Object.entries(checks)
              .filter(([, ok]) => !ok)
              .map(([k]) => k);
            outcome = failed.length == 0 ? h.kind : `bad:${failed.join(",")}`;
          }
        } finally {
          env.teardown();
        }

        observe("boot", { outcome });
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "boot")?.value;
    return differs("viewer-boot-and-bridges", "boot", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "missing-sync-or-print-caught",
      law: "viewer-boot-and-bridges",
      history: "viewer-boot-full-config-print-llm-select",
      corrupt: (trace) => trace.map((o) => (o.checkpoint == "boot" ? { ...o, value: { outcome: "bad" } } : o)),
    },
  ],
});
