// The shell's one decision about the editor in the page (client/shell/editor-state.ts): it runs only while editing,
// out of full screen; otherwise it stands by over the shell's relayed MessagePort.

import { expect, test } from "bun:test";
import { initial, runs, step, type EditorEvent, type EditorState } from "../../../client/shell/editor-state.ts";

/** The events in turn: the last state, and each step's effects. */
function run(s: EditorState, ...events: EditorEvent[]) {
  const effects = [];
  for (const e of events) {
    const r = step(s, e);
    s = r.state;
    effects.push(r.effects);
  }
  return { state: s, effects };
}

test("into the editor: the page is told edit; the eye: standby", () => {
  const { effects } = run(initial(false, false), { type: "editing", on: true }, { type: "editing", on: false });
  expect(effects).toEqual([{ say: { mode: "edit" } }, { say: { mode: "standby" } }]);
});

test("viewing, the shell syncs: the page is told standby once; the pencil: edit", () => {
  const { effects } = run(initial(false, false), { type: "sync" }, { type: "sync" }, { type: "editing", on: true });
  expect(effects).toEqual([{ say: { mode: "standby" } }, {}, { say: { mode: "edit" } }]);
});

test("into the editor while full screen is on: it stands by, and starts only when full screen ends, once", () => {
  const { state, effects } = run(initial(false, true), { type: "editing", on: true }, { type: "full", on: false }, { type: "sync" });
  expect(effects).toEqual([{ say: { mode: "standby" } }, { say: { mode: "edit" } }, {}]);
  expect(runs(state)).toBe(true);
});

test("entering full screen while editing pauses into standby and leaving resumes edit", () => {
  const { state, effects } = run(initial(true, false), { type: "sync" }, { type: "full", on: true }, { type: "full", on: false });
  expect(effects).toEqual([{ say: { mode: "edit" } }, { say: { mode: "standby" } }, { say: { mode: "edit" } }]);
  expect(runs(state)).toBe(true);
});
