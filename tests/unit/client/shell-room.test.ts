// Unit tests for ShellRoom (client/shell/shell-room.ts): lightweight JSON-only room socket for the editor shell.

import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import type { Hello } from "../../../contracts/http/document";
import { encodeStart, PING, PONG } from "../../../contracts/room/socket";
import { ShellRoom, type EarlySocket, type RoomStatus, type ShellPresence, type SocketEvent } from "../../../client/shell/shell-room";
import { until } from "../../helpers/until";

class FakeSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  readyState = 0;
  sent: unknown[] = [];
  early?: (string | ArrayBuffer)[];
  onopen: ((e: Event) => void) | null = null;
  onmessage: ((e: MessageEvent) => void) | null = null;
  onclose: ((e: CloseEvent) => void) | null = null;
  onerror: ((e: Event) => void) | null = null;
  constructor(readonly url: string) {}
  send(data: unknown): void {
    this.sent.push(data);
  }
  open(): void {
    this.readyState = 1;
    this.onopen?.(new Event("open"));
  }
  receive(data: unknown): void {
    this.onmessage?.({ data } as MessageEvent);
  }
  close(code = 1000): void {
    if (this.readyState == 3) return;
    this.readyState = 3;
    this.onclose?.({ code } as CloseEvent);
  }
}

const HELLO: Hello = {
  type: "hello",
  info: { name: "index.html", path: "index.html", dir: "ada", user: "Ada", userId: "ada", writeDelay: 400, canEdit: true },
  tree: { entries: [{ path: "index.html", type: "page", title: "Home", relative: false }], canEdit: true, moved: [], pages: 1 },
  epoch: "ep1",
};

const origStorage = globalThis.localStorage;
const store = new Map<string, string>();
beforeEach(() => {
  store.clear();
  (globalThis as unknown as { localStorage: Storage }).localStorage = {
    get length() {
      return store.size;
    },
    key: (i: number) => [...store.keys()][i] ?? null,
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
    clear: () => store.clear(),
  };
});
afterEach(() => {
  (globalThis as unknown as { localStorage: Storage }).localStorage = origStorage;
});

function makeRoom(
  opts: { early?: FakeSocket; keep?: string; onReload?: () => void; relay?: boolean; start?: Promise<ArrayBuffer | null> } = {}
) {
  const sockets: FakeSocket[] = [];
  const events: SocketEvent[] = [];
  const statuses: RoomStatus[] = [];
  let presenceChanges = 0;
  const room = new ShellRoom({
    url: () => "ws://erga.test/d/doc1/api/room?events=1&shell=1",
    early: opts.early as unknown as EarlySocket | undefined,
    keep: opts.keep,
    start: opts.start,
    relay: opts.relay ?? !!opts.start,
    onEvent: (m) => events.push(m),
    onPresence: () => presenceChanges++,
    onStatus: (s) => statuses.push(s),
    onReload: opts.onReload,
    createSocket: (url) => {
      const ws = new FakeSocket(url);
      sockets.push(ws);
      return ws as unknown as WebSocket;
    },
  });
  return { room, sockets, events, statuses, presenceChanges: () => presenceChanges };
}

test("early socket handoff delivers buffered hello and presence, and ignores binary frames and PONG", async () => {
  const early = new FakeSocket("ws://erga.test/d/doc1/api/room?events=1&shell=1");
  early.readyState = 1;
  const list: ShellPresence[] = [
    { client: 1, user: { user: "ada", name: "Ada", color: "#2f6fec", kind: "person" }, cursorPath: "index.html", activeAt: 10 },
    { client: 2, user: { user: "bo", name: "Bo", color: "#d6409f", kind: "person" }, cursorPath: "index.html", activeAt: 20 },
  ];
  early.early = [JSON.stringify(HELLO), JSON.stringify({ type: "presence", list }), PONG, new ArrayBuffer(4)];

  const { room, sockets, events, statuses, presenceChanges } = makeRoom({ early });
  expect(sockets.length).toBe(0);
  expect(await room.hello).toEqual(HELLO);
  expect(room.connected).toBe(true);
  expect(room.status).toBe("up");
  expect(statuses).toEqual(["up"]);
  expect(events).toEqual([HELLO]);
  expect(presenceChanges()).toBe(1);
  expect(room.others().length).toBe(2);
  expect(room.others("ada").map((p) => p.user.user)).toEqual(["bo"]);
  expect(room.hasCaret(list[1], "index.html")).toBe(true);
  expect(room.hasCaret(list[1], "about.html")).toBe(false);
  room.close();
});

test("shown() deduplicates persons by activeAt then clientID, omits me, and keeps agents", async () => {
  const { room, sockets } = makeRoom();
  sockets[0].open();
  sockets[0].receive(JSON.stringify(HELLO));
  const list: ShellPresence[] = [
    { client: 1, user: { user: "ada", name: "Ada", color: "#2f6fec", kind: "person" }, activeAt: 500 },
    { client: 2, user: { user: "bo", name: "Bo", color: "#d6409f", kind: "person" }, cursorPath: "old.html", activeAt: 100 },
    { client: 3, user: { user: "bo", name: "Bo", color: "#d6409f", kind: "person" }, cursorPath: "new.html", activeAt: 200 },
    { client: 4, user: { user: "cy", name: "Cy", color: "#12a594", kind: "person" }, activeAt: 100 },
    { client: 9, user: { user: "cy", name: "Cy", color: "#12a594", kind: "person" }, cursorPath: "index.html", activeAt: 100 },
    { client: 10, user: { user: "ada", name: "Ada’s agent", color: "#8e4ec6", kind: "agent" }, busy: true, activity: "editing" },
  ];
  sockets[0].receive(JSON.stringify({ type: "presence", list }));
  const shown = room.shown("ada");
  expect(shown.map((p) => [p.user.user, p.user.kind, p.client, p.cursorPath ?? null])).toEqual([
    ["bo", "person", 3, "new.html"],
    ["cy", "person", 9, "index.html"],
    ["ada", "agent", 10, null],
  ]);
  // Disconnecting clears presence.
  sockets[0].close(1006);
  expect(room.presence).toEqual([]);
  room.close();
});

test("4404 marks status gone and rejects hello; 4403 reloads; 4408 reconnects", async () => {
  // 4404 before hello: rejects hello and ends as gone.
  const gone = makeRoom();
  gone.sockets[0].open();
  gone.sockets[0].close(4404);
  expect(gone.room.status).toBe("gone");
  expect(gone.room.connected).toBe(false);
  expect(gone.statuses).toEqual(["up", "gone"]);
  await expect(gone.room.hello).rejects.toThrow(/deleted/);
  gone.room.close();

  // 4403: calls onReload and never reconnects.
  let reloaded = 0;
  const unshared = makeRoom({ onReload: () => reloaded++ });
  unshared.sockets[0].open();
  unshared.sockets[0].close(4403);
  expect(reloaded).toBe(1);
  expect(unshared.room.status).toBe("down");
  unshared.room.close();

  // 4408: role changed -> reconnects after backoff.
  const role = makeRoom();
  role.sockets[0].open();
  role.sockets[0].receive(JSON.stringify(HELLO));
  role.sockets[0].close(4408);
  expect(role.room.status).toBe("down");
  await until(() => role.sockets.length == 2, 2000);
  role.room.close();
});

test("offline fallback resolves hello from localStorage cache and keeps retrying", async () => {
  store.set("erga:hello:/d/doc1", JSON.stringify(HELLO));
  const { room, sockets } = makeRoom({ keep: "/d/doc1", relay: true });
  const frame = framePortNow(room);
  // First connect fails while offline -> resolves hello from cache instead of refusing.
  sockets[0].close(1006);
  expect(frame.heard).toEqual([START_NONE, { type: "close", code: 1006, known: true }]);
  expect(await room.hello).toEqual(HELLO);
  expect(room.status).toBe("down");
  await until(() => sockets.length == 2, 2000);
  room.close();
});

test("never-connected socket with no cache rejects hello after refuseAfter failures", async () => {
  const { room, sockets } = makeRoom();
  sockets[0].close(1006);
  await until(() => sockets.length == 2, 2000);
  sockets[1].close(1006);
  await until(() => sockets.length == 3, 2000);
  sockets[2].close(1006);
  await expect(room.hello).rejects.toThrow(/refused/);
  room.close();
});

test("signedOut keeps open socket alive until close and prevents reconnect", async () => {
  const { room, sockets } = makeRoom();
  sockets[0].open();
  sockets[0].receive(JSON.stringify(HELLO));
  room.signedOut();
  expect(room.connected).toBe(true);
  sockets[0].close(1006);
  expect(room.connected).toBe(false);
  expect(sockets.length).toBe(1);
  // Opening primes the socket with PING so workerd hibernatable close frames arrive.
  expect(sockets[0].sent).toEqual([PING]);
  room.close();
});

test("sendTitle sends JSON title frame, resolves on title-ack, and rejects pending waits on close", async () => {
  const { room, sockets } = makeRoom();
  // Before open: returns false without sending.
  expect(await room.sendTitle("Draft")).toBe(false);
  sockets[0].open();
  sockets[0].receive(JSON.stringify(HELLO));
  const ok = room.sendTitle("Field notes");
  expect(sockets[0].sent).toEqual([PING, JSON.stringify({ type: "title", id: 1, title: "Field notes" })]);
  sockets[0].receive(JSON.stringify({ type: "title-ack", id: 1, ok: true }));
  expect(await ok).toBe(true);
  // Socket drops before ack -> resolves false so caller retries on reconnect.
  const dropped = room.sendTitle("Later");
  sockets[0].close(1006);
  expect(await dropped).toBe(false);
  room.close();
});

// ------------------------------------------------------------------ the frame's editor, on the room's port (relay)

/** What a port hears first when the shell asked for no start, or its answer cannot be used. */
const START_NONE = { type: "start", bytes: null };

/** The frame's end of the room's port, with no wait in it: what the shell says to the frame, and the frame's bytes to the shell. */
function framePortNow(room: ShellRoom) {
  const heard: unknown[] = [];
  const port = { onmessage: null as ((e: MessageEvent) => void) | null, postMessage: (d: unknown) => void heard.push(d), close() {} };
  room.attachRoomPort(port as unknown as MessagePort);
  return {
    heard,
    send: (bytes: number[]) => port.onmessage?.({ data: new Uint8Array(bytes).buffer } as MessageEvent),
    /** The frame's editor opens its next socket on the port, after a close and its own wait (page-runtime/room/port-socket.ts). */
    attach: () => port.onmessage?.({ data: { type: "attach" } } as MessageEvent),
  };
}

test("a socket is the frame's only from its hello: the room's messages wait for it, and nothing of the frame goes to the room before", () => {
  const { room, sockets } = makeRoom({ relay: true });
  const frame = framePortNow(room);
  const bytesOf = (m: unknown) => (m instanceof ArrayBuffer ? [...new Uint8Array(m)] : m);
  const sent = () => sockets[0].sent.filter((m) => typeof m != "string").map((m) => [...new Uint8Array(m as ArrayBuffer)]);
  sockets[0].open();
  // The room's first messages come before its hello (document/room/participants.ts), and the frame has edits of its own.
  sockets[0].receive(new Uint8Array([0, 0, 7]).buffer);
  frame.send([0, 2, 1]);
  expect([frame.heard, sent()]).toEqual([[START_NONE], []]);
  // The hello says which history the socket is on: the frame hears that it is open, and then what had come.
  sockets[0].receive(JSON.stringify(HELLO));
  expect(frame.heard.map(bytesOf)).toEqual([START_NONE, { type: "open" }, [0, 0, 7]]);
  // (What the frame sent before never goes: it sends its state again when its socket opens.)
  frame.send([0, 2, 2]);
  expect(sent()).toEqual([[0, 2, 2]]);
  // The next socket is held back the same way.
  sockets[0].close(1006);
  frame.send([0, 2, 3]);
  expect(sent()).toEqual([[0, 2, 2]]);
  room.close();
});

// Before, the frame heard only "close" of such a socket: its editor counted three of them as a refusal and gave up for
// good, while the shell went on and joined.
test("a socket that closed before its hello was open, to the frame too; what it said is not kept for the next socket", () => {
  jest.useFakeTimers();
  try {
    const { room, sockets } = makeRoom({ relay: true });
    const frame = framePortNow(room);
    const bytesOf = (m: unknown) => (m instanceof ArrayBuffer ? [...new Uint8Array(m)] : m);
    // The server lets the socket in, the room's first messages come, and it closes before its hello.
    sockets[0].open();
    sockets[0].receive(new Uint8Array([0, 0, 7]).buffer);
    sockets[0].close(1006);
    expect(frame.heard).toEqual([START_NONE, { type: "open" }, { type: "close", code: 1006, known: false }]);
    // A socket that never opens is a failure, to the frame too: only its close.
    frame.attach();
    jest.advanceTimersByTime(3000);
    sockets[1].close(1006);
    expect(frame.heard.slice(3)).toEqual([{ type: "close", code: 1006, known: false }]);
    // The next one says hello: the frame hears what came on it, and nothing of the first socket's.
    frame.attach();
    jest.advanceTimersByTime(3000);
    sockets[2].open();
    sockets[2].receive(new Uint8Array([0, 0, 8]).buffer);
    sockets[2].receive(JSON.stringify(HELLO));
    expect(frame.heard.slice(4).map(bytesOf)).toEqual([{ type: "open" }, [0, 0, 8]]);
    // One that said hello closes: the frame hears the close alone.
    sockets[2].close(1006);
    expect(frame.heard.slice(6)).toEqual([{ type: "close", code: 1006, known: true }]);
    room.close();
  } finally {
    jest.useRealTimers();
  }
});

// Pete's words typed offline that never reached the file (2026-12-11): the frame's editor opens its next socket after a
// wait of its own, which may end after the shell's next socket said hello. The room's messages then went to the
// frame's closed socket: its ask for what the frame has among them, so the frame never sent its offline edits.
test("after a close, the frame hears nothing of the room until it attaches again: then all that came since the hello", () => {
  jest.useFakeTimers();
  try {
    const { room, sockets } = makeRoom({ relay: true });
    const frame = framePortNow(room);
    const bytesOf = (m: unknown) => (m instanceof ArrayBuffer ? [...new Uint8Array(m)] : m);
    sockets[0].open();
    sockets[0].receive(JSON.stringify(HELLO));
    sockets[0].close(1006);
    const before = frame.heard.length;
    // The shell's next socket is in, and the room asks (sync step 1) before the frame's editor is back.
    jest.advanceTimersByTime(3000);
    sockets[1].open();
    sockets[1].receive(new Uint8Array([0, 0, 9]).buffer);
    sockets[1].receive(JSON.stringify(HELLO));
    expect(frame.heard.slice(before)).toEqual([]);
    frame.attach();
    expect(frame.heard.slice(before).map(bytesOf)).toEqual([{ type: "open" }, [0, 0, 9]]);
    room.close();
  } finally {
    jest.useRealTimers();
  }
});

test("a socket that never says hello is given up at its first ping, and tried again", () => {
  jest.useFakeTimers();
  try {
    const { room, sockets } = makeRoom({ relay: true });
    sockets[0].open();
    sockets[0].receive(PONG);
    jest.advanceTimersByTime(31_000);
    expect(sockets[0].readyState).toBe(3);
    jest.advanceTimersByTime(60_000);
    expect(sockets.length).toBe(2);
    room.close();
  } finally {
    jest.useRealTimers();
  }
});

// ------------------------------------------------------------ the start (GET /api/start), beside the socket

const STATE = new Uint8Array([1, 2, 3, 4, 5]);
const startOf = (hello: Hello) => {
  const b = encodeStart(hello, ["", STATE]);
  return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
};
/** A port as the frame's editor holds it: what the shell said on it, in order. */
function framePort(room: ShellRoom) {
  const ch = new MessageChannel();
  const heard: unknown[] = [];
  ch.port2.onmessage = (e) => heard.push(e.data);
  room.attachRoomPort(ch.port1);
  return { heard, close: () => (ch.port1.close(), ch.port2.close()) };
}

test("the start's hello opens the shell while the socket has not opened, and the frame's editor gets the room's state", async () => {
  const { room, sockets, events, statuses } = makeRoom({ start: Promise.resolve(startOf(HELLO)) });
  // The socket is asked for, and never opens in this test until told to: a shell that waits for it would wait here for ever.
  expect(sockets[0].readyState).toBe(0);
  expect(await room.hello).toEqual(HELLO);
  expect([room.connected, statuses, events]).toEqual([false, [], []]);
  // The frame's editor hears the start first, whole.
  const frame = framePort(room);
  await until(() => frame.heard.length == 1, 2000);
  const said = frame.heard[0] as { type: string; bytes: ArrayBuffer };
  expect([said.type, [...new Uint8Array(said.bytes)]]).toEqual(["start", [...new Uint8Array(startOf(HELLO))]]);

  // The socket joins, as after a reconnect: its hello is the first event, and the port opens.
  sockets[0].open();
  sockets[0].receive(JSON.stringify(HELLO));
  expect([room.connected, statuses, events]).toEqual([true, ["up"], [HELLO]]);
  await until(() => frame.heard.some((m) => (m as { type?: string }).type == "open"), 2000);
  // A frame that comes now needs no start: the socket brings the room's state.
  const later = framePort(room);
  await until(() => later.heard.length >= 1, 2000);
  expect(later.heard[0]).toEqual({ type: "start", bytes: null });
  frame.close();
  later.close();
  room.close();
});

test("a start that is refused, or for one who may only view, is not used: the hello is the socket's", async () => {
  const viewer: Hello = { ...HELLO, tree: { ...HELLO.tree, canEdit: false } };
  const starts = [() => Promise.resolve(null), () => Promise.resolve(startOf(viewer)), () => Promise.reject(new Error("no network"))];
  for (const start of starts) {
    const { room, sockets, events } = makeRoom({ start: start() });
    const frame = framePort(room);
    await until(() => frame.heard.length == 1, 2000);
    expect(frame.heard[0]).toEqual({ type: "start", bytes: null });
    let greeted = false;
    void room.hello.then(() => (greeted = true));
    await Promise.resolve();
    expect(greeted).toBe(false);
    sockets[0].open();
    sockets[0].receive(JSON.stringify(viewer));
    expect(await room.hello).toEqual(viewer);
    expect(events).toEqual([viewer]);
    frame.close();
    room.close();
  }
});

test("a first socket on another history than the start's is refused as 4409: the frame hears it, and the page loads again", async () => {
  let reloaded = 0;
  const { room, sockets, events } = makeRoom({ start: Promise.resolve(startOf(HELLO)), onReload: () => reloaded++ });
  await room.hello;
  const frame = framePort(room);
  sockets[0].open();
  sockets[0].receive(JSON.stringify({ ...HELLO, epoch: "ep2" }));
  expect([reloaded, events, sockets.length]).toEqual([1, [], 1]);
  await until(() => frame.heard.some((m) => (m as { type?: string; code?: number }).code == 4409), 2000);
  frame.close();
  room.close();
});

test("a socket that fails before its hello is opened again with the start's history named", async () => {
  const { room, sockets } = makeRoom({ start: Promise.resolve(startOf(HELLO)) });
  await room.hello;
  sockets[0].close(1006);
  await until(() => sockets.length == 2, 2000);
  expect(sockets[1].url).toContain("epoch=ep1");
  room.close();
});

test("a frame's editor that attaches again hears what the files hold of each doc: the tree's and each text's last stored message", () => {
  const { room, sockets } = makeRoom({ relay: true });
  const frame = framePortNow(room);
  const bytesOf = (m: unknown) => (m instanceof ArrayBuffer ? [...new Uint8Array(m)] : m);
  sockets[0].open();
  sockets[0].receive(JSON.stringify(HELLO));
  // The tree's stored message (MSG_STORED, 4), two of text "ab"'s (MSG_DOC, 5, then its key, then 4), and a sync.
  for (const m of [
    [4, 1, 7, 1],
    [5, 2, 97, 98, 4, 1, 7, 2],
    [5, 2, 97, 98, 4, 1, 7, 3],
    [0, 0, 9],
  ])
    sockets[0].receive(new Uint8Array(m).buffer);
  const before = frame.heard.length;
  frame.attach();
  expect(frame.heard.slice(before).map(bytesOf)).toEqual([{ type: "open" }, [4, 1, 7, 1], [5, 2, 97, 98, 4, 1, 7, 3]]);
  room.close();
});
