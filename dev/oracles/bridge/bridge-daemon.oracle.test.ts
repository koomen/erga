// Erga Oracle for Bridge Client, Daemon, Daemon IO, MCP Server Proxy, and CLI:
//   - bridge/core/bridge-client.ts (dual real <-> toy, reconnect bind flag [F2], updateSession [F3], stop-during-token race [F7a])
//   - bridge/core/daemon.ts (global bridge doc routing [F1], reconnect bind [F2], reset sync [F3], attached pane activeTurns [F4],
//     model frame forwarding [F5], disconnectByFilter origin [F6])
//   - bridge/core/daemon-io.ts (parseDocumentRef, moveToTrash collision [D4], resolveDocument /d/<id> fallback [D5], withoutHcTerminalIdentity)
//   - bridge/core/mcp-server.ts (nested args.document origin [M1], remoteToolsCache invalidation across origin switch [M2])
//   - bridge/core/cli.ts (installedCommand, selfCommand, CLI help/version/agents)

import { Arbitrary, Schema } from "effect";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { AttachTarget } from "../../../bridge/attach/detect.ts";
import type { AttachIO } from "../../../bridge/attach/driver.ts";
import { saveToken } from "../../../bridge/core/auth.ts";
import { ErgaBridgeClient } from "../../../bridge/core/bridge-client.ts";
import { installedCommand, selfCommand } from "../../../bridge/core/cli.ts";
import {
  attachmentFileName,
  moveToTrash,
  parseDocumentRef,
  resolveDocument,
  saveAttachmentsToDisk,
  withoutHcTerminalIdentity,
} from "../../../bridge/core/daemon-io.ts";
import { ErgaDaemon } from "../../../bridge/core/daemon.ts";
import { runMcpServer } from "../../../bridge/core/mcp-server.ts";
import { sha256Hex, writePinnedOrigin } from "../../../bridge/core/updater.ts";
import { defineOracle, differs, pass, scheduleFrom } from "../index.ts";
import { runDaemonCoreChecks } from "./daemon-core-checks.ts";
import { runDaemonIoChecks } from "./daemon-io-checks.ts";
import {
  createStubDriver,
  createVirtualWatcher,
  flushTurns,
  type VirtualWebSocket,
  VirtualYjsRoom,
  withControlledTimers,
  withEnv,
  withFetchStub,
  withTempDir,
  withVirtualWebSocket,
} from "./helpers.ts";
import {
  createToyBridgeClient,
  toyClientBind,
  toyClientDrop,
  toyClientOpen,
  toyClientSendEvent,
  toyClientStop,
  toyClientTurnDone,
  toyClientUnbind,
  toyClientUpdateSession,
} from "./toy.ts";

// ================================================================ 1. ErgaBridgeClient dual-target lifecycle + stop-during-token race

const ClientOpSchema = Schema.Union([
  Schema.Struct({ op: Schema.Literal("bind"), doc: Schema.Literals(["d1", "d2"]), reconnect: Schema.Boolean }),
  Schema.Struct({ op: Schema.Literal("unbind"), doc: Schema.Literals(["d1", "d2"]) }),
  Schema.Struct({
    op: Schema.Literal("update_session"),
    sessionId: Schema.Literals(["s2", "s3"]),
    threadId: Schema.Literals(["t2", "t3"]),
    doc: Schema.Literals(["d1", "d2"]),
  }),
  Schema.Struct({ op: Schema.Literal("drop_and_reconnect") }),
  Schema.Struct({ op: Schema.Literal("mid_turn_drop_and_reconnect"), doc: Schema.Literals(["d1", "d2"]) }),
]);

const ClientHistorySchema = Schema.Struct({
  initialReconnect: Schema.Boolean,
  ops: Schema.Array(ClientOpSchema).check(Schema.isBetweenLength(1, 6)),
});

type ClientHistory = typeof ClientHistorySchema.Type;

function projectSent(frames: readonly Record<string, unknown>[]) {
  return frames.map((f) => ({
    type: f.type,
    doc: f.doc ?? null,
    sessionId: f.sessionId ?? null,
    threadId: f.threadId ?? null,
    reconnect: Boolean(f.reconnect),
    ...(f.type === "event" ? { ev: f.ev } : {}),
  }));
}

defineOracle({
  id: "bridge-client-lifecycle",
  owns: ["bridge/core/bridge-client.ts"],
  law: {
    id: "bridge.client.lifecycle",
    statement:
      "ErgaBridgeClient preserves reconnect flags on initial hello/bind, replays current bindings with reconnect:true after drop, and replays updated sessionId/threadId after reset.",
    authority: "bridge/core/bridge-client.ts",
  },
  arbitrary: Arbitrary.schema(ClientHistorySchema),
  states: ["bind-reconnect", "update-session-replayed", "unbind", "mid-turn-buffered"],
  histories: {
    fixedSeeds: [0, 1],
    runs: 20,
    fixed: [
      {
        name: "reconnect-bind-update-drop-unbind",
        history: {
          initialReconnect: true,
          ops: [
            { op: "bind", doc: "d1", reconnect: true },
            { op: "update_session", sessionId: "s2", threadId: "t2", doc: "d1" },
            { op: "mid_turn_drop_and_reconnect", doc: "d1" },
            { op: "drop_and_reconnect" },
            { op: "unbind", doc: "d1" },
          ],
        },
        enters: ["bind-reconnect", "update-session-replayed", "unbind", "mid-turn-buffered"],
      },
    ],
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h: ClientHistory, observe) => {
        const sentAll: Record<string, unknown>[] = [];
        await withControlledTimers(async (timers) => {
          await withVirtualWebSocket(
            {
              onConnect: (ws) => queueMicrotask(() => ws.serverOpen()),
              onSend: (_ws, data) => {
                if (typeof data === "string" && data.startsWith("{")) sentAll.push(JSON.parse(data) as Record<string, unknown>);
              },
            },
            async (hub) => {
              const client = new ErgaBridgeClient({
                origin: "https://erga.example.com",
                id: "b1",
                agent: "claude-code",
                label: "Claude",
                sessionId: "s1",
                threadId: "t1",
                initialReconnect: h.initialReconnect,
                token: async () => "tok",
                onMessage: () => {},
              });
              try {
                await client.start();
                for (const op of h.ops) {
                  if (op.op === "bind") {
                    if (op.reconnect) observe("reach", "bind-reconnect");
                    client.bind(op.doc, { sessionId: "s1", threadId: "t1" }, { reconnect: op.reconnect });
                  } else if (op.op === "unbind") {
                    observe("reach", "unbind");
                    client.unbind(op.doc);
                  } else if (op.op === "update_session") {
                    observe("reach", "update-session-replayed");
                    client.updateSession({ sessionId: op.sessionId, threadId: op.threadId }, op.doc);
                  } else if (op.op === "drop_and_reconnect") {
                    hub.last()?.serverClose(1006, "drop");
                    timers.fireAll();
                    await flushTurns(4);
                  } else if (op.op === "mid_turn_drop_and_reconnect") {
                    observe("reach", "mid-turn-buffered");
                    client.sendEvent(op.doc, { t: "busy", busy: true });
                    hub.last()?.serverClose(1006, "drop");
                    client.sendEvent(op.doc, { t: "text", delta: "part 1 " });
                    client.sendEvent(op.doc, { t: "text", delta: "part 2" });
                    client.sendEvent(op.doc, { t: "busy", busy: false });
                    client.turnDone(op.doc);
                    timers.fireAll();
                    await flushTurns(4);
                  }
                }
                observe("sent", projectSent(sentAll));
              } finally {
                client.stop();
              }
            }
          );
        });
      },
    },
    {
      name: "toy",
      kind: "toy",
      drive: (h: ClientHistory, observe) => {
        const c = createToyBridgeClient({
          id: "b1",
          agent: "claude-code",
          label: "Claude",
          sessionId: "s1",
          threadId: "t1",
          initialReconnect: h.initialReconnect,
        });
        toyClientOpen(c);
        for (const op of h.ops) {
          if (op.op === "bind") {
            if (op.reconnect) observe("reach", "bind-reconnect");
            toyClientBind(c, op.doc, { sessionId: "s1", threadId: "t1" }, op.reconnect);
          } else if (op.op === "unbind") {
            observe("reach", "unbind");
            toyClientUnbind(c, op.doc);
          } else if (op.op === "update_session") {
            observe("reach", "update-session-replayed");
            toyClientUpdateSession(c, { sessionId: op.sessionId, threadId: op.threadId }, op.doc);
          } else if (op.op === "drop_and_reconnect") {
            toyClientDrop(c);
            toyClientOpen(c);
          } else if (op.op === "mid_turn_drop_and_reconnect") {
            observe("reach", "mid-turn-buffered");
            toyClientSendEvent(c, op.doc, { t: "busy", busy: true });
            toyClientDrop(c);
            toyClientSendEvent(c, op.doc, { t: "text", delta: "part 1 " });
            toyClientSendEvent(c, op.doc, { t: "text", delta: "part 2" });
            toyClientSendEvent(c, op.doc, { t: "busy", busy: false });
            toyClientTurnDone(c, op.doc);
            toyClientOpen(c);
          }
        }
        toyClientStop(c);
        observe("sent", projectSent(c.sent as unknown as Record<string, unknown>[]));
      },
    },
  ],
  model: (h) => {
    let sessionId = "s1";
    let threadId = "t1";
    const bindings = new Map<string, { sessionId: string; threadId: string }>();
    const out: Array<{
      type: string;
      doc: string | null;
      sessionId: string | null;
      threadId: string | null;
      reconnect: boolean;
      ev?: unknown;
    }> = [{ type: "hello", doc: null, sessionId, threadId, reconnect: h.initialReconnect }];
    for (const op of h.ops) {
      if (op.op === "bind") {
        bindings.set(op.doc, { sessionId: "s1", threadId: "t1" });
        out.push({ type: "bind", doc: op.doc, sessionId: "s1", threadId: "t1", reconnect: op.reconnect });
      } else if (op.op === "unbind") {
        bindings.delete(op.doc);
        out.push({ type: "unbind", doc: op.doc, sessionId: null, threadId: null, reconnect: false });
      } else if (op.op === "update_session") {
        sessionId = op.sessionId;
        threadId = op.threadId;
        if (bindings.has(op.doc)) bindings.set(op.doc, { sessionId: op.sessionId, threadId: op.threadId });
      } else if (op.op === "drop_and_reconnect") {
        out.push({ type: "hello", doc: null, sessionId, threadId, reconnect: true });
        for (const [doc, info] of bindings) {
          out.push({ type: "bind", doc, sessionId: info.sessionId, threadId: info.threadId, reconnect: true });
        }
      } else if (op.op === "mid_turn_drop_and_reconnect") {
        out.push({ type: "event", doc: op.doc, sessionId: null, threadId: null, reconnect: false, ev: { t: "busy", busy: true } });
        out.push({ type: "hello", doc: null, sessionId, threadId, reconnect: true });
        for (const [doc, info] of bindings) {
          out.push({ type: "bind", doc, sessionId: info.sessionId, threadId: info.threadId, reconnect: true });
        }
        out.push({ type: "event", doc: op.doc, sessionId: null, threadId: null, reconnect: false, ev: { t: "busy", busy: true } });
        out.push({
          type: "event",
          doc: op.doc,
          sessionId: null,
          threadId: null,
          reconnect: false,
          ev: { t: "text", delta: "part 1 part 2" },
        });
        out.push({ type: "event", doc: op.doc, sessionId: null, threadId: null, reconnect: false, ev: { t: "busy", busy: false } });
        out.push({ type: "turn_done", doc: op.doc, sessionId: null, threadId: null, reconnect: false });
      }
    }
    return out;
  },
  check: (_h, trace, expected) => {
    const sent = trace.find((o) => o.checkpoint === "sent")?.value;
    return differs("bridge.client.lifecycle", "sent", sent, expected) ?? pass;
  },
  differential: { against: ["real", "toy"] },
  determinism: true,
  calibrations: [
    {
      name: "rejects-missing-initial-hello",
      law: "bridge.client.lifecycle",
      history: "reconnect-bind-update-drop-unbind",
      corrupt: (trace) => trace.map((o) => (o.checkpoint === "sent" ? { ...o, value: [] } : o)),
    },
  ],
});

// ================================================================ 2. ErgaBridgeClient stop() while token() is pending (F7a)

const StopRaceSchema = Schema.Struct({
  choices: Schema.Array(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 2 }))).check(Schema.isBetweenLength(2, 4)),
});

defineOracle({
  id: "bridge-client-stop-token-race",
  owns: ["bridge/core/bridge-client.ts"],
  law: {
    id: "bridge.client.stop_token_race",
    statement: "Calling ErgaBridgeClient.stop() while opts.token() is pending must never leave an open WebSocket once the token resolves.",
    authority: "bridge/core/bridge-client.ts",
  },
  arbitrary: Arbitrary.schema(StopRaceSchema),
  states: ["stop-then-token", "token-then-stop"],
  histories: {
    fixedSeeds: [0],
    runs: 8,
    fixed: [
      { name: "stop-before-token", history: { choices: [1, 0] }, enters: ["stop-then-token"] },
      { name: "token-before-stop", history: { choices: [0, 1] }, enters: ["token-then-stop"] },
    ],
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h: typeof StopRaceSchema.Type, observe) => {
        const sched = scheduleFrom(h.choices);
        await withVirtualWebSocket({ onConnect: (ws) => queueMicrotask(() => ws.serverOpen()) }, async (hub) => {
          const client = new ErgaBridgeClient({
            origin: "https://erga.example.com",
            id: "b1",
            agent: "claude-code",
            label: "Claude",
            token: () => sched.schedule("late-tok", "token resolve", "token"),
            onMessage: () => {},
          });
          const starting = client.start().catch(() => {});
          const stopping = sched.schedule(undefined, "stop call", "stop").then(() => client.stop());
          await sched.waitIdle();
          await Promise.allSettled([starting, stopping]);
          await flushTurns(4);
          const rel = sched.released();
          observe("reach", rel[0] === "stop call" ? "stop-then-token" : "token-then-stop");
          const openAfterStop = hub.sockets.filter((s) => s.readyState === s.OPEN).length;
          const openedAfterStopFirst = rel[0] === "stop call" ? hub.sockets.length : 0;
          observe("result", { connectedAfterStop: client.connected, openAfterStop, openedAfterStopFirst });
        });
      },
    },
  ],
  model: () => ({ connectedAfterStop: false, openAfterStop: 0, openedAfterStopFirst: 0 }),
  check: (_h, trace, expected) => {
    const obs = trace.find((o) => o.checkpoint === "result")?.value;
    return differs("bridge.client.stop_token_race", "result", obs, expected) ?? pass;
  },
  calibrations: [
    {
      name: "rejects-leaked-socket-when-stop-first",
      law: "bridge.client.stop_token_race",
      history: "stop-before-token",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "result" ? { ...o, value: { connectedAfterStop: true, openAfterStop: 1, openedAfterStopFirst: 1 } } : o
        ),
    },
  ],
});

// ================================================================ 3. ErgaDaemon routing, reconnect, reset, attached busy, model & origin filter (F1-F6)

type DaemonScenario =
  | "global-doc-routing"
  | "reconnect-bind-flag"
  | "reset-reconnect-session"
  | "attached-pane-busy-update"
  | "model-frame-forwarded"
  | "disconnect-origin-filter";

defineOracle({
  id: "bridge-daemon-routing-and-control",
  owns: ["bridge/core/daemon.ts", "bridge/core/bridge-client.ts"],
  law: {
    id: "bridge.daemon.routing_and_control",
    statement:
      "ErgaDaemon routes unbound global prompt events/turn_done with the prompt's doc, sends bind with reconnect:true on restore, syncs rotated sessionId/threadId across WS reconnect, tracks attached pane turns in activeTurns to defer updates, forwards model frames to handle.setModel, and filters disconnectByFilter by origin.",
    authority: "bridge/core/daemon.ts",
  },
  states: [
    "global-doc-routing",
    "reconnect-bind-flag",
    "reset-reconnect-session",
    "attached-pane-busy-update",
    "model-frame-forwarded",
    "disconnect-origin-filter",
  ],
  histories: {
    fixed: [
      { name: "global-doc-routing", history: "global-doc-routing" as DaemonScenario, enters: ["global-doc-routing"] },
      { name: "reconnect-bind-flag", history: "reconnect-bind-flag" as DaemonScenario, enters: ["reconnect-bind-flag"] },
      { name: "reset-reconnect-session", history: "reset-reconnect-session" as DaemonScenario, enters: ["reset-reconnect-session"] },
      { name: "attached-pane-busy-update", history: "attached-pane-busy-update" as DaemonScenario, enters: ["attached-pane-busy-update"] },
      { name: "model-frame-forwarded", history: "model-frame-forwarded" as DaemonScenario, enters: ["model-frame-forwarded"] },
      { name: "disconnect-origin-filter", history: "disconnect-origin-filter" as DaemonScenario, enters: ["disconnect-origin-filter"] },
    ],
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (scenario: DaemonScenario, observe) => {
        observe("reach", scenario);
        const origin = "https://erga.example.com";
        await withTempDir(`erga-d-${scenario}-`, async (home) => {
          await withEnv({ ERGA_HOME: home, ERGA_TOKEN: "tok" }, async () => {
            if (scenario === "global-doc-routing") {
              const stub = createStubDriver();
              const bridgeSockets: VirtualWebSocket[] = [];
              await withVirtualWebSocket(
                {
                  onConnect: (ws) => {
                    bridgeSockets.push(ws);
                    queueMicrotask(() => ws.serverOpen());
                  },
                },
                async () => {
                  const daemon = new ErgaDaemon({ home, defaultOrigin: origin, driverFactory: () => stub.driver, log: () => {} });
                  try {
                    await daemon.connectAgent({ id: "global-1", origin, agent: "stub" });
                    const ws = bridgeSockets[0]!;
                    ws.serverSendText(JSON.stringify({ type: "prompt", doc: "doc-1", text: "hi", context: null }));
                    await flushTurns(6);
                    const sent = ws.sentText.map((s) => JSON.parse(s) as Record<string, unknown>);
                    const textEvs = sent.filter((f) => f.type === "event" && (f.ev as Record<string, unknown>).t === "text");
                    const td = sent.find((f) => f.type === "turn_done");
                    observe("result", { eventDocs: textEvs.map((f) => f.doc), turnDoneDoc: td?.doc ?? null });
                  } finally {
                    await daemon.stop();
                  }
                }
              );
              return;
            }

            if (scenario === "model-frame-forwarded") {
              const stub = createStubDriver();
              const bridgeSockets: VirtualWebSocket[] = [];
              await withVirtualWebSocket(
                {
                  onConnect: (ws) => {
                    bridgeSockets.push(ws);
                    queueMicrotask(() => ws.serverOpen());
                  },
                },
                async () => {
                  const daemon = new ErgaDaemon({ home, defaultOrigin: origin, driverFactory: () => stub.driver, log: () => {} });
                  try {
                    await daemon.connectAgent({ id: "c1", origin, agent: "stub" });
                    bridgeSockets[0]!.serverSendText(JSON.stringify({ type: "model", doc: null, model: "m2" }));
                    await flushTurns(4);
                    observe("result", { setModelCalls: [...stub.handles[0]!.setModels] });
                  } finally {
                    await daemon.stop();
                  }
                }
              );
              return;
            }

            if (scenario === "attached-pane-busy-update") {
              const bytes = new TextEncoder().encode("console.log('v2');");
              const sha = sha256Hex(bytes);
              writePinnedOrigin(origin, home);
              const bridgeSockets: VirtualWebSocket[] = [];
              const restarts: string[] = [];
              const hcSent: string[] = [];
              const attachIO: AttachIO = {
                async sendHc(_tid, text) {
                  hcSent.push(text);
                },
                async sendAntigravity() {},
                async sendCodex() {},
                async probeHc() {
                  return null;
                },
                async checkAntigravity() {
                  return "idle";
                },
                isPidAlive: () => true,
              };
              await withFetchStub(
                (input) => {
                  const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
                  if (u.pathname === "/bridge/bridge.js") return new Response(bytes, { status: 200 });
                  return new Response("not found", { status: 404 });
                },
                async () => {
                  await withVirtualWebSocket(
                    {
                      onConnect: (ws) => {
                        bridgeSockets.push(ws);
                        queueMicrotask(() => ws.serverOpen());
                      },
                    },
                    async () => {
                      const daemon = new ErgaDaemon({
                        version: "v1",
                        home,
                        defaultOrigin: origin,
                        attachIO,
                        attachPollMs: 60_000,
                        attachLivenessMs: 60_000,
                        watch: createVirtualWatcher().watch,
                        onRestart: (v) => restarts.push(v),
                        log: () => {},
                      });
                      try {
                        const attach: AttachTarget = {
                          agent: "claude-code",
                          delivery: "hc",
                          hcTerminalId: "t1",
                          sessionId: "cs-1",
                          cwd: home,
                          label: "Claude",
                          transcriptPath: join(home, "t.jsonl"),
                        };
                        await daemon.connectAgent({ id: "att-1", origin, attach });
                        const imgB64 = Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64");
                        bridgeSockets[0]!.serverSendText(
                          JSON.stringify({
                            type: "prompt",
                            doc: "doc-1",
                            text: "edit now",
                            context: null,
                            files: [{ name: "shot.png", kind: "image", mimeType: "image/png", data: imgB64, size: 4 }],
                          })
                        );
                        await flushTurns(4);
                        const activeTurnsDuringTurn = daemon.status().activeTurns;
                        const pathMatch = /Attached image: shot\.png \(saved at ([^)]+)\)/.exec(hcSent[0] ?? "");
                        const imgPath = pathMatch?.[1] ?? "";
                        const attachedImageDeliveredReadable = Boolean(
                          imgPath &&
                            isAbsolute(imgPath) &&
                            existsSync(imgPath) &&
                            Buffer.from(readFileSync(imgPath)).toString("base64") === imgB64
                        );
                        await daemon.applyUpdateOffer({ version: "v2", sha256: sha });
                        observe("result", {
                          activeTurnsDuringTurn,
                          restartedMidTurn: restarts.length > 0,
                          updateAt: daemon.status().updateState.at,
                          attachedImageDeliveredReadable,
                        });
                      } finally {
                        await daemon.stop();
                      }
                    }
                  );
                }
              );
              return;
            }

            const room = new VirtualYjsRoom("doc-1");
            room.setText("index.html", "hi");
            const bridgeSockets: VirtualWebSocket[] = [];
            const runWithRoom = async (fireTimers?: () => void) => {
              await withFetchStub(
                (input, init) => {
                  const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
                  if (u.pathname.endsWith("/api/doc")) {
                    return new Response(JSON.stringify({ docName: { id: "doc-1", owner: "ada", slug: "notes", title: "Notes" } }), {
                      status: 200,
                    });
                  }
                  return room.handleFetch(input, init);
                },
                async () => {
                  await withVirtualWebSocket(
                    {
                      onConnect: (ws) => {
                        if (new URL(ws.url).pathname === "/api/agent/bridge") {
                          bridgeSockets.push(ws);
                          queueMicrotask(() => ws.serverOpen());
                        } else room.onWsConnect(ws);
                      },
                      onSend: (ws, data) => {
                        if (new URL(ws.url).pathname !== "/api/agent/bridge") room.onWsSend(ws, data);
                      },
                    },
                    async () => {
                      const stub = createStubDriver();
                      const daemon = new ErgaDaemon({
                        version: "v1",
                        home,
                        defaultOrigin: origin,
                        driverFactory: () => stub.driver,
                        watch: createVirtualWatcher().watch,
                        log: () => {},
                      });
                      try {
                        if (scenario === "reconnect-bind-flag") {
                          await daemon.connectAgent({ id: "c1", document: `${origin}/ada/notes`, agent: "stub", reconnect: true });
                          const sent = bridgeSockets[0]!.sentText.map((s) => JSON.parse(s) as Record<string, unknown>);
                          const hello = sent.find((f) => f.type === "hello");
                          const bind = sent.find((f) => f.type === "bind");
                          observe("result", { helloReconnect: Boolean(hello?.reconnect), bindReconnect: Boolean(bind?.reconnect) });
                        } else if (scenario === "reset-reconnect-session") {
                          await daemon.connectAgent({ id: "c1", document: `${origin}/ada/notes`, agent: "stub" });
                          const ws1 = bridgeSockets[0]!;
                          ws1.serverSendText(JSON.stringify({ type: "reset", doc: "doc-1", threadId: "srv-t2" }));
                          await flushTurns(6);
                          ws1.serverClose(1006, "drop");
                          fireTimers?.();
                          await flushTurns(6);
                          const ws2 = bridgeSockets[1]!;
                          const sent2 = ws2.sentText.map((s) => JSON.parse(s) as Record<string, unknown>);
                          const hello2 = sent2.find((f) => f.type === "hello");
                          const bind2 = sent2.find((f) => f.type === "bind");
                          observe("result", {
                            newHandleSessionId: stub.handles[1]?.sessionId ?? null,
                            replayedHelloSessionId: hello2?.sessionId ?? null,
                            replayedBindSessionId: bind2?.sessionId ?? null,
                            replayedHelloThreadId: hello2?.threadId ?? null,
                            replayedBindThreadId: bind2?.threadId ?? null,
                          });
                        } else {
                          await daemon.connectAgent({ id: "c1", document: `${origin}/ada/notes`, agent: "stub" });
                          const res = await daemon.disconnectByFilter({ doc: "doc-1", origin: "https://other.example.com" });
                          observe("result", { disconnectedOk: res.ok, stillConnected: daemon.status().connections.length });
                        }
                      } finally {
                        await daemon.stop();
                      }
                    }
                  );
                }
              );
            };
            if (scenario === "reset-reconnect-session") {
              await withControlledTimers(async (timers) => runWithRoom(() => void timers.fireAll()));
            } else {
              await runWithRoom();
            }
          });
        });
      },
    },
  ],
  model: (scenario) => {
    switch (scenario) {
      case "global-doc-routing":
        return { eventDocs: ["doc-1"], turnDoneDoc: "doc-1" };
      case "reconnect-bind-flag":
        return { helloReconnect: true, bindReconnect: true };
      case "reset-reconnect-session":
        return {
          newHandleSessionId: "sess-2",
          replayedHelloSessionId: "sess-2",
          replayedBindSessionId: "sess-2",
          replayedHelloThreadId: "srv-t2",
          replayedBindThreadId: "srv-t2",
        };
      case "attached-pane-busy-update":
        return { activeTurnsDuringTurn: 1, restartedMidTurn: false, updateAt: "pending_restart", attachedImageDeliveredReadable: true };
      case "model-frame-forwarded":
        return { setModelCalls: ["m2"] };
      case "disconnect-origin-filter":
        return { disconnectedOk: false, stillConnected: 1 };
    }
  },
  check: (_s, trace, expected) => {
    const obs = trace.find((o) => o.checkpoint === "result")?.value;
    return differs("bridge.daemon.routing_and_control", "result", obs, expected) ?? pass;
  },
  determinism: false,
  calibrations: [
    {
      name: "rejects-null-global-doc-routing",
      law: "bridge.daemon.routing_and_control",
      history: "global-doc-routing",
      corrupt: (trace) => trace.map((o) => (o.checkpoint === "result" ? { ...o, value: { eventDocs: [null], turnDoneDoc: null } } : o)),
    },
    {
      name: "rejects-ignored-model-frame",
      law: "bridge.daemon.routing_and_control",
      history: "model-frame-forwarded",
      corrupt: (trace) => trace.map((o) => (o.checkpoint === "result" ? { ...o, value: { setModelCalls: [] } } : o)),
    },
  ],
});

// ================================================================ 4. Daemon IO helpers (moveToTrash, resolveDocument, parseDocumentRef, env)

defineOracle({
  id: "bridge-daemon-io-helpers",
  owns: ["bridge/core/daemon-io.ts"],
  law: {
    id: "bridge.daemon_io.helpers",
    statement:
      "parseDocumentRef normalizes URLs and relative refs, withoutHcTerminalIdentity strips HC_TERMINAL_ID/HC_SCOPE/OSC7577_TOKEN while keeping socket, moveToTrash handles same-second collisions without throwing ENOTEMPTY, resolveDocument list_documents fallback matches /d/<id> refs, and saveAttachmentsToDisk stages images and text to readable absolute paths with MIME-matched extensions and self-ignoring .gitignore.",
    authority: "bridge/core/daemon-io.ts",
  },
  states: ["io-helpers-verified"],
  histories: {
    fixed: [{ name: "all-daemon-io-helpers", history: "run", enters: ["io-helpers-verified"] }],
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (_h, observe) => {
        const ref1 = parseDocumentRef("https://erga.example.com/ada/notes/", "http://localhost:4400");
        const ref2 = parseDocumentRef("/d/doc123", "https://erga.example.com");
        const cleanEnv = withoutHcTerminalIdentity({
          HC_TERMINAL_ID: "t1",
          HC_SCOPE: "s1",
          OSC7577_TOKEN: "tok1",
          HC_TERMINAL_SOCKET: "/tmp/hc.sock",
          PATH: "/usr/bin",
        });

        let secondSameSecondTrashSucceeds = true;
        await withTempDir("erga-trash-", async (home) => {
          const trash = join(home, "trash", "same-second");
          const d1 = join(home, "d1");
          const d2 = join(home, "d2");
          mkdirSync(d1, { recursive: true });
          mkdirSync(d2, { recursive: true });
          writeFileSync(join(d1, "a.txt"), "1");
          writeFileSync(join(d2, "b.txt"), "2");
          await moveToTrash(d1, trash, []);
          try {
            await moveToTrash(d2, trash, []);
          } catch {
            secondSameSecondTrashSucceeds = false;
          }
        });

        let resolveSlashDFallbackFound = false;
        await withEnv({ ERGA_TOKEN: "tok" }, async () => {
          await withFetchStub(
            (input) => {
              const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
              if (u.pathname === "/api/tools/list_documents") {
                return new Response(
                  JSON.stringify({ ok: true, result: { documents: [{ id: "doc123", address: "/ada/notes", title: "Notes" }] } }),
                  { status: 200 }
                );
              }
              return new Response("missing", { status: 404 });
            },
            async () => {
              try {
                const doc = await resolveDocument("https://erga.example.com", "erga-bridge", "/d/doc123", { interactive: false });
                resolveSlashDFallbackFound = doc.id === "doc123";
              } catch {
                resolveSlashDFallbackFound = false;
              }
            }
          );
        });

        let imageStagedReadable = false;
        let scaledJpegExtension = false;
        let gitignoreWritten = false;
        let emptyImageNoFile = false;
        const traversalName = attachmentFileName("../../etc/passwd", "image", "image/png", 0);
        const longName = attachmentFileName(`${"a".repeat(120)}.png`, "image", "image/png", 0);
        await withTempDir("erga-att-", async (ws) => {
          const raw = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
          const b64 = Buffer.from(raw).toString("base64");
          const staged = saveAttachmentsToDisk(ws, [
            { name: "CleanShot 2026-12-09 at 8.12.57 AM@2x.png", kind: "image", mimeType: "image/png", data: b64, size: raw.length },
            { name: "scaled.png", kind: "image", mimeType: "image/jpeg", data: b64, size: raw.length },
            { name: "empty.png", kind: "image", mimeType: "image/png", data: "", size: 0 },
          ]);
          const p0 = staged[0]?.path ?? "";
          const p1 = staged[1]?.path ?? "";
          imageStagedReadable = Boolean(
            p0 && isAbsolute(p0) && p0.endsWith(".png") && Buffer.from(readFileSync(p0)).toString("base64") === b64
          );
          scaledJpegExtension = Boolean(p1 && isAbsolute(p1) && p1.endsWith(".jpg") && existsSync(p1));
          gitignoreWritten = readFileSync(join(ws, ".erga-attachments", ".gitignore"), "utf8") === "*\n";
          emptyImageNoFile = staged[2]?.path === undefined;
        });

        observe("reach", "io-helpers-verified");
        observe("result", {
          ref1,
          ref2,
          strippedId: !("HC_TERMINAL_ID" in cleanEnv) && !("HC_SCOPE" in cleanEnv) && !("OSC7577_TOKEN" in cleanEnv),
          keptSocket: cleanEnv.HC_TERMINAL_SOCKET === "/tmp/hc.sock",
          secondSameSecondTrashSucceeds,
          resolveSlashDFallbackFound,
          imageStagedReadable,
          scaledJpegExtension,
          gitignoreWritten,
          emptyImageNoFile,
          traversalSafe: !traversalName.includes("/") && !traversalName.includes("..") && traversalName.endsWith(".png"),
          longNamePreservesExt: longName.length <= 80 && longName.endsWith(".png"),
        });
      },
    },
  ],
  model: () => ({
    ref1: { origin: "https://erga.example.com", ref: "/ada/notes" },
    ref2: { origin: "https://erga.example.com", ref: "/d/doc123" },
    strippedId: true,
    keptSocket: true,
    secondSameSecondTrashSucceeds: true,
    resolveSlashDFallbackFound: true,
    imageStagedReadable: true,
    scaledJpegExtension: true,
    gitignoreWritten: true,
    emptyImageNoFile: true,
    traversalSafe: true,
    longNamePreservesExt: true,
  }),
  check: (_h, trace, expected) => {
    const obs = trace.find((o) => o.checkpoint === "result")?.value;
    return differs("bridge.daemon_io.helpers", "result", obs, expected) ?? pass;
  },
  calibrations: [
    {
      name: "rejects-trash-collision-failure",
      law: "bridge.daemon_io.helpers",
      history: "all-daemon-io-helpers",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "result" ? { ...o, value: { ...(o.value as Record<string, unknown>), secondSameSecondTrashSucceeds: false } } : o
        ),
    },
    {
      name: "rejects-unstaged-image-attachment",
      law: "bridge.daemon_io.helpers",
      history: "all-daemon-io-helpers",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "result" ? { ...o, value: { ...(o.value as Record<string, unknown>), imageStagedReadable: false } } : o
        ),
    },
  ],
});

// ================================================================ 5. MCP server proxy (M1 nested args.document & M2 origin cache switch)

defineOracle({
  id: "bridge-mcp-server-proxy",
  owns: ["bridge/core/mcp-server.ts"],
  law: {
    id: "bridge.mcp.server_proxy",
    statement:
      "runMcpServer responds to initialize/ping/unknown methods, resolves erga_api target origin from nested arguments.args.document, and invalidates remoteToolsCache when activeOrigin switches servers.",
    authority: "bridge/core/mcp-server.ts",
  },
  states: ["mcp-origin-and-cache"],
  histories: {
    fixed: [{ name: "nested-doc-and-origin-switch", history: "run", enters: ["mcp-origin-and-cache"] }],
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (_h, observe) => {
        const origA = "https://server-a.example.com";
        const origB = "https://server-b.example.com";
        await withTempDir("erga-mcp-", async (home) => {
          await withEnv({ ERGA_HOME: home, ERGA_TOKEN: undefined }, async () => {
            saveToken({ origin: origA, clientName: "Erga Bridge", clientId: "c1", accessToken: "tA", expiresAt: Date.now() + 60_000 });
            saveToken({ origin: origB, clientName: "Erga Bridge", clientId: "c1", accessToken: "tB", expiresAt: Date.now() + 60_000 });

            const inputs = [
              { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } },
              { jsonrpc: "2.0", id: 2, method: "ping", params: {} },
              { jsonrpc: "2.0", id: 3, method: "tools/list", params: {} },
              {
                jsonrpc: "2.0",
                id: 4,
                method: "tools/call",
                params: { name: "erga_api", arguments: { tool: "read", args: { document: `${origB}/ada/doc1` } } },
              },
              { jsonrpc: "2.0", id: 5, method: "tools/list", params: {} },
              { jsonrpc: "2.0", id: 6, method: "no_such_method", params: {} },
            ];

            const replies = new Map<number, Record<string, unknown>>();
            const waiters = new Map<number, (msg: Record<string, unknown>) => void>();
            let outBuf = "";
            const origWrite = process.stdout.write.bind(process.stdout);
            const origStdinStream = Bun.stdin.stream;
            let pushLine!: (s: string) => void;
            let closeIn!: () => void;
            const enc = new TextEncoder();
            const stdinStream = new ReadableStream<Uint8Array>({
              start(ctrl) {
                pushLine = (s) => ctrl.enqueue(enc.encode(s + "\n"));
                closeIn = () => ctrl.close();
              },
            });
            (Bun.stdin as unknown as { stream: () => ReadableStream<Uint8Array> }).stream = () => stdinStream;
            process.stdout.write = ((chunk: string | Uint8Array) => {
              outBuf += typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);
              const lines = outBuf.split("\n");
              outBuf = lines.pop() ?? "";
              for (const line of lines) {
                if (!line.trim()) continue;
                try {
                  const msg = JSON.parse(line) as Record<string, unknown>;
                  if (typeof msg.id === "number") {
                    replies.set(msg.id, msg);
                    waiters.get(msg.id)?.(msg);
                    waiters.delete(msg.id);
                  }
                } catch {
                  /* ignore */
                }
              }
              return true;
            }) as typeof process.stdout.write;

            const sendAndWait = (req: { id: number }) =>
              new Promise<Record<string, unknown>>((resolve) => {
                waiters.set(req.id, resolve);
                pushLine(JSON.stringify(req));
              });

            try {
              await withFetchStub(
                async (input, init) => {
                  const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
                  const who = u.origin === origA ? "A" : "B";
                  const body = JSON.parse(String(init?.body ?? "{}")) as { id: number; method: string; params?: Record<string, unknown> };
                  if (body.method === "initialize") {
                    return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { instructions: `instr-${who}` } }), {
                      status: 200,
                    });
                  }
                  if (body.method === "tools/list") {
                    return new Response(
                      JSON.stringify({
                        jsonrpc: "2.0",
                        id: body.id,
                        result: { tools: [{ name: `tool_from_${who}`, description: who, inputSchema: { type: "object" } }] },
                      }),
                      { status: 200 }
                    );
                  }
                  if (body.method === "tools/call") {
                    return new Response(
                      JSON.stringify({
                        jsonrpc: "2.0",
                        id: body.id,
                        result: { content: [{ type: "text", text: `${who}:${String(body.params?.name ?? "")}` }] },
                      }),
                      { status: 200 }
                    );
                  }
                  return new Response("404", { status: 404 });
                },
                async () => {
                  const done = runMcpServer({
                    clientName: "Erga Bridge",
                    defaultOrigin: origA,
                    selfCmd: { command: "erga-bridge", prefix: [] },
                    log: () => {},
                  });
                  for (const req of inputs) await sendAndWait(req);
                  closeIn();
                  await done;
                }
              );
            } finally {
              process.stdout.write = origWrite;
              (Bun.stdin as unknown as { stream: unknown }).stream = origStdinStream;
            }

            const r3 = replies.get(3)?.result as { tools?: { name: string }[] } | undefined;
            const r4 = replies.get(4)?.result as { content?: { text?: string }[] } | undefined;
            const r5 = replies.get(5)?.result as { tools?: { name: string }[] } | undefined;
            const r6 = replies.get(6)?.error as { code?: number } | undefined;
            observe("reach", "mcp-origin-and-cache");
            observe("result", {
              pingOk: Boolean(replies.get(2)?.result),
              initialToolsFromA: Boolean(r3?.tools?.some((t) => t.name === "tool_from_A")),
              nestedDocRoutedToB: r4?.content?.[0]?.text === "B:read",
              toolsAfterSwitchFromB: Boolean(r5?.tools?.some((t) => t.name === "tool_from_B")),
              unknownMethodCode: r6?.code ?? null,
            });
          });
        });
      },
    },
  ],
  model: () => ({
    pingOk: true,
    initialToolsFromA: true,
    nestedDocRoutedToB: true,
    toolsAfterSwitchFromB: true,
    unknownMethodCode: -32601,
  }),
  check: (_h, trace, expected) => {
    const obs = trace.find((o) => o.checkpoint === "result")?.value;
    return differs("bridge.mcp.server_proxy", "result", obs, expected) ?? pass;
  },
  calibrations: [
    {
      name: "rejects-stale-tools-cache-after-origin-switch",
      law: "bridge.mcp.server_proxy",
      history: "nested-doc-and-origin-switch",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "result" ? { ...o, value: { ...(o.value as Record<string, unknown>), toolsAfterSwitchFromB: false } } : o
        ),
    },
  ],
});

// ================================================================ 6. CLI launcher/command resolution (`bridge/core/cli.ts`)

defineOracle({
  id: "bridge-cli-command-resolution",
  owns: ["bridge/core/cli.ts"],
  law: {
    id: "bridge.cli.command_resolution",
    statement:
      "installedCommand returns the launcher only when both launcher and current/bridge.js exist; selfCommand falls back to current Bun executable + script outside versions/.",
    authority: "bridge/core/cli.ts",
  },
  states: ["not-installed", "installed"],
  histories: {
    fixed: [
      { name: "uninstalled-home", history: { installed: false }, enters: ["not-installed"] },
      { name: "installed-home", history: { installed: true }, enters: ["installed"] },
    ],
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h: { installed: boolean }, observe) => {
        await withTempDir("erga-cli-", (home) => {
          if (h.installed) {
            mkdirSync(join(home, "bridge", "current"), { recursive: true });
            writeFileSync(join(home, "bridge", "erga-bridge"), "#!/bin/sh\n");
            writeFileSync(join(home, "bridge", "current", "bridge.js"), "// ok\n");
          }
          const inst = installedCommand(home);
          const self = selfCommand(home);
          observe("reach", h.installed ? "installed" : "not-installed");
          observe("result", {
            hasInstalled: inst !== null,
            installedEndsWithLauncher: inst ? inst.command.endsWith("erga-bridge") && inst.prefix.length === 0 : false,
            selfUsesBun: self.command === process.execPath && self.prefix.length === 1,
          });
        });
      },
    },
  ],
  model: (h) => ({
    hasInstalled: h.installed,
    installedEndsWithLauncher: h.installed,
    selfUsesBun: true,
  }),
  check: (_h, trace, expected) => {
    const obs = trace.find((o) => o.checkpoint === "result")?.value;
    return differs("bridge.cli.command_resolution", "result", obs, expected) ?? pass;
  },
  calibrations: [
    {
      name: "rejects-false-installed-positive",
      law: "bridge.cli.command_resolution",
      history: "uninstalled-home",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "result" ? { ...o, value: { hasInstalled: true, installedEndsWithLauncher: true, selfUsesBun: true } } : o
        ),
    },
  ],
});

defineOracle<"io" | "core", "io" | "core", { ok: boolean }>({
  id: "bridge-daemon-deep",
  owns: ["bridge/core/daemon.ts", "bridge/core/daemon-io.ts", "bridge/core/cli.ts"],
  law: {
    id: "bridge.daemon.deep_contracts",
    statement:
      "ErgaDaemon, daemon-io helpers, and CLI command resolution enforce lock/ownership, RPC routes, mounts, bridge messages, unmount/trash, restore, and turn-safe update contracts.",
    authority: "bridge/core/daemon.ts",
  },
  histories: {
    enumerated: [
      { name: "io", history: "io" },
      { name: "core", history: "core" },
    ],
  },
  model: () => ({ ok: true }),
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(h, observe) {
        if (h === "io") await runDaemonIoChecks();
        else await runDaemonCoreChecks();
        observe("res", { ok: true });
      },
    },
  ],
  check: (_h, trace, expected) =>
    differs("bridge.daemon.deep_contracts", "res", trace.find((o) => o.checkpoint === "res")?.value, expected) ?? pass,
  determinism: false,
  calibrations: [
    {
      name: "catches-daemon-deep-failure",
      law: "bridge.daemon.deep_contracts",
      history: "io",
      corrupt: (trace) => trace.map((o) => (o.checkpoint === "res" ? { ...o, value: { ok: false } } : o)),
    },
  ],
});
