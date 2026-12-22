// A daemon that starts again (a self-update restarts it at each release) brings its agents back before its documents,
// and says as it stops that it restarts for an update:
// the person's agent pane said "Disconnected" until the bridge had restored every saved mount, one by one, and the
// slowest (a document of 1,250 files) took up to 2 min (Pete, 2026-12-11: "the connection gets lost for a minute or
// two every now and then"). Now an attached agent is back while its own document is still loading, the mounts load
// three at a time, and the log says how long each took.

import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, type watch } from "node:fs";
import { join } from "node:path";
import * as Y from "yjs";
import type { AttachIO } from "../../../bridge/attach/driver.ts";
import { saveToken } from "../../../bridge/core/auth.ts";
import { ErgaDaemon } from "../../../bridge/core/daemon.ts";
import { BRIDGE_UPDATING } from "../../../contracts/bridge/protocol.ts";
import { encodeStart } from "../../../contracts/room/socket.ts";
import { Decoder, Encoder, readSyncMessage, writeSyncStep1 } from "../../../contracts/room/yjs.ts";
import { DocSet, roomInfo, putText } from "../../../document/model/content.ts";
import { until } from "../../helpers/until.ts";

const noopWatch = (() => ({ close() {} })) as unknown as typeof watch;
const DOCS = ["big", "d2", "d3", "d4", "d5", "d6"];

test("a restarted daemon re-attaches its agent before its slow document loads, loads documents three at a time, and closes as updating", async () => {
  const docs = new Map(
    DOCS.map((id) => {
      const d = new DocSet();
      d.transact(() => {
        roomInfo(d).set("epoch", "ep-1");
        const t = new Y.Text();
        t.insert(0, `<h1>${id}</h1>`);
        putText(d, "index.html", t);
      });
      return [id, d] as const;
    })
  );
  // Each document's start waits until the test lets it go: "big" until the end, the others a moment.
  let release = () => {};
  const bigGate = new Promise<void>((r) => (release = r));
  let loading = 0,
    most = 0;
  const fromBridge: Record<string, unknown>[] = [];
  const closed: number[] = [];
  const server = Bun.serve<{ path: string; doc?: DocSet }>({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req, srv) {
      const url = new URL(req.url);
      const [, , id, , what] = url.pathname.split("/");
      // ("bad" fails to load: the server answers 504, as when the room's state took too long.)
      if (id == "bad" && what == "doc") return Response.json({ docName: { id, owner: "ada", slug: "bad", title: id } });
      if (id == "bad" && what == "start") return new Response("timed out", { status: 504 });
      const doc = id ? docs.get(id) : undefined;
      if (doc && what == "doc") return Response.json({ docName: { id, owner: "ada", slug: `s-${id}`, title: id } });
      if (doc && what == "start") {
        most = Math.max(most, ++loading);
        await (id == "big" ? bigGate : Bun.sleep(150));
        loading--;
        return new Response(new Uint8Array(encodeStart({ type: "hello", epoch: "ep-1" }, ["", Y.encodeStateAsUpdate(doc.tree)])));
      }
      if ((doc && what == "room") || url.pathname == "/api/agent/bridge")
        if (srv.upgrade(req, { data: { path: url.pathname, doc } })) return undefined;
      return new Response("not found", { status: 404 });
    },
    websocket: {
      close(ws, code) {
        if (!ws.data.doc) closed.push(code);
      },
      open(ws) {
        if (!ws.data.doc) return;
        const e = new Encoder();
        e.writeUint(0);
        writeSyncStep1(e, ws.data.doc.tree);
        ws.send(e.toBytes());
      },
      message(ws, data) {
        if (typeof data == "string") {
          if (!ws.data.doc && data.startsWith("{")) fromBridge.push(JSON.parse(data) as Record<string, unknown>);
          return;
        }
        const d = new Decoder(new Uint8Array(data));
        if (!ws.data.doc || d.readUint() != 0) return;
        const reply = new Encoder();
        reply.writeUint(0);
        readSyncMessage(d, reply, ws.data.doc.tree, ws);
        if (reply.length > 1) ws.send(reply.toBytes());
      },
    },
  });

  const root = mkdtempSync("/tmp/erga-restart-daemon-");
  const home = join(root, "home");
  const prevHome = process.env.ERGA_HOME;
  const prevToken = process.env.ERGA_TOKEN;
  process.env.ERGA_HOME = home;
  delete process.env.ERGA_TOKEN;
  const origin = `http://127.0.0.1:${server.port}`;
  saveToken({ origin, clientName: "Erga Bridge", clientId: "c1", accessToken: "tok", expiresAt: Date.now() + 60_000 });

  // What the daemon before saved: six mounts, and a Claude Code session attached on the slow one.
  const attach = { agent: "claude-code", delivery: "hc", sessionId: "cc-1", cwd: root, label: "Claude Code", hcTerminalId: "t1" } as const;
  mkdirSync(join(home, "state"), { recursive: true });
  writeFileSync(
    join(home, "state", "bindings.json"),
    JSON.stringify({
      mounts: [...DOCS, "bad"].map((docId) => ({ origin, docId })),
      connections: [
        {
          id: "attach-cc",
          origin,
          agent: "claude-code",
          label: "Claude Code",
          docId: "big",
          cwd: root,
          sessionId: "cc-1",
          threadId: "th-1",
          attached: true,
          attach,
        },
      ],
    })
  );
  const io: AttachIO = {
    async sendHc() {},
    async sendAntigravity() {},
    async sendCodex() {},
    probeHc: async (t) => ({ address: t, name: "cc", state: "live", exitCode: null, pid: 1 }),
    checkAntigravity: async () => "idle",
    isPidAlive: () => true,
  };
  const daemon = new ErgaDaemon({
    mountRetryMs: [60_000],
    version: "v2",
    home,
    defaultOrigin: origin,
    attachIO: io,
    attachPollMs: 25,
    watch: noopWatch,
    pollEveryMs: 40,
  });
  try {
    const t0 = Date.now();
    const started = daemon.start();
    // The agent is back, bound to its document, while that document still loads.
    await until(() => fromBridge.some((m) => m.type == "bind" && m.doc == "big" && m.attached === true), 3_000);
    expect(Date.now() - t0).toBeLessThan(2_000);
    expect(fromBridge.find((m) => m.type == "hello")).toMatchObject({ id: "attach-cc", doc: "big", reconnect: true });
    // The other documents load beside the slow one, never more than three at a time.
    await until(() => daemon.status().mounts.length == DOCS.length - 1 && daemon.status().failing.length == 1, 5_000);
    // bindings.json written again now (another agent connects) names the one still loading and the one that failed: a
    // restart then loses no mount.
    await daemon.connectAgent({
      origin,
      attach: { agent: "codex", delivery: "codex", sessionId: "cx-1", codexHome: root, cwd: root, label: "Codex" },
    });
    const saved = JSON.parse(readFileSync(join(home, "state", "bindings.json"), "utf8")) as {
      mounts: { docId: string }[];
      connections: { id: string }[];
    };
    expect(saved.connections.length).toBe(2);
    expect(saved.mounts.map((m) => m.docId).sort()).toEqual([...DOCS, "bad"].sort());
    release();
    await started;
    expect(daemon.status().mounts.length).toBe(DOCS.length);
    expect(most).toBe(3);
    // The log says how long each mount took, and never the token.
    const log = readFileSync(join(home, "state", "bridge.log"), "utf8");
    const mounts = log
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .filter((e) => e.ev == "mount");
    expect(mounts.map((e) => e.doc).sort()).toEqual([...DOCS].sort());
    expect(mounts.map((e) => [e.ms, e.fetchMs, e.diskMs, e.socketMs, e.bytes].map((n) => typeof n))).toEqual(
      DOCS.map(() => ["number", "number", "number", "number", "number"])
    );
    expect(log).not.toContain('tok"');
    // It stops to restart on a new version: Erga hears that, and the person's panel says "Updating … connection…".
    await daemon.stop({ exiting: true, updating: true });
    await until(() => closed.length == 2, 3_000);
    expect(closed).toEqual([BRIDGE_UPDATING, BRIDGE_UPDATING]);
  } finally {
    release();
    await daemon.stop().catch(() => {});
    server.stop(true);
    for (const d of docs.values()) d.destroy();
    if (prevHome === undefined) delete process.env.ERGA_HOME;
    else process.env.ERGA_HOME = prevHome;
    if (prevToken !== undefined) process.env.ERGA_TOKEN = prevToken;
    rmSync(root, { recursive: true, force: true });
  }
}, 20_000);
