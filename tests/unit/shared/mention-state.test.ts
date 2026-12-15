// A late list must not offer old names after Escape or replace a new lookup's choices.
import { expect, test } from "bun:test";
import { initial, step, type State } from "../../../shared/browser/mention-state.ts";

const type = (text: string, state = initial) => step(state, { type: "input", text, end: text.length });
const names = (s: State) => (s.kind == "open" ? s.options.map((p) => p.login) : []);

test("Escape and a second @ discard the first answer, typing meanwhile filters the new answer", () => {
  const first = type("See @");
  const closed = step(first.state, { type: "close" }).state;
  const late = { type: "loaded", request: first.state.request, people: [{ login: "ada", role: "editor" }] } as const;
  expect(step(closed, late).state).toEqual(closed);
  const next = type("See @", closed);
  const typed = type("See @MA", next.state);
  expect(typed.effect).toBeUndefined();
  expect(step(typed.state, late).state).toEqual(typed.state);
  const filtered = step(typed.state, {
    type: "loaded",
    request: next.state.request,
    people: [
      { login: "ada", role: "owner" },
      { login: "maya", role: "editor" },
    ],
  }).state;
  expect(names(filtered)).toEqual(["maya"]);
  expect(step(filtered, { type: "pick", index: 0 }).effect).toEqual({ do: "insert", text: "@[maya]", start: 4, end: 7 });
});

test("a person named agent stays distinct from the agent, and an email never asks for names", () => {
  for (const text of ["sam@", "@@", "/@", "a-@ag", "@agent.com"]) expect(type(text).effect).toBeUndefined();
  const open = type("(@ag").state;
  const loaded = step(open, { type: "loaded", request: open.request, people: [{ login: "agent", role: "owner" }] }).state;
  const up = step(loaded, { type: "move", by: -1 }).state;
  expect(up.kind == "open" && up.index).toBe(1);
  expect(step(up, { type: "pick", index: 1 }).effect).toMatchObject({ text: "@[agent]" });
  expect(step(up, { type: "pick", index: 0 }).effect).toMatchObject({ text: "@agent" });
});
