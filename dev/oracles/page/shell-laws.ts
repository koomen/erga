// Erga Oracles for System 4 Shell & Common State Machines:
//   - client/shell/editor-state.ts (dual real <-> toy differential)
//   - client/shell/reload-state.ts
//   - client/common/edit-phase.ts
//   - client/common/comment-box-state.ts
//
// Survivors (reload-state.ts, 2026-12-11): none; gaps.ts plants 82 faults and all 82 are caught.

import { Arbitrary, Schema } from "effect";
import {
  initial as boxInitial,
  step as boxStep,
  type Ask,
  type BoxEvent,
  type Effect as BoxEffect,
  type State as BoxState,
} from "../../../client/common/comment-box-state.ts";
import { looks, next as editNext, start as editStart, type EditEvent, type EditState } from "../../../client/common/edit-phase.ts";
import {
  initial as realEditorInitial,
  runs as realEditorRuns,
  step as realEditorStep,
  type EditorEvent,
  type EditorState,
  type Effects,
} from "../../../client/shell/editor-state.ts";
import {
  activityDoes,
  initial as reloadInitial,
  MAX_RELOADS,
  MAX_RENDERS,
  pageForNav,
  RELOAD_WINDOW_MS,
  step as reloadStep,
  type ReloadEffect,
  type ReloadEvent,
  type ReloadState,
} from "../../../client/shell/reload-state.ts";
import { defineOracle, differs, type Observation, pass, violation } from "../index.ts";
import { toyEditorInitial, toyEditorStep } from "./toy.ts";

const obsOf = (trace: readonly Observation[], checkpoint: string) => trace.find((o) => o.checkpoint === checkpoint)?.value;

// ===========================================================================
// ORACLE 1: Shell editor state machine (`client/shell/editor-state.ts`)
// ===========================================================================

const EditorEventSchema = Schema.Union([
  Schema.Struct({ type: Schema.Literal("editing"), on: Schema.Boolean }),
  Schema.Struct({ type: Schema.Literal("full"), on: Schema.Boolean }),
  Schema.Struct({ type: Schema.Literal("sync") }),
]);

const EditorHistorySchema = Schema.Struct({
  editing: Schema.Boolean,
  full: Schema.Boolean,
  steps: Schema.Array(EditorEventSchema).check(Schema.isMinLength(1), Schema.isMaxLength(14)),
});

type EditorHistory = typeof EditorHistorySchema.Type;

interface EditorStepRecord {
  readonly eventType: EditorEvent["type"];
  readonly state: EditorState;
  readonly effects: Effects;
  readonly runs: boolean;
}

function driveEditor(
  plan: EditorHistory,
  observe: (checkpoint: string, value: unknown) => void,
  initFn: typeof realEditorInitial,
  stepFn: typeof realEditorStep,
  runsFn: (s: EditorState) => boolean
): void {
  let state = initFn(plan.editing, plan.full);
  const records: EditorStepRecord[] = [];
  for (const event of plan.steps) {
    const { state: next, effects } = stepFn(state, event);
    state = next;
    const running = runsFn(state);
    records.push({ eventType: event.type, state, effects, runs: running });
    if (effects.say?.mode === "edit") observe("reach", "say-edit");
    if (effects.say?.mode === "standby") observe("reach", "say-standby");
    if (!effects.say) observe("reach", "deduped");
    if (state.editing && state.full) observe("reach", "fullscreen-standby");
  }
  observe("steps", records);
}

defineOracle({
  id: "page.editor-state",
  owns: ["client/shell/editor-state.ts"],
  law: {
    id: "editor-state-machine",
    statement:
      "The shell editor state machine tells the page edit iff editing && !full, otherwise standby, and dedupes repeated say words.",
    authority: "client/shell/editor-state.ts",
  },
  arbitrary: Arbitrary.schema(EditorHistorySchema),
  states: ["say-edit", "say-standby", "deduped", "fullscreen-standby"],
  histories: {
    fixedSeeds: [0, 1],
    runs: 40,
    constructed: [
      {
        name: "edit-fullscreen-standby-and-dedupe",
        enters: ["say-edit", "say-standby", "deduped", "fullscreen-standby"],
        build: (): EditorHistory => ({
          editing: false,
          full: false,
          steps: [
            { type: "sync" },
            { type: "sync" },
            { type: "editing", on: true },
            { type: "editing", on: true },
            { type: "full", on: true },
            { type: "sync" },
            { type: "full", on: false },
            { type: "editing", on: false },
          ],
        }),
      },
    ],
  },
  model: (plan) => {
    let state = toyEditorInitial(plan.editing, plan.full);
    const expected: EditorStepRecord[] = [];
    for (const event of plan.steps) {
      const r = toyEditorStep(state, event);
      state = r.state;
      expected.push({ eventType: event.type, state, effects: r.effects, runs: state.editing && !state.full });
    }
    return { steps: expected };
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive: (plan, observe) => driveEditor(plan, observe, realEditorInitial, realEditorStep, realEditorRuns),
    },
    {
      name: "toy",
      kind: "toy",
      drive: (plan, observe) => driveEditor(plan, observe, toyEditorInitial, toyEditorStep, (s) => s.editing && !s.full),
    },
  ],
  check: (_plan, trace, expected) => {
    const steps = obsOf(trace, "steps") as readonly EditorStepRecord[];
    for (let i = 0; i < steps.length; i++) {
      const cur = steps[i]!;
      const prev = i > 0 ? steps[i - 1]!.state : undefined;
      if (cur.effects.say?.mode === "edit" && !cur.runs) {
        return violation("editor-state-machine", `steps[${i}]`, "told page edit while !runs (editing && !full)", {
          actual: cur.effects.say,
          expected: "standby",
        });
      }
      if (cur.effects.say && prev && cur.effects.say.mode === prev.told.mode) {
        return violation("editor-state-machine", `steps[${i}]`, "emitted duplicate say effect", {
          actual: cur.effects.say,
          expected: undefined,
        });
      }
    }
    return differs("editor-state-machine", "steps", steps, expected.steps, "editor step trace diverged from model") ?? pass;
  },
  calibrations: [
    {
      name: "edit-word-during-fullscreen-caught",
      law: "editor-state-machine",
      difference: "told page edit while !runs",
      history: "edit-fullscreen-standby-and-dedupe",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "steps"
            ? {
                checkpoint: o.checkpoint,
                value: (o.value as EditorStepRecord[]).map((r, idx) =>
                  idx === 4
                    ? {
                        ...r,
                        state: { ...r.state, told: { mode: "edit" } },
                        effects: { ...r.effects, say: { mode: "edit" } },
                      }
                    : r
                ),
              }
            : o
        ),
    },
    {
      name: "duplicate-say-caught",
      law: "editor-state-machine",
      difference: "emitted duplicate say effect",
      history: "edit-fullscreen-standby-and-dedupe",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "steps"
            ? {
                checkpoint: o.checkpoint,
                value: (o.value as EditorStepRecord[]).map((r, idx) => (idx === 1 ? { ...r, effects: { say: { mode: "standby" } } } : r)),
              }
            : o
        ),
    },
  ],
  determinism: true,
  differential: {
    against: ["real", "toy"],
    project: (trace) => ({ steps: obsOf(trace, "steps") }),
  },
});

// ===========================================================================
// ORACLE 2: Frame reload-loop guard & nav tracking (`client/shell/reload-state.ts`)
// ===========================================================================

const ReloadHistorySchema = Schema.Struct({
  steps: Schema.Array(
    Schema.Struct({
      dt: Schema.Literals([0, 300, 500, 1_000, RELOAD_WINDOW_MS - 1, RELOAD_WINDOW_MS, RELOAD_WINDOW_MS + 1_000]),
      /** The editor asks for a reload (a retry: its page doesn't match), or for a new version (news); the person's input. */
      kind: Schema.Literals(["reload", "news", "activity", "reset"]),
    })
  ).check(Schema.isMinLength(1), Schema.isMaxLength(16)),
  navs: Schema.Array(
    Schema.Struct({
      editing: Schema.Boolean,
      cur: Schema.Literals(["index.html", "about.html", "blog/post.html"]),
      nav: Schema.Literals(["", "index.html", "about.html", "blog/post.html"]),
      def: Schema.Literals(["index.html", "home.html"]),
    })
  ).check(Schema.isMinLength(1), Schema.isMaxLength(6)),
  /** What the page says the person did (erga-activity). */
  acts: Schema.Array(Schema.Literals(["key", "edit", "focus", "read"])).check(Schema.isMaxLength(6)),
});

type ReloadHistory = typeof ReloadHistorySchema.Type;

defineOracle({
  id: "page.reload-state",
  owns: ["client/shell/reload-state.ts"],
  law: {
    id: "reload-loop-guard",
    statement:
      "reload-state allows at most MAX_RELOADS retries inside RELOAD_WINDOW_MS before stopping once and refusing further asks until reset; a reload for a new version of the page's files is no retry: it goes at once, also right after another reload, and only more than MAX_RENDERS (10) of them in a row, each within RELOAD_WINDOW_MS of the reload before with no input of the person between (a page that writes its own file as it loads), stop it; the person's input clears that count and never the retries, and a new version clears neither (a frame that asks again and for new versions in turn stops while the person types); pageForNav follows navigation only while editing; every input of the person in the page, a key or an edit with no key (dictation, a paste from the menu), and their reading (a scroll, the wheel, a touch), holds a release's reload of the tab, and a focus does not.",
    authority: "client/shell/reload-state.ts",
  },
  arbitrary: Arbitrary.schema(ReloadHistorySchema),
  states: ["counting", "window-reset", "stopped", "refused", "reset"],
  histories: {
    fixedSeeds: [0, 1],
    runs: 35,
    constructed: [
      {
        // (The hunt's seed 9087, 2026-12-11: an agent's third change in a row was refused. And a page that writes its
        // own file as it loads: stopped after 10, and stays stopped for a new version. The person's input clears
        // the count of new versions, never the retries.)
        name: "news-at-once-and-a-self-writing-page",
        enters: ["counting", "stopped", "refused", "reset"],
        build: (): ReloadHistory => ({
          steps: [
            { dt: 0, kind: "reload" },
            { dt: 300, kind: "news" },
            { dt: 300, kind: "news" },
            { dt: 0, kind: "activity" },
            ...Array.from({ length: MAX_RENDERS + 1 }, () => ({ dt: 300, kind: "news" }) as const),
            { dt: 300, kind: "news" },
            { dt: 0, kind: "reset" },
            { dt: 0, kind: "reload" },
            { dt: 0, kind: "activity" },
            { dt: 300, kind: "reload" },
            { dt: 0, kind: "activity" },
            { dt: 300, kind: "reload" },
            { dt: RELOAD_WINDOW_MS, kind: "news" },
          ],
          navs: [{ editing: true, cur: "index.html", nav: "about.html", def: "index.html" }],
          acts: ["key"],
        }),
      },
      {
        // (Read from the code, 2026-12-11: a new version cleared the retries and the person's input the new versions,
        // so a frame that asked for both in turn while the person typed reloaded for ever.)
        name: "retries-and-news-in-turn-stop-while-the-person-types",
        enters: ["counting", "stopped", "refused"],
        build: (): ReloadHistory => ({
          steps: [
            { dt: 0, kind: "reload" },
            { dt: 300, kind: "news" },
            { dt: 0, kind: "activity" },
            { dt: 300, kind: "reload" },
            { dt: 300, kind: "news" },
            { dt: 0, kind: "activity" },
            { dt: 300, kind: "reload" },
            { dt: 300, kind: "news" },
          ],
          navs: [{ editing: true, cur: "index.html", nav: "", def: "index.html" }],
          acts: ["edit"],
        }),
      },
      {
        name: "burst-stop-refuse-and-reset",
        enters: ["counting", "window-reset", "stopped", "refused", "reset"],
        build: (): ReloadHistory => ({
          steps: [
            { dt: 0, kind: "reload" },
            { dt: RELOAD_WINDOW_MS, kind: "reload" },
            { dt: 1_000, kind: "reload" },
            { dt: 1_000, kind: "reload" },
            { dt: 1_000, kind: "reload" },
            { dt: 0, kind: "reset" },
            { dt: 0, kind: "reload" },
          ],
          navs: [
            { editing: true, cur: "index.html", nav: "about.html", def: "index.html" },
            { editing: false, cur: "index.html", nav: "about.html", def: "index.html" },
            { editing: true, cur: "about.html", nav: "", def: "home.html" },
          ],
          acts: ["key", "edit", "focus", "read"],
        }),
      },
    ],
  },
  model: (h) => {
    // The person's frame: a retry counts toward a burst; a new version goes at once, and only a run of them with no
    // input between is a loop.
    let phase: "idle" | "counting" | "stopped" = "idle";
    let tries = 0;
    let lastAt = Number.NEGATIVE_INFINITY;
    let renders = 0;
    let now = 10_000;
    const st = (): ReloadState => ({ phase, tries, lastAt, renders });
    const trace: { state: ReloadState; effects: ReloadEffect[] }[] = [];
    for (const s of h.steps) {
      now += s.dt;
      let effects: ReloadEffect[] = [];
      if (s.kind === "reset") [phase, tries, lastAt, renders] = ["idle", 0, Number.NEGATIVE_INFINITY, 0];
      else if (s.kind === "activity") renders = 0;
      else if (phase === "stopped") effects = ["refuse"];
      else {
        const quiet = now - lastAt >= 15_000;
        if (s.kind === "news") renders = quiet ? 1 : renders + 1;
        if (quiet) tries = 0;
        tries = s.kind === "news" ? (renders > 10 ? 10 : tries) : tries + 1;
        const loop = s.kind === "news" ? renders > 10 : tries > 2;
        if (loop && s.kind === "reload") tries = 2;
        phase = loop ? "stopped" : "counting";
        lastAt = now;
        effects = [loop ? "stop" : "reload"];
      }
      trace.push({ state: st(), effects });
    }
    const navs = h.navs.map((n) => {
      if (!n.editing) return { path: n.cur, changed: false };
      const path = n.nav || n.def;
      return { path, changed: path !== n.cur };
    });
    // (Was a bug, 2026-12-11: an edit with no key held nothing, and a release reloaded the tab mid-dictation.)
    const acts = h.acts.map((k) =>
      k === "focus" ? { holds: false, chrome: null } : { holds: true, chrome: k === "key" ? "key" : k === "edit" ? "hide" : null }
    );
    return { max: 2, win: 15_000, renders: 10, trace, navs, acts };
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive: (h, observe) => {
        let s = reloadInitial;
        let now = 10_000;
        const trace: { state: ReloadState; effects: ReloadEffect[] }[] = [];
        const send = (ev: ReloadEvent) => {
          const prev = s;
          const r = reloadStep(s, ev);
          s = r.state;
          if (s.phase === "counting" && prev.phase === "counting" && s.tries === 1 && ev.type == "reload" && !ev.news)
            observe("reach", "window-reset");
          if (s.phase === "counting") observe("reach", "counting");
          if (r.effects.includes("stop")) observe("reach", "stopped");
          if (r.effects.includes("refuse")) observe("reach", "refused");
          if (ev.type === "reset") observe("reach", "reset");
          trace.push(r);
        };
        for (const step of h.steps) {
          now += step.dt;
          if (step.kind === "reset" || step.kind === "activity") send({ type: step.kind });
          else send({ type: "reload", now, news: step.kind === "news" });
        }
        observe("consts", { max: MAX_RELOADS, win: RELOAD_WINDOW_MS, renders: MAX_RENDERS });
        observe("trace", trace);
        observe(
          "navs",
          h.navs.map((n) => pageForNav(n.editing, n.cur, n.nav, n.def))
        );
        observe("acts", h.acts.map(activityDoes));
      },
    },
  ],
  check: (_h, trace, exp) =>
    differs(
      "reload-loop-guard",
      "consts",
      obsOf(trace, "consts"),
      { max: exp.max, win: exp.win, renders: exp.renders },
      "reload constants mismatch"
    ) ??
    differs("reload-loop-guard", "trace", obsOf(trace, "trace"), exp.trace, "reload step trace diverged") ??
    differs("reload-loop-guard", "navs", obsOf(trace, "navs"), exp.navs, "pageForNav diverged") ??
    differs("reload-loop-guard", "acts", obsOf(trace, "acts"), exp.acts, "the person's input does not hold a release's reload") ??
    pass,
  calibrations: [
    {
      name: "infinite-reload-caught",
      law: "reload-loop-guard",
      difference: "diverged",
      history: "burst-stop-refuse-and-reset",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "trace"
            ? {
                checkpoint: o.checkpoint,
                value: (o.value as { effects: string[] }[]).map((r, i) => (i === 3 ? { ...r, effects: ["reload"] } : r)),
              }
            : o
        ),
    },
    ...(["key", "edit", "read"] as const).map((kind) => ({
      name: `${kind}-holds-none-caught`,
      law: "reload-loop-guard",
      difference: "does not hold",
      history: "burst-stop-refuse-and-reset",
      corrupt: (trace: readonly Observation[]) =>
        trace.map((o) =>
          o.checkpoint === "acts"
            ? {
                checkpoint: o.checkpoint,
                value: (o.value as { holds: boolean }[]).map((a, i) =>
                  i === { key: 0, edit: 1, read: 3 }[kind] ? { ...a, holds: false } : a
                ),
              }
            : o
        ),
    })),
  ],
  determinism: true,
});

// ===========================================================================
// ORACLE 3: Viewer edit-boot phase (`client/common/edit-phase.ts`)
// ===========================================================================

const EditPhaseHistorySchema = Schema.Struct({
  initEditing: Schema.Boolean,
  initRestored: Schema.Boolean,
  events: Schema.Array(
    Schema.Union([
      Schema.Struct({ type: Schema.Literal("edit"), on: Schema.Boolean, motion: Schema.Boolean }),
      Schema.Struct({ type: Schema.Literal("warm") }),
      Schema.Struct({ type: Schema.Literal("ready") }),
      Schema.Struct({ type: Schema.Literal("failed") }),
      Schema.Struct({ type: Schema.Literal("closed") }),
      Schema.Struct({ type: Schema.Literal("restore-timeout") }),
    ])
  ).check(Schema.isMinLength(1), Schema.isMaxLength(12)),
});

type EditPhaseHistory = typeof EditPhaseHistorySchema.Type;

defineOracle({
  id: "page.edit-phase",
  owns: ["client/common/edit-phase.ts"],
  law: {
    id: "edit-phase-load-once",
    statement:
      "The editor code loads at most once per page load; warm loads ahead out of sight; reduced motion skips closing; failed boots drop ?edit and retry reloads on pencil; looks() matches phase invariants.",
    authority: "client/common/edit-phase.ts",
  },
  arbitrary: Arbitrary.schema(EditPhaseHistorySchema),
  states: ["booting", "editing", "closing", "failed", "warm-ready", "restore-timeout"],
  histories: {
    fixedSeeds: [0, 1],
    runs: 35,
    constructed: [
      {
        name: "warm-edit-close-reopen",
        enters: ["warm-ready", "editing", "closing"],
        build: (): EditPhaseHistory => ({
          initEditing: false,
          initRestored: false,
          events: [
            { type: "warm" },
            { type: "ready" },
            { type: "edit", on: true, motion: true },
            { type: "edit", on: false, motion: true },
            { type: "edit", on: true, motion: true },
            { type: "edit", on: false, motion: true },
            { type: "closed" },
            { type: "edit", on: true, motion: false },
            { type: "edit", on: false, motion: false },
          ],
        }),
      },
      {
        name: "restored-timeout-and-failure",
        enters: ["booting", "restore-timeout", "failed"],
        build: (): EditPhaseHistory => ({
          initEditing: true,
          initRestored: true,
          events: [{ type: "restore-timeout" }, { type: "failed" }, { type: "edit", on: true, motion: true }],
        }),
      },
    ],
  },
  model: (h) => {
    let s: EditState = h.initEditing ? { phase: "booting", restored: h.initRestored } : { phase: "viewing", editor: "none" };
    let loads = h.initEditing ? 1 : 0;
    const steps: { state: EditState; effects: string[]; looks: ReturnType<typeof looks> }[] = [];
    const lks = (st: EditState) => {
      const running = st.phase === "editing" || st.phase === "closing" || (st.phase === "viewing" && st.editor === "ready");
      return {
        editing: st.phase === "booting" || st.phase === "editing" || st.phase === "closing",
        closing: st.phase === "closing",
        ready: running || (st.phase === "booting" && st.restored),
        live: st.phase === "editing" || st.phase === "closing",
        failed: st.phase === "failed",
      };
    };
    for (const ev of h.events as EditEvent[]) {
      let effects: string[] = [];
      if (s.phase === "viewing") {
        if (ev.type === "warm" && s.editor === "none") {
          s = { phase: "viewing", editor: "loading" };
          effects = ["load"];
        } else if (ev.type === "edit" && ev.on) {
          if (s.editor === "ready") {
            s = { phase: "editing" };
            effects = ["editor-on"];
          } else if (s.editor === "failed") {
            effects = ["retry"];
          } else {
            effects = s.editor === "none" ? ["load"] : [];
            s = { phase: "booting", restored: false };
          }
        } else if (s.editor === "loading" && ev.type === "ready") {
          s = { phase: "viewing", editor: "ready" };
          effects = ["unrestore"];
        } else if (s.editor === "loading" && ev.type === "failed") {
          s = { phase: "viewing", editor: "failed" };
        }
      } else if (s.phase === "booting") {
        if (ev.type === "edit" && !ev.on) {
          effects = s.restored ? ["unrestore"] : [];
          s = { phase: "viewing", editor: "loading" };
        } else if (ev.type === "ready") {
          s = { phase: "editing" };
          effects = ["unrestore"];
        } else if (ev.type === "failed") {
          s = { phase: "failed" };
          effects = ["unrestore", "drop-edit"];
        } else if (ev.type === "restore-timeout" && s.restored) {
          s = { phase: "booting", restored: false };
          effects = ["unrestore"];
        }
      } else if (s.phase === "editing") {
        if (ev.type === "edit" && !ev.on) {
          s = ev.motion ? { phase: "closing" } : { phase: "viewing", editor: "ready" };
          effects = ev.motion ? ["take-title", "editor-off", "close-later"] : ["take-title", "editor-off"];
        }
      } else if (s.phase === "closing") {
        if (ev.type === "edit" && ev.on) {
          s = { phase: "editing" };
          effects = ["cancel-close", "editor-on"];
        } else if (ev.type === "closed") {
          s = { phase: "viewing", editor: "ready" };
        }
      } else if (s.phase === "failed") {
        if (ev.type === "edit" && ev.on) effects = ["retry"];
      }
      if (effects.includes("load")) loads++;
      steps.push({ state: s, effects, looks: lks(s) });
    }
    return { initEffects: h.initEditing ? ["load"] : [], loads, steps };
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive: (h, observe) => {
        const init = editStart(h.initEditing, h.initRestored);
        let s = init.state;
        let loads = init.effects.filter((x) => x === "load").length;
        if (s.phase === "booting") observe("reach", "booting");
        const steps = (h.events as EditEvent[]).map((ev) => {
          const prev = s;
          const r = editNext(s, ev);
          s = r.state;
          loads += r.effects.filter((x) => x === "load").length;
          if (s.phase === "booting") observe("reach", "booting");
          if (s.phase === "editing") observe("reach", "editing");
          if (s.phase === "closing") observe("reach", "closing");
          if (s.phase === "failed") observe("reach", "failed");
          if (s.phase === "viewing" && s.editor === "ready") observe("reach", "warm-ready");
          if (prev.phase === "booting" && prev.restored && ev.type === "restore-timeout") observe("reach", "restore-timeout");
          return { state: s, effects: r.effects, looks: looks(s) };
        });
        observe("out", { initEffects: init.effects, loads, steps });
      },
    },
  ],
  check: (_h, trace, exp) => {
    const out = obsOf(trace, "out") as typeof exp;
    if (out.loads > 1) {
      return violation("edit-phase-load-once", "loads", "editor loaded more than once", { actual: out.loads, expected: "<= 1" });
    }
    return differs("edit-phase-load-once", "out", out, exp, "edit-phase diverged from model") ?? pass;
  },
  calibrations: [
    {
      name: "double-load-caught",
      law: "edit-phase-load-once",
      difference: "more than once",
      history: "warm-edit-close-reopen",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "out" ? { checkpoint: o.checkpoint, value: { ...(o.value as object), loads: 2 } } : o)),
    },
  ],
  determinism: true,
});

// ===========================================================================
// ORACLE 4: Shell comment box state machine (`client/common/comment-box-state.ts`)
// ===========================================================================

const BOX_ASKS: readonly (Ask | null)[] = [
  null,
  { card: "", act: "add", anchor: { start: "AQ==", end: "Ag==", quote: "hi" } },
  { card: "t1", act: "reply", thread: "t1" },
  { card: "e:c1", act: "edit", comment: "c1" },
  // (The new comment that "@agent" typed in the page's text started: on the tag.)
  { card: "", act: "add", anchor: { start: "Aw==", end: "BA==", quote: "@agent" }, tag: true },
];

const BoxEventSchema = Schema.Union([
  Schema.Struct({ type: Schema.Literal("asked"), askIdx: Schema.Literals([0, 1, 2, 3, 4]), focus: Schema.Boolean }),
  Schema.Struct({ type: Schema.Literal("send"), text: Schema.Literals(["", " ", "old", "new note"]) }),
  Schema.Struct({ type: Schema.Literal("cancel"), text: Schema.Literals(["", " ", "old", "new note", "@agent "]) }),
  Schema.Struct({
    type: Schema.Literal("answered"),
    card: Schema.Literals(["", "t1", "e:c1"]),
    action: Schema.Literals(["add", "reply", "edit"]),
    busy: Schema.Boolean,
  }),
  Schema.Struct({ type: Schema.Literal("ended"), why: Schema.Literals(["done", "stopped"]) }),
  Schema.Struct({
    type: Schema.Literal("failed"),
    card: Schema.Literals(["", "t1", "e:c1"]),
    action: Schema.Literals(["add", "reply", "edit"]),
    text: Schema.Literals(["retry me"]),
  }),
]);

const BoxHistorySchema = Schema.Struct({
  events: Schema.Array(BoxEventSchema).check(Schema.isMinLength(1), Schema.isMaxLength(10)),
});

type BoxHistory = typeof BoxHistorySchema.Type;

function resolveBoxEvents(h: BoxHistory): readonly BoxEvent[] {
  return h.events.map((e) => {
    if (e.type === "asked") return { type: "asked", ask: BOX_ASKS[e.askIdx]!, focus: e.focus, text: e.askIdx == 3 ? "old" : null };
    if (e.type === "answered") return { type: "answered", card: e.card, action: e.action, thread: { id: "t1" }, busy: e.busy };
    if (e.type === "failed") return { type: "failed", card: e.card, action: e.action, message: "No.", text: e.text };
    return e;
  });
}

defineOracle({
  id: "page.comment-box-state",
  owns: ["client/common/comment-box-state.ts"],
  law: {
    id: "comment-box-lifecycle",
    statement:
      "comment-box-state opens an edit with its comment's text in the same step, cancels unchanged edits without network calls, prevents canceling in-flight edits, restores failed edit text via held, gives the page the focus as a new comment goes and makes its box the thread's at the answer or at the page's word for the thread's box before it, and defers agent turn-ended notices until in-flight sends complete. The box of a new comment that a mention put in the page's text started (\"@agent\" typed, or a mention picked) opens with that mention, its anchor's quote, and a space, and no other word; every other new comment's and reply's box opens empty. Esc on a box with words that are not sent (any in a new comment's or a reply's but the tag that it opened with; in an edit's, other words than its comment's; never an emptied box's) leaves the box open with them and tells the page so, which asks the person; on a box with none, an emptied one too, it closes the box.",
    authority: "client/common/comment-box-state.ts",
  },
  arbitrary: Arbitrary.schema(BoxHistorySchema),
  resolve: resolveBoxEvents,
  states: [
    "add-sent",
    "edit-opens-filled",
    "add-box-is-reply",
    "add-box-is-reply-before-its-answer",
    "edit-unchanged-cancel",
    "edit-held-restore",
    "ended-deferred",
    "typed-tag-opens-with-the-tag",
    "esc-keeps-a-box-with-words",
    "esc-closes-an-emptied-box",
    "esc-closes-a-box-with-its-tag-alone",
    "esc-closes-an-edit-as-it-was",
  ],
  histories: {
    fixedSeeds: [0, 1],
    runs: 35,
    constructed: [
      {
        name: "add-deferred-end-and-edit-restore",
        enters: [
          "add-sent",
          "edit-opens-filled",
          "add-box-is-reply",
          "add-box-is-reply-before-its-answer",
          "edit-unchanged-cancel",
          "edit-held-restore",
          "ended-deferred",
        ],
        build: (): BoxHistory => ({
          events: [
            { type: "asked", askIdx: 1, focus: true },
            { type: "send", text: "new note" },
            { type: "ended", why: "done" },
            { type: "answered", card: "", action: "add", busy: false },
            { type: "asked", askIdx: 2, focus: false },
            { type: "asked", askIdx: 3, focus: true },
            { type: "send", text: "old" },
            { type: "asked", askIdx: 3, focus: true },
            { type: "send", text: "new note" },
            { type: "asked", askIdx: 0, focus: false },
            { type: "failed", card: "e:c1", action: "edit", text: "retry me" },
            { type: "asked", askIdx: 3, focus: true },
            // A new comment whose thread the page has before the answer: its box is the thread's, as it is.
            { type: "asked", askIdx: 1, focus: true },
            { type: "send", text: "new note" },
            { type: "asked", askIdx: 2, focus: false },
          ],
        }),
      },
      {
        name: "typed-tag-opens-with-the-tag",
        enters: ["typed-tag-opens-with-the-tag"],
        build: (): BoxHistory => ({
          events: [
            { type: "asked", askIdx: 4, focus: true },
            { type: "asked", askIdx: 4, focus: true },
            { type: "cancel", text: "@agent " },
            { type: "asked", askIdx: 1, focus: true },
            { type: "asked", askIdx: 4, focus: false },
            { type: "send", text: "new note" },
          ],
        }),
      },
      {
        name: "esc-and-words-not-sent",
        enters: [
          "esc-keeps-a-box-with-words",
          "esc-closes-an-emptied-box",
          "esc-closes-a-box-with-its-tag-alone",
          "esc-closes-an-edit-as-it-was",
        ],
        build: (): BoxHistory => ({
          events: [
            // A new comment's box: Esc with words leaves it open, and with none (emptied) closes it.
            { type: "asked", askIdx: 1, focus: true },
            { type: "cancel", text: "new note" },
            { type: "cancel", text: " " },
            // A tag's box: more than its tag is words; its tag alone is none.
            { type: "asked", askIdx: 4, focus: true },
            { type: "cancel", text: "new note" },
            { type: "cancel", text: "@agent " },
            // Emptied, a tag's box holds none either.
            { type: "asked", askIdx: 4, focus: true },
            { type: "cancel", text: "" },
            // An edit's box: other words than its comment's are words; its comment's are none, and so is no word.
            { type: "asked", askIdx: 3, focus: true },
            { type: "cancel", text: "new note" },
            { type: "cancel", text: "old" },
            { type: "asked", askIdx: 3, focus: true },
            { type: "cancel", text: "" },
            // A reply on its way: what is typed in its box since is the next reply's words.
            { type: "asked", askIdx: 2, focus: true },
            { type: "send", text: "new note" },
            { type: "cancel", text: "new note" },
            { type: "cancel", text: "" },
          ],
        }),
      },
    ],
  },
  model: (events) => {
    let s: BoxState = { ask: null, was: null, busy: [], held: null, ended: null, pics: [] };
    return events.map((e) => {
      let effects: BoxEffect[] = [];
      if (e.type === "asked") {
        if (e.ask && JSON.stringify(e.ask) === JSON.stringify(s.ask)) {
          effects = e.focus ? [{ do: "focus" }] : [];
        } else if (!e.ask) {
          s = { ...s, ask: null, was: null };
          effects = [{ do: "page" }];
        } else if (s.ask?.card === "" && s.busy.includes("") && e.ask.act === "reply") {
          // The sent new comment's box becomes its thread's, as it is.
          s = { ...s, ask: e.ask };
          effects = e.focus ? [{ do: "focus" }] : [];
        } else if (s.held?.card === e.ask.card && !s.busy.includes(e.ask.card)) {
          const held = s.held;
          s = { ...s, ask: e.ask, was: held.was, held: null };
          effects = [{ do: "fill", text: held.text }, { do: e.focus ? "focus" : "page" }];
        } else {
          // An edit's box opens with its comment's text; a mention's new comment, with the mention (its anchor's
          // quote) and a space; another, empty.
          const text = e.ask.act === "edit" ? (e.text ?? "") : null;
          s = { ...s, ask: e.ask, was: text };
          effects = [
            { do: "fill", text: text ?? (e.ask.act === "add" && e.ask.tag === true && e.ask.anchor ? e.ask.anchor.quote + " " : "") },
            { do: e.focus ? "focus" : "page" },
          ];
        }
      } else if (e.type === "send") {
        const text = e.text.trim();
        const ask = s.ask;
        if (ask && text && !s.busy.includes(ask.card)) {
          if (ask.act === "edit" && text === s.was) {
            s = { ...s, ask: null, was: null };
            effects = [{ do: "tell", message: { type: "erga-comment-cancel", card: ask.card } }, { do: "page" }];
          } else {
            s = { ...s, busy: [...s.busy, ask.card], held: ask.act === "edit" ? { card: ask.card, text, was: s.was! } : s.held };
            effects = [
              { do: "tell", message: { type: "erga-comment-sent", card: ask.card, text } },
              ...(ask.act === "edit" ? [] : [{ do: "fill", text: "" } as const]),
              { do: "call", ask, text },
              // A new comment sent: the keys go back to the page.
              ...(ask.act === "add" ? [{ do: "page" } as const] : []),
            ];
          }
        }
      } else if (e.type === "cancel") {
        if (s.ask && !(s.ask.act === "edit" && s.busy.includes(s.ask.card))) {
          const card = s.ask.card;
          // What the box opened with: other words than that are the person's, not sent.
          const opened = s.ask.act === "edit" ? s.was : s.ask.act === "add" && s.ask.tag === true ? (s.ask.anchor?.quote ?? "") : "";
          if (e.text.trim() !== "" && e.text.trim() !== opened) {
            effects = [{ do: "tell", message: { type: "erga-comment-cancel", card, words: true } }];
          } else {
            s = { ...s, ask: null, was: null };
            effects = [{ do: "tell", message: { type: "erga-comment-cancel", card } }, { do: "page" }];
          }
        }
      } else if (e.type === "answered") {
        const busy = s.busy.filter((c) => c !== e.card);
        const turn: BoxEffect[] =
          s.ended !== null && !busy.length && !e.busy ? [{ do: "tell", message: { type: "erga-comment-turn", why: s.ended } }] : [];
        s = { ...s, busy, ended: busy.length ? s.ended : null, held: s.held?.card === e.card ? null : s.held };
        // The new comment's box is its thread's box for a reply from its answer on.
        if (e.action === "add" && s.ask?.card === "") s = { ...s, ask: { card: "t1", act: "reply", thread: "t1" } };
        effects = [{ do: "tell", message: { type: "erga-comment-answered", card: e.card, action: e.action, thread: e.thread } }, ...turn];
      } else if (e.type === "ended") {
        if (s.busy.length) s = { ...s, ended: e.why };
        else effects = [{ do: "tell", message: { type: "erga-comment-turn", why: e.why } }];
      } else if (e.type === "failed") {
        const back: BoxEffect[] = s.ask?.card === e.card && e.action !== "edit" ? [{ do: "fill", text: e.text }] : [];
        s = { ...s, busy: s.busy.filter((c) => c !== e.card), ended: s.busy.length > 1 ? s.ended : null };
        effects = [{ do: "tell", message: { type: "erga-comment-failed", card: e.card, action: e.action, message: e.message } }, ...back];
      }
      return { state: s, effects };
    });
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive: (events, observe) => {
        let s = boxInitial;
        const trace = events.map((e) => {
          const prev = s;
          const r = boxStep(s, e);
          s = r.state;
          if (e.type === "send" && r.effects.some((x) => x.do === "call" && x.ask.act === "add")) observe("reach", "add-sent");
          if (e.type === "asked" && s.was !== null && !prev.held && r.effects.some((x) => x.do === "fill" && x.text === s.was))
            observe("reach", "edit-opens-filled");
          if (e.type === "asked" && prev.ask?.act === "reply" && !r.effects.length && !e.focus) observe("reach", "add-box-is-reply");
          if (e.type === "asked" && prev.ask?.card === "" && s.ask?.act === "reply" && !r.effects.some((x) => x.do === "fill"))
            observe("reach", "add-box-is-reply-before-its-answer");
          if (
            e.type === "send" &&
            prev.ask?.act === "edit" &&
            r.effects.some((x) => x.do === "tell" && x.message.type === "erga-comment-cancel")
          )
            observe("reach", "edit-unchanged-cancel");
          if (e.type === "asked" && prev.held && !s.held && s.ask?.act === "edit") observe("reach", "edit-held-restore");
          if (e.type === "ended" && prev.busy.length > 0) observe("reach", "ended-deferred");
          if (e.type === "asked" && s.ask?.act === "add" && s.ask.tag && r.effects.some((x) => x.do === "fill" && x.text === "@agent "))
            observe("reach", "typed-tag-opens-with-the-tag");
          if (e.type === "cancel" && prev.ask && s === prev && r.effects.length === 1) observe("reach", "esc-keeps-a-box-with-words");
          if (e.type === "cancel" && prev.ask && !s.ask)
            observe(
              "reach",
              prev.ask.act === "edit"
                ? "esc-closes-an-edit-as-it-was"
                : prev.ask.act === "add" && prev.ask.tag
                  ? "esc-closes-a-box-with-its-tag-alone"
                  : "esc-closes-an-emptied-box"
            );
          return r;
        });
        observe("trace", trace);
      },
    },
  ],
  check: (_events, trace, exp) =>
    differs("comment-box-lifecycle", "trace", obsOf(trace, "trace"), exp, "comment-box-state diverged") ?? pass,
  calibrations: [
    {
      name: "unchanged-edit-call-caught",
      law: "comment-box-lifecycle",
      difference: "diverged",
      history: "add-deferred-end-and-edit-restore",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "trace"
            ? {
                checkpoint: o.checkpoint,
                value: (o.value as { effects: BoxEffect[] }[]).map((r, i) => (i === 6 ? { ...r, effects: [] } : r)),
              }
            : o
        ),
    },
  ],
  determinism: true,
});
