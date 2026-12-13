// The note by the pencil while the editor loads (client/common/start-note.ts): when it shows, when it offers a reload,
// and that it goes the moment the editor runs, and never shows for a start that is quicker than half a second.
import { expect, test } from "bun:test";
import { initial, type NoteEvent, type NoteState, step } from "../../../client/common/start-note";

/** Runs the events from the start: the last state, and every effect on the way, in order. */
const run = (...events: NoteEvent[]) => {
  let s: NoteState = initial;
  const effects: string[] = [];
  for (const e of events) {
    const next = step(s, e);
    s = next.state;
    effects.push(...next.effects);
  }
  return { state: s, effects };
};
const need: NoteEvent = { type: "need", on: true };
const shell: NoteEvent = { type: "shell" };
const page: NoteEvent = { type: "page", on: true };

test("asked for and slow: the note at half a second, a reload at a minute; it goes the moment the editor runs", () => {
  expect(run(need, { type: "slow" }, { type: "stuck" }, shell, page).effects).toEqual(["time", "show", "reload", "untime", "hide"]);
});

test("the editor needs both its code with the hello and itself on the page: one alone keeps the note", () => {
  expect(run(need, shell, { type: "slow" }).effects).toEqual(["time", "show"]);
  expect(run(need, page, { type: "slow" }).effects).toEqual(["time", "show"]);
  expect(run(need, page, { type: "slow" }, { type: "page", on: false }, shell).state.wait).toBe("note");
});

test("a start quicker than half a second shows nothing; an editor running already starts no timer", () => {
  const quick = run(need, shell, page, { type: "slow" }, { type: "stuck" });
  expect(quick.effects).toEqual(["time", "untime"]);
  expect(quick.state.wait).toBe("no");
  expect(run(shell, page, need, { type: "slow" }).effects).toEqual([]);
});

test("nobody asks any more (the pencil again, or the document is missing): the note and its timers go", () => {
  expect(run(need, { type: "slow" }, { type: "need", on: false }, { type: "stuck" }).effects).toEqual(["time", "show", "untime", "hide"]);
  expect(run({ type: "slow" }, { type: "stuck" }, { type: "need", on: false }).effects).toEqual([]);
});
