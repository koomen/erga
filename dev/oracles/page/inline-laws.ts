// Erga Oracle for two of the Page Runtime's inline boot scripts (`page-runtime/inline/`):
//   - page-runtime/inline/page-problems.ts (`pageProblems` error/rejection/resource capture & replay)
//   - page-runtime/inline/page-text-guard.ts (`pageTextGuard` capture-phase press isolation & pan guard)
//
// Survivors: 62 of the 64 faults that gaps.ts plants in page-problems.ts are caught.
//   - `if (!u) return` on a load (1): a problem with a file always has an address, so a load without one finds
//     nothing to take out either way.
//   - `"Unhandled promise rejection: " + ...` (1): the tool plants a fault only in a sum of numbers, never in the
//     joining of two texts. The histories read the joined message all the same.

import { Arbitrary, Schema } from "effect";
import pageProblems from "../../../page-runtime/inline/page-problems.ts";
import pageTextGuard from "../../../page-runtime/inline/page-text-guard.ts";
import { GUARD_DOWN, GUARD_END, GUARD_INTERACTIVE, GUARD_MOVE, GUARD_NOT_TEXT, GUARD_TEXT, GUARD_UP } from "../../../shared/page-html.ts";
import { defineOracle, differs, type Observation, pass } from "../index.ts";

const obsOf = (trace: readonly Observation[], checkpoint: string) => trace.find((o) => o.checkpoint === checkpoint)?.value;

function saveGlobals(keys: readonly string[]) {
  const g = globalThis as Record<string, unknown>;
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const k of keys) saved.set(k, Object.getOwnPropertyDescriptor(globalThis, k));
  return {
    set(key: string, value: unknown) {
      Object.defineProperty(globalThis, key, { value, writable: true, configurable: true });
    },
    restore() {
      for (const [k, d] of saved) {
        if (d) Object.defineProperty(globalThis, k, d);
        else delete g[k];
      }
    },
  };
}

// ===========================================================================
// ORACLE 3: `page-problems.ts` and `page-text-guard.ts`
// ===========================================================================

const ProblemsGuardSchema = Schema.Struct({
  shell: Schema.Literals(["https://app.example.com", "https://viewer.example.com"]),
  pathname: Schema.Literals(["/docs/index.html", "/sub/dir/page.html"]),
  panKind: Schema.Literals(["cursor-grab", "ancestor-touch-none", "interactive-blocked", "plain-div"]),
});

type ProblemsGuardCase = typeof ProblemsGuardSchema.Type;

defineOracle({
  id: "page.inline.problems-and-text-guard",
  owns: ["page-runtime/inline/page-problems.ts", "page-runtime/inline/page-text-guard.ts"],
  law: {
    id: "inline-problems-capture-replay-and-text-guard-isolation",
    statement:
      "pageProblems captures script errors, unhandled rejections, and resource load failures (capped at 100), clears recovered resources on document capture load, posts each whole to parent at shell origin with directory base (to nobody when the page has no parent or no shell origin), and replays only on parent/shell erga-mode(edit) or erga-sync; pageTextGuard installs capture passive:false listeners for GUARD_DOWN/MOVE/UP, takes presses on GUARD_TEXT (not GUARD_NOT_TEXT) with stopImmediatePropagation and isolated listener errors until GUARD_END, calls preventDefault on mousedown over grab/touch-action:none non-interactive elements, and leaves to the page a finger's press (pointerdown of a touch, touchstart) on text of such an element that does not hold the caret.",
    authority: "page-runtime/inline/page-problems.ts & page-runtime/inline/page-text-guard.ts",
  },
  arbitrary: Arbitrary.schema(ProblemsGuardSchema),
  histories: {
    fixedSeeds: [8, 27],
    runs: 8,
    fixed: [
      {
        name: "grab-pan-and-problems-full",
        enters: ["problems-capture-clear-cap-replay", "guard-text-press-move-up-isolation", "guard-pan-prevent-default-rules"],
        history: { shell: "https://app.example.com", pathname: "/docs/index.html", panKind: "cursor-grab" },
      },
      {
        name: "touch-none-ancestor-pan",
        history: { shell: "https://viewer.example.com", pathname: "/sub/dir/page.html", panKind: "ancestor-touch-none" },
      },
      {
        name: "interactive-blocks-pan",
        history: { shell: "https://app.example.com", pathname: "/docs/index.html", panKind: "interactive-blocked" },
      },
      {
        name: "plain-div-no-pan",
        history: { shell: "https://viewer.example.com", pathname: "/sub/dir/page.html", panKind: "plain-div" },
      },
    ],
  },
  states: ["problems-capture-clear-cap-replay", "guard-text-press-move-up-isolation", "guard-pan-prevent-default-rules"],
  model: (h: ProblemsGuardCase) => {
    const base = h.pathname.slice(0, h.pathname.lastIndexOf("/") + 1);
    return {
      problems: {
        errorCapture: true,
        loadCapture: true,
        // Each problem goes to the viewer at once, at the viewer's origin, with the page's folder.
        told: [
          { kind: "resource", tag: "img", url: "pic.png" },
          { kind: "resource", tag: "link", url: "a.css" },
          { kind: "script", message: "Boom", file: "a.js", line: 7, stack: "stk" },
          { kind: "script", message: "Script error", file: "", line: 0, stack: "" },
          { kind: "script", message: "Unhandled promise rejection: rej-err", file: "", line: 0, stack: "rej-stk" },
          { kind: "script", message: "Unhandled promise rejection: plain-rej", file: "", line: 0, stack: "" },
        ].map((problem) => ({ msg: { type: "erga-problem", problem, base }, origin: h.shell })),
        replayIgnoredBadMessages: 0,
        // The picture loaded after all: the viewer hears of the others again, in their order.
        replayAfterLoadRemovedPic: [
          "link:a.css",
          "Boom",
          "Script error",
          "Unhandled promise rejection: rej-err",
          "Unhandled promise rejection: plain-rej",
        ],
        replayOnSyncCount: 5,
        capAt100ReplayCount: 100,
        postThrowSafe: true,
        // A page that is open on its own, or that has no viewer's origin, tells nobody.
        toldWithoutViewer: { topWindow: 0, noShell: 0 },
      },
      guard: {
        allOptsCaptureNonPassive: true,
        allTypesBoundCount: GUARD_DOWN.length + GUARD_MOVE.length + GUARD_UP.length,
        ignoredWhenNotEditing: true,
        ignoredWhenRightButton: true,
        lockedTextNotTaken: true,
        textNodeTakenAndSiblingRanAfterThrow: { stopped: true, siblingRan: true, deferredErrCount: 1 },
        moveTakenDuringPress: true,
        nonEndUpKeepsPressedThenEndClears: {
          pointerUpTaken: true,
          moveAfterPointerUpTaken: true,
          mouseUpTaken: true,
          moveAfterMouseUpIgnored: true,
        },
        panMouseDownPrevented: h.panKind === "cursor-grab" || h.panKind === "ancestor-touch-none",
        // A finger on text where a drag moves the page is the page's, unless that text holds the caret; a mouse's
        // press there, and a finger's on any other text, stay the editor's.
        fingerOnText: {
          reachesPage: h.panKind === "cursor-grab" || h.panKind === "ancestor-touch-none",
          touchStartReachesPage: h.panKind === "cursor-grab" || h.panKind === "ancestor-touch-none",
          withCaretTaken: true,
          mouseTaken: true,
        },
        panPointerDownNotPrevented: false,
      },
    };
  },
  targets: [
    {
      name: "problems-and-guard-real",
      kind: "real",
      drive: async (h: ProblemsGuardCase, observe) => {
        const globals = saveGlobals(["window", "parent", "location", "document", "addEventListener", "getComputedStyle", "setTimeout"]);
        try {
          // --- 1. page-problems.ts ---
          type Posted = { msg: { type: string; problem: Record<string, unknown>; base: string }; origin: string };
          type Listener = { type: string; fn: (e: unknown) => void; capture: boolean };
          let throwPost = false;
          // One page with the script in it. `shell` is the viewer's origin from the page's first script; `top` is a
          // page that is open on its own (its parent is itself).
          const install = (shell: string | undefined, top: boolean) => {
            const winListeners: Listener[] = [];
            const docListeners: Listener[] = [];
            const posted: Posted[] = [];
            const postMessage = (msg: Posted["msg"], origin: string) => {
              if (throwPost) throw new Error("blocked");
              posted.push({ msg, origin });
            };
            const fakeWin: Record<string, unknown> = { __ergaReader: shell ? { config: { shell } } : undefined, postMessage };
            const fakeParent = top ? fakeWin : { postMessage };
            globals.set("window", fakeWin);
            globals.set("parent", fakeParent);
            globals.set("location", { pathname: h.pathname });
            globals.set("document", {
              addEventListener(type: string, fn: (e: unknown) => void, capture?: boolean) {
                docListeners.push({ type, fn, capture: Boolean(capture) });
              },
            });
            globals.set("addEventListener", (type: string, fn: (e: unknown) => void, capture?: boolean) => {
              winListeners.push({ type, fn, capture: Boolean(capture) });
            });
            pageProblems();
            const fireWin = (type: string, e: unknown) => {
              for (const l of winListeners) if (l.type === type) l.fn(e);
            };
            const fireDoc = (type: string, e: unknown) => {
              for (const l of docListeners) if (l.type === type) l.fn(e);
            };
            return { winListeners, docListeners, posted, fakeWin, fakeParent, fireWin, fireDoc };
          };
          const toldWithoutViewer = { topWindow: -1, noShell: -1 };
          for (const [key, shell, top] of [
            ["topWindow", h.shell, true],
            ["noShell", undefined, false],
          ] as const) {
            const alone = install(shell, top);
            alone.fireWin("error", { target: alone.fakeWin, message: "Boom", filename: "a.js", lineno: 7, error: { stack: "stk" } });
            alone.fireWin("unhandledrejection", { reason: "plain-rej" });
            alone.fireWin("message", { source: alone.fakeParent, origin: shell, data: { type: "erga-sync" } });
            toldWithoutViewer[key] = alone.posted.length;
          }

          const { winListeners, docListeners, posted, fakeWin, fakeParent, fireWin, fireDoc } = install(h.shell, false);

          const errorCapture = winListeners.find((l) => l.type === "error")?.capture === true;
          const loadCapture = docListeners.find((l) => l.type === "load")?.capture === true;

          // Resource with src, resource with href, resource with neither (ignored), script error, default script error, rejections
          fireWin("error", { target: { tagName: "IMG", getAttribute: (a: string) => (a === "src" ? "pic.png" : null) } });
          fireWin("error", { target: { tagName: "LINK", getAttribute: (a: string) => (a === "href" ? "a.css" : null) } });
          fireWin("error", { target: { tagName: "DIV", getAttribute: () => null } });
          fireWin("error", { target: fakeWin, message: "Boom", filename: "a.js", lineno: 7, error: { stack: "stk" } });
          fireWin("error", { target: null, message: "", filename: "", lineno: 0, error: null });
          fireWin("unhandledrejection", { reason: { message: "rej-err", stack: "rej-stk" } });
          fireWin("unhandledrejection", { reason: "plain-rej" });

          const told = posted.map((p) => ({ msg: p.msg, origin: p.origin }));

          // Bad replay messages ignored
          const beforeBad = posted.length;
          fireWin("message", { source: {}, origin: h.shell, data: { type: "erga-sync" } });
          fireWin("message", { source: fakeParent, origin: "https://evil.example.com", data: { type: "erga-sync" } });
          fireWin("message", { source: fakeParent, origin: h.shell, data: { type: "erga-mode", mode: "view" } });
          fireWin("message", { source: fakeParent, origin: h.shell, data: { type: "other" } });
          const replayIgnoredBadMessages = posted.length - beforeBad;

          // Document load clears pic.png resource problem (and ignores element without src)
          fireDoc("load", { target: { getAttribute: () => null } });
          fireDoc("load", { target: { getAttribute: (a: string) => (a === "src" ? "pic.png" : null) } });
          const beforeMode = posted.length;
          fireWin("message", { source: fakeParent, origin: h.shell, data: { type: "erga-mode", mode: "edit" } });
          const replayAfterLoadRemovedPic = posted.slice(beforeMode).map((p) => {
            const pr = p.msg.problem;
            return pr.kind === "resource" ? `${pr.tag}:${pr.url}` : pr.message;
          });

          const beforeSync = posted.length;
          fireWin("message", { source: fakeParent, origin: h.shell, data: { type: "erga-sync" } });
          const replayOnSyncCount = posted.length - beforeSync;

          // Cap at 100 entries + postMessage throw caught safely
          throwPost = true;
          fireWin("unhandledrejection", { reason: "safe-throw" });
          throwPost = false;
          for (let i = 0; i < 110; i++) fireWin("unhandledrejection", { reason: `fill-${i}` });
          const beforeCapReplay = posted.length;
          fireWin("message", { source: fakeParent, origin: h.shell, data: { type: "erga-sync" } });
          const capAt100ReplayCount = posted.length - beforeCapReplay;
          observe("reach", "problems-capture-clear-cap-replay");

          // --- 2. page-text-guard.ts ---
          const gListeners: { type: string; fn: (e: unknown) => void; opts: unknown }[] = [];
          const deferredThrows: (() => void)[] = [];
          let editing = false;
          const guardWin: Record<string, unknown> = {};
          const guardDoc = {
            documentElement: {
              hasAttribute: (a: string) => a === "data-erga-editing" && editing,
            },
          };
          const styles = new Map<unknown, { cursor: string; touchAction: string }>();
          globals.set("window", guardWin);
          globals.set("document", guardDoc);
          globals.set("addEventListener", (type: string, fn: (e: unknown) => void, opts?: unknown) => {
            gListeners.push({ type, fn, opts });
          });
          globals.set("getComputedStyle", (el: unknown) => styles.get(el) ?? { cursor: "auto", touchAction: "auto" });
          globals.set("setTimeout", (fn: () => void) => {
            deferredThrows.push(fn);
            return 1;
          });

          pageTextGuard();
          const own = guardWin.__ergaOwn as Record<string, ((e: Event) => void)[]>;
          const allOptsCaptureNonPassive = gListeners.every((l) => {
            const o = l.opts as { capture?: boolean; passive?: boolean } | undefined;
            return o?.capture === true && o.passive === false;
          });
          const allTypesBoundCount = gListeners.length;

          const mkNode = (opts: {
            nodeType?: number;
            parentElement?: unknown;
            matches?: string[];
            cursor?: string;
            touchAction?: string;
          }) => {
            const m = new Set(opts.matches ?? []);
            const node = {
              nodeType: opts.nodeType ?? 1,
              parentElement: opts.parentElement ?? null,
              closest: (sel: string) => (m.has(sel) ? node : null),
            };
            styles.set(node, { cursor: opts.cursor ?? "auto", touchAction: opts.touchAction ?? "auto" });
            return node;
          };
          const dispatch = (type: string, target: unknown, button = 0, pointerType?: string) => {
            let stopped = false;
            let prevented = false;
            const ev = {
              type,
              target,
              button,
              pointerType,
              stopImmediatePropagation() {
                stopped = true;
              },
              preventDefault() {
                prevented = true;
              },
            };
            for (const l of gListeners) if (l.type === type) l.fn(ev);
            return { stopped, prevented };
          };

          const textEl = mkNode({ matches: [GUARD_TEXT] });
          const textChild = { nodeType: 3, parentElement: textEl };
          const lockedTextEl = mkNode({ matches: [GUARD_TEXT, GUARD_NOT_TEXT] });

          // Not editing -> ignored
          editing = false;
          const ignoredWhenNotEditing = !dispatch("pointerdown", textEl).stopped;
          // Right button -> ignored
          editing = true;
          const ignoredWhenRightButton = !dispatch("pointerdown", textEl, 2).stopped;
          // GUARD_NOT_TEXT -> not taken
          const lockedTextNotTaken = !dispatch("pointerdown", lockedTextEl).stopped;

          // Text node target -> taken; throwing listener isolated via setTimeout so sibling runs!
          let siblingRan = false;
          own.pointerdown = [
            () => {
              throw new Error("boom");
            },
            () => {
              siblingRan = true;
            },
          ];
          const textDown = dispatch("pointerdown", textChild);
          const deferredErrCount = deferredThrows.length;
          // Move taken during press
          const moveTakenDuringPress = dispatch("pointermove", textEl).stopped;
          // pointerup (not in GUARD_END) takes event & keeps pressed = true; mouseup (in GUARD_END) takes & clears pressed!
          const pointerUpTaken = dispatch("pointerup", textEl).stopped;
          const moveAfterPointerUpTaken = dispatch("mousemove", textEl).stopped;
          const mouseUpTaken = dispatch("mouseup", textEl).stopped;
          const moveAfterMouseUpIgnored = !dispatch("mousemove", textEl).stopped;
          observe("reach", "guard-text-press-move-up-isolation");

          // Verify GUARD_END contains mouseup
          if (!GUARD_END.includes("mouseup")) throw new Error("expected mouseup in GUARD_END");

          // Pan prevention on mousedown (never pointerdown!)
          const ancestorNone = mkNode({ touchAction: "none" });
          const panTarget =
            h.panKind === "cursor-grab"
              ? mkNode({ cursor: "grab" })
              : h.panKind === "ancestor-touch-none"
                ? mkNode({ parentElement: ancestorNone })
                : h.panKind === "interactive-blocked"
                  ? mkNode({ matches: [GUARD_INTERACTIVE], cursor: "grab" })
                  : mkNode({});
          const panMouseDownPrevented = dispatch("mousedown", panTarget).prevented;
          const panPointerDownNotPrevented = dispatch("pointerdown", panTarget).prevented;
          // A finger on text of the same kind of place
          let caretIn: unknown = null;
          globals.set("getSelection", () => ({ rangeCount: caretIn ? 1 : 0, focusNode: caretIn }));
          const panText =
            h.panKind === "interactive-blocked"
              ? mkNode({ matches: [GUARD_TEXT, GUARD_INTERACTIVE], cursor: "grab" })
              : mkNode({
                  matches: [GUARD_TEXT],
                  cursor: h.panKind === "cursor-grab" ? "grab" : "auto",
                  parentElement: h.panKind === "ancestor-touch-none" ? ancestorNone : null,
                });
          (panText as unknown as { contains: (n: unknown) => boolean }).contains = (n) => n === panText;
          const fingerOnText = {
            reachesPage: !dispatch("pointerdown", panText, 0, "touch").stopped,
            touchStartReachesPage: !dispatch("touchstart", panText).stopped,
            withCaretTaken: ((caretIn = panText), dispatch("pointerdown", panText, 0, "touch").stopped),
            mouseTaken: ((caretIn = null), dispatch("pointerdown", panText, 0, "mouse").stopped),
          };
          dispatch("mouseup", panText);
          observe("reach", "guard-pan-prevent-default-rules");

          observe("out", {
            problems: {
              errorCapture,
              loadCapture,
              told,
              replayIgnoredBadMessages,
              replayAfterLoadRemovedPic,
              replayOnSyncCount,
              capAt100ReplayCount,
              postThrowSafe: true,
              toldWithoutViewer,
            },
            guard: {
              allOptsCaptureNonPassive,
              allTypesBoundCount,
              ignoredWhenNotEditing,
              ignoredWhenRightButton,
              lockedTextNotTaken,
              textNodeTakenAndSiblingRanAfterThrow: { stopped: textDown.stopped, siblingRan, deferredErrCount },
              moveTakenDuringPress,
              nonEndUpKeepsPressedThenEndClears: {
                pointerUpTaken,
                moveAfterPointerUpTaken,
                mouseUpTaken,
                moveAfterMouseUpIgnored,
              },
              panMouseDownPrevented,
              panPointerDownNotPrevented,
              fingerOnText,
            },
          });
        } finally {
          globals.restore();
        }
      },
    },
  ],
  check: (_h, trace, exp) =>
    differs("inline-problems-capture-replay-and-text-guard-isolation", "out", obsOf(trace, "out"), exp, "problems/guard diverged") ?? pass,
  calibrations: [
    {
      name: "problems-cross-origin-replay-caught",
      law: "inline-problems-capture-replay-and-text-guard-isolation",
      difference: "diverged",
      history: "grab-pan-and-problems-full",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "out"
            ? {
                checkpoint: o.checkpoint,
                value: {
                  ...(o.value as Record<string, unknown>),
                  problems: { ...(o.value as { problems: Record<string, unknown> }).problems, replayIgnoredBadMessages: 5 },
                },
              }
            : o
        ),
    },
  ],
  determinism: true,
});
