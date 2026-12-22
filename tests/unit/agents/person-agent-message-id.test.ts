// A message from the panel carries the tab's id for it (agents/person/sessions.ts, agentPrompt): the transcript's copy
// has the id, even when the server cuts a long message, and a second message with the same id (Try again, after the
// first got there late) is not sent again. The panel matches its dimmed message by that id (client/agent/sends.ts).
// A steer to Erga's own agent goes into the run that goes now, or is refused.

import { expect, test } from "bun:test";
import { PersonAgents } from "../../../agents/person/sessions";
import { TestAgents } from "../../helpers/person-agents.ts";
import { MemoryBlobs } from "../../helpers/memory-store";
import { objectSql } from "../../helpers/memory-sql";
import { fakePlatform } from "../../helpers/platform";
import { until } from "../../helpers/until";

const script = { own: {}, server: {}, mode: "server" as const, off: [], model: "script" as const, effort: "medium" as const };

function agents(blobs?: MemoryBlobs) {
  const platform = fakePlatform({
    agentSettings: async () => script,
    directory: { users: { isAdmin: async () => false, actsAsAdmin: async () => false }, config: { get: async () => true } },
  });
  return new TestAgents({ sql: objectSql(), platform, blobs });
}

const users = async (a: PersonAgents) =>
  (await a.conversation("ada", null)).items.flatMap((i) => (i.kind == "user" ? [{ length: i.text.length, id: i.id }] : []));

test("a message longer than the server keeps: its copy in the transcript has the tab's id", async () => {
  const a = agents();
  expect(await a.agentPrompt("ada", "http://x", "x".repeat(20_001), null, undefined, null, "Ada", "m-1")).toEqual({ ok: true });
  expect(await users(a)).toEqual([{ length: 20_000, id: "m-1" }]);
});

test("Erga's own agent steers: its panel says so, a steer while idle is refused, one during a run joins that run", async () => {
  const blobs = new MemoryBlobs();
  const upload = Promise.withResolvers<void>();
  const storing = Promise.withResolvers<void>();
  blobs.head = async () => {
    storing.resolve();
    await upload.promise;
    return null;
  };
  const a = agents(blobs);
  const busy: boolean[] = [];
  a.join(new Request("http://x/api/agent/events", { headers: { "x-erga-login": "ada" } }), (text) => {
    const m = JSON.parse(text) as { type: string; ev?: { t: string; busy?: boolean } };
    if (m.type == "agent" && m.ev?.t == "busy") busy.push(!!m.ev.busy);
  });
  expect(await a.agentState("ada", null, "http://x", "Ada")).toMatchObject({ enabled: true, steer: true });
  const steer = (text: string, id: string) => a.agentPrompt("ada", "http://x", text, null, undefined, null, "Ada", id, undefined, true);
  expect(await steer("Too early.", "s-0")).toEqual({ ok: false, reason: "no turn is running" });
  expect(await users(a)).toEqual([]);
  await a.agentPrompt("ada", "http://x", `@script [{"text":"Slow.","delay":60},{"text":"Both."}]`, null, undefined, null, "Ada", "m-1");
  await until(async () => (await a.conversation("ada", null)).busy);
  expect(await steer("And this too.", "s-1")).toEqual({ ok: true });
  const image = { kind: "image", name: "note.png", mimeType: "image/png", data: "YQ==", size: 1 };
  const delayed = a.agentPrompt("ada", "http://x", "Only for this turn", null, [image], null, "Ada", "s-2", undefined, true);
  await storing.promise;
  await until(async () => busy.at(-1) == false);
  upload.resolve();
  expect(await delayed).toEqual({ ok: false, reason: "no turn is running" });
  // One run took both: the agent never said it was idle between them.
  expect(busy).toEqual([true, false]);
  expect((await users(a)).map((u) => u.id)).toEqual(["m-1", "s-1"]);
});

test("the same message sent again (Try again after a late answer) goes once", async () => {
  const a = agents();
  expect(await a.agentPrompt("ada", "http://x", "hello", null, undefined, null, "Ada", "m-2")).toEqual({ ok: true });
  expect(await a.agentPrompt("ada", "http://x", "hello", null, undefined, null, "Ada", "m-2")).toEqual({ ok: true });
  // Another tab's message with the same words has its own id: it goes too.
  expect(await a.agentPrompt("ada", "http://x", "hello", null, undefined, null, "Ada", "m-3")).toEqual({ ok: true });
  expect(await users(a)).toEqual([
    { length: 5, id: "m-2" },
    { length: 5, id: "m-3" },
  ]);
});

test("an ordinary retry can't follow a changed thread or steer a busy agent", async () => {
  const a = agents();
  const state = await a.agentState("ada", null, "http://x");
  if (!state.enabled) throw new Error("script off");
  const target = { thread: state.thread, choice: state.choice, first: null };
  const send = (thread: string) =>
    a.agentPrompt("ada", "http://x", "Wait", null, [], null, "Ada", "again", undefined, false, { ...target, thread });
  expect((await send("another")).ok).toBe(false);
  for (const [id, steer, first] of [
    ["again", true, null],
    [undefined, false, null],
    ["again", false, 123],
  ] as const) {
    const result = await a.agentPrompt("ada", "http://x", "Wait", null, [], null, "Ada", id, undefined, steer, { ...target, first });
    expect(result.ok).toBe(false);
  }
  await a.agentPrompt("ada", "http://x", '@script [{"text":"Done","delay":80}]', null, [], null, "Ada", "first");
  expect((await send(target.thread)).ok).toBe(false);
  expect((await users(a)).map((m) => m.id)).toEqual(["first"]);
});
