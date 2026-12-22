// End-to-end bridge, server, API, and MCP tests for agent page problems:
// 1. Check on save (.erga-problems.json, Workspace edit/write, Uploads.write, PUT /api/files/*, PUT /api/stored/*)
// 2. Runtime problem attribution & routing (DocumentHost ProblemTracker -> PersonAgents -> bridge push or MCP pendingProblems)
// 3. Flicker hold-and-clear: broken script delivers notice after hold; fixing save clears it; half-written state fixed
//    within the hold delivers zero messages; human edits ping nobody.

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, type watch } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import * as Y from "yjs";
import { PersonAgents } from "../../../agents/person/sessions.ts";
import { createAttachedHandle, type AttachIO } from "../../../bridge/attach/driver.ts";
import { saveToken } from "../../../bridge/core/auth.ts";
import { ErgaDaemon } from "../../../bridge/core/daemon.ts";
import { PROBLEMS_FILE, type BridgeProblemsFile } from "../../../bridge/core/problems.ts";
import type { ToBridge } from "../../../contracts/bridge/protocol.ts";
import { encodeStart, PING, PONG } from "../../../contracts/room/socket.ts";
import { Decoder, Encoder, MSG_SYNC, readSyncMessage, writeSyncStep1 } from "../../../contracts/room/yjs.ts";
import { DocumentHost } from "../../../document/api/host.ts";
import { decodeIncomingProblem, parseRenderError, ProblemTracker } from "../../../document/api/problems.ts";
import { DocSet, roomInfo, putText, textAt } from "../../../document/model/content.ts";
import type { Participant, Room } from "../../../document/room/room.ts";
import { Workspace } from "../../../document/room/workspace.ts";
import { MemoryStorage } from "../../helpers/memory-store.ts";
import type { Platform } from "../../../server/platform.ts";
import { serverApi } from "../../../server/api.ts";
import { Directory } from "../../../server/directory/index.ts";
import { respond } from "../../../server/http.ts";
import { Grants, sessionOf } from "../../../server/identity/index.ts";
import { VIA } from "../../../shared/attribution.ts";
import type { DeliveredProblem } from "../../../shared/problem-hold.ts";
import { calling } from "../../helpers/app.ts";
import { memory } from "../../helpers/memory-sql.ts";

async function waitFor(check: () => boolean, timeoutMs = 5_000, label = "condition"): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && !check()) await new Promise((r) => setTimeout(r, 15));
  if (!check()) throw new Error(`Timed out waiting for ${label}`);
}

function makeFakeServer(docId: string) {
  const doc = new DocSet();
  roomInfo(doc).set("epoch", "ep-prob");
  const idx = new Y.Text();
  idx.insert(0, '<!doctype html><html><body><p>Hello</p><script src="app.js"></script></body></html>');
  putText(doc, "index.html", idx);

  const bridgeClients = new Set<{ send(data: string): void }>();
  const roomClients = new Set<{ send(data: string | Uint8Array): void }>();

  const server = Bun.serve<{ kind: "room" | "bridge" }>({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req, srv) {
      const url = new URL(req.url);
      if (url.pathname == `/d/${docId}/api/doc`) {
        return Response.json({ docName: { id: docId, owner: "ada", slug: "demo", title: "Demo" } });
      }
      if (url.pathname == `/d/${docId}/api/start`) {
        const bytes = encodeStart({ type: "hello", epoch: "ep-prob" }, ["", Y.encodeStateAsUpdate(doc.tree)]);
        return new Response(new Uint8Array(bytes), { headers: { "Content-Type": "application/octet-stream" } });
      }
      if (url.pathname == `/d/${docId}/api/room`) {
        if (srv.upgrade(req, { data: { kind: "room" } })) return undefined as unknown as Response;
      }
      if (url.pathname == "/api/agent/bridge") {
        if (srv.upgrade(req, { data: { kind: "bridge" } })) return undefined as unknown as Response;
      }
      return new Response("not found", { status: 404 });
    },
    websocket: {
      open(ws) {
        if (ws.data.kind == "bridge") {
          bridgeClients.add(ws);
          return;
        }
        roomClients.add(ws);
        const enc = new Encoder();
        enc.writeUint(MSG_SYNC);
        writeSyncStep1(enc, doc.tree);
        ws.send(enc.toBytes());
      },
      message(ws, msg) {
        if (typeof msg == "string") {
          if (msg == PING) ws.send(PONG);
          return;
        }
        if (ws.data.kind != "room") return;
        const bytes = msg instanceof Uint8Array ? msg : new Uint8Array(msg);
        const dec = new Decoder(bytes);
        if (dec.readUint() != MSG_SYNC) return;
        const reply = new Encoder();
        reply.writeUint(MSG_SYNC);
        readSyncMessage(dec, reply, doc.tree, ws);
        if (reply.length > 1) ws.send(reply.toBytes());
      },
      close(ws) {
        bridgeClients.delete(ws);
        roomClients.delete(ws);
      },
    },
  });

  return {
    origin: `http://127.0.0.1:${server.port}`,
    doc,
    pushBridge(msg: ToBridge) {
      const raw = JSON.stringify(msg);
      for (const ws of bridgeClients) ws.send(raw);
    },
    pushRoomText(msg: object) {
      const raw = JSON.stringify(msg);
      for (const ws of roomClients) ws.send(raw);
    },
    stop() {
      server.stop(true);
      doc.destroy();
    },
  };
}

test("bridge: broken script writes .erga-problems.json, pushes to attached session after hold, fixing clears it, and flicker produces no message", async () => {
  const srv = makeFakeServer("doc-prob");
  const home = mkdtempSync(join(tmpdir(), "erga-bridge-prob-"));
  const sentToSession: string[] = [];

  const attachIO: AttachIO = {
    sendAntigravity: async (_target, text) => {
      sentToSession.push(text);
    },
    checkAntigravity: async () => "running",
    isPidAlive: () => true,
    pidStartedAt: () => "then",
  };

  const prevHome = process.env.ERGA_HOME;
  process.env.ERGA_HOME = home;
  saveToken({
    origin: srv.origin,
    clientName: "Erga Bridge",
    clientId: "cid-prob",
    accessToken: "tok-prob",
    expiresAt: Date.now() + 600_000,
  });

  const daemon = new ErgaDaemon({
    home,
    defaultOrigin: srv.origin,
    watch: (() => ({ close() {} })) as unknown as typeof watch,
    problemHoldMs: 250,
    pollEveryMs: 40,
    attachIO,
  });
  try {
    await daemon.start();
    const opened = await daemon.openDocument({
      origin: srv.origin,
      document: "/d/doc-prob",
      connect: true,
      attach: {
        agent: "antigravity",
        delivery: "antigravity",
        label: "Antigravity (test)",
        sessionId: "sess-1",
        cwd: home,
        transcriptPath: null,
      },
    });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;

    const probPath = join(opened.dir, PROBLEMS_FILE);
    const readProblems = (): BridgeProblemsFile => JSON.parse(readFileSync(probPath, "utf8")) as BridgeProblemsFile;

    // 1. Half-written flicker: save broken flicker.js, then fix it well within the 250 ms hold.
    writeFileSync(join(opened.dir, "flicker.js"), "function half() { const const x = 1;\n");
    await waitFor(() => existsSync(probPath) && readProblems().problems.some((p) => p.path == "flicker.js"), 8_000, "flicker problem file");
    expect(sentToSession).toEqual([]);

    writeFileSync(join(opened.dir, "flicker.js"), "export function half() { return 42; }\n// fixed cleanly\n");
    await waitFor(() => readProblems().problems.length == 0, 8_000, "flicker cleared");

    // 2. Persistent breakage: save broken auth.js and leave it broken past the hold.
    const lines = Array.from({ length: 406 }, (_, i) => `const a${i} = ${i};`).join("\n");
    writeFileSync(join(opened.dir, "auth.js"), `${lines}\nfoo(const x = 1);\n`);
    await waitFor(() => readProblems().problems.some((p) => p.path == "auth.js" && p.line == 407), 8_000, "auth.js syntax problem");
    // `.erga-problems.json` is strictly local and never synced to the Yjs document.
    expect(!!textAt(srv.doc, PROBLEMS_FILE)).toBe(false);

    // Wait for the attached session to receive the pushed notice (past both flicker.js and auth.js holds).
    await waitFor(() => sentToSession.some((m) => m.includes("auth.js:407")), 8_000, "session notice for auth.js");
    // Flicker produced ZERO messages; auth.js delivered exact `[erga]` notice (no `[erga-pane]` wrapper).
    expect(sentToSession.length).toBe(1);
    expect(sentToSession[0]).toMatch(/^\[erga\] auth\.js:407 SyntaxError: Unexpected token 'const' \(after your save at .+\)$/);

    // 3. Server-pushed duplicate SyntaxError at auth.js:407 is deduplicated (no second ping).
    srv.pushBridge({
      type: "problem",
      doc: "doc-prob",
      path: "auth.js",
      line: 407,
      message: "Uncaught SyntaxError: Unexpected token 'const'",
      source: "runtime",
      savedAt: Date.now(),
    });
    // Distinct runtime error on a different line IS delivered and recorded in `.erga-problems.json`.
    srv.pushBridge({
      type: "problem",
      doc: "doc-prob",
      path: "auth.js",
      line: 12,
      message: "Uncaught TypeError: boom",
      source: "runtime",
      savedAt: Date.now(),
    });
    await waitFor(() => sentToSession.some((m) => m.includes("auth.js:12")), 8_000, "runtime notice for auth.js:12");
    expect(sentToSession.length).toBe(2);
    expect(readProblems().problems.some((p) => p.source == "runtime" && p.line == 12)).toBe(true);

    // 4. Fixing save clears both syntax and runtime problems from `.erga-problems.json`.
    writeFileSync(join(opened.dir, "auth.js"), "export const ok = true;\n");
    await waitFor(() => readProblems().problems.length == 0, 8_000, "fixing save clears problems");

    // 5. A Claude Code session that opens and connects in one command is told how it gets the pane's messages.
    const cc = await daemon.openDocument({
      origin: srv.origin,
      document: "/d/doc-prob",
      connect: true,
      attach: {
        agent: "claude-code",
        delivery: "waiter",
        sessionId: "cc-1",
        cwd: home,
        label: "Claude Code",
        pid: 1,
        pidStartedAt: "then",
      },
    });
    const told = cc.ok ? cc.connection : undefined;
    expect(told?.next).toContain(`Run \`erga-bridge wait ${told?.id}\` in the background now.`);
  } finally {
    await daemon.stop();
    srv.stop();
    if (prevHome === undefined) delete process.env.ERGA_HOME;
    else process.env.ERGA_HOME = prevHome;
    rmSync(home, { recursive: true, force: true });
  }
}, 20_000);

test("server ProblemTracker + PersonAgents: attributes to last agent writer, holds flickers, routes to bridge or MCP pendingProblems, and ignores human edits", async () => {
  const storage = new MemoryStorage();
  const delivered: DeliveredProblem[] = [];
  const cleared: Array<{ login: string; docId: string; grant: string | null; paths: string[] }> = [];
  const tracker = new ProblemTracker({
    storage,
    background: () => {},
    holdMs: 120,
    onDeliver: (p) => delivered.push(p),
    onClear: (login, docId, grant, paths) => cleared.push({ login, docId, grant, paths }),
  });

  const texts = new Map<string, string>();
  const readText = (p: string) => texts.get(p) ?? null;

  // 1. Human edit: runtime error pings nobody.
  texts.set("human.js", "throw new Error('human');");
  tracker.onEdit("doc1", { login: "ada" }, ["human.js"], readText, 1_000);
  await tracker.report(
    "doc1",
    "/ada/doc1",
    { kind: "script", path: "human.js", line: 1, message: "Error: human", page: "index.html" },
    "s1",
    5_000
  );
  expect(delivered).toEqual([]);

  // 2. Agent edit followed by runtime error, fixed within hold -> cancelled, zero deliveries.
  const agentAct = { login: "ada", via: VIA.token("Claude Code"), grant: "grant-1" };
  texts.set("app.js", "window.missing();");
  const now1 = Date.now();
  const editRes = tracker.onEdit("doc1", agentAct, ["app.js"], readText, now1);
  expect(editRes.external).toBe(true);
  expect(editRes.broken).toEqual([]);
  await tracker.report(
    "doc1",
    "/ada/doc1",
    { kind: "script", path: "app.js", line: 1, message: "TypeError: missing", page: "index.html" },
    "s1",
    now1 + 10
  );
  expect(delivered).toEqual([]);
  // Fixing save arrives immediately within hold.
  texts.set("app.js", "console.log('fixed');");
  tracker.onEdit("doc1", agentAct, ["app.js"], readText, now1 + 30);

  // 3. Real breakage persists past hold -> delivered to PersonAgents.
  const now2 = Date.now();
  texts.set("broken.js", "window.nope();");
  tracker.onEdit("doc1", agentAct, ["broken.js"], readText, now2);
  await tracker.report(
    "doc1",
    "/ada/doc1",
    { kind: "script", path: "broken.js", line: 7, message: "Uncaught TypeError: nope", page: "index.html" },
    "s1",
    now2 + 10
  );
  await waitFor(() => delivered.length == 1, 2_000, "held runtime problem delivered");
  expect(delivered[0]).toMatchObject({
    docId: "doc1",
    login: "ada",
    grant: "grant-1",
    path: "broken.js",
    line: 7,
    message: "TypeError: nope",
    source: "runtime",
  });
  // Earlier flickered app.js never fired.
  expect(delivered.some((d) => d.path == "app.js")).toBe(false);

  // 4. PersonAgents routes to MCP pending_problems when no bridge is bound, and clears on fix.
  const db = new Database(":memory:");
  const sql = {
    exec: <T>(q: string, ...p: (string | number | null)[]) => db.query(q).all(...p) as T[],
    transaction: <R>(f: () => R) => db.transaction(f)(),
  };
  const agents = new PersonAgents({ sql, platform: {} as Platform });
  const rMcp = agents.reportProblem("ada", delivered[0]);
  expect(rMcp.deliveredToBridge).toBe(false);
  const drained = agents.takeProblems("ada", "grant-1");
  expect(drained.length).toBe(1);
  expect(drained[0]).toMatchObject({ docId: "doc1", path: "broken.js", line: 7, message: "TypeError: nope" });
  // Drained atomically: second take is empty.
  expect(agents.takeProblems("ada", "grant-1")).toEqual([]);

  // Re-report then clear via fixing save before takeProblems -> drained is empty!
  agents.reportProblem("ada", delivered[0]);
  agents.clearProblems("ada", "doc1", ["broken.js"], "grant-1");
  expect(agents.takeProblems("ada", "grant-1")).toEqual([]);

  // 5. When a live bridge is connected and bound to doc1 with matching grant, PersonAgents pushes to it directly.
  const bridgeSent: ToBridge[] = [];
  const conn = agents.joinBridge(
    { login: "ada", grantId: "grant-1", label: "Erga Bridge", onlyDoc: null, origin: "https://example.com" },
    (raw) => bridgeSent.push(JSON.parse(raw) as ToBridge),
    () => {}
  );
  await conn.message(JSON.stringify({ type: "hello", id: "b1", agent: "claude-code", label: "CC", doc: "doc1" }));
  const rBridge = agents.reportProblem("ada", delivered[0]);
  expect(rBridge.deliveredToBridge).toBe(true);
  expect(bridgeSent.some((m) => m.type == "problem" && m.path == "broken.js" && m.line == 7)).toBe(true);
  // Not double-queued for MCP since the live bridge received it.
  expect(agents.takeProblems("ada", "grant-1")).toEqual([]);

  tracker.dispose();
  db.close();
});

test("save checks return syntax errors without blocking on Workspace edit/write, Uploads.write, PUT /api/files/*, and PUT /api/stored/*", async () => {
  // 1. Workspace edit & write for .js, .mjs, .css, and .html with inline <script>.
  const doc = new DocSet();
  const js = new Y.Text();
  js.insert(0, "export const a = 1;\n");
  putText(doc, "app.js", js);
  const room = {
    doc,
    as: (_p: Participant, change: () => void) => doc.transact(change),
    refusal: () => null,
    texts: { needPaths: () => Effect.void },
  } as unknown as Room;
  const ws = new Workspace(room, {
    act: { login: "ada", via: VIA.token("Agent"), grant: "g1" },
    author: { user: "ada", name: "Ada", color: "#12a594", kind: "agent" },
    canEdit: () => true,
  });

  const badJsEdit = Effect.runSync(ws.edit("app.js", [{ oldText: "export const a = 1;", newText: "foo(const x = 1);" }]));
  expect(badJsEdit.summary).toContain("1 problem in app.js:");
  expect(badJsEdit.summary).toContain("line 1: SyntaxError: Unexpected token 'const'");
  // Save was NOT blocked: content landed in Yjs.
  expect(js.toString()).toBe("foo(const x = 1);\n");

  const badCssWrite = Effect.runSync(ws.write("style.css", "body {\n  color red;\n}\n"));
  expect(badCssWrite.summary).toContain("1 problem in style.css:");
  expect(badCssWrite.summary).toContain("line 2:");

  const badInlineHtml = Effect.runSync(ws.write("page.html", "<p>ok</p>\n<script>\nfoo(const x = 1);\n</script>\n"));
  expect(badInlineHtml.summary).toContain("line 3: SyntaxError: Unexpected token 'const'");

  // 2. DocumentHost: Uploads.write, PUT /api/files/*, and PUT /api/stored/* return `problems` without blocking.
  const storage = new MemoryStorage();
  const host = new DocumentHost({
    storage,
    reanchor: () => {},
    directory: {
      add: async (r) => ({ doc: { ...r, slug: r.slug ?? "d", title: r.title ?? "T", slugSet: false, titleSet: false } as never }),
      edited: async () => null,
      setPages: async () => {},
      setExpires: async () => {},
      keep: async () => {},
      remove: async () => {},
      decide: async () => "owner",
      permissions: async () => [{ login: "ada", role: "owner" }],
      activity: { add: async () => {}, mergeFellBack: async () => {} },
      config: { get: async () => 100 },
      get: async () => null,
      rename: async () => ({ ok: true, doc: { id: "d1", owner: "ada", title: "T", slug: "d", titleSet: false, slugSet: false } }),
    },
    tabs: { count: () => 0, closeAll: () => {} },
    sandbox: async () => ({}),
    descriptionKey: async () => "",
    sites: { forget: async () => {} },
    timing: { idleMs: 60_000, maxMs: 60_000 },
    background: () => {},
    log: () => {},
  });
  await Effect.runPromise(host.create("ada", "d1", { "index.html": "<p>ok</p>" }, "index.html", { expires: null }));

  const multi = await Effect.runPromise(
    host.write({ "broken.mjs": "export const = 1;\n", "good.css": "body { color: red; }\n" }, [], {
      login: "ada",
      via: VIA.token("MCP"),
      grant: "g2",
    })
  );
  expect(multi.written).toEqual(["broken.mjs", "good.css"]);
  expect(multi.problems?.length).toBe(1);
  expect(multi.problems?.[0]).toMatchObject({ path: "broken.mjs", line: 1, kind: "js" });

  const putBody = "body {\n  color: ;\n}\n";
  const putRes = await Effect.runPromise(
    host.handle(
      new Request("https://example.com/api/files/bad.css", {
        method: "PUT",
        headers: {
          "content-length": String(new TextEncoder().encode(putBody).length),
          "x-erga-access": "edit",
          "x-erga-who": JSON.stringify({ login: "ada" }),
          "x-erga-person": JSON.stringify({ id: "ada", name: "Ada" }),
          "x-erga-via": JSON.stringify(VIA.token("HTTP")),
          "x-erga-grant": "g3",
        },
        body: putBody,
      })
    )
  );
  expect(putRes.status).toBe(200);
  const putJson = (await putRes.json()) as { ok: boolean; problems?: Array<{ path: string; line: number; kind: string }> };
  expect(putJson.ok).toBe(true);
  expect(putJson.problems?.[0]).toMatchObject({ path: "bad.css", line: 2, kind: "css" });

  const storedRes = await Effect.runPromise(
    host.handle(
      new Request("https://example.com/api/stored/bad.js", {
        method: "PUT",
        headers: {
          "x-erga-access": "edit",
          "x-erga-who": JSON.stringify({ login: "ada" }),
          "x-erga-person": JSON.stringify({ id: "ada", name: "Ada" }),
          "x-erga-via": JSON.stringify(VIA.token("HTTP")),
          "x-erga-grant": "g3",
        },
        body: "foo(const x = 1);\n",
      })
    )
  );
  expect(storedRes.status).toBe(200);
  const storedJson = (await storedRes.json()) as { ok: boolean; problems?: Array<{ path: string; line: number; kind: string }> };
  expect(storedJson.ok).toBe(true);
  expect(storedJson.problems?.[0]).toMatchObject({ path: "bad.js", line: 1, kind: "js" });
  await Effect.runPromise(host.delete());
});

test("the render's problem about a file that is not the document's own is filed under its page, and a save of the page clears it", async () => {
  const delivered: DeliveredProblem[] = [];
  const cleared: string[][] = [];
  const tracker = new ProblemTracker({
    storage: new MemoryStorage(),
    background: () => {},
    holdMs: 60,
    onDeliver: (p) => delivered.push(p),
    onClear: (_login, _doc, _grant, paths) => cleared.push(paths),
  });
  const agent = { login: "ada", via: VIA.token("Claude Code"), grant: "grant-1" };
  const now = Date.now();
  tracker.onEdit("doc1", agent, ["paper/index.html"], () => "<main></main>", now);
  // A shared part that the server's browser could not load, and another site's file: nobody can save their paths.
  const failed = (url: string) =>
    parseRenderError(`console.error: Failed to load resource: net::ERR_FAILED (${url})`, "paper/index.html", "/ada/doc1")!;
  expect(failed("https://erga.example/_erga/shared/abc/Font.otf").path).toBe("");
  expect(failed("https://cdn.example/lib/app.js").path).toBe("");
  // (A file of the document, at the address that the render's page has, keeps its own path.)
  expect(failed("https://doc1-ada.pages.example/ada/doc1/js/app.js").path).toBe("js/app.js");
  await tracker.report("doc1", "/ada/doc1", failed("https://erga.example/_erga/shared/abc/Font.otf"), undefined, now + 10);
  await waitFor(() => delivered.length == 1, 2_000, "the problem is delivered");
  expect(delivered[0]).toMatchObject({ path: "paper/index.html", grant: "grant-1", source: "runtime" });
  expect(delivered[0].message).toContain("Font.otf");
  tracker.onEdit("doc1", agent, ["paper/index.html"], () => "<main></main>", Date.now());
  expect(cleared).toEqual([["paper/index.html"]]);
  tracker.dispose();
});

test("parseRenderError and decodeIncomingProblem normalize and filter errors cleanly", () => {
  expect(parseRenderError("Erga's viewer: internal", "index.html", null)).toBeNull();
  expect(parseRenderError("ResizeObserver loop limit exceeded", "index.html", null)).toBeNull();
  expect(
    parseRenderError(
      "Uncaught SyntaxError: Unexpected token 'const' (https://p.example.com/t/tok/projects/app/auth.js:407:5)",
      "index.html",
      null
    )
  ).toEqual({
    kind: "script",
    path: "projects/app/auth.js",
    line: 407,
    column: 5,
    message: "SyntaxError: Unexpected token 'const' (https://p.example.com/t/tok/projects/app/auth.js:407:5)",
    page: "index.html",
  });
  expect(
    decodeIncomingProblem({ kind: "script", path: "../escape.js", line: 1, message: "ReferenceError: x", page: "index.html" })
  ).toEqual({
    kind: "script",
    path: "",
    line: 1,
    message: "ReferenceError: x",
    page: "index.html",
  });
});

test("LiveAttachedHandle.notify delivers raw [erga] message without [erga-pane] wrapper", async () => {
  const delivered: string[] = [];
  const handle = createAttachedHandle(
    {
      agent: "antigravity",
      delivery: "antigravity",
      label: "Antigravity",
      sessionId: "sess-42",
      cwd: "/tmp",
      transcriptPath: null,
    },
    {
      io: {
        sendAntigravity: async (_target, text) => void delivered.push(text),
        checkAntigravity: async () => "running",
        isPidAlive: () => true,
        pidStartedAt: () => "then",
      },
    }
  );
  try {
    await handle.notify?.("[erga] app.js:407 SyntaxError: Unexpected token 'const' (after your save at 4:12 PM PT)");
    expect(delivered).toEqual(["[erga] app.js:407 SyntaxError: Unexpected token 'const' (after your save at 4:12 PM PT)"]);
  } finally {
    await handle.close();
  }
});

test("POST /mcp and POST /api/tools drain pendingProblems into the next tool result and skill includes save-check rule", async () => {
  const sql = memory();
  const dir = new Directory(sql, { admins: ["ada"] });
  const grants = new Grants(sql, dir);
  const db = new Database(":memory:");
  const agentSql = {
    exec: <T>(q: string, ...p: (string | number | null)[]) => db.query(q).all(...p) as T[],
    transaction: <R>(f: () => R) => db.transaction(f)(),
  };
  const agents = new PersonAgents({ sql: agentSql, platform: {} as Platform });
  const platform = {
    directory: dir,
    grants,
    signIn: { mode: "oauth" },
    sessionOf: (request: Request) => sessionOf(platform, request),
    dev: () => false,
    deploy: { version: null, domains: [], app: null, deployer: null },
    personAgent: () => ({
      takeProblems: async (login: string, grantId: string) => agents.takeProblems(login, grantId),
    }),
  } as unknown as Platform;

  const ada = { login: "ada", provider: "github", subject: "1001" };
  const grant = await Effect.runPromise(grants.make(ada, "MCP Client", { scope: "documents" }));
  const agent = { kind: "agent" as const, p: ada.provider, sub: ada.subject, g: grant.id };
  const headers = { "Content-Type": "application/json" };

  try {
    // Queue a runtime problem for this MCP grant.
    agents.reportProblem("ada", {
      docId: "doc-mcp",
      docAddress: "/ada/demo",
      login: "ada",
      grant: grant.id,
      via: VIA.token("MCP Client"),
      path: "app.js",
      line: 42,
      message: "ReferenceError: missingFn is not defined",
      source: "runtime",
      savedAt: Date.UTC(2026, 6, 1, 23, 12, 0),
    });

    // Next MCP tools/call (`skill`) receives pendingProblems + appended [erga] notice + the new manual rule.
    const res = await respond(
      serverApi,
      calling("https://example.com/mcp", agent, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "skill", arguments: {} } }),
      }),
      platform
    );
    const body = (await res.json()) as {
      result: { content: Array<{ type: string; text: string }>; pendingProblems?: Array<{ path: string; line: number; message: string }> };
    };
    expect(body.result.content[0].text).toContain("check the save check");
    expect(body.result.content[0].text).toContain("view_page");
    expect(body.result.pendingProblems?.length).toBe(1);
    expect(body.result.pendingProblems?.[0]).toMatchObject({
      path: "app.js",
      line: 42,
      message: "ReferenceError: missingFn is not defined",
    });
    expect(body.result.content[1]?.text).toContain("[erga] app.js:42 ReferenceError: missingFn is not defined");

    // Subsequent call has no pendingProblems (already drained).
    const res2 = await respond(
      serverApi,
      calling("https://example.com/api/tools/skill", agent, { method: "POST", headers, body: "{}" }),
      platform
    );
    const body2 = (await res2.json()) as { ok: boolean; pendingProblems?: unknown[] };
    expect(body2.ok).toBe(true);
    expect(body2.pendingProblems).toBeUndefined();
  } finally {
    db.close();
  }
});
