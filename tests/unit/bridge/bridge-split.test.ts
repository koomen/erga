// The bridge (bridge/core/yjs-sync.ts) on a document whose texts each have a doc (document/model/content.ts, DocSet):
// a real room on storage in memory, its start as the host gives it (document/api/http.ts: nextDocsStart) and its
// socket (Room.connect). The folder gets every file; a save of one file goes to the room as that file's doc alone, and
// an edit in the room comes to its file. A file made while the bridge was away comes to the folder as it connects again.

import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, type watch } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import { YjsDiskSync } from "../../../bridge/core/yjs-sync.ts";
import { idAt, textAt } from "../../../document/model/content.ts";
import { Room, type Connection } from "../../../document/room/room.ts";
import { COMPACT, FileStore, fileStoreOf, KEYS, StateStore, stateStoreOf } from "../../../document/store/storage.ts";
import { nextDocsStart, readVectors, startParts } from "../../../contracts/room/socket.ts";
import { docOfMessage, Encoder, MSG_SYNC, SYNC_UPDATE } from "../../../contracts/room/yjs.ts";
import { MemoryStorage } from "../../helpers/memory-store.ts";
import { connect, participant } from "../../helpers/join-local.ts";
import { until } from "../../helpers/until.ts";

const noopWatch = (() => ({ close() {} })) as unknown as typeof watch;

test("the bridge on a split room: every file comes to the folder, a save goes as its file's doc alone, a room edit comes to its file", async () => {
  const storage = new MemoryStorage();
  await storage.put(KEYS.file + "index.html", new TextEncoder().encode("<h1>Hello</h1>"));
  await storage.put(KEYS.file + "notes/a.html", new TextEncoder().encode("<p>A</p>"));
  const scope = Effect.runSync(Scope.make());
  const room = await Effect.runPromise(
    Room.make({ writeDelay: 5, fileDelay: 5 }).pipe(
      Effect.provideService(FileStore, fileStoreOf(storage, { touch: async () => {} })),
      Effect.provideService(StateStore, stateStoreOf(storage, { split: true, limits: COMPACT })),
      Scope.provide(scope)
    )
  );
  const notes = idAt(room.doc, "notes/a.html")!;

  const sent: Uint8Array[] = [];
  const conns = new Map<Bun.ServerWebSocket<unknown>, Connection>();
  let down = false;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req, srv) {
      const url = new URL(req.url);
      if (url.pathname == "/d/doc1/api/start") {
        // As the host answers, in small answers: a start of several, the tree's first.
        const have = req.method == "POST" ? readVectors(new Uint8Array(await req.arrayBuffer())) : new Map();
        const { parts, next } = nextDocsStart(room.doc.all(), have, 64, 16);
        const e = new Encoder();
        for (const bytes of startParts({ type: "hello", epoch: room.epoch }, parts, next)) e.writeRaw(bytes);
        return new Response(e.toBytes());
      }
      if (url.pathname == "/d/doc1/api/room" && !down && srv.upgrade(req)) return undefined;
      return new Response("not found", { status: 404 });
    },
    websocket: {
      open(ws) {
        conns.set(
          ws,
          connect(room, participant("ada", "bridge"), (m) => ws.send(m))
        );
      },
      message(ws, data) {
        if (typeof data == "string") return;
        const m = new Uint8Array(data);
        sent.push(m);
        conns.get(ws)?.receive(m);
      },
      close(ws) {
        conns.get(ws)?.close();
        conns.delete(ws);
      },
    },
  });

  const root = mkdtempSync(join(tmpdir(), "erga-split-bridge-"));
  const dir = join(root, "doc");
  const sync = new YjsDiskSync({
    origin: `http://127.0.0.1:${server.port}`,
    docId: "doc1",
    dir,
    base: join(root, "synced"),
    token: async () => "test-token",
    watch: noopWatch,
    pollEveryMs: 40,
  });
  try {
    await sync.start();
    expect(readFileSync(join(dir, "index.html"), "utf8")).toBe("<h1>Hello</h1>");
    expect(readFileSync(join(dir, "notes/a.html"), "utf8")).toBe("<p>A</p>");

    // A save of one file: its doc's update alone.
    sent.length = 0;
    writeFileSync(join(dir, "notes/a.html"), "<p>A saved</p>");
    await sync.flush();
    await until(() => room.text("notes/a.html") == "<p>A saved</p>");
    // (Its updates: not the sync's steps as its socket opens.)
    const updates = sent
      .map(docOfMessage)
      .filter(([, m]) => m[0] == MSG_SYNC && m[1] == SYNC_UPDATE)
      .map(([key]) => key);
    expect(new Set(updates)).toEqual(new Set([notes]));

    // An edit in the room: to its file.
    room.as(participant("bo"), () => textAt(room.doc, "index.html")!.insert(4, "Bo: "));
    await until(() => readFileSync(join(dir, "index.html"), "utf8") == "<h1>Bo: Hello</h1>");

    // Away (its socket closed, and no new one taken), a file is made: once back, the bridge asks for its doc.
    down = true;
    for (const ws of conns.keys()) ws.close();
    await until(() => conns.size == 0);
    await Effect.runPromise(room.push("made.html", "<p>Made while away</p>", "storage"));
    down = false;
    await until(() => existsSync(join(dir, "made.html")) && readFileSync(join(dir, "made.html"), "utf8") == "<p>Made while away</p>", 5000);
  } finally {
    await sync.stop();
    server.stop(true);
    rmSync(root, { recursive: true, force: true });
    await Effect.runPromise(Scope.close(scope, Exit.void));
  }
});
