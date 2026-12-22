// Erga Oracle for the Bridge Daemon and its IO:
//   - bridge/core/daemon.ts and its parts, daemon-agents.ts, daemon-folders.ts, daemon-updates.ts and daemon-socket.ts (global bridge doc routing [F1], reconnect bind [F2], reset sync [F3], attached pane activeTurns [F4],
//     model frame forwarding [F5], disconnectByFilter origin [F6])
//   - bridge/core/daemon-io.ts (parseDocumentRef, moveToTrash collision [D4], resolveDocument /d/<id> fallback [D5], withoutHcTerminalIdentity)
//   - bridge/core/bridge-client.ts, bridge/core/mcp-server.ts and bridge/core/cli.ts: the deep law here; the client's and the
//     MCP server's own laws are in ./client-mcp-auth-laws.ts.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { AttachTarget } from "../../../bridge/attach/detect.ts";
import type { AttachIO } from "../../../bridge/attach/driver.ts";
import {
  attachmentFileName,
  moveToTrash,
  parseDocumentRef,
  resolveDocument,
  saveAttachmentsToDisk,
  withoutHcTerminalIdentity,
} from "../../../bridge/core/daemon-io.ts";
import { ErgaDaemon } from "../../../bridge/core/daemon.ts";
import { sha256Hex, writePinnedOrigin } from "../../../bridge/core/updater.ts";
import { defineOracle, differs, pass } from "../index.ts";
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

// ================================================================ 1. ErgaDaemon routing, reconnect, reset, attached busy, model & origin filter (F1-F6)

type DaemonScenario =
  | "global-doc-routing"
  | "reconnect-bind-flag"
  | "reset-reconnect-session"
  | "attached-pane-busy-update"
  | "model-frame-forwarded"
  | "disconnect-origin-filter";

defineOracle({
  id: "bridge-daemon-routing-and-control",
  owns: ["bridge/core/daemon.ts", "bridge/core/daemon-agents.ts", "bridge/core/bridge-client.ts"],
  law: {
    id: "bridge.daemon.routing_and_control",
    statement:
      "ErgaDaemon routes unbound global prompt events/turn_done with the prompt's doc, sends bind with reconnect:true on restore, syncs rotated sessionId/threadId across WS reconnect, tracks attached pane turns in activeTurns to defer updates, forwards model frames to handle.setModel, and filters disconnectByFilter by origin.",
    authority: "bridge/core/daemon-agents.ts",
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
                    await daemon.agents.connect({ id: "global-1", origin, agent: "stub" });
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
                    await daemon.agents.connect({ id: "c1", origin, agent: "stub" });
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
                        await daemon.agents.connect({ id: "att-1", origin, attach });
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
                        await daemon.updates.apply({ version: "v2", sha256: sha });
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
                          await daemon.agents.connect({ id: "c1", document: `${origin}/ada/notes`, agent: "stub", reconnect: true });
                          const sent = bridgeSockets[0]!.sentText.map((s) => JSON.parse(s) as Record<string, unknown>);
                          const hello = sent.find((f) => f.type === "hello");
                          const bind = sent.find((f) => f.type === "bind");
                          observe("result", { helloReconnect: Boolean(hello?.reconnect), bindReconnect: Boolean(bind?.reconnect) });
                        } else if (scenario === "reset-reconnect-session") {
                          await daemon.agents.connect({ id: "c1", document: `${origin}/ada/notes`, agent: "stub" });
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
                          await daemon.agents.connect({ id: "c1", document: `${origin}/ada/notes`, agent: "stub" });
                          const res = await daemon.agents.disconnectByFilter({ doc: "doc-1", origin: "https://other.example.com" });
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

// ================================================================ 2. Daemon IO helpers (moveToTrash, resolveDocument, parseDocumentRef, env)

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

defineOracle<"io" | "core", "io" | "core", { ok: boolean }>({
  id: "bridge-daemon-deep",
  owns: [
    "bridge/core/daemon.ts",
    "bridge/core/daemon-agents.ts",
    "bridge/core/daemon-folders.ts",
    "bridge/core/daemon-updates.ts",
    "bridge/core/daemon-socket.ts",
    "bridge/core/daemon-io.ts",
    "bridge/core/cli.ts",
  ],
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
