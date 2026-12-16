// A page's tab in a document whose texts each have a doc (document/model/content.ts, DocSet): a real Collab
// (page-runtime/room/collab.ts) on a socket of this file's, which carries each message to a real room on storage in
// memory. The tab learns from the tree that the room is split, asks for each text's doc, and syncs each one under its
// own key (contracts/room/yjs.ts, MSG_DOC); what the files hold comes per doc too, and is its base.

import { afterAll, beforeAll, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Scope from "effect/Scope";
import { ChangeSet } from "@codemirror/state";
import { Room, type Connection } from "../../../document/room/room";
import { COMPACT, FileStore, fileStoreOf, KEYS, StateStore, stateStoreOf } from "../../../document/store/storage";
import { connect, joinLocal, participant } from "../../helpers/join-local";
import { MemoryStorage } from "../../helpers/memory-store";
import { DocSet, idAt, textAt } from "../../../document/model/content";
import { Awareness, docMessage, docOfMessage, MSG_SYNC, roomMessage, writeUpdate } from "../../../contracts/room/yjs";
import * as Y from "yjs";
import { Collab } from "../../../page-runtime/room/collab";
import { until } from "../../helpers/until";

const PAGE = "index.html",
  NOTES = "notes/a.html";
const ada = { user: "ada", name: "Ada", color: "#2f6fec", kind: "person" as const };

/** A page's socket, open at once: each message goes to `room`, and each that the page sends is kept in `sent`. */
class Socket {
  static room: Room;
  readyState: number = WebSocket.OPEN;
  early: ArrayBuffer[] = [];
  onmessage: ((e: { data: ArrayBuffer }) => void) | null = null;
  onopen: (() => void) | null = null;
  onclose: ((e: { code: number }) => void) | null = null;
  readonly sent: Uint8Array[] = [];
  private conn: Connection;
  constructor() {
    this.conn = connect(Socket.room, participant("ada"), (m) => {
      const data = m.slice().buffer;
      if (this.onmessage) queueMicrotask(() => this.onmessage?.({ data }));
      else this.early.push(data);
    });
  }
  send(m: Uint8Array | string): void {
    if (typeof m == "string") return;
    this.sent.push(m);
    queueMicrotask(() => this.conn.receive(m));
  }
  close(): void {}
}

const g = globalThis as Record<string, unknown>;
const real = { WebSocket: g.WebSocket, window: g.window, document: g.document };
beforeAll(() => {
  Object.assign(Socket, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 });
  g.WebSocket = Socket;
  g.window = globalThis;
  g.document = { hidden: false, hasFocus: () => true, addEventListener() {}, removeEventListener() {} };
});
afterAll(() => {
  for (const [k, v] of Object.entries(real)) {
    if (v === undefined) delete g[k];
    else g[k] = v;
  }
});

test("a page's tab in a split room: it asks for each text's doc, its edit goes as that doc alone, and each doc's stored text is its base", async () => {
  const storage = new MemoryStorage();
  await storage.put(KEYS.file + PAGE, new TextEncoder().encode("<h1>Launch notes</h1>"));
  await storage.put(KEYS.file + NOTES, new TextEncoder().encode("<p>A</p>"));
  const room = await Effect.runPromise(
    Room.make({ writeDelay: 2, fileDelay: 2 }).pipe(
      Effect.provideService(FileStore, fileStoreOf(storage, { touch: async () => {} })),
      Effect.provideService(StateStore, stateStoreOf(storage, { split: true, limits: COMPACT })),
      Scope.provide(Effect.runSync(Scope.make()))
    )
  );
  Socket.room = room;
  const page = idAt(room.doc, PAGE)!,
    notes = idAt(room.doc, NOTES)!;

  // The start brings nothing: the socket's sync brings the tree, then each text's doc as the tab asks for it. (A
  // text's update that comes first, before the tree says the document is split, goes nowhere: never into the tree.)
  const socket = new Socket();
  socket.early.unshift(
    docMessage(
      notes,
      roomMessage(MSG_SYNC, (e) => writeUpdate(e, Y.encodeStateAsUpdate(room.doc.doc(notes)!)))
    ).slice().buffer
  );
  const collab = new Collab({
    onEvent: () => {},
    onRemote: () => {},
    onFiles: () => {},
    onPresence: () => {},
    onStatus: () => {},
    onStale: () => {},
    url: () => "ws://room/",
    early: socket as unknown as WebSocket,
    start: Promise.resolve(null),
    keep: "page",
  });
  collab.join(ada, PAGE, null);
  expect(await collab.ready()).toBe("<h1>Launch notes</h1>");
  expect([collab.doc.split, collab.doc.tree.getMap("file").size]).toEqual([true, 0]);
  await until(() => textAt(collab.doc, NOTES)?.toString() == "<p>A</p>");

  // Ada types in the page: one message, under the page's key.
  socket.sent.length = 0;
  const at = collab.current().indexOf("notes") + "notes".length;
  collab.push(ChangeSet.of({ from: at, insert: " today" }, collab.current().length));
  await until(() => room.text(PAGE) == "<h1>Launch notes today</h1>");
  const synced = socket.sent.filter((m) => docOfMessage(m)[1][0] == MSG_SYNC).map((m) => docOfMessage(m)[0]);
  expect(new Set(synced)).toEqual(new Set([page]));

  // Bo edits the other file in the room: the tab has it, in that file's doc.
  const bo = new DocSet();
  joinLocal(room, bo, new Awareness(bo.tree), participant("bo"));
  const theirs = await until(() => textAt(bo, NOTES));
  theirs.insert(3, "Bo ");
  await until(() => textAt(collab.doc, NOTES)?.toString() == "<p>Bo A</p>");
  expect(textAt(collab.doc, NOTES)!.doc).toBe(collab.doc.doc(notes)!);

  // Once the files hold both, the tab's base has both: what the room said was stored, per doc.
  const base = (collab as unknown as { base: DocSet }).base;
  await until(() => textAt(base, PAGE)?.toString() == "<h1>Launch notes today</h1>" && textAt(base, NOTES)?.toString() == "<p>Bo A</p>");
  collab.close();
});
