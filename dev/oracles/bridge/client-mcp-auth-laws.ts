import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  cachedToken,
  clearToken,
  defaultOrigin,
  discoverAuth,
  ergaFetch,
  getAccessToken,
  isRemoteSession,
  oauthRefresh,
  saveToken,
  shouldOpenBrowser,
} from "../../../bridge/core/auth.ts";
import { ErgaBridgeClient } from "../../../bridge/core/bridge-client.ts";
import { runMcpServer } from "../../../bridge/core/mcp-server.ts";
import { defineOracle, differs, pass } from "../index.ts";
import { runBridgeAuthDeepChecks } from "./bridge-auth-checks.ts";
import { runBridgeClientDeepChecks, settleFast } from "./bridge-client-checks.ts";
import { runBridgeMcpDeepChecks, withMcpFetchStub } from "./bridge-mcp-checks.ts";
import { flushTurns, VirtualWebSocket, withControlledTimers, withEnv, withTempDir, withVirtualWebSocket } from "./helpers.ts";

// ================================================================ 3. bridge-client.ts error+close zombie reconnect & stale socket isolation

defineOracle<string>({
  id: "bridge-client-error-and-stale-socket-races",
  owns: ["bridge/core/bridge-client.ts"],
  law: {
    id: "bridge.client.error_and_stale_socket",
    statement:
      "When initial start() fails with error followed by close, start() rejects and schedules ZERO zombie reconnect timers; PING elicits PONG; PONG is ignored; invalid frames are dropped; stop() clears timers and closes the socket cleanly.",
    authority: "bridge/core/bridge-client.ts",
  },
  states: ["initial-error-no-zombie", "ping-pong-and-reconnect"],
  histories: {
    fixed: [{ name: "client-error-and-ping", history: "all", enters: ["initial-error-no-zombie", "ping-pong-and-reconnect"] }],
  },
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(_h, observe) {
        let initialRejected = false;
        let timersAfterInitialFail = -1;
        await withControlledTimers(async (timers) => {
          await withVirtualWebSocket(
            {
              onConnect: (ws) => {
                queueMicrotask(() => {
                  ws.serverError();
                  ws.serverClose(1006, "refused");
                });
              },
            },
            async () => {
              const client = new ErgaBridgeClient({
                origin: "https://erga.example.com",
                id: "c1",
                agent: "stub",
                label: "S",
                token: async () => "tok",
                onMessage: () => {},
              });
              try {
                const s = await settleFast(client.start(), "initial-fail start");
                if ("error" in s) initialRejected = true;
              } catch {
                initialRejected = true;
              }
              await flushTurns(3);
              timersAfterInitialFail = timers.count();
              client.stop();
            }
          );
        });
        observe("reach", "initial-error-no-zombie");

        // PING/PONG + updateSession + bind/unbind + reconnect after open
        const received: unknown[] = [];
        const statuses: boolean[] = [];
        let pongSent = false;
        let sendWhileClosed = true;
        let reconnectedHello: Record<string, unknown> | undefined;
        let reconnectedBind: Record<string, unknown> | undefined;
        let extraClientChecks: Record<string, unknown> = {};
        await withControlledTimers(async (timers) => {
          const sockets: VirtualWebSocket[] = [];
          await withVirtualWebSocket(
            {
              onConnect: (ws) => {
                sockets.push(ws);
                queueMicrotask(() => ws.serverOpen());
              },
            },
            async () => {
              const client = new ErgaBridgeClient({
                origin: "https://erga.example.com",
                id: "c2",
                agent: "stub",
                label: "S",
                doc: "d1",
                sessionId: "s1",
                threadId: "t1",
                cwd: "/repo",
                model: "m1",
                attached: true,
                token: async () => "tok",
                onMessage: (m) => received.push(m),
                onStatus: (s) => statuses.push(s),
              });
              sendWhileClosed = client.sendEvent("d1", { t: "text", delta: "drop" });
              await settleFast(client.start(), "client start");
              // start() when already connected is a no-op
              await settleFast(client.start(), "client start noop");
              const sentBindInitial = sockets[0]!.sentText.map((s) => JSON.parse(s) as Record<string, unknown>);
              const initialHello = sentBindInitial.find((f) => f.type === "hello");
              client.bind("d1", { label: "Doc", sessionId: "s1", threadId: "t1" });
              client.bind("d2", { label: "Doc2" }, { reconnect: true });
              const sendEvOk = client.sendEvent("d1", { t: "text", delta: "ok" });
              const turnDoneOk = client.turnDone("d1");
              client.updateSession({ sessionId: "s2", threadId: "t2", model: "m2" }, "d1");
              client.updateSession({ sessionId: "s2" }, "unbound-doc");
              sockets[0]!.serverSendText("ping");
              sockets[0]!.serverSendText("pong");
              sockets[0]!.serverSendText("not-json");
              sockets[0]!.serverSendText(JSON.stringify({ type: "reset", doc: "d1" }));
              pongSent = sockets[0]!.sentText.includes("pong");
              const ws0Sent = sockets[0]!.sentText.filter((s) => s.startsWith("{")).map((s) => JSON.parse(s) as Record<string, unknown>);
              const ws0Url = sockets[0]!.url;
              // Drop after open -> MUST schedule reconnect (default 300ms) & replay updated sessionId/threadId/model!
              sockets[0]!.serverClose(1006, "drop");
              const defaultReconnectMs = timers.delays()[0];
              timers.fireAll();
              await flushTurns(4);
              const sent2 = sockets[1]!.sentText.map((s) => JSON.parse(s) as Record<string, unknown>);
              reconnectedHello = sent2.find((f) => f.type === "hello");
              reconnectedBind = sent2.find((f) => f.type === "bind" && f.doc === "d1");
              client.unbind("d1");
              const unbindSent = sockets[1]!.sentText.some((s) => s.includes('"type":"unbind"') && s.includes('"doc":"d1"'));
              client.stop();

              // Custom reconnectMs overrides the base backoff delay cleanly.
              const fast = new ErgaBridgeClient({
                origin: "https://erga.example.com",
                id: "c-fast",
                agent: "stub",
                label: "Fast",
                reconnectMs: 40,
                token: async () => "tok",
                onMessage: () => {},
              });
              await settleFast(fast.start(), "fast start");
              sockets.at(-1)!.serverClose(1006, "fast-drop");
              const customReconnectMs = timers.delays()[0];
              fast.stop();

              extraClientChecks = {
                wsUrlWss: ws0Url === "wss://erga.example.com/api/agent/bridge",
                initialNoReconnect: !initialHello?.reconnect,
                bind1NoReconnect: ws0Sent.some((f) => f.type === "bind" && f.doc === "d1" && !f.reconnect),
                bind2Reconnect: ws0Sent.some((f) => f.type === "bind" && f.doc === "d2" && f.reconnect === true),
                sendEvOk: sendEvOk === true && ws0Sent.some((f) => f.type === "event" && f.doc === "d1"),
                turnDoneOk: turnDoneOk === true && ws0Sent.some((f) => f.type === "turn_done" && f.doc === "d1"),
                unbindSent,
                closedReason: sockets[1]!.closeCode === 1000 && sockets[1]!.closeReason === "closed",
                defaultReconnectMs: defaultReconnectMs === 300,
                customReconnectMs: customReconnectMs === 40,
              };
            }
          );
        });
        observe("reach", "ping-pong-and-reconnect");

        observe("result", {
          initialRejected,
          timersAfterInitialFail,
          sendWhileClosed,
          pongSent,
          receivedCount: received.length,
          statuses,
          reconnectedSessionId: reconnectedHello?.sessionId ?? null,
          reconnectedModel: reconnectedHello?.model ?? null,
          reconnectedBindSessionId: reconnectedBind?.sessionId ?? null,
          reconnectedBindThreadId: reconnectedBind?.threadId ?? null,
          reconnectedFlag: Boolean(reconnectedHello?.reconnect && reconnectedBind?.reconnect),
          extraClientChecks,
        });
      },
    },
  ],
  model: () => ({
    initialRejected: true,
    timersAfterInitialFail: 0,
    sendWhileClosed: false,
    pongSent: true,
    receivedCount: 1,
    statuses: [true, false, true, false],
    reconnectedSessionId: "s2",
    reconnectedModel: "m2",
    reconnectedBindSessionId: "s2",
    reconnectedBindThreadId: "t2",
    reconnectedFlag: true,
    extraClientChecks: {
      wsUrlWss: true,
      initialNoReconnect: true,
      bind1NoReconnect: true,
      bind2Reconnect: true,
      sendEvOk: true,
      turnDoneOk: true,
      unbindSent: true,
      closedReason: true,
      defaultReconnectMs: true,
      customReconnectMs: true,
    },
  }),
  check: (_h, trace, expected) => {
    const obs = trace.find((o) => o.checkpoint === "result")?.value;
    return differs("bridge.client.error_and_stale_socket", "result", obs, expected) ?? pass;
  },
  determinism: true,
  calibrations: [
    {
      name: "rejects-zombie-reconnect-after-failed-start",
      law: "bridge.client.error_and_stale_socket",
      history: "client-error-and-ping",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "result" ? { ...o, value: { ...(o.value as Record<string, unknown>), timersAfterInitialFail: 1 } } : o
        ),
    },
  ],
});

// ================================================================ 5. mcp-server.ts non-object JSON, EOF flush, ping/unknown/error/skill

defineOracle<string>({
  id: "bridge-mcp-server-framing-and-rpc",
  owns: ["bridge/core/mcp-server.ts"],
  law: {
    id: "bridge.mcp.framing_and_rpc",
    statement:
      "runMcpServer rejects non-object JSON with -32600 without crashing, handles invalid JSON with -32700, processes a final request without trailing newline at EOF, prepends local instructions on skill calls, and returns -32601 on unknown methods.",
    authority: "bridge/core/mcp-server.ts",
  },
  states: ["mcp-framing-and-rpc"],
  histories: {
    fixed: [{ name: "mcp-all", history: "all", enters: ["mcp-framing-and-rpc"] }],
  },
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(_h, observe) {
        const origin = "https://erga.example.com";
        const frames: Record<string, unknown>[] = [];
        await withTempDir("erga-mcp-rt-", async (home) => {
          await withEnv({ ERGA_HOME: home, ERGA_TOKEN: "tok-1" }, async () => {
            await withMcpFetchStub(
              home,
              (path) => (path === "/status" ? { ok: true, mounts: [] } : { ok: true, needsAuth: true }),
              async (_input, init) => {
                const body = JSON.parse(String(init?.body ?? "{}")) as { method?: string; params?: { name?: string } };
                if (body.method === "initialize") {
                  return new Response(
                    JSON.stringify({
                      jsonrpc: "2.0",
                      id: 1,
                      result: { instructions: "Acting as ada on https://erga.example.com.\n\nREMOTE-ONLY-OMITTED" },
                    }),
                    { status: 200 }
                  );
                }
                if (body.method === "tools/list") {
                  return new Response(
                    JSON.stringify({
                      jsonrpc: "2.0",
                      id: 1,
                      result: { tools: [{ name: "skill", description: "s", inputSchema: { type: "object" } }] },
                    }),
                    { status: 200 }
                  );
                }
                if (body.method === "tools/call" && body.params?.name === "skill") {
                  return new Response(
                    JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "SKILL-BODY" }] } }),
                    { status: 200 }
                  );
                }
                return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: "remote boom" } }), {
                  status: 200,
                });
              },
              async () => {
                const enc = new TextEncoder();
                const inputPayload =
                  [
                    "not-json",
                    "null",
                    "[1,2]",
                    JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
                    JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } }),
                    JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }),
                    JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" }),
                    JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "skill", arguments: {} } }),
                    JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "fail_tool", arguments: {} } }),
                    JSON.stringify({
                      jsonrpc: "2.0",
                      id: 8,
                      method: "tools/call",
                      params: {
                        name: "erga_api",
                        arguments: { tool: "skill", args: { document: "https://other.example.com/a/b" } },
                      },
                    }),
                    JSON.stringify({ jsonrpc: "2.0", id: 6, method: "bogus/method" }),
                  ].join("\n") +
                  "\n" +
                  JSON.stringify({ jsonrpc: "2.0", id: 7, method: "ping" }); // NO trailing newline!

                const origStream = Bun.stdin.stream;
                const origWrite = process.stdout.write;
                (Bun.stdin as unknown as { stream: () => ReadableStream<Uint8Array> }).stream = () =>
                  new ReadableStream<Uint8Array>({
                    start(c) {
                      c.enqueue(enc.encode(inputPayload));
                      c.close();
                    },
                  });
                process.stdout.write = ((chunk: string | Uint8Array) => {
                  const s = typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);
                  for (const line of s.split("\n")) {
                    if (line.trim()) frames.push(JSON.parse(line) as Record<string, unknown>);
                  }
                  return true;
                }) as typeof process.stdout.write;
                try {
                  await runMcpServer({
                    clientName: "test-mcp",
                    defaultOrigin: origin,
                    selfCmd: { command: "bun", prefix: ["bridge"] },
                    log: () => {},
                  });
                } finally {
                  (Bun.stdin as unknown as { stream: typeof origStream }).stream = origStream;
                  process.stdout.write = origWrite;
                }
              }
            );
          });
        });
        observe("reach", "mcp-framing-and-rpc");

        const byId = (id: number) => frames.find((f) => f.id === id);
        const initRes = byId(1)?.result as { instructions?: string } | undefined;
        const skillRes = byId(4)?.result as { content?: { text?: string }[] } | undefined;
        const failRes = byId(5)?.result as { isError?: boolean; content?: { text?: string }[] } | undefined;
        const bogusErr = byId(6)?.error as { code?: number } | undefined;
        const eofPing = byId(7)?.result;
        const switchedRes = byId(8)?.result as { content?: { text?: string }[] } | undefined;
        const sawToolsListChanged = frames.some((f) => f.jsonrpc === "2.0" && f.method === "notifications/tools/list_changed");

        observe("result", {
          parseErrorCount: frames.filter((f) => (f.error as { code?: number } | undefined)?.code === -32700).length,
          invalidReqCount: frames.filter((f) => (f.error as { code?: number } | undefined)?.code === -32600).length,
          initHasBothInstructions: Boolean(
            initRes?.instructions?.includes("## Local bridge (erga-bridge)") &&
              initRes?.instructions?.includes("No document is mounted now.") &&
              initRes?.instructions?.includes("Acting as ada on https://erga.example.com.") &&
              !initRes?.instructions?.includes("REMOTE-ONLY-OMITTED")
          ),
          pingOk: Boolean(byId(2)?.result),
          eofPingOk: Boolean(eofPing),
          skillPrependsLocal: Boolean(
            skillRes?.content?.length === 1 &&
              skillRes.content[0]?.text?.includes("## Local bridge (erga-bridge)") &&
              skillRes.content[0]?.text?.includes("# Erga documents")
          ),
          switchedOriginNotified: Boolean(switchedRes?.content?.length === 1 && sawToolsListChanged),
          remoteErrSurfaced: Boolean(failRes?.isError && failRes.content?.[0]?.text === "remote boom"),
          unknownMethodCode: bogusErr?.code ?? null,
        });
      },
    },
  ],
  model: () => ({
    parseErrorCount: 1,
    invalidReqCount: 2,
    initHasBothInstructions: true,
    pingOk: true,
    eofPingOk: true,
    skillPrependsLocal: true,
    switchedOriginNotified: true,
    remoteErrSurfaced: true,
    unknownMethodCode: -32601,
  }),
  check: (_h, trace, expected) => {
    const obs = trace.find((o) => o.checkpoint === "result")?.value;
    return differs("bridge.mcp.framing_and_rpc", "result", obs, expected) ?? pass;
  },
  determinism: true,
  calibrations: [
    {
      name: "rejects-dropped-eof-ping",
      law: "bridge.mcp.framing_and_rpc",
      history: "mcp-all",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "result" ? { ...o, value: { ...(o.value as Record<string, unknown>), eofPingOk: false } } : o)),
    },
  ],
});

// ================================================================ 6. auth.ts storage corruption, refresh, 401 retry & unified OAuth discovery

defineOracle<string>({
  id: "bridge-auth-storage-refresh-and-discovery",
  owns: ["bridge/core/auth.ts"],
  law: {
    id: "bridge.auth.storage_refresh_discovery",
    statement:
      "auth.ts tolerates null/corrupt token entries in defaultOrigin, supports concurrent saveToken writes without tmp collision, refreshes near-expiry tokens and 401 responses cleanly, clears unrefreshable tokens on 401, and discovers OAuth 2.1 metadata uniformly across standard Erga and Cloudflare Access while failing closed on 404/500.",
    authority: "bridge/core/auth.ts",
  },
  states: ["auth-storage-and-refresh", "auth-discovery"],
  histories: {
    fixed: [{ name: "auth-all", history: "all", enters: ["auth-storage-and-refresh", "auth-discovery"] }],
  },
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(_h, observe) {
        const origin = "https://erga.example.com";
        let result: Record<string, unknown> = {};
        await withTempDir("erga-auth-rt-", async (home) => {
          await withEnv({ ERGA_HOME: home, ERGA_TOKEN: undefined, ERGA_SERVER: undefined }, async () => {
            // 1. Corrupt auth.json with a null entry inside tokens -> defaultOrigin must not crash!
            const authFile = join(home, "state", "auth.json");
            saveToken({
              origin,
              clientName: "c1",
              clientId: "cid1",
              accessToken: "t1",
              expiresAt: Date.now() + 60_000,
            });
            writeFileSync(authFile, JSON.stringify({ tokens: { bad: null, good: { origin, expiresAt: Date.now() + 10_000 } } }));
            const defOriginAfterNull = defaultOrigin();

            // 2. Rapid concurrent-ish saveToken calls in same ms must never fail with ENOENT
            let saveErr = false;
            try {
              for (let i = 0; i < 8; i++) {
                saveToken({
                  origin,
                  clientName: `cli-${i}`,
                  clientId: `cid-${i}`,
                  accessToken: `tok-${i}`,
                  refreshToken: `ref-${i}`,
                  expiresAt: Date.now() + 300_000,
                  tokenEndpoint: `${origin}/oauth/token`,
                });
              }
            } catch {
              saveErr = true;
            }

            // 3. Near-expiry refresh via getAccessToken + 401 refresh retry via ergaFetch + clearToken on double-401
            saveToken({
              origin,
              clientName: "refresh-cli",
              clientId: "cid-r",
              accessToken: "old-tok",
              refreshToken: "ref-1",
              expiresAt: Date.now() + 10_000, // inside 30s window -> triggers refresh
              tokenEndpoint: `${origin}/oauth/token`,
            });
            const tokRefreshed = await getAccessToken(origin, "refresh-cli", {
              fetch: async (url) => {
                if (url === `${origin}/oauth/token`) {
                  return new Response(JSON.stringify({ access_token: "new-tok", refresh_token: "ref-2", expires_in: 3600 }), {
                    status: 200,
                  });
                }
                return new Response("", { status: 404 });
              },
            });
            const savedAfterRefresh = cachedToken(origin, "refresh-cli");

            // 401 on ergaFetch triggers refresh & succeeds on retry
            let apiCalls = 0;
            const retryRes = await ergaFetch(
              origin,
              "refresh-cli",
              "/api/ping",
              {},
              {
                fetch: async (url, init) => {
                  if (url === `${origin}/oauth/token`) {
                    return new Response(JSON.stringify({ access_token: "tok-3", expires_in: 3600 }), { status: 200 });
                  }
                  apiCalls++;
                  const auth = new Headers(init?.headers).get("Authorization");
                  return auth === "Bearer tok-3" ? new Response("ok", { status: 200 }) : new Response("no", { status: 401 });
                },
              }
            );

            // Double 401 (refresh fails) clears token!
            const failRes = await ergaFetch(
              origin,
              "refresh-cli",
              "/api/ping",
              {},
              {
                fetch: async (url) =>
                  url === `${origin}/oauth/token` ? new Response("bad", { status: 400 }) : new Response("no", { status: 401 }),
              }
            );
            const clearedAfter401 = cachedToken(origin, "refresh-cli") === null;
            clearToken(origin, "cli-0");
            const clearedExplicit = cachedToken(origin, "cli-0") === null;
            observe("reach", "auth-storage-and-refresh");

            // 4. Unified OAuth 2.1 discovery (standard Erga 200, 401 -> resource_metadata -> Access AS, 404/500 fail closed) + oauthRefresh
            let err500Threw = false;
            try {
              await discoverAuth(origin, async () => new Response("err", { status: 500 }));
            } catch {
              err500Threw = true;
            }
            let err404Threw = false;
            try {
              await discoverAuth(origin, async () => new Response("Not found", { status: 404 }));
            } catch (e) {
              err404Threw = e instanceof Error && e.message.includes("has no sign-in for apps");
            }
            const ergaDisc = await discoverAuth(origin, async (url) => {
              if (url === `${origin}/.well-known/oauth-authorization-server`) {
                return new Response(
                  JSON.stringify({
                    issuer: origin,
                    authorization_endpoint: `${origin}/oauth/authorize`,
                    token_endpoint: `${origin}/oauth/token`,
                    registration_endpoint: `${origin}/oauth/register`,
                  }),
                  { status: 200 }
                );
              }
              return new Response("", { status: 404 });
            });
            const accessDisc = await discoverAuth(origin, async (url) => {
              if (url.endsWith("/.well-known/oauth-authorization-server") && url.startsWith(origin)) {
                return new Response("unauth", {
                  status: 401,
                  headers: { "www-authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"` },
                });
              }
              if (url.endsWith("/.well-known/oauth-protected-resource")) {
                return new Response(JSON.stringify({ authorization_servers: ["https://as.example.com/"] }), { status: 200 });
              }
              return new Response(
                JSON.stringify({
                  authorization_endpoint: "https://as.example.com/auth",
                  token_endpoint: "https://as.example.com/token",
                  registration_endpoint: "https://as.example.com/reg",
                }),
                { status: 200 }
              );
            });
            const oauthRefBad = await oauthRefresh(origin, "cid", "r", {
              tokenEndpoint: `${origin}/oauth/token`,
              fetch: async () => new Response(JSON.stringify({}), { status: 200 }),
            });
            const remoteEnvChecks = {
              ergaRemote: isRemoteSession({ ERGA_REMOTE: "1" }, "darwin") === true,
              ssh: isRemoteSession({ SSH_TTY: "/dev/pts/0" }, "darwin") === true,
              darwinLocal: isRemoteSession({}, "darwin") === false,
              linuxHeadless: isRemoteSession({}, "linux") === true,
              linuxWayland: isRemoteSession({ WAYLAND_DISPLAY: "wayland-0" }, "linux") === false,
              openFalse: shouldOpenBrowser({ open: false, env: {}, platform: "darwin" }) === false,
            };
            observe("reach", "auth-discovery");

            result = {
              defOriginAfterNull,
              saveErr,
              tokRefreshed,
              savedRefreshToken: savedAfterRefresh?.refreshToken ?? null,
              retryOk: retryRes.status === 200 && apiCalls === 2,
              failStatus: failRes.status,
              clearedAfter401,
              clearedExplicit,
              err500Threw,
              err404Threw,
              ergaDiscEndpointsOk:
                ergaDisc.authorization_endpoint === `${origin}/oauth/authorize` &&
                ergaDisc.token_endpoint === `${origin}/oauth/token` &&
                ergaDisc.registration_endpoint === `${origin}/oauth/register`,
              accessDiscEndpointsOk:
                accessDisc.authorization_endpoint === "https://as.example.com/auth" &&
                accessDisc.token_endpoint === "https://as.example.com/token" &&
                accessDisc.registration_endpoint === "https://as.example.com/reg",
              oauthRefBadNull: oauthRefBad.tokens === null,
              remoteEnvChecks,
            };
          });
        });
        observe("result", result);
      },
    },
  ],
  model: () => ({
    defOriginAfterNull: "https://erga.example.com",
    saveErr: false,
    tokRefreshed: "new-tok",
    savedRefreshToken: "ref-2",
    retryOk: true,
    failStatus: 401,
    clearedAfter401: true,
    clearedExplicit: true,
    err500Threw: true,
    err404Threw: true,
    ergaDiscEndpointsOk: true,
    accessDiscEndpointsOk: true,
    oauthRefBadNull: true,
    remoteEnvChecks: {
      ergaRemote: true,
      ssh: true,
      darwinLocal: true,
      linuxHeadless: true,
      linuxWayland: true,
      openFalse: true,
    },
  }),
  check: (_h, trace, expected) => {
    const obs = trace.find((o) => o.checkpoint === "result")?.value;
    return differs("bridge.auth.storage_refresh_discovery", "result", obs, expected) ?? pass;
  },
  determinism: true,
  calibrations: [
    {
      name: "rejects-leaked-token-after-401",
      law: "bridge.auth.storage_refresh_discovery",
      history: "auth-all",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "result" ? { ...o, value: { ...(o.value as Record<string, unknown>), clearedAfter401: false } } : o
        ),
    },
  ],
});

// ================================================================ 7. Deep behavioral checks across bridge-client, mcp-server & auth

defineOracle<"client" | "mcp" | "auth", "client" | "mcp" | "auth", { ok: boolean }>({
  id: "bridge-client-mcp-auth-deep",
  owns: ["bridge/core/bridge-client.ts", "bridge/core/mcp-server.ts", "bridge/core/auth.ts"],
  law: {
    id: "bridge.client_mcp_auth_deep",
    statement:
      "ErgaBridgeClient buffers/coalesces/replays busy frames and isolates stale sockets; runMcpServer routes origins, caches catalogs, and triggers daemon auth; auth.ts enforces PKCE/state/HTML-escaping across loopback and remote OAuth flows.",
    authority: "bridge/core/bridge-client.ts; bridge/core/mcp-server.ts; bridge/core/auth.ts",
  },
  histories: {
    enumerated: [
      { name: "client", history: "client" },
      { name: "mcp", history: "mcp" },
      { name: "auth", history: "auth" },
    ],
  },
  model: () => ({ ok: true }),
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(h, observe) {
        if (h === "client") await runBridgeClientDeepChecks();
        else if (h === "mcp") await runBridgeMcpDeepChecks();
        else await runBridgeAuthDeepChecks();
        observe("res", { ok: true });
      },
    },
  ],
  check: (_h, trace, expected) => {
    const obs = trace.find((o) => o.checkpoint === "res")?.value;
    return differs("bridge.client_mcp_auth_deep", "res", obs, expected) ?? pass;
  },
  determinism: true,
  calibrations: [
    {
      name: "catches-deep-failure",
      law: "bridge.client_mcp_auth_deep",
      history: "client",
      corrupt: (trace) => trace.map((o) => (o.checkpoint === "res" ? { ...o, value: { ok: false } } : o)),
    },
  ],
});
