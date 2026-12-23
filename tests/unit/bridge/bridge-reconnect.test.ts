// Regression tests for bridge reset + WebSocket reconnect history preservation,
// mid-disconnect event buffering, and ACP turns with mid-turn notifications.

import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bridgeStep, EMPTY_BRIDGES, selected } from "../../../agents/person/bridge.ts";
import { TestAgents } from "../../helpers/person-agents.ts";
import { BRIDGE_UPDATING } from "../../../contracts/bridge/protocol.ts";
import { ErgaBridgeClient } from "../../../bridge/core/bridge-client.ts";
import { createAcpDriver } from "../../../bridge/drivers/acp.ts";
import type { DriverEvent } from "../../../bridge/drivers/stdio.ts";
import { flushTurns, withControlledTimers, withVirtualWebSocket } from "../../../dev/oracles/bridge/helpers.ts";
import { objectSql as sqliteChat } from "../../helpers/memory-sql.ts";
import { fakePlatform } from "../../helpers/platform.ts";
import { until } from "../../helpers/until.ts";

test("bridgeStep preserves the reset thread on reconnect even when hello/bind carries a different sessionId or threadId", () => {
  const base = {
    id: "claude-local",
    agent: "claude-code",
    label: "Claude Code",
    version: "v1",
    grantId: "g1",
    onlyDoc: null,
    cwd: "/repo",
  };
  let st = bridgeStep(EMPTY_BRIDGES, {
    on: "connect",
    fallbackThreadId: "fb-0",
    bridge: { ...base, doc: "doc1", sessionId: "sess-old", threadId: "sess-old", connectedAt: 1 },
  }).state;
  st = bridgeStep(st, {
    on: "bind",
    id: "claude-local",
    doc: "doc1",
    sessionId: "sess-old",
    threadId: "sess-old",
    fallbackThreadId: "fb-1",
  }).state;
  expect(selected(st, "doc1").thread).toBe("local:claude-local:sess-old");

  // User clicks New Conversation: server rotates doc1's thread to srv-reset-1.
  st = bridgeStep(st, { on: "reset", id: "claude-local", doc: "doc1", nextThreadId: "srv-reset-1" }).state;
  expect(selected(st, "doc1").thread).toBe("local:claude-local:srv-reset-1");

  // Transient WS drop followed by reconnect carrying stale sess-old (older bridge) or new ACP sess-fresh (divergent).
  st = bridgeStep(st, { on: "disconnect", id: "claude-local", now: 10 }).state;
  st = bridgeStep(st, {
    on: "connect",
    fallbackThreadId: "fb-2",
    reconnect: true,
    bridge: { ...base, doc: "doc1", sessionId: "sess-old", threadId: "sess-old", connectedAt: 11 },
  }).state;
  expect(selected(st, "doc1")).toMatchObject({ on: "connected", thread: "local:claude-local:srv-reset-1" });

  st = bridgeStep(st, {
    on: "bind",
    id: "claude-local",
    doc: "doc1",
    sessionId: "sess-fresh",
    threadId: "sess-fresh",
    fallbackThreadId: "fb-3",
    reconnect: true,
  }).state;
  expect(selected(st, "doc1").thread).toBe("local:claude-local:srv-reset-1");

  // On a fresh (non-reconnect) bind with an explicit threadId (e.g. attached session after reset whose sessionId
  // stayed unchanged), threadId takes precedence over sessionId.
  st = bridgeStep(st, {
    on: "bind",
    id: "claude-local",
    doc: "doc1",
    sessionId: "sess-fresh",
    threadId: "attached-thread-2",
    fallbackThreadId: "fb-4",
  }).state;
  expect(selected(st, "doc1").thread).toBe("local:claude-local:attached-thread-2");
});

test("a global bridge whose last bound document is unbound serves every document again, as after a reconnect", () => {
  const bridge = { id: "g", agent: "claude-code", label: "Global", version: "v1", grantId: "g1", onlyDoc: null, cwd: null };
  const hello = (reconnect: boolean) =>
    ({ on: "connect", fallbackThreadId: "fb", reconnect, bridge: { ...bridge, sessionId: "sess", connectedAt: 1 } }) as const;
  let st = bridgeStep(EMPTY_BRIDGES, hello(false)).state;
  st = bridgeStep(st, { on: "bind", id: "g", doc: "docA", sessionId: "sess-a", fallbackThreadId: "fb-a" }).state;
  expect(selected(st, "docB").on).not.toBe("connected");
  st = bridgeStep(st, { on: "unbind", id: "g", doc: "docA", now: 2 }).state;
  expect(selected(st, "docB").thread).toBe("local:g:sess");
  st = bridgeStep(bridgeStep(st, { on: "disconnect", id: "g", now: 3 }).state, hello(true)).state;
  expect(selected(st, "docB")).toMatchObject({ on: "connected", thread: "local:g:sess" });
});

test("PersonAgents preserves thread history and in-flight reply across reset + mid-turn WS reconnect", async () => {
  const platform = fakePlatform({
    agentSettings: async () => ({ missing: "no API keys configured" }),
    directory: { route: async (id: string) => ({ id, owner: "ada", test: false }), users: { isAdmin: async () => false } },
  });
  const agents = new TestAgents({ sql: sqliteChat(), platform });
  const origin = "http://localhost:4400";
  const info = { login: "ada", grantId: "g1", label: "Erga Bridge", onlyDoc: null, origin };

  const panelMsgs: Record<string, unknown>[] = [];
  const leave = agents.join(new Request(`${origin}/api/agent/events?doc=doc1`, { headers: { "x-erga-login": "ada" } }), (text) =>
    panelMsgs.push(JSON.parse(text) as Record<string, unknown>)
  );
  const toBridge: Record<string, unknown>[] = [];
  const sock1 = agents.joinBridge(
    info,
    (text) => toBridge.push(JSON.parse(text) as Record<string, unknown>),
    () => {}
  );

  try {
    await sock1.message(
      JSON.stringify({
        type: "hello",
        id: "cc-1",
        agent: "claude-code",
        label: "Claude Code",
        doc: "doc1",
        sessionId: "sess-1",
        threadId: "sess-1",
      })
    );
    await sock1.message(JSON.stringify({ type: "bind", doc: "doc1", sessionId: "sess-1", threadId: "sess-1" }));

    // 1. User clicks New Conversation -> server rotates thread and sends threadId in reset frame.
    await agents.clearConversation("ada", "doc1");
    const resetFrame = toBridge.find((m) => m.type == "reset") as { type: string; doc: string | null; threadId?: string } | undefined;
    expect(resetFrame?.type).toBe("reset");
    expect(resetFrame?.doc).toBe("doc1");
    expect(typeof resetFrame?.threadId).toBe("string");
    const resetThreadId = resetFrame!.threadId!;
    const expectedThreadKey = `local:cc-1:${resetThreadId}`;

    // 2. Fifteen prior exchanges land on the reset thread.
    for (let i = 0; i < 15; i++) {
      expect(await agents.agentPrompt("ada", origin, `Question ${i}`, null, [], "doc1", "Ada", `q-${i}`)).toEqual({ ok: true });
      await sock1.message(JSON.stringify({ type: "event", doc: "doc1", ev: { t: "text", delta: `Answer ${i}` } }));
      await sock1.message(JSON.stringify({ type: "event", doc: "doc1", ev: { t: "busy", busy: false } }));
    }

    // 3. Turn 16: short text, tool call, then mid-turn WS drop & reconnect right as the final answer streams.
    expect(
      await agents.agentPrompt(
        "ada",
        origin,
        "Any reason we didn't use an alb? Which approach is simpler and more easily auditable",
        null,
        [],
        "doc1",
        "Ada",
        "q-alb"
      )
    ).toEqual({ ok: true });
    await sock1.message(
      JSON.stringify({ type: "event", doc: "doc1", ev: { t: "text", delta: "Answering your load balancer question now." } })
    );
    await sock1.message(
      JSON.stringify({ type: "event", doc: "doc1", ev: { t: "tool", id: "tool-1", name: "Bash", path: "update", status: "running" } })
    );
    await sock1.message(
      JSON.stringify({ type: "event", doc: "doc1", ev: { t: "tool", id: "tool-1", name: "Bash", path: "update", status: "done" } })
    );
    await sock1.message(JSON.stringify({ type: "event", doc: "doc1", ev: { t: "text", delta: "We dropped the load balancer because " } }));

    // Mid-turn WS drop!
    panelMsgs.length = 0;
    await sock1.close();

    // Bridge reconnects with reconnect: true (even with stale sess-1 or new ACP sess-2).
    const sock2 = agents.joinBridge(
      info,
      () => {},
      () => {}
    );
    await sock2.message(
      JSON.stringify({
        type: "hello",
        id: "cc-1",
        agent: "claude-code",
        label: "Claude Code",
        doc: "doc1",
        sessionId: "sess-1",
        threadId: "sess-1",
        reconnect: true,
      })
    );
    await sock2.message(
      JSON.stringify({
        type: "bind",
        doc: "doc1",
        sessionId: "sess-2",
        threadId: "sess-2",
        reconnect: true,
      })
    );

    // Rest of ALB answer finishes + autonomous background-task reply arrives with no user message.
    await sock2.message(
      JSON.stringify({ type: "event", doc: "doc1", ev: { t: "text", delta: "its built-in sign-in only handles browser sessions." } })
    );
    await sock2.message(JSON.stringify({ type: "event", doc: "doc1", ev: { t: "busy", busy: false } }));
    await sock2.message(JSON.stringify({ type: "event", doc: "doc1", ev: { t: "text", delta: "The review note is ready." } }));

    const st = await agents.agentState("ada", "doc1", origin, "Ada");
    expect(st.enabled).toBe(true);
    if (st.enabled) {
      expect(st.thread).toBe(expectedThreadKey);
      const userTexts = st.log.items.filter((x) => x.kind == "user").map((x) => x.text);
      const assistantTexts = st.log.items.filter((x) => x.kind == "assistant").map((x) => x.text);
      expect(userTexts[0]).toBe("Question 0");
      expect(userTexts.at(-1)).toBe("Any reason we didn't use an alb? Which approach is simpler and more easily auditable");
      expect(userTexts.length).toBe(16);
      expect(assistantTexts.some((t) => t.includes("We dropped the load balancer because its built-in sign-in"))).toBe(true);
      expect(assistantTexts.some((t) => t.includes("The review note is ready."))).toBe(true);
    }
    // Panel never received a thread switch to an empty log on reconnect.
    const emptySwitch = panelMsgs.find(
      (m) => m.type == "model" && m.thread != expectedThreadKey && ((m.log as { items?: unknown[] } | undefined)?.items?.length ?? 0) == 0
    );
    expect(emptySwitch).toBeUndefined();
    await sock2.close();
  } finally {
    leave();
  }
});

test("ErgaBridgeClient buffers and coalesces mid-turn events across a transient WS drop and restores busy on reconnect", async () => {
  await withControlledTimers(async (timers) => {
    await withVirtualWebSocket(
      {
        onConnect: (ws) => queueMicrotask(() => ws.serverOpen()),
      },
      async (hub) => {
        const client = new ErgaBridgeClient({
          origin: "https://erga.example.com",
          id: "cc-buf",
          agent: "claude-code",
          label: "Claude Code",
          doc: "doc1",
          sessionId: "s1",
          threadId: "t1",
          token: async () => "tok",
          onMessage: () => {},
        });
        try {
          // Before first connect, sendEvent does not queue and returns false.
          expect(client.sendEvent("doc1", { t: "text", delta: "before-start" })).toBe(false);

          await client.start();
          client.bind("doc1", { sessionId: "s1", threadId: "t1" });
          expect(client.sendEvent("doc1", { t: "busy", busy: true })).toBe(true);
          expect(client.sendEvent("doc1", { t: "text", delta: "Short intro." })).toBe(true);

          // Socket drops mid-turn.
          hub.last()!.serverClose(1006, "drop");

          // Chunks, tool calls, final answer, busy:false and turn_done arrive during the outage.
          expect(client.sendEvent("doc1", { t: "tool", id: "t1", name: "Bash", path: "cmd", status: "running" })).toBe(true);
          expect(client.sendEvent("doc1", { t: "tool", id: "t1", name: "Bash", path: "cmd", status: "done" })).toBe(true);
          expect(client.sendEvent("doc1", { t: "text", delta: "We dropped the load balancer " })).toBe(true);
          expect(client.sendEvent("doc1", { t: "text", delta: "because its sign-in only handles browsers." })).toBe(true);
          expect(client.sendEvent("doc1", { t: "busy", busy: false })).toBe(true);
          expect(client.turnDone("doc1")).toBe(true);
          expect(client.send({ type: "steered", doc: "doc1", id: "s1", ok: true })).toBe(true);

          // Reconnect timer fires: ws2 sends hello, bind, restored busy:true, then all buffered frames in order.
          timers.fireAll();
          await flushTurns(6);
          const ws2 = hub.sockets[1]!;
          const frames = ws2.sentText.map((s) => JSON.parse(s) as Record<string, unknown>);
          expect(frames.map((f) => (f.type == "event" ? `event:${(f.ev as { t: string }).t}` : f.type))).toEqual([
            "hello",
            "bind",
            "event:busy",
            "event:tool",
            "event:tool",
            "event:text",
            "event:busy",
            "turn_done",
            "steered",
          ]);
          // (The same process: it knows the messages it was given, agents/person/waiting.ts.)
          const hellos = hub.sockets.map((s) => JSON.parse(s.sentText[0]!) as { kept?: boolean });
          expect(hellos.map((h) => h.kept)).toEqual([undefined, true]);
          const textFrame = frames.find((f) => f.type == "event" && (f.ev as { t: string }).t == "text");
          expect((textFrame?.ev as { delta: string } | undefined)?.delta).toBe(
            "We dropped the load balancer because its sign-in only handles browsers."
          );
          const firstBusy = frames.find((f) => f.type == "event" && (f.ev as { t: string }).t == "busy");
          expect((firstBusy?.ev as { busy: boolean } | undefined)?.busy).toBe(true);
        } finally {
          client.stop();
        }
      }
    );
  });
});

test("ACP driver delivers text, tool call, mid-turn notification, final text, and autonomous follow-up reply", async () => {
  const dir = mkdtempSync(join(tmpdir(), "erga-acp-notif-"));
  const script = join(dir, "fake-acp-notif.mjs");
  writeFileSync(
    script,
    `
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
const out = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
const upd = (update) => out({ jsonrpc: "2.0", method: "session/update", params: { update } });

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method == "initialize") return out({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
  if (msg.method == "session/new") return out({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-notif" } });
  if (msg.method == "session/prompt") {
    upd({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Answering your load balancer question now." } });
    upd({ sessionUpdate: "tool_call", toolCallId: "tool-1", name: "Bash", args: { command: "echo ok" }, status: "in_progress" });
    // Mid-turn background-task notification update (unknown/system ACP update) must not interrupt the turn.
    upd({ sessionUpdate: "task_notification", taskId: "bg-1", status: "completed", summary: "Background watcher finished" });
    upd({ sessionUpdate: "tool_call_update", toolCallId: "tool-1", status: "completed" });
    upd({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "We dropped the load balancer because " } });
    upd({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "its built-in sign-in only handles browser sessions." } });
    out({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    // Follow-up autonomous turn started by a background notification (no user prompt).
    setTimeout(() => {
      upd({ sessionUpdate: "tool_call", toolCallId: "tool-2", name: "Bash", args: { command: "ls" }, status: "in_progress" });
      upd({ sessionUpdate: "tool_call_update", toolCallId: "tool-2", status: "completed" });
      upd({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "The review note is ready." } });
    }, 10);
    return;
  }
  if (msg.method == "session/close") {
    out({ jsonrpc: "2.0", id: msg.id, result: {} });
    process.exit(0);
  }
});
`
  );

  try {
    const driver = createAcpDriver({ id: "fake", label: "Fake ACP", command: process.execPath, args: [script] });
    const handle = await driver.open({ cwd: dir });
    const events: DriverEvent[] = [];
    handle.onEvent((ev) => events.push(ev));

    await handle.prompt({ text: "Any reason we didn't use an alb? Which approach is simpler and more easily auditable" });
    await until(() => events.some((e) => e.t == "text" && e.delta == "The review note is ready."), 3_000);

    const texts = events.filter((e) => e.t == "text").map((e) => e.delta);
    expect(texts).toEqual([
      "Answering your load balancer question now.",
      "We dropped the load balancer because ",
      "its built-in sign-in only handles browser sessions.",
      "The review note is ready.",
    ]);
    expect(events.filter((e) => e.t == "tool").map((e) => `${e.id}:${e.status}`)).toEqual([
      "tool-1:running",
      "tool-1:done",
      "tool-2:running",
      "tool-2:done",
    ]);
    await handle.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a bridge that closes to restart for an update leaves its agent 'updating' in the panel; any other close does not", async () => {
  const platform = fakePlatform({
    agentSettings: async () => ({ missing: "no API keys configured" }),
    directory: { route: async (id: string) => ({ id, owner: "ada", test: false }), users: { isAdmin: async () => false } },
  });
  const agents = new TestAgents({ sql: sqliteChat(), platform });
  const origin = "http://localhost:4400";
  const info = { login: "ada", grantId: "g1", label: "Erga Bridge", onlyDoc: null, origin };
  for (const [code, updating] of [
    [BRIDGE_UPDATING, true],
    [1000, undefined],
  ] as const) {
    const sock = agents.joinBridge(
      info,
      () => {},
      () => {}
    );
    await sock.message(
      JSON.stringify({ type: "hello", id: "cc-1", agent: "claude-code", label: "Claude Code", doc: "doc1", attached: true })
    );
    await sock.message(JSON.stringify({ type: "bind", doc: "doc1", attached: true }));
    await sock.close(code);
    const state = await agents.agentState("ada", "doc1", origin);
    expect(state).toMatchObject({ disconnected: true, model: "Claude Code" });
    expect((state as { updating?: boolean }).updating).toBe(updating);
  }
});
