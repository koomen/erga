// What a person's agent object keeps of their agent conversation, and the agent going on with it
// (agents/person/agent.ts, `stored`): the transcript and the model's messages, kept step by step
// (agents/checkpoint.ts), a run cut off in the middle and resumed.

import { expect, test } from "bun:test";
import { startAgent } from "../../../agents/person/agent";
import { ChatTables, tableStore } from "../../../agents/chat-store";
import { restoredLog, STOPPED, STOPPED_SHOWN, type ChatStore, type StoredChat } from "../../../agents/checkpoint";
import * as Schema from "effect/Schema";
import type { AgentTool } from "../../../agents/agent-tool";
import { objectSql } from "../../helpers/memory-sql";
import { until } from "../../helpers/until";

const script = { own: {}, server: {}, mode: "server" as const, off: [], model: "script" as const, effort: "medium" as const };

/** Runs one message to the end of its turn. */
function turn(agent: ReturnType<typeof startAgent>, text: string) {
  return new Promise<void>((resolve) => {
    const off = agent.subscribe((ev) => {
      if (ev.t == "busy" && !ev.busy) {
        off();
        resolve();
      }
    });
    agent.prompt(text, null);
  });
}

const tables = () => new ChatTables(objectSql());

test("a conversation stored and restored goes on where it was: the transcript and what the model remembers", async () => {
  const t = tables(),
    store = tableStore(t, "admin:root");
  const a = startAgent({ cfg: script, owner: "root", admin: true, feedback: true, tools: [], store });
  await turn(a, `@script [{"text":"Hello, root."}]`);
  // The store has the run's end: a little after the agent says it.
  await until(() => t.load("admin:root")?.state.running === false);

  const b = startAgent({ cfg: script, owner: "root", admin: true, feedback: true, tools: [], store, stored: t.load("admin:root") });
  // Each item has the time at which the server had it, the person's message too, and the store keeps the times.
  const time = expect.any(Number);
  expect(b.log().items).toEqual([
    { kind: "user", text: `@script [{"text":"Hello, root."}]`, at: time },
    { kind: "assistant", text: "Hello, root.", at: time },
  ]);
  expect(b.log().items).toEqual(a.log().items);
  expect(b.messages().map((m) => (m as { role: string }).role)).toEqual(["user", "assistant"]);
  expect(await b.resume()).toBe(false);
  await turn(b, `@script [{"text":"Again."}]`);
  expect(b.log().items.map((i) => i.kind)).toEqual(["user", "assistant", "user", "assistant"]);
  expect(b.messages().length).toBe(4);
  await until(() => t.load("admin:root")!.messages.length == 4);
  await b.reset();
  expect(t.load("admin:root")).toBeNull();
});

test("the server notes the time of each item of a turn: the person's message, a thought, a call with its end, the reply", async () => {
  const noop: AgentTool = {
    name: "noop",
    label: "Noop",
    description: "Does nothing.",
    parameters: Schema.Struct({}),
    execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
  };
  const heard: { t: string; at?: number }[] = [];
  const before = Date.now();
  const a = startAgent({ cfg: script, owner: "root", admin: true, feedback: true, tools: [noop] });
  a.subscribe((ev) => heard.push(ev));
  await turn(a, `@script [{"thinking":["First ","the tool."],"tool":"noop","args":{}},{"text":"Do","more":"ne."}]`);
  const items = a.log().items as { kind: string; at?: number; end?: number }[];
  expect(items.map((i) => i.kind)).toEqual(["user", "thinking", "tool", "assistant"]);
  const times = items.map((i) => i.at!);
  expect(times.every((t) => t >= before && t <= Date.now())).toBe(true);
  expect(times).toEqual([...times].sort((x, y) => x - y));
  expect(items[2].end).toBeGreaterThanOrEqual(items[2].at!);
  // The tabs hear each time with its event; more of a thought or of an answer has none.
  const timeOf = (t: string) => heard.filter((ev) => ev.t == t).map((ev) => typeof ev.at);
  expect(timeOf("user")).toEqual(["number"]);
  expect(timeOf("thinking")).toEqual(["number", "undefined"]);
  expect(timeOf("tool")).toEqual(["number", "number"]);
  expect(timeOf("text")[0]).toBe("number");
  expect(
    timeOf("text")
      .slice(1)
      .every((t) => t == "undefined")
  ).toBe(true);
});

test("the admin agent, killed while a tool call ran, goes on after the restart without running it again", async () => {
  const t = tables(),
    runs = { n: 0 };
  const count: AgentTool = {
    name: "count",
    label: "Count",
    description: "Counts its runs.",
    parameters: Schema.Struct({}),
    execute: async () => {
      runs.n++;
      return { content: [{ type: "text", text: `run ${runs.n}` }], details: {} };
    },
  };
  // The object dies once the tool call began: that save lands, no later one returns.
  let dead = false;
  const dying: ChatStore = {
    load: async () => t.load("admin:root"),
    save: async (c) => {
      if (dead) return new Promise<void>(() => {});
      t.save("admin:root", c);
      if (Object.values(c.state.calls).some((x) => !x.result)) dead = true;
    },
    clear: async () => t.clear("admin:root"),
  };
  const a = startAgent({ cfg: script, owner: "root", admin: true, feedback: true, tools: [count], store: dying });
  a.prompt(`@script [{"tool":"count","args":{}},{"text":"Done."}]`, null);
  for (let i = 0; i < 200 && !(dead && runs.n == 1); i++) await new Promise((r) => setTimeout(r, 10));
  expect(runs.n).toBe(1);
  // A message that the person sent during the call, still unread.
  const stored = t.load("admin:root")!;
  stored.log.push({ kind: "user", text: "Also the title", id: "m2", waiting: "step" });
  stored.state.queued.push({ ...stored.messages[0], content: "Also the title" } as (typeof stored.messages)[number]);

  const b = startAgent({
    cfg: script,
    owner: "root",
    admin: true,
    feedback: true,
    tools: [count],
    store: tableStore(t, "admin:root"),
    stored,
  });
  expect(b.log().items.at(-1)).toMatchObject({ id: "m2", waiting: "step" });
  const done = new Promise<void>((resolve) =>
    b.subscribe((ev) => {
      if (ev.t == "busy" && !ev.busy) resolve();
    })
  );
  expect(await b.resume()).toBe(true);
  await done;
  expect(runs.n).toBe(1);
  expect(b.log().items.map((i) => i.kind)).toEqual(["user", "tool", "user", "assistant"]);
  expect(b.log().items[1]).toMatchObject({ status: "error", detail: STOPPED_SHOWN });
  expect(b.log().items[2]).not.toHaveProperty("waiting");
  const result = b.messages().find((m) => m.role == "tool") as unknown as { content: { result: string }[] };
  expect(result.content[0].result).toBe(STOPPED);
});

test("a stored transcript shows text that streamed after the last checkpoint as gone, and a running tool as stopped", () => {
  const stored: StoredChat = {
    messages: [],
    log: [
      { kind: "user", text: "Read the board" },
      { kind: "tool", id: "t1", name: "list_tasks", path: null, status: "running" },
      { kind: "assistant", text: "I'll look at" },
    ],
    state: { running: true, queued: [], calls: { t1: {} }, model: null, bound: null, stable: 2, meta: {}, at: 1 },
  };
  const back = restoredLog(stored);
  expect(back.busy).toBe(true);
  expect(back.items.length).toBe(2);
  expect(back.items[1]).toMatchObject({ kind: "tool", status: "error", detail: STOPPED_SHOWN });
  // Nothing goes on after the restart: a message that waited waits no more.
  const waited = { kind: "user", text: "Also the title", id: "m2", waiting: "step" } as const;
  const idle = restoredLog({ ...stored, log: [waited], state: { ...stored.state, running: false } });
  expect(idle.items[0]).toEqual({ ...waited, waiting: undefined });
});
