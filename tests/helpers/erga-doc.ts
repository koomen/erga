// An Erga server for the bridge's tests, with one document, and a home for the bridge (ERGA_HOME) with its sign-in.

import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Y from "yjs";
import { saveToken } from "../../bridge/core/auth.ts";
import { encodeStart } from "../../contracts/room/socket.ts";
import { Decoder, Encoder, readSyncMessage, writeSyncStep1, writeUpdate } from "../../contracts/room/yjs.ts";
import { DocSet, filePaths, roomInfo, putAsset, putText, textAt } from "../../document/model/content.ts";

import { digest } from "../../document/room/room.ts";

/** An Erga server with one document (doc1, /ada/trip): its start state, its room, its files that aren't text, and the agents' socket. */
export function ergaWith(texts: Record<string, string>, blobs: Record<string, Uint8Array>) {
  const doc = new DocSet();
  const stored = new Map(Object.entries(blobs));
  doc.transact(() => {
    roomInfo(doc).set("epoch", "ep-1");
    for (const [path, text] of Object.entries(texts)) {
      const t = new Y.Text();
      t.insert(0, text);
      putText(doc, path, t);
    }
    for (const [path, bytes] of stored) putAsset(doc, path, digest(bytes));
  });
  const sockets = new Set<Bun.ServerWebSocket<{ room: boolean }>>();
  const fromBridge: Record<string, unknown>[] = [];
  const server = Bun.serve<{ room: boolean }>({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req, srv) {
      const path = decodeURIComponent(new URL(req.url).pathname);
      if (path == "/d/doc1/api/doc") return Response.json({ docName: { id: "doc1", owner: "ada", slug: "trip", title: "Trip" } });
      if (path == "/d/doc1/api/start")
        return new Response(new Uint8Array(encodeStart({ type: "hello", epoch: "ep-1" }, ["", Y.encodeStateAsUpdate(doc.tree)])));
      if (path == "/d/doc1/api/room" && srv.upgrade(req, { data: { room: true } })) return undefined;
      if (path == "/api/agent/bridge" && srv.upgrade(req, { data: { room: false } })) return undefined;
      if (req.method == "PUT" && path.startsWith("/d/doc1/api/files/")) {
        const bytes = new Uint8Array(await req.arrayBuffer());
        stored.set(path.slice("/d/doc1/api/files/".length), bytes);
        putAsset(doc, path.slice("/d/doc1/api/files/".length), digest(bytes));
        return Response.json({ ok: true });
      }
      const blob = path.startsWith("/d/doc1/doc/") ? stored.get(path.slice("/d/doc1/doc/".length)) : undefined;
      return blob ? new Response(new Uint8Array(blob)) : new Response("not found", { status: 404 });
    },
    websocket: {
      open(ws) {
        if (!ws.data.room) return;
        sockets.add(ws);
        const e = new Encoder();
        e.writeUint(0);
        writeSyncStep1(e, doc.tree);
        ws.send(e.toBytes());
      },
      message(ws, data) {
        if (typeof data == "string") {
          if (!ws.data.room && data.startsWith("{")) fromBridge.push(JSON.parse(data) as Record<string, unknown>);
          return;
        }
        const d = new Decoder(new Uint8Array(data));
        if (d.readUint() != 0) return;
        const reply = new Encoder();
        reply.writeUint(0);
        readSyncMessage(d, reply, doc.tree, ws);
        if (reply.length > 1) ws.send(reply.toBytes());
      },
      close(ws) {
        sockets.delete(ws);
      },
    },
  });
  doc.tree.on("update", (u: Uint8Array, origin: unknown) => {
    const e = new Encoder();
    e.writeUint(0);
    writeUpdate(e, u);
    for (const s of sockets) if (s !== origin) s.send(e.toBytes());
  });
  const origin = `http://127.0.0.1:${server.port}`;
  const root = realpathSync(mkdtempSync(join(tmpdir(), "erga-offline-")));
  const home = join(root, "home");
  const prevHome = process.env.ERGA_HOME;
  const prevToken = process.env.ERGA_TOKEN;
  process.env.ERGA_HOME = home;
  delete process.env.ERGA_TOKEN;
  /** The bridge's sign-in, in the home as it is now. */
  const signIn = () => saveToken({ origin, clientName: "Erga Bridge", clientId: "c1", accessToken: "tok", expiresAt: Date.now() + 60_000 });
  signIn();
  return {
    doc,
    stored,
    origin,
    home,
    signIn,
    /** What the bridge's agents sent to Erga. */
    fromBridge,
    /** The document's files, as Erga holds them. */
    paths: () => filePaths(doc),
    /** True when no bridge syncs the document: each change that one sent before is in the document by then. */
    closed: () => sockets.size == 0,
    text: (path: string) => textAt(doc, path)?.toString(),
    close() {
      if (prevHome === undefined) delete process.env.ERGA_HOME;
      else process.env.ERGA_HOME = prevHome;
      if (prevToken !== undefined) process.env.ERGA_TOKEN = prevToken;
      server.stop(true);
      doc.destroy();
      rmSync(root, { recursive: true, force: true });
    },
  };
}
