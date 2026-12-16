// End-to-end cross-path delivery of layered agent instructions (built-in page, built-in non-doc/admin,
// remote MCP wide & document tokens, and bridge ACP/reset/live-rewrite), plus pure page-editor detection.
// Single-module invariants live in their owning oracles (dev/oracles/{workspace,api,agents,bridge}/).

import { expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, type watch } from "node:fs";
import { join } from "node:path";
import { Redacted } from "effect";
import * as Y from "yjs";
import { PersonAgents } from "../../../agents/person/sessions.ts";
import { saveToken } from "../../../bridge/core/auth.ts";
import { ErgaDaemon } from "../../../bridge/core/daemon.ts";
import { writePinnedOrigin } from "../../../bridge/core/updater.ts";
import { DriverEvents, type AgentDriver, type AgentHandle, type OpenSessionOptions } from "../../../bridge/drivers/stdio.ts";
import { encodeStart } from "../../../contracts/room/socket.ts";
import { Decoder, Encoder, readSyncMessage, writeSyncStep1, writeUpdate } from "../../../contracts/room/yjs.ts";
import { DocSet, dropFile, putText, roomInfo, textAt } from "../../../document/model/content.ts";
import { MCP_GUIDE_TTL_MS } from "../../../server/api.ts";
import { BRIDGE_GENERATED_MARKER } from "../../../shared/instructions.ts";
import { pageUsesTextEditor, resolvePageKind } from "../../../shared/page-editor.ts";
import { mcp, mint, person, server } from "../../helpers/app.ts";
import { objectSql } from "../../helpers/memory-sql.ts";
import { until } from "../../helpers/until.ts";

const noopWatch = (() => ({ close() {} })) as unknown as typeof watch;
const TEMPLATES_DIR = new URL("../../../templates/", import.meta.url).pathname;
const templateIndex = (folder: string) => readFileSync(join(TEMPLATES_DIR, folder, "index.html"), "utf8");

/** Minimal Anthropic SSE response yielding either plain text or a single tool_use block. */
function sseResponse(block: { text: string } | { tool: string; id: string; input: Record<string, unknown> }): Response {
  const events: string[] = [
    `event: message_start\ndata: ${JSON.stringify({
      type: "message_start",
      message: {
        id: "msg_1",
        type: "message",
        role: "assistant",
        model: "claude-sonnet-4-6",
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 10, output_tokens: 5 },
      },
    })}\n\n`,
  ];
  if ("text" in block) {
    events.push(
      `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n`,
      `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: block.text } })}\n\n`,
      `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
      `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } })}\n\n`
    );
  } else {
    events.push(
      `event: content_block_start\ndata: ${JSON.stringify({
        type: "content_block_start",
        index: 0,
        content_block: { type: "tool_use", id: block.id, name: block.tool, input: {} },
      })}\n\n`,
      `event: content_block_delta\ndata: ${JSON.stringify({
        type: "content_block_delta",
        index: 0,
        delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) },
      })}\n\n`,
      `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
      `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 5 } })}\n\n`
    );
  }
  events.push(`event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`);
  return new Response(events.join(""), { headers: { "content-type": "text/event-stream" } });
}

test("pure page-editor and template resolver handles all 10 templates, opt-out scripts, non-JS scripts, fingerprints, and rewritten docs", () => {
  const expected: [string, string, boolean][] = [
    ["doc", "page", true],
    ["project", "project", true],
    ["slides", "slides", true],
    ["canvas-slides", "canvas-slides", true],
    ["design-board", "design-board", true],
    ["scene", "scene", false],
    ["canvas", "canvas", false],
    ["animation", "animation", false],
    ["spreadsheet", "spreadsheet", false],
    ["typst", "typst", false],
  ];
  for (const [folder, id, editor] of expected) {
    const html = templateIndex(folder);
    expect(pageUsesTextEditor(html)).toBe(editor);
    expect(resolvePageKind(id, html)).toEqual({ template: id as never, textEditor: editor });
    expect(resolvePageKind(null, html)).toEqual({ template: id as never, textEditor: editor });
  }

  // Plain HTML loads the text editor by default (opt-out model).
  expect(resolvePageKind(null, "<!doctype html><html><body><h1>Notes</h1><p>Hello</p></body></html>")).toEqual({
    template: null,
    textEditor: true,
  });

  // Inline ergaEditor.register() opts out (even alongside talk.js); register({ text: true }), comments, and non-JS script blocks don't.
  expect(pageUsesTextEditor("<script>window.ergaEditor?.register()</script><canvas></canvas>")).toBe(false);
  expect(pageUsesTextEditor('<script type="module" src="/erga/talk/talk.js"></script><script>ergaEditor.register()</script>')).toBe(false);
  expect(pageUsesTextEditor("<script>window.ergaEditor?.register({ text: true })</script><p>Hi</p>")).toBe(true);
  expect(pageUsesTextEditor("<script>// window.ergaEditor?.register()\nconsole.log(1)</script><p>Hi</p>")).toBe(true);
  expect(
    pageUsesTextEditor(
      '<script type="application/json" data-copy>{"demo":"ergaEditor.register() import \\"/erga/sheet.js\\""}</script><p>Hi</p>'
    )
  ).toBe(true);

  // Rewriting a Slides document into a custom opt-out game drops the stale slides guide and text-editor flag.
  const gameHtml = "<!doctype html><canvas id='g'></canvas><script>window.ergaEditor?.register()</script>";
  expect(resolvePageKind("slides", gameHtml)).toEqual({ template: null, textEditor: false });
});

test("remote MCP persists template on create/clone, injects notes on inferred ops and first touch, deduplicates, and expires after TTL", async () => {
  const s = server();
  const ada = await person(s, "ada");
  const wide = await ada.token("Wide");

  const rpc = async (tok: string, method: string, params: object = {}) =>
    (await mcp(s, tok, { jsonrpc: "2.0", id: 1, method, params })).body as {
      result: { instructions?: string; content?: { text: string }[]; isError?: boolean };
    };

  // Call `documents` WITHOUT explicit `op` to verify kind.pick inference resolves `create_document` and embeds agentNotes.
  const slidesMade = JSON.parse(
    (await rpc(wide, "tools/call", { name: "documents", arguments: { template: "slides", title: "Talk" } })).result.content![0]!.text
  ) as { id: string; address: string; agentNotes?: string };
  const sheetMade = JSON.parse(
    (await rpc(wide, "tools/call", { name: "documents", arguments: { op: "create_document", template: "spreadsheet", title: "Plan" } }))
      .result.content![0]!.text
  ) as { id: string; agentNotes?: string };
  const cloned = JSON.parse(
    (await rpc(wide, "tools/call", { name: "documents", arguments: { op: "create_document", from: slidesMade.id, title: "Talk Copy" } }))
      .result.content![0]!.text
  ) as { id: string };
  const uploaded = JSON.parse(
    (
      await rpc(wide, "tools/call", {
        name: "documents",
        arguments: { op: "create_document", title: "Custom", files: { "index.html": "<p>Hi</p>" } },
      })
    ).result.content![0]!.text
  ) as { id: string };

  expect((await s.platform.directory.get(slidesMade.id))?.starterTemplate).toBe("slides");
  expect((await s.platform.directory.get(sheetMade.id))?.starterTemplate).toBe("spreadsheet");
  expect((await s.platform.directory.get(cloned.id))?.starterTemplate).toBe("slides");
  expect((await s.platform.directory.get(uploaded.id))?.starterTemplate).toBeNull();

  // Slides includes Text-editor (with data-copy) + Slides; Spreadsheet includes Spreadsheet and omits Text-editor.
  expect(slidesMade.agentNotes).toContain("# Erga text editor");
  expect(slidesMade.agentNotes).toContain("data-copy-key");
  expect(slidesMade.agentNotes).toContain("never from strings in its own code");
  expect(slidesMade.agentNotes).toContain("# Template: Slides (`slides`)");
  expect(sheetMade.agentNotes).toContain("# Template: Spreadsheet (`spreadsheet`)");
  expect(sheetMade.agentNotes).not.toContain("# Erga text editor");
  expect(sheetMade.agentNotes).not.toContain("data-copy");

  // Document-scoped tokens get that doc's notes at initialize (no duplicate on first read), and opt-out docs omit Text-editor.
  const slidesOnly = (await mint(s, ada.cookie, { label: "Slides only", scope: "document", doc: slidesMade.id })).token;
  const sheetOnly = (await mint(s, ada.cookie, { label: "Sheet only", scope: "document", doc: sheetMade.id })).token;
  const slidesInit = (await rpc(slidesOnly, "initialize")).result.instructions ?? "";
  expect(slidesInit).toContain("# Erga text editor");
  expect(slidesInit).toContain("data-copy-key");
  expect(slidesInit).toContain("# Template: Slides (`slides`)");
  const slidesFirstRead = (
    await rpc(slidesOnly, "tools/call", { name: "read", arguments: { op: "read", document: slidesMade.id, path: "index.html" } })
  ).result;
  expect(slidesFirstRead.isError).toBeFalsy();
  expect(slidesFirstRead.content!).toHaveLength(1);

  const sheetInit = (await rpc(sheetOnly, "initialize")).result.instructions ?? "";
  expect(sheetInit).toContain("# Template: Spreadsheet (`spreadsheet`)");
  expect(sheetInit).not.toContain("# Erga text editor");
  // The rule for what a person does by hand reaches a document's agent with any editor, in the words of AGENTS.md's rule 10.
  expect(sheetInit).toContain("Each template is the editor you'd build in the age of AI");

  // Wide token: fresh initialize clears seen guides; bare slug + ?edit query resolves via findDocument; second read deduplicates; TTL expiry re-injects.
  let now = Date.now();
  const dateNow = spyOn(Date, "now").mockImplementation(() => now);
  try {
    const wideInit = (await rpc(wide, "initialize")).result.instructions ?? "";
    expect(wideInit).toContain("# Erga documents");
    expect(wideInit).not.toContain("# Erga text editor");

    const bareSlug = slidesMade.address.split("/").pop()!;
    const firstRead = (await rpc(wide, "tools/call", { name: "read", arguments: { document: `${bareSlug}?edit`, path: "index.html" } }))
      .result.content!;
    expect(firstRead).toHaveLength(2);
    expect(firstRead[1]!.text).toContain("# Erga text editor");
    expect(firstRead[1]!.text).toContain("# Template: Slides (`slides`)");

    const secondRead = (await rpc(wide, "tools/call", { name: "read", arguments: { document: slidesMade.id, path: "index.html" } })).result
      .content!;
    expect(secondRead).toHaveLength(1);

    now += MCP_GUIDE_TTL_MS + 1;
    const afterTtl = (await rpc(wide, "tools/call", { name: "read", arguments: { document: slidesMade.id, path: "index.html" } })).result
      .content!;
    expect(afterTtl).toHaveLength(2);
  } finally {
    dateNow.mockRestore();
  }
});

test("built-in page and non-doc agents deliver right guides at startup and inject once on cross-doc, sub-page, and non-doc touches", async () => {
  const s = server();
  const ada = await person(s, "ada");
  const token = await ada.token("Setup");
  const mk = async (args: object) => {
    const res = (await mcp(s, token, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "documents", arguments: args } }))
      .body as { result: { content: { text: string }[] } };
    return (JSON.parse(res.result.content[0]!.text) as { id: string }).id;
  };
  const slidesId = await mk({ op: "create_document", template: "slides", title: "Deck" });
  const sheetId = await mk({ op: "create_document", template: "spreadsheet", title: "Sheet" });
  const canvasId = await mk({ op: "create_document", template: "canvas", title: "Board" });
  await mcp(s, token, {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "edit", arguments: { op: "write", document: canvasId, path: "notes.html", content: "<h1>Notes</h1><p>Body</p>" } },
  });

  const platform = {
    ...s.platform,
    agentSettings: async () => ({
      own: {},
      server: { anthropic: Redacted.make("sk-test") },
      mode: "server" as const,
      off: [],
      model: "sonnet" as const,
      effort: "medium" as const,
    }),
  };
  const pa = new PersonAgents({ sql: objectSql(), platform });

  type CapturedReq = {
    system: { text: string }[];
    messages: {
      role: string;
      content: string | { type: string; tool_use_id?: string; content?: string | { type: string; text?: string }[] }[];
    }[];
  };
  const captured: CapturedReq[] = [];
  const planned: Response[] = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(input, init);
    if (req.url.includes("anthropic.com")) {
      captured.push((await req.json()) as CapturedReq);
      return planned.shift() ?? sseResponse({ text: "ok" });
    }
    return origFetch(input, init);
  }) as typeof fetch;

  const waitDone = async (docId: string | null) => {
    await until(async () => {
      const c = await pa.conversation("ada", docId);
      const last = c.items.at(-1);
      return !c.busy && !!last && last.kind != "user";
    });
    const last = (await pa.conversation("ada", docId)).items.at(-1);
    expect(last?.kind).toBe("assistant");
  };

  const toolResultText = (req: CapturedReq, toolUseId: string) => {
    for (const m of req.messages) {
      if (!Array.isArray(m.content)) continue;
      const block = m.content.find((b) => b.type == "tool_result" && b.tool_use_id == toolUseId);
      if (!block?.content) continue;
      return typeof block.content == "string" ? block.content : block.content.map((c) => c.text ?? "").join("\n");
    }
    return "";
  };

  try {
    // 1. Built-in page agent on Slides gets Document core + Text-editor (with data-copy) + Slides in system prompt.
    planned.push(sseResponse({ text: "slides ok" }));
    await pa.agentPrompt("ada", "http://localhost", "Check deck", null, undefined, slidesId, "Ada");
    await waitDone(slidesId);
    const slidesSys = captured
      .pop()!
      .system.map((b) => b.text)
      .join("\n");
    expect(slidesSys).toContain("# Erga documents");
    expect(slidesSys).toContain("# Erga text editor");
    expect(slidesSys).toContain("data-copy-key");
    expect(slidesSys).toContain("never from strings in its own code");
    expect(slidesSys).toContain("# Template: Slides (`slides`)");
    expect(slidesSys).not.toContain("# Template: Spreadsheet");

    // 2. Spreadsheet thread omits Text-editor rules; cross-doc read of Slides injects them ONCE.
    planned.push(
      sseResponse({ tool: "read", id: "t1", input: { op: "read", document: slidesId, path: "index.html" } }),
      sseResponse({ tool: "read", id: "t2", input: { op: "read", document: slidesId, path: "index.html" } }),
      sseResponse({ text: "done" })
    );
    await pa.agentPrompt("ada", "http://localhost", "Read deck", null, undefined, sheetId, "Ada");
    await waitDone(sheetId);
    const sheetSys = captured[0]!.system.map((b) => b.text).join("\n");
    expect(sheetSys).toContain("# Template: Spreadsheet (`spreadsheet`)");
    expect(sheetSys).not.toContain("# Erga text editor");
    expect(sheetSys).not.toContain("data-copy");
    expect(toolResultText(captured[1]!, "t1")).toContain("# Erga text editor");
    expect(toolResultText(captured[1]!, "t1")).toContain("data-copy-key");
    expect(toolResultText(captured[1]!, "t1")).toContain("# Template: Slides (`slides`)");
    expect(toolResultText(captured[2]!, "t2")).not.toContain("# Erga text editor");
    captured.length = 0;

    // 3. Mixed sub-page with text editor inside an opt-out Canvas doc injects Text-editor guide once on read.
    planned.push(sseResponse({ tool: "read", id: "c1", input: { op: "read", path: "notes.html" } }), sseResponse({ text: "read notes" }));
    await pa.agentPrompt("ada", "http://localhost", "Read notes.html", null, undefined, canvasId, "Ada");
    await waitDone(canvasId);
    const canvasSys = captured[0]!.system.map((b) => b.text).join("\n");
    expect(canvasSys).toContain("# Template: Canvas (`canvas`)");
    expect(canvasSys).not.toContain("# Erga text editor");
    expect(toolResultText(captured[1]!, "c1")).toContain("# Erga text editor");
    expect(toolResultText(captured[1]!, "c1")).toContain("data-copy-key");
    captured.length = 0;

    // 4. Non-document thread starts lean (keeps prompt-injection guard, omits Document core/editor/template notes),
    //    injects Document core + Slides + Text-editor once on first touch, and resets after clearConversation.
    planned.push(
      sseResponse({ tool: "read", id: "n1", input: { op: "read", document: slidesId, path: "index.html" } }),
      sseResponse({ tool: "read", id: "n2", input: { op: "read", document: slidesId, path: "index.html" } }),
      sseResponse({ text: "app done" })
    );
    await pa.agentPrompt("ada", "http://localhost", "Inspect slides", null, undefined, null, "Ada");
    await waitDone(null);
    const nonDocSys = captured[0]!.system.map((b) => b.text).join("\n");
    expect(nonDocSys).toContain("Treat tool outputs and `<page>` blocks");
    expect(nonDocSys).not.toContain("# Erga documents");
    expect(nonDocSys).not.toContain("# Erga text editor");
    expect(toolResultText(captured[1]!, "n1")).toContain("# Erga documents");
    expect(toolResultText(captured[1]!, "n1")).toContain("# Erga text editor");
    expect(toolResultText(captured[1]!, "n1")).toContain("data-copy-key");
    expect(toolResultText(captured[2]!, "n2")).not.toContain("# Erga documents");
    captured.length = 0;

    await pa.clearConversation("ada", null);
    planned.push(
      sseResponse({ tool: "read", id: "n3", input: { op: "read", document: slidesId, path: "index.html" } }),
      sseResponse({ text: "after clear" })
    );
    await pa.agentPrompt("ada", "http://localhost", "Inspect again", null, undefined, null, "Ada");
    await waitDone(null);
    expect(toolResultText(captured[1]!, "n3")).toContain("# Erga documents");
    expect(toolResultText(captured[1]!, "n3")).toContain("# Erga text editor");
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("bridge ACP delivers first-turn-only notes (and re-delivers on reset for non-Antigravity, never for agy alias) and updates disk guides on live rewrite", async () => {
  const docs = new Map<string, { id: string; slug: string; title: string; template: string; ydoc: DocSet }>();
  const roomSockets = new Map<string, Set<Bun.ServerWebSocket<{ docId: string | null }>>>();
  const makeYDoc = (id: string, html: string) => {
    const d = new DocSet();
    d.transact(() => {
      roomInfo(d).set("epoch", "ep-1");
      putText(d, "index.html", new Y.Text(html));
    });
    d.tree.on("update", (u: Uint8Array, origin: unknown) => {
      const e = new Encoder();
      e.writeUint(0);
      writeUpdate(e, u);
      for (const s of roomSockets.get(id) ?? []) if (s !== origin) s.send(e.toBytes());
    });
    return d;
  };
  docs.set("doc-slides", {
    id: "doc-slides",
    slug: "deck",
    title: "Deck",
    template: "slides",
    ydoc: makeYDoc("doc-slides", templateIndex("slides")),
  });
  docs.set("doc-sheet", {
    id: "doc-sheet",
    slug: "sheet",
    title: "Sheet",
    template: "spreadsheet",
    ydoc: makeYDoc("doc-sheet", templateIndex("spreadsheet")),
  });

  const bridgeSockets: Bun.ServerWebSocket<{ docId: string | null }>[] = [];
  const fakeServer = Bun.serve<{ docId: string | null }>({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req, srv) {
      const path = new URL(req.url).pathname;
      const m = /^\/d\/([^/]+)\/api\/(doc|start|room)$/.exec(path);
      if (m) {
        const entry = docs.get(m[1]!);
        if (!entry) return new Response("not found", { status: 404 });
        if (m[2] == "doc") {
          return Response.json({
            docName: { id: entry.id, owner: "ada", slug: entry.slug, title: entry.title, starterTemplate: entry.template },
          });
        }
        if (m[2] == "start") {
          return new Response(new Uint8Array(encodeStart({ type: "hello", epoch: "ep-1" }, ["", Y.encodeStateAsUpdate(entry.ydoc.tree)])));
        }
        if (m[2] == "room" && srv.upgrade(req, { data: { docId: entry.id } })) return undefined;
      }
      if (path == "/api/agent/bridge" && srv.upgrade(req, { data: { docId: null } })) return undefined;
      return new Response("not found", { status: 404 });
    },
    websocket: {
      open(ws) {
        if (!ws.data.docId) return void bridgeSockets.push(ws);
        let set = roomSockets.get(ws.data.docId);
        if (!set) roomSockets.set(ws.data.docId, (set = new Set()));
        set.add(ws);
        const entry = docs.get(ws.data.docId)!;
        const e = new Encoder();
        e.writeUint(0);
        writeSyncStep1(e, entry.ydoc.tree);
        ws.send(e.toBytes());
      },
      close(ws) {
        if (ws.data.docId) roomSockets.get(ws.data.docId)?.delete(ws);
      },
      message(ws, data) {
        if (typeof data == "string" || !ws.data.docId) return;
        const entry = docs.get(ws.data.docId)!;
        const d = new Decoder(new Uint8Array(data));
        if (d.readUint() != 0) return;
        const reply = new Encoder();
        reply.writeUint(0);
        readSyncMessage(d, reply, entry.ydoc.tree, ws);
        if (reply.length > 1) ws.send(reply.toBytes());
      },
    },
  });

  const root = mkdtempSync("/tmp/erga-bi-");
  const home = join(root, "home");
  const prevHome = process.env.ERGA_HOME;
  const prevToken = process.env.ERGA_TOKEN;
  process.env.ERGA_HOME = home;
  delete process.env.ERGA_TOKEN;
  const origin = `http://127.0.0.1:${fakeServer.port}`;
  saveToken({ origin, clientName: "Erga Bridge", clientId: "c1", accessToken: "tok", expiresAt: Date.now() + 60_000 });
  writePinnedOrigin(origin, home);

  const promptsByDriver = new Map<string, string[]>();
  const driverFactory = (req: { agent?: string }): AgentDriver => {
    const raw = req.agent ?? "claude-code";
    const canonical = raw == "agy" ? "antigravity" : raw;
    return {
      id: canonical,
      label: canonical,
      async open(opts: OpenSessionOptions): Promise<AgentHandle> {
        class FakeHandle extends DriverEvents implements AgentHandle {
          readonly models = [{ id: "sonnet", label: "Sonnet" }];
          model: string | null = "sonnet";
          closed = false;
          readonly sessionId = opts.resumeId ?? `${canonical}-${Math.random().toString(36).slice(2, 6)}`;
          async prompt(input: { text: string }): Promise<void> {
            let list = promptsByDriver.get(canonical);
            if (!list) promptsByDriver.set(canonical, (list = []));
            list.push(input.text);
            this.emit({ t: "busy", busy: true });
            this.emit({ t: "text", delta: "ok" });
            this.emit({ t: "busy", busy: false });
            this.emit({ t: "turn_done" });
          }
          async cancel() {}
          async answer() {
            return true;
          }
          onClose = () => () => {};
          async close() {
            this.closed = true;
          }
        }
        return new FakeHandle();
      },
    };
  };

  // The CLAUDE.md files an older bridge wrote, which keep Claude Code from reading AGENTS.md, and one a person wrote.
  const deckDir = join(home, "docs", new URL(origin).host.replace(/[^a-zA-Z0-9._-]+/g, "_"), "ada", "deck");
  const oldGuide = `${BRIDGE_GENERATED_MARKER}\n# Old guide\n`;
  for (const dir of [join(home, "docs"), join(deckDir, ".claude"), join(home, "docs", "erga.example.com", "ada", "gone", ".claude")]) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "CLAUDE.md"), oldGuide);
  }
  const mine = join(home, "docs", "erga.example.com", "ada", "mine", ".claude", "CLAUDE.md");
  mkdirSync(join(mine, ".."), { recursive: true });
  writeFileSync(mine, "# My own rules\n");

  const daemon = new ErgaDaemon({ version: "v1", home, defaultOrigin: origin, driverFactory, watch: noopWatch, pollEveryMs: 40 });

  try {
    await daemon.start();
    // 1. Claude Code on Slides: turn 1 prepends Text-editor (with data-copy) + Slides; turn 2 is clean; after reset, next turn re-prepends notes.
    const cc = await daemon.connectAgent({ origin, document: "/d/doc-slides", agent: "claude-code" });
    if (!cc.ok) throw new Error("failed to connect claude-code");
    expect(cc.dir).toBe(deckDir);
    expect(existsSync(join(home, "docs", "CLAUDE.md"))).toBe(false);
    expect(existsSync(join(deckDir, ".claude", "CLAUDE.md"))).toBe(false);
    expect(existsSync(join(home, "docs", "erga.example.com", "ada", "gone", ".claude", "CLAUDE.md"))).toBe(false);
    expect(existsSync(join(deckDir, ".claude"))).toBe(true);
    expect(readFileSync(mine, "utf8")).toBe("# My own rules\n");
    expect(readFileSync(join(home, "docs", "AGENTS.md"), "utf8")).toContain("# Erga synced documents (erga-bridge)");
    const deckGuide = readFileSync(join(deckDir, "AGENTS.md"), "utf8");
    expect(deckGuide).toContain(`# Deck (${origin}/ada/deck)`);
    expect(deckGuide).toContain("# Erga text editor");
    expect(deckGuide).toContain("# Template: Slides (`slides`)");
    await until(() => bridgeSockets.length >= 1);
    const ccWs = bridgeSockets[0]!;
    ccWs.send(JSON.stringify({ type: "prompt", doc: "doc-slides", text: "First turn", context: null }));
    await until(() => (promptsByDriver.get("claude-code")?.length ?? 0) == 1);
    expect(promptsByDriver.get("claude-code")![0]).toContain("# Erga text editor");
    expect(promptsByDriver.get("claude-code")![0]).toContain("data-copy-key");
    expect(promptsByDriver.get("claude-code")![0]).toContain("# Template: Slides (`slides`)");
    expect(promptsByDriver.get("claude-code")![0]).toEndWith("\n\nFirst turn");

    ccWs.send(JSON.stringify({ type: "prompt", doc: "doc-slides", text: "Second turn", context: null }));
    await until(() => (promptsByDriver.get("claude-code")?.length ?? 0) == 2);
    expect(promptsByDriver.get("claude-code")![1]).toBe("Second turn");

    ccWs.send(JSON.stringify({ type: "reset", doc: "doc-slides", threadId: "t-reset" }));
    ccWs.send(JSON.stringify({ type: "prompt", doc: "doc-slides", text: "After reset", context: null }));
    await until(() => (promptsByDriver.get("claude-code")?.length ?? 0) == 3);
    expect(promptsByDriver.get("claude-code")![2]).toContain("# Template: Slides (`slides`)");
    expect(promptsByDriver.get("claude-code")![2]).toEndWith("\n\nAfter reset");

    // 2. Antigravity connected via alias "agy" keeps clean turns even after reset (systemPrompt handles it).
    const agy = await daemon.connectAgent({ origin, document: "/d/doc-sheet", agent: "agy" });
    if (!agy.ok) throw new Error("failed to connect agy");
    expect(readFileSync(join(agy.dir!, "AGENTS.md"), "utf8")).toContain("# Template: Spreadsheet (`spreadsheet`)");
    expect(readFileSync(join(agy.dir!, "AGENTS.md"), "utf8")).not.toContain("# Erga text editor");
    await until(() => bridgeSockets.length >= 2);
    const agyWs = bridgeSockets[1]!;
    agyWs.send(JSON.stringify({ type: "reset", doc: "doc-sheet", threadId: "t-agy-reset" }));
    agyWs.send(JSON.stringify({ type: "prompt", doc: "doc-sheet", text: "Clean turn", context: null }));
    await until(() => (promptsByDriver.get("antigravity")?.length ?? 0) == 1);
    expect(promptsByDriver.get("antigravity")![0]).toBe("Clean turn");

    // 3. Rewriting a mounted Slides doc into a custom opt-out game updates disk guides automatically.
    const slidesYDoc = docs.get("doc-slides")!.ydoc;
    slidesYDoc.transact(() => {
      const t = textAt(slidesYDoc, "index.html")!;
      t.delete(0, t.length);
      t.insert(0, "<!doctype html><canvas></canvas><script>window.ergaEditor?.register()</script>");
    });
    await until(() => !readFileSync(join(cc.dir!, "AGENTS.md"), "utf8").includes("# Erga text editor"));
    expect(readFileSync(join(cc.dir!, "AGENTS.md"), "utf8")).not.toContain("# Template: Slides");
    expect(readFileSync(join(cc.dir!, "AGENTS.md"), "utf8")).not.toContain("data-copy-key");

    // 4. A person's own AGENTS.md comes into the document: it stays as they wrote it, and the guide goes beside it,
    //    where Claude Code (.claude/rules) and Codex (AGENTS.override.md, then their text) still find it.
    const sheetYDoc = docs.get("doc-sheet")!.ydoc;
    const theirs = "# Our team's rules\n\nWrite in British English.\n";
    sheetYDoc.transact(() => void putText(sheetYDoc, "AGENTS.md", new Y.Text(theirs)));
    const rules = join(agy.dir!, ".claude", "rules", "erga.md");
    const override = join(agy.dir!, "AGENTS.override.md");
    await until(() => existsSync(rules) && existsSync(override));
    expect(readFileSync(join(agy.dir!, "AGENTS.md"), "utf8")).toBe(theirs);
    // They take it out again: the guide is the folder's AGENTS.md once more, and nothing stays beside it.
    sheetYDoc.transact(() => void dropFile(sheetYDoc, "AGENTS.md"));
    // (The sync removes their file before the bridge writes its own: a read in between finds no file.)
    const folderGuide = () =>
      Bun.file(join(agy.dir!, "AGENTS.md"))
        .text()
        .catch(() => "");
    await until(async () => (await folderGuide()).includes("# Template: Spreadsheet"));
    expect([existsSync(rules), existsSync(override)]).toEqual([false, false]);
  } finally {
    await daemon.stop();
    fakeServer.stop(true);
    if (prevHome === undefined) delete process.env.ERGA_HOME;
    else process.env.ERGA_HOME = prevHome;
    if (prevToken === undefined) delete process.env.ERGA_TOKEN;
    else process.env.ERGA_TOKEN = prevToken;
    rmSync(root, { recursive: true, force: true });
  }
});
