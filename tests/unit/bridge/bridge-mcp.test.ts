// Tests for the MCP proxy (`erga-bridge mcp`) and CLI unmount (`erga-bridge unmount`).

import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, type watch } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Y from "yjs";
import { saveToken } from "../../../bridge/core/auth.ts";
import { ErgaDaemon } from "../../../bridge/core/daemon.ts";
import { daemonSocketPath } from "../../../bridge/core/daemon-io.ts";
import { LOCAL_BRIDGE_RULES } from "../../../shared/instructions.ts";
import { DocSet, roomInfo, putText, textAt } from "../../../document/model/content.ts";
import { encodeStart } from "../../../contracts/room/socket.ts";
import { Decoder, Encoder, readSyncMessage, writeSyncStep1 } from "../../../contracts/room/yjs.ts";
import { until } from "../../helpers/until.ts";

const CLI = join(import.meta.dir, "../../..", "bridge", "core", "cli.ts");

function makeMcpClient(args: string[], env: Record<string, string>) {
  const proc = Bun.spawn([process.execPath, CLI, ...args], {
    env: { ...process.env, ...env },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  const reader = proc.stdout.getReader();
  const dec = new TextDecoder();
  let buf = "";
  let nextId = 1;

  const readMsg = async (): Promise<Record<string, unknown>> => {
    while (true) {
      const nl = buf.indexOf("\n");
      if (nl != -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) return JSON.parse(line) as Record<string, unknown>;
      }
      const { value, done } = await reader.read();
      if (done) throw new Error("MCP server closed stdout unexpectedly");
      buf += dec.decode(value, { stream: true });
    }
  };

  const rpc = async (method: string, params: Record<string, unknown> = {}) => {
    const id = nextId++;
    proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    await proc.stdin.flush();
    while (true) {
      const msg = await readMsg();
      if (msg.id === id) return msg;
    }
  };

  const close = async () => {
    try {
      proc.stdin.end();
    } catch {
      /* already closed */
    }
    await until(() => proc.exitCode != null, 2_000).catch(() => {
      try {
        proc.kill("SIGKILL");
      } catch {
        /* exited */
      }
    });
    await proc.exited.catch(() => {});
  };

  return {
    rpc,
    sendRaw: (msg: object) => {
      proc.stdin.write(JSON.stringify(msg) + "\n");
      void proc.stdin.flush();
    },
    readMsg,
    close,
  };
}

test("erga-bridge mcp proxies remote Erga tools without duplicate local tools or permission hacks", async () => {
  const remoteTools = [
    { name: "documents", description: "Manage documents", inputSchema: { type: "object", properties: {} } },
    { name: "page", description: "Inspect live page", inputSchema: { type: "object", properties: {} } },
  ];
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname != "/mcp" || req.method != "POST") return new Response("not found", { status: 404 });
      if (req.headers.get("authorization") != "Bearer tok-mcp") return new Response("unauthorized", { status: 401 });
      const body = (await req.json()) as { id: number; method: string; params?: Record<string, unknown> };
      calls.push({ method: body.method, params: body.params ?? {} });
      if (body.method == "initialize") {
        return Response.json({ jsonrpc: "2.0", id: body.id, result: { instructions: "Remote Erga manual." } });
      }
      if (body.method == "tools/list") {
        return Response.json({ jsonrpc: "2.0", id: body.id, result: { tools: remoteTools } });
      }
      if (body.method == "tools/call") {
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          result: { content: [{ type: "text", text: `called:${String(body.params?.name ?? "")}` }] },
        });
      }
      return Response.json({ jsonrpc: "2.0", id: body.id, error: { code: -32601, message: "unknown" } });
    },
  });

  const home = mkdtempSync(join(tmpdir(), "erga-mcp-proxy-"));
  const origin = `http://127.0.0.1:${server.port}`;
  const env = { ERGA_HOME: home, ERGA_TOKEN: "", ERGA_SERVER: "" };
  const client = makeMcpClient(["mcp"], env);

  try {
    const init = (await client.rpc("initialize", { protocolVersion: "2025-06-18" })) as {
      result?: { instructions?: string };
    };
    // The bridge's own manual comes cleanly without remote-only duplication: where local copies live, that none is mounted, how to mount one, and Document core.
    expect(init.result?.instructions).toStartWith("## Local bridge (erga-bridge)");
    expect(init.result?.instructions).toContain("No document is mounted now.");
    expect(init.result?.instructions).toContain("`erga-bridge open <url>`");
    expect(init.result?.instructions).toContain(LOCAL_BRIDGE_RULES);
    expect(init.result?.instructions).toContain("# Erga documents");

    const beforeAuth = (await client.rpc("tools/list")) as { result?: { tools?: Array<{ name: string }> } };
    expect((beforeAuth.result?.tools ?? []).map((t) => t.name)).toEqual(["erga_api"]);

    const prevHome = process.env.ERGA_HOME;
    process.env.ERGA_HOME = home;
    try {
      saveToken({ origin, clientName: "Erga Bridge", clientId: "c1", accessToken: "tok-mcp", expiresAt: Date.now() + 60_000 });
    } finally {
      if (prevHome === undefined) delete process.env.ERGA_HOME;
      else process.env.ERGA_HOME = prevHome;
    }

    const afterAuth = (await client.rpc("tools/list")) as { result?: { tools?: Array<{ name: string }> } };
    expect((afterAuth.result?.tools ?? []).map((t) => t.name)).toEqual(["documents", "page"]);

    const callRes = (await client.rpc("tools/call", { name: "documents", arguments: { op: "list" } })) as {
      result?: { content?: Array<{ text?: string }> };
    };
    expect(callRes.result?.content?.[0]?.text).toBe("called:documents");
    expect(calls.some((c) => c.method == "tools/call" && c.params.name == "documents")).toBe(true);

    // The manual asked as a tool: full manual returns the clean bridge guide with live mounts; topic passes through.
    const copy = join(home, "docs", "erga.example.com", "ada", "trip");
    mkdirSync(join(home, "state"), { recursive: true });
    const daemon = Bun.serve({
      unix: daemonSocketPath(home),
      fetch: () =>
        Response.json({
          ok: true,
          mounts: [{ url: "https://erga.example.com/ada/trip", dir: copy, template: "slides", textEditor: true }],
        }),
    });
    try {
      const skill = (await client.rpc("tools/call", { name: "skill", arguments: {} })) as {
        result?: { content?: Array<{ text?: string }> };
      };
      expect(skill.result?.content?.length).toBe(1);
      expect(skill.result?.content?.[0]?.text).toContain(`- https://erga.example.com/ada/trip → ${copy}`);
      expect(skill.result?.content?.[0]?.text).toContain(LOCAL_BRIDGE_RULES);
      expect(skill.result?.content?.[0]?.text).toContain("# Template: Slides (`slides`)");
      const topic = (await client.rpc("tools/call", { name: "skill", arguments: { topic: "steps" } })) as {
        result?: { content?: Array<{ text?: string }> };
      };
      expect(topic.result?.content?.[0]?.text).toBe("called:skill");
    } finally {
      daemon.stop(true);
    }
  } finally {
    await client.close();
    server.stop(true);
    rmSync(home, { recursive: true, force: true });
  }
  expect(existsSync(home)).toBe(false);
});

test("erga-bridge mcp dispatches stdio requests concurrently so a slow tool call does not block ping", async () => {
  let releaseTool!: () => void;
  const toolGate = new Promise<void>((r) => (releaseTool = r));
  let toolStarted!: () => void;
  const started = new Promise<void>((r) => (toolStarted = r));

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const body = (await req.json()) as { id: number; method: string };
      if (body.method == "initialize") return Response.json({ jsonrpc: "2.0", id: body.id, result: {} });
      if (body.method == "tools/list") {
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          result: { tools: [{ name: "page", description: "Page", inputSchema: { type: "object", properties: {} } }] },
        });
      }
      if (body.method == "tools/call") {
        toolStarted();
        await toolGate;
        return Response.json({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: "slow-done" }] } });
      }
      return Response.json({ jsonrpc: "2.0", id: body.id, error: { code: -32601, message: "unknown" } });
    },
  });

  const home = mkdtempSync(join(tmpdir(), "erga-mcp-conc-"));
  const origin = `http://127.0.0.1:${server.port}`;
  const prevHome = process.env.ERGA_HOME;
  process.env.ERGA_HOME = home;
  try {
    saveToken({ origin, clientName: "Erga Bridge", clientId: "c1", accessToken: "tok", expiresAt: Date.now() + 60_000 });
  } finally {
    if (prevHome === undefined) delete process.env.ERGA_HOME;
    else process.env.ERGA_HOME = prevHome;
  }

  const client = makeMcpClient(["mcp", "--server", origin], { ERGA_HOME: home, ERGA_TOKEN: "" });
  try {
    await client.rpc("initialize", { protocolVersion: "2025-06-18" });
    client.sendRaw({ jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "page", arguments: { op: "view_page" } } });
    await started;
    client.sendRaw({ jsonrpc: "2.0", id: 11, method: "ping", params: {} });
    const first = await client.readMsg();
    expect(first.id).toBe(11);
    releaseTool();
    const second = await client.readMsg();
    expect(second.id).toBe(10);
    expect((second.result as { content?: Array<{ text?: string }> }).content?.[0]?.text).toBe("slow-done");
  } finally {
    releaseTool();
    await client.close();
    server.stop(true);
    rmSync(home, { recursive: true, force: true });
  }
  expect(existsSync(home)).toBe(false);
});

test("erga-bridge unmount closes a mounted document over bridge.sock without requiring --server", async () => {
  const serverDoc = new DocSet();
  serverDoc.transact(() => {
    roomInfo(serverDoc).set("epoch", "ep-1");
    const t = new Y.Text();
    t.insert(0, "<h1>Hi</h1>");
    putText(serverDoc, "index.html", t);
  });

  const server = Bun.serve<{ path: string }>({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req, srv) {
      const url = new URL(req.url);
      if (url.pathname == "/d/doc1/api/doc") return Response.json({ docName: { id: "doc1", owner: "pete", slug: "demo", title: "Demo" } });
      if (url.pathname == "/d/doc1/api/start") {
        return new Response(new Uint8Array(encodeStart({ type: "hello", epoch: "ep-1" }, ["", Y.encodeStateAsUpdate(serverDoc.tree)])));
      }
      if (url.pathname == "/d/doc1/api/room" || url.pathname == "/api/agent/bridge") {
        if (srv.upgrade(req, { data: { path: url.pathname } })) return undefined;
      }
      return new Response("not found", { status: 404 });
    },
    websocket: {
      open(ws) {
        if (ws.data.path != "/d/doc1/api/room") return;
        const e = new Encoder();
        e.writeUint(0);
        writeSyncStep1(e, serverDoc.tree);
        ws.send(e.toBytes());
      },
      message(ws, data) {
        if (typeof data == "string") return;
        const d = new Decoder(new Uint8Array(data));
        if (d.readUint() != 0) return;
        const reply = new Encoder();
        reply.writeUint(0);
        readSyncMessage(d, reply, serverDoc.tree, ws);
        if (reply.length > 1) ws.send(reply.toBytes());
      },
    },
  });

  const root = mkdtempSync("/tmp/erga-cli-unm-");
  const home = join(root, "home");
  const work = join(root, "work");
  mkdirSync(work, { recursive: true });
  const prevHome = process.env.ERGA_HOME;
  const prevTok = process.env.ERGA_TOKEN;
  process.env.ERGA_HOME = home;
  delete process.env.ERGA_TOKEN;

  const origin = `http://127.0.0.1:${server.port}`;
  saveToken({ origin, clientName: "Erga Bridge", clientId: "c1", accessToken: "tok", expiresAt: Date.now() + 60_000 });
  const daemon = new ErgaDaemon({
    home,
    defaultOrigin: origin,
    watch: (() => ({ close() {} })) as unknown as typeof watch,
    pollEveryMs: 40,
  });
  let unmountProc: ReturnType<typeof Bun.spawn> | null = null;

  try {
    await daemon.start();
    daemon.startSocket();
    const opened = await daemon.openDocument({ origin, document: "/d/doc1", cwd: work });
    expect(opened.ok).toBe(true);
    expect(daemon.status().mounts.map((m) => m.docId)).toEqual(["doc1"]);
    const dir = opened.ok ? opened.dir : "";
    writeFileSync(join(dir, "index.html"), "<h1>Hi there</h1>");

    const proc = Bun.spawn([process.execPath, CLI, "unmount", "doc1"], {
      env: { ...process.env, ERGA_HOME: home, ERGA_DAEMON_PARENT_PID: String(process.pid) },
      stdout: "pipe",
      stderr: "pipe",
    });
    unmountProc = proc;
    const out = await new Response(proc.stdout).text();
    expect(await proc.exited).toBe(0);
    // The folder went to the trash, after a last sync: the edit that no sync had seen yet is in the document, and in the trash.
    const answer = JSON.parse(out) as { ok: boolean; dir: string; trash: string; kept: string[] };
    expect(answer).toEqual({
      ok: true,
      dir,
      trash: expect.stringMatching(/\/home\/trash\/\d{8}-\d{6}\/127\.0\.0\.1_\d+\/pete\/demo$/),
      kept: [],
    });
    expect(textAt(serverDoc, "index.html")?.toString()).toBe("<h1>Hi there</h1>");
    expect([existsSync(dir), readFileSync(join(answer.trash, "index.html"), "utf8")]).toEqual([false, "<h1>Hi there</h1>"]);
    expect(daemon.status().mounts).toEqual([]);
  } finally {
    if (unmountProc && unmountProc.exitCode == null) {
      try {
        unmountProc.kill("SIGKILL");
      } catch {
        /* exited */
      }
      await unmountProc.exited.catch(() => {});
    }
    await daemon.stop().catch(() => {});
    if (prevHome === undefined) delete process.env.ERGA_HOME;
    else process.env.ERGA_HOME = prevHome;
    if (prevTok !== undefined) process.env.ERGA_TOKEN = prevTok;
    server.stop(true);
    serverDoc.destroy();
    rmSync(root, { recursive: true, force: true });
  }
  expect(existsSync(root)).toBe(false);
});
