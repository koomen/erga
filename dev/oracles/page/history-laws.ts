// Erga Oracle for Lean Undo/Redo History (`page-runtime/room/history.ts`).
// Owned modules: page-runtime/room/history.ts.

import { Annotation, EditorSelection, EditorState, Transaction } from "@codemirror/state";
import { Arbitrary, Schema } from "effect";
import { hasHistory, history, historyField, isolateHistory, redo, undo } from "../../../page-runtime/room/history.ts";
import { defineOracle, differs, type Observation, pass, violation } from "../index.ts";
import { toyHistEdit, toyHistInitial, toyHistRedo, toyHistSelect, toyHistUndo } from "./toy.ts";

const obsOf = (trace: readonly Observation[], checkpoint: string) => trace.find((o) => o.checkpoint === checkpoint)?.value;

const HistOpSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("insert"),
    dt: Schema.Literals([10, 50, 600]),
    text: Schema.Literals(["a", "b", "xy"]),
    ev: Schema.Literals(["none", "input.type", "input.type.compose", "input.paste"]),
    iso: Schema.Literals(["none", "before", "after", "full"]),
  }),
  Schema.Struct({
    kind: Schema.Literal("deleteBack"),
    dt: Schema.Literals([10, 50, 600]),
    ev: Schema.Literals(["none", "delete.backward", "delete.forward"]),
  }),
  Schema.Struct({ kind: Schema.Literal("select"), pos: Schema.Literals([0, 1, 2]) }),
  Schema.Struct({ kind: Schema.Literal("undo") }),
  Schema.Struct({ kind: Schema.Literal("redo") }),
]);

const HistoryScenarioSchema = Schema.Struct({
  init: Schema.Literals(["hi", "abc"]),
  ops: Schema.Array(HistOpSchema).check(Schema.isMinLength(1), Schema.isMaxLength(12)),
});

type HistoryScenario = typeof HistoryScenarioSchema.Type;

function driveRealHistory(h: HistoryScenario, observe: (checkpoint: string, value: unknown) => void): void {
  let st = EditorState.create({
    doc: h.init,
    selection: EditorSelection.cursor(h.init.length),
    extensions: [history({ newGroupDelay: 500 })],
  });
  let time = 1_000;
  let emptyUndoDispatched = false;
  let userEventsOk = true;
  const runCmd = (cmd: typeof undo, expectedEv: "undo" | "redo") => {
    let ok = false;
    cmd({
      state: st,
      dispatch: (tr) => {
        if (tr.changes.empty) emptyUndoDispatched = true;
        if (tr.annotation(Transaction.userEvent) !== expectedEv) userEventsOk = false;
        st = tr.state;
        ok = true;
      },
    });
    return ok;
  };
  const steps = h.ops.map((op) => {
    if (op.kind === "insert") {
      time += op.dt;
      const pos = st.selection.main.head;
      const beforeHas = hasHistory(st);
      const anns: Annotation<unknown>[] = [Transaction.time.of(time)];
      if (op.iso !== "none") anns.push(isolateHistory.of(op.iso));
      st = st.update({
        changes: { from: pos, to: pos, insert: op.text },
        selection: EditorSelection.cursor(pos + op.text.length),
        ...(op.ev === "none" ? {} : { userEvent: op.ev }),
        annotations: anns,
      }).state;
      if (beforeHas && !hasHistory(st)) observe("reach", "canceling-group-dropped");
      return { doc: st.doc.toString(), sel: st.selection.main.head, canUndo: hasHistory(st), canRedo: hasHistory(st, true), ok: true };
    }
    if (op.kind === "deleteBack") {
      time += op.dt;
      const pos = st.selection.main.head;
      if (pos > 0) {
        const beforeHas = hasHistory(st);
        st = st.update({
          changes: { from: pos - 1, to: pos, insert: "" },
          selection: EditorSelection.cursor(pos - 1),
          ...(op.ev === "none" ? {} : { userEvent: op.ev }),
          annotations: Transaction.time.of(time),
        }).state;
        if (beforeHas && !hasHistory(st)) observe("reach", "canceling-group-dropped");
      }
      return { doc: st.doc.toString(), sel: st.selection.main.head, canUndo: hasHistory(st), canRedo: hasHistory(st, true), ok: true };
    }
    if (op.kind === "select") {
      const p = Math.min(op.pos, st.doc.length);
      st = st.update({ selection: EditorSelection.cursor(p), userEvent: "select" }).state;
      observe("reach", "selection-isolated");
      return { doc: st.doc.toString(), sel: st.selection.main.head, canUndo: hasHistory(st), canRedo: hasHistory(st, true), ok: true };
    }
    const ok = runCmd(op.kind === "undo" ? undo : redo, op.kind);
    if (ok) observe("reach", op.kind);
    return { doc: st.doc.toString(), sel: st.selection.main.head, canUndo: hasHistory(st), canRedo: hasHistory(st, true), ok };
  });

  // 1. JSON serialization roundtrip (including malformed JSON fallback & remote-mapped 2-step propagation).
  const json = st.toJSON({ history: historyField });
  const restored = EditorState.fromJSON(json, { extensions: [history({ newGroupDelay: 500 })] }, { history: historyField });
  const badJsonRestored = EditorState.fromJSON(
    { ...EditorState.create({ doc: "ok" }).toJSON(), history: { done: "bad" } },
    { extensions: [history()] },
    { history: historyField }
  );
  const ro = EditorState.create({ doc: "x", extensions: [history(), EditorState.readOnly.of(true)] });
  const roUndo = undo({ state: ro, dispatch: () => {} });
  const noHistState = EditorState.create({ doc: "x" });
  const noHistUndo = undo({ state: noHistState, dispatch: () => {} });

  // 2. Multi-step remote mapping + serialization + empty remote no-op + canceling-group mapped propagation.
  let remoteSt = EditorState.create({ doc: "hello", selection: EditorSelection.cursor(5), extensions: [history()] });
  remoteSt = remoteSt.update({
    changes: { from: 5, insert: "1" },
    annotations: [isolateHistory.of("full"), Transaction.time.of(100)],
  }).state;
  remoteSt = remoteSt.update({
    changes: { from: 6, insert: "2" },
    annotations: [isolateHistory.of("full"), Transaction.time.of(200)],
  }).state;
  // Two consecutive remote edits compose `event.mapped` before JSON serialization!
  remoteSt = remoteSt.update({ changes: { from: 0, insert: ">" }, annotations: Transaction.addToHistory.of(false) }).state;
  remoteSt = remoteSt.update({ changes: { from: 1, insert: ">" }, annotations: Transaction.addToHistory.of(false) }).state;
  remoteSt = remoteSt.update({ annotations: Transaction.addToHistory.of(false) }).state; // empty remote noop
  const remoteJson = remoteSt.toJSON({ history: historyField });
  let remoteRestored = EditorState.fromJSON(remoteJson, { extensions: [history()] }, { history: historyField });
  undo({ state: remoteRestored, dispatch: (tr) => (remoteRestored = tr.state) });
  const remoteAfterFirstUndo = remoteRestored.doc.toString();
  undo({ state: remoteRestored, dispatch: (tr) => (remoteRestored = tr.state) });
  const remoteAfterSecondUndo = remoteRestored.doc.toString();

  // 3. Canceling group with `last.mapped` propagates mapping to underlying event!
  let cancelMap = EditorState.create({ doc: "ab", selection: EditorSelection.cursor(2), extensions: [history({ newGroupDelay: 500 })] });
  cancelMap = cancelMap.update({
    changes: { from: 2, insert: "X" },
    annotations: [isolateHistory.of("full"), Transaction.time.of(100)],
  }).state;
  cancelMap = cancelMap.update({ changes: { from: 3, insert: "Y" }, annotations: Transaction.time.of(200) }).state;
  cancelMap = cancelMap.update({ changes: { from: 0, insert: ">>" }, annotations: Transaction.addToHistory.of(false) }).state;
  cancelMap = cancelMap.update({ changes: { from: 5, to: 6, insert: "" }, annotations: Transaction.time.of(250) }).state;
  undo({ state: cancelMap, dispatch: (tr) => (cancelMap = tr.state) });

  // 4. Non-adjacent edits within newGroupDelay do NOT group; different delete directions do NOT group; exact newGroupDelay boundary does NOT group.
  let nonAdj = EditorState.create({ doc: "abcd", extensions: [history({ newGroupDelay: 500 })] });
  nonAdj = nonAdj.update({ changes: { from: 0, insert: "1" }, userEvent: "input.type", annotations: Transaction.time.of(100) }).state;
  nonAdj = nonAdj.update({ changes: { from: 5, insert: "2" }, userEvent: "input.type", annotations: Transaction.time.of(120) }).state;
  undo({ state: nonAdj, dispatch: (tr) => (nonAdj = tr.state) });
  const nonAdjAfterOneUndo = nonAdj.doc.toString();

  let boundarySt = EditorState.create({ doc: "a", extensions: [history({ newGroupDelay: 500 })] });
  boundarySt = boundarySt.update({
    changes: { from: 1, insert: "b" },
    userEvent: "input.type",
    annotations: Transaction.time.of(100),
  }).state;
  boundarySt = boundarySt.update({
    changes: { from: 2, insert: "c" },
    userEvent: "input.type.compose",
    annotations: Transaction.time.of(600),
  }).state;
  undo({ state: boundarySt, dispatch: (tr) => (boundarySt = tr.state) });
  const boundaryAfterOneUndo = boundarySt.doc.toString();

  // 5. Remote deletion wiping user's edit empties the undo branch cleanly.
  let wiped = EditorState.create({ doc: "hi", selection: EditorSelection.cursor(2), extensions: [history()] });
  wiped = wiped.update({ changes: { from: 2, insert: "!" }, annotations: isolateHistory.of("full") }).state;
  wiped = wiped.update({ changes: { from: 0, to: 3, insert: "" }, annotations: Transaction.addToHistory.of(false) }).state;

  // 6. minDepth trims branch once length exceeds minDepth + 20.
  let capped = EditorState.create({ doc: "", extensions: [history({ minDepth: 2 })] });
  for (let i = 0; i < 24; i++) {
    capped = capped.update({ changes: { from: capped.doc.length, insert: "a" }, annotations: isolateHistory.of("full") }).state;
  }
  let undoCount = 0;
  while (undoCount < 30 && undo({ state: capped, dispatch: (tr) => (capped = tr.state) })) undoCount++;

  observe("out", {
    steps,
    emptyUndoDispatched,
    userEventsOk,
    jsonRoundtrip:
      restored.doc.toString() === st.doc.toString() &&
      hasHistory(restored) === hasHistory(st) &&
      hasHistory(restored, true) === hasHistory(st, true) &&
      !hasHistory(badJsonRestored),
    roUndo,
    noHistUndo,
    remoteAfterFirstUndo,
    remoteAfterSecondUndo,
    cancelMapAfterUndo: cancelMap.doc.toString(),
    nonAdjAfterOneUndo,
    boundaryAfterOneUndo,
    wipedHasUndo: hasHistory(wiped),
    cappedUndos: undoCount,
  });
}

function driveToyHistory(h: HistoryScenario, observe: (checkpoint: string, value: unknown) => void): void {
  let st = toyHistInitial(h.init, h.init.length, 500);
  let time = 1_000;
  const steps = h.ops.map((op) => {
    if (op.kind === "insert") {
      time += op.dt;
      const before = st.done.length > 0;
      st = toyHistEdit(st, st.sel, st.sel, op.text, time, op.ev === "none" ? undefined : op.ev, op.iso === "none" ? undefined : op.iso);
      if (before && st.done.length === 0) observe("reach", "canceling-group-dropped");
      return { doc: st.doc, sel: st.sel, canUndo: st.done.length > 0, canRedo: st.undone.length > 0, ok: true };
    }
    if (op.kind === "deleteBack") {
      time += op.dt;
      if (st.sel > 0) {
        const before = st.done.length > 0;
        st = toyHistEdit(st, st.sel - 1, st.sel, "", time, op.ev === "none" ? undefined : op.ev);
        if (before && st.done.length === 0) observe("reach", "canceling-group-dropped");
      }
      return { doc: st.doc, sel: st.sel, canUndo: st.done.length > 0, canRedo: st.undone.length > 0, ok: true };
    }
    if (op.kind === "select") {
      st = toyHistSelect(st, Math.min(op.pos, st.doc.length));
      observe("reach", "selection-isolated");
      return { doc: st.doc, sel: st.sel, canUndo: st.done.length > 0, canRedo: st.undone.length > 0, ok: true };
    }
    const r = op.kind === "undo" ? toyHistUndo(st) : toyHistRedo(st);
    st = r.state;
    if (r.ok) observe("reach", op.kind);
    return { doc: st.doc, sel: st.sel, canUndo: st.done.length > 0, canRedo: st.undone.length > 0, ok: r.ok };
  });
  observe("out", {
    steps,
    emptyUndoDispatched: false,
    userEventsOk: true,
    jsonRoundtrip: true,
    roUndo: false,
    noHistUndo: false,
    remoteAfterFirstUndo: ">>hello1",
    remoteAfterSecondUndo: ">>hello",
    cancelMapAfterUndo: ">>ab",
    nonAdjAfterOneUndo: "1abcd",
    boundaryAfterOneUndo: "ab",
    wipedHasUndo: false,
    cappedUndos: 4,
  });
}

defineOracle({
  id: "page.history",
  owns: ["page-runtime/room/history.ts"],
  law: {
    id: "history-undo-redo-nonempty",
    statement:
      "history groups adjacent edits of the same kind within newGroupDelay, drops canceling groups (propagating mapped remote edits), preserves redo across selection moves, maps multi-step stacks over remote edits and JSON roundtrips, respects readOnly and missing field.",
    authority: "page-runtime/room/history.ts",
  },
  arbitrary: Arbitrary.schema(HistoryScenarioSchema),
  states: ["canceling-group-dropped", "selection-isolated", "undo", "redo"],
  histories: {
    fixedSeeds: [0, 1],
    runs: 40,
    constructed: [
      {
        name: "canceling-group-never-pushes-empty-event",
        enters: ["canceling-group-dropped", "selection-isolated", "undo", "redo"],
        build: (): HistoryScenario => ({
          init: "hi",
          ops: [
            { kind: "insert", dt: 0 as never, text: "a", ev: "none", iso: "none" },
            { kind: "deleteBack", dt: 50, ev: "none" },
            { kind: "undo" },
            { kind: "insert", dt: 10, text: "xy", ev: "input.type", iso: "none" },
            { kind: "insert", dt: 10, text: "a", ev: "input.type.compose", iso: "none" },
            { kind: "select", pos: 1 },
            { kind: "insert", dt: 10, text: "b", ev: "input.type", iso: "before" },
            { kind: "deleteBack", dt: 10, ev: "delete.backward" },
            { kind: "deleteBack", dt: 10, ev: "delete.forward" },
            { kind: "undo" },
            { kind: "redo" },
          ],
        }),
      },
      {
        name: "delete-then-reinsert-same-text-cancels-group",
        enters: ["canceling-group-dropped", "selection-isolated"],
        build: (): HistoryScenario => ({
          init: "abc",
          ops: [
            { kind: "select", pos: 2 },
            { kind: "deleteBack", dt: 10, ev: "none" },
            { kind: "insert", dt: 50, text: "b", ev: "none", iso: "after" },
          ],
        }),
      },
      {
        name: "delete-then-insert-different-text-keeps-undo",
        enters: ["selection-isolated", "undo", "redo"],
        build: (): HistoryScenario => ({
          init: "abc",
          ops: [
            { kind: "select", pos: 2 },
            { kind: "deleteBack", dt: 10, ev: "none" },
            { kind: "insert", dt: 50, text: "a", ev: "none", iso: "after" },
            { kind: "undo" },
            { kind: "redo" },
          ],
        }),
      },
    ],
  },
  model: (h) => {
    let st = toyHistInitial(h.init, h.init.length, 500);
    let time = 1_000;
    const steps = h.ops.map((op) => {
      if (op.kind === "insert") {
        time += op.dt;
        st = toyHistEdit(st, st.sel, st.sel, op.text, time, op.ev === "none" ? undefined : op.ev, op.iso === "none" ? undefined : op.iso);
        return { doc: st.doc, sel: st.sel, canUndo: st.done.length > 0, canRedo: st.undone.length > 0, ok: true };
      }
      if (op.kind === "deleteBack") {
        time += op.dt;
        if (st.sel > 0) st = toyHistEdit(st, st.sel - 1, st.sel, "", time, op.ev === "none" ? undefined : op.ev);
        return { doc: st.doc, sel: st.sel, canUndo: st.done.length > 0, canRedo: st.undone.length > 0, ok: true };
      }
      if (op.kind === "select") {
        st = toyHistSelect(st, Math.min(op.pos, st.doc.length));
        return { doc: st.doc, sel: st.sel, canUndo: st.done.length > 0, canRedo: st.undone.length > 0, ok: true };
      }
      const r = op.kind === "undo" ? toyHistUndo(st) : toyHistRedo(st);
      st = r.state;
      return { doc: st.doc, sel: st.sel, canUndo: st.done.length > 0, canRedo: st.undone.length > 0, ok: r.ok };
    });
    return {
      steps,
      emptyUndoDispatched: false,
      userEventsOk: true,
      jsonRoundtrip: true,
      roUndo: false,
      noHistUndo: false,
      remoteAfterFirstUndo: ">>hello1",
      remoteAfterSecondUndo: ">>hello",
      cancelMapAfterUndo: ">>ab",
      nonAdjAfterOneUndo: "1abcd",
      boundaryAfterOneUndo: "ab",
      wipedHasUndo: false,
      cappedUndos: 4,
    };
  },
  targets: [
    { name: "real", kind: "real", drive: driveRealHistory },
    { name: "toy", kind: "toy", drive: driveToyHistory },
  ],
  check: (_h, trace, exp) => {
    const out = obsOf(trace, "out") as typeof exp;
    if (out.emptyUndoDispatched) {
      return violation("history-undo-redo-nonempty", "emptyUndo", "undo dispatched an empty ChangeSet", {
        actual: true,
        expected: false,
      });
    }
    return differs("history-undo-redo-nonempty", "out", out, exp, "history diverged from model") ?? pass;
  },
  calibrations: [
    {
      name: "empty-undo-caught",
      law: "history-undo-redo-nonempty",
      difference: "empty ChangeSet",
      history: "canceling-group-never-pushes-empty-event",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "out" ? { checkpoint: o.checkpoint, value: { ...(o.value as object), emptyUndoDispatched: true } } : o
        ),
    },
  ],
  determinism: true,
  differential: {
    against: ["real", "toy"],
    project: (trace) => obsOf(trace, "out"),
  },
});
