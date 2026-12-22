// An Erga server for the bridge's tests, and a home for the bridge (ERGA_HOME) with its sign-in.

import { mkdtempSync, realpathSync, rmSync, type watch } from "node:fs";
import { join } from "node:path";
import * as Y from "yjs";
import { saveToken } from "../../bridge/core/auth.ts";
import { encodeStart, PING, PONG } from "../../contracts/room/socket.ts";
import { Decoder, MSG_SYNC, readSyncMessage, roomMessage, writeSyncStep1, writeUpdate } from "../../contracts/room/yjs.ts";
import { DocSet, filePaths, roomInfo, putAsset, putText, textAt } from "../../document/model/content.ts";
import { digest } from "../../document/room/room.ts";

/** A watch that sees nothing: the bridge finds each change by its own reads of the folder. */
export const noopWatch = (() => ({ close() {} })) as unknown as typeof watch;

/** A document with these texts, by path. */
export function docOf(texts: Record<string, string>, epoch = "ep-1") {
  const doc = new DocSet();
  doc.transact(() => {
    roomInfo(doc).set("epoch", epoch);
    for (const [path, text] of Object.entries(texts)) putText(doc, path, new Y.Text(text));
  });
  return doc;
}

type Socket = Bun.ServerWebSocket<{ doc?: DocSet; tell?: (update: Uint8Array, origin: unknown) => void }>;
type Answer = Response | undefined;

/**
 * An Erga server with `docs`, by ID: each one's name (/ada/<id>), start state and room, and the agents' socket.
 * `route` is asked first: what it answers, the server answers.
 */
export function fakeErga(docs: Record<string, DocSet>, route: (path: string, req: Request) => Answer | Promise<Answer> = () => undefined) {
  /** The sockets of the rooms now, and each that the bridge's agents opened. */
  const rooms = new Set<Socket>();
  const bridges: Socket[] = [];
  /** What the bridge's agents sent, and the codes that their sockets closed with. */
  const fromBridge: Record<string, unknown>[] = [];
  const closed: number[] = [];
  const server = Bun.serve<Socket["data"]>({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req, srv) {
      const path = decodeURIComponent(new URL(req.url).pathname);
      const answer = await route(path, req);
      if (answer) return answer;
      const [, id, what] = /^\/d\/([^/]+)\/api\/(doc|start|room)$/.exec(path) ?? [];
      const doc = id ? docs[id] : undefined;
      if (doc && what == "doc") return Response.json({ docName: { id, owner: "ada", slug: id, title: id } });
      if (doc && what == "start")
        return new Response(encodeStart({ type: "hello", epoch: roomInfo(doc).get("epoch") }, ["", Y.encodeStateAsUpdate(doc.tree)]));
      if ((doc || path == "/api/agent/bridge") && srv.upgrade(req, { data: { doc } })) return undefined;
      return new Response("not found", { status: 404 });
    },
    websocket: {
      open(ws) {
        const { doc } = ws.data;
        if (!doc) return void bridges.push(ws);
        rooms.add(ws);
        doc.tree.on("update", (ws.data.tell = (u, from) => from !== ws && ws.send(roomMessage(MSG_SYNC, (e) => writeUpdate(e, u)))));
        ws.send(roomMessage(MSG_SYNC, (e) => writeSyncStep1(e, doc.tree)));
      },
      message(ws, data) {
        const { doc } = ws.data;
        if (data == PING) ws.send(PONG);
        else if (typeof data == "string") !doc && fromBridge.push(JSON.parse(data) as Record<string, unknown>);
        else if (doc) {
          const d = new Decoder(new Uint8Array(data));
          if (d.readUint() != MSG_SYNC) return;
          const reply = roomMessage(MSG_SYNC, (e) => readSyncMessage(d, e, doc.tree, ws));
          if (reply.length > 1) ws.send(reply);
        }
      },
      close(ws, code) {
        if (!ws.data.doc) return void closed.push(code);
        rooms.delete(ws);
        ws.data.doc.tree.off("update", ws.data.tell!);
      },
    },
  });
  return {
    origin: `http://127.0.0.1:${server.port}`,
    docs,
    rooms,
    bridges,
    fromBridge,
    closed,
    stop() {
      server.stop(true);
      for (const doc of Object.values(docs)) doc.destroy();
    },
  };
}

/** A home for the bridge, in ERGA_HOME until `close`, with its sign-in at `origin`. (In /tmp: a socket's path is short.) */
export function bridgeHome(origin: string) {
  const root = realpathSync(mkdtempSync("/tmp/erga-bridge-"));
  const home = join(root, "home");
  const before = { ERGA_HOME: process.env.ERGA_HOME, ERGA_TOKEN: process.env.ERGA_TOKEN };
  process.env.ERGA_HOME = home;
  delete process.env.ERGA_TOKEN;
  /** The bridge's sign-in, in the home as it is now. */
  const signIn = () =>
    saveToken({ origin, clientName: "Erga Bridge", clientId: "c1", accessToken: "tok", expiresAt: Date.now() + 86_400_000 });
  signIn();
  return {
    root,
    home,
    signIn,
    close() {
      for (const [name, value] of Object.entries(before))
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      rmSync(root, { recursive: true, force: true });
    },
  };
}

/** Answers the files of `doc` that aren't text, by path in `stored`: a GET of one, and the bridge's PUT. */
export function filesRoute(doc: DocSet, stored: Map<string, Uint8Array>, asked = { gets: [] as string[], puts: [] as string[] }) {
  return async (path: string, req: Request) => {
    const [, get, put] = /^\/d\/[^/]+\/(?:doc\/(.+)|api\/files\/(.+))$/.exec(path) ?? [];
    if (put && req.method == "PUT") {
      const bytes = new Uint8Array(await req.arrayBuffer());
      asked.puts.push(put);
      stored.set(put, bytes);
      putAsset(doc, put, digest(bytes));
      return Response.json({ ok: true });
    }
    if (!get) return undefined;
    asked.gets.push(get);
    const bytes = stored.get(get);
    return bytes && new Response(new Uint8Array(bytes));
  };
}

/** An Erga server with one document (doc1, /ada/doc1) of texts and other files, and the bridge's home. */
export function ergaWith(texts: Record<string, string>, blobs: Record<string, Uint8Array>) {
  const doc = docOf(texts);
  const stored = new Map(Object.entries(blobs));
  for (const [path, bytes] of stored) putAsset(doc, path, digest(bytes));
  const erga = fakeErga({ doc1: doc }, filesRoute(doc, stored));
  const { home, signIn, close } = bridgeHome(erga.origin);
  return {
    doc,
    stored,
    origin: erga.origin,
    home,
    signIn,
    fromBridge: erga.fromBridge,
    /** The document's files, as Erga holds them. */
    paths: () => filePaths(doc),
    /** True when no bridge syncs the document: each change that one sent before is in the document by then. */
    closed: () => erga.rooms.size == 0,
    text: (path: string) => textAt(doc, path)?.toString(),
    close() {
      close();
      erga.stop();
    },
  };
}
