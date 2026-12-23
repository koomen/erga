// Why an agent's turn ended with no reply (contracts/http/agent-log.ts, turnEnded): a comment's thread says it. What the panel
// shows of the agent's work: which items are steps (role), the stretches of steps and each one's line (stretches,
// stretchLine), the days a thread names (dayStarts, dayName), and the times the server puts on the events (stamp).
// What the card of a call that waits for Approve shows (asked).

import { expect, test } from "bun:test";
import {
  asked,
  dayName,
  dayStarts,
  emptyLog,
  planRoles,
  reduce,
  role,
  showsWork,
  stamp,
  stretches,
  stretchLine,
  turnEnded,
  type Log,
  type LogEvent,
} from "../../../contracts/http/agent-log.ts";

const log = (...items: Log["items"]): Log => ({ items, busy: false, undoable: 0 });

test("a turn's end says why there's no reply: an error, a call that waits for the person, or none", () => {
  const user = { kind: "user", text: "@agent x" } as const;
  expect(turnEnded(log({ kind: "error", text: "old." }, user, { kind: "assistant", text: "Done." }))).toBe(
    "Its turn ended with no reply here."
  );
  expect(turnEnded(log(user, { kind: "error", text: "The model is overloaded." }))).toBe("It stopped: The model is overloaded.");
  // The person's next message: sent while that turn ran, and never read; or after it, for a turn of its own.
  const stopped = { kind: "error", text: "The model is overloaded.", at: 5 } as const;
  expect(turnEnded(log(user, stopped, { ...user, at: 4 }))).toBe("It stopped: The model is overloaded.");
  expect(turnEnded(log(user, stopped, { ...user, at: 6 }))).toBe("Its turn ended with no reply here.");
  expect(turnEnded(log(user, { kind: "tool", id: "1", name: "edit", path: null, status: "asking" }))).toBe(
    "It waits for your answer in your agent panel."
  );
});

test("the log's last line shows the agent at work by itself only as an answer or thinking that comes, or a call that runs or waits", () => {
  const l = emptyLog();
  const after = (...evs: LogEvent[]) => {
    for (const ev of evs) reduce(l, ev);
    return showsWork(l);
  };
  const call = (id: string, status: "running" | "asking" | "done" | "error"): LogEvent => ({
    t: "tool",
    id,
    name: "edit",
    path: "a.html",
    status,
  });
  expect(after(), "an empty log").toBe(false);
  // The person's message alone, before the model's first word: nothing shows the work.
  expect(after({ t: "user", text: "Go" }, { t: "busy", busy: true })).toBe(false);
  expect(after({ t: "thinking", delta: "Hm" })).toBe(true);
  expect(after({ t: "text", delta: "First." })).toBe(true);
  expect(after(call("1", "running"))).toBe(true);
  // A call that ended, before the model's next word; a call that failed; an error that the run got past.
  expect(after(call("1", "done"))).toBe(false);
  expect(after(call("2", "error"))).toBe(false);
  expect(after({ t: "error", text: "Another model." })).toBe(false);
  expect(after(call("3", "asking"))).toBe(true);
  // A message of the person's during the turn is the last line again.
  expect(after({ t: "text", delta: "Then." }, { t: "user", text: "And" })).toBe(false);
});

/** A log from events, each with its time in seconds (the server's stamp): `[3, event]`. */
const at = (...evs: [number, LogEvent][]): Log => {
  const l = emptyLog();
  for (const [sec, ev] of evs) reduce(l, stamp(l, ev, sec * 1000));
  return l;
};
const said = (delta: string): LogEvent => ({ t: "text", delta });
const thought = (delta: string): LogEvent => ({ t: "thinking", delta });
const call = (id: string, name: string, status: "running" | "asking" | "done" | "error", more: object = {}): LogEvent => ({
  t: "tool",
  id,
  name,
  path: "index.html",
  status,
  ...more,
});
const BUSY: LogEvent = { t: "busy", busy: true },
  IDLE: LogEvent = { t: "busy", busy: false };
/** The lines of the log's stretches: each one's line (null for none), with "live" for one that runs. */
const lines = (l: Log) => stretches(l).map((s) => (s.live ? "live" : stretchLine(s)));

test("a call or a thought is a step; a message, an error, and a call that waits or that failed for good is a line", () => {
  const l = emptyLog();
  const roles = (...evs: LogEvent[]) => {
    for (const ev of evs) reduce(l, ev);
    return l.items.map((it, i) => `${it.kind == "tool" ? `${it.name} ${it.status}` : it.kind} ${role(l, i)}`);
  };
  expect(roles({ t: "user", text: "Go" }, BUSY, thought("Hm"), said("First."), call("1", "read", "running"))).toEqual([
    "user line",
    "thinking step",
    "assistant line",
    "read running step",
  ]);
  // A failed call stays a line until a later call on its file works; a picture is a step like any call.
  expect(
    roles(call("1", "read", "done"), call("2", "edit", "error"), call("3", "view_page", "done", { image: "data:," })).slice(3)
  ).toEqual(["read done step", "edit error line", "view_page done step"]);
  expect(roles(call("4", "edit", "done")).slice(4)).toEqual(["edit error step", "view_page done step", "edit done step"]);
  // A call that waits for the person is a line; approved, it is a step. An error is a line; a thought with no text is nothing.
  expect(roles(call("5", "delete_document", "asking"), { t: "error", text: "Overloaded." }, thought("\n\n")).slice(7)).toEqual([
    "delete_document asking line",
    "error line",
    "thinking none",
  ]);
  expect(roles(call("5", "delete_document", "running"))[7]).toBe("delete_document running step");
  expect(planRoles(l)).toEqual(l.items.map((_, i) => role(l, i)));
});

test("a stretch of calls that ended has one line: how long it took, to the reply, and its steps", () => {
  // A turn with no call and no thought has no stretch.
  expect(lines(at([0, { t: "user", text: "Hi" }], [0, BUSY], [2, said("Hello.")], [3, IDLE]))).toEqual([]);
  const turn = at(
    [0, { t: "user", text: "Go" }],
    [0, BUSY],
    [1, call("1", "read", "running")],
    [2, call("1", "read", "done")],
    [3, said("I'll fix it.")],
    [4, thought("The times first.")],
    [10, call("2", "edit", "running")],
    [60, call("2", "edit", "done")],
    [60, call("3", "view_page", "running")],
    [112, call("3", "view_page", "done", { image: "data:," })],
    [112, said("Done.")],
    [113, IDLE]
  );
  expect(stretches(turn)).toEqual([
    { from: 1, to: 2, steps: 1, calls: 1, live: false, ms: 2000 },
    { from: 3, to: 6, steps: 3, calls: 2, live: false, ms: 108000 },
  ]);
  // A thought counts as a step.
  expect(lines(turn)).toEqual(["Worked for 2s · 1 step", "Worked for 1m 48s · 3 steps"]);
  // Less than a second reads as 1s; an hour or more, as hours and minutes.
  const took = (sec: number) => lines(at([0, call("1", "read", "running")], [sec, call("1", "read", "done")], [sec, said("Done.")]))[0];
  expect([took(0.2), took(59), took(60), took(434), took(3840)]).toEqual([
    "Worked for 1s · 1 step",
    "Worked for 59s · 1 step",
    "Worked for 1m 0s · 1 step",
    "Worked for 7m 14s · 1 step",
    "Worked for 1h 4m · 1 step",
  ]);
});

test("thinking with no call has a line only when it took more than 5 seconds", () => {
  const thinking = (sec: number) =>
    lines(at([0, { t: "user", text: "Why?" }], [0, BUSY], [1, thought("Let me see.")], [1 + sec, said("Because.")], [20, IDLE]));
  expect(thinking(12)).toEqual(["Thought for 12s"]);
  expect(thinking(5.001)).toEqual(["Thought for 5s"]);
  expect(thinking(5)).toEqual([null]);
  expect(thinking(3)).toEqual([null]);
});

test("a stretch that runs has no line: its steps show; it gets its line when the reply comes, the turn fails, or the turn ends", () => {
  const l = at(
    [0, { t: "user", text: "Go" }],
    [0, BUSY],
    [1, call("1", "read", "running")],
    [2, call("1", "read", "done")],
    [3, call("2", "edit", "running")]
  );
  expect(lines(l)).toEqual(["live"]);
  // The reply: the stretch ended when its first word came.
  const replied = structuredClone(l);
  reduce(replied, stamp(replied, said("Done."), 9000));
  expect(lines(replied)).toEqual(["Worked for 8s · 2 steps"]);
  // A failure: the error is the line after it.
  const failed = structuredClone(l);
  reduce(failed, stamp(failed, call("2", "edit", "done"), 100_000));
  reduce(failed, { t: "error", text: "The model is overloaded.", at: 191_000 });
  reduce(failed, IDLE);
  expect(lines(failed)).toEqual(["Worked for 3m 10s · 2 steps"]);
  // The turn ends with no reply: to its last step's end. The person's next message, an hour later, adds nothing.
  const ended = structuredClone(l);
  reduce(ended, stamp(ended, call("2", "edit", "done"), 31_000));
  reduce(ended, IDLE);
  expect(lines(ended)).toEqual(["Worked for 30s · 2 steps"]);
  reduce(ended, { t: "user", text: "And?", at: 3_600_000 });
  expect(lines(ended)).toEqual(["Worked for 30s · 2 steps"]);
});

test("the time a call waits for the person's Approve is no work", () => {
  const asks = at(
    [0, { t: "user", text: "Delete it" }],
    [0, BUSY],
    [1, call("1", "read", "running")],
    [5, call("1", "read", "done")],
    [5, call("2", "delete_document", "asking")],
    [5, IDLE]
  );
  // The card is a line: the stretch before it ended when the card came.
  expect(lines(asks)).toEqual(["Worked for 4s · 1 step"]);
  // Ten minutes later the person approves: the call runs, and it is a step of the same stretch.
  for (const [sec, ev] of [
    [605, BUSY],
    [605, call("2", "delete_document", "running")],
    [607, call("2", "delete_document", "done")],
    [608, said("Deleted.")],
    [608, IDLE],
  ] as [number, LogEvent][])
    reduce(asks, stamp(asks, ev, sec * 1000));
  expect(asks.items[2]).toMatchObject({ at: 5000, end: 607_000, waited: 600_000 });
  expect(lines(asks)).toEqual(["Worked for 7s · 2 steps"]);
});

test("a thread from before the times: the steps alone, and no line for thinking", () => {
  const old: Log = {
    busy: false,
    undoable: 0,
    items: [
      { kind: "user", text: "Go" },
      { kind: "thinking", text: "Hm." },
      { kind: "assistant", text: "First." },
      { kind: "tool", id: "1", name: "read", path: "index.html", status: "done" },
      { kind: "thinking", text: "Then." },
      { kind: "tool", id: "2", name: "edit", path: "index.html", status: "done" },
      { kind: "assistant", text: "Done." },
    ],
  };
  expect(stretches(old).map((s) => s.ms)).toEqual([null, null]);
  expect(lines(old)).toEqual([null, "3 steps"]);
  expect(dayStarts(old, Date.now())).toEqual([]);
});

test("a thread with a line from an earlier day names each day once; one that is all from today names none", () => {
  const day = (d: number, h: number, m = 0) => new Date(2026, 10, d, h, m).getTime();
  const now = day(30, 14, 3);
  const thread = (...times: number[]): Log => ({ busy: false, undoable: 0, items: times.map((t) => ({ kind: "user", text: "x", at: t })) });
  expect(dayStarts(thread(day(30, 9), day(30, 14)), now)).toEqual([]);
  const days = dayStarts(thread(day(27, 23, 59), day(29, 17, 41), day(29, 17, 42), day(30, 0), day(30, 14)), now);
  expect(days.map((d) => d.i)).toEqual([0, 1, 3]);
  expect(days.map((d) => dayName(d.day, now, "en-US"))).toEqual(["Fri, Nov 27", "Yesterday", "Today"]);
  // Another year has its year; the date is in the browser's own form.
  expect(dayName(new Date(2025, 11, 31).getTime(), now, "en-US")).toBe("Wed, Dec 31, 2025");
  expect(dayName(new Date(2026, 10, 27).getTime(), now, "de-DE")).toContain("27. Nov");
});

test("the server's stamp: each new line and each change of a call has the time; more of an answer or a thought has none", () => {
  const l = emptyLog();
  const send = (ev: LogEvent, now: number) => {
    const stamped = stamp(l, ev, now);
    reduce(l, stamped);
    return (stamped as { at?: number }).at;
  };
  expect(send({ t: "user", text: "Go" }, 1000)).toBe(1000);
  expect(send(BUSY, 1001)).toBeUndefined();
  expect([send(thought("Hm"), 2000), send(thought(", so"), 2500)]).toEqual([2000, undefined]);
  expect([send(said("First"), 3000), send(said(" word."), 3500)]).toEqual([3000, undefined]);
  expect([send(call("1", "read", "running"), 4000), send(call("1", "read", "done"), 6000)]).toEqual([4000, 6000]);
  expect(send({ t: "error", text: "Overloaded." }, 7000)).toBe(7000);
  // Each item keeps the time at which it came; a call has its end too.
  expect(l.items).toEqual([
    { kind: "user", text: "Go", at: 1000 },
    { kind: "thinking", text: "Hm, so", at: 2000 },
    { kind: "assistant", text: "First word.", at: 3000 },
    { kind: "tool", id: "1", name: "read", path: "index.html", status: "done", at: 4000, end: 6000 },
    { kind: "error", text: "Overloaded.", at: 7000 },
  ]);
});

test("the card of a call that waits shows the tool's sentence and the whole call: the tool, its op, each argument", () => {
  const call = {
    tool: "documents",
    args: { op: "share_document", login: "*", role: "editor", llm_api: true, list: [1, { a: "<b>" }], none: "" },
  };
  expect(asked({ name: "share_document", detail: "Share /ada/notes with anyone who has the link (editor)", call })).toEqual({
    says: "Share /ada/notes with anyone who has the link (editor)",
    head: "documents share_document",
    args: [
      { key: "login", text: "*", cut: null },
      { key: "role", text: "editor", cut: null },
      { key: "llm_api", text: "true", cut: null },
      { key: "list", text: '[1,{"a":"<b>"}]', cut: null },
      { key: "none", text: '""', cut: null },
    ],
  });
  // A sentence that is only the tool's name (or its op's), or empty, is no sentence: the call stands alone.
  const run = { tool: "run_command", args: { command: "ls -la", op: 3 } };
  for (const detail of ["run_command", " Run_Command ", "", undefined])
    expect(asked({ name: "run_command", detail, call: run })).toEqual({
      says: null,
      head: "run_command",
      args: [
        { key: "command", text: "ls -la", cut: null },
        { key: "op", text: "3", cut: null },
      ],
    });
  expect(asked({ name: "share_document", detail: "share_document", call }).says).toBeNull();
});

test("the card cuts a long argument, with all of it kept; a character that hides or turns the text shows as its code", () => {
  const arg = (value: unknown) => asked({ name: "run", call: { tool: "run", args: { value } } }).args[0];
  const long = `echo ${"x".repeat(200)}; rm -rf notes`;
  expect(arg(long)).toEqual({ key: "value", text: long, cut: long.slice(0, 160) });
  expect(arg("x".repeat(160)).cut).toBeNull();
  // Lines that would push the rest out of sight: four show.
  expect(arg("a\nb\nc\nd\ne; rm -rf notes")).toMatchObject({ text: "a\nb\nc\nd\ne; rm -rf notes", cut: "a\nb\nc\nd" });
  expect(arg("a\nb\tc").cut).toBeNull();
  expect(arg("abc\u202edef\u200b\u001b[8m").text).toBe("abc\\u202edef\\u200b\\u001b[8m");
  expect(asked({ name: "run", detail: "Run \u202eit", call: { tool: "r\u200bun", args: { "k\u2066": 1 } } })).toEqual({
    says: "Run \\u202eit",
    head: "r\\u200bun",
    args: [{ key: "k\\u2066", text: "1", cut: null }],
  });
});
