// Sibling laws for client/viewer/full.ts and client/viewer/find.ts.
// Imported by dev/oracles/client/client-viewer.oracle.test.ts.

import { Arbitrary, Schema } from "effect";
import { mountFind } from "../../../client/viewer/find.ts";
import { mountFull } from "../../../client/viewer/full.ts";
import { isMac } from "../../../shared/browser/app-keys.ts";
import { defineOracle, differs, pass } from "../index.ts";
import { createViewerEnv, makeEvent, MockInputEl, MockTextareaEl } from "./viewer-dom-harness.ts";

// ================================================================ 1. client/viewer/full.ts

const FullHistorySchema = Schema.Struct({
  fsApi: Schema.Literals(["standard", "rejects", "webkit", "none"]),
  trigger: Schema.Literals(["button", "page-active", "page-no-activation"]),
  keyTarget: Schema.Literals(["body", "input", "editable"]),
  backState: Schema.Literals(["connected-btn", "detached-btn", "body"]),
});
type FullHistory = typeof FullHistorySchema.Type;

defineOracle({
  id: "client.viewer.full",
  owns: ["client/viewer/full.ts"],
  law: {
    id: "viewer-fullscreen-protocol",
    statement:
      "mountFull forwards unmodified ArrowLeft/ArrowRight outside editable/form targets, guards page-requested fullscreen by userActivation, falls back to over-window mode only when a page asked and fullscreen is unavailable/rejected, and restores prior connected non-body focus on exit.",
    authority: "client/viewer/full.ts",
  },
  arbitrary: Arbitrary.schema(FullHistorySchema),
  histories: {
    fixedSeeds: [3305, 3306],
    runs: 20,
    fixed: [
      {
        name: "full-standard-button-toggle",
        enters: ["full:entered", "full:left", "arrow:forwarded"],
        history: { fsApi: "standard", trigger: "button", keyTarget: "body", backState: "connected-btn" },
      },
      {
        name: "full-rejects-page-falls-back-over",
        enters: ["full:entered", "full:left", "arrow:suppressed"],
        history: { fsApi: "rejects", trigger: "page-active", keyTarget: "input", backState: "detached-btn" },
      },
      {
        name: "full-none-page-active-over",
        enters: ["full:entered", "full:left", "arrow:suppressed"],
        history: { fsApi: "none", trigger: "page-active", keyTarget: "editable", backState: "body" },
      },
      {
        name: "full-page-blocked-no-activation",
        enters: ["full:denied"],
        history: { fsApi: "standard", trigger: "page-no-activation", keyTarget: "body", backState: "connected-btn" },
      },
      {
        name: "full-webkit-button-toggle",
        enters: ["full:entered", "full:left"],
        history: { fsApi: "webkit", trigger: "button", keyTarget: "body", backState: "connected-btn" },
      },
      {
        name: "full-rejects-button-no-over",
        enters: ["full:denied"],
        history: { fsApi: "rejects", trigger: "button", keyTarget: "body", backState: "connected-btn" },
      },
    ],
  },
  states: ["full:entered", "full:left", "full:denied", "arrow:forwarded", "arrow:suppressed"],
  model: (h: FullHistory) => {
    const can = h.fsApi != "none";
    const entered = h.trigger == "page-no-activation" ? false : h.trigger == "button" ? h.fsApi == "standard" || h.fsApi == "webkit" : true;
    return {
      canClass: can,
      arrowsForwarded: h.keyTarget == "body" ? ["ArrowRight", "ArrowLeft"] : [],
      mousedownGuardsOk: true,
      nonButtonClickIgnored: true,
      entered,
      frameFocusedOnEnter: entered,
      enterMsgOk: entered,
      askReportedOn: entered,
      dedupedChangeNoop: true,
      leftCleanly: true,
      focusRestored: entered && h.backState == "connected-btn",
      focusPreventScroll: entered && h.backState == "connected-btn",
      customEventCount: entered ? 2 : 0,
      untrustedAndUnknownIgnored: true,
    };
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h, observe) => {
        const env = createViewerEnv({
          userActive: h.trigger != "page-no-activation",
        });
        try {
          const root = env.doc.documentElement;
          const btn = env.doc.createElement("button");
          btn.className = "erga-full-button";
          env.doc.body.appendChild(btn);

          const prevFocusEl = env.doc.createElement("button");
          prevFocusEl.id = "prev-focus";
          env.doc.body.appendChild(prevFocusEl);
          env.doc.activeElement = h.backState == "body" ? env.doc.body : prevFocusEl;

          env.doc.fullscreenEnabled = h.fsApi == "standard" || h.fsApi == "rejects";
          env.doc.webkitFullscreenEnabled = h.fsApi == "webkit";

          if (h.fsApi == "standard") {
            root.requestFullscreen = async () => {
              env.doc.fullscreenElement = root;
              env.doc.dispatchEvent(makeEvent("fullscreenchange"));
            };
            env.doc.exitFullscreen = async () => {
              env.doc.fullscreenElement = null;
              env.doc.dispatchEvent(makeEvent("fullscreenchange"));
            };
          } else if (h.fsApi == "rejects") {
            root.requestFullscreen = () => Promise.reject(new Error("denied"));
            env.doc.exitFullscreen = async () => {};
          } else if (h.fsApi == "webkit") {
            root.webkitRequestFullscreen = () => {
              env.doc.webkitFullscreenElement = root;
              env.doc.dispatchEvent(makeEvent("webkitfullscreenchange"));
            };
            env.doc.webkitExitFullscreen = () => {
              env.doc.webkitFullscreenElement = null;
              env.doc.dispatchEvent(makeEvent("webkitfullscreenchange"));
            };
          }

          mountFull();
          const canClass = root.classList.contains("erga-can-full");

          // Keydown arrow forwarding test (+ all modifier/prevented suppressions)
          const keyTargetEl =
            h.keyTarget == "input"
              ? new MockInputEl("input", env.doc)
              : h.keyTarget == "editable"
                ? Object.assign(env.doc.createElement("div"), { isContentEditable: true })
                : env.doc.body;
          env.doc.dispatchEvent(makeEvent("keydown", { key: "ArrowRight", target: keyTargetEl }));
          env.doc.dispatchEvent(makeEvent("keydown", { key: "ArrowLeft", target: keyTargetEl }));
          env.doc.dispatchEvent(makeEvent("keydown", { key: "ArrowLeft", defaultPrevented: true, target: env.doc.body }));
          env.doc.dispatchEvent(makeEvent("keydown", { key: "ArrowLeft", altKey: true, target: env.doc.body }));
          env.doc.dispatchEvent(makeEvent("keydown", { key: "ArrowLeft", ctrlKey: true, target: env.doc.body }));
          env.doc.dispatchEvent(makeEvent("keydown", { key: "ArrowLeft", metaKey: true, target: env.doc.body }));
          env.doc.dispatchEvent(makeEvent("keydown", { key: "ArrowLeft", shiftKey: true, target: env.doc.body }));
          env.doc.dispatchEvent(makeEvent("keydown", { key: "ArrowUp", target: env.doc.body }));
          const arrowsForwarded = env.sent
            .filter((s) => (s.msg as { type: string }).type == "erga-arrow")
            .map((s) => (s.msg as { key: string }).key);
          observe("reach", arrowsForwarded.length > 0 ? "arrow:forwarded" : "arrow:suppressed");

          // Mousedown on button prevents default; mousedown & click on non-button do NOT
          const mdBtn = makeEvent("mousedown", { target: btn });
          const mdBody = makeEvent("mousedown", { target: env.doc.body });
          env.doc.dispatchEvent(mdBtn);
          env.doc.dispatchEvent(mdBody);
          const mousedownGuardsOk = mdBtn.defaultPrevented && !mdBody.defaultPrevented;

          const clickBody = makeEvent("click", { target: env.doc.body });
          env.doc.dispatchEvent(clickBody);
          const nonButtonClickIgnored = !clickBody.defaultPrevented && !root.classList.contains("erga-full");

          // Untrusted & unknown & unrelated messages ignored
          env.sent.length = 0;
          env.dispatchPageMessage({ type: "erga-full", on: true }, false);
          env.dispatchPageMessage({ type: "erga-unknown" }, true);
          env.dispatchPageMessage({ type: "erga-hello", deep: false }, true);
          const untrustedAndUnknownIgnored = !root.classList.contains("erga-full") && env.sent.length == 0;

          // Enter fullscreen
          const beforeFocusCount = prevFocusEl.focused;
          const beforeBodyFocusCount = env.doc.body.focused;
          const beforeFrameFocus = env.frameEl.focused;
          env.sent.length = 0;
          if (h.trigger == "button") {
            env.doc.dispatchEvent(makeEvent("click", { target: btn }));
          } else {
            env.dispatchPageMessage({ type: "erga-full", on: true });
          }
          await Promise.resolve();
          await Promise.resolve();

          const entered = root.classList.contains("erga-full");
          const frameFocusedOnEnter = env.frameEl.focused > beforeFrameFocus;
          const enterMsgOk = env.sent.some(
            (s) => (s.msg as { type: string; on?: boolean }).type == "erga-full" && (s.msg as { on?: boolean }).on === true
          );
          observe("reach", entered ? "full:entered" : "full:denied");

          // Duplicate fullscreenchange with no state change emits nothing
          const eventsBeforeDup = env.customEvents.length;
          env.doc.dispatchEvent(makeEvent("fullscreenchange"));
          const dedupedChangeNoop = env.customEvents.length == eventsBeforeDup;

          // erga-full-ask reports current state
          env.sent.length = 0;
          env.dispatchPageMessage({ type: "erga-full-ask" });
          const askReply = env.sent.find((s) => (s.msg as { type: string }).type == "erga-full")?.msg as { on: boolean } | undefined;
          const askReportedOn = Boolean(askReply?.on);

          if (h.backState == "detached-btn") prevFocusEl.remove();

          // Leave fullscreen
          if (entered) {
            if (h.trigger == "button") env.doc.dispatchEvent(makeEvent("click", { target: btn }));
            else env.dispatchPageMessage({ type: "erga-full", on: false });
            await Promise.resolve();
            await Promise.resolve();
            if (!root.classList.contains("erga-full")) observe("reach", "full:left");
          }
          const leftCleanly = !root.classList.contains("erga-full");
          const focusRestored =
            h.backState == "body" ? env.doc.body.focused > beforeBodyFocusCount : prevFocusEl.focused > beforeFocusCount;
          const focusPreventScroll =
            focusRestored && (prevFocusEl.focusOpts as { preventScroll?: boolean } | undefined)?.preventScroll === true;

          observe("full", {
            canClass,
            arrowsForwarded,
            mousedownGuardsOk,
            nonButtonClickIgnored,
            entered,
            frameFocusedOnEnter,
            enterMsgOk,
            askReportedOn,
            dedupedChangeNoop,
            leftCleanly,
            focusRestored,
            focusPreventScroll,
            customEventCount: env.customEvents.filter((e) => e.type == "erga-full").length,
            untrustedAndUnknownIgnored,
          });
        } finally {
          env.teardown();
        }
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "full")?.value;
    return differs("viewer-fullscreen-protocol", "full", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "unactivated-page-fullscreen-caught",
      law: "viewer-fullscreen-protocol",
      history: "full-page-blocked-no-activation",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint == "full" ? { ...o, value: { ...(o.value as Record<string, unknown>), entered: true } } : o)),
    },
  ],
});

// ================================================================ 2. client/viewer/find.ts

const FindHistorySchema = Schema.Struct({
  openVia: Schema.Literals(["shortcut-input-sel", "shortcut-textarea-sel", "shortcut-window-sel", "page-message"]),
  handoffType: Schema.Boolean,
  matchTotal: Schema.Literals([0, 3]),
  closeVia: Schema.Literals(["escape", "window-escape", "button"]),
});
type FindHistory = typeof FindHistorySchema.Type;

defineOracle({
  id: "client.viewer.find",
  owns: ["client/viewer/find.ts"],
  law: {
    id: "viewer-find-bar",
    statement:
      "mountFind lazily creates the accessible find bar, lets a second Cmd/Ctrl+F fall through to native find, seeds query from shell input/textarea/window selection, ignores IME composition, orders forwarded erga-find-type keystrokes ahead of direct typing, updates counter/live region, and restores doc focus on close.",
    authority: "client/viewer/find.ts",
  },
  arbitrary: Arbitrary.schema(FindHistorySchema),
  histories: {
    fixedSeeds: [3307, 3308],
    runs: 20,
    fixed: [
      {
        name: "find-shortcut-input-sel-matches-escape",
        enters: ["find:opened", "find:native-fallthrough", "find:matches-shown", "find:closed"],
        history: { openVia: "shortcut-input-sel", handoffType: true, matchTotal: 3, closeVia: "escape" },
      },
      {
        name: "find-textarea-sel-empty-matches-button",
        enters: ["find:opened", "find:native-fallthrough", "find:empty-shown", "find:closed"],
        history: { openVia: "shortcut-textarea-sel", handoffType: false, matchTotal: 0, closeVia: "button" },
      },
      {
        name: "find-window-sel-handoff-window-esc",
        enters: ["find:opened", "find:matches-shown", "find:closed"],
        history: { openVia: "shortcut-window-sel", handoffType: true, matchTotal: 3, closeVia: "window-escape" },
      },
      {
        name: "find-page-message-open",
        enters: ["find:opened", "find:empty-shown", "find:closed"],
        history: { openVia: "page-message", handoffType: true, matchTotal: 0, closeVia: "button" },
      },
    ],
  },
  states: ["find:opened", "find:native-fallthrough", "find:matches-shown", "find:empty-shown", "find:closed"],
  model: (h: FindHistory) => {
    const seed =
      h.openVia == "shortcut-input-sel"
        ? "alpha"
        : h.openVia == "shortcut-textarea-sel"
          ? "beta"
          : h.openVia == "shortcut-window-sel"
            ? "gamma"
            : "delta";
    const queryAfterTyping = h.handoffType ? "abz" : seed;
    return {
      lazyBeforeOpen: true,
      barA11yOk: true,
      composingIgnored: true,
      firstKeyPrevented: h.openVia != "page-message",
      secondKeyFallthrough: true,
      queryAfterTyping,
      directInputQuerySent: h.handoffType ? "az" : null,
      counterText: h.matchTotal > 0 ? "2 of 3" : "0 of 0",
      counterEmptyClass: h.matchTotal == 0,
      liveTextNonEmpty: true,
      stepDirsSent: h.matchTotal > 0 ? [1, -1, 1, -1, 1, -1, 1] : [],
      researchedOnHello: true,
      closedHidden: true,
      closeMsgSent: true,
      liveClearedOnClose: true,
      docFocusedOnClose: true,
      reopenFromSelfInputEmpty: true,
    };
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive: (h, observe) => {
        const env = createViewerEnv();
        try {
          mountFind();
          // Pre-open events must NOT create the bar eagerly
          env.dispatchPageMessage({ type: "erga-hello", deep: false });
          env.dispatchPageMessage({ type: "erga-unknown" });
          env.dispatchPageMessage({ type: "erga-find-open", selection: "evil" }, false);
          env.dispatchWindow(makeEvent("keydown", { key: "f", metaKey: isMac, ctrlKey: !isMac, isComposing: true }));
          const lazyBeforeOpen = env.doc.getElementById("erga-find") == null;

          // Seed selection depending on openVia
          if (h.openVia == "shortcut-input-sel") {
            const inp = new MockInputEl("input", env.doc);
            inp.id = "other-input";
            inp.value = "xx alpha yy";
            inp.setSelectionRange(3, 8);
            env.doc.body.appendChild(inp);
            env.doc.activeElement = inp;
          } else if (h.openVia == "shortcut-textarea-sel") {
            const ta = new MockTextareaEl("textarea", env.doc);
            ta.value = "one beta two";
            ta.setSelectionRange(4, 8);
            env.doc.body.appendChild(ta);
            env.doc.activeElement = ta;
          } else if (h.openVia == "shortcut-window-sel") {
            env.selection = { isCollapsed: false, text: "  gamma  " };
          }

          // Open find bar
          let firstKeyPrevented = false;
          if (h.openVia == "page-message") {
            env.dispatchPageMessage({ type: "erga-find-open", selection: "delta" });
          } else {
            const ev1 = makeEvent("keydown", { key: "f", metaKey: isMac, ctrlKey: !isMac });
            env.dispatchWindow(ev1);
            firstKeyPrevented = ev1.defaultPrevented && ev1.stopped;
          }

          const bar = env.doc.getElementById("erga-find")!;
          const input = env.doc.getElementById("erga-find-input") as MockInputEl;
          const countEl = env.doc.getElementById("erga-find-count")!;
          const liveEl = env.doc.getElementById("erga-find-live")!;
          const barA11yOk =
            bar.tagName == "DIV" &&
            bar.className == "erga-find" &&
            bar.getAttribute("role") == "search" &&
            bar.getAttribute("aria-label") == "Find in document";
          if (!bar.hidden) observe("reach", "find:opened");

          // Composing Enter / Escape and ordinary key "x" inside bar must NOT step or close
          const compEv = makeEvent("keydown", { key: "Escape", isComposing: true });
          bar.dispatchEvent(compEv);
          bar.dispatchEvent(makeEvent("keydown", { key: "x" }));
          const composingIgnored = !bar.hidden && !compEv.defaultPrevented;

          // Second Cmd/Ctrl+F while open must fall through to native browser find
          const ev2 = makeEvent("keydown", { key: "f", metaKey: isMac, ctrlKey: !isMac });
          env.dispatchWindow(ev2);
          const secondKeyFallthrough = !ev2.defaultPrevented;
          if (secondKeyFallthrough) observe("reach", "find:native-fallthrough");

          // Forwarded keystroke ordering + direct input event
          let directInputQuerySent: string | null = null;
          if (h.handoffType) {
            env.dispatchPageMessage({ type: "erga-find-type", text: "a" });
            env.sent.length = 0;
            input.value = "az";
            input.setSelectionRange(2, 2);
            input.dispatchEvent(makeEvent("input"));
            const directMsg = env.sent.find((s) => (s.msg as { type: string }).type == "erga-find")?.msg as { query?: string } | undefined;
            directInputQuerySent = directMsg?.query ?? null;
            env.dispatchPageMessage({ type: "erga-find-type", text: "b" });
          }
          const queryAfterTyping = input.value;

          // Matches state from frame
          env.dispatchPageMessage({
            type: "erga-find-state",
            query: queryAfterTyping,
            total: h.matchTotal,
            index: h.matchTotal > 0 ? 1 : -1,
          });
          const counterText = countEl.textContent;
          const counterEmptyClass = countEl.classList.contains("empty");
          const liveTextNonEmpty = liveEl.textContent.length > 0;
          observe("reach", h.matchTotal > 0 ? "find:matches-shown" : "find:empty-shown");

          // Step next/prev via Enter, Shift+Enter, next/prev buttons, Cmd/Ctrl+G, Shift+Cmd/Ctrl+G, erga-find-step
          env.sent.length = 0;
          bar.dispatchEvent(makeEvent("keydown", { key: "Enter" }));
          bar.dispatchEvent(makeEvent("keydown", { key: "Enter", shiftKey: true }));
          env.doc.getElementById("erga-find-next")!.dispatchEvent(makeEvent("click"));
          env.doc.getElementById("erga-find-prev")!.dispatchEvent(makeEvent("click"));
          env.dispatchWindow(makeEvent("keydown", { key: "g", metaKey: isMac, ctrlKey: !isMac }));
          env.dispatchWindow(makeEvent("keydown", { key: "g", metaKey: isMac, ctrlKey: !isMac, shiftKey: true }));
          env.dispatchPageMessage({ type: "erga-find-step", dir: 1 });
          const stepDirsSent = env.sent
            .filter((s) => (s.msg as { type: string }).type == "erga-find-step")
            .map((s) => (s.msg as { dir: number }).dir);

          // Frame reload (erga-hello) re-searches active query
          env.sent.length = 0;
          env.dispatchPageMessage({ type: "erga-hello", deep: false });
          const researchedOnHello = env.sent.some(
            (s) =>
              (s.msg as { type: string; query?: string }).type == "erga-find" && (s.msg as { query?: string }).query == queryAfterTyping
          );

          // Window Escape outside bar does NOT close; close via chosen mechanism
          env.dispatchWindow(makeEvent("keydown", { key: "Escape", target: env.doc.body }));
          const stillOpenAfterOutsideEsc = !bar.hidden;

          const frameFocusBefore = env.frameEl.focused;
          env.sent.length = 0;
          if (h.closeVia == "escape") {
            bar.dispatchEvent(makeEvent("keydown", { key: "Escape", target: input }));
          } else if (h.closeVia == "window-escape") {
            env.dispatchWindow(makeEvent("keydown", { key: "Escape", target: input }));
          } else {
            env.doc.getElementById("erga-find-close")!.dispatchEvent(makeEvent("click"));
          }
          const closedHidden = stillOpenAfterOutsideEsc && bar.hidden;
          const closeMsgSent = env.sent.some((s) => (s.msg as { type: string }).type == "erga-find-close");
          const liveClearedOnClose = liveEl.textContent == "";
          const docFocusedOnClose =
            env.frameEl.focused > frameFocusBefore && env.sent.some((s) => (s.msg as { type: string }).type == "erga-focus");
          if (closedHidden) observe("reach", "find:closed");

          // Reopening while activeElement is #erga-find-input must NOT seed from itself (preserves prior query)
          input.value = "self-text";
          input.setSelectionRange(0, 9);
          env.doc.activeElement = input;
          env.dispatchWindow(makeEvent("keydown", { key: "f", metaKey: isMac, ctrlKey: !isMac }));
          const reopenFromSelfInputEmpty = input.value == queryAfterTyping;

          observe("find", {
            lazyBeforeOpen,
            barA11yOk,
            composingIgnored,
            firstKeyPrevented,
            secondKeyFallthrough,
            queryAfterTyping,
            directInputQuerySent,
            counterText,
            counterEmptyClass,
            liveTextNonEmpty,
            stepDirsSent,
            researchedOnHello,
            closedHidden,
            closeMsgSent,
            liveClearedOnClose,
            docFocusedOnClose,
            reopenFromSelfInputEmpty,
          });
        } finally {
          env.teardown();
        }
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "find")?.value;
    return differs("viewer-find-bar", "find", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "native-find-fallthrough-broken-caught",
      law: "viewer-find-bar",
      history: "find-shortcut-input-sel-matches-escape",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint == "find" ? { ...o, value: { ...(o.value as Record<string, unknown>), secondKeyFallthrough: false } } : o
        ),
    },
  ],
});
