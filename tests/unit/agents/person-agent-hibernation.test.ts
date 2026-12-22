// WebSocket hibernation for PersonAgent (worker/objects/person-agent.ts, agents/person/sessions.ts):
// panel and bridge WebSockets stay open across DO hibernation, bridge sessions and explicit picks rehydrate
// from SQLite reconciled against live sockets, stale rows from hard restarts are pruned, and SSE keeps working.

import { expect, test } from "bun:test";
import * as Redacted from "effect/Redacted";
import { PersonAgents } from "../../../agents/person/sessions.ts";
import type { AgentSockets, BridgeInfo, BridgeSocketEntry, PanelSocketEntry } from "../../../agents/person/sockets.ts";
import { useAssets } from "../../../server/pages/index.ts";
import type { Platform } from "../../../server/platform.ts";
import { localChoice } from "../../../contracts/bridge/protocol.ts";
import { PING, PONG } from "../../../contracts/room/socket.ts";
import { objectSql } from "../../helpers/memory-sql.ts";
import { until } from "../../helpers/until.ts";

const script = {
  own: {},
  server: { anthropic: Redacted.make("sk-ant-test") },
  mode: "server" as const,
  off: [],
  model: "script" as const,
  effort: "medium" as const,
};

function makePlatform(opts: { enabled?: boolean; docCalls?: string[] } = {}): Platform {
  return {
    agentSettings: async () => (opts.enabled === false ? { missing: "no key" } : script),
    directory: {
      route: async (id: string) => ({ id, owner: "ada", test: false }),
      openAs: async (_who: unknown, _owner: string, id: string) => ({ doc: { id, owner: "ada", test: false }, role: "editor" }),
      users: { isAdmin: async () => false, actsAsAdmin: async () => false },
      config: { get: async () => null },
      activity: { serverTokens: async () => 0, add: async () => {} },
    },
    docs: {
      fetch: async (doc: { id: string }, req: Request) => {
        opts.docCalls?.push(`${doc.id}:${new URL(req.url).pathname}`);
        return new Response("ok");
      },
    },
  } as unknown as Platform;
}

/** Simulated DO hibernatable WebSocket pool shared across PersonAgents instances (sleep -> wake). */
function socketPool() {
  const panels = new Set<PanelSocketEntry>();
  const bridges = new Map<string, BridgeSocketEntry>();
  const sockets: AgentSockets = {
    panels: () => [...panels],
    bridges: () => [...bridges.values()],
  };
  return {
    sockets,
    addPanel(agents: PersonAgents, url: string, login = "ada") {
      const received: Record<string, unknown>[] = [];
      const att = agents.panelAttachment(new Request(url, { headers: { "x-erga-login": login } }));
      const entry: PanelSocketEntry = { ...att, send: (text) => received.push(JSON.parse(text) as Record<string, unknown>) };
      panels.add(entry);
      return { entry, received, close: () => panels.delete(entry) };
    },
    addBridge(info: BridgeInfo) {
      const sockId = crypto.randomUUID();
      const sent: string[] = [];
      let closed = false;
      const entry: BridgeSocketEntry = {
        sockId,
        info,
        send: (text) => {
          if (closed) throw new Error("socket closed");
          sent.push(text);
        },
        close: () => {
          closed = true;
          bridges.delete(sockId);
        },
      };
      bridges.set(sockId, entry);
      return {
        entry,
        sent,
        json: () => sent.filter((s) => s.startsWith("{")).map((s) => JSON.parse(s) as Record<string, unknown>),
        isClosed: () => closed,
        drop: () => bridges.delete(sockId),
      };
    },
    clearBridges: () => bridges.clear(),
  };
}

test("hibernated panel WebSocket receives embedded agent events after DO wake without reconnecting", async () => {
  const sql = objectSql();
  const pool = socketPool();
  const platform = makePlatform({ enabled: true });

  // Instance 1 accepts the panel socket, then hibernates (instance discarded).
  const beforeSleep = new PersonAgents({ sql, platform, sockets: pool.sockets });
  const panel = pool.addPanel(beforeSleep, "https://erga.example/api/agent/events?doc=doc1", "ada");

  // Instance 2 wakes on agentPrompt with only SQLite + hibernated sockets.
  const afterWake = new PersonAgents({ sql, platform, sockets: pool.sockets });
  expect(await afterWake.agentPrompt("ada", "https://erga.example", `@script [{"text":"Woke cleanly."}]`, null, [], "doc1", "Ada")).toEqual(
    {
      ok: true,
    }
  );

  await until(() => panel.received.some((m) => m.type == "agent" && (m.ev as { t?: string; delta?: string })?.delta == "Woke cleanly."));
  await until(async () => !(await afterWake.conversation("ada", "doc1")).busy);
  panel.close();
});

test("bridge sessions, explicit picks, prompt/event relay, approval, model switch, and close survive hibernation", async () => {
  const sql = objectSql();
  const pool = socketPool();
  const docCalls: string[] = [];
  const platform = makePlatform({ enabled: true, docCalls });
  const info: BridgeInfo = { login: "ada", grantId: "g1", label: "Erga Bridge", onlyDoc: null, origin: "https://erga.example" };

  // Instance 1: connect panel sockets + bridge socket, bind doc1 & doc2, switch doc2 to embedded model.
  const inst1 = new PersonAgents({ sql, platform, sockets: pool.sockets });
  const panel1 = pool.addPanel(inst1, "https://erga.example/api/agent/events?doc=doc1", "ada");
  const panel2 = pool.addPanel(inst1, "https://erga.example/api/agent/events?doc=doc2", "ada");
  const br = pool.addBridge(info);

  await inst1.bridgeMessage(
    br.entry,
    JSON.stringify({ type: "hello", id: "agy-1", agent: "antigravity", label: "Antigravity", version: "dev" })
  );
  await inst1.bridgeMessage(br.entry, JSON.stringify({ type: "bind", doc: "doc1", label: "Agy (doc1)", sessionId: "sess-1" }));
  await inst1.bridgeMessage(br.entry, JSON.stringify({ type: "bind", doc: "doc2", label: "Agy (doc2)", sessionId: "sess-2" }));
  // Switch doc2 back to embedded (persisted in bridge_picks).
  await inst1.agentState("ada", "doc2", "https://erga.example", "Ada");
  const sw = await inst1.agentControl("ada", "doc2", "model", "sonnet");
  expect(sw.ok).toBe(true);

  panel1.received.length = 0;
  panel2.received.length = 0;
  br.sent.length = 0;

  // Simulate DO hibernation: drop inst1 completely, create inst2 with same SQLite + same live hibernated sockets.
  const inst2 = new PersonAgents({ sql, platform, sockets: pool.sockets });

  // Defensive PING/PONG still works on wake if a frame reaches bridgeMessage.
  await inst2.bridgeMessage(br.entry, PING);
  expect(br.sent.at(-1)).toBe(PONG);

  // doc1 still sees local bridge; doc2 preserves explicit embedded pick.
  const st1 = await inst2.agentState("ada", "doc1", "https://erga.example", "Ada");
  expect(st1.enabled).toBe(true);
  if (st1.enabled) {
    expect(st1.choice).toBe(localChoice("agy-1"));
    expect(st1.thread).toBe("local:agy-1:sess-1");
  }
  const st2 = await inst2.agentState("ada", "doc2", "https://erga.example", "Ada");
  expect(st2.enabled).toBe(true);
  if (st2.enabled) {
    expect(st2.thread).toBe("embedded");
    expect(st2.models.some((m) => m.id == localChoice("agy-1"))).toBe(true);
  }

  // Prompt & approval route straight down the hibernated bridge socket; streamed events reach the hibernated panel.
  expect(await inst2.agentPrompt("ada", "https://erga.example", "Hello after sleep", null, [], "doc1", "Ada", "m-wake")).toEqual({
    ok: true,
  });
  expect(br.json().some((m) => m.type == "prompt" && m.doc == "doc1" && m.text == "Hello after sleep")).toBe(true);

  await inst2.bridgeMessage(br.entry, JSON.stringify({ type: "event", doc: "doc1", ev: { t: "text", delta: "Still alive!" } }));
  expect(panel1.received.some((m) => m.type == "agent" && m.thread == "local:agy-1:sess-1")).toBe(true);
  // Each line of a connected agent's thread has the server's time, the person's message too: the panel hears it, and
  // the thread keeps it.
  const heard = panel1.received
    .filter((m) => m.type == "agent" && m.thread == "local:agy-1:sess-1")
    .map((m) => m.ev as { t: string; text?: string; delta?: string; at?: number });
  expect(heard.filter((ev) => ev.t == "user" || ev.t == "text").map((ev) => [ev.text ?? ev.delta, typeof ev.at])).toEqual([
    ["Hello after sleep", "number"],
    ["Still alive!", "number"],
  ]);
  await inst2.bridgeMessage(
    br.entry,
    JSON.stringify({ type: "event", doc: "doc1", ev: { t: "tool", id: "c1", name: "Read", path: "a.txt", status: "running" } })
  );
  await inst2.bridgeMessage(
    br.entry,
    JSON.stringify({ type: "event", doc: "doc1", ev: { t: "tool", id: "c1", name: "Read", path: "a.txt", status: "done" } })
  );
  const kept = (await new PersonAgents({ sql, platform, sockets: pool.sockets }).conversation("ada", "doc1")).items as {
    kind: string;
    at?: number;
    end?: number;
  }[];
  expect(kept.map((i) => [i.kind, typeof i.at, typeof i.end])).toEqual([
    ["user", "number", "undefined"],
    ["assistant", "number", "undefined"],
    ["tool", "number", "number"],
  ]);

  expect(await inst2.agentControl("ada", "doc1", "approve", "call-wake", "allow")).toEqual({ ok: true });
  expect(br.json().some((m) => m.type == "answer" && m.id == "call-wake" && m.approve == true && m.choice == "allow")).toBe(true);

  await inst2.bridgeMessage(br.entry, JSON.stringify({ type: "turn_done", doc: "doc1" }));
  expect(docCalls).toEqual(["doc1:/api/turn-done"]);

  // Switching to an embedded model on a freshly woken instance lazily initializes the session.
  const inst3 = new PersonAgents({ sql, platform, sockets: pool.sockets });
  const switched = await inst3.agentControl("ada", "doc1", "model", "sonnet");
  expect(switched.ok).toBe(true);
  expect(switched).toMatchObject({ thread: "embedded" });

  // Closing the hibernated bridge socket wakes & notifies panels cleanly using the stored origin.
  panel1.received.length = 0;
  br.drop();
  await inst3.bridgeClosed(br.entry.sockId);
  expect(panel1.received.some((m) => m.type == "model" && m.thread == "embedded")).toBe(true);
  const afterClose = await inst3.agentState("ada", "doc1", "https://erga.example", "Ada");
  expect(afterClose.enabled).toBe(true);
  if (afterClose.enabled) expect(afterClose.models.some((m) => m.id == localChoice("agy-1"))).toBe(false);
});

test("hard restart with no live sockets prunes stale SQLite rows, retains disconnected state, and restores thread on reconnect", async () => {
  const sql = objectSql();
  const pool = socketPool();
  const platform = makePlatform({ enabled: true });
  const info: BridgeInfo = { login: "ada", grantId: "g1", label: "Erga Bridge", onlyDoc: null, origin: "https://erga.example" };

  const inst1 = new PersonAgents({ sql, platform, sockets: pool.sockets });
  const br = pool.addBridge(info);
  await inst1.bridgeMessage(
    br.entry,
    JSON.stringify({ type: "hello", id: "agy-stale", agent: "antigravity", label: "Antigravity", doc: "doc1" })
  );
  await inst1.bridgeMessage(br.entry, JSON.stringify({ type: "bind", doc: "doc2", label: "Antigravity (doc2)" }));
  // Explicitly switch doc2 to embedded before restart.
  expect((await inst1.agentControl("ada", "doc2", "model", "sonnet")).ok).toBe(true);
  const before = await inst1.agentState("ada", "doc1", "https://erga.example", "Ada");
  expect(before.enabled).toBe(true);
  const originalThread = before.enabled ? before.thread : "";
  expect(sql.exec<{ sock_id: string }>("SELECT sock_id FROM bridge_sessions").length).toBe(1);

  // Deploy drops all live WebSockets without invoking webSocketClose.
  pool.clearBridges();

  // Instance 2 wakes: stale socket row is pruned, doc1 retains disconnected state without auto-switching, doc2 stays embedded.
  const inst2 = new PersonAgents({ sql, platform, sockets: pool.sockets });
  const st1 = await inst2.agentState("ada", "doc1", "https://erga.example", "Ada");
  expect(st1.enabled).toBe(true);
  if (st1.enabled) {
    expect(st1.choice).toBe(localChoice("agy-stale"));
    expect(st1.thread).toBe(originalThread);
    expect("disconnected" in st1 && st1.disconnected).toBe(true);
  }
  const st2 = await inst2.agentState("ada", "doc2", "https://erga.example", "Ada");
  expect(st2.enabled).toBe(true);
  if (st2.enabled) {
    expect(st2.thread).toBe("embedded");
    expect("disconnected" in st2 && st2.disconnected).toBeFalsy();
  }
  expect(sql.exec<{ sock_id: string }>("SELECT sock_id FROM bridge_sessions")).toEqual([]);

  // Disconnected state survives another hibernation, and reconnecting restores the exact thread.
  const inst3 = new PersonAgents({ sql, platform, sockets: pool.sockets });
  const stillDisc = await inst3.agentState("ada", "doc1", "https://erga.example", "Ada");
  expect(stillDisc.enabled && "disconnected" in stillDisc && stillDisc.disconnected).toBe(true);
  const reBr = pool.addBridge(info);
  await inst3.bridgeMessage(
    reBr.entry,
    JSON.stringify({ type: "hello", id: "agy-stale", agent: "antigravity", label: "Antigravity", doc: "doc1", reconnect: true })
  );
  const resumed = await inst3.agentState("ada", "doc1", "https://erga.example", "Ada");
  expect(resumed.enabled).toBe(true);
  if (resumed.enabled) {
    expect(resumed.thread).toBe(originalThread);
    expect("disconnected" in resumed && resumed.disconnected).toBeFalsy();
  }
});

test("replacement bridge socket across hibernation closes the old socket without dropping the new one", async () => {
  const sql = objectSql();
  const pool = socketPool();
  const platform = makePlatform({ enabled: false });
  const info: BridgeInfo = { login: "ada", grantId: "g1", label: "Erga Bridge", onlyDoc: null, origin: "https://erga.example" };

  const inst1 = new PersonAgents({ sql, platform, sockets: pool.sockets });
  const oldBr = pool.addBridge(info);
  await inst1.bridgeMessage(
    oldBr.entry,
    JSON.stringify({ type: "hello", id: "agy-1", agent: "antigravity", label: "Antigravity", doc: "doc1" })
  );

  // Wake in inst2, a fresh socket connects with the same bridge id before oldBr closes.
  const inst2 = new PersonAgents({ sql, platform, sockets: pool.sockets });
  const newBr = pool.addBridge(info);
  await inst2.bridgeMessage(
    newBr.entry,
    JSON.stringify({ type: "hello", id: "agy-1", agent: "antigravity", label: "Antigravity", doc: "doc1", reconnect: true })
  );
  expect(oldBr.isClosed()).toBe(true);

  // Late webSocketClose for oldBr must NOT disconnect newBr.
  await inst2.bridgeClosed(oldBr.entry.sockId);
  expect(await inst2.agentPrompt("ada", "https://erga.example", "Still connected", null, [], "doc1", "Ada")).toEqual({ ok: true });
  expect(newBr.json().some((m) => m.type == "prompt" && m.text == "Still connected")).toBe(true);
});

test("evict closes hibernated bridge and panel sockets and tracks open rooms by grant or person", async () => {
  const sql = objectSql();
  const pool = socketPool();
  const platform = makePlatform({ enabled: false });
  const g1: BridgeInfo = { login: "ada", grantId: "g1", label: "Bridge 1", onlyDoc: null, origin: "https://erga.example" };
  const g2: BridgeInfo = { login: "ada", grantId: "g2", label: "Bridge 2", onlyDoc: null, origin: "https://erga.example" };

  // Instance 1: connect two bridge sockets (g1 sent hello, g2 still pre-hello) + track open rooms.
  const inst1 = new PersonAgents({ sql, platform, sockets: pool.sockets });
  const br1 = pool.addBridge(g1);
  const br2 = pool.addBridge(g2);
  let panelClosed = false;
  const panelAtt = inst1.panelAttachment(
    new Request("https://erga.example/api/agent/events?doc=doc1", { headers: { "x-erga-login": "ada" } })
  );
  const rawPanel = { ...panelAtt, send: () => {}, close: () => void (panelClosed = true) };
  const customSockets: AgentSockets = {
    panels: () => [rawPanel],
    bridges: () => [...pool.sockets.bridges()],
  };
  await inst1.bridgeMessage(br1.entry, JSON.stringify({ type: "hello", id: "b1", agent: "claude", label: "B1", doc: "doc1" }));
  inst1.trackRoom("ada", "doc1", "g1");
  inst1.trackRoom("ada", "doc2", "g2");
  inst1.trackRoom("ada", "doc3", null);

  // Simulate hibernation: fresh instance wakes on evict("ada", "g1").
  const inst2 = new PersonAgents({ sql, platform, sockets: customSockets });
  expect(await inst2.evict("ada", "g1")).toBe(1);
  expect(br1.isClosed()).toBe(true);
  expect(br2.isClosed()).toBe(false);
  expect(panelClosed).toBe(false);
  expect(inst2.openRooms("ada", "g1")).toEqual(["doc1"]);
  inst2.clearRooms("ada", ["doc1"], "g1");
  expect(inst2.openRooms("ada", "g1")).toEqual([]);

  // Person removal: evict("ada") closes remaining pre-hello hibernated bridge socket AND panel socket AND lists all remaining rooms.
  expect(await inst2.evict("ada")).toBe(1);
  expect(br2.isClosed()).toBe(true);
  expect(panelClosed).toBe(true);
  expect(inst2.openRooms("ada").sort()).toEqual(["doc2", "doc3"]);
});

test("rapid streamed bridge deltas stay in exact FIFO order under shuffled D1 delays, and push evict during in-flight auth never resurrects a bridge", async () => {
  const sql = objectSql();
  const pool = socketPool();
  const pending: (() => void)[] = [];
  let grantLive = true;
  let d1Calls = 0;
  const defer = <T>(val: () => T) =>
    new Promise<T>((resolve) => {
      d1Calls++;
      pending.push(() => resolve(val()));
    });
  let seed = 0x51a7_c0de;
  const nextRand = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed;
  };
  const drainUntil = async <T>(p: Promise<T>): Promise<T> => {
    let done = false;
    const tracked = p.finally(() => {
      done = true;
    });
    while (!done) {
      if (pending.length > 0) {
        const batch = pending.splice(0);
        for (let i = batch.length - 1; i > 0; i--) {
          const j = nextRand() % (i + 1);
          [batch[i], batch[j]] = [batch[j]!, batch[i]!];
        }
        for (const fn of batch) fn();
      }
      await Promise.resolve();
    }
    return tracked;
  };

  const base = makePlatform({ enabled: true });
  const platform = {
    ...base,
    directory: { ...base.directory, users: { ...base.directory.users, allowed: () => defer(() => true) } },
    grants: { live: () => defer(() => grantLive) },
  } as unknown as Platform;

  const info: BridgeInfo = { login: "ada", grantId: "g1", label: "Erga Bridge", onlyDoc: null, origin: "https://erga.example" };
  const inst1 = new PersonAgents({ sql, platform, sockets: pool.sockets });
  const br = pool.addBridge(info);
  await drainUntil(
    inst1.bridgeMessage(br.entry, JSON.stringify({ type: "hello", id: "b1", agent: "claude", label: "Bridge 1", doc: "doc1" }))
  );

  // Cold wake after hibernation: 35 rapid text deltas arrive concurrently while the first frame awaits D1.
  const inst2 = new PersonAgents({ sql, platform, sockets: pool.sockets });
  const panel = pool.addPanel(inst2, "https://erga.example/api/agent/events?doc=doc1", "ada");
  d1Calls = 0;
  const expected =
    "It means Erga runs its own sign-in, Cloudflare doing what each layer is for, and who can see what is set by the server's access settings.";
  const chunks = expected.match(/.{1,4}/g)!;
  expect(chunks.length).toBeGreaterThan(30);
  await drainUntil(
    Promise.all(
      chunks.map((delta) => inst2.bridgeMessage(br.entry, JSON.stringify({ type: "event", doc: "doc1", ev: { t: "text", delta } })))
    )
  );

  const panelText = panel.received
    .filter((m) => m.type == "agent" && (m.ev as { t?: string })?.t == "text")
    .map((m) => (m.ev as { delta?: string }).delta ?? "")
    .join("");
  const savedText = (await inst2.conversation("ada", "doc1")).items
    .filter((i): i is { kind: "assistant"; text: string } => i.kind == "assistant")
    .map((i) => i.text)
    .join("");
  expect(panelText).toBe(expected);
  expect(savedText).toBe(expected);
  expect(d1Calls).toBe(2);

  // Revocation via bridgeAllowed=false drops all queued frames behind it.
  grantLive = false;
  const inst3 = new PersonAgents({ sql, platform, sockets: pool.sockets });
  panel.received.length = 0;
  await drainUntil(
    Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        inst3.bridgeMessage(br.entry, JSON.stringify({ type: "event", doc: "doc1", ev: { t: "text", delta: `LEAK_${i}` } }))
      )
    )
  );
  expect(br.isClosed()).toBe(true);
  expect(panel.received.filter((m) => m.type == "agent")).toEqual([]);

  // Push evict() while pre-hello bridgeAllowed() is in flight (pre-revoke read resolving `true`) must NOT clobber -1 or register the bridge.
  grantLive = true;
  const br2 = pool.addBridge({ ...info, grantId: "g2" });
  const hello2 = inst3.bridgeMessage(
    br2.entry,
    JSON.stringify({ type: "hello", id: "b2", agent: "claude", label: "Bridge 2", doc: "doc1" })
  );
  const queuedEvent = inst3.bridgeMessage(
    br2.entry,
    JSON.stringify({ type: "event", doc: "doc1", ev: { t: "text", delta: "MUST_NOT_LEAK" } })
  );
  while (pending.length === 0) await Promise.resolve();
  const inflightGrantLive = pending.splice(0);
  expect(inflightGrantLive.length).toBe(1);

  expect(await inst3.evict("ada", "g2")).toBe(1);
  expect(br2.isClosed()).toBe(true);

  for (const fn of inflightGrantLive) fn();
  await drainUntil(Promise.all([hello2, queuedEvent]));
  const st = await inst3.agentState("ada", "doc1", "https://erga.example");
  expect(st.enabled && st.models.some((m) => m.id == localChoice("b2") && !m.disconnected)).toBe(false);
  expect(panel.received.filter((m) => m.type == "agent")).toEqual([]);
});

test("cold Cloudflare/AWS PersonAgent DO isolate loads manifest.json and sends update offer on outdated bridge hello", async () => {
  const sql = objectSql();
  const pool = socketPool();
  let manifestFetches = 0;
  const manifest = {
    files: { "agent.js": "/_erga/person-agent-test.js" },
    deps: {},
    frame: [],
    integrity: {},
    fonts: { css: "", preload: "" },
    bridge: { file: "/_erga/bridge-0793fe4016.js", version: "0793fe4016", sha256: "a8bc3592", size: 744438 },
  };
  const platform = {
    ...makePlatform(),
    deploy: { version: "9624f7cf6ae8", domains: [], app: null, deployer: null },
    assets: async (req: Request) => {
      const path = new URL(req.url).pathname;
      if (path == "/manifest.json") {
        manifestFetches++;
        return Response.json(manifest);
      }
      return new Response("Not found", { status: 404 });
    },
  } as unknown as Platform;

  try {
    // Fresh DO isolate: server/app.ts never ran loadAssets in this isolate.
    useAssets(null);
    const inst1 = new PersonAgents({ sql, platform, sockets: pool.sockets });
    const oldBridge = pool.addBridge({
      login: "ada",
      grantId: "g-old",
      label: "Erga Bridge",
      onlyDoc: null,
      origin: "https://erga.example.com",
    });
    await inst1.bridgeMessage(
      oldBridge.entry,
      JSON.stringify({
        type: "hello",
        id: "claude-old",
        agent: "claude-code",
        label: "Claude Code",
        version: "071772fb84",
        doc: "doc1",
      })
    );
    expect(oldBridge.json()).toEqual([{ type: "update", version: "0793fe4016", sha256: "a8bc3592" }]);
    expect(manifestFetches).toBe(1);

    // Current and dev bridges get no update offer, and deployed isolate does not re-fetch manifest.json.
    const curBridge = pool.addBridge({
      login: "ada",
      grantId: "g-cur",
      label: "Erga Bridge",
      onlyDoc: null,
      origin: "https://erga.example.com",
    });
    await inst1.bridgeMessage(
      curBridge.entry,
      JSON.stringify({
        type: "hello",
        id: "claude-cur",
        agent: "claude-code",
        label: "Claude Code",
        version: "0793fe4016",
        doc: "doc1",
      })
    );
    const devBridge = pool.addBridge({
      login: "ada",
      grantId: "g-dev",
      label: "Erga Bridge",
      onlyDoc: null,
      origin: "https://erga.example.com",
    });
    await inst1.bridgeMessage(
      devBridge.entry,
      JSON.stringify({
        type: "hello",
        id: "claude-dev",
        agent: "claude-code",
        label: "Claude Code",
        version: "dev",
        doc: "doc1",
      })
    );
    expect(curBridge.json()).toEqual([]);
    expect(devBridge.json()).toEqual([]);
    expect(manifestFetches).toBe(1);

    // Simulate DO hibernation / eviction into a fresh isolate: manifest resets to null, reconnecting bridge still gets update offer.
    useAssets(null);
    const inst2 = new PersonAgents({ sql, platform, sockets: pool.sockets });
    const reBridge = pool.addBridge({
      login: "ada",
      grantId: "g-re",
      label: "Erga Bridge",
      onlyDoc: null,
      origin: "https://erga.example.com",
    });
    await inst2.bridgeMessage(
      reBridge.entry,
      JSON.stringify({
        type: "hello",
        id: "claude-re",
        agent: "claude-code",
        label: "Claude Code",
        version: "071772fb84",
        reconnect: true,
        doc: "doc1",
      })
    );
    expect(reBridge.json()).toEqual([{ type: "update", version: "0793fe4016", sha256: "a8bc3592" }]);
    expect(manifestFetches).toBe(2);
  } finally {
    useAssets(null);
  }
});

test("switching to an external service without a built-in key leaves the connected session selectable", async () => {
  const pool = socketPool(),
    origin = "https://erga.example";
  const agents = new PersonAgents({ sql: objectSql(), platform: makePlatform({ enabled: false }), sockets: pool.sockets });
  const { entry } = pool.addBridge({ login: "ada", grantId: "g1", label: "Erga Bridge", onlyDoc: null, origin });
  await agents.bridgeMessage(entry, JSON.stringify({ type: "hello", id: "desk", agent: "codex", label: "Codex", version: "dev" }));
  await agents.bridgeMessage(entry, JSON.stringify({ type: "bind", doc: "doc1", label: "Agent pane", sessionId: "one" }));
  const state = () => agents.agentState("ada", "doc1", origin);
  const local = localChoice("desk");
  expect(await state()).toMatchObject({ choice: local });
  expect((await agents.agentControl("ada", "doc1", "model", "embedded")).ok).toBe(true);
  expect(await state()).toMatchObject({ models: [{ id: local, label: "Agent pane" }] });
  expect((await agents.agentControl("ada", "doc1", "model", local)).ok).toBe(true);
  expect(await state()).toMatchObject({ choice: local });
});
