// Deep behavioral checks for bridge/core/mcp-server.ts wired into client-mcp-auth-laws.ts.

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { saveToken } from "../../../bridge/core/auth.ts";
import { daemonSocketPath } from "../../../bridge/core/daemon-io.ts";
import { runMcpServer } from "../../../bridge/core/mcp-server.ts";
import { flushTurns, withEnv, withTempDir } from "./helpers.ts";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg);
}

/** Stubs both Bun Unix-socket `daemonRpc` calls (by creating the socket marker file) and HTTP fetches in-memory. */
export async function withMcpFetchStub<T>(
  home: string,
  daemonHandler: (path: string, body: Record<string, unknown> | null) => unknown,
  httpHandler: (input: string | URL | Request, init?: RequestInit) => Promise<Response> | Response,
  fn: (daemonCalls: { path: string; body: Record<string, unknown> | null }[]) => Promise<T>
): Promise<T> {
  const sock = daemonSocketPath(home);
  mkdirSync(dirname(sock), { recursive: true });
  writeFileSync(sock, "");
  const daemonCalls: { path: string; body: Record<string, unknown> | null }[] = [];
  const orig = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit & { unix?: string }) => {
    if (init?.unix) {
      const path = new URL(String(input)).pathname;
      const body = init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
      daemonCalls.push({ path, body });
      return Response.json(daemonHandler(path, body));
    }
    return httpHandler(input, init);
  }) as typeof fetch;
  try {
    return await fn(daemonCalls);
  } finally {
    globalThis.fetch = orig;
  }
}

async function driveMcp(chunks: string[], opts: Parameters<typeof runMcpServer>[0]): Promise<Record<string, unknown>[]> {
  const enc = new TextEncoder();
  const frames: Record<string, unknown>[] = [];
  const origStream = Bun.stdin.stream;
  const origWrite = process.stdout.write;
  (Bun.stdin as unknown as { stream: () => ReadableStream<Uint8Array> }).stream = () =>
    new ReadableStream<Uint8Array>({
      start(c) {
        for (const ch of chunks) c.enqueue(enc.encode(ch));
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
    await runMcpServer(opts);
  } finally {
    (Bun.stdin as unknown as { stream: typeof origStream }).stream = origStream;
    process.stdout.write = origWrite;
  }
  return frames;
}

/** Feeds JSON-RPC requests one-by-one, waiting for each request's reply before sending the next (deterministic cache/origin sequencing). */
async function driveMcpSequential(
  requests: Record<string, unknown>[],
  opts: Parameters<typeof runMcpServer>[0]
): Promise<Record<string, unknown>[]> {
  const enc = new TextEncoder();
  const frames: Record<string, unknown>[] = [];
  const origStream = Bun.stdin.stream;
  const origWrite = process.stdout.write;
  let ctrl!: ReadableStreamDefaultController<Uint8Array>;
  let waitId: number | string | null = null;
  let onReplied: (() => void) | null = null;
  (Bun.stdin as unknown as { stream: () => ReadableStream<Uint8Array> }).stream = () =>
    new ReadableStream<Uint8Array>({
      start(c) {
        ctrl = c;
      },
    });
  process.stdout.write = ((chunk: string | Uint8Array) => {
    const s = typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);
    for (const line of s.split("\n")) {
      if (!line.trim()) continue;
      const f = JSON.parse(line) as Record<string, unknown>;
      frames.push(f);
      if (waitId !== null && f.id === waitId && onReplied) {
        const fn = onReplied;
        waitId = null;
        onReplied = null;
        fn();
      }
    }
    return true;
  }) as typeof process.stdout.write;
  try {
    const running = runMcpServer(opts);
    for (const req of requests) {
      const done =
        req.id !== undefined && req.id !== null
          ? new Promise<void>((r) => {
              waitId = req.id as number | string;
              onReplied = r;
            })
          : null;
      const line = `${JSON.stringify(req)}\n`;
      // Split first request into two chunks to also exercise streaming buffer reassembly
      if (req.id === 10) {
        ctrl.enqueue(enc.encode(line.slice(0, 25)));
        ctrl.enqueue(enc.encode(line.slice(25)));
      } else {
        ctrl.enqueue(enc.encode(line));
      }
      if (done) {
        const res = await Promise.race([done.then(() => "replied" as const), flushTurns(12).then(() => "missing" as const)]);
        if (res === "missing") throw new Error(`MCP request id=${String(req.id)} got no reply`);
      }
    }
    ctrl.close();
    await running;
  } finally {
    (Bun.stdin as unknown as { stream: typeof origStream }).stream = origStream;
    process.stdout.write = origWrite;
  }
  return frames;
}

export async function runBridgeMcpDeepChecks(): Promise<void> {
  const originA = "https://a.example.com";
  const originB = "https://b.example.com";
  const originC = "https://c.example.com";

  // 1. Unauthenticated flow: no token -> initialize omits remote instructions, shows mounted docs, tools/list returns FALLBACK_API_TOOL without hitting /mcp, tools/call asks daemon /auth/start and returns needsAuth!
  await withTempDir("erga-mcp-unauth-", async (home) => {
    await withEnv({ ERGA_HOME: home, ERGA_TOKEN: undefined, ERGA_SERVER: originA }, async () => {
      let fetchCount = 0;
      await withMcpFetchStub(
        home,
        (path, body) => {
          if (path === "/status") {
            return { ok: true, mounts: [{ url: `${originA}/ada/one`, dir: "/tmp/one" }] };
          }
          if (path === "/auth/start") {
            return { ok: true, needsAuth: true, origin: body?.origin, verificationUriComplete: `${body?.origin}/oauth/approve` };
          }
          return { ok: false };
        },
        async () => {
          fetchCount++;
          return new Response("should not fetch", { status: 500 });
        },
        async (daemonCalls) => {
          const frames = await driveMcp(
            [
              "   \n", // blank line ignored
              `${JSON.stringify({ jsonrpc: "2.0", id: null, method: "ping" })}\n`, // null id ignored
              `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`, // undefined id ignored
              "bad-json\n",
              '"string-req"\n',
              `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" })}\n`, // omitted protocolVersion -> default
              `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`,
              `${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "erga_api", arguments: { tool: "documents", server: `${originB}/path` } } })}\n`,
              `${JSON.stringify({ jsonrpc: "2.0", id: 4, method: "unknown/op" })}`, // EOF without newline
            ],
            { clientName: "mcp-test", selfCmd: { command: "bun", prefix: ["bridge"] }, log: () => {} }
          );

          assert(fetchCount === 0, "unauthenticated initialize & tools/list skip remote /mcp");
          const parseErr = frames.find((f) => (f.error as { code?: number } | undefined)?.code === -32700);
          assert(
            parseErr?.jsonrpc === "2.0" && parseErr?.id === null && (parseErr.error as { message: string }).message === "Parse error",
            "exact -32700 Parse error"
          );
          const invReq = frames.find((f) => (f.error as { code?: number } | undefined)?.code === -32600);
          assert(
            invReq?.jsonrpc === "2.0" && invReq?.id === null && (invReq.error as { message: string }).message === "Invalid Request",
            "exact -32600 Invalid Request"
          );
          // Exactly 6 frames: parseErr, invReq, id 1, id 2, id 3, id 4 (blank line + null/undefined id notifications produce ZERO frames!)
          assert(frames.length === 6, `expected 6 frames (ignoring blanks & notifications), got ${frames.length}`);
          const f1 = frames.find((f) => f.id === 1)!;
          assert(f1.jsonrpc === "2.0", "ok response carries jsonrpc 2.0");

          const init = frames.find((f) => f.id === 1)!.result as {
            protocolVersion: string;
            capabilities: { tools: { listChanged: boolean } };
            serverInfo: { name: string; title: string; version: string };
            instructions: string;
          };
          assert(
            init.protocolVersion === "2025-06-18" &&
              init.capabilities.tools.listChanged === true &&
              init.serverInfo.name === "erga" &&
              init.serverInfo.title === "Erga" &&
              init.serverInfo.version === "0.2.0",
            "initialize default protocolVersion, capabilities, serverInfo"
          );
          assert(
            init.instructions.includes("- https://a.example.com/ada/one → /tmp/one") && !init.instructions.includes("Acting as "),
            "initialize lists mounted docs and omits empty remote identity"
          );

          const list = frames.find((f) => f.id === 2)!.result as { tools: { name: string }[] };
          assert(list.tools.length === 1 && list.tools[0]!.name === "erga_api", "unauthenticated tools/list returns FALLBACK_API_TOOL");

          const call = frames.find((f) => f.id === 3)!.result as { content: { text: string }[]; isError?: boolean };
          const authJson = JSON.parse(call.content[0]!.text) as { needsAuth?: boolean; origin?: string };
          assert(
            authJson.needsAuth === true && authJson.origin === originB && !call.isError,
            "unauthenticated tools/call routes server arg & returns daemon needsAuth"
          );
          assert(
            daemonCalls.some((c) => c.path === "/status") &&
              daemonCalls.some((c) => c.path === "/auth/start" && c.body?.origin === originB),
            "daemon /status and /auth/start called with normalized server origin"
          );

          const unkFrame = frames.find((f) => f.id === 4)!;
          const unk = unkFrame.error as { code: number; message: string };
          assert(
            unkFrame.jsonrpc === "2.0" && unk.code === -32601 && unk.message === "Method not found: unknown/op",
            "exact -32601 message"
          );
          // No daemon socket at all -> mounted() returns [] ("No document is mounted now.")
          await withTempDir("erga-mcp-nosock-", async (emptyHome) => {
            await withEnv({ ERGA_HOME: emptyHome, ERGA_TOKEN: undefined, ERGA_SERVER: originA }, async () => {
              const fNoSock = await driveMcp([JSON.stringify({ jsonrpc: "2.0", id: 5, method: "initialize" })], {
                clientName: "mcp-test",
                selfCmd: { command: "bun", prefix: ["bridge"] },
                log: () => {},
              });
              const i5 = fNoSock.find((f) => f.id === 5)!.result as { instructions: string };
              assert(
                i5.instructions.includes("No document is mounted now.") && !i5.instructions.endsWith("\n\n"),
                "no daemon socket defaults mounted() to [] & single EOF line processed"
              );
            });
          });
        }
      );

      // Unauthenticated tools/call when daemon /auth/start returns needsAuth:false falls through to remoteMcp -> Not signed in error
      await withMcpFetchStub(
        home,
        (path) => (path === "/status" ? { ok: true, mounts: [] } : { ok: true, needsAuth: false }),
        async () => new Response("nope", { status: 500 }),
        async () => {
          const fNoNeed = await driveMcp(
            [`${JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "documents" } })}\n`],
            { clientName: "mcp-test", selfCmd: { command: "bun", prefix: ["bridge"] }, log: () => {} }
          );
          const r9 = fNoNeed.find((f) => f.id === 9)!.result as { isError?: boolean; content: { text: string }[] };
          assert(r9.isError === true && r9.content[0]!.text.includes("Not signed in"), "needsAuth:false falls through to remoteMcp error");
        }
      );
    });
  });

  // 2. Authenticated flow (via cachedToken, no ERGA_TOKEN!): request headers/method/path, caching, originForArgs (server, document, remoteArgs.document, invalid scheme fallback), tools/list_changed only when catalog newly loaded, HTTP error, empty error/result fallbacks, skill without content array, chunked input
  await withTempDir("erga-mcp-auth-", async (home) => {
    await withEnv({ ERGA_HOME: home, ERGA_TOKEN: undefined, ERGA_SERVER: undefined }, async () => {
      for (const orig of [originA, originB, originC]) {
        saveToken({
          origin: orig,
          clientName: "mcp-cached",
          clientId: "cid",
          accessToken: `tok-${orig}`,
          expiresAt: Date.now() + 600_000,
        });
      }

      const seenCalls: {
        url: string;
        method: string;
        ct: string | null;
        accept: string | null;
        jsonrpc: string;
        rpcId: number;
        rpcMethod: string;
        params: Record<string, unknown>;
      }[] = [];
      const logs: string[] = [];
      let failCatalogForA = false;
      let nextCallMode: "ok" | "empty-res" | "empty-err" | "http-502" | "skill-no-content" | "throw-str" = "ok";

      await withMcpFetchStub(
        home,
        (path) => (path === "/status" ? { ok: true, mounts: [{ url: `${originA}/ada/m`, dir: "/tmp/m" }] } : { ok: true }),
        async (input, init) => {
          const url = String(input);
          const hdrs = new Headers(init?.headers);
          const body = JSON.parse(String(init?.body ?? "{}")) as {
            jsonrpc: string;
            id: number;
            method: string;
            params: Record<string, unknown>;
          };
          seenCalls.push({
            url,
            method: init?.method ?? "GET",
            ct: hdrs.get("content-type"),
            accept: hdrs.get("accept"),
            jsonrpc: body.jsonrpc,
            rpcId: body.id,
            rpcMethod: body.method,
            params: body.params,
          });
          if (body.method === "initialize") {
            if (failCatalogForA && url.startsWith(originA)) return new Response("down", { status: 503 });
            return Response.json({
              jsonrpc: "2.0",
              id: 1,
              result: { instructions: url.startsWith(originA) ? "Acting as ada on https://a.example.com.\n\nREMOTE-ONLY" : 123 },
            });
          }
          if (body.method === "tools/list") {
            if (url.startsWith(originC)) return Response.json({ jsonrpc: "2.0", id: 1, result: {} });
            return Response.json({
              jsonrpc: "2.0",
              id: 1,
              result: { tools: [{ name: "documents", description: "docs", inputSchema: { type: "object" } }] },
            });
          }
          if (body.method === "tools/call") {
            if (nextCallMode === "throw-str") throw "raw-string-err";
            if (nextCallMode === "http-502") return new Response("bad gateway text", { status: 502 });
            if (nextCallMode === "empty-err") return Response.json({ jsonrpc: "2.0", id: 1, error: {} });
            if (nextCallMode === "empty-res") return Response.json({ jsonrpc: "2.0", id: 1 });
            if (nextCallMode === "skill-no-content") return Response.json({ jsonrpc: "2.0", id: 1, result: {} });
            return Response.json({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: `ok:${url}` }] } });
          }
          return new Response("nope", { status: 404 });
        },
        async () => {
          // Sequential requests (waiting for each reply) verify exact cache reuse, origin switching, instruction clearing, and list_changed emission
          const frames1 = await driveMcpSequential(
            [
              { jsonrpc: "2.0", id: 10, method: "initialize", params: { protocolVersion: "2025-11-05" } },
              { jsonrpc: "2.0", id: 11, method: "tools/list" }, // cache hit -> 0 extra fetches!
              // Direct call with args.document pointing to originB (switches origin -> clears cache & remoteInstructions -> loads B -> notifies!)
              {
                jsonrpc: "2.0",
                id: 12,
                method: "tools/call",
                params: { name: "documents", arguments: { document: `${originB}/u/s`, extra: 1 } },
              },
              // initialize now on originB MUST NOT leak originA's INSTR-A!
              { jsonrpc: "2.0", id: 120, method: "initialize" },
              // Second call on originB with non-string document -> stays on originB (already cached -> NO second tools/list_changed!)
              { jsonrpc: "2.0", id: 13, method: "tools/call", params: { name: "documents", arguments: { document: 42 } } },
              // Call with erga_api & non-http server ("ftp://bad") and omitted args -> falls back to currentOrigin (originB!) with {}
              {
                jsonrpc: "2.0",
                id: 14,
                method: "tools/call",
                params: { name: "erga_api", arguments: { tool: "documents", server: "ftp://bad" } },
              },
              // Switch to originC which returns missing result.tools -> NO list_changed emitted for C!
              {
                jsonrpc: "2.0",
                id: 15,
                method: "tools/call",
                params: { name: "erga_api", arguments: { tool: "documents", args: { document: `${originC}/u/s` } } },
              },
            ],
            {
              clientName: "mcp-cached",
              defaultOrigin: `${originA}/ignored/path`,
              selfCmd: { command: "bun", prefix: ["bridge"] },
              log: (s) => logs.push(s),
            }
          );

          // Check remoteMcp exact HTTP & JSON-RPC shape (including initialize clientInfo & protocolVersion)
          const firstCall = seenCalls[0]!;
          assert(
            firstCall.url === `${originA}/mcp` &&
              firstCall.method === "POST" &&
              firstCall.ct === "application/json" &&
              firstCall.accept === "application/json" &&
              firstCall.jsonrpc === "2.0" &&
              firstCall.rpcId === 1 &&
              firstCall.rpcMethod === "initialize" &&
              firstCall.params.protocolVersion === "2025-06-18" &&
              (firstCall.params.clientInfo as { name?: string } | undefined)?.name === "mcp-cached",
            "remoteMcp sends POST /mcp with JSON-RPC 2.0, clientInfo, Content-Type & Accept"
          );

          // initialize echoed protocolVersion & combined local (mounted!) + remote identity without remote-only duplication
          const init10 = frames1.find((f) => f.id === 10)!.result as { protocolVersion: string; instructions: string };
          assert(
            init10.protocolVersion === "2025-11-05" &&
              init10.instructions.includes("- https://a.example.com/ada/m → /tmp/m") &&
              init10.instructions.includes("Acting as ada on https://a.example.com.") &&
              !init10.instructions.includes("REMOTE-ONLY"),
            "initialize echoes protocolVersion & joins mounted local guide + remote identity"
          );
          const init120 = frames1.find((f) => f.id === 120)!.result as { instructions: string };
          assert(
            !init120.instructions.includes("Acting as ada on https://a.example.com.") && !init120.instructions.endsWith("\n\n"),
            "switching origin clears prior remoteInstructions & ignores non-string instructions"
          );

          // Verify direct tool call forwarded its own arguments (extra: 1), and erga_api with omitted args sent {}
          const call12 = seenCalls.find((c) => c.rpcMethod === "tools/call" && c.url === `${originB}/mcp`);
          const call14 = seenCalls.filter((c) => c.rpcMethod === "tools/call" && c.url === `${originB}/mcp`).at(-1);
          assert(
            (call12?.params.arguments as { extra?: number } | undefined)?.extra === 1 && JSON.stringify(call14?.params.arguments) === "{}",
            "direct tools/call forwards arguments intact & erga_api omits absent args as {}"
          );

          // tools/list returned cached remote tools (initialize fetched list once; tools/list did NOT fetch again!)
          const listCallsA = seenCalls.filter((c) => c.url === `${originA}/mcp` && c.rpcMethod === "tools/list");
          assert(listCallsA.length === 1, "tools/list reuses remoteToolsCache on same origin");
          const l11 = frames1.find((f) => f.id === 11)!.result as { tools: { name: string }[] };
          assert(l11.tools.length === 1 && l11.tools[0]!.name === "documents", "tools/list returns cached remote tools");

          // id 12 routed to originB; id 13 (relative document) & id 14 (ftp:// server) stayed on originB; id 15 routed to originC
          const r12 = frames1.find((f) => f.id === 12)!.result as { content: { text: string }[] };
          const r13 = frames1.find((f) => f.id === 13)!.result as { content: { text: string }[] };
          const r14 = frames1.find((f) => f.id === 14)!.result as { content: { text: string }[] };
          const r15 = frames1.find((f) => f.id === 15)!.result as { content: { text: string }[] };
          assert(
            r12.content[0]!.text === `ok:${originB}/mcp` &&
              r13.content[0]!.text === `ok:${originB}/mcp` &&
              r14.content[0]!.text === `ok:${originB}/mcp` &&
              r15.content[0]!.text === `ok:${originC}/mcp`,
            "originForArgs resolves args.document, remoteArgs.document, ignores non-http & preserves activeOrigin"
          );

          // Exactly ONE list_changed notification (for originB; NOT for 2nd call on B, NOT for C which returned empty tools!)
          const notifs = frames1.filter((f) => f.method === "notifications/tools/list_changed");
          assert(notifs.length === 1, `expected exactly 1 list_changed notification, got ${notifs.length}`);

          // Test error/fallback branches in fresh short runs
          nextCallMode = "empty-err";
          const fErr = await driveMcp(
            [`${JSON.stringify({ jsonrpc: "2.0", id: 20, method: "tools/call", params: { name: "documents" } })}\n`],
            { clientName: "mcp-cached", defaultOrigin: originA, selfCmd: { command: "bun", prefix: ["bridge"] }, log: () => {} }
          );
          const r20 = fErr.find((f) => f.id === 20)!.result as { isError?: boolean; content: { text: string }[] };
          assert(r20.isError === true && r20.content[0]!.text === "Erga MCP error", "missing error.message defaults to Erga MCP error");

          nextCallMode = "empty-res";
          const fEmptyRes = await driveMcp(
            [`${JSON.stringify({ jsonrpc: "2.0", id: 21, method: "tools/call", params: { name: "documents" } })}\n`],
            { clientName: "mcp-cached", defaultOrigin: originA, selfCmd: { command: "bun", prefix: ["bridge"] }, log: () => {} }
          );
          const r21 = fEmptyRes.find((f) => f.id === 21)!.result as { content: { text: string }[] };
          assert(r21.content[0]!.text === "ok", "missing answer.result defaults to ok");

          nextCallMode = "http-502";
          const f502 = await driveMcp(
            [`${JSON.stringify({ jsonrpc: "2.0", id: 22, method: "tools/call", params: { name: "documents" } })}\n`],
            { clientName: "mcp-cached", defaultOrigin: originA, selfCmd: { command: "bun", prefix: ["bridge"] }, log: () => {} }
          );
          const r22 = f502.find((f) => f.id === 22)!.result as { isError?: boolean; content: { text: string }[] };
          assert(
            r22.isError === true && r22.content[0]!.text.includes("failed (502): bad gateway text"),
            "HTTP 502 error caught and returned as isError"
          );

          nextCallMode = "skill-no-content";
          const fSkill = await driveMcp(
            [`${JSON.stringify({ jsonrpc: "2.0", id: 23, method: "tools/call", params: { name: "skill" } })}\n`],
            { clientName: "mcp-cached", defaultOrigin: originA, selfCmd: { command: "bun", prefix: ["bridge"] }, log: () => {} }
          );
          const r23 = fSkill.find((f) => f.id === 23)!.result as { content: { text: string }[] };
          assert(
            r23.content.length === 1 && r23.content[0]!.text.includes("- https://a.example.com/ada/m → /tmp/m"),
            "skill returns bridge guide with mounted docs"
          );

          nextCallMode = "throw-str";
          const fStrErr = await driveMcp(
            [
              `${JSON.stringify({ jsonrpc: "2.0", id: 25, method: "tools/call", params: {} })}\n`,
              `${JSON.stringify({ jsonrpc: "2.0", id: 251, method: "tools/call", params: { name: "erga_api", arguments: {} } })}\n`,
            ],
            {
              clientName: "mcp-cached",
              defaultOrigin: originA,
              selfCmd: { command: "bun", prefix: ["bridge"] },
              log: () => {},
            }
          );
          const r25 = fStrErr.find((f) => f.id === 25)!.result as { isError?: boolean; content: { type: string; text: string }[] };
          const lastTwo = seenCalls.filter((c) => c.rpcMethod === "tools/call").slice(-2);
          assert(
            r25.isError === true &&
              r25.content[0]!.type === "text" &&
              r25.content[0]!.text === "raw-string-err" &&
              lastTwo[0]!.params.name === "" &&
              lastTwo[1]!.params.name === "",
            "non-Error throw converted via String(e) & missing tool names default to empty string"
          );

          // Case-insensitive HTTP:// document routes to originB & tools/list serves newly cached catalog
          nextCallMode = "ok";
          failCatalogForA = false;
          const fCacheFallback = await driveMcpSequential(
            [
              { jsonrpc: "2.0", id: 26, method: "initialize" },
              {
                jsonrpc: "2.0",
                id: 27,
                method: "tools/call",
                params: { name: "documents", arguments: { document: "HTTPS://b.example.com/x" } },
              },
              { jsonrpc: "2.0", id: 28, method: "tools/list" },
            ],
            { clientName: "mcp-cached", defaultOrigin: originA, selfCmd: { command: "bun", prefix: ["bridge"] }, log: () => {} }
          );
          assert(
            (fCacheFallback.find((f) => f.id === 27)!.result as { content: { text: string }[] }).content[0]!.text === `ok:${originB}/mcp` &&
              (fCacheFallback.find((f) => f.id === 28)!.result as { tools: { name: string }[] }).tools[0]!.name === "documents",
            "case-insensitive HTTPS:// document routes & tools/list serves newly cached catalog"
          );

          // loadRemoteCatalog failure on tools/list logs & falls back to FALLBACK_API_TOOL
          failCatalogForA = true;
          logs.length = 0;
          const fCatFail = await driveMcp([`${JSON.stringify({ jsonrpc: "2.0", id: 24, method: "tools/list" })}\n`], {
            clientName: "mcp-cached",
            defaultOrigin: originA,
            selfCmd: { command: "bun", prefix: ["bridge"] },
            log: (s) => logs.push(s),
          });
          const r24 = fCatFail.find((f) => f.id === 24)!.result as { tools: { name: string }[] };
          assert(
            r24.tools[0]!.name === "erga_api" && logs.some((l) => l.includes("remote catalog load skipped:")),
            "catalog load error logs and falls back to erga_api"
          );
        }
      );
    });
  });
}
