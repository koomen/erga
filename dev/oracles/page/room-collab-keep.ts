// Erga Oracle: a word a tab deleted never comes back when the room loses its history (`page-runtime/room/collab.ts`,
// the base of adopt). It holds the fixes of two bugs that brought a deleted word back:
//   - A delete-only adopt went into the base before the files held it: its update named no clock, so the base took it
//     at once. A second loss of the history then made the deleted word come back.
//   - A tab that heard its history was stale never wrote the base that waited (stale() let go of its keeper first).
//     The next adopt worked against an older base, and a word the tab deleted after the files had it came back.
//
// One tab edits alone, its socket up; the room stores its files, the typing pauses, or the room loses its history (the
// tab then loads again from what it kept, as frame.ts does). With one writer the room's text is always the tab's.
//
// Survivors (on the lines of the two fixes, 7 of 14 caught; the rest of collab.ts is page.room-collab's):
//   - A stamp for an adopt that changed nothing, or that also inserted (3): it names the same person again.
//   - adopt's guards (3): each file here has a base and a text, and a text the same as its base gives no change.
//   - The origin's name "kept" (1): no one reads it.

import { ChangeSet, Text } from "@codemirror/state";
import { Arbitrary, Schema } from "effect";
import * as Y from "yjs";
import type { Hello } from "../../../contracts/http/document.ts";
import { encodeStart } from "../../../contracts/room/socket.ts";
import * as R from "../../../contracts/room/yjs.ts";
import { files, roomInfo } from "../../../document/model/content.ts";
import { Collab } from "../../../page-runtime/room/collab.ts";
import type { Author } from "../../../shared/author.ts";
import { defineOracle, differs, type Observation, pass } from "../index.ts";
import { flushMicrotasks, saveGlobals, withFakeTimers } from "./room-helpers.ts";
import { createFakeIndexedDB } from "./room-kept.ts";

type Timers = Parameters<Parameters<typeof withFakeTimers>[0]>[0];
const idle = () => flushMicrotasks(120);
const PAGE = "index.html";
const FIRST = "<p>one two three</p>";
const ADA: Author = { user: "u-ada", name: "Ada", kind: "person", color: "#2563eb" };

const toBuf = (b: Uint8Array) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
const frame = (type: number, write: (e: R.Encoder) => void) => toBuf(R.roomMessage(type, write));
const hello = (epoch: string) => ({ type: "hello", epoch }) as Hello;

class FakeSocket {
  binaryType = "";
  bufferedAmount = 0;
  readyState: number = WebSocket.CONNECTING;
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string | ArrayBuffer }) => void) | null = null;
  onclose: ((e: { code: number }) => void) | null = null;
  sent: (Uint8Array | string)[] = [];
  read = 0;
  constructor(readonly url: string) {}
  send(data: Uint8Array | string) {
    this.sent.push(typeof data == "string" ? data : new Uint8Array(data));
  }
  close() {
    this.closes(1000);
  }
  hears(data: string | ArrayBuffer) {
    this.onmessage?.({ data });
  }
  closes(code: number) {
    this.readyState = WebSocket.CLOSED;
    this.onclose?.({ code });
  }
}

/** The room (document/room/room.ts) as one tab's socket sees it: a history, and what its files hold. */
class Room {
  gen = 0;
  doc!: Y.Doc;
  socks: FakeSocket[] = [];
  private filed = new Map<number, number>();
  private stored = FIRST;
  constructor() {
    this.begin();
  }
  get epoch() {
    return `ep-${this.gen}`;
  }
  text() {
    return files(this.doc).get(PAGE)?.toString() ?? "";
  }
  /** A new history from the files' text: the sockets on the one before are refused (4409). */
  begin() {
    const before = this.socks.splice(0);
    this.gen++;
    const doc = (this.doc = new Y.Doc());
    roomInfo(doc).set("epoch", this.epoch);
    files(doc).set(PAGE, new Y.Text(this.stored));
    doc.on("update", (u: Uint8Array, from: unknown) => {
      for (const ws of this.socks) if (ws != from) ws.hears(frame(R.MSG_SYNC, (e) => R.writeUpdate(e, u)));
    });
    this.store();
    for (const ws of before) ws.closes(4409);
  }
  /** The files hold all of the history now, and the room says so. */
  store() {
    this.filed = Y.decodeStateVector(Y.encodeStateVector(this.doc));
    this.stored = this.text();
    for (const ws of this.socks) ws.hears(frame(R.MSG_STORED, (e) => R.writeVector(e, this.filed)));
  }
  start() {
    return toBuf(encodeStart(hello(this.epoch), Y.encodeStateAsUpdate(this.doc)));
  }
  accept(ws: FakeSocket) {
    ws.readyState = WebSocket.OPEN;
    ws.onopen?.();
    const held = new URL(ws.url).searchParams.get("epoch");
    if (held && held != this.epoch) return ws.closes(4409);
    this.socks.push(ws);
    ws.hears(JSON.stringify(hello(this.epoch)));
    ws.hears(frame(R.MSG_SYNC, (e) => R.writeSyncStep1(e, this.doc)));
    ws.hears(frame(R.MSG_STORED, (e) => R.writeVector(e, this.filed)));
  }
  /** Takes what the tabs sent since. Whether there was any. */
  pump(): boolean {
    let any = false;
    for (const ws of this.socks)
      for (; ws.read < ws.sent.length; any = true) {
        const m = ws.sent[ws.read++];
        if (typeof m == "string") continue;
        const d = new R.Decoder(m);
        if (d.readUint() != R.MSG_SYNC) continue;
        const reply = new R.Encoder();
        reply.writeUint(R.MSG_SYNC);
        R.readSyncMessage(d, reply, this.doc, ws);
        if (reply.length > 1) ws.hears(toBuf(reply.toBytes()));
      }
    return any;
  }
}

/** The window a page's script sees: its events, and this browser's IndexedDB (which outlives a page). */
function makeHost() {
  let win = new EventTarget();
  const idb = createFakeIndexedDB();
  const on = (...a: Parameters<EventTarget["addEventListener"]>) => win.addEventListener(...a);
  const off = (...a: Parameters<EventTarget["removeEventListener"]>) => win.removeEventListener(...a);
  const document = { hidden: false, hasFocus: () => true, addEventListener: on, removeEventListener: off };
  const timeout = (...a: Parameters<typeof globalThis.setTimeout>) => globalThis.setTimeout(...a);
  const globals = {
    window: { document, setTimeout: timeout, setInterval: () => 0, addEventListener: on, removeEventListener: off },
    document,
    location: { reload: () => {} },
    addEventListener: on,
    removeEventListener: off,
    setInterval: () => 0,
    clearInterval: () => {},
    indexedDB: idb.indexedDB,
  };
  const saved = saveGlobals(Object.keys(globals));
  for (const [k, v] of Object.entries(globals)) saved.set(k, v);
  return {
    /** The page goes: what it does at pagehide, and then nothing of it hears the window. */
    leave: () => {
      win.dispatchEvent(new Event("pagehide"));
      win = new EventTarget();
    },
    restore() {
      idb.resetKeptConnection();
      saved.restore();
    },
  };
}

const OpSchema = Schema.Union([
  Schema.Struct({ op: Schema.Literals(["cut", "type"]), at: Schema.Literals([0, 1, 2, 3]) }),
  // store: the room writes its files. pause: the typing pauses (the tab writes its base). reset: the room loses its history.
  Schema.Struct({ op: Schema.Literals(["store", "pause", "reset"]) }),
]);
const KeepSchema = Schema.Struct({ ops: Schema.Array(OpSchema).check(Schema.isMaxLength(10)) });
type Keep = typeof KeepSchema.Type;
type Op = Keep["ops"][number];

/** The page after the tab cuts or types a word. */
function editPage(text: string, op: Op, i: number): string {
  if (op.op != "cut" && op.op != "type") return text;
  const words = text.slice(3, -4).split(" ").filter(Boolean),
    k = op.at % (words.length + 1);
  if (op.op == "cut" && k == words.length) return text;
  words.splice(k, op.op == "cut" ? 1 : 0, ...(op.op == "type" ? [`w${i}`] : []));
  return `<p>${words.join(" ")}</p>`;
}

function change(a: string, b: string): ChangeSet {
  let from = 0,
    end = 0;
  while (from < a.length && a[from] == b[from]) from++;
  while (end < a.length - from && end < b.length - from && a[a.length - 1 - end] == b[b.length - 1 - end]) end++;
  return ChangeSet.of({ from, to: a.length - end, insert: b.slice(from, b.length - end) }, a.length);
}

/** After each step: the room's text and the tab's. One writer: both are the tab's last text. */
function model(h: Keep) {
  let text = FIRST;
  return h.ops.map((o, i) => {
    text = editPage(text, o, i);
    return [text, text];
  });
}

async function drive(h: Keep, timers: Timers, host: ReturnType<typeof makeHost>) {
  const room = new Room();
  let c: Collab | null = null,
    editor = "",
    stale = false;
  const settle = async () => {
    do await idle();
    while (room.pump());
  };
  const pause = async () => {
    while (timers.fireByDelay(1000)) await idle();
  };
  /** The page loads: the one before goes, and a new replica starts from the room and what this browser kept. */
  const boot = async () => {
    if (c) {
      host.leave();
      await idle();
      for (const e of timers.pending()) e.cleared = true;
    }
    stale = false;
    const socks: FakeSocket[] = [];
    c = new Collab({
      url: (q) => `wss://room.example.com/ws?${q}`,
      createSocket: (u) => {
        const ws = new FakeSocket(u);
        socks.push(ws);
        return ws as unknown as WebSocket;
      },
      start: Promise.resolve(room.start()),
      keep: "doc",
      onEvent: () => {},
      onRemote: (changes) => (editor = changes.apply(Text.of(editor.split("\n"))).toString()),
      onFiles: () => {},
      onPresence: () => {},
      onStatus: () => {},
      onStale: () => (stale = true),
    });
    c.join(ADA, PAGE, null);
    await idle();
    room.accept(socks[0]);
    await settle();
    editor = await c.ready(500);
    c.present({});
    await settle();
  };
  await boot();
  const out: unknown[] = [];
  for (const [i, o] of h.ops.entries()) {
    const next = editPage(editor, o, i);
    if (next != editor) {
      c!.push(change(editor, next));
      editor = next;
    } else if (o.op == "store") room.store();
    else if (o.op == "pause") await pause();
    else if (o.op == "reset") room.begin();
    await settle();
    // (A stale history: the page loads again, as frame.ts does in edit mode.)
    if (stale) await boot();
    out.push([room.text(), editor]);
  }
  // (The page goes, and what it writes is written before this browser's next run.)
  c!.close();
  await idle();
  return out;
}

const obsOf = (trace: readonly Observation[], checkpoint: string) => trace.find((o) => o.checkpoint === checkpoint)?.value;
const LAW = "room-collab-keep-deleted-stays-deleted";

defineOracle<Keep>({
  id: "page.room-collab-keep",
  owns: ["page-runtime/room/collab.ts"],
  law: {
    id: LAW,
    statement:
      "With one tab editing, its replica kept, the room's text after any run of edits, stores, pauses and losses of the room's history is the tab's last text: a word the tab deleted never comes back.",
    authority: "page-runtime/room/collab.ts",
  },
  arbitrary: Arbitrary.schema(KeepSchema),
  states: ["deleted-twice-reset", "stale-before-pause"],
  histories: {
    fixedSeeds: [0, 1],
    runs: 30,
    fixed: [
      {
        // The tab cuts a word, the room loses its history two times before it stores.
        name: "delete-only-adopt-then-reset",
        enters: ["deleted-twice-reset"],
        history: { ops: [{ op: "cut", at: 0 }, { op: "reset" }, { op: "reset" }] },
      },
      {
        // The files hold a word the tab typed; the tab cuts it; the room loses its history before the typing pauses.
        name: "stale-writes-the-waiting-base",
        enters: ["stale-before-pause"],
        history: { ops: [{ op: "type", at: 3 }, { op: "store" }, { op: "cut", at: 3 }, { op: "reset" }] },
      },
    ],
  },
  model: (h) => model(h),
  reached: (h) => {
    const s = new Set<string>();
    const ops = h.ops.map((o) => o.op).join(" ");
    if (ops.includes("cut reset reset")) s.add("deleted-twice-reset");
    if (/store cut reset/.test(ops)) s.add("stale-before-pause");
    return s;
  },
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(h, observe) {
        const host = makeHost();
        try {
          observe("out", await withFakeTimers((timers) => drive(h, timers, host)));
        } finally {
          host.restore();
        }
      },
    },
  ],
  check: (_h, trace, exp) => differs(LAW, "out", obsOf(trace, "out"), exp, "a word the tab deleted came back") ?? pass,
  determinism: true,
});
