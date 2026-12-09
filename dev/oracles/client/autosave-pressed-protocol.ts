// Oracles for client/common/autosave.ts and client/common/pressed.ts (both used directly by live-rows.ts):
//   1. `client.autosave.machine-and-owner`: differential real-vs-toy for autoStart/autoStep plus virtual-clock
//      DOM/SaveMark owner verification (PAUSE_MS, ready, data-unsaved, retry, stop).
//   2. `client.pressed.click-and-drag-deferral`: differential real-vs-toy for presses() across pointer/drag/
//      dragleave/window-blur vs child-blur events, capture phase, default setTimeout later, and deferred draw dedup.
// Imported by dev/oracles/client/client-voice-rows.oracle.test.ts.

import { Arbitrary, Schema } from "effect";
import { type Auto, type AutoEffect, type AutoEvent, autosave, autoStart, autoStep, PAUSE_MS } from "../../../client/common/autosave.ts";
import { afterPress, pressedIn, presses } from "../../../client/common/pressed.ts";
import type { At, SaveMark } from "../../../shared/browser/save-mark.ts";
import { defineOracle, differs, type Observation, pass, violation } from "../index.ts";

function checkEq(bad: string[], label: string, actual: unknown, expected: unknown): void {
  if (JSON.stringify(actual) != JSON.stringify(expected)) {
    bad.push(`${label}: got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
  }
}

async function flushMicro(n = 8): Promise<void> {
  for (let i = 0; i < n; i++) await Promise.resolve();
}

function makeClock(start = 10_000) {
  let now = start;
  let nextId = 1;
  const timers = new Map<number, { due: number; fn: () => void }>();
  const origNow = Date.now;
  const origSet = globalThis.setTimeout;
  const origClear = globalThis.clearTimeout;
  Date.now = () => now;
  globalThis.setTimeout = ((fn: () => void, ms = 0) => {
    const id = nextId++;
    timers.set(id, { due: now + Math.max(0, ms), fn });
    return id as unknown as ReturnType<typeof setTimeout>;
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((id?: ReturnType<typeof setTimeout>) => {
    timers.delete(Number(id));
  }) as typeof clearTimeout;
  return {
    advance(ms: number) {
      const target = now + ms;
      while (true) {
        let best: [number, { due: number; fn: () => void }] | null = null;
        for (const e of timers) if (e[1].due <= target && (!best || e[1].due < best[1].due)) best = e;
        if (!best) break;
        timers.delete(best[0]);
        now = best[1].due;
        best[1].fn();
      }
      now = target;
    },
    restore() {
      Date.now = origNow;
      globalThis.setTimeout = origSet;
      globalThis.clearTimeout = origClear;
    },
  };
}

class TreeNode {
  attrs = new Map<string, string>();
  children: TreeNode[] = [];
  toggleAttribute(k: string, force?: boolean) {
    const on = force === undefined ? !this.attrs.has(k) : force;
    if (on) this.attrs.set(k, "");
    else this.attrs.delete(k);
    return on;
  }
  removeAttribute(k: string) {
    this.attrs.delete(k);
  }
  hasAttribute(k: string) {
    return this.attrs.has(k);
  }
  append(child: TreeNode) {
    this.children.push(child);
  }
  contains(node: unknown): boolean {
    return node == this || this.children.some((c) => c.contains(node));
  }
}

// ============================================================================
// Law 1: client/common/autosave.ts (`autoStep` differential + `autosave` owner)
// ============================================================================

const AutoValSchema = Schema.Literals(["a", "b", "c"]);
const AutoActionSchema = Schema.Union([
  Schema.Struct({ t: Schema.Literal("change"), value: AutoValSchema, now: Schema.Boolean }),
  Schema.Struct({ t: Schema.Literal("pause"), offset: Schema.Literals([0, -1, 1]) }),
  Schema.Struct({ t: Schema.Literal("done") }),
  Schema.Struct({ t: Schema.Literal("refused"), why: Schema.Literals(["denied", "bad"]) }),
  Schema.Struct({ t: Schema.Literal("retry") }),
]);
const AutoHistorySchema = Schema.Struct({
  initial: AutoValSchema,
  actions: Schema.Array(AutoActionSchema).check(Schema.isMinLength(1), Schema.isMaxLength(14)),
});
type AutoHistory = typeof AutoHistorySchema.Type;

function toyAutoStep(s: Auto, e: AutoEvent): [Auto, AutoEffect[]] {
  const sendSave = (value: string, mark = true): [Auto, AutoEffect[]] => [
    { ...s, at: "saving", value, sent: value },
    [{ t: "save", value }, ...(mark ? [{ t: "mark" as const, at: "saving" as const }] : [])],
  ];
  if (e.t == "change") {
    if (s.at == "saving") return [{ ...s, value: e.value }, []];
    if (e.value == s.saved) return [{ ...s, at: "idle", value: e.value }, s.at == "idle" ? [] : [{ t: "mark", at: "saved" }]];
    if (s.at == "failed" && e.value == s.sent) return [s, []];
    if (e.now) return sendSave(e.value, s.at != "waiting");
    const n = s.n + 1;
    return [
      { ...s, at: "waiting", value: e.value, n },
      [{ t: "wait", n }, ...(s.at == "waiting" ? [] : [{ t: "mark" as const, at: "saving" as const }])],
    ];
  }
  if (e.t == "pause") return s.at == "waiting" && e.n == s.n ? sendSave(s.value, false) : [s, []];
  if (e.t == "done") {
    if (s.at != "saving") return [s, []];
    const has = { ...s, saved: s.sent };
    return s.value != s.sent
      ? [{ ...has, sent: s.value }, [{ t: "save", value: s.value }]]
      : [{ ...has, at: "idle" }, [{ t: "mark", at: "saved" }]];
  }
  if (e.t == "refused") {
    if (s.at != "saving") return [s, []];
    if (s.value == s.saved) return [{ ...s, at: "idle" }, [{ t: "mark", at: "saved" }]];
    if (s.value != s.sent) return [{ ...s, sent: s.value }, [{ t: "save", value: s.value }]];
    return [{ ...s, at: "failed" }, [{ t: "mark", at: "error", why: e.why }]];
  }
  return s.at == "failed" ? sendSave(s.value) : [s, []];
}

function runAutoMachine(h: AutoHistory, mode: "real" | "toy") {
  let s: Auto = mode == "real" ? autoStart(h.initial) : { at: "idle", value: h.initial, saved: h.initial, sent: h.initial, n: 0 };
  const steps: [Auto, AutoEffect[]][] = [];
  for (const a of h.actions) {
    const ev: AutoEvent = a.t == "pause" ? { t: "pause", n: s.n + a.offset } : a;
    const [next, fx] = mode == "real" ? autoStep(s, ev) : toyAutoStep(s, ev);
    s = next;
    steps.push([next, fx]);
  }
  return { pauseMs: mode == "real" ? PAUSE_MS : 800, steps };
}

async function runAutoOwnerChecks(): Promise<string[]> {
  const bad: string[] = [];
  const clock = makeClock(1000);
  try {
    const marks: { key: string; at: At; title?: string; detail?: string }[] = [];
    let lastRetry: (() => void) | undefined;
    const mark: SaveMark = {
      set(key, at, detail, retry) {
        marks.push({ key, at, title: detail?.title, detail: detail?.detail });
        lastRetry = retry;
      },
      clear: () => {},
      left: () => {},
      close: () => true,
    };
    const row = new TreeNode();
    let fieldVal = "10";
    let readyFlag = false;
    const savedCalls: string[] = [];
    const endedLog: (string | null)[] = [];
    let pending: { resolve: () => void; reject: (e: Error) => void } | null = null;
    const auto = autosave({
      mark,
      key: "limit",
      label: "Daily token limit",
      row: row as unknown as HTMLElement,
      read: () => fieldVal,
      saved: "10",
      ready: () => readyFlag,
      save: (v) => {
        savedCalls.push(v);
        return new Promise<void>((resolve, reject) => {
          pending = { resolve, reject };
        });
      },
      ended: (why) => endedLog.push(why),
    });

    fieldVal = "";
    auto.changed(false);
    checkEq(bad, "unsaved-attr-set", row.hasAttribute("data-unsaved"), true);
    clock.advance(PAUSE_MS);
    checkEq(bad, "not-ready-skips-save", savedCalls, []);

    fieldVal = "20";
    readyFlag = true;
    auto.changed(false);
    clock.advance(PAUSE_MS - 1);
    checkEq(bad, "before-pause-no-save", savedCalls, []);
    clock.advance(1);
    checkEq(bad, "at-pause-saves", savedCalls, ["20"]);

    pending!.reject(new Error("Too low."));
    await flushMicro();
    checkEq(bad, "ended-refused", endedLog, ["Too low."]);
    checkEq(bad, "error-mark-detail", marks.at(-1), {
      key: "limit",
      at: "error",
      title: "Daily token limit not saved",
      detail: "Too low. The field keeps your value.",
    });
    checkEq(bad, "still-unsaved-after-refused", row.hasAttribute("data-unsaved"), true);

    lastRetry!();
    checkEq(bad, "retry-resends", savedCalls, ["20", "20"]);
    pending!.resolve();
    await flushMicro();
    checkEq(bad, "saved-getter-updated", auto.saved, "20");
    checkEq(bad, "ended-saved-null", [endedLog, Object.is(endedLog[1], null)], [["Too low.", null], true]);
    checkEq(bad, "saving-mark-detail-no-undefined", marks[0]?.detail, " The field keeps your value.");
    checkEq(bad, "unsaved-cleared-after-save", row.hasAttribute("data-unsaved"), false);

    fieldVal = "30";
    auto.changed(true);
    checkEq(bad, "unsaved-during-inflight", row.hasAttribute("data-unsaved"), true);
    auto.stop();
    checkEq(bad, "stop-clears-unsaved", row.hasAttribute("data-unsaved"), false);
    checkEq(bad, "stop-marks-saved", marks.at(-1)?.at, "saved");
    pending!.resolve();
    await flushMicro();
    fieldVal = "40";
    auto.changed(true);
    checkEq(bad, "stop-ignores-later-changes-and-results", [auto.saved, savedCalls.length], ["20", 3]);

    // Timescale scales PAUSE_MS while preserving default 800ms when unset.
    const g = globalThis as { __ergaTimescale?: number };
    const prevScale = g.__ergaTimescale;
    try {
      g.__ergaTimescale = 0.25;
      let scaledVal = "1";
      const scaledCalls: string[] = [];
      const scaled = autosave({
        mark,
        key: "scaled",
        label: "Scaled",
        read: () => scaledVal,
        saved: "1",
        save: async (v) => void scaledCalls.push(v),
      });
      scaledVal = "2";
      scaled.changed(false);
      clock.advance(PAUSE_MS * 0.25 - 1);
      checkEq(bad, "before-scaled-pause-no-save", scaledCalls, []);
      clock.advance(1);
      checkEq(bad, "at-scaled-pause-saves", scaledCalls, ["2"]);
      scaled.stop();
    } finally {
      g.__ergaTimescale = prevScale;
    }
  } finally {
    clock.restore();
  }
  return bad;
}

defineOracle<AutoHistory, AutoHistory, ReturnType<typeof runAutoMachine>>({
  id: "client.autosave.machine-and-owner",
  owns: ["client/common/autosave.ts"],
  law: {
    id: "client.autosave.machine-and-owner.law",
    statement:
      "autoStep enforces single-in-flight latest-wins saving, pause-generation filtering, refusal retention with retry, and revert-to-saved idle reset; autosave() honors PAUSE_MS (800ms), ready(), data-unsaved, mark retry, and stop() disposal.",
    authority: "client/common/autosave.ts",
  },
  arbitrary: Arbitrary.schema(AutoHistorySchema),
  histories: {
    fixedSeeds: [731, 732],
    runs: 35,
    random: true,
    fixed: [
      {
        name: "debounce-stale-pause-and-latest-wins-during-save",
        history: {
          initial: "a",
          actions: [
            { t: "change", value: "b", now: false },
            { t: "change", value: "c", now: false },
            { t: "pause", offset: -1 },
            { t: "pause", offset: 0 },
            { t: "change", value: "b", now: false },
            { t: "done" },
            { t: "done" },
          ],
        },
      },
      {
        name: "refused-same-value-stays-failed-until-retry-or-revert",
        history: {
          initial: "a",
          actions: [
            { t: "change", value: "b", now: true },
            { t: "refused", why: "denied" },
            { t: "change", value: "b", now: true },
            { t: "change", value: "c", now: false },
            { t: "change", value: "b", now: true },
            { t: "refused", why: "denied" },
            { t: "retry" },
            { t: "change", value: "a", now: false },
            { t: "refused", why: "bad" },
          ],
        },
      },
      {
        name: "refused-with-newer-value-retries-newer",
        history: {
          initial: "a",
          actions: [
            { t: "change", value: "b", now: true },
            { t: "change", value: "c", now: false },
            { t: "refused", why: "denied" },
            { t: "done" },
          ],
        },
      },
    ],
  },
  model: (h) => runAutoMachine(h, "toy"),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h, obs) => {
        obs("out", runAutoMachine(h, "real"));
        obs("owner", await runAutoOwnerChecks());
      },
    },
    {
      name: "toy",
      kind: "toy",
      drive: (h, obs) => {
        obs("out", runAutoMachine(h, "toy"));
        obs("owner", []);
      },
    },
  ],
  differential: { against: ["real", "toy"], project: (t) => t.find((o) => o.checkpoint == "out")?.value },
  check: (_h, trace, expected) => {
    const actual = trace.find((o: Observation) => o.checkpoint == "out")?.value;
    const owner = (trace.find((o: Observation) => o.checkpoint == "owner")?.value as string[] | undefined) ?? ["missing"];
    if (!actual) return violation("client.autosave.machine-and-owner.law", "out", "missing out");
    if (owner.length) return violation("client.autosave.machine-and-owner.law", "owner", owner.join("; "), { actual: owner, expected: [] });
    return differs("client.autosave.machine-and-owner.law", "out", actual, expected, "autosave state machine diverged") ?? pass;
  },
  calibrations: [
    {
      name: "catches-stale-pause-firing-save",
      law: "client.autosave.machine-and-owner.law",
      difference: /diverged/,
      history: "debounce-stale-pause-and-latest-wins-during-save",
      corrupt: (t) =>
        t.map((o) => (o.checkpoint == "out" ? { ...o, value: { ...(o.value as Record<string, unknown>), pauseMs: 100 } } : o)),
    },
  ],
  determinism: true,
});

// ============================================================================
// Law 2: client/common/pressed.ts (`presses` differential real vs toy)
// ============================================================================

const TargetNameSchema = Schema.Literals(["boxA", "childA", "boxB", "outside"]);
const PressActionSchema = Schema.Union([
  Schema.Struct({ t: Schema.Literal("pointerdown"), button: Schema.Literals([0, 2]), target: TargetNameSchema }),
  Schema.Struct({ t: Schema.Literal("dragover"), target: TargetNameSchema }),
  Schema.Struct({ t: Schema.Literal("end"), kind: Schema.Literals(["pointerup", "pointercancel", "dragend", "drop"]) }),
  Schema.Struct({ t: Schema.Literal("dragleave"), leavesWindow: Schema.Boolean }),
  Schema.Struct({ t: Schema.Literal("blur"), onWindow: Schema.Boolean }),
  Schema.Struct({ t: Schema.Literal("afterPress"), box: Schema.Literals(["boxA", "boxB"]), drawId: Schema.Literals([1, 2]) }),
  Schema.Struct({ t: Schema.Literal("flush") }),
]);
const PressHistorySchema = Schema.Struct({
  actions: Schema.Array(PressActionSchema).check(Schema.isMinLength(1), Schema.isMaxLength(14)),
});
type PressHistory = typeof PressHistorySchema.Type;

function runPressed(h: PressHistory, mode: "real" | "toy") {
  const boxA = new TreeNode();
  const childA = new TreeNode();
  boxA.append(childA);
  const boxB = new TreeNode();
  const outside = new TreeNode();
  const nodeOf = (n: typeof TargetNameSchema.Type) => (n == "boxA" ? boxA : n == "childA" ? childA : n == "boxB" ? boxB : outside);

  const ran: number[] = [];
  const snapshots: [boolean, boolean, number[]][] = [];

  if (mode == "real") {
    const winListeners = new Map<string, ((e: unknown) => void)[]>();
    let allCapture = true;
    const win = {
      addEventListener(name: string, fn: (e: unknown) => void, capture?: unknown) {
        if (capture !== true) allCapture = false;
        const arr = winListeners.get(name) ?? [];
        arr.push(fn);
        winListeners.set(name, arr);
      },
    };
    const emit = (name: string, e: Record<string, unknown>) => {
      for (const fn of winListeners.get(name) ?? []) fn(e);
    };
    const queuedLater: (() => void)[] = [];
    const p = presses(win, (fn) => queuedLater.push(fn));
    const drawFns: Record<1 | 2, () => void> = { 1: () => ran.push(1), 2: () => ran.push(2) };

    for (const a of h.actions) {
      if (a.t == "pointerdown") emit("pointerdown", { button: a.button, target: nodeOf(a.target) });
      else if (a.t == "dragover") emit("dragover", { target: nodeOf(a.target) });
      else if (a.t == "end") emit(a.kind, {});
      else if (a.t == "dragleave") emit("dragleave", { relatedTarget: a.leavesWindow ? null : outside });
      else if (a.t == "blur") emit("blur", { target: a.onWindow ? win : childA });
      else if (a.t == "afterPress") p.afterPress((a.box == "boxA" ? boxA : boxB) as unknown as Node, drawFns[a.drawId]);
      else for (const fn of queuedLater.splice(0)) fn();
      snapshots.push([p.pressedIn(boxA as unknown as Node), p.pressedIn(boxB as unknown as Node), [...ran]]);
    }
    const clock = makeClock(100);
    let defaultDeferred = 0;
    try {
      const defListeners = new Map<string, ((e: unknown) => void)[]>();
      const defWin = {
        addEventListener(n: string, f: (e: unknown) => void) {
          defListeners.set(n, [...(defListeners.get(n) ?? []), f]);
        },
      };
      const dp = presses(defWin);
      for (const f of defListeners.get("pointerdown") ?? []) f({ button: 0, target: boxA });
      dp.afterPress(boxA as unknown as Node, () => defaultDeferred++);
      for (const f of defListeners.get("pointerup") ?? []) f({});
      clock.advance(10);
    } finally {
      clock.restore();
    }
    let moduleRan = false;
    afterPress(boxA as unknown as Node, () => {
      moduleRan = true;
    });
    return {
      snapshots,
      queuedCount: queuedLater.length,
      allCapture,
      defaultDeferred,
      moduleCheck: [pressedIn(boxA as unknown as Node), moduleRan],
    };
  }

  let held: TreeNode | null = null;
  const waiting = new Set<number>();
  const queuedLater: (() => void)[] = [];
  const end = () => {
    held = null;
    if (!waiting.size) return;
    queuedLater.push(() => {
      const all = [...waiting];
      waiting.clear();
      for (const id of all) ran.push(id);
    });
  };
  const isIn = (box: TreeNode) => held != null && box.contains(held);
  for (const a of h.actions) {
    if (a.t == "pointerdown") held = a.button ? null : nodeOf(a.target);
    else if (a.t == "dragover") held = nodeOf(a.target);
    else if (a.t == "end") end();
    else if (a.t == "dragleave") {
      if (a.leavesWindow) end();
    } else if (a.t == "blur") {
      if (a.onWindow) end();
    } else if (a.t == "afterPress") {
      const box = a.box == "boxA" ? boxA : boxB;
      if (isIn(box)) waiting.add(a.drawId);
      else ran.push(a.drawId);
    } else {
      for (const fn of queuedLater.splice(0)) fn();
    }
    snapshots.push([isIn(boxA), isIn(boxB), [...ran]]);
  }
  return { snapshots, queuedCount: queuedLater.length, allCapture: true, defaultDeferred: 1, moduleCheck: [false, true] };
}

defineOracle<PressHistory, PressHistory, ReturnType<typeof runPressed>>({
  id: "client.pressed.click-and-drag-deferral",
  owns: ["client/common/pressed.ts"],
  law: {
    id: "client.pressed.click-and-drag-deferral.law",
    statement:
      "presses() defers afterPress draws inside the pressed or drag-overed subtree until pointerup/pointercancel/dragend/drop, window-exit dragleave, or window-own blur (ignoring child blur and secondary mouse buttons), deduplicating queued callbacks.",
    authority: "client/common/pressed.ts",
  },
  arbitrary: Arbitrary.schema(PressHistorySchema),
  histories: {
    fixedSeeds: [741, 742],
    runs: 35,
    random: true,
    fixed: [
      {
        name: "child-blur-does-not-end-press-window-blur-does",
        history: {
          actions: [
            { t: "pointerdown", button: 0, target: "childA" },
            { t: "blur", onWindow: false },
            { t: "afterPress", box: "boxA", drawId: 1 },
            { t: "afterPress", box: "boxA", drawId: 1 },
            { t: "afterPress", box: "boxB", drawId: 2 },
            { t: "blur", onWindow: true },
            { t: "flush" },
          ],
        },
      },
      {
        name: "dragover-and-dragleave-window-vs-child",
        history: {
          actions: [
            { t: "dragover", target: "boxB" },
            { t: "dragleave", leavesWindow: false },
            { t: "afterPress", box: "boxB", drawId: 2 },
            { t: "dragleave", leavesWindow: true },
            { t: "flush" },
          ],
        },
      },
      {
        name: "secondary-button-clears-press",
        history: {
          actions: [
            { t: "pointerdown", button: 0, target: "boxA" },
            { t: "pointerdown", button: 2, target: "boxA" },
            { t: "afterPress", box: "boxA", drawId: 1 },
            { t: "dragover", target: "boxA" },
            { t: "afterPress", box: "boxA", drawId: 2 },
            { t: "end", kind: "dragend" },
            { t: "flush" },
          ],
        },
      },
    ],
  },
  model: (h) => runPressed(h, "toy"),
  targets: [
    { name: "real", kind: "real", drive: (h, obs) => obs("out", runPressed(h, "real")) },
    { name: "toy", kind: "toy", drive: (h, obs) => obs("out", runPressed(h, "toy")) },
  ],
  differential: { against: ["real", "toy"], project: (t) => t.find((o) => o.checkpoint == "out")?.value },
  check: (_h, trace, expected) => {
    const actual = trace.find((o: Observation) => o.checkpoint == "out")?.value;
    if (!actual) return violation("client.pressed.click-and-drag-deferral.law", "out", "missing out");
    return differs("client.pressed.click-and-drag-deferral.law", "out", actual, expected, "pressed deferral diverged") ?? pass;
  },
  calibrations: [
    {
      name: "catches-child-blur-ending-press-early",
      law: "client.pressed.click-and-drag-deferral.law",
      difference: /diverged/,
      history: "child-blur-does-not-end-press-window-blur-does",
      corrupt: (t) =>
        t.map((o) => (o.checkpoint == "out" ? { ...o, value: { ...(o.value as Record<string, unknown>), moduleCheck: [true, true] } } : o)),
    },
  ],
  determinism: true,
});
