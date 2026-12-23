// The agent's turn (agents/turn.ts, run by agents/run.ts): a message sent during a run steers it, a new conversation
// waits for the tool call that runs, and a resume never says "not busy" over a run that a new message started.

import * as Effect from "effect/Effect";
import { expect, test } from "bun:test";
import * as Schema from "effect/Schema";
import { startAgent } from "../../../agents/person/agent";
import { ChatTables, tableStore } from "../../../agents/chat-store";
import type { StoredChat } from "../../../agents/checkpoint";
import type { AgentTool } from "../../../agents/agent-tool";
import { IDLE, next, type Turn, type TurnEvent } from "../../../agents/turn";
import { agentTools, toolsFor } from "../../../agents/tools";
import { Directory } from "../../../server/directory/index.ts";
import { memory, objectSql } from "../../helpers/memory-sql";
import { until } from "../../helpers/until";

const script = { own: {}, server: {}, mode: "server" as const, off: [], model: "script" as const, effort: "medium" as const };

/** The busy events an agent says, as they come. */
function busyOf(agent: ReturnType<typeof startAgent>) {
  const seen: boolean[] = [];
  agent.subscribe((ev) => {
    if (ev.t == "busy") seen.push(ev.busy);
  });
  return seen;
}

test("a message sent during a run steers it: one run answers both, and the agent is never idle between them", async () => {
  const t = new ChatTables(objectSql()),
    store = tableStore(t, "you:ada");
  const a = startAgent({ cfg: script, owner: "ada", admin: false, feedback: true, tools: [], store });
  const busy = busyOf(a);
  a.prompt(`@script [{"text":"Slow.","delay":60},{"text":"Both."}]`, null);
  // The model has the first message, and works on its answer.
  await until(() => busy.length == 1 && a.messages().length == 1);
  a.prompt("And this too.", null, [], "second");
  // It waits below the answer under way.
  expect(a.log().items.at(-1)).toMatchObject({ id: "second", waiting: "step" });
  await until(() => busy.at(-1) == false);
  expect(busy).toEqual([true, false]);
  // The model had the second message at its next turn, and answered it in the same run.
  expect(a.messages().map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant"]);
  expect(a.log().items.map((i) => (i.kind == "assistant" ? i.text : i.kind))).toEqual(["user", "Slow.", "user", "Both."]);
  expect(a.log().items[2]).not.toHaveProperty("waiting");
  expect(t.load("you:ada")!.state).toMatchObject({ running: false, queued: [] });
});

test("a new conversation waits for the tool call that runs: its edit lands, then all of the run is forgotten", async () => {
  const order: string[] = [];
  let finish!: () => void;
  const slow = new Promise<void>((r) => (finish = r));
  const edit: AgentTool = {
    name: "edit",
    description: "Edits, slowly.",
    parameters: Schema.Struct({}),
    execute: async () => {
      await slow;
      order.push("edited");
      return { content: [{ type: "text", text: "edited" }] };
    },
  };
  const t = new ChatTables(objectSql());
  const a = startAgent({ cfg: script, owner: "ada", admin: false, feedback: true, tools: [edit], store: tableStore(t, "you:ada") });
  let started = false;
  a.subscribe((ev) => {
    if (ev.t == "tool" && ev.status == "running") started = true;
    if (ev.t == "busy" && !ev.busy) order.push("ended");
  });
  a.prompt(`@script [{"tool":"edit"},{"text":"Done."}]`, null);
  await until(() => started);
  const reset = a.reset().then(() => order.push("new"));
  // A message sent meanwhile goes with the conversation.
  a.prompt("And this too.", null);
  // While the call runs, the run does not end. (No state shows that the reset waits: a short time.)
  await new Promise((r) => setTimeout(r, 20));
  expect(order).toEqual([]);
  finish();
  await reset;
  expect(order).toEqual(["edited", "ended", "new"]);
  expect(a.messages()).toEqual([]);
  expect(a.log()).toMatchObject({ items: [], busy: false });
  expect(t.running()).toEqual([]);
});

test("a message sent while the agent resumes runs, and the resume never says the agent is idle meanwhile", async () => {
  const t = new ChatTables(objectSql());
  // A run that a restart cut off just after its last turn: nothing is left to do.
  const stored: StoredChat = {
    messages: [
      { role: "user", content: "Hi" },
      { role: "assistant", content: "Hello." },
    ],
    log: [
      { kind: "user", text: "Hi" },
      { kind: "assistant", text: "Hello." },
    ],
    state: { running: true, queued: [], calls: {}, model: null, bound: null, stable: 2, meta: {}, at: 1 },
  };
  const a = startAgent({ cfg: script, owner: "ada", admin: false, feedback: true, tools: [], store: tableStore(t, "you:ada"), stored });
  const busy = busyOf(a);
  const resumed = a.resume();
  a.prompt(`@script [{"text":"Again.","delay":50}]`, null);
  expect(await resumed).toBe(true);
  await until(() => busy.at(-1) == false);
  expect(busy).toEqual([true, false]);
  expect(a.log().items.at(-1)).toMatchObject({ kind: "assistant", text: "Again." });
});

/** The states and effects a list of events goes through, from `from`. */
function walk(from: Turn, events: TurnEvent[]) {
  let t = from;
  return events.map((ev) => {
    const [n, fx] = next(t, ev);
    t = n;
    return [n.at, ...fx].join(" ");
  });
}

const ended = (o: { steered?: boolean } = {}): TurnEvent => ({ e: "ended", steered: !!o.steered });
const resumed = (o: { going?: boolean; steered?: boolean } = {}): TurnEvent => ({ e: "resumed", going: !!o.going, steered: !!o.steered });

test("the turn: a message starts a run, steers it, and a message that came as it ended starts the next", () => {
  expect(walk(IDLE, [{ e: "prompt" }, { e: "prompt" }, ended({ steered: true }), ended()])).toEqual([
    "running steer start",
    "running steer",
    "running start",
    "idle",
  ]);
});

test("the turn: a new conversation waits for the run to end, then drops all that waits", () => {
  expect(walk(IDLE, [{ e: "reset" }])).toEqual(["idle clear"]);
  expect(walk(IDLE, [{ e: "prompt" }, { e: "prompt" }, { e: "reset" }, { e: "reset" }, { e: "prompt" }, ended({ steered: true })])).toEqual(
    ["running steer start", "running steer", "stopping unqueue interrupt", "stopping", "stopping", "idle clear"]
  );
});

test("the turn: a resume goes on, or not; a message meanwhile steers the run; a new conversation waits for it to end", () => {
  expect(walk(IDLE, [{ e: "resume" }, resumed({ going: true })])).toEqual(["resuming", "running start"]);
  expect(walk(IDLE, [{ e: "resume" }, resumed()])).toEqual(["resuming", "idle"]);
  expect(walk(IDLE, [{ e: "resume" }, { e: "prompt" }, resumed({ steered: true })])).toEqual([
    "resuming",
    "resuming steer",
    "running start",
  ]);
  expect(walk(IDLE, [{ e: "resume" }, { e: "prompt" }, { e: "reset" }, { e: "prompt" }, resumed({ going: true, steered: true })])).toEqual([
    "resuming",
    "resuming steer",
    "resuming unqueue",
    "resuming",
    "idle clear",
  ]);
  // Only an idle agent resumes.
  expect(walk({ at: "running" }, [{ e: "resume" }])).toEqual(["running"]);
});

test("the turn: a call that asks waits for Approve or Deny; a message counts as Deny", () => {
  const asks: TurnEvent = { e: "ended", steered: false, asking: "c1" };
  expect(walk(IDLE, [{ e: "prompt" }, asks, { e: "approve", id: "c1" }, ended()])).toEqual([
    "running steer start",
    "asking",
    "running start",
    "idle",
  ]);
  // The approved call is in the state until it ran; no other call's run takes the approval away.
  const [approved] = next({ at: "asking", id: "c1" }, { e: "approve", id: "c1" });
  expect(approved).toEqual({ at: "running", approved: "c1" });
  expect(next(approved, { e: "ran", id: "c0" })[0]).toEqual(approved);
  expect(next(approved, { e: "prompt" })[0]).toEqual(approved);
  expect(next(approved, { e: "ran", id: "c1" })).toEqual([{ at: "running" }, []]);
  // A Deny, a new question or a new conversation: nothing stays approved.
  expect(next(approved, { e: "reset" })[0]).toEqual({ at: "stopping" });
  expect(next(approved, { e: "ended", steered: false, asking: "c2" })[0]).toEqual({ at: "asking", id: "c2" });
  expect(next({ at: "asking", id: "c1" }, { e: "deny", id: "c1" })[0]).toEqual({ at: "running" });
  expect(walk({ at: "asking", id: "c1" }, [{ e: "deny", id: "c1" }])).toEqual(["running deny start"]);
  // An answer to another call (an old question in another tab) does nothing.
  expect(
    walk({ at: "asking", id: "c1" }, [
      { e: "approve", id: "c0" },
      { e: "deny", id: "c0" },
    ])
  ).toEqual(["asking", "asking"]);
  expect(walk({ at: "asking", id: "c1" }, [{ e: "prompt" }])).toEqual(["running deny steer start"]);
  expect(walk({ at: "asking", id: "c1" }, [{ e: "reset" }])).toEqual(["idle clear"]);
  // A message sent before the question came, or a new conversation: the call is closed, never left to wait.
  expect(walk({ at: "running" }, [{ ...asks, steered: true }])).toEqual(["running deny start"]);
  expect(walk({ at: "stopping" }, [asks])).toEqual(["idle clear"]);
  // No answer starts a call outside the asking state.
  expect(walk(IDLE, [{ e: "approve", id: "c1" }])).toEqual(["idle"]);
  expect(walk({ at: "running" }, [{ e: "approve", id: "c1" }])).toEqual(["running"]);
});

/** A tool that asks first, and says when it ran. */
function asker(ran: string[]): AgentTool {
  return {
    name: "delete",
    description: "Deletes.",
    parameters: Schema.Struct({ what: Schema.optionalKey(Schema.String) }),
    asks: (p) => (p.what == "draft" ? null : `Delete ${p.what} for good`),
    execute: async (_id, p) => {
      ran.push(String(p.what));
      return { content: [{ type: "text", text: "deleted" }] };
    },
  };
}
const asking = (a: ReturnType<typeof startAgent>) => a.log().items.flatMap((i) => (i.kind == "tool" && i.status == "asking" ? [i] : []))[0];
const results = (a: ReturnType<typeof startAgent>) =>
  a.messages().flatMap((m) => (m.role == "tool" ? (m.content as unknown as { result: string; isFailure: boolean }[]) : []));

test("a call that asks does not run until the person approves; then the run goes on", async () => {
  const ran: string[] = [];
  const a = startAgent({ cfg: script, owner: "ada", admin: false, feedback: true, tools: [asker(ran)] });
  const busy = busyOf(a);
  a.prompt(`@script [{"tool":"delete","args":{"what":"notes"}},{"text":"Done."}]`, null);
  // The run ended at the question: nothing of it is left that could run the call.
  await until(() => !!asking(a) && busy.at(-1) == false);
  expect(ran).toEqual([]);
  expect(asking(a)).toMatchObject({ name: "delete", detail: "Delete notes for good", call: { tool: "delete", args: { what: "notes" } } });
  expect(a.answer("another", true)).toBe(false);
  expect(a.answer(asking(a).id, true)).toBe(true);
  await until(() => a.log().items.at(-1)?.kind == "assistant" && busy.at(-1) == false);
  expect(ran).toEqual(["notes"]);
  expect(results(a)).toMatchObject([{ result: "deleted", isFailure: false }]);
  expect(a.log().items.map((i) => (i.kind == "tool" ? i.status : i.kind))).toEqual(["user", "done", "assistant"]);
  // A second answer finds nothing to answer.
  expect(a.answer("x", true)).toBe(false);
});

test("Deny and a new message each close the call unrun, and the model hears it", async () => {
  for (const how of ["deny", "message"] as const) {
    const ran: string[] = [];
    const a = startAgent({ cfg: script, owner: "ada", admin: false, feedback: true, tools: [asker(ran)] });
    const busy = busyOf(a);
    a.prompt(`@script [{"tool":"delete","args":{"what":"notes"}},{"text":"Not deleted."}]`, null);
    await until(() => !!asking(a) && busy.at(-1) == false);
    if (how == "deny") expect(a.answer(asking(a).id, false)).toBe(true);
    else a.prompt("No, wait.", null);
    await until(() => !asking(a) && busy.at(-1) == false && a.log().items.at(-1)?.kind == "assistant");
    expect(ran).toEqual([]);
    expect(results(a)).toMatchObject([{ isFailure: true }]);
    expect(results(a)[0].result).toContain("did not approve");
    expect(a.log().items.find((i) => i.kind == "tool")).toMatchObject({ status: "error", detail: "Not approved." });
  }
});

test("a call that needs no approval runs at once; a restart preserves an unanswered question", async () => {
  const ran: string[] = [];
  const t = new ChatTables(objectSql()),
    store = tableStore(t, "you:ada");
  const a = startAgent({ cfg: script, owner: "ada", admin: false, feedback: true, tools: [asker(ran)], store });
  const busy = busyOf(a);
  a.prompt(`@script [{"tool":"delete","args":{"what":"draft"}},{"tool":"delete","args":{"what":"notes"}},{"text":"Done."}]`, null);
  await until(() => !!asking(a) && busy.at(-1) == false);
  expect(ran).toEqual(["draft"]);
  await until(() => t.load("you:ada")!.log.some((i) => i.kind == "tool" && i.status == "asking"));

  // The exact pending call waits across a restart.
  const b = startAgent({ cfg: script, owner: "ada", admin: false, feedback: true, tools: [asker(ran)], store, stored: t.load("you:ada") });
  expect(asking(b)).toEqual(asking(a));
  expect(await b.resume()).toBe(false);
  expect(ran).toEqual(["draft"]);
  expect(b.answer("x", true)).toBe(false);
  expect(b.answer(asking(a).id, true)).toBe(true);
  await until(() => results(b).length === 2);
  expect(ran).toEqual(["draft", "notes"]);
});

test("an omitted op cannot turn a rejected read into an unapproved change after decoding", async () => {
  const dir = new Directory(memory(), { admins: ["ada"], providers: ["google"] });
  const caller = { dir, who: { login: "ada", admin: true } };
  const a = startAgent({
    cfg: script,
    owner: "ada",
    admin: true,
    feedback: false,
    tools: agentTools(await toolsFor(caller, true), caller),
  });
  const busy = busyOf(a);
  const args = { action: "add", provider: "google", handle: "lee@example.com", role: "user" };
  a.prompt(
    "@script " + JSON.stringify([{ tool: "people", args: { ...args, unexpected: true } }, { tool: "people", args }, { text: "done" }]),
    null
  );
  await until(() => busy.at(-1) === false);
  expect(await Effect.runPromise(dir.people.list(caller.who))).toEqual([]);
  expect(results(a)).toMatchObject([{ isFailure: true }]);
  expect(asking(a)).toMatchObject({ name: "set_user", detail: "Add the user lee@example.com with the role user" });
  expect(a.answer(asking(a).id, true)).toBe(true);
  await until(() => results(a).length === 2 && busy.at(-1) === false);
  expect((await Effect.runPromise(dir.people.list(caller.who))).map((p) => p.handle)).toEqual(["lee@example.com"]);
});
