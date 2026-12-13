// Erga Oracles for Page-Runtime Room Pure Logic:
//   - page-runtime/room/carry.ts (real-only)
//   - page-runtime/room/check.ts (real-only)
//   - page-runtime/room/moves.ts (real-only)
//   - page-runtime/room/pending.ts (dual real <-> toy)
//   - page-runtime/room/change.ts (real-only)
//   - page-runtime/room/comments.ts (real-only)

import { messageHTML } from "../../../shared/browser/mentions.ts";
import { EditorState } from "@codemirror/state";
import { Arbitrary, Schema } from "effect";
import * as Y from "yjs";
import { anchorOf, anchorToJSON } from "../../../contracts/page/anchors.ts";
import { carried, carry, type Carry } from "../../../page-runtime/room/carry.ts";
import { dispatch, make, redo, takePageEdits, undo } from "../../../page-runtime/room/change.ts";
import { differ, editors, Ownership } from "../../../page-runtime/room/check.ts";
import { mountComments } from "../../../page-runtime/room/comments.ts";
import type { Thread } from "../../../page-runtime/room/comments-state.ts";
import { createCore } from "../../../page-runtime/room/core.ts";
import { history } from "../../../page-runtime/room/history.ts";
import { watchMoves } from "../../../page-runtime/room/moves.ts";
import { mountPending } from "../../../page-runtime/room/pending.ts";
import { defineOracle, differs, type Observation, pass, violation } from "../index.ts";
import { makeMiniDoc, MiniEl, type MiniNode, MiniText } from "./mini-dom.ts";
import { checkChangeBoundaries } from "./runtime-room-change-checks.ts";
import { checkCarryCheckMovesBoundaries, checkPendingBoundaries } from "./runtime-room-checks.ts";
import {
  buildVisibilityNode,
  checkCommentsVisibilityBoundaries,
  EXPECTED_VISIBLE,
  makeCommentsHarness,
  makeRangeFor,
  type VisibilityCase,
} from "./runtime-room-comments-checks.ts";
import { type ToyPendingAction, toyPendingRun } from "./toy.ts";

const obsOf = (trace: readonly Observation[], cp: string) => trace.find((o) => o.checkpoint === cp)?.value;

// ===========================================================================
// ORACLE 3: Carry & Check & Moves (`carry.ts`, `check.ts`, `moves.ts`)
// ===========================================================================

const CarryCheckMovesSchema = Schema.Struct({
  savePath: Schema.Literals(["index.html", "notes.html"]),
  readPath: Schema.UndefinedOr(Schema.Literals(["index.html", "notes.html"])),
  corruptJson: Schema.Boolean,
  foreignWrapsBound: Schema.Boolean,
  checkVariant: Schema.Literals(["same", "nbsp", "text-diff", "attr-diff", "missing-child", "extra-child", "opaque"]),
  subscribers: Schema.Literals([1, 2, 3]),
});
type CarryCheckMovesHistory = typeof CarryCheckMovesSchema.Type;

defineOracle<CarryCheckMovesHistory, CarryCheckMovesHistory, null>({
  id: "page-runtime.room.carry-check-moves",
  owns: ["page-runtime/room/carry.ts", "page-runtime/room/check.ts", "page-runtime/room/moves.ts"],
  law: {
    id: "page-runtime.room.carry-check-moves.law",
    statement:
      "carry/carried is one-shot and path-scoped; differ ignores editor/foreign/theirs/opaque/NBSP and catches genuine text/tag/attr/child diffs; watchMoves refcounts one hub per doc, filters erga/zero-button events, advances rAF animations, and tears down cleanly.",
    authority: "page-runtime/room/carry.ts, page-runtime/room/check.ts, page-runtime/room/moves.ts",
  },
  arbitrary: Arbitrary.schema(CarryCheckMovesSchema),
  histories: {
    fixedSeeds: [303],
    runs: 30,
    fixed: [
      {
        name: "carry-oneshot-differ-and-moves-teardown",
        enters: ["carried-hit", "differ-ok", "differ-diff", "moves-clean"],
        history: {
          savePath: "index.html",
          readPath: "index.html",
          corruptJson: false,
          foreignWrapsBound: true,
          checkVariant: "nbsp",
          subscribers: 2,
        },
      },
      {
        name: "carry-mismatch-and-attr-diff",
        enters: ["carried-miss", "differ-diff", "moves-clean"],
        history: {
          savePath: "index.html",
          readPath: "notes.html",
          corruptJson: true,
          foreignWrapsBound: false,
          checkVariant: "attr-diff",
          subscribers: 3,
        },
      },
      {
        name: "missing-extra-opaque",
        enters: ["carried-hit", "differ-ok", "differ-diff", "moves-clean"],
        history: {
          savePath: "notes.html",
          readPath: "notes.html",
          corruptJson: false,
          foreignWrapsBound: false,
          checkVariant: "opaque",
          subscribers: 1,
        },
      },
    ],
  },
  states: ["carried-hit", "carried-miss", "differ-ok", "differ-diff", "moves-clean"],
  model: () => null,
  targets: [
    {
      name: "real",
      kind: "real",
      drive(plan, obs) {
        // 1. carry.ts
        const g = globalThis as Record<string, unknown>;
        const origLoc = g.location,
          origSess = g.sessionStorage;
        let firstCarry: Carry | null = null,
          secondCarry: Carry | null = null;
        try {
          const store = new Map<string, string>();
          g.location = { pathname: "/doc/1" };
          g.sessionStorage = {
            getItem: (k: string) => store.get(k) ?? null,
            setItem: (k: string, v: string) => void store.set(k, v),
            removeItem: (k: string) => void store.delete(k),
          };
          if (plan.corruptJson) store.set("erga:carry:/doc/1", "{bad-json");
          else carry({ path: plan.savePath, state: { a: 1 }, view: { pos: 3, top: 10 }, focus: true });
          firstCarry = carried(plan.readPath);
          secondCarry = carried(plan.readPath);
          obs("reach", firstCarry ? "carried-hit" : "carried-miss");
        } finally {
          g.location = origLoc;
          g.sessionStorage = origSess;
        }

        // 2. check.ts
        const boundText = new MiniText(
          plan.checkVariant === "nbsp" ? "hi\u00a0there" : plan.checkVariant === "text-diff" ? "bye" : "hi there"
        );
        const wrapper = new MiniEl("span", {}, [boundText]);
        const pAttrs: Record<string, string> = {
          contenteditable: "true",
          class: plan.checkVariant === "attr-diff" ? "other" : "erga-empty note",
        };
        const pKids: MiniNode[] = [plan.foreignWrapsBound ? wrapper : boundText];
        if (plan.checkVariant === "extra-child") pKids.push(new MiniEl("em", {}, [new MiniText("extra")]));
        const liveKids: MiniNode[] = [new MiniEl("erga-caret"), new MiniEl("p", pAttrs, pKids)];
        const wantKids: MiniNode[] = [new MiniEl("p", { class: "note" }, [new MiniText("hi there")])];
        if (plan.checkVariant === "missing-child") wantKids.push(new MiniEl("p", {}, [new MiniText("missing")]));
        if (plan.checkVariant === "opaque") {
          liveKids.push(new MiniEl("script", {}, [new MiniText("x=1")]));
          wantKids.push(new MiniEl("script", {}, [new MiniText("x=2")]));
        }
        const liveBody = new MiniEl("body", {}, liveKids);
        const wantBody = new MiniEl("body", {}, wantKids);
        const bound = new Set<MiniNode>([boundText]);
        const foreign = new Set<MiniNode>(plan.foreignWrapsBound ? [wrapper] : []);
        const diffRes = differ(
          liveBody as unknown as Element,
          wantBody as unknown as Element,
          () => false,
          (n) => foreign.has(n as unknown as MiniNode),
          () => false,
          (n) => bound.has(n as unknown as MiniNode)
        );
        const editorCheck =
          editors(new MiniEl("erga-peers") as unknown as Node) &&
          editors(new MiniEl("div", { "data-erga": "" }) as unknown as Node) &&
          !editors(new MiniEl("p") as unknown as Node);
        let ownCb: ((recs: unknown[]) => void) | null = null;
        let disconnectedOwn = 0;
        const ownWin = {
          MutationObserver: class {
            constructor(cb: (r: unknown[]) => void) {
              ownCb = cb;
            }
            observe() {}
            takeRecords() {
              return [];
            }
            disconnect() {
              disconnectedOwn++;
            }
          },
        };
        const own = new Ownership({ defaultView: ownWin, body: liveBody } as unknown as Document);
        const extNode = new MiniEl("div");
        const fireOwn = (recs: unknown[]) => ownCb?.(recs);
        fireOwn([
          { type: "childList", addedNodes: [extNode] },
          { type: "attributes", target: liveBody, attributeName: "data-x" },
        ]);
        const ownChecks =
          own.foreign(extNode as unknown as Node) &&
          !own.foreign(liveBody as unknown as Node) &&
          own.theirs(liveBody as unknown as Element, "data-x") &&
          !own.theirs(liveBody as unknown as Element, "data-y");
        own.mine();
        own.stop();
        obs("reach", diffRes === null ? "differ-ok" : "differ-diff");
        if (diffRes === null) {
          const mismatch = differ(
            new MiniEl("body", {}, [new MiniEl("div")]) as unknown as Element,
            new MiniEl("body", {}, [new MiniEl("p")]) as unknown as Element,
            () => false,
            () => false,
            () => false,
            () => false
          );
          if (mismatch) obs("reach", "differ-diff");
        }

        // 3. moves.ts
        const listeners = new Map<string, Set<EventListener>>();
        let observed = 0,
          disconnected = 0,
          rafSeq = 1;
        const rafs = new Map<number, FrameRequestCallback>();
        let mutCb: ((recs: { target: Node }[]) => void) | null = null;
        const win = {
          MutationObserver: class {
            constructor(cb: (recs: { target: Node }[]) => void) {
              mutCb = cb;
            }
            observe() {
              observed++;
            }
            disconnect() {
              disconnected++;
              mutCb = null;
            }
          },
          requestAnimationFrame: (cb: FrameRequestCallback) => {
            const id = rafSeq++;
            rafs.set(id, cb);
            return id;
          },
          cancelAnimationFrame: (id: number) => void rafs.delete(id),
        } as unknown as Window & typeof globalThis;
        const doc = {
          defaultView: win,
          addEventListener(t: string, f: EventListener) {
            let s = listeners.get(t);
            if (!s) listeners.set(t, (s = new Set()));
            s.add(f);
          },
          removeEventListener(t: string, f: EventListener) {
            const s = listeners.get(t);
            if (!s) return;
            s.delete(f);
            if (!s.size) listeners.delete(t);
          },
        } as unknown as Document;
        let moves = 0;
        const unsubs = Array.from({ length: plan.subscribers }, () => watchMoves(doc, win, () => moves++));
        const emit = (t: string, e: Record<string, unknown> = {}) => {
          for (const f of [...(listeners.get(t) ?? [])]) f(e as unknown as Event);
        };
        emit("scroll");
        emit("pointermove", { buttons: 0 }); // ignored
        emit("pointermove", { buttons: 1 }); // fires
        emit("transitionend", { target: new MiniEl("erga-caret") }); // ignored
        emit("transitionend", { target: new MiniEl("div") }); // fires
        const fireMut = (recs: { target: Node }[]) => mutCb?.(recs);
        fireMut([{ target: new MiniEl("erga-caret") as unknown as Node }]); // ignored
        fireMut([{ target: new MiniEl("div") as unknown as Node }]); // fires
        emit("transitionrun", {
          target: {
            nodeType: 1,
            localName: "div",
            getAnimations: () => [{ currentTime: 0, effect: { getComputedTiming: () => ({ endTime: 400 }) } }],
          },
        });
        // Run one rAF frame callback (fires moves once more and re-schedules)
        const firstRaf = [...rafs.entries()][0];
        if (firstRaf) {
          rafs.delete(firstRaf[0]);
          firstRaf[1](0);
        }
        for (const u of unsubs) {
          u();
          u();
        }
        const remainingListeners = [...listeners.values()].reduce((n, s) => n + s.size, 0);
        if (remainingListeners === 0 && observed === 1 && disconnected === 1 && rafs.size === 0) obs("reach", "moves-clean");
        const boundaryError =
          plan.savePath === "index.html" && plan.readPath === "index.html" && !plan.corruptJson && plan.checkVariant === "nbsp"
            ? checkCarryCheckMovesBoundaries()
            : null;
        obs("out", {
          firstCarry: firstCarry ? firstCarry.path : null,
          secondCarry: secondCarry ? secondCarry.path : null,
          diffRes: diffRes ? diffRes.message : null,
          editorCheck,
          ownChecks,
          disconnectedOwn,
          moves,
          observed,
          disconnected,
          rafAfterUnsub: rafs.size,
          remainingListeners,
          boundaryError,
        });
      },
    },
  ],
  check: (plan, trace) => {
    const out = obsOf(trace, "out") as {
      firstCarry: string | null;
      secondCarry: string | null;
      diffRes: string | null;
      editorCheck: boolean;
      ownChecks: boolean;
      disconnectedOwn: number;
      moves: number;
      observed: number;
      disconnected: number;
      rafAfterUnsub: number;
      remainingListeners: number;
      boundaryError: string | null;
    };
    if (out.boundaryError !== null) {
      return violation("page-runtime.room.carry-check-moves.law", "out", `boundary check failed: ${out.boundaryError}`, {
        actual: out.boundaryError,
        expected: null,
      });
    }
    const wantCarry = !plan.corruptJson && plan.savePath === plan.readPath ? plan.savePath : null;
    if (out.firstCarry !== wantCarry || out.secondCarry !== null) {
      return violation("page-runtime.room.carry-check-moves.law", "out", "carry one-shot/path mismatch", {
        actual: out,
        expected: wantCarry,
      });
    }
    const wantDiff =
      plan.checkVariant === "text-diff" ||
      plan.checkVariant === "attr-diff" ||
      plan.checkVariant === "missing-child" ||
      plan.checkVariant === "extra-child";
    if ((out.diffRes !== null) !== wantDiff || !out.editorCheck || !out.ownChecks || out.disconnectedOwn !== 1) {
      return violation("page-runtime.room.carry-check-moves.law", "out", "check.ts differ/Ownership mismatch", {
        actual: out,
        expected: wantDiff,
      });
    }
    // 5 triggering events: scroll, pointermove(buttons=1), transitionend(div), mutate(div), 1 rAF frame
    if (
      out.observed !== 1 ||
      out.disconnected !== 1 ||
      out.remainingListeners !== 0 ||
      out.rafAfterUnsub !== 0 ||
      out.moves !== plan.subscribers * 5
    ) {
      return violation("page-runtime.room.carry-check-moves.law", "out", "watchMoves hub leak or bad notification count", {
        actual: out,
        expected: plan.subscribers * 5,
      });
    }
    return pass;
  },
  calibrations: [
    {
      name: "catches-carry-check-moves-boundary-regression",
      law: "page-runtime.room.carry-check-moves.law",
      history: "carry-oneshot-differ-and-moves-teardown",
      target: "real",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "out" ? { ...o, value: { ...(o.value as Record<string, unknown>), boundaryError: "simulated" } } : o
        ),
    },
  ],
  determinism: true,
});

// ===========================================================================
// ORACLE 4: Pending uploads lifecycle (`page-runtime/room/pending.ts`, dual real <-> toy)
// ===========================================================================

const PendingActionSchema = Schema.Union([
  Schema.Struct({
    t: Schema.Literal("setOwn"),
    paths: Schema.Array(Schema.Struct({ path: Schema.Literals(["a.png", "b.png"]), hasImage: Schema.Boolean })).check(
      Schema.isMaxLength(2)
    ),
  }),
  Schema.Struct({ t: Schema.Literal("setOthers"), paths: Schema.Array(Schema.Literals(["a.png", "b.png"])).check(Schema.isMaxLength(2)) }),
  Schema.Struct({ t: Schema.Literal("arrived"), path: Schema.Literals(["a.png", "b.png"]) }),
  Schema.Struct({ t: Schema.Literal("mediaLoaded"), path: Schema.Literals(["a.png", "b.png"]) }),
  Schema.Struct({ t: Schema.Literal("stop") }),
]);
const PendingHistorySchema = Schema.Struct({
  actions: Schema.Array(PendingActionSchema).check(Schema.isMinLength(1), Schema.isMaxLength(10)),
});
type PendingHistory = typeof PendingHistorySchema.Type;

function normPendingActions(plan: PendingHistory): ToyPendingAction[] {
  return plan.actions.map((a) => (a.t === "setOwn" ? { t: "setOwn", paths: [...new Map(a.paths.map((x) => [x.path, x])).values()] } : a));
}

function drivePendingReal(plan: PendingHistory, obs: (cp: string, v: unknown) => void) {
  const BASE = "https://pages.example.com/d/1/";
  const imgA = new MiniEl("img", { src: `${BASE}a.png`, width: "200", height: "120" });
  const imgB = new MiniEl("img", { src: `${BASE}b.png`, width: "200", height: "120" });
  const doc = makeMiniDoc([], [imgA, imgB]);
  const docListeners = new Map<string, ((e: unknown) => void)[]>();
  const fullDoc = {
    ...doc,
    addEventListener(t: string, fn: (e: unknown) => void) {
      docListeners.set(t, [...(docListeners.get(t) ?? []), fn]);
    },
    removeEventListener(t: string, fn: (e: unknown) => void) {
      docListeners.set(
        t,
        (docListeners.get(t) ?? []).filter((f) => f !== fn)
      );
    },
  };
  let rafSeq = 1;
  const rafs = new Map<number, () => void>();
  let tSeq = 1;
  const timers = new Map<number, () => void>();
  const createdUrls = new Set<string>();
  let revokedCount = 0;
  let urlSeq = 0;

  const g = globalThis as Record<string, unknown>;
  const origUrl = g.URL;
  class FakeURL extends URL {
    static override createObjectURL() {
      const u = `blob:test/${++urlSeq}`;
      createdUrls.add(u);
      return u;
    }
    static override revokeObjectURL(u: string) {
      if (createdUrls.delete(u)) revokedCount++;
      else revokedCount++;
    }
  }
  const win = {
    document: fullDoc,
    scrollX: 0,
    scrollY: 0,
    innerWidth: 1000,
    getComputedStyle: () => ({ borderTopLeftRadius: "0px" }),
    CSSStyleSheet: class {
      replaceSync() {}
    },
    ResizeObserver: class {
      observe() {}
      disconnect() {}
    },
    requestAnimationFrame(cb: () => void) {
      const id = rafSeq++;
      rafs.set(id, cb);
      return id;
    },
    cancelAnimationFrame(id: number) {
      rafs.delete(id);
    },
    setTimeout(fn: () => void) {
      const id = tSeq++;
      timers.set(id, fn);
      return id;
    },
    clearTimeout(id: number) {
      timers.delete(id);
    },
  } as unknown as Window;

  g.URL = FakeURL;
  let stopped = false;
  try {
    const ctrl = mountPending(win, { base: BASE, act() {} });
    const imgByPath: Record<string, MiniEl> = { "a.png": imgA, "b.png": imgB };
    for (const a of normPendingActions(plan)) {
      if (a.t === "setOwn") {
        ctrl.setOwn(
          a.paths.map((x) => ({
            path: x.path,
            p: 0.4,
            text: "1s left",
            ...(x.hasImage ? { file: { type: "image/png" } as File } : {}),
          }))
        );
        if (a.paths.some((x) => x.hasImage)) obs("reach", "own-image");
      } else if (a.t === "setOthers") {
        const rec: Record<string, { name: string; login: string; got: number; size: number; agent: boolean; until: number }> = {};
        for (const p of a.paths) rec[p] = { name: "Ada", login: "ada", got: 50, size: 100, agent: false, until: Date.now() + 60_000 };
        ctrl.setOthers(rec);
        for (const [, fn] of [...rafs]) {
          rafs.clear();
          fn();
        }
        obs("reach", "others");
      } else if (a.t === "arrived") {
        ctrl.arrived(a.path);
        obs("reach", "arrived");
      } else if (a.t === "mediaLoaded") {
        imgByPath[a.path]?.dispatch("load");
        for (const [, fn] of [...rafs]) {
          rafs.clear();
          fn();
        }
        obs("reach", "media-loaded");
      } else if (a.t === "stop") {
        ctrl.stop();
        stopped = true;
        for (const [, fn] of [...timers]) fn();
        obs("reach", "stopped");
      }
    }
    obs("summary", {
      activePictures: createdUrls.size,
      activeLanded: timers.size,
      activeRaf: rafs.size > 0,
      revokedCount,
      stopped,
    });
  } finally {
    g.URL = origUrl;
  }
  if (plan.actions.length === 6 && plan.actions[5]?.t === "stop") {
    obs("boundaryError", checkPendingBoundaries());
  }
}

defineOracle<PendingHistory, PendingHistory, ReturnType<typeof toyPendingRun>>({
  id: "page-runtime.room.pending",
  owns: ["page-runtime/room/pending.ts"],
  law: {
    id: "page-runtime.room.pending.law",
    statement:
      "Pending uploads keep object URLs alive while an element is landed, never leak landed timers on repeated arrived(), and stop() clears all timers, stops rAF permanently, and revokes each object URL once.",
    authority: "page-runtime/room/pending.ts",
  },
  arbitrary: Arbitrary.schema(PendingHistorySchema),
  histories: {
    fixedSeeds: [404],
    runs: 30,
    fixed: [
      {
        name: "arrived-before-setOwn-drop-keeps-picture-and-stop-cleans-timers",
        enters: ["own-image", "arrived", "stopped"],
        history: {
          actions: [
            { t: "setOwn", paths: [{ path: "a.png", hasImage: true }] },
            { t: "arrived", path: "a.png" },
            { t: "arrived", path: "a.png" },
            { t: "setOwn", paths: [] },
            { t: "stop" },
            { t: "stop" },
          ],
        },
      },
      {
        name: "others-arrived-and-media-loaded",
        enters: ["others", "media-loaded"],
        history: {
          actions: [
            { t: "setOthers", paths: ["b.png"] },
            { t: "setOthers", paths: [] },
            { t: "mediaLoaded", path: "b.png" },
          ],
        },
      },
    ],
  },
  states: ["own-image", "others", "arrived", "media-loaded", "stopped"],
  model: (plan) => toyPendingRun(["a.png", "b.png"], normPendingActions(plan)),
  targets: [
    { name: "real", kind: "real", drive: drivePendingReal },
    {
      name: "toy",
      kind: "toy",
      drive(plan, obs) {
        const actions = normPendingActions(plan);
        for (const a of actions) {
          if (a.t === "setOwn" && a.paths.some((x) => x.hasImage)) obs("reach", "own-image");
          if (a.t === "setOthers") obs("reach", "others");
          if (a.t === "arrived") obs("reach", "arrived");
          if (a.t === "mediaLoaded") obs("reach", "media-loaded");
          if (a.t === "stop") obs("reach", "stopped");
        }
        obs("summary", toyPendingRun(["a.png", "b.png"], actions));
      },
    },
  ],
  differential: { against: ["real", "toy"], project: (t) => obsOf(t, "summary") },
  check: (_plan, trace, expected) => {
    const be = obsOf(trace, "boundaryError") as string | null | undefined;
    if (be)
      return violation("page-runtime.room.pending.law", "boundaryError", `pending boundary check failed: ${be}`, {
        actual: be,
        expected: null,
      });
    return (
      differs("page-runtime.room.pending.law", "summary", obsOf(trace, "summary"), expected, "pending summary diverged from toy model") ??
      pass
    );
  },
  calibrations: [
    {
      name: "catches-pending-boundary-regression",
      law: "page-runtime.room.pending.law",
      history: "arrived-before-setOwn-drop-keeps-picture-and-stop-cleans-timers",
      target: "real",
      corrupt: (trace) => trace.map((o) => (o.checkpoint === "boundaryError" ? { ...o, value: "simulated" } : o)),
    },
  ],
  determinism: true,
});

// ===========================================================================
// ORACLE 5: Room change dispatch, undo/redo, make, takePageEdits (`page-runtime/room/change.ts`)
// ===========================================================================

const ChangeHistorySchema = Schema.Struct({
  insertDupId: Schema.Boolean,
  concurrentChangeDuringPageEdit: Schema.Boolean,
  pageEditError: Schema.Boolean,
  editName: Schema.Literals(["addRow", ""]),
  // The editor stops (the viewer said standby or view: page.ts, stop) before the page's own edit call, or while it is made.
  stop: Schema.Literals(["no", "before", "during"]),
});
type ChangeHistory = typeof ChangeHistorySchema.Type;

defineOracle<ChangeHistory, ChangeHistory, null>({
  id: "page-runtime.room.change",
  owns: ["page-runtime/room/change.ts"],
  law: {
    id: "page-runtime.room.change.law",
    statement:
      "dispatch strips duplicate HTML id attributes on local edits, tracks typedSpan and lastUndoRedo, undo/redo restores exact source, make ignores empty changes and applies non-empty ones, a still edit leaves the focus with a control of the page that has it, and takePageEdits rejects empty names, API errors, and stale edits, and tells the page whether there is a step to undo and one to redo, until the editor stops.",
    authority: "page-runtime/room/change.ts",
  },
  arbitrary: Arbitrary.schema(ChangeHistorySchema),
  histories: {
    fixedSeeds: [505],
    runs: 25,
    fixed: [
      {
        name: "dup-id-stripped-and-stale-page-edit-refused",
        enters: ["dup-stripped", "undone", "page-edit-refused"],
        history: { insertDupId: true, concurrentChangeDuringPageEdit: true, pageEditError: false, editName: "addRow", stop: "no" },
      },
      {
        name: "clean-page-edit-applied",
        enters: ["undone", "page-edit-ok"],
        history: { insertDupId: false, concurrentChangeDuringPageEdit: false, pageEditError: false, editName: "addRow", stop: "no" },
      },
      {
        name: "page-edit-error-refused",
        enters: ["undone", "page-edit-refused"],
        history: { insertDupId: false, concurrentChangeDuringPageEdit: false, pageEditError: true, editName: "addRow", stop: "no" },
      },
      {
        // (Was a bug: after standby, the page's own call was still taken, and made against the stopped editor's old text.)
        name: "page-edit-after-stop-waits",
        enters: ["undone", "page-edit-waits"],
        history: { insertDupId: false, concurrentChangeDuringPageEdit: false, pageEditError: false, editName: "addRow", stop: "before" },
      },
      {
        name: "page-edit-during-stop-refused",
        enters: ["undone", "page-edit-refused"],
        history: { insertDupId: false, concurrentChangeDuringPageEdit: false, pageEditError: false, editName: "addRow", stop: "during" },
      },
    ],
  },
  states: ["dup-stripped", "undone", "page-edit-ok", "page-edit-refused", "page-edit-waits"],
  model: () => null,
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(plan, obs) {
        const initHtml = '<!doctype html><body><p id="a">hello</p></body>';
        const state = EditorState.create({ doc: initHtml, selection: { anchor: 33 }, extensions: [history()] });
        let resolveEdit!: (r: { changes: { from: number; to: number; insert: string }[] } | { error: string }) => void;
        let pageEditCalls = 0;
        const win = {} as Window & {
          __ergaCall?: (edit: unknown, input: unknown) => Promise<{ ok: boolean; error?: string }>;
          __ergaHistory?: () => { undo: boolean; redo: boolean };
        };
        /** What the page's own Undo and Redo buttons learn (ergaEditor.history): "u" a step to take back, "r" one to make again. */
        const steps: string[] = [];
        const step = () => {
          const h = win.__ergaHistory?.();
          steps.push(h ? (h.undo ? "u" : "-") + (h.redo ? "r" : "-") : "none");
        };
        const notices: string[] = [];
        const updates: { docChanged: boolean; selectionSet: boolean }[] = [];
        const ed = createCore(
          {
            state,
            headless: true,
            win,
            onNotice: (t) => notices.push(t),
            onUpdate: (u) => updates.push({ docChanged: u.docChanged, selectionSet: u.selectionSet }),
            pageEdit: () => {
              pageEditCalls++;
              if (!plan.editName) return Promise.resolve({ changes: [] });
              return new Promise((r) => {
                resolveEdit = r;
              });
            },
          },
          null
        );
        takePageEdits(ed);
        step();

        const insertHtml = plan.insertDupId ? '<p id="a">world</p>' : "<p>world</p>";
        const at = initHtml.indexOf("</body>");
        dispatch(ed, { changes: { from: at, to: at, insert: insertHtml }, userEvent: "input.paste" }, "own");
        const afterInsert = ed.state.doc.toString();
        step();
        const lastUndoAfterInsert = ed.lastUndoRedo;
        const idCount = (afterInsert.match(/\bid="a"/g) ?? []).length;
        if (plan.insertDupId && idCount === 1) obs("reach", "dup-stripped");

        const didUndo = undo(ed);
        step();
        const lastUndoAfterUndo = ed.lastUndoRedo;
        const afterUndo = ed.state.doc.toString();
        const didRedo = redo(ed);
        step();
        const lastUndoAfterRedo = ed.lastUndoRedo;
        const afterRedo = ed.state.doc.toString();
        if (didUndo && afterUndo === initHtml && didRedo && afterRedo === afterInsert) obs("reach", "undone");

        // Selection-only dispatch + empty make()
        dispatch(ed, { selection: { anchor: 30 } });
        make(ed, []);
        const afterEmptyMake = ed.state.doc.toString();

        // The editor stops as page.ts's stop does: its cleanups run.
        const stop = () => {
          ed.stopped = true;
          for (const f of ed.cleanup.splice(0)) f();
        };
        if (plan.stop == "before") stop();
        step();
        // (As ergaEditor.call: with no editor, the call waits for the next one.)
        const callPromise = win.__ergaCall?.(plan.editName, {}) ?? Promise.resolve(null);
        if (plan.stop == "during") stop();
        if (plan.editName && (plan.stop != "before" || pageEditCalls)) {
          if (plan.concurrentChangeDuringPageEdit) {
            dispatch(ed, { changes: { from: 33, to: 33, insert: "!" }, userEvent: "input.type" }, "own");
          }
          if (plan.pageEditError) resolveEdit({ error: "bad input" });
          else {
            const curEnd = ed.state.doc.toString().indexOf("</body>");
            resolveEdit({ changes: [{ from: curEnd, to: curEnd, insert: "<p>from-page</p>" }] });
          }
        }
        const editRes = await callPromise;
        obs("reach", !editRes ? "page-edit-waits" : editRes.ok ? "page-edit-ok" : "page-edit-refused");
        const boundaryError =
          plan.insertDupId && plan.concurrentChangeDuringPageEdit && !plan.pageEditError && plan.editName === "addRow"
            ? await checkChangeBoundaries()
            : null;
        obs("out", {
          idCount,
          lastUndoAfterInsert,
          lastUndoAfterUndo,
          lastUndoAfterRedo,
          afterUndo,
          afterRedo,
          afterInsert,
          afterEmptyMake,
          editRes,
          notices: notices.length,
          finalDoc: ed.state.doc.toString(),
          updateCount: updates.length,
          pageEditCalls,
          boundaryError,
          steps: steps.join(" "),
        });
      },
    },
  ],
  check: (plan, trace) => {
    const out = obsOf(trace, "out") as {
      idCount: number;
      lastUndoAfterInsert: boolean;
      lastUndoAfterUndo: boolean;
      lastUndoAfterRedo: boolean;
      afterUndo: string;
      afterRedo: string;
      afterInsert: string;
      afterEmptyMake: string;
      editRes: { ok: boolean; error?: string } | null;
      notices: number;
      finalDoc: string;
      updateCount: number;
      pageEditCalls: number;
      boundaryError: string | null;
      steps: string;
    };
    const steps = `-- u- -r u- ${plan.stop == "before" ? "none" : "u-"}`;
    if (out.steps !== steps)
      return violation("page-runtime.room.change.law", "out", "the page's word on undo and redo (ergaEditor.history) is wrong", {
        actual: out.steps,
        expected: steps,
      });
    if (out.boundaryError !== null) {
      return violation("page-runtime.room.change.law", "out", `change boundary check failed: ${out.boundaryError}`, {
        actual: out.boundaryError,
        expected: null,
      });
    }
    if (!plan.editName && out.pageEditCalls !== 0) {
      return violation("page-runtime.room.change.law", "out", "empty editName must not invoke pageEdit", {
        actual: out.pageEditCalls,
        expected: 0,
      });
    }
    if (out.idCount !== 1)
      return violation("page-runtime.room.change.law", "out", "duplicate id was not stripped", { actual: out.idCount, expected: 1 });
    if (out.lastUndoAfterInsert || !out.lastUndoAfterUndo || !out.lastUndoAfterRedo) {
      return violation("page-runtime.room.change.law", "out", "lastUndoRedo flag mismatch", { actual: out, expected: "false, true, true" });
    }
    if (out.afterRedo !== out.afterInsert || out.afterEmptyMake !== out.afterInsert) {
      return violation("page-runtime.room.change.law", "out", "undo/redo or empty make corrupted doc", {
        actual: out,
        expected: out.afterInsert,
      });
    }
    if (plan.stop == "before") {
      if (out.editRes !== null || out.pageEditCalls !== 0 || out.finalDoc !== out.afterInsert)
        return violation("page-runtime.room.change.law", "out", "a stopped editor took the page's own edit", {
          actual: out,
          expected: { editRes: null, pageEditCalls: 0, finalDoc: out.afterInsert },
        });
      return pass;
    }
    const wantOk = !!plan.editName && !plan.concurrentChangeDuringPageEdit && !plan.pageEditError && plan.stop == "no";
    const wantDoc = plan.concurrentChangeDuringPageEdit && plan.editName ? null : out.afterInsert;
    if (!wantOk && wantDoc != null && out.finalDoc !== wantDoc)
      return violation("page-runtime.room.change.law", "out", "a refused page edit changed the text", {
        actual: out.finalDoc,
        expected: wantDoc,
      });
    if (out.editRes?.ok !== wantOk || out.notices !== (wantOk ? 0 : 1)) {
      return violation("page-runtime.room.change.law", "out", "takePageEdits ok/notice mismatch", {
        actual: out,
        expected: { ok: wantOk, notices: wantOk ? 0 : 1 },
      });
    }
    if (wantOk && !out.finalDoc.includes("<p>from-page</p>")) {
      return violation("page-runtime.room.change.law", "out", "accepted pageEdit did not apply", {
        actual: out.finalDoc,
        expected: "contains <p>from-page</p>",
      });
    }
    return pass;
  },
  calibrations: [
    {
      name: "catches-change-boundary-regression",
      law: "page-runtime.room.change.law",
      history: "dup-id-stripped-and-stale-page-edit-refused",
      target: "real",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "out" ? { ...o, value: { ...(o.value as Record<string, unknown>), boundaryError: "simulated" } } : o
        ),
    },
  ],
  determinism: true,
});

// ===========================================================================
// ORACLE 6: Comments anchor visibility & live hide/show (`page-runtime/room/comments.ts`)
// ===========================================================================

const VISIBILITY_CASES: readonly VisibilityCase[] = [
  "visible",
  "attr-hidden",
  "ancestor-hidden",
  "until-found",
  "ancestor-until-found",
  "display-none",
  "ancestor-display-none",
  "details-closed-body",
  "details-closed-summary",
  "details-open-body",
  "dialog-closed",
  "popover-closed",
  "visibility-hidden",
  "visibility-collapse",
  "visibility-override",
  "content-visibility-hidden",
  "ancestor-cv-hidden",
  "opacity-zero",
  "ancestor-opacity-zero",
  "display-contents-visible",
  "display-contents-in-details",
  "display-contents-in-cv-hidden",
  "display-contents-in-vis-hidden",
  "display-contents-in-opacity-zero",
  "display-contents-vis-override",
  "zero-rect",
  "disconnected",
];

const CommentVisibilitySchema = Schema.Struct({
  kind: Schema.Literals(VISIBILITY_CASES as [VisibilityCase, ...VisibilityCase[]]),
  shown: Schema.Boolean,
  unanchored: Schema.Boolean,
  clickAtAnchor: Schema.Boolean,
});
type CommentVisibilityHistory = typeof CommentVisibilitySchema.Type;

defineOracle<CommentVisibilityHistory, CommentVisibilityHistory, null>({
  id: "page-runtime.room.comments",
  owns: ["page-runtime/room/comments.ts", "shared/browser/mentions.ts"],
  law: {
    id: "page-runtime.room.comments.visibility",
    statement:
      "An anchored comment (card, highlight, the mark of a comment on a line with no text, active box, draft, commenter button, and click target) shows iff comments are shown and its anchor element has visible content (covering hidden, until-found, display:none, hidden ancestors, collapsed <details>, closed <dialog>/[popover], visibility:hidden/collapse, content-visibility:hidden, opacity:0, display:contents, zero rects, and detached nodes); unanchored comments still show; chips mark standalone agent tags and bracketed people in escaped text; runtime hiding/showing reacts live without polling or mutating comment data.",
    authority: "page-runtime/room/comments.ts",
  },
  arbitrary: Arbitrary.schema(CommentVisibilitySchema),
  histories: {
    fixedSeeds: [606],
    runs: 35,
    fixed: [
      {
        name: "hidden-attr-hides-card-and-highlight-keeps-unanchored",
        enters: ["hidden-omitted", "unanchored-kept", "boundaries-ok"],
        history: { kind: "attr-hidden", shown: true, unanchored: true, clickAtAnchor: true },
      },
      {
        name: "details-closed-body-hides-despite-nonempty-rects",
        enters: ["hidden-omitted"],
        history: { kind: "details-closed-body", shown: true, unanchored: false, clickAtAnchor: true },
      },
      {
        name: "details-closed-summary-stays-visible",
        enters: ["visible-shown"],
        history: { kind: "details-closed-summary", shown: true, unanchored: false, clickAtAnchor: true },
      },
      {
        name: "display-contents-visible-and-visibility-hidden",
        enters: ["visible-shown"],
        history: { kind: "display-contents-visible", shown: true, unanchored: false, clickAtAnchor: false },
      },
      {
        name: "comments-toggled-off",
        enters: ["comments-off"],
        history: { kind: "visible", shown: false, unanchored: true, clickAtAnchor: false },
      },
    ],
  },
  states: ["visible-shown", "hidden-omitted", "unanchored-kept", "comments-off", "boundaries-ok"],
  model: () => null,
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(plan, obs) {
        const env = makeCommentsHarness();
        const ydoc = new Y.Doc();
        const ytext = ydoc.getText("p");
        ytext.insert(0, "Target text for comment");
        const anchor = anchorToJSON(anchorOf(ytext, 0, 11)!);
        const node = buildVisibilityNode(plan.kind, "Target text", 140);
        if (node.root) env.body.append(node.root);

        const threads: Thread[] = [
          {
            id: "t1",
            quote: "Target text",
            anchor,
            created_by: "ada",
            comments: [
              { id: "c1", by: "ada", text: "<b> @agent @[agent] @[ada] (@AGENT) x@agent @agent-x @agent.com", at: "2026-12-09T10:00:00Z" },
            ],
          },
          ...(plan.unanchored
            ? [
                {
                  id: "t-page",
                  quote: "",
                  anchor: null,
                  created_by: "ada",
                  comments: [{ id: "c2", by: "ada", text: "Whole page", at: "2026-12-09T10:00:00Z" }],
                },
              ]
            : []),
        ];

        const ctrl = mountComments(
          env.win,
          {
            selectionNow: () => ({ from: 0, to: 11 }),
            textRanges: () => [makeRangeFor(node.textNode, node.el)],
            lineAt: () => null,
            focus() {},
          },
          {
            text: () => ytext,
            person: (login) => ({ name: login, color: "#2f6fec" }),
            me: "ada",
            call: async (op, args) => {
              env.calls.push({ op, args });
              return op === "comments" ? { threads } : { thread: null };
            },
            explain: (m) => env.explains.push(m),
            zoom: () => 1,
            shows: () => ({ left: 0, right: 1440, top: 0, bottom: 900 }),
            shown: plan.shown,
            box: (b) => env.boxes.push(b),
          }
        );

        await Promise.resolve();
        env.flushRaf();

        if (plan.clickAtAnchor) {
          env.fireDocEvent("click", { target: node.el, clientX: 150, clientY: 150 });
          env.flushRaf();
        }

        const cardIds = env.cards().map((c) => c.dataset.thread ?? "");
        const anchored = env.cards().find((c) => c.dataset.thread === "t1");
        if (anchored) {
          const html = anchored.innerHTML;
          if (
            !html.includes("&lt;b&gt;") ||
            !html.includes('title="Person">@[agent]</span>') ||
            !html.includes('title="Agent">@agent</span>') ||
            !html.includes('title="Person">@ada</span>') ||
            !messageHTML("@[ada]", true).includes('title="Person">@[ada]</span>') ||
            html.match(/class="mention"/g)?.length !== 4 ||
            !html.includes("x@agent @agent-x @agent.com")
          )
            throw new Error("Only whole agent tags and bracketed people become chips in escaped comments: " + html);
        }
        const hasAnchoredCard = cardIds.includes("t1");
        const hasPageCard = cardIds.includes("t-page");
        const dimRanges = env.highlights.get("erga-comment")?.size ?? 0;
        const onRanges = env.highlights.get("erga-comment-on")?.size ?? 0;
        const serverMutated = env.calls.some((c) => c.op === "comment");
        ctrl.remove();

        if (!plan.shown) obs("reach", "comments-off");
        else if (hasAnchoredCard) obs("reach", "visible-shown");
        else obs("reach", "hidden-omitted");
        if (plan.shown && plan.unanchored && hasPageCard) obs("reach", "unanchored-kept");

        const boundaryError =
          plan.kind === "attr-hidden" && plan.shown && plan.unanchored && plan.clickAtAnchor
            ? await checkCommentsVisibilityBoundaries()
            : null;
        if (plan.kind === "attr-hidden" && plan.shown && plan.unanchored && plan.clickAtAnchor && boundaryError === null)
          obs("reach", "boundaries-ok");

        obs("out", {
          hasAnchoredCard,
          hasPageCard,
          dimRanges,
          onRanges,
          serverMutated,
          boundaryError,
        });
      },
    },
  ],
  check: (plan, trace) => {
    const out = obsOf(trace, "out") as {
      hasAnchoredCard: boolean;
      hasPageCard: boolean;
      dimRanges: number;
      onRanges: number;
      serverMutated: boolean;
      boundaryError: string | null;
    };
    if (out.boundaryError !== null) {
      return violation("page-runtime.room.comments.visibility", "out", `comments boundary check failed: ${out.boundaryError}`, {
        actual: out.boundaryError,
        expected: null,
      });
    }
    if (out.serverMutated) {
      return violation("page-runtime.room.comments.visibility", "out", "visibility filtering must never mutate comment data", {
        actual: out.serverMutated,
        expected: false,
      });
    }
    const wantAnchored = plan.shown && EXPECTED_VISIBLE[plan.kind];
    const wantPage = plan.shown && plan.unanchored;
    const wantTotalHighlights = wantAnchored ? 1 : 0;
    const wantOnRanges = wantAnchored && plan.clickAtAnchor ? 1 : 0;
    if (
      out.hasAnchoredCard !== wantAnchored ||
      out.hasPageCard !== wantPage ||
      out.dimRanges + out.onRanges !== wantTotalHighlights ||
      out.onRanges !== wantOnRanges
    ) {
      return violation(
        "page-runtime.room.comments.visibility",
        "out",
        `visibility mismatch for kind=${plan.kind} shown=${plan.shown} click=${plan.clickAtAnchor}`,
        {
          actual: out,
          expected: {
            hasAnchoredCard: wantAnchored,
            hasPageCard: wantPage,
            dimRanges: wantTotalHighlights - wantOnRanges,
            onRanges: wantOnRanges,
          },
        }
      );
    }
    return pass;
  },
  calibrations: [
    {
      name: "catches-hidden-comment-shown",
      law: "page-runtime.room.comments.visibility",
      history: "hidden-attr-hides-card-and-highlight-keeps-unanchored",
      target: "real",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "out" ? { ...o, value: { ...(o.value as Record<string, unknown>), hasAnchoredCard: true } } : o
        ),
    },
  ],
  determinism: true,
});
