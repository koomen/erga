// The room that the collab law (./room-collab.ts) plays against: a fake socket, the room's side of the wire, the host
// of a tab (window, storage, timers), and a tab opened on it.

import { ChangeSet, Text } from "@codemirror/state";
import * as Y from "yjs";
import type { Hello } from "../../../contracts/http/document.ts";
import { encodeStart, PING, PONG } from "../../../contracts/room/socket.ts";
import * as R from "../../../contracts/room/yjs.ts";
import {
  DocSet,
  applyChanges,
  authorOf,
  dropFile,
  introduce,
  roomInfo,
  stamp,
  putText,
  textAt,
  texts,
} from "../../../document/model/content.ts";
import { Collab, type CollabOptions } from "../../../page-runtime/room/collab.ts";
import type { Author } from "../../../shared/author.ts";
import { flushMicrotasks, saveGlobals, withFakeTimers } from "./room-timers.ts";
import { createFakeIndexedDB } from "../../../tests/helpers/fake-indexeddb.ts";

export type Timers = Parameters<Parameters<typeof withFakeTimers>[0]>[0];
export const idle = () => flushMicrotasks(120);

/** What `p` gave, or `fallback` while it waits (`failed` if it was refused). */
export async function settledOr<T, F>(p: Promise<T>, fallback: F, failed = fallback): Promise<T | F> {
  let val: T | F = fallback;
  void p.then((v) => (val = v)).catch(() => (val = failed));
  await idle();
  return val;
}
export const refused = (p: Promise<unknown>) => settledOr<unknown, boolean>(p, false, true).then((v) => v === true);
export const started = (c: Collab) => settledOr(c.ready(500), "not ready");
export const epochOf = async (c: Collab) => (await settledOr(c.hello, null))?.epoch;

export class FakeSocket {
  binaryType = "";
  bufferedAmount = 0;
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string | ArrayBuffer }) => void) | null = null;
  onclose: ((e: { code: number }) => void) | null = null;
  early?: (string | ArrayBuffer)[];
  sent: (Uint8Array | string)[] = [];
  /** How many of `sent` the room has taken. */
  read = 0;
  closedCount = 0;

  constructor(
    readonly url: string,
    public readyState: number = WebSocket.CONNECTING
  ) {}
  send(data: Uint8Array | string) {
    this.sent.push(typeof data == "string" ? data : new Uint8Array(data));
  }
  close() {
    this.closedCount++;
    this.closes(1000);
  }
  opens() {
    this.readyState = WebSocket.OPEN;
    this.onopen?.();
  }
  hears(data: string | ArrayBuffer) {
    this.onmessage?.({ data });
  }
  closes(code: number) {
    this.readyState = WebSocket.CLOSED;
    this.onclose?.({ code });
  }
}

/** The room's hello: a replica reads only which history it names. */
export const makeHello = (epoch: string) => ({ type: "hello", epoch }) as Hello;

const toBuf = (b: Uint8Array) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
export const frame = (type: number, write: (e: R.Encoder) => void = () => {}) => toBuf(R.roomMessage(type, write));
export const updateFrame = (u: Uint8Array) => frame(R.MSG_SYNC, (e) => R.writeUpdate(e, u));
export const awarenessFrame = (aw: R.Awareness) => frame(R.MSG_AWARENESS, (e) => e.writeBytes(R.encodeAwarenessUpdate(aw, [aw.clientID])));
/** Whether a frame that a tab sent is an edit. */
export const isUpdate = (m: Uint8Array | string) => typeof m != "string" && m[0] == R.MSG_SYNC && m[1] == 2;

export function change(a: string, b: string): ChangeSet {
  let from = 0,
    end = 0;
  while (from < a.length && a[from] == b[from]) from++;
  while (end < a.length - from && end < b.length - from && a[a.length - 1 - end] == b[b.length - 1 - end]) end++;
  return ChangeSet.of({ from, to: a.length - end, insert: b.slice(from, b.length - end) }, a.length);
}

export const PAGE = "index.html";
const person = (name: string): Author => ({ user: `u-${name.toLowerCase()}`, name, kind: "person", color: "#2563eb" });
export const [ADA, BOB, CAT] = ["Ada", "Bob", "Cat"].map(person);
export const BOT: Author = { ...ADA, name: "Ada, via their agent", kind: "agent", via: "their agent" };

/** The room as a tab's socket sees it (document/room/room.ts): one history, what its files hold, and another person. */
export class Room {
  gen = 0;
  doc!: DocSet;
  other!: DocSet;
  filed = new Map<number, number>();
  private texts: Record<string, string> = {};
  socks: FakeSocket[] = [];
  /** Who it knows is here; whose each transaction of a tab's was. */
  here = new Map<number, { user?: Author } | null>();
  by: (string | null)[] = [];

  constructor(texts: Record<string, string>) {
    this.begin(texts);
  }
  get epoch() {
    return `ep-${this.gen}`;
  }
  text(path = PAGE) {
    return textAt(this.doc, path)?.toString() ?? "";
  }
  /** A new history from the files' text: each socket of the one before is refused. */
  begin(texts = this.texts) {
    const before = this.socks.splice(0);
    this.gen++;
    const doc = (this.doc = new DocSet()),
      other = (this.other = new DocSet());
    roomInfo(doc).set("epoch", this.epoch);
    for (const [path, text] of Object.entries(texts)) putText(doc, path, new Y.Text(text));
    doc.tree.on("update", (u: Uint8Array, from: unknown) => {
      if (from != other.tree) Y.applyUpdate(other.tree, u, doc.tree);
      for (const ws of this.socks) if (ws != from) ws.hears(updateFrame(u));
    });
    doc.tree.on("afterTransaction", (tr: Y.Transaction) => {
      if (tr.origin instanceof FakeSocket) this.by.push(authorOf(doc.tree, tr)?.name ?? null);
    });
    Y.applyUpdate(other.tree, Y.encodeStateAsUpdate(doc.tree), doc.tree);
    other.tree.on("update", (u: Uint8Array, from: unknown) => {
      if (from != doc.tree) Y.applyUpdate(doc.tree, u, other.tree);
    });
    introduce(other.tree, BOB);
    this.store();
    for (const ws of before) ws.closes(4409);
  }
  /** The files hold all of the history now, and the room says so. */
  store() {
    this.filed = Y.decodeStateVector(Y.encodeStateVector(this.doc.tree));
    this.texts = Object.fromEntries(texts(this.doc).map(([path, t]) => [path, t.toString()]));
    for (const ws of this.socks) ws.hears(this.stored());
  }
  private stored() {
    return frame(R.MSG_STORED, (e) => R.writeVector(e, this.filed));
  }
  /** The answer to GET /api/start. */
  start() {
    return toBuf(encodeStart(makeHello(this.epoch), ["", Y.encodeStateAsUpdate(this.doc.tree)]));
  }
  /** A socket opens. One that names another history is closed (4409). */
  accept(ws: FakeSocket) {
    ws.opens();
    const held = new URL(ws.url).searchParams.get("epoch");
    if (held && held != this.epoch) return ws.closes(4409);
    this.socks.push(ws);
    const step1 = frame(R.MSG_SYNC, (e) => R.writeSyncStep1(e, this.doc.tree));
    for (const m of [JSON.stringify(makeHello(this.epoch)), JSON.stringify({ type: "joined" }), step1, this.stored()]) ws.hears(m);
    this.pump();
  }
  /** Takes what the tabs sent since. Whether there was any. */
  pump(): boolean {
    let any = false;
    for (const ws of this.socks) for (; ws.read < ws.sent.length; any = true) this.take(ws, ws.sent[ws.read++]);
    this.socks = this.socks.filter((ws) => ws.readyState == WebSocket.OPEN);
    return any;
  }
  private take(ws: FakeSocket, m: Uint8Array | string) {
    if (typeof m == "string") return m == PING ? ws.hears(PONG) : undefined;
    const d = new R.Decoder(m),
      type = d.readUint();
    if (type == R.MSG_SYNC) {
      const reply = new R.Encoder();
      reply.writeUint(R.MSG_SYNC);
      R.readSyncMessage(d, reply, this.doc.tree, ws);
      if (reply.length > 1) ws.hears(toBuf(reply.toBytes()));
    } else if (type == R.MSG_AWARENESS) {
      const u = new R.Decoder(d.readBytes());
      for (let n = u.readUint(); n > 0; n--) {
        const client = u.readUint();
        u.readUint();
        this.here.set(client, JSON.parse(u.readString()));
      }
    } else throw new Error("a frame that is not the room's");
  }
  /**
   * A file is made anew: replaced in one transaction, or deleted and made again (`two`). As in room.ts, a change that
   * only deletes has its name tag, so it moves a clock: a tab's base takes it when the files do, not before.
   */
  remake(text: string, two: boolean, path = PAGE) {
    if (two)
      this.other.transact(() => {
        dropFile(this.other, path);
        stamp(this.other.tree, BOB);
      });
    this.other.transact(() => void putText(this.other, path, new Y.Text(text)));
  }
  /** The other person makes a file's text `next`. */
  edit(next: string, path = PAGE) {
    const t = textAt(this.other, path)!;
    this.other.transact(() => {
      const { inserted, deleted } = applyChanges(t, change(t.toString(), next));
      if (deleted && !inserted) stamp(this.other.tree, BOB);
    });
  }
}

export function makeHost() {
  let win = new EventTarget();
  const intervals: { fn: () => void; ms: number; cleared: boolean }[] = [];
  const idb = createFakeIndexedDB();
  const host = {
    intervals,
    reloaded: 0,
    focus: true,
    fire: (type: string) => void win.dispatchEvent(new Event(type)),
    /** The page went: nothing of it hears the window any more. */
    clear: () => void (win = new EventTarget()),
    restore() {
      idb.resetKeptConnection();
      saved.restore();
    },
  };
  const addEventListener = (...a: Parameters<EventTarget["addEventListener"]>) => win.addEventListener(...a);
  const removeEventListener = (...a: Parameters<EventTarget["removeEventListener"]>) => win.removeEventListener(...a);
  const setInterval = (fn: () => void, ms: number) => intervals.push({ fn, ms, cleared: false });
  const clearInterval = (id: number) => {
    if (intervals[id - 1]) intervals[id - 1].cleared = true;
  };
  const document = { hidden: false, hasFocus: () => host.focus, addEventListener, removeEventListener };
  const setTimeout = (...args: Parameters<typeof globalThis.setTimeout>) => globalThis.setTimeout(...args);
  const globals = {
    window: { document, setTimeout, setInterval, addEventListener, removeEventListener },
    document,
    location: { reload: () => host.reloaded++ },
    addEventListener,
    removeEventListener,
    setInterval,
    clearInterval,
    indexedDB: idb.indexedDB,
  };
  const saved = saveGlobals(Object.keys(globals));
  for (const [k, v] of Object.entries(globals)) saved.set(k, v);
  return host;
}
export type Host = ReturnType<typeof makeHost>;

/**
 * A tab's replica on fake sockets. `log`: its statuses, each remote edit and a stale history, in order. `editor`: the
 * text an editor would hold (what it started from, with each change it was given).
 */
export function openTab(log: string[], opts: Partial<CollabOptions> = {}) {
  const t = {
    socks: [] as FakeSocket[],
    editor: "",
    events: [] as string[],
    by: [] as (string | null)[],
    files: [] as string[],
    presence: 0,
  };
  const c = new Collab({
    url: (q) => `wss://room.example.com/ws?${q}`,
    createSocket: (u) => {
      const ws = new FakeSocket(u);
      t.socks.push(ws);
      return ws as unknown as WebSocket;
    },
    onEvent: (m) => t.events.push(m.type),
    onRemote: (changes, by) => {
      // (Text came and went while the tab was away: no change for the editor.)
      if (changes.empty) return;
      t.by.push(by?.name ?? null);
      log.push("remote");
      t.editor = changes.apply(Text.of(t.editor.split("\n"))).toString();
    },
    onFiles: (paths) => t.files.push([...paths].sort().join("+")),
    onPresence: () => t.presence++,
    onStatus: (s) => log.push(s),
    onStale: () => log.push("stale"),
    ...opts,
  });
  return Object.assign(t, { c });
}
export type Tab = ReturnType<typeof openTab>;

/** The tab's text, if its editor agrees with its replica. */
export const agreed = (t: Tab) =>
  t.editor == t.c.current() && t.c.currentLength() == t.editor.length ? t.editor : `editor ${t.editor} ≠ replica ${t.c.current()}`;
