// The comment box's one state, in the window around the page (client/common/comment-box-state.ts): the page asks for
// it, the person types and sends, the server answers; apart from the page and the server.

import { expect, test } from "bun:test";
import { hintOf, initial, step, type BoxEvent, type Effect, type State } from "../../../client/common/comment-box-state.ts";

const ANCHOR = { start: "AQ==", end: "Ag==", quote: "Lisbon in May" };

/** The events in turn: the last state, and every effect. */
function run(s: State, ...events: BoxEvent[]) {
  const effects: Effect[] = [];
  for (const e of events) {
    const r = step(s, e);
    s = r.state;
    effects.push(...r.effects);
  }
  return { state: s, effects };
}

test("a new comment's box: Enter sends its text once, with the page told; it empties, and the page has the focus", () => {
  const ask = { card: "", act: "add", anchor: ANCHOR } as const;
  const opened = run(initial, { type: "asked", ask, focus: true, text: null });
  expect(opened.effects).toEqual([{ do: "fill", text: "" }, { do: "focus" }]);
  // The page asks again (it scrolled): nothing changes.
  expect(run(opened.state, { type: "asked", ask, focus: false, text: null }).effects).toEqual([]);
  const sent = run(opened.state, { type: "send", text: " June? " }, { type: "send", text: "again" }, { type: "send", text: "" });
  expect(sent.effects).toEqual([
    { do: "tell", message: { type: "erga-comment-sent", card: "", text: "June?" } },
    { do: "fill", text: "" },
    { do: "call", ask, text: "June?" },
    { do: "page" },
  ]);
  const answered = run(sent.state, { type: "answered", card: "", action: "add", thread: { id: "t1" }, agent: { working: true } });
  expect(answered.effects).toEqual([
    { do: "tell", message: { type: "erga-comment-answered", card: "", action: "add", thread: { id: "t1" }, agent: { working: true } } },
  ]);
  expect(answered.state.busy).toEqual([]);
});

test("refused: the page hears the reason, and the text goes back into the box; Esc closes it and gives the page the focus", () => {
  const ask = { card: "t1", act: "reply", thread: "t1" } as const;
  const s = run(initial, { type: "asked", ask, focus: false, text: null }, { type: "send", text: "b" }).state;
  const failed = run(s, { type: "failed", card: "t1", action: "reply", message: "No.", text: "b" });
  expect(failed.effects).toEqual([
    { do: "tell", message: { type: "erga-comment-failed", card: "t1", action: "reply", message: "No." } },
    { do: "fill", text: "b" },
  ]);
  // (Emptied: with its words in it, Esc asks first. dev/oracles/page/shell-laws.ts)
  const closed = run(failed.state, { type: "cancel", text: "" });
  expect(closed.state.ask).toBeNull();
  expect(closed.effects).toEqual([{ do: "tell", message: { type: "erga-comment-cancel", card: "t1" } }, { do: "page" }]);
});

test("the agent's turn ends: the page hears it; while a comment is on its way, after its answer, unless the agent is at work again", () => {
  expect(run(initial, { type: "ended", why: "W." }).effects).toEqual([{ do: "tell", message: { type: "erga-comment-turn", why: "W." } }]);
  const ask = { card: "t1", act: "reply", thread: "t1" } as const;
  const sent = run(
    initial,
    { type: "asked", ask, focus: false, text: null },
    { type: "send", text: "@agent b" },
    { type: "ended", why: "W." }
  );
  expect(sent.effects.filter((f) => f.do == "tell" && f.message.type == "erga-comment-turn")).toEqual([]);
  const answer = { type: "answered", card: "t1", action: "reply", thread: { id: "t1" }, agent: { working: true } } as const;
  expect(run(sent.state, answer).effects.map((f) => f.do == "tell" && f.message.type)).toEqual([
    "erga-comment-answered",
    "erga-comment-turn",
  ]);
  expect(run(sent.state, { ...answer, busy: true }).effects.map((f) => f.do == "tell" && f.message.type)).toEqual([
    "erga-comment-answered",
  ]);
});

test("a new comment's box and a reply's say how to reach the agent; an edit's, which asks none, doesn't", () => {
  const hint = "Tag @agent to send this comment to the agent";
  expect(hintOf({ card: "", act: "add", anchor: { start: "AQ==", end: "Ag==", quote: "May" } })).toBe(hint);
  expect(hintOf({ card: "t1", act: "reply", thread: "t1" })).toBe(hint);
  expect(hintOf({ card: "e:c1", act: "edit", comment: "c1" })).toBeNull();
});

test("an edit's box opens with its comment's text, in one step: none is ever open and empty; sent unchanged, it closes as it was", () => {
  const ask = { card: "e:c1", act: "edit", comment: "c1" } as const;
  const loaded = run(initial, { type: "asked", ask, focus: true, text: "June?" });
  expect(loaded.effects).toEqual([{ do: "fill", text: "June?" }, { do: "focus" }]);
  expect(run(loaded.state, { type: "send", text: "June? " }).effects).toEqual([
    { do: "tell", message: { type: "erga-comment-cancel", card: "e:c1" } },
    { do: "page" },
  ]);
  const sent = run(loaded.state, { type: "send", text: "July?" });
  expect(sent.effects.map((f) => f.do)).toEqual(["tell", "call"]);
  // (Esc while it's on its way: nothing.)
  expect(run(sent.state, { type: "cancel", text: "July?" }).effects).toEqual([]);
  // Its card shows the text without a box; refused, the box opens again with the text it sent, not the comment's.
  const refused = run(
    sent.state,
    { type: "asked", ask: null, focus: false, text: null },
    { type: "failed", card: "e:c1", action: "edit", message: "No.", text: "July?" },
    { type: "asked", ask, focus: true, text: "June?" }
  );
  expect(refused.effects.filter((f) => f.do == "fill")).toEqual([{ do: "fill", text: "July?" }]);
  expect(run(refused.state, { type: "send", text: "August?" }).effects.map((f) => f.do)).toEqual(["tell", "call"]);
});

test("pictures dropped on a new comment's box: at most 4, the rest refused with the reason; they go with it, words or none, and come back when it's refused; Esc asks first", () => {
  const ask = { card: "", act: "add", anchor: ANCHOR } as const;
  const pic = (n: number) => ({ file: new Blob([String(n)]), url: `blob:${n}` });
  const opened = run(initial, { type: "asked", ask, focus: true, text: null });
  const dropped = run(opened.state, { type: "attach", pics: [1, 2, 3, 4, 5].map(pic), refused: "“a.txt”: not a picture." });
  expect(dropped.state.pics.map((p) => p.url)).toEqual(["blob:1", "blob:2", "blob:3", "blob:4"]);
  expect(dropped.effects).toContainEqual({
    do: "tell",
    message: { type: "erga-comment-failed", card: "", action: "add", message: "“a.txt”: not a picture. A comment has at most 4 pictures." },
  });
  const one = run(dropped.state, { type: "detach", index: 1 }, { type: "detach", index: 1 }, { type: "detach", index: 1 });
  expect(one.state.pics.map((p) => p.url)).toEqual(["blob:1"]);
  // Words that are not sent: a picture is some.
  expect(run(one.state, { type: "cancel", text: "" }).effects).toEqual([
    { do: "tell", message: { type: "erga-comment-cancel", card: "", words: true } },
  ]);
  // Sent with no words: it goes with the call, and the box is empty; refused, it is back in the box.
  const sent = run(one.state, { type: "send", text: " " });
  expect(sent.effects).toContainEqual({ do: "call", ask, text: "", pics: one.state.pics });
  expect(sent.state.pics).toEqual([]);
  const failed = run(sent.state, { type: "failed", card: "", action: "add", message: "No.", text: "", pics: one.state.pics });
  expect(failed.state.pics).toEqual(one.state.pics);
  // An edit's box takes none.
  const edit = run(initial, { type: "asked", ask: { card: "e:c1", act: "edit", comment: "c1" }, focus: true, text: "Hi" });
  expect(run(edit.state, { type: "attach", pics: [pic(1)] }).state.pics).toEqual([]);
});
