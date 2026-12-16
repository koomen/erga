// Regression tests for YjsDiskSync, PersonAgents dead-socket cleanup & edit access,
// ErgaBridgeClient reconnect semantics, daemon mount deduplication & socket perms,
// and device-code browser-open and login flows.

import { expect, test } from "bun:test";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  type watch,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import * as Y from "yjs";
import { activeBridge, bridgeStep, EMPTY_BRIDGES, panelOptions } from "../../../agents/person/bridge.ts";
import { PersonAgents } from "../../../agents/person/sessions.ts";
import { cachedToken, defaultOrigin, isRemoteSession, login, saveToken, shouldOpenBrowser, stateDir } from "../../../bridge/core/auth.ts";
import { ErgaBridgeClient } from "../../../bridge/core/bridge-client.ts";
import { ErgaDaemon } from "../../../bridge/core/daemon.ts";
import { daemonLockPath, daemonRpc, daemonSocketPath, isPidAlive } from "../../../bridge/core/daemon-io.ts";
import { YjsDiskSync } from "../../../bridge/core/yjs-sync.ts";
import { DocSet, roomInfo, assetAt, putAsset, putText, textAt } from "../../../document/model/content.ts";
import { digest } from "../../../document/room/room.ts";
import { encodeStart } from "../../../contracts/room/socket.ts";
import { Decoder, Encoder, readSyncMessage, writeSyncStep1, writeUpdate } from "../../../contracts/room/yjs.ts";
import { fakePlatform } from "../../helpers/platform.ts";
import { objectSql as sqliteChat } from "../../helpers/memory-sql.ts";
import { until } from "../../helpers/until.ts";

const noopWatch = (() => ({ close() {} })) as unknown as typeof watch;

test("YjsDiskSync matches Erga's 16-char SHA-1 asset digest without upload/download loops", async () => {
  const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
  const localBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 8, 7, 6]);
  const stored = new Map<string, Uint8Array>([["logo.png", pngBytes]]);
  const gets: string[] = [];
  const puts: string[] = [];

  const serverDoc = new DocSet();
  serverDoc.transact(() => {
    roomInfo(serverDoc).set("epoch", "ep-1");
    const t = new Y.Text();
    t.insert(0, "<p>ok</p>");
    putText(serverDoc, "index.html", t);
    putAsset(serverDoc, "logo.png", digest(pngBytes));
  });

  const sockets = new Set<Bun.ServerWebSocket<undefined>>();
  serverDoc.tree.on("update", (u, origin) => {
    const e = new Encoder();
    e.writeUint(0);
    writeUpdate(e, u);
    const frame = e.toBytes();
    for (const s of sockets) if (s !== origin) s.send(frame);
  });

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req, srv) {
      const url = new URL(req.url);
      if (url.pathname == "/d/doc1/api/start")
        return new Response(new Uint8Array(encodeStart({ type: "hello", epoch: "ep-1" }, ["", Y.encodeStateAsUpdate(serverDoc.tree)])));
      if (url.pathname == "/d/doc1/api/room" && srv.upgrade(req, { data: undefined })) return undefined;
      if (url.pathname.startsWith("/d/doc1/doc/") && req.method == "GET") {
        const p = decodeURIComponent(url.pathname.slice("/d/doc1/doc/".length));
        gets.push(p);
        const b = stored.get(p);
        return b ? new Response(new Uint8Array(b)) : new Response("missing", { status: 404 });
      }
      if (url.pathname.startsWith("/d/doc1/api/files/") && req.method == "PUT") {
        const p = decodeURIComponent(url.pathname.slice("/d/doc1/api/files/".length));
        const b = new Uint8Array(await req.arrayBuffer());
        puts.push(p);
        stored.set(p, b);
        serverDoc.transact(() => putAsset(serverDoc, p, digest(b)));
        return Response.json({ ok: true });
      }
      return new Response("not found", { status: 404 });
    },
    websocket: {
      open(ws) {
        sockets.add(ws);
        const e = new Encoder();
        e.writeUint(0);
        writeSyncStep1(e, serverDoc.tree);
        ws.send(e.toBytes());
      },
      close(ws) {
        sockets.delete(ws);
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

  const syncRoot = mkdtempSync(join(tmpdir(), "erga-asset-sync-"));
  const dir = join(syncRoot, "doc");
  const sync = new YjsDiskSync({
    origin: `http://127.0.0.1:${server.port}`,
    docId: "doc1",
    dir,
    base: join(syncRoot, "synced"),
    token: async () => "tok",
    watch: noopWatch,
    pollEveryMs: 40,
  });
  try {
    await sync.start();
    expect(new Uint8Array(readFileSync(join(dir, "logo.png")))).toEqual(pngBytes);
    expect(gets).toEqual(["logo.png"]);
    await sync.flush();
    expect(puts).toEqual([]);

    writeFileSync(join(dir, "banner.png"), localBytes);
    await sync.flush();
    await until(() => assetAt(sync.doc, "banner.png") == digest(localBytes));
    await sync.flush();
    expect(puts).toEqual(["banner.png"]);
    expect(gets).toEqual(["logo.png"]);
  } finally {
    await sync.stop();
    server.stop(true);
    serverDoc.destroy();
    rmSync(syncRoot, { recursive: true, force: true });
  }
});

test("YjsDiskSync writes merged text back to disk after concurrent edits and preserves new local files across epoch reset", async () => {
  let epoch = "ep-1";
  let serverDoc = new DocSet();
  serverDoc.transact(() => {
    roomInfo(serverDoc).set("epoch", epoch);
    const t = new Y.Text();
    t.insert(0, "alpha\nbeta\ngamma\n");
    putText(serverDoc, "index.html", t);
  });

  const sockets = new Set<Bun.ServerWebSocket<undefined>>();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req, srv) {
      const url = new URL(req.url);
      if (url.pathname == "/d/doc1/api/start")
        return new Response(new Uint8Array(encodeStart({ type: "hello", epoch }, ["", Y.encodeStateAsUpdate(serverDoc.tree)])));
      if (url.pathname == "/d/doc1/api/room" && srv.upgrade(req, { data: undefined })) return undefined;
      return new Response("not found", { status: 404 });
    },
    websocket: {
      open(ws) {
        sockets.add(ws);
        const e = new Encoder();
        e.writeUint(0);
        writeSyncStep1(e, serverDoc.tree);
        ws.send(e.toBytes());
      },
      close(ws) {
        sockets.delete(ws);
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

  const syncRoot = mkdtempSync(join(tmpdir(), "erga-merge-epoch-"));
  const dir = join(syncRoot, "doc");
  const sync = new YjsDiskSync({
    origin: `http://127.0.0.1:${server.port}`,
    docId: "doc1",
    dir,
    base: join(syncRoot, "synced"),
    token: async () => "tok",
    watch: noopWatch,
    pollEveryMs: 40,
  });
  try {
    await sync.start();
    writeFileSync(join(dir, "index.html"), "alpha\nbeta\nGAMMA\n");
    const flushDone = sync.flush();
    sync.doc.transact(() => {
      const t = textAt(sync.doc, "index.html")!;
      t.delete(0, 5);
      t.insert(0, "ALPHA");
    }, "concurrent-remote");
    await flushDone;
    expect(textAt(sync.doc, "index.html")?.toString()).toBe("ALPHA\nbeta\nGAMMA\n");
    expect(readFileSync(join(dir, "index.html"), "utf8")).toBe("ALPHA\nbeta\nGAMMA\n");

    writeFileSync(join(dir, "draft.md"), "# Keep me\n");
    await sync.flush();
    const oldServerDoc = serverDoc;
    epoch = "ep-2";
    serverDoc = new DocSet();
    serverDoc.transact(() => {
      roomInfo(serverDoc).set("epoch", epoch);
      const t = new Y.Text();
      t.insert(0, "ALPHA\nbeta\nGAMMA\n");
      putText(serverDoc, "index.html", t);
    });
    for (const s of [...sockets]) s.close(4409, "stale epoch");
    oldServerDoc.destroy();
    await until(() => textAt(serverDoc, "draft.md")?.toString() == "# Keep me\n");
  } finally {
    await sync.stop();
    server.stop(true);
    serverDoc.destroy();
    rmSync(syncRoot, { recursive: true, force: true });
  }
});

test("PersonAgents removes dead bridges on send failure and enforces edit access on turn_done", async () => {
  const docCalls: Array<{ id: string; url: string }> = [];
  const roles = new Map<string, "owner" | "editor" | "viewer" | null>([
    ["doc-edit", "editor"],
    ["doc-view", "viewer"],
    ["doc-none", null],
  ]);

  const platform = fakePlatform({
    agentSettings: async () => ({ missing: "no API keys" }),
    directory: {
      route: async (id: string) => ({ id, owner: "pete", test: false }),
      openAs: async (_who: unknown, _owner: string, id: string) =>
        roles.has(id) ? { doc: { id, owner: "pete", test: false }, role: roles.get(id)! } : null,
      users: { isAdmin: async () => false },
    },
    docs: {
      fetch: async (doc: { id: string }, req: Request) => {
        docCalls.push({ id: doc.id, url: new URL(req.url).pathname });
        return new Response("ok");
      },
    },
  });

  const agents = new PersonAgents({ sql: sqliteChat(), platform });
  const tabMsgs: Record<string, unknown>[] = [];
  const leave = agents.join(
    new Request("http://localhost:4400/api/agent/events?doc=doc-edit", { headers: { "x-erga-login": "pete" } }),
    (text) => tabMsgs.push(JSON.parse(text) as Record<string, unknown>)
  );

  let failSend = false;
  let closed = false;
  const bridge = agents.joinBridge(
    { login: "pete", grantId: "g1", label: "Erga Bridge", onlyDoc: null, origin: "http://localhost:4400" },
    () => {
      if (failSend) throw new Error("socket closed");
    },
    () => {
      closed = true;
    }
  );

  try {
    bridge.message(JSON.stringify({ type: "hello", id: "agy-1", agent: "antigravity", label: "Antigravity", version: "dev" }));
    await until(() => tabMsgs.some((m) => m.type == "model" && m.enabled == true));

    bridge.message(JSON.stringify({ type: "turn_done", doc: "doc-view" }));
    bridge.message(JSON.stringify({ type: "turn_done", doc: "doc-none" }));
    bridge.message(JSON.stringify({ type: "turn_done", doc: "doc-edit" }));
    await until(() => docCalls.length == 1);
    expect(docCalls).toEqual([{ id: "doc-edit", url: "/api/turn-done" }]);

    tabMsgs.length = 0;
    failSend = true;
    const res = await agents.agentPrompt("pete", "http://localhost:4400", "Hi", null, [], "doc-edit", "Pete", "m1");
    expect(res.ok).toBe(false);
    expect(closed).toBe(true);
    await until(() => tabMsgs.some((m) => m.type == "model" && m.disconnected === true));
  } finally {
    leave();
  }
});

test("bridge reconnect preserves explicit switch to an embedded model and sets reconnect flag on retry", async () => {
  let st = bridgeStep(EMPTY_BRIDGES, {
    on: "connect",
    fallbackThreadId: "t1",
    bridge: {
      id: "agy-1",
      agent: "antigravity",
      label: "Antigravity",
      version: "dev",
      grantId: "g1",
      onlyDoc: null,
      sessionId: "s1",
      cwd: null,
      connectedAt: 1,
    },
  }).state;
  st = bridgeStep(st, { on: "bind", id: "agy-1", doc: "doc1", sessionId: "s1", fallbackThreadId: "t1" }).state;
  st = bridgeStep(st, { on: "select", doc: "doc1", choice: "sonnet" }).state;
  expect(activeBridge(st, "doc1")).toBeNull();

  st = bridgeStep(st, { on: "disconnect", id: "agy-1" }).state;
  st = bridgeStep(st, {
    on: "connect",
    fallbackThreadId: "t2",
    reconnect: true,
    bridge: {
      id: "agy-1",
      agent: "antigravity",
      label: "Antigravity",
      version: "dev",
      grantId: "g1",
      onlyDoc: null,
      sessionId: "s1",
      cwd: null,
      connectedAt: 2,
    },
  }).state;
  st = bridgeStep(st, { on: "bind", id: "agy-1", doc: "doc1", sessionId: "s1", fallbackThreadId: "t2", reconnect: true }).state;
  expect(activeBridge(st, "doc1")).toBeNull();
  expect(panelOptions(st, "doc1", [{ id: "sonnet", label: "Sonnet" }]).map((o) => o.id)).toEqual(["local:agy-1", "sonnet"]);

  const received: Record<string, unknown>[] = [];
  let opens = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req, srv) {
      if (new URL(req.url).pathname == "/api/agent/bridge" && srv.upgrade(req, { data: undefined })) return undefined;
      return new Response("not found", { status: 404 });
    },
    websocket: {
      open() {
        opens++;
      },
      message(ws, data) {
        const s = String(data);
        if (!s.startsWith("{")) return;
        const parsed = JSON.parse(s) as Record<string, unknown>;
        received.push(parsed);
        if (opens == 1 && parsed.type == "bind") ws.close(1011, "drop");
      },
    },
  });
  const client = new ErgaBridgeClient({
    origin: `http://127.0.0.1:${server.port}`,
    id: "agy-1",
    agent: "antigravity",
    label: "Antigravity",
    version: "dev",
    token: async () => "tok",
    onMessage: () => {},
  });
  try {
    await client.start();
    client.bind("doc1", { label: "Antigravity", sessionId: "s1" });
    await until(() => received.filter((m) => m.type == "bind").length >= 2);
    const hellos = received.filter((m) => m.type == "hello");
    const binds = received.filter((m) => m.type == "bind");
    expect(hellos[0].reconnect).toBeUndefined();
    expect(hellos[1].reconnect).toBe(true);
    expect(binds[0].reconnect).toBeUndefined();
    expect(binds[1].reconnect).toBe(true);
  } finally {
    client.stop();
    server.stop(true);
  }
});

test("ErgaDaemon deduplicates concurrent mounts and restricts bridge.sock permissions to 0600", async () => {
  const serverDoc = new DocSet();
  serverDoc.transact(() => {
    roomInfo(serverDoc).set("epoch", "ep-1");
    const t = new Y.Text();
    t.insert(0, "<p>hi</p>");
    putText(serverDoc, "index.html", t);
  });

  const server = Bun.serve<{ path: string }>({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req, srv) {
      const url = new URL(req.url);
      if (url.pathname == "/d/doc1/api/doc") return Response.json({ docName: { id: "doc1", owner: "pete", slug: "demo", title: "Demo" } });
      if (url.pathname == "/d/doc1/api/start")
        return new Response(new Uint8Array(encodeStart({ type: "hello", epoch: "ep-1" }, ["", Y.encodeStateAsUpdate(serverDoc.tree)])));
      if ((url.pathname == "/d/doc1/api/room" || url.pathname == "/api/agent/bridge") && srv.upgrade(req, { data: { path: url.pathname } }))
        return undefined;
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

  const root = mkdtempSync("/tmp/erga-daemon-perm-");
  const home = join(root, "home");
  mkdirSync(home, { recursive: true });
  const prevHome = process.env.ERGA_HOME;
  const prevTok = process.env.ERGA_TOKEN;
  process.env.ERGA_HOME = home;
  delete process.env.ERGA_TOKEN;
  const origin = `http://127.0.0.1:${server.port}`;
  saveToken({ origin, clientName: "Erga Bridge", clientId: "c1", accessToken: "tok", expiresAt: Date.now() + 60_000 });
  const daemon = new ErgaDaemon({ home, defaultOrigin: origin, watch: noopWatch, pollEveryMs: 40 });

  try {
    await daemon.start();
    daemon.startSocket();
    expect(statSync(home).mode & 0o777).toBe(0o700);
    expect(statSync(stateDir(home)).mode & 0o777).toBe(0o700);
    expect(statSync(daemonSocketPath(home)).mode & 0o777).toBe(0o600);

    const [a, b] = await Promise.all([
      daemon.openDocument({ origin, document: "/d/doc1" }),
      daemon.openDocument({ origin, document: "/d/doc1" }),
    ]);
    expect(a.ok && b.ok).toBe(true);
    expect(daemon.status().mounts.length).toBe(1);
  } finally {
    await daemon.stop();
    if (prevHome === undefined) delete process.env.ERGA_HOME;
    else process.env.ERGA_HOME = prevHome;
    if (prevTok !== undefined) process.env.ERGA_TOKEN = prevTok;
    server.stop(true);
    serverDoc.destroy();
    rmSync(root, { recursive: true, force: true });
  }
  expect(existsSync(root)).toBe(false);
});

test("isRemoteSession and shouldOpenBrowser open in macOS/Windows/Linux-with-display including hc terminals, and print only on SSH, ERGA_REMOTE=1, headless Linux, or --no-open", () => {
  // macOS and Windows always open (including inside an hc terminal).
  expect(isRemoteSession({}, "darwin")).toBe(false);
  expect(isRemoteSession({ HC_TERMINAL_ID: "hc-42" }, "darwin")).toBe(false);
  expect(shouldOpenBrowser({ env: { HC_TERMINAL_ID: "hc-42" }, platform: "darwin" })).toBe(true);
  expect(isRemoteSession({}, "win32")).toBe(false);
  expect(shouldOpenBrowser({ env: { HC_TERMINAL_ID: "hc-42" }, platform: "win32" })).toBe(true);

  // Linux opens only with DISPLAY or WAYLAND_DISPLAY.
  expect(isRemoteSession({ DISPLAY: ":0" }, "linux")).toBe(false);
  expect(isRemoteSession({ WAYLAND_DISPLAY: "wayland-0" }, "linux")).toBe(false);
  expect(isRemoteSession({ DISPLAY: ":0", HC_TERMINAL_ID: "hc-42" }, "linux")).toBe(false);
  expect(isRemoteSession({}, "linux")).toBe(true);
  expect(shouldOpenBrowser({ env: {}, platform: "linux" })).toBe(false);

  // SSH and ERGA_REMOTE=1 always mean print only (even on macOS or Linux with DISPLAY).
  for (const sshEnv of [{ SSH_CONNECTION: "1 2 3 4" }, { SSH_TTY: "/dev/pts/0" }, { SSH_CLIENT: "1 2 3" }]) {
    expect(isRemoteSession(sshEnv, "darwin")).toBe(true);
    expect(shouldOpenBrowser({ env: sshEnv, platform: "darwin" })).toBe(false);
    expect(isRemoteSession({ ...sshEnv, DISPLAY: ":0" }, "linux")).toBe(true);
  }
  expect(isRemoteSession({ ERGA_REMOTE: "1" }, "darwin")).toBe(true);
  expect(shouldOpenBrowser({ env: { ERGA_REMOTE: "1" }, platform: "darwin" })).toBe(false);
  expect(shouldOpenBrowser({ env: { ERGA_REMOTE: "1", DISPLAY: ":0" }, platform: "linux" })).toBe(false);

  // --no-open (`open: false`) always prints only, even on macOS.
  expect(shouldOpenBrowser({ open: false, env: {}, platform: "darwin" })).toBe(false);
  expect(shouldOpenBrowser({ open: false, env: { HC_TERMINAL_ID: "hc-42" }, platform: "darwin" })).toBe(false);
});

const BRIDGE_CLI = join(import.meta.dir, "../../..", "bridge", "core", "cli.ts");

test("concurrent daemon startups enforce a single instance and reclaim stale dead-PID locks", async () => {
  const home = mkdtempSync("/tmp/erga-daemon-lock-");
  const env = { ...process.env, ERGA_HOME: home, ERGA_TOKEN: "", ERGA_DAEMON_PARENT_PID: String(process.pid) };
  const procs: Array<ReturnType<typeof Bun.spawn>> = [];
  const spawnDaemonProc = () => {
    const p = Bun.spawn([process.execPath, BRIDGE_CLI, "daemon"], { env, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    procs.push(p);
    return p;
  };

  try {
    // 1. Launch 3 daemon processes concurrently against the same ERGA_HOME.
    const batch = [spawnDaemonProc(), spawnDaemonProc(), spawnDaemonProc()];
    await until(async () => {
      const st = await daemonRpc<{ ok?: boolean; pid?: number }>("/status", undefined, 300, home);
      return st?.ok === true && typeof st.pid == "number";
    });
    // Exactly 2 losers must exit cleanly (code 0), leaving 1 live owner.
    await until(() => batch.filter((p) => p.exitCode != null).length >= 2, 3_000);
    const alive = batch.filter((p) => p.exitCode == null);
    const exited = batch.filter((p) => p.exitCode != null);
    expect(alive.length).toBe(1);
    expect(exited.map((p) => p.exitCode)).toEqual([0, 0]);

    const winner = alive[0];
    const st1 = await daemonRpc<{ ok?: boolean; pid?: number }>("/status", undefined, 500, home);
    expect(st1?.ok).toBe(true);
    expect(st1?.pid).toBe(winner.pid);
    const sock = daemonSocketPath(home);
    const sockIno1 = lstatSync(sock).ino;

    // 2. Starting another daemon while the winner is live exits cleanly without touching socket or mounts.
    const extra = spawnDaemonProc();
    expect(await extra.exited).toBe(0);
    expect(lstatSync(sock).ino).toBe(sockIno1);
    const st2 = await daemonRpc<{ ok?: boolean; pid?: number }>("/status", undefined, 500, home);
    expect(st2?.pid).toBe(winner.pid);

    // An in-process ErgaDaemon targeting the same ERGA_HOME must also refuse to bind or start.
    const rival = new ErgaDaemon({ home });
    expect(rival.startSocket()).toBe(false);
    expect(await rival.start()).toBe(false);
    await rival.stop();
    expect(lstatSync(sock).ino).toBe(sockIno1);

    // 3. Stop the winner cleanly and verify lock & socket are removed.
    winner.kill("SIGTERM");
    expect(await winner.exited).toBe(0);
    expect(existsSync(sock)).toBe(false);
    const lockPath = daemonLockPath(home);
    expect(existsSync(lockPath)).toBe(false);

    // 4. Write a stale lock referencing a guaranteed-dead PID, then race 2 daemons to reclaim it.
    const dead = Bun.spawn([process.execPath, "-e", ""], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    await dead.exited;
    writeFileSync(lockPath, JSON.stringify({ pid: dead.pid, token: "stale-token", startedAt: Date.now() - 10_000 }) + "\n");

    const reclaimBatch = [spawnDaemonProc(), spawnDaemonProc()];
    await until(() => reclaimBatch.filter((p) => p.exitCode != null).length >= 1, 3_000);
    const reclaimed = reclaimBatch.find((p) => p.exitCode == null)!;
    const reclaimLoser = reclaimBatch.find((p) => p.exitCode != null)!;
    expect(reclaimLoser.exitCode).toBe(0);
    await until(async () => {
      const st = await daemonRpc<{ ok?: boolean; pid?: number }>("/status", undefined, 300, home);
      return st?.ok === true && st.pid == reclaimed.pid;
    });
    expect(reclaimed.exitCode).toBeNull();
    const lockData = JSON.parse(readFileSync(lockPath, "utf8")) as { pid?: number; token?: string };
    expect(lockData.pid).toBe(reclaimed.pid);
    expect(lockData.token).not.toBe("stale-token");

    reclaimed.kill("SIGTERM");
    expect(await reclaimed.exited).toBe(0);
    expect(existsSync(sock)).toBe(false);
    expect(existsSync(lockPath)).toBe(false);
  } finally {
    for (const p of procs) {
      if (p.exitCode == null) {
        try {
          p.kill("SIGTERM");
        } catch {
          /* already dead */
        }
      }
    }
    await until(() => procs.every((p) => p.exitCode != null), 2_000).catch(() => {});
    for (const p of procs) {
      if (p.exitCode == null) {
        try {
          p.kill("SIGKILL");
        } catch {
          /* already dead */
        }
      }
    }
    await Promise.allSettled(procs.map((p) => p.exited));
    await until(() => procs.every((p) => !isPidAlive(p.pid)), 2_000).catch(() => {});
    rmSync(home, { recursive: true, force: true });
  }
  expect(existsSync(home)).toBe(false);
  for (const p of procs) expect(isPidAlive(p.pid)).toBe(false);
});

test("exiting older daemon does not unlink a newer daemon's live bridge.sock or daemon.lock", async () => {
  const home = mkdtempSync("/tmp/erga-daemon-safe-stop-");
  const sock = daemonSocketPath(home);
  const lockPath = daemonLockPath(home);
  const env = { ...process.env, ERGA_HOME: home, ERGA_TOKEN: "", ERGA_DAEMON_PARENT_PID: String(process.pid) };

  const older = Bun.spawn([process.execPath, BRIDGE_CLI, "daemon"], { env, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  let newerServer: ReturnType<typeof Bun.serve> | null = null;
  const d1 = new ErgaDaemon({ home });

  try {
    await until(async () => {
      const st = await daemonRpc<{ ok?: boolean; pid?: number }>("/status", undefined, 300, home);
      return st?.ok === true && st.pid == older.pid;
    });

    // Replace bridge.sock and daemon.lock with a newer live server's socket and lockfile.
    const tmpNewSock = join(dirname(sock), ".newer.sock");
    newerServer = Bun.serve({
      unix: tmpNewSock,
      fetch(req) {
        if (new URL(req.url).pathname == "/status") return Response.json({ ok: true, pid: 777777, version: "newer" });
        return Response.json({ ok: false }, { status: 404 });
      },
    });
    renameSync(tmpNewSock, sock);
    const newerSockIno = lstatSync(sock).ino;
    writeFileSync(lockPath, JSON.stringify({ pid: process.pid, token: "newer-lock-token", startedAt: Date.now() }) + "\n");

    // Shut down the older daemon via SIGTERM: it must NOT unlink the newer socket or lockfile!
    older.kill("SIGTERM");
    expect(await older.exited).toBe(0);

    expect(existsSync(sock)).toBe(true);
    expect(lstatSync(sock).ino).toBe(newerSockIno);
    const st = await daemonRpc<{ ok?: boolean; pid?: number; version?: string }>("/status", undefined, 500, home);
    expect(st).toEqual({ ok: true, pid: 777777, version: "newer" });
    expect(existsSync(lockPath)).toBe(true);
    expect(JSON.parse(readFileSync(lockPath, "utf8")).token).toBe("newer-lock-token");

    // Clean up newer mock and verify the same invariant for in-process ErgaDaemon.stop().
    newerServer.stop(true);
    newerServer = null;
    rmSync(sock, { force: true });
    rmSync(lockPath, { force: true });

    expect(d1.startSocket()).toBe(true);
    const tmpSecond = join(dirname(sock), ".second.sock");
    newerServer = Bun.serve({
      unix: tmpSecond,
      fetch() {
        return Response.json({ ok: true, pid: 888888, version: "second" });
      },
    });
    renameSync(tmpSecond, sock);
    const secondSockIno = lstatSync(sock).ino;
    writeFileSync(lockPath, JSON.stringify({ pid: process.pid, token: "second-lock-token", startedAt: Date.now() }) + "\n");

    await d1.stop();
    expect(existsSync(sock)).toBe(true);
    expect(lstatSync(sock).ino).toBe(secondSockIno);
    expect(await daemonRpc<{ ok?: boolean; pid?: number; version?: string }>("/status", undefined, 500, home)).toEqual({
      ok: true,
      pid: 888888,
      version: "second",
    });
    expect(JSON.parse(readFileSync(lockPath, "utf8")).token).toBe("second-lock-token");
  } finally {
    await d1.stop().catch(() => {});
    newerServer?.stop(true);
    if (older.exitCode == null) {
      try {
        older.kill("SIGTERM");
      } catch {
        /* already dead */
      }
      await until(() => older.exitCode != null, 2_000).catch(() => {});
    }
    if (older.exitCode == null) {
      try {
        older.kill("SIGKILL");
      } catch {
        /* already dead */
      }
    }
    await older.exited.catch(() => {});
    await until(() => !isPidAlive(older.pid), 2_000).catch(() => {});
    rmSync(home, { recursive: true, force: true });
  }
  expect(existsSync(home)).toBe(false);
  expect(isPidAlive(older.pid)).toBe(false);
});

test("OAuth login opens browser in hc terminal on macOS, uses code paste over SSH, prints only with --no-open, saves token on approve, refuses --token, and handles deny, timeout, and SIGINT", async () => {
  let seenVerifier = "";

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname == "/.well-known/oauth-authorization-server") {
        return Response.json({
          issuer: url.origin,
          authorization_endpoint: `${url.origin}/oauth/authorize`,
          token_endpoint: `${url.origin}/oauth/token`,
          registration_endpoint: `${url.origin}/oauth/register`,
        });
      }
      if (url.pathname == "/oauth/register") {
        return Response.json({ client_id: "Erga-Bridge.a1b2c3" }, { status: 201 });
      }
      if (url.pathname == "/oauth/token") {
        const body = new URLSearchParams(await req.text());
        seenVerifier = body.get("code_verifier") ?? "";
        if (body.get("code") == "pkce-code-ok" && seenVerifier.length > 20) {
          return Response.json({ access_token: "tok-oauth-ok", refresh_token: "ref-oauth-ok", expires_in: 3600 });
        }
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      }
      return new Response("not found", { status: 404 });
    },
  });

  const home = mkdtempSync(join(tmpdir(), "erga-oauth-login-test-"));
  const prevHome = process.env.ERGA_HOME;
  const prevServer = process.env.ERGA_SERVER;
  process.env.ERGA_HOME = home;
  delete process.env.ERGA_SERVER;
  const origin = `http://127.0.0.1:${server.port}`;

  const hitCallback = async (authUrl: string, params: Record<string, string>) => {
    const parsed = new URL(authUrl);
    const cb = new URL(parsed.searchParams.get("redirect_uri")!);
    cb.searchParams.set("state", parsed.searchParams.get("state")!);
    for (const [k, v] of Object.entries(params)) cb.searchParams.set(k, v);
    return fetch(cb.toString());
  };

  try {
    expect(defaultOrigin()).toBe("http://localhost:4400");

    // 1. macOS inside an hc terminal: opens the browser automatically AND prints URL, then saves token on loopback callback.
    const opened1: string[] = [];
    const logs1: string[] = [];
    const p1 = login(origin, "Erga Bridge", {
      env: { HC_TERMINAL_ID: "hc-99" },
      platform: "darwin",
      openBrowser: (u) => {
        opened1.push(u);
      },
      log: (line) => logs1.push(line),
    });
    await until(() => opened1.length == 1);
    expect(opened1[0]).toStartWith(`${origin}/oauth/authorize?`);
    expect(new URL(opened1[0]).searchParams.get("redirect_uri")).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);
    expect(new URL(opened1[0]).searchParams.get("expires")).toMatch(/^\d+$/);
    expect(logs1.join("\n")).toContain(opened1[0]);
    const cb1 = await hitCallback(opened1[0], { code: "pkce-code-ok" });
    expect(cb1.status).toBe(200);
    const tok1 = await p1;
    expect(tok1.accessToken).toBe("tok-oauth-ok");
    expect(cachedToken(origin, "Erga Bridge")?.accessToken).toBe("tok-oauth-ok");
    expect(defaultOrigin()).toBe(origin);

    // 2. Over SSH: uses /oauth/device/done remote PKCE code paste, prints URL only, does NOT open the browser.
    const openedSsh: string[] = [];
    const logsSsh: string[] = [];
    const tokSsh = await login(origin, "Erga Bridge", {
      env: { SSH_CONNECTION: "10.0.0.1 1234 10.0.0.2 22" },
      platform: "darwin",
      openBrowser: (u) => {
        openedSsh.push(u);
      },
      log: (line) => logsSsh.push(line),
      readCode: async () => "pkce-code-ok",
    });
    expect(openedSsh).toEqual([]);
    expect(tokSsh.accessToken).toBe("tok-oauth-ok");
    const sshUrl = /https?:\/\/\S+\/oauth\/authorize\?\S+/.exec(logsSsh.join("\n"))?.[0] ?? "";
    expect(new URL(sshUrl).searchParams.get("redirect_uri")).toBe(`${origin}/oauth/device/done`);

    // 3. With --no-open (`open: false`): prints loopback URL only, does NOT open the browser.
    const openedNoOpen: string[] = [];
    const logsNoOpen: string[] = [];
    const p3 = login(origin, "Erga Bridge", {
      open: false,
      env: {},
      platform: "darwin",
      openBrowser: (u) => {
        openedNoOpen.push(u);
      },
      log: (line) => logsNoOpen.push(line),
    });
    await until(() => logsNoOpen.some((l) => l.includes(`${origin}/oauth/authorize?`)));
    expect(openedNoOpen).toEqual([]);
    const noOpenUrl = /https?:\/\/\S+\/oauth\/authorize\?\S+/.exec(logsNoOpen.join("\n"))![0];
    await hitCallback(noOpenUrl, { code: "pkce-code-ok" });
    expect((await p3).accessToken).toBe("tok-oauth-ok");

    // 4. Denied on page -> terse plain error.
    const logsDeny: string[] = [];
    const pDeny = login(origin, "Erga Bridge", { open: false, env: {}, log: (l) => logsDeny.push(l) }).catch((e) => e as Error);
    await until(() => logsDeny.some((l) => l.includes(`${origin}/oauth/authorize?`)));
    await hitCallback(/https?:\/\/\S+\/oauth\/authorize\?\S+/.exec(logsDeny.join("\n"))![0], { error: "access_denied" });
    const deniedErr = await pDeny;
    expect(deniedErr instanceof Error && deniedErr.message).toBe("Denied on the page: not signed in.");

    // 5. Timeout -> terse plain error.
    const timeoutErr = await login(origin, "Erga Bridge", { open: false, env: {}, timeoutMs: 80, log: () => {} }).catch((e) => e as Error);
    expect(timeoutErr instanceof Error && timeoutErr.message).toBe("Sign-in timed out.");

    // 6. CLI `erga-bridge login <origin> --no-open`: prints URL; SIGINT exits 130 with cancel line.
    const proc = Bun.spawn([process.execPath, BRIDGE_CLI, "login", origin, "--no-open"], {
      env: { ...process.env, ERGA_HOME: home, SSH_CONNECTION: "", SSH_TTY: "", ERGA_REMOTE: "" },
      stdout: "pipe",
      stderr: "pipe",
    });
    try {
      let stderr = "";
      const reader = proc.stderr.getReader();
      const dec = new TextDecoder();
      while (!stderr.includes(`${origin}/oauth/authorize?`)) {
        const { value, done } = await reader.read();
        if (done) break;
        stderr += dec.decode(value);
      }
      expect(stderr).toContain(`${origin}/oauth/authorize?`);
      proc.kill("SIGINT");
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        stderr += dec.decode(value);
      }
      expect(await proc.exited).toBe(130);
      expect(stderr).toContain("Sign-in cancelled. Close the browser tab.");
    } finally {
      if (proc.exitCode == null) {
        try {
          proc.kill("SIGKILL");
        } catch {
          /* exited */
        }
      }
      await proc.exited.catch(() => {});
    }

    // 7. CLI `erga-bridge login <origin> --token ...` fails cleanly (only OAuth sign-in exists).
    const badCli = Bun.spawnSync([process.execPath, BRIDGE_CLI, "login", origin, "--token", "a.pasted.tok"], {
      env: { ...process.env, ERGA_HOME: home },
    });
    expect(badCli.exitCode).not.toBe(0);
    expect(badCli.stderr.toString()).toContain("--token was removed");
  } finally {
    if (prevHome === undefined) delete process.env.ERGA_HOME;
    else process.env.ERGA_HOME = prevHome;
    if (prevServer === undefined) delete process.env.ERGA_SERVER;
    else process.env.ERGA_SERVER = prevServer;
    server.stop(true);
    rmSync(home, { recursive: true, force: true });
  }
  expect(existsSync(home)).toBe(false);
});
