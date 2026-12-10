// Erga Oracle for Page Runtime Yjs room collaboration (`page-runtime/room/collab.ts`).

import { ChangeSet } from "@codemirror/state";
import { Arbitrary, Schema } from "effect";
import * as Y from "yjs";
import type { Hello } from "../../../contracts/http/document.ts";
import { encodeStart, PING, PONG } from "../../../contracts/room/socket.ts";
import {
  Awareness,
  Encoder,
  MSG_AWARENESS,
  MSG_QUERY_AWARENESS,
  MSG_STORED,
  MSG_SYNC,
  SYNC_STEP2,
  encodeAwarenessUpdate,
  writeUpdate,
  writeVector,
} from "../../../contracts/room/yjs.ts";
import { assets, files, introduce, roomInfo, stateVector } from "../../../document/model/content.ts";
import { Collab, type EarlySocket, type RoomStatus, type SocketEvent } from "../../../page-runtime/room/collab.ts";
import { keepReplica } from "../../../page-runtime/room/kept.ts";
import type { Author } from "../../../shared/author.ts";
import { KEPT_DB } from "../../../shared/offline.ts";
import { defineOracle, differs, type Observation, pass } from "../index.ts";
import { flushMicrotasks, saveGlobals, withFakeTimers } from "./room-helpers.ts";
import { createFakeIndexedDB } from "./room-kept.ts";

const obsOf = (trace: readonly Observation[], checkpoint: string) => trace.find((o) => o.checkpoint === checkpoint)?.value;

async function settledOr<T>(p: Promise<T>, fallback: T): Promise<T> {
  let done = false;
  let val = fallback;
  void p.then(
    (v) => {
      done = true;
      val = v;
    },
    () => {
      done = true;
    }
  );
  await flushMicrotasks(30);
  return done ? val : fallback;
}

async function settledRejected(p: Promise<unknown>): Promise<boolean> {
  let rejected = false;
  void p.then(
    () => {},
    () => {
      rejected = true;
    }
  );
  await flushMicrotasks(30);
  return rejected;
}

// ===========================================================================
// ORACLE 2: `collab.ts` (`Collab` Yjs replica, WebSocket sync, presence, offline keep)
// ===========================================================================

class FakeRoomWebSocket {
  url: string;
  readyState: number = WebSocket.CONNECTING;
  binaryType = "";
  bufferedAmount = 0;
  onopen: ((e?: unknown) => void) | null = null;
  onmessage: ((e: { data: string | ArrayBuffer }) => void) | null = null;
  onclose: ((e: { code: number }) => void) | null = null;
  onerror: ((e?: unknown) => void) | null = null;
  early?: (string | ArrayBuffer)[];
  sent: (Uint8Array | string)[] = [];
  closedCount = 0;

  constructor(url: string, initState: number = WebSocket.CONNECTING) {
    this.url = url;
    this.readyState = initState;
  }
  send(data: Uint8Array | string) {
    this.sent.push(data instanceof Uint8Array ? new Uint8Array(data) : data);
  }
  close(code = 1000) {
    this.closedCount++;
    this.readyState = WebSocket.CLOSED;
    this.onclose?.({ code });
  }
  triggerOpen() {
    this.readyState = WebSocket.OPEN;
    this.onopen?.({});
  }
  triggerMessage(data: string | ArrayBuffer) {
    this.onmessage?.({ data });
  }
  triggerClose(code: number) {
    this.readyState = WebSocket.CLOSED;
    this.onclose?.({ code });
  }
}

function makeHello(epoch: string): Hello {
  return {
    type: "hello",
    epoch,
    info: {
      name: "Doc",
      path: "index.html",
      dir: "",
      user: "ada",
      userId: "u-ada",
      writeDelay: 200,
      canEdit: true,
    },
    tree: { entries: [{ path: "index.html", type: "file" }], canEdit: true, moved: [], pages: 1 },
  };
}

function makeServerDoc(epoch: string, pageFiles: Record<string, string>): Y.Doc {
  const doc = new Y.Doc();
  doc.transact(() => {
    roomInfo(doc).set("epoch", epoch);
    for (const [k, v] of Object.entries(pageFiles)) {
      const t = new Y.Text();
      t.insert(0, v);
      files(doc).set(k, t);
    }
  });
  return doc;
}

function toBuf(b: Uint8Array): ArrayBuffer {
  return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
}

function encodeSyncStep2Frame(serverDoc: Y.Doc): ArrayBuffer {
  const e = new Encoder();
  e.writeUint(MSG_SYNC);
  e.writeUint(SYNC_STEP2);
  e.writeBytes(Y.encodeStateAsUpdate(serverDoc));
  return toBuf(e.toBytes());
}

function encodeUpdateFrame(update: Uint8Array): ArrayBuffer {
  const e = new Encoder();
  e.writeUint(MSG_SYNC);
  writeUpdate(e, update);
  const b = e.toBytes();
  return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
}

function encodeStoredFrame(vec: Map<number, number>): ArrayBuffer {
  const e = new Encoder();
  e.writeUint(MSG_STORED);
  writeVector(e, vec);
  const b = e.toBytes();
  return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
}

function encodeQueryAwarenessFrame(): ArrayBuffer {
  const e = new Encoder();
  e.writeUint(MSG_QUERY_AWARENESS);
  const b = e.toBytes();
  return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
}

function encodeAwarenessFrame(aw: Awareness, clients: number[]): ArrayBuffer {
  const e = new Encoder();
  e.writeUint(MSG_AWARENESS);
  e.writeBytes(encodeAwarenessUpdate(aw, clients));
  const b = e.toBytes();
  return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
}

const ADA: Author = { user: "u-ada", name: "Ada", kind: "person", color: "#2563eb" };
const BOB: Author = { user: "u-bob", name: "Bob", kind: "person", color: "#16a34a" };
const BOT: Author = { user: "u-ada", name: "Ada, via their agent", kind: "agent", color: "#9333ea", via: "their agent" };

const CollabModeSchema = Schema.Struct({
  mode: Schema.Literals([
    "start-sync-edits-presence",
    "early-socket-and-setpath",
    "disconnect-ping-offline-backoff",
    "final-codes-and-signedout",
    "held-merge-waitfor-flushed",
    "keep-same-epoch-and-stored",
    "keep-adopt-new-epoch",
    "keep-offline-openkept",
    "stale-start-epoch-mismatch",
  ]),
});

type CollabMode = typeof CollabModeSchema.Type;

function makeCollabHostEnv() {
  const saved = saveGlobals([
    "window",
    "document",
    "location",
    "addEventListener",
    "removeEventListener",
    "setInterval",
    "clearInterval",
    "indexedDB",
  ]);
  const winListeners = new Map<string, Set<EventListener>>();
  const intervals = new Map<number, { fn: () => void; ms: number; cleared: boolean }>();
  let nextInt = 1;
  let reloaded = 0;

  const addWin = (type: string, fn: EventListener, opts?: { signal?: AbortSignal }) => {
    const set = winListeners.get(type) ?? new Set<EventListener>();
    set.add(fn);
    winListeners.set(type, set);
    opts?.signal?.addEventListener("abort", () => set.delete(fn));
  };
  const removeWin = (type: string, fn: EventListener) => {
    winListeners.get(type)?.delete(fn);
  };
  const fakeSetInterval = (fn: () => void, ms: number) => {
    const id = nextInt++;
    intervals.set(id, { fn, ms, cleared: false });
    return id;
  };
  const fakeClearInterval = (id: number) => {
    const e = intervals.get(id);
    if (e) e.cleared = true;
  };
  const fakeDoc = {
    hidden: false,
    visibilityState: "visible",
    hasFocus: () => true,
    addEventListener: addWin,
    removeEventListener: removeWin,
  };
  const fakeWin = {
    document: fakeDoc,
    setTimeout: (...args: Parameters<typeof setTimeout>) => setTimeout(...args),
    clearTimeout: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
    setInterval: fakeSetInterval,
    clearInterval: fakeClearInterval,
    addEventListener: addWin,
    removeEventListener: removeWin,
  };

  saved.set("window", fakeWin);
  saved.set("document", fakeDoc);
  saved.set("location", {
    reload() {
      reloaded++;
    },
  });
  saved.set("addEventListener", addWin);
  saved.set("removeEventListener", removeWin);
  saved.set("setInterval", fakeSetInterval);
  saved.set("clearInterval", fakeClearInterval);

  return {
    intervals,
    getReloaded: () => reloaded,
    dispatchWin(type: string) {
      for (const fn of [...(winListeners.get(type) ?? [])]) fn({ type } as unknown as Event);
    },
    setIndexedDB(idb: unknown) {
      saved.set("indexedDB", idb);
    },
    restore() {
      saved.restore();
    },
  };
}

defineOracle<CollabMode>({
  id: "page.room-collab",
  owns: ["page-runtime/room/collab.ts"],
  law: {
    id: "room-collab-sync-edits-presence-and-offline-keep",
    statement:
      "Collab syncs a Yjs replica over WebSocket (and optional start/early socket), propagates local/remote edits and file/asset changes without echoing local changes, deduplicates multi-tab presence and filters idle agents, manages reconnect backoff/ping/offline/signedOut/4403/4404/4409 cleanly, preserves reload state via held/merge/vector/waitFor/flushed, and persists/adopts offline edits via kept IndexedDB snapshots.",
    authority: "page-runtime/room/collab.ts",
  },
  arbitrary: Arbitrary.schema(CollabModeSchema),
  states: [
    "synced-edits-and-presence",
    "early-adopted-and-setpath",
    "ping-offline-and-backoff",
    "final-codes-and-signedout",
    "held-merge-wait-flushed",
    "keep-same-epoch-stored",
    "keep-adopted-new-epoch",
    "keep-opened-offline",
    "stale-epoch-refused",
  ],
  histories: {
    fixedSeeds: [0, 1],
    runs: 18,
    fixed: [
      { name: "start-sync-edits-presence", enters: ["synced-edits-and-presence"], history: { mode: "start-sync-edits-presence" } },
      { name: "early-socket-and-setpath", enters: ["early-adopted-and-setpath"], history: { mode: "early-socket-and-setpath" } },
      {
        name: "disconnect-ping-offline-backoff",
        enters: ["ping-offline-and-backoff"],
        history: { mode: "disconnect-ping-offline-backoff" },
      },
      { name: "final-codes-and-signedout", enters: ["final-codes-and-signedout"], history: { mode: "final-codes-and-signedout" } },
      { name: "held-merge-waitfor-flushed", enters: ["held-merge-wait-flushed"], history: { mode: "held-merge-waitfor-flushed" } },
      { name: "keep-same-epoch-and-stored", enters: ["keep-same-epoch-stored"], history: { mode: "keep-same-epoch-and-stored" } },
      { name: "keep-adopt-new-epoch", enters: ["keep-adopted-new-epoch"], history: { mode: "keep-adopt-new-epoch" } },
      { name: "keep-offline-openkept", enters: ["keep-opened-offline"], history: { mode: "keep-offline-openkept" } },
      { name: "stale-start-epoch-mismatch", enters: ["stale-epoch-refused"], history: { mode: "stale-start-epoch-mismatch" } },
    ],
  },
  model: (h) => {
    switch (h.mode) {
      case "start-sync-edits-presence":
        return {
          helloEpoch: "ep-1",
          initialText: "<p>Hello</p>",
          afterLocalPush: "<p>Hello!</p>",
          afterDeleteStamp: "<p>Hello</p>",
          localDidNotEchoRemote: true,
          remoteEditCount: 1,
          afterRemoteEdit: "<p>Hello world</p>",
          replacedDocText: "<p>Fresh</p>",
          otherFilesNotified: ["img.png", "style.css"],
          shownCount: 2, // Bob (winner of 2 tabs) + Bot (Ada's other tab hidden)
          bobWinningClient: "high-active",
          peersBeforeBusy: 1, // Bob only (Bot is idle)
          peersAfterBusy: 2, // Bob + busy Bot
          botLabelHasOwner: true, // > 1 person in room (Ada + Bob)
          cursorDeduped: true,
          queryAwarenessReplied: true,
          pagehideClearedLocal: true,
          eventsGot: ["ping-ev"],
        };
      case "early-socket-and-setpath":
        return {
          adoptedEarly: true,
          closedStaleEarly: true,
          page1Text: "<p>One</p>",
          missingPathResult: null,
          page2Text: "<p>Two</p>",
          pagePathAfter: "two.html",
          cursorClearedOnSwitch: true,
          missingReadyRejected: true,
          timeoutReadyRejected: true,
        };
      case "disconnect-ping-offline-backoff":
        return {
          statusSeq: ["up", "down", "up", "down", "up"],
          pingSent: true,
          pongKeptAlive: true,
          missedPongDropped: true,
          offlineDropped: true,
          reconnectUrlHasEpoch: true,
          remoteAwarenessClearedOnClose: true,
          backoffDelays: [100, 200],
        };
      case "final-codes-and-signedout":
        return {
          goneStatus: "gone",
          goneHelloRejected: true,
          reloadCalled: 1,
          staleCalled: 1,
          refusedHelloRejected: true,
          signedOutStopsRetry: true,
        };
      case "held-merge-waitfor-flushed":
        return {
          heldEpoch: "ep-5",
          heldTooBigNull: true,
          mergedRemoteText: "<p>Base+Held</p>",
          wrongEpochIgnored: true,
          waitForAlreadyTrue: true,
          waitForFutureTrue: true,
          waitForTimeoutFalse: true,
          flushedWhenUp: true,
          flushedWhenDown: false,
        };
      case "keep-same-epoch-and-stored":
        return {
          mergedOfflineText: "<p>Hello offline</p>",
          baseWrittenAfterStored: true,
        };
      case "keep-adopt-new-epoch":
        return {
          adoptedText: "<p>Start + offline</p>",
        };
      case "keep-offline-openkept":
        return {
          openedOfflineHelloEpoch: "ep-off",
          openedOfflineText: "<p>Kept offline</p>",
        };
      case "stale-start-epoch-mismatch":
        return {
          staleCalled: 1,
          closedSocket: true,
        };
    }
  },
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(h, observe) {
        const host = makeCollabHostEnv();
        const origWarn = console.warn;
        console.warn = () => {};
        try {
          await withFakeTimers(async (timers) => {
            if (h.mode === "start-sync-edits-presence") {
              const serverDoc = makeServerDoc("ep-1", { "index.html": "<p>Hello</p>", "style.css": "body{}" });
              const startBytes = encodeStart(makeHello("ep-1"), Y.encodeStateAsUpdate(serverDoc));
              const sockets: FakeRoomWebSocket[] = [];
              const events: SocketEvent[] = [];
              const remotes: { text: string; author: Author | null }[] = [];
              const otherFiles: string[] = [];
              const statuses: RoomStatus[] = [];

              const collab = new Collab({
                url: (q) => `wss://room.example.com/ws?${q.toString()}`,
                start: Promise.resolve(toBuf(startBytes)),
                createSocket: (u) => {
                  const ws = new FakeRoomWebSocket(u);
                  sockets.push(ws);
                  return ws as unknown as WebSocket;
                },
                onEvent: (m) => events.push(m),
                onRemote: (cs, author) => {
                  remotes.push({ text: collab.current(), author });
                  void cs;
                },
                onFiles: (paths) => otherFiles.push(...paths),
                onPresence: () => {},
                onStatus: (s) => statuses.push(s),
                onStale: () => {},
              });

              const ws = sockets[0]!;
              ws.triggerOpen();
              await flushMicrotasks(20);
              const hello = await settledOr(collab.hello, null);
              collab.join(ADA, "index.html", {});
              ws.triggerMessage(encodeSyncStep2Frame(serverDoc));
              const initialText = await settledOr(collab.ready(500), "__UNSETTLED__");

              // Custom event + invalid JSON + PONG
              ws.triggerMessage("not-json{");
              ws.triggerMessage(PONG);
              ws.triggerMessage(JSON.stringify({ type: "ping-ev" }));

              // Local push (insert + delete-only stamp) must NOT echo to onRemote
              collab.push(ChangeSet.empty(initialText.length)); // no-op
              collab.push(ChangeSet.of({ from: 8, to: 8, insert: "!" }, initialText.length));
              const afterLocalPush = collab.current();
              collab.push(ChangeSet.of({ from: 8, to: 9, insert: "" }, afterLocalPush.length));
              const afterDeleteStamp = collab.current();
              const localDidNotEchoRemote = remotes.length === 0;

              // Remote edit from serverDoc synced into collab
              const beforeVec = Y.encodeStateVector(serverDoc);
              serverDoc.transact(() => {
                introduce(serverDoc, BOB);
                files(serverDoc).get("index.html")!.insert(8, " world");
              });
              ws.triggerMessage(encodeUpdateFrame(Y.encodeStateAsUpdate(serverDoc, beforeVec)));
              const remoteEditCount = remotes.length;
              const afterRemoteEdit = collab.current();

              // Remote edit to another file + assets map
              const beforeOther = Y.encodeStateVector(serverDoc);
              serverDoc.transact(() => {
                files(serverDoc).get("style.css")!.insert(0, "/*x*/");
                assets(serverDoc).set("img.png", "hash1");
              });
              ws.triggerMessage(encodeUpdateFrame(Y.encodeStateAsUpdate(serverDoc, beforeOther)));

              // Remote replacement of current file key in files(doc)
              const beforeReplace = Y.encodeStateVector(serverDoc);
              serverDoc.transact(() => {
                const fresh = new Y.Text();
                fresh.insert(0, "<p>Fresh</p>");
                files(serverDoc).set("index.html", fresh);
              });
              ws.triggerMessage(encodeUpdateFrame(Y.encodeStateAsUpdate(serverDoc, beforeReplace)));
              const replacedDocText = collab.current();

              // Presence: Ada's other tab (ignored), Bob's two tabs (highest active wins), Bot (idle then busy)
              const dAdaOther = new Y.Doc();
              const dBobOld = new Y.Doc();
              const dBobNew = new Y.Doc();
              const dBot = new Y.Doc();
              const relAt = (i: number) =>
                Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(files(collab.doc).get("index.html")!, i));

              const awAdaOther = new Awareness(dAdaOther);
              awAdaOther.setLocalState({ user: ADA, active: 9_999_999_999_999, cursor: null });
              const awBobOld = new Awareness(dBobOld);
              awBobOld.setLocalState({ user: BOB, active: 100, cursor: { path: "index.html", anchor: relAt(3), head: null } });
              const awBobNew = new Awareness(dBobNew);
              awBobNew.setLocalState({ user: BOB, active: 500, cursor: { path: "index.html", anchor: relAt(4), head: relAt(7) } });
              const awBot = new Awareness(dBot);
              awBot.setLocalState({
                user: BOT,
                busy: false,
                activity: "editing",
                cursor: { path: "index.html", anchor: relAt(5), head: null },
              });

              ws.triggerMessage(encodeAwarenessFrame(awAdaOther, [dAdaOther.clientID]));
              ws.triggerMessage(encodeAwarenessFrame(awBobOld, [dBobOld.clientID]));
              ws.triggerMessage(encodeAwarenessFrame(awBobNew, [dBobNew.clientID]));
              ws.triggerMessage(encodeAwarenessFrame(awBot, [dBot.clientID]));

              const shown = collab.shown();
              const bobShown = shown.find((p) => p.user.user === BOB.user);
              const bobWinningClient = bobShown?.client === dBobNew.clientID ? "high-active" : "wrong";
              const peersBeforeBusy = collab.peers().length;

              awBot.setLocalStateField("busy", true);
              ws.triggerMessage(encodeAwarenessFrame(awBot, [dBot.clientID]));
              const peersAfter = collab.peers();
              const botPeer = peersAfter.find((p) => p.agent)!;
              const botLabelHasOwner = botPeer.label!.label === "Ada’s agent · editing";

              // activate() beats Ada's other tab's active timestamp
              collab.activate();

              // setCursor dedupes identical cursor
              const sentBeforeCursor = ws.sent.length;
              collab.setCursor(3, 3);
              const sentAfterFirstCursor = ws.sent.length;
              collab.setCursor(3, null); // identical (head == anchor -> null)
              const cursorDeduped = sentAfterFirstCursor > sentBeforeCursor && ws.sent.length === sentAfterFirstCursor;
              collab.setCursor(null, null);

              // MSG_QUERY_AWARENESS replies with awareness frame
              const sentBeforeQuery = ws.sent.length;
              ws.triggerMessage(encodeQueryAwarenessFrame());
              const queryAwarenessReplied = ws.sent.length === sentBeforeQuery + 1;

              // pagehide removes local awareness
              host.dispatchWin("pagehide");
              const pagehideClearedLocal = collab.awareness.getLocalState() === null;

              collab.absent();
              collab.close();
              observe("reach", "synced-edits-and-presence");
              observe("out", {
                helloEpoch: hello?.epoch ?? "__UNSETTLED__",
                initialText,
                afterLocalPush,
                afterDeleteStamp,
                localDidNotEchoRemote,
                remoteEditCount,
                afterRemoteEdit,
                replacedDocText,
                otherFilesNotified: [...otherFiles].sort(),
                shownCount: shown.length,
                bobWinningClient,
                peersBeforeBusy,
                peersAfterBusy: peersAfter.length,
                botLabelHasOwner,
                cursorDeduped,
                queryAwarenessReplied,
                pagehideClearedLocal,
                eventsGot: events.map((e) => e.type),
              });
            } else if (h.mode === "early-socket-and-setpath") {
              const serverDoc = makeServerDoc("ep-2", { "one.html": "<p>One</p>", "two.html": "<p>Two</p>" });
              const early = new FakeRoomWebSocket("wss://early.example.com/ws", WebSocket.OPEN) as unknown as EarlySocket;
              const rawEarly = early as unknown as FakeRoomWebSocket;
              early.early = [JSON.stringify(makeHello("ep-2"))];
              let createdSockets = 0;

              const collab = new Collab({
                url: (q) => `wss://room.example.com/ws?${q.toString()}`,
                early,
                createSocket: (u) => {
                  createdSockets++;
                  return new FakeRoomWebSocket(u) as unknown as WebSocket;
                },
                onEvent: () => {},
                onRemote: () => {},
                onFiles: () => {},
                onPresence: () => {},
                onStatus: () => {},
                onStale: () => {},
              });
              const adoptedEarly = createdSockets === 0 && collab.connected;
              await settledOr(collab.hello, null);
              collab.join(ADA, "one.html", {});
              rawEarly.triggerMessage(encodeSyncStep2Frame(serverDoc));
              const page1Text = await settledOr(collab.ready(500), "__UNSETTLED__");
              collab.setCursor(3, 5);
              const missingPathResult = collab.setPath("nope.html");
              const page2Text = collab.setPath("two.html");
              const pagePathAfter = collab.pagePath;
              const cursorClearedOnSwitch = collab.awareness.getLocalState()?.cursor === null;
              collab.close();

              // Closed early socket is closed and replaced
              const staleEarly = new FakeRoomWebSocket("wss://early.example.com/ws", WebSocket.CLOSED) as unknown as EarlySocket;
              const rawStale = staleEarly as unknown as FakeRoomWebSocket;
              const fallbackSockets: FakeRoomWebSocket[] = [];
              const collab2 = new Collab({
                url: () => "wss://room.example.com/ws",
                early: staleEarly,
                start: Promise.resolve(new Uint8Array([255, 255]).buffer), // corrupt start bytes -> warns & falls back
                createSocket: (u) => {
                  const ws = new FakeRoomWebSocket(u);
                  fallbackSockets.push(ws);
                  return ws as unknown as WebSocket;
                },
                onEvent: () => {},
                onRemote: () => {},
                onFiles: () => {},
                onPresence: () => {},
                onStatus: () => {},
                onStale: () => {},
              });
              const closedStaleEarly = rawStale.closedCount === 1 && fallbackSockets.length === 1;
              fallbackSockets[0]!.triggerOpen();
              fallbackSockets[0]!.triggerMessage(encodeSyncStep2Frame(serverDoc));
              collab2.join(ADA, "missing.html", null);
              const missingReadyRejected = await settledRejected(collab2.ready(500));
              collab2.close();

              // ready() timeout rejection
              const collab3 = new Collab({
                url: () => "wss://room.example.com/ws",
                createSocket: (u) => new FakeRoomWebSocket(u) as unknown as WebSocket,
                onEvent: () => {},
                onRemote: () => {},
                onFiles: () => {},
                onPresence: () => {},
                onStatus: () => {},
                onStale: () => {},
              });
              collab3.join(ADA, "one.html", null);
              const readyP = collab3.ready(250);
              timers.fireByDelay(250);
              const timeoutReadyRejected = await settledRejected(readyP);
              collab3.close();
              void rawEarly;

              observe("reach", "early-adopted-and-setpath");
              observe("out", {
                adoptedEarly,
                closedStaleEarly,
                page1Text,
                missingPathResult,
                page2Text,
                pagePathAfter,
                cursorClearedOnSwitch,
                missingReadyRejected,
                timeoutReadyRejected,
              });
            } else if (h.mode === "disconnect-ping-offline-backoff") {
              const serverDoc = makeServerDoc("ep-3", { "index.html": "<p>Ping</p>" });
              const sockets: FakeRoomWebSocket[] = [];
              const urls: string[] = [];
              const statusSeq: RoomStatus[] = [];

              const collab = new Collab({
                url: (q) => {
                  const u = `wss://room.example.com/ws?${q.toString()}`;
                  urls.push(u);
                  return u;
                },
                createSocket: (u) => {
                  const ws = new FakeRoomWebSocket(u);
                  sockets.push(ws);
                  return ws as unknown as WebSocket;
                },
                onEvent: () => {},
                onRemote: () => {},
                onFiles: () => {},
                onPresence: () => {},
                onStatus: (s) => statusSeq.push(s),
                onStale: () => {},
              });

              const ws0 = sockets[0]!;
              ws0.triggerOpen();
              ws0.triggerMessage(JSON.stringify(makeHello("ep-3")));
              ws0.triggerMessage(encodeSyncStep2Frame(serverDoc));
              collab.join(ADA, "index.html", {});
              await settledOr(collab.ready(500), "__UNSETTLED__");

              // Add a remote peer so we can verify close clears remote awareness
              const dBob = new Y.Doc();
              const awBob = new Awareness(dBob);
              awBob.setLocalState({ user: BOB, active: 10, cursor: null });
              ws0.triggerMessage(encodeAwarenessFrame(awBob, [dBob.clientID]));

              // Ping 1: answered by PONG -> stays connected
              const pinger0 = [...host.intervals.values()].find((e) => !e.cleared && e.ms === 15_000)!;
              pinger0.fn();
              const pingSent = ws0.sent.includes(PING);
              ws0.triggerMessage(PONG);
              timers.fireByDelay(8_000);
              const pongKeptAlive = collab.connected;

              // Ping 2: no PONG -> drops socket -> clears remote awareness -> schedules backoff 100 ms
              pinger0.fn();
              timers.fireByDelay(8_000);
              const missedPongDropped = !collab.connected;
              const remoteAwarenessClearedOnClose = collab.others().length === 0;
              const delay1 = timers.pending().find((e) => e.delay === 100)?.delay ?? -1;
              timers.fireByDelay(100);
              const ws1 = sockets[1]!;
              const reconnectUrlHasEpoch = urls[1]?.includes("epoch=ep-3") ?? false;
              ws1.triggerOpen();

              // Browser offline event drops connected socket -> schedules exponential backoff 200 ms -> reconnects
              host.dispatchWin("offline");
              const offlineDropped = !collab.connected;
              const delay2 = timers.pending().find((e) => e.delay === 200)?.delay ?? -1;
              timers.fireByDelay(200);
              sockets[2]!.triggerOpen();

              collab.close();
              observe("reach", "ping-offline-and-backoff");
              observe("out", {
                statusSeq,
                pingSent,
                pongKeptAlive,
                missedPongDropped,
                offlineDropped,
                reconnectUrlHasEpoch,
                remoteAwarenessClearedOnClose,
                backoffDelays: [delay1, delay2],
              });
            } else if (h.mode === "final-codes-and-signedout") {
              const mk = () => {
                const sockets: FakeRoomWebSocket[] = [];
                const statuses: RoomStatus[] = [];
                let staleCount = 0;
                const c = new Collab({
                  url: () => "wss://room.example.com/ws",
                  createSocket: (u) => {
                    const ws = new FakeRoomWebSocket(u);
                    sockets.push(ws);
                    return ws as unknown as WebSocket;
                  },
                  onEvent: () => {},
                  onRemote: () => {},
                  onFiles: () => {},
                  onPresence: () => {},
                  onStatus: (s) => statuses.push(s),
                  onStale: () => staleCount++,
                });
                return { c, sockets, statuses, getStale: () => staleCount };
              };

              // 4404 -> gone + rejects hello
              const c4404 = mk();
              c4404.sockets[0]!.triggerClose(4404);
              const goneHelloRejected = await settledRejected(c4404.c.hello);
              const goneStatus = c4404.c.status;
              c4404.c.close();

              // 4403 -> location.reload()
              const c4403 = mk();
              c4403.sockets[0]!.triggerOpen();
              c4403.sockets[0]!.triggerClose(4403);
              c4403.c.close();

              // 4409 -> onStale()
              const c4409 = mk();
              c4409.sockets[0]!.triggerOpen();
              c4409.sockets[0]!.triggerClose(4409);
              await flushMicrotasks(12);
              const staleCalled = c4409.getStale();
              c4409.c.close();

              // Refused after 3 pre-greet closes (refuseAfter: 2)
              const cRef = mk();
              cRef.sockets[0]!.triggerClose(1006);
              timers.fireNext();
              cRef.sockets[1]?.triggerClose(1006);
              timers.fireNext();
              cRef.sockets[2]?.triggerClose(1006);
              const refusedHelloRejected = await settledRejected(cRef.c.hello);
              cRef.c.close();

              // signedOut prevents retry after close
              const cOut = mk();
              cOut.sockets[0]!.triggerOpen();
              cOut.c.signedOut();
              cOut.sockets[0]!.triggerClose(1006);
              const signedOutStopsRetry = cOut.sockets.length === 1 && timers.pending().length === 0;
              cOut.c.close();

              observe("reach", "final-codes-and-signedout");
              observe("out", {
                goneStatus,
                goneHelloRejected,
                reloadCalled: host.getReloaded(),
                staleCalled,
                refusedHelloRejected,
                signedOutStopsRetry,
              });
            } else if (h.mode === "held-merge-waitfor-flushed") {
              const serverDoc = makeServerDoc("ep-5", { "index.html": "<p>Base</p>" });
              const sockets: FakeRoomWebSocket[] = [];
              const collab = new Collab({
                url: () => "wss://room.example.com/ws",
                createSocket: (u) => {
                  const ws = new FakeRoomWebSocket(u);
                  sockets.push(ws);
                  return ws as unknown as WebSocket;
                },
                onEvent: () => {},
                onRemote: () => {},
                onFiles: () => {},
                onPresence: () => {},
                onStatus: () => {},
                onStale: () => {},
              });
              const ws = sockets[0]!;
              ws.triggerOpen();
              ws.triggerMessage(JSON.stringify(makeHello("ep-5")));
              ws.triggerMessage(encodeSyncStep2Frame(serverDoc));
              collab.join(ADA, "index.html", {});
              await settledOr(collab.ready(500), "__UNSETTLED__");

              // held() + max size limit
              const heldOk = collab.held();
              const heldTooBigNull = collab.held(1) === null;

              // merge() from another doc with same epoch + ignore wrong epoch + ignore corrupt base64
              const other = new Y.Doc();
              Y.applyUpdate(other, Y.encodeStateAsUpdate(serverDoc));
              other.transact(() => files(other).get("index.html")!.insert(7, "+Held"));
              const heldOther = { epoch: "ep-5", update: Buffer.from(Y.encodeStateAsUpdate(other)).toString("base64") };
              collab.merge({ epoch: "wrong", update: heldOther.update });
              const wrongEpochIgnored = collab.current() === "<p>Base</p>";
              collab.merge({ epoch: "ep-5", update: "!!!not-base64!!!" });
              collab.merge(heldOther);
              const mergedRemoteText = collab.current();

              // vector() + waitFor() (already seen, future update arrives, timeout)
              const vecNow = collab.vector();
              const waitForAlreadyTrue = await settledOr(collab.waitFor(vecNow, 100), false);

              const peerDoc = new Y.Doc();
              Y.applyUpdate(peerDoc, Y.encodeStateAsUpdate(collab.doc));
              peerDoc.transact(() => files(peerDoc).get("index.html")!.insert(0, " "));
              const futureVec = stateVector(peerDoc);
              const waitFutureP = collab.waitFor(futureVec, 500);
              ws.triggerMessage(encodeUpdateFrame(Y.encodeStateAsUpdate(peerDoc)));
              const waitForFutureTrue = await settledOr(waitFutureP, false);

              const unseenDoc = new Y.Doc();
              unseenDoc.getText("x").insert(0, "z");
              const waitTimeoutP = collab.waitFor(stateVector(unseenDoc), 300);
              timers.fireByDelay(300);
              const waitForTimeoutFalse = (await settledOr(waitTimeoutP, true)) === false;

              // flushed() when connected (bufferedAmount > 0 -> 0 -> 150ms) vs when disconnected
              ws.bufferedAmount = 10;
              const flushUpP = collab.flushed();
              await flushMicrotasks(8);
              ws.bufferedAmount = 0;
              timers.fireByDelay(50);
              await flushMicrotasks(8);
              timers.fireByDelay(150);
              const flushedWhenUp = await settledOr(flushUpP, false);

              collab.close();
              const flushedWhenDown = await settledOr(collab.flushed(), true);

              observe("reach", "held-merge-wait-flushed");
              observe("out", {
                heldEpoch: heldOk?.epoch ?? "",
                heldTooBigNull,
                mergedRemoteText,
                wrongEpochIgnored,
                waitForAlreadyTrue,
                waitForFutureTrue,
                waitForTimeoutFalse,
                flushedWhenUp,
                flushedWhenDown,
              });
            } else if (h.mode === "keep-same-epoch-and-stored") {
              const fakeIdb = createFakeIndexedDB();
              host.setIndexedDB(fakeIdb.indexedDB);
              try {
                // Seed kept replica on same epoch "ep-k" with an offline edit
                const serverDoc = makeServerDoc("ep-k", { "index.html": "<p>Hello</p>" });
                const offlineDoc = new Y.Doc();
                Y.applyUpdate(offlineDoc, Y.encodeStateAsUpdate(serverDoc));
                offlineDoc.transact(() => files(offlineDoc).get("index.html")!.insert(8, " offline"));
                const keeper = keepReplica("doc-same", offlineDoc, "ep-k", makeHello("ep-k"));
                await flushMicrotasks(20);
                timers.fireAll();
                await flushMicrotasks(20);
                await keeper.stop();
                await flushMicrotasks(20);

                const startBytes = encodeStart(makeHello("ep-k"), Y.encodeStateAsUpdate(serverDoc));
                const sockets: FakeRoomWebSocket[] = [];
                const collab = new Collab({
                  url: () => "wss://room.example.com/ws",
                  keep: "doc-same",
                  start: Promise.resolve(toBuf(startBytes)),
                  createSocket: (u) => {
                    const ws = new FakeRoomWebSocket(u);
                    sockets.push(ws);
                    return ws as unknown as WebSocket;
                  },
                  onEvent: () => {},
                  onRemote: () => {},
                  onFiles: () => {},
                  onPresence: () => {},
                  onStatus: () => {},
                  onStale: () => {},
                });
                sockets[0]!.triggerOpen();
                await flushMicrotasks(40);
                await settledOr(collab.hello, null);
                collab.join(ADA, "index.html", {});
                sockets[0]!.triggerMessage(encodeSyncStep2Frame(serverDoc));
                const mergedOfflineText = await settledOr(collab.ready(500), "__UNSETTLED__");
                await flushMicrotasks(30);
                timers.fireAll();
                await flushMicrotasks(30);

                // Deliver MSG_STORED covering all clocks -> moves unstored updates into this.base and triggers keepBase()
                const sv = Y.decodeStateVector(Y.encodeStateVector(collab.doc));
                sockets[0]!.triggerMessage(encodeStoredFrame(sv));
                timers.fireAll();
                await flushMicrotasks(30);

                // Check base was written in IDB
                const keptBases = fakeIdb.dbs.get(KEPT_DB)?.stores.get("bases")?.rows.size ?? 0;
                collab.close();
                await flushMicrotasks(20);
                observe("reach", "keep-same-epoch-stored");
                observe("out", {
                  mergedOfflineText,
                  baseWrittenAfterStored: keptBases > 0,
                });
              } finally {
                fakeIdb.resetKeptConnection();
              }
            } else if (h.mode === "keep-adopt-new-epoch") {
              const fakeIdb = createFakeIndexedDB();
              host.setIndexedDB(fakeIdb.indexedDB);
              try {
                // Seed kept replica on old epoch "ep-old" with base "<p>Start</p>" and offline edit "<p>Start + offline</p>"
                const oldDoc = makeServerDoc("ep-old", { "index.html": "<p>Start + offline</p>" });
                const keeper = keepReplica("doc-adopt", oldDoc, "ep-old", makeHello("ep-old"));
                await flushMicrotasks(20);
                timers.fireAll();
                await flushMicrotasks(20);
                keeper.base({ "index.html": "<p>Start</p>" });
                await flushMicrotasks(20);
                await keeper.stop();
                await flushMicrotasks(20);

                // Server started anew on "ep-new" with "<p>Start</p>"
                const newServerDoc = makeServerDoc("ep-new", { "index.html": "<p>Start</p>" });
                const startBytes = encodeStart(makeHello("ep-new"), Y.encodeStateAsUpdate(newServerDoc));
                const sockets: FakeRoomWebSocket[] = [];
                const collab = new Collab({
                  url: () => "wss://room.example.com/ws",
                  keep: "doc-adopt",
                  start: Promise.resolve(toBuf(startBytes)),
                  createSocket: (u) => {
                    const ws = new FakeRoomWebSocket(u);
                    sockets.push(ws);
                    return ws as unknown as WebSocket;
                  },
                  onEvent: () => {},
                  onRemote: () => {},
                  onFiles: () => {},
                  onPresence: () => {},
                  onStatus: () => {},
                  onStale: () => {},
                });
                sockets[0]!.triggerOpen();
                await flushMicrotasks(40);
                await settledOr(collab.hello, null);
                collab.join(ADA, "index.html", {});
                sockets[0]!.triggerMessage(encodeSyncStep2Frame(newServerDoc));
                const adoptedText = await settledOr(collab.ready(500), "__UNSETTLED__");
                collab.close();
                await flushMicrotasks(20);
                observe("reach", "keep-adopted-new-epoch");
                observe("out", { adoptedText });
              } finally {
                fakeIdb.resetKeptConnection();
              }
            } else if (h.mode === "keep-offline-openkept") {
              const fakeIdb = createFakeIndexedDB();
              host.setIndexedDB(fakeIdb.indexedDB);
              try {
                const keptDoc = makeServerDoc("ep-off", { "index.html": "<p>Kept offline</p>" });
                const keeper = keepReplica("doc-off", keptDoc, "ep-off", makeHello("ep-off"));
                await flushMicrotasks(20);
                timers.fireAll();
                await flushMicrotasks(20);
                await keeper.stop();
                await flushMicrotasks(20);

                const sockets: FakeRoomWebSocket[] = [];
                const collab = new Collab({
                  url: () => "wss://room.example.com/ws",
                  keep: "doc-off",
                  start: Promise.resolve(null),
                  createSocket: (u) => {
                    const ws = new FakeRoomWebSocket(u);
                    sockets.push(ws);
                    return ws as unknown as WebSocket;
                  },
                  onEvent: () => {},
                  onRemote: () => {},
                  onFiles: () => {},
                  onPresence: () => {},
                  onStatus: () => {},
                  onStale: () => {},
                });
                // Socket fails before syncing while start returned null -> opens kept snapshot!
                await flushMicrotasks(30);
                sockets[0]!.triggerClose(1006);
                await flushMicrotasks(30);
                const hello = await settledOr(collab.hello, null);
                collab.join(ADA, "index.html", {});
                const openedOfflineText = await settledOr(collab.ready(500), "__UNSETTLED__");
                collab.close();
                await flushMicrotasks(20);
                observe("reach", "keep-opened-offline");
                observe("out", {
                  openedOfflineHelloEpoch: hello?.epoch ?? "__UNSETTLED__",
                  openedOfflineText,
                });
              } finally {
                fakeIdb.resetKeptConnection();
              }
            } else {
              // stale-start-epoch-mismatch
              const serverDoc = makeServerDoc("ep-start", { "index.html": "<p>X</p>" });
              const startBytes = encodeStart(makeHello("ep-start"), Y.encodeStateAsUpdate(serverDoc));
              const sockets: FakeRoomWebSocket[] = [];
              let staleCalled = 0;
              const collab = new Collab({
                url: () => "wss://room.example.com/ws",
                start: Promise.resolve(toBuf(startBytes)),
                createSocket: (u) => {
                  const ws = new FakeRoomWebSocket(u);
                  sockets.push(ws);
                  return ws as unknown as WebSocket;
                },
                onEvent: () => {},
                onRemote: () => {},
                onFiles: () => {},
                onPresence: () => {},
                onStatus: () => {},
                onStale: () => staleCalled++,
              });
              await flushMicrotasks(20);
              sockets[0]!.triggerOpen();
              // Socket delivers a hello with a DIFFERENT epoch than startEpoch -> stop + stale()
              sockets[0]!.triggerMessage(JSON.stringify(makeHello("ep-other")));
              await flushMicrotasks(20);
              const closedSocket = sockets[0]!.closedCount > 0;
              collab.close();
              observe("reach", "stale-epoch-refused");
              observe("out", { staleCalled, closedSocket });
            }
          });
        } finally {
          console.warn = origWarn;
          host.restore();
        }
      },
    },
  ],
  check: (_h, trace, exp) =>
    differs("room-collab-sync-edits-presence-and-offline-keep", "out", obsOf(trace, "out"), exp, "room collab diverged") ?? pass,
  calibrations: [
    {
      name: "stale-epoch-ignored-caught",
      law: "room-collab-sync-edits-presence-and-offline-keep",
      difference: "diverged",
      history: "stale-start-epoch-mismatch",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "out" ? { checkpoint: o.checkpoint, value: { ...(o.value as Record<string, unknown>), staleCalled: 0 } } : o
        ),
    },
  ],
  determinism: true,
});
