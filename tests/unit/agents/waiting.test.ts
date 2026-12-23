// What a person sends a connected agent while it works, or while its bridge is away (agents/person/waiting.ts, through
// PersonAgents): the message never fails because the agent is busy. It waits in the transcript, below the agent's work,
// says for what, and goes by itself, once and in order. (On the bridge: tests/unit/bridge/bridge-codex-app.test.ts; the
// pane: tests/e2e/agent/bridge-journey.ts.)

import { expect, test } from "bun:test";
import { PersonAgents } from "../../../agents/person/sessions";
import { TestAgents } from "../../helpers/person-agents.ts";
import { objectSql } from "../../helpers/memory-sql";
import { fakePlatform } from "../../helpers/platform";

const at = "http://localhost:4400";
const info = { login: "ada", grantId: "g1", label: "Erga Bridge", onlyDoc: null, origin: at };

/** Ada's agents, with a Claude Code on doc1 that works (not `bound`: on any document). `route`: what the look-up of the document waits for. */
async function working({ steer = false, bound = true, route = async () => {} } = {}) {
  const platform = fakePlatform({
    agentSettings: async () => ({ missing: "no API keys configured" }),
    directory: {
      route: async (id: string) => (await route(), { id, owner: "ada", test: false }),
      users: { isAdmin: async () => false },
    },
  });
  const sql = objectSql();
  const agents = new TestAgents({ sql, platform });
  /** The prompts that the bridge got: text, id, and whether each may go into a turn. */
  const got: [string, string, boolean][] = [];
  const files: { data: string }[] = [];
  let context: string | null = null;
  const connect = async (hello: object = {}, on = agents) => {
    const b = on.joinBridge(
      info,
      (text) => {
        const m = JSON.parse(text);
        if (m.type != "prompt") return;
        got.push([m.text, m.id, !!m.steer]);
        files.push(...(m.files ?? []));
        context = m.context;
      },
      () => {}
    );
    const from = (m: object) => b.message(JSON.stringify(m));
    await from({ type: "hello", id: "cc", agent: "claude-code", label: "Claude Code", sessionId: "s1", steer, ...hello });
    if (bound) await from({ type: "bind", doc: "doc1", sessionId: "s1", ...hello });
    return {
      from,
      close: b.close,
      event: (ev: object) => from({ type: "event", doc: "doc1", ev }),
      steered: (id: string, answer: object) => from({ type: "steered", doc: "doc1", id, ...answer }),
    };
  };
  const bridge = await connect();
  const send = (text: string, id: string, files: unknown[] = [], where: string | null = null) =>
    agents.agentPrompt("ada", at, text, where, files, "doc1", "Ada", id);
  /** The transcript: each message of the person's with what it waits for, and the agent's lines. */
  const shows = async (on: PersonAgents = agents) =>
    (await on.conversation("ada", "doc1")).items.map((i) =>
      i.kind == "user" ? `> ${i.text}${i.waiting ? ` (${i.waiting})` : ""}` : "text" in i ? i.text : i.kind
    );
  expect(await send("Rewrite the intro", "m0")).toEqual({ ok: true });
  got.length = 0;
  return { agents, sql, platform, bridge, connect, got, files, context: () => context, send, shows };
}
const idle = { t: "busy", busy: false };

test("'slow it down please' during the turn of an agent that can't be steered: it waits, then goes by itself, once", async () => {
  const f = await working();
  expect(await f.send("slow it down please", "m1", [], "On page 1.")).toEqual({ ok: true });
  expect(await f.send("And keep the heading", "m2", [], "On page 2.")).toEqual({ ok: true });
  // (The bridge replaces the transcript with its own: what waits stays.)
  const { items } = await f.agents.conversation("ada", "doc1");
  await f.bridge.from({ type: "log", doc: "doc1", log: { items: items.slice(0, 1), busy: true, undoable: 0 } });
  await f.bridge.event({ t: "text", delta: "Working." });
  await f.bridge.event({ t: "tool", id: "t1", name: "Edit", status: "done" });
  expect(await f.shows()).toEqual([
    "> Rewrite the intro",
    "Working.",
    "tool",
    "> slow it down please (turn)",
    "> And keep the heading (turn)",
  ]);
  expect(f.got).toEqual([]);

  await f.bridge.event(idle);
  expect(f.got).toEqual([["slow it down please\n\nAnd keep the heading", "m2", true]]);
  expect(f.context()).toBe("With “slow it down please”: On page 1.\n\nWith “And keep the heading”: On page 2.");
  expect((await f.shows()).slice(-2)).toEqual(["> slow it down please (sent)", "> And keep the heading (sent)"]);
  await f.bridge.event({ t: "busy", busy: true });
  await f.bridge.steered("m2", { ok: true });
  expect((await f.shows()).slice(-2)).toEqual(["> slow it down please", "> And keep the heading"]);
  await f.bridge.event(idle);
  expect(f.got).toHaveLength(1);
});

test("an agent that can be steered gets each message at once and in order; one it refuses goes when its call ends", async () => {
  const f = await working({ steer: true });
  await f.send("No tables", "m1");
  await f.send("Shorter", "m2");
  // (The second waits for the first one's answer: it can't overtake it.)
  expect(f.got).toEqual([["No tables", "m1", true]]);
  await f.bridge.steered("m1", { ok: true, waiting: true });
  expect(f.got).toHaveLength(2);
  await f.bridge.steered("m2", { ok: false, busy: true, reason: "the turn is starting" });
  expect((await f.shows()).slice(-2)).toEqual(["> No tables (step)", "> Shorter (turn)"]);
  await f.bridge.event({ t: "read", id: "m1" });
  expect(f.got.slice(1)).toEqual([
    ["Shorter", "m2", true],
    ["Shorter", "m2", true],
  ]);
  await f.bridge.steered("m2", { ok: true });
  expect((await f.shows()).slice(-2)).toEqual(["> No tables", "> Shorter"]);
  // One that it can't take at all says so, and holds up nothing.
  await f.send("Greener", "m4");
  await f.bridge.steered("m4", { ok: false, reason: "the disk is full" });
  expect((await f.shows()).slice(-2)).toEqual(["> Greener", "The agent didn't get your last message: the disk is full."]);
  // The agent has it, and its bridge goes: nothing will tell when it reads it, so it waits no more, also in the store.
  await f.send("Bigger", "m3");
  await f.bridge.steered("m3", { ok: true, waiting: true });
  expect((await f.shows()).at(-1)).toBe("> Bigger (step)");
  await f.bridge.close();
  expect((await f.shows(new TestAgents({ sql: f.sql, platform: f.platform }))).at(-1)).toBe("> Bigger");
});

test("a message on its way as the turn ends starts the next; one for a conversation that has ended goes nowhere", async () => {
  let looked = Promise.withResolvers<void>();
  looked.resolve();
  const f = await working({ route: () => looked.promise });
  const late = async (meanwhile: () => unknown) => {
    looked = Promise.withResolvers<void>();
    const answer = f.send("slow it down please", "m1");
    await meanwhile();
    looked.resolve();
    return answer;
  };
  expect(await late(() => f.agents.agentControl("ada", "doc1", "reset"))).toEqual({ ok: false, reason: "the conversation changed" });
  expect([await f.shows(), f.got]).toEqual([[], []]);
  await f.bridge.event({ t: "busy", busy: true });
  expect(await late(() => f.bridge.event(idle))).toEqual({ ok: true });
  expect([await f.shows(), f.got]).toEqual([["> slow it down please"], [["slow it down please", "m1", false]]]);
  // The person disconnects the agent meanwhile: it doesn't get the message, also when it comes back.
  const gone = late(() => f.agents.disconnectAgent("ada", "doc1", "local:cc"));
  expect((await gone).ok).toBe(false);
  await (await f.connect()).event(idle);
  expect(f.got).toHaveLength(1);
});

test("what waits for an agent that the person disconnects doesn't go to it when it comes back", async () => {
  for (const [steer, sent, says] of [
    [false, 0, "The agent was disconnected before it got your last message."],
    // (On its way to the agent, with no answer yet.)
    [true, 1, "The agent may not have your last message. Check before you send it again."],
  ] as const) {
    const f = await working({ steer });
    await f.send("slow it down please", "m1");
    await f.agents.disconnectAgent("ada", "doc1", "local:cc");
    const back = await f.connect();
    await back.event(idle);
    expect(f.got).toHaveLength(sent);
    expect((await f.shows()).slice(-2)).toEqual(["> slow it down please", says]);
  }
});

test("what waits goes to an agent that restarts in the middle of its turn, also on a document it isn't bound to", async () => {
  const f = await working({ bound: false });
  await f.send("slow it down please", "m1");
  const awake = new TestAgents({ sql: f.sql, platform: f.platform });
  await f.bridge.close();
  await f.connect({}, awake);
  expect(f.got).toEqual([["slow it down please", "m1", true]]);
});

test("what waits outlives the server's sleep and a lost connection: the same bridge gets it again, a restarted one never a second time", async () => {
  const f = await working({ steer: true });
  // (Its file is longer than one part of the table's.)
  const image = { kind: "image", name: "note.png", mimeType: "image/png", data: "YWFh".repeat(200_000), size: 600_000 };
  await f.send("No tables", "m1", [image]);
  await f.send("Shorter", "m2");
  await f.bridge.close();
  const awake = new TestAgents({ sql: f.sql, platform: f.platform });
  expect((await f.shows(awake)).slice(-2)).toEqual(["> No tables (sent)", "> Shorter (turn)"]);
  // The same process: it knows m1, and answers for it as it did.
  const same = await f.connect({ reconnect: true, kept: true }, awake);
  expect(f.got).toEqual([
    ["No tables", "m1", true],
    ["No tables", "m1", true],
  ]);
  expect(f.files.map((file) => file.data == image.data)).toEqual([true, true]);
  await same.close();
  // Another: nobody knows whether the agent has m1.
  const other = await f.connect({ reconnect: true }, awake);
  expect(f.got.slice(2)).toEqual([["Shorter", "m2", true]]);
  await other.steered("m2", { ok: true });
  expect((await f.shows(awake)).slice(-3)).toEqual([
    "> No tables",
    "The agent may not have your last message. Check before you send it again.",
    "> Shorter",
  ]);
  expect(f.sql.exec("SELECT id FROM bridge_waiting")).toEqual([]);
});
