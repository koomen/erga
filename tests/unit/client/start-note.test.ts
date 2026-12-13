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
/** The timers of the first wait. */
const slow: NoteEvent = { type: "slow", run: 1 };
const stuck: NoteEvent = { type: "stuck", run: 1 };

test("asked for and slow: the note at half a second, a reload at a minute; it goes the moment the editor runs", () => {
  expect(run(need, slow, stuck, shell, page).effects).toEqual(["time", "show", "reload", "hide"]);
});

test("the editor needs both its code with the hello and itself on the page: one alone keeps the note", () => {
  expect(run(need, shell, slow).effects).toEqual(["time", "show"]);
  expect(run(need, page, slow).effects).toEqual(["time", "show"]);
  expect(run(need, page, slow, { type: "page", on: false }, shell).state.wait).toBe("note");
});

test("a start quicker than half a second shows nothing; an editor running already starts no timer", () => {
  const quick = run(need, shell, page, slow, stuck);
  expect(quick.effects).toEqual(["time"]);
  expect(quick.state.wait).toBe("no");
  expect(run(shell, page, need, slow).effects).toEqual([]);
});

test("nobody asks any more (the pencil again, or the document is missing): the note goes, and its timers do nothing", () => {
  expect(run(need, slow, { type: "need", on: false }, stuck).effects).toEqual(["time", "show", "hide"]);
  expect(run(slow, stuck, { type: "need", on: false }).effects).toEqual([]);
});

// The editor quick, then off its page (the pencil), then asked for again: the first wait's half second ends early in
// the second. Its note waits for its own (the merger's N5: the first timers, not stopped, showed it then).
test("a timer of an earlier wait does nothing in the next one", () => {
  const again = run(need, shell, page, { type: "need", on: false }, { type: "page", on: false }, need, slow, stuck);
  expect(again.effects).toEqual(["time", "time"]);
  expect(again.state.wait).toBe("wait");
  expect(run(need, shell, page, { type: "need", on: false }, { type: "page", on: false }, need, { type: "slow", run: 2 }).effects).toEqual([
    "time",
    "time",
    "show",
  ]);
});
