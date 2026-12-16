// The collab law's scripts (./room-collab.ts): fixed runs of one tab against the room, each with what it must give.
// What random sessions cannot reach is here: the socket's phases and close codes, the calls at a reload, presence
// only once the replica says so, a start and a hello of two histories, two tabs on one kept replica.

import { mock } from "bun:test";
import { ChangeSet } from "@codemirror/state";
import * as Y from "yjs";
import { MERGE_FELL_BACK, PING, PONG } from "../../../contracts/room/socket.ts";
import * as R from "../../../contracts/room/yjs.ts";
import {
  DocSet,
  docsUpdate,
  authors,
  stateVector,
  dropFile,
  movePath,
  putAsset,
  putText,
  textAt,
  texts,
} from "../../../document/model/content.ts";
import { type CollabOptions, type EarlySocket } from "../../../page-runtime/room/collab.ts";
import { flushMicrotasks } from "./room-timers.ts";
import {
  Timers,
  idle,
  settledOr,
  refused,
  started,
  epochOf,
  FakeSocket,
  makeHello,
  frame,
  updateFrame,
  awarenessFrame,
  isUpdate,
  change,
  agreed,
  PAGE,
  ADA,
  BOB,
  Room,
  Host,
  openTab,
  Tab,
} from "./room-collab-room.ts";

export const MODES = [
  "sync",
  "paths",
  "standby",
  "ping",
  "ends",
  "reload",
  "stale-hello",
  "two-tabs",
  "offline-draft",
  "offline-draft-sync",
  "merge-throws",
] as const;
export type Script = { mode: (typeof MODES)[number] };

export const EXPECTED: Record<Script["mode"], unknown> = {
  sync: {
    hello: "ep-1",
    binary: "arraybuffer",
    beforeReady: ["Ada", null, 0],
    text: "<p>Hello</p>",
    tag: "Ada",
    events: ["hello", "joined", "ping-ev"],
    typed: ["<p>Hello!</p>", "<p>Hello</p>", 2, "<p>Hello</p>", "Ada", false],
    quiet: [0, 0],
    remote: ["<p>Hello world</p>", ["Bob"], 0],
    files: ["img.png+style.css", "new.css"],
    moved: ["moved.html", "<p>Hello world, moved</p>", "<p>Hello world, moved!</p>", "<p>Hello world, moved!</p>", "moved.html", 0, PAGE],
    replaced: "<p>Fresh</p>",
    deleted: ["", 0, 0],
    asked: "Ada",
    left: [true, true, true, true, 1],
  },
  paths: {
    early: [true, "ep-1", null],
    page1: "<p>One</p>",
    tags: [null, "Ada"],
    moved: [null, "<p>Two</p>", "two.html", true],
    closing: [1, 1, true],
    waiting: ["down", true],
  },
  // Never present, present before the first sync, present after it; each also with the replica absent at the end.
  standby: [
    [null, "nothing"],
    [null, null],
    ["Ada", "Ada"],
    ["Ada", null],
    ["Ada", "Ada"],
    ["Ada", null],
  ],
  ping: {
    log: ["up", "down", "up", "down", "up"],
    connecting: [0, false],
    answered: [1, true, 1],
    unanswered: [false, 0, 100],
    again: ["epoch=ep-1", 1, true],
    present: [0, "Ada"],
    offline: [false, 200],
  },
  ends: {
    gone: [true, "gone", ["gone"]],
    reload: [1, ["up", "down"]],
    stale: ["up", "down", "stale"],
    refused: [true, "down", [], 3],
    greeted: ["ep-1", 4],
    out: [1, 0, ["up", "down"]],
    outWaiting: [1, ["up", "down"]],
  },
  reload: {
    held: ["ep-1", true, true, true],
    merged: ["<p>Base</p>", "<p>Base+Held</p>", "<p>Base+Held</p>"],
    waited: [true, "waiting", true, "waiting", false],
    flushed: ["waiting", true, "waiting", "waiting", true, false, false],
  },
  "stale-hello": { log: ["up", "stale"], closed: 1, events: [] },
  "offline-draft": [
    ...Array.from({ length: 4 }, () => ["<p>East!</p>", "<p>East!</p>", [" for the creek."], false]),
    ["<p>East</p>", "<p>East</p>", ["<p>East!</p><p>Bring boots for the creek.</p>"], false],
  ],
  "offline-draft-sync": {
    during: 0,
    after: 1,
    placed: "<p>East!</p>",
    kept: [" creek"],
    unsolicited: 0,
    rechecked: 0,
    edges: ["a!bcd", "abc!d"],
    misplaced: [],
  },
  // The offline word is in the new history one time; the file that was deleted stays deleted, the new one is as the
  // new history has it.
  "two-tabs": { tabs: ["<p>one two</p>", "<p>one two</p>"], room: "<p>one two</p>", files: ["index.html", "new.html"], made: "n!" },
  // (By lines: her paragraphs with the room's between them; each word of both is there.)
  "merge-throws": { room: "<p>a b a b c a a</p>\n<p>R0x</p>\n<p>B0</p>\n", agreed: true, said: 1, told: 1 },
};

async function sync(host: Host) {
  const room = new Room({ [PAGE]: "<p>Hello</p>", "style.css": "body{}" });
  putAsset(room.doc, "old.png", "h0");
  const log: string[] = [],
    t = openTab(log, { start: Promise.resolve(room.start()) }),
    ws = t.socks[0],
    c = t.c;
  const me = c.doc.clientID,
    here = () => (room.pump(), room.here.get(me)),
    edits = () => ws.sent.filter(isUpdate).length;
  // (The start's hello: the socket has said nothing yet.)
  const hello = await epochOf(c);
  room.accept(ws);
  await idle();
  c.join(ADA, PAGE, {});
  // Before the first sync its presence is in the room; its name tag is not, and no file is announced.
  const beforeReady = [here()?.user?.name, authors(room.doc.tree).get(String(me))?.name ?? null, t.files.length];
  const text = (t.editor = await started(c));
  room.pump();
  const tag = authors(room.doc.tree).get(String(me))?.name;
  for (const m of ["not-json{", PONG, JSON.stringify({ type: "ping-ev" })]) ws.hears(m);

  const type = (next: string) => {
    c.push(change(t.editor, next));
    t.editor = next;
    room.pump();
    return agreed(t);
  };
  // A word in, a word out: two edits sent, the one that only deletes is its person's, none echoed.
  const sent = edits(),
    typed = [type("<p>Hello!</p>"), type("<p>Hello</p>"), edits() - sent, room.text(), room.by.at(-1), log.includes("remote")];
  c.push(ChangeSet.empty(t.editor.length));
  c.present({});
  const quiet = [ws.sent.length - (room.pump(), ws.read), edits() - sent - 2];

  // The other person edits the page, another file (with a new asset), makes a file, makes the page anew, deletes it.
  const echo = ws.sent.length;
  room.edit("<p>Hello world</p>");
  const remote = [agreed(t), [...t.by], ws.sent.length - echo];
  room.other.transact(() => {
    textAt(room.other, "style.css")!.insert(0, "/*x*/");
    putAsset(room.other, "img.png", "hash1");
  });
  putText(room.other, "new.css", new Y.Text("p{}"));
  // The other person renames the page and types in it: the tab stays on its file, where it is now, and hears of no
  // other file; what the tab types reaches the file there, and its caret is on the page's new path for the others.
  // Then the page moves again, and goes back: the tab hears of none of its own paths.
  const announced = t.files.length;
  const caret = c.awareness.getLocalState()?.cursor;
  c.setCursor(1, 1);
  room.other.transact(() => void movePath(room.other, PAGE, "moved.html"));
  room.edit("<p>Hello world, moved</p>", "moved.html");
  const moved: unknown[] = [
    c.path,
    agreed(t),
    type("<p>Hello world, moved!</p>"),
    textAt(room.doc, "moved.html")?.toString(),
    c.awareness.getLocalState()?.cursor?.path,
  ];
  room.other.transact(() => void movePath(room.other, "moved.html", "third.html"));
  room.other.transact(() => void movePath(room.other, "third.html", PAGE));
  moved.push(t.files.length - announced, c.path);
  if (!caret) c.setCursor(null, null);
  putText(room.other, PAGE, new Y.Text("<p>Fresh</p>"));
  const replaced = agreed(t),
    told = t.by.length;
  dropFile(room.other, PAGE);
  const deleted = [c.current(), c.currentLength(), t.by.length - told];

  room.here.delete(me);
  ws.hears(frame(R.MSG_QUERY_AWARENESS));
  const asked = here()?.user?.name;
  host.fire("pagehide");
  const left = [here() === null, c.awareness.getLocalState() === null];
  c.setCursor(null, null);
  c.present();
  left.push(here()?.user?.name == "Ada", (c.close(), here() === null));
  return {
    hello,
    binary: ws.binaryType,
    beforeReady,
    text,
    tag,
    events: t.events,
    typed,
    quiet,
    remote,
    files: t.files.sort(),
    moved,
    replaced,
    deleted,
    asked,
    left: [...left, ws.closedCount],
  };
}

async function paths(_host: Host, timers: Timers) {
  const room = new Room({ "one.html": "<p>One</p>", "two.html": "<p>Two</p>" });
  const early = new FakeSocket("wss://early.example.com/ws", WebSocket.OPEN);
  early.early = [JSON.stringify(makeHello("ep-1"))];
  const a = openTab([], { early: early as unknown as EarlySocket }),
    c = a.c;
  const adopted = a.socks.length == 0 && c.connected;
  await idle();
  room.socks.push(early);
  room.pump();
  c.join(ADA, "one.html", null);
  const who = c.awareness.getLocalState()?.user ?? null;
  const page1 = await started(c);
  const tag = () => (room.pump(), authors(room.doc.tree).get(String(c.doc.clientID))?.name ?? null);
  const tags = [tag(), (c.present(), tag())];
  c.setCursor(3, 5);
  const moved = [c.setPath("nope.html"), c.setPath("two.html"), c.pagePath, c.awareness.getLocalState()?.cursor === null];
  c.close();

  // An early socket that is closing is closed, and another opens; a start that does not decode brings nothing.
  const closing = new FakeSocket("wss://early.example.com/ws", WebSocket.CLOSING);
  const b = openTab([], { early: closing as unknown as EarlySocket, start: Promise.resolve(new Uint8Array([255, 255]).buffer) });
  await idle();
  room.accept(b.socks[0]);
  b.c.join(ADA, "missing.html", null);
  const missing = await refused(b.c.ready(500));
  b.c.close();

  // No answer to its first sync (another's edit is none): the editor waits, an edit does nothing, ready gives up.
  const w = openTab([]);
  w.c.join(ADA, "one.html", null);
  w.c.push(change("", "x"));
  const down = w.c.status;
  await idle();
  w.socks[0].opens();
  w.socks[0].hears(updateFrame(Y.encodeStateAsUpdate(room.doc.tree)));
  const ready = w.c.ready(250);
  await idle();
  timers.fireByDelay(250);
  const waiting = [down, await refused(ready)];
  w.c.close();
  return {
    early: [adopted, await epochOf(c), who],
    page1,
    tags,
    moved,
    closing: [closing.closedCount, b.socks.length, missing],
    waiting,
  };
}

// A replica is in the room for the others (its presence there, its name tag in the document) only once it says so:
// never (the editor stands by), before its first sync, or after it. Leaving says so, also for one that never came.
async function standby() {
  const out: unknown[] = [];
  for (const when of ["never", "before", "after"])
    for (const leaves of [false, true]) {
      const room = new Room({ [PAGE]: "<p>Hello</p>" }),
        t = openTab([], { start: Promise.resolve(room.start()) }),
        me = t.c.doc.clientID;
      t.c.join(ADA, PAGE, null);
      if (when == "before") t.c.present({ tab: 1 });
      await idle();
      room.accept(t.socks[0]);
      await started(t.c);
      if (when == "after") t.c.present({ tab: 1 });
      if (leaves) t.c.absent();
      room.pump();
      const heard = room.here.has(me) ? (room.here.get(me)?.user?.name ?? null) : "nothing";
      out.push([authors(room.doc.tree).get(String(me))?.name ?? null, heard]);
      t.c.close();
    }
  return out;
}

async function ping(host: Host, timers: Timers) {
  const room = new Room({ [PAGE]: "<p>Ping</p>" });
  const log: string[] = [],
    t = openTab(log),
    c = t.c,
    ws0 = t.socks[0];
  const pings = (ws: FakeSocket) => ws.sent.filter((m) => m == PING).length;
  const ping = () => host.intervals.find((e) => !e.cleared && e.ms == 15_000)!.fn();
  const wait = (delay: number) => timers.pending().find((e) => e.delay == delay)?.delay ?? -1;
  // The browser loses its network while the socket is on its way: the socket is left to fail by itself.
  host.fire("offline");
  const connecting = [ws0.closedCount, ws0.url.includes("epoch")];
  room.accept(ws0);
  await idle();
  room.pump();
  c.join(ADA, PAGE, {});
  await started(c);
  const bob = new R.Awareness(new Y.Doc());
  bob.setLocalState({ user: BOB, active: 10, cursor: null });
  ws0.hears(awarenessFrame(bob));

  ping();
  room.pump();
  timers.fireByDelay(8_000);
  const answered = [pings(ws0), c.connected, (timers.fireByDelay(8_000), pings(ws0))];
  // No answer: the socket is given up, the others' presence goes with it, and the next one opens after 0.1 s.
  c.absent();
  ping();
  timers.fireByDelay(8_000);
  const unanswered = [c.connected, c.others().length, wait(100)];
  timers.fireByDelay(100);
  const ws1 = t.socks[1];
  ws1.opens();
  // (A room that says nothing yet is asked too, not given up.)
  ping();
  const again = [/epoch=[^&]*/.exec(ws1.url)?.[0], pings(ws1), c.connected];
  // A socket that opens is told the tab's presence, unless the tab is absent.
  const told = ws1.sent.filter((m) => typeof m != "string" && m[0] == R.MSG_AWARENESS).length;
  c.present();
  room.here.clear();
  host.fire("offline");
  const offline = [c.connected, wait(200)];
  timers.fireByDelay(200);
  room.accept(t.socks[2]);
  const present = [told, room.here.get(c.doc.clientID)?.user?.name];
  c.close();
  return { log, connecting, answered, unanswered, again, present, offline };
}

async function ends(host: Host, timers: Timers) {
  const mk = (opts?: Partial<CollabOptions>) => {
    const log: string[] = [];
    return Object.assign(openTab(log, opts), { log });
  };
  // 4404: the document was deleted.
  const gone = mk();
  gone.socks[0].closes(4404);
  const goneOut = [await refused(gone.c.hello), gone.c.status, gone.log];
  // 4403: no longer theirs: the page loads again.
  const reload = mk();
  reload.socks[0].opens();
  reload.socks[0].closes(4403);
  // 4409: a stale history.
  const stale = mk();
  stale.socks[0].opens();
  stale.socks[0].closes(4409);
  await idle();
  // Never in: refused on the third failure. One that had a hello keeps trying.
  const fail = async (t: Tab, greet: boolean) => {
    for (let i = 0; i < 3; i++) {
      if (greet && !i) t.socks[i].opens();
      if (greet && !i) t.socks[i].hears(JSON.stringify(makeHello("ep-1")));
      t.socks[i].closes(1006);
      timers.fireNext();
    }
    return epochOf(t.c);
  };
  const never = mk(),
    greeted = mk();
  await fail(never, false);
  const refusedOut = [await refused(never.c.hello), never.c.status, never.log, never.socks.length];
  const greetedOut = [await fail(greeted, true), greeted.socks.length];
  // Signed out: the open socket stays until it closes, no other is tried; one that waits for its try ends.
  const out = mk();
  out.socks[0].opens();
  out.c.signedOut();
  out.socks[0].closes(1006);
  await idle();
  const outOut = [out.socks.length, timers.pending().length, out.log];
  const waits = mk();
  waits.socks[0].opens();
  waits.socks[0].closes(1006);
  waits.c.signedOut();
  timers.fireNext();
  await idle();
  for (const t of [gone, reload, stale, never, greeted, out, waits]) t.c.close();
  return {
    gone: goneOut,
    reload: [host.reloaded, reload.log],
    stale: stale.log,
    refused: refusedOut,
    greeted: greetedOut,
    out: outOut,
    outWaiting: [waits.socks.length, waits.log],
  };
}

async function reload(_host: Host, timers: Timers) {
  const room = new Room({ [PAGE]: "<p>Base</p>" });
  const open = async (answer: boolean) => {
    const t = openTab([]);
    if (answer) room.accept(t.socks[0]);
    await idle();
    room.pump();
    t.c.join(ADA, PAGE, {});
    if (answer) t.editor = await started(t.c);
    return t;
  };
  const now = (p: Promise<boolean>) => settledOr(p, "waiting");
  const t = await open(true),
    c = t.c,
    ws = t.socks[0];
  // What the page holds goes to the next one, unless it is too big: its size in base64 against the limit.
  const size = (docsUpdate(c.doc).length * 4) / 3;
  const held = [c.held()?.epoch, c.held(1) === null, c.held(size) !== null, c.held(size - 1) === null];
  const was = new DocSet();
  Y.applyUpdate(was.tree, Y.encodeStateAsUpdate(room.doc.tree));
  textAt(was, PAGE)!.insert(7, "+Held");
  const update = Buffer.from(docsUpdate(was)).toString("base64");
  // Of another history, not an update at all, or nothing: ignored. Of this one: merged, and the room has it too.
  c.merge({ epoch: "wrong", update });
  c.merge({ epoch: "ep-1", update: "!!!not-base64!!!" });
  c.merge(undefined);
  const merged = [agreed(t), (c.merge({ epoch: "ep-1", update }), agreed(t)), (room.pump(), room.text())];

  // waitFor: at once for what it has; when the edit comes, not at another one; false when the time is up.
  const ahead = new DocSet(),
    never = new DocSet();
  Y.applyUpdate(ahead.tree, Y.encodeStateAsUpdate(c.doc.tree));
  textAt(ahead, PAGE)!.insert(0, " ");
  never.tree.getText("x").insert(0, "z");
  const future = c.waitFor(stateVector(ahead), 500),
    late = c.waitFor(stateVector(never), 300);
  const waited: unknown[] = [await settledOr(c.waitFor(c.vector(), 100), false), await now(future)];
  ws.hears(updateFrame(Y.encodeStateAsUpdate(ahead.tree)));
  waited.push(await now(future), await now(late));
  timers.fireByDelay(300);
  waited.push(await now(late));

  // flushed: waits while the socket's buffer has bytes, while a socket opens, until its first sync; false with no socket.
  const spin = async (f: Promise<boolean>) => {
    for (let i = 0; i < 3; i++) {
      for (const delay of [50, 150]) if (timers.fireByDelay(delay)) await flushMicrotasks(4);
    }
    return now(f);
  };
  ws.bufferedAmount = 10;
  const up = c.flushed(),
    flushed: unknown[] = [await spin(up)];
  ws.bufferedAmount = 0;
  flushed.push(await spin(up));
  const o = await open(false),
    opening = o.c.flushed();
  flushed.push(await spin(opening));
  o.socks[0].opens();
  flushed.push(await spin(opening));
  room.accept(o.socks[0]);
  flushed.push(await spin(opening));
  ws.bufferedAmount = 10;
  const stuck = c.flushed();
  for (let i = 0; i < 60; i++) if (timers.fireByDelay(50)) await flushMicrotasks(4);
  flushed.push(await now(stuck));
  c.close();
  o.c.close();
  flushed.push(await now(c.flushed()));
  return { held, merged, waited, flushed };
}

// The start is of one history, and the socket's hello of another (the room lost its own in between): never merged.
async function staleHello() {
  const room = new Room({ [PAGE]: "<p>X</p>" });
  const log: string[] = [],
    t = openTab(log, { start: Promise.resolve(room.start()) });
  await idle();
  t.socks[0].opens();
  t.socks[0].hears(JSON.stringify(makeHello("ep-other")));
  await idle();
  t.c.close();
  return { log, closed: t.socks[0].closedCount, events: t.events };
}

// Two tabs of one browser load on a new history at the same time: each has read what the browser kept of the lost
// one before either start answers. The first to start takes it (so its edits go in one time); the other finds it
// taken. A kept file that has no base, or that the new history lacks, is left as the new history has it.
async function twoTabs(host: Host, timers: Timers) {
  const room = new Room({ [PAGE]: "<p>one</p>", "gone.html": "x" });
  const settle = async () => {
    do await idle();
    while (room.pump());
  };
  /** A tab that has read what the browser kept, and whose start has not answered yet. */
  const load = async () => {
    let give = (_: ArrayBuffer) => {};
    const t = openTab([], { keep: "doc", start: new Promise<ArrayBuffer>((r) => (give = r)) });
    await idle();
    const start = async () => {
      give(room.start());
      await idle();
      room.accept(t.socks[0]);
      await settle();
      t.c.join(ADA, PAGE, null);
      t.editor = await started(t.c);
      await settle();
    };
    return Object.assign(t, { start });
  };
  const a = await load();
  await a.start();
  // The other person makes a file and edits another: the tab hears both, and the files hold neither yet.
  putText(room.other, "new.html", new Y.Text("n"));
  room.edit("x!", "gone.html");
  await settle();
  // The tab loses its socket, and types. Meanwhile the new file gets a letter more, the edited file is deleted, and
  // the room writes its files.
  a.socks[0].closes(1006);
  a.c.push(change(a.editor, "<p>one two</p>"));
  room.edit("n!", "new.html");
  dropFile(room.other, "gone.html");
  room.store();
  // The page goes, and the room loses its history.
  host.fire("pagehide");
  await idle();
  host.clear();
  for (const e of timers.pending()) e.cleared = true;
  room.begin();
  const tabs = [await load(), await load()];
  for (const t of tabs) await t.start();
  const out = { tabs: tabs.map(agreed), room: room.text(), files: texts(room.doc).map(([p]) => p), made: room.text("new.html") };
  // (What the tabs write as they close is written before this browser's next run.)
  for (const t of tabs) t.c.close();
  await idle();
  return out;
}

const EDITS = "../../../page-runtime/room/offline-edits.ts";

// Split the exchange so the author can type one word after the vector and one after
// the deletions. A second exchange loses the connection before the deletions arrive.
async function offlineDraftSync(_host: Host, timers: Timers) {
  const room = new Room({ [PAGE]: "<p>East</p><p>Boots</p>" });
  const kept: string[] = [];
  const t = openTab([], { start: Promise.resolve(room.start()), onDraft: (_path, text) => kept.push(text) });
  await idle();
  room.accept(t.socks[0]);
  t.c.join(ADA, PAGE, null);
  t.editor = await started(t.c);
  room.pump();
  const reconnect = (wait: number) => {
    t.socks.at(-1)!.closes(1006);
    timers.fireByDelay(wait);
    const next = t.socks.at(-1)!;
    next.opens();
    next.hears(JSON.stringify(makeHello(room.epoch)));
    return next;
  };
  const ask = () => frame(R.MSG_SYNC, (e) => R.writeSyncStep1(e, room.doc.tree));
  const answer = () =>
    frame(R.MSG_SYNC, (e) => {
      e.writeUint(R.SYNC_STEP2);
      e.writeBytes(Y.encodeStateAsUpdate(room.doc.tree));
    });
  const ws = reconnect(100);
  room.edit("<p>East</p>");
  ws.hears(ask());
  const type = (word: string, after: string) => {
    const next = t.editor.replace(after, after + word);
    t.c.push(change(t.editor, next));
    t.editor = next;
  };
  type(" creek", "Boots");
  const during = ws.sent.filter(isUpdate).length;
  ws.hears(answer());
  type("!", "East");
  const after = ws.sent.filter(isUpdate).length;
  room.socks.push(ws);
  room.pump();
  const placed = room.text();

  // The room already has this snapshot. Do not reconstruct and scan another copy
  // of a potentially very large document to look for unseen words.
  const edits = { ...(await import(EDITS)) };
  let rechecked = 0;
  mock.module(EDITS, () => ({
    ...edits,
    separateDrafts() {
      rechecked++;
    },
  }));
  try {
    t.c.merge(t.c.held()!);
  } finally {
    mock.module(EDITS, () => edits);
  }

  const interrupted = reconnect(100);
  interrupted.hears(ask());
  const next = reconnect(200);
  next.hears(answer());
  const unsolicited = next.sent.filter((m) => typeof m !== "string" && m[0] === R.MSG_SYNC && m[1] === R.SYNC_STEP2).length;
  t.c.close();
  const misplaced: string[] = [];
  const edges = ["a!bcd", "abc!d"].map((ours) =>
    edits.survivingEdits(PAGE, "abcd", "ad", ours, (_path: string, text: string) => misplaced.push(text))
  );
  return { during, after, placed, kept, unsolicited, rechecked, edges, misplaced };
}

/** The paragraph disappears while this editor is away. Reconnect, reopen or lose the room's history.
 * Only the unrelated edit may reach the room, including in intermediate updates. */
async function offlineDraft(host: Host, timers: Timers) {
  const out: unknown[] = [];
  for (const how of ["reconnect", "reopen", "reset", "held", "uncertain"]) {
    const room = new Room({ [PAGE]: "<p>East</p><p>Bring boots</p>" });
    const drafts: string[] = [];
    const settle = async () => {
      do await idle();
      while (room.pump());
    };
    const close = async () => {
      host.fire("pagehide");
      await idle();
      host.clear();
      for (const e of timers.pending()) e.cleared = true;
    };
    const load = async () => {
      const t = openTab([], {
        ...(how === "held" ? {} : { keep: how }),
        start: Promise.resolve(room.start()),
        onDraft: (_path: string, text: string) => drafts.push(text),
      });
      await idle();
      room.accept(t.socks[0]);
      await settle();
      t.c.join(ADA, PAGE, null);
      t.editor = await started(t.c);
      await settle();
      return t;
    };
    let t = await load();
    host.fire("offline");
    room.pump();
    const ours = "<p>East!</p><p>Bring boots for the creek.</p>";
    const east = t.editor.replace("East", "East!");
    t.c.push(change(t.editor, east));
    t.c.push(change(east, ours));
    t.editor = ours;
    room.edit("<p>East</p>");
    room.store();
    const held = how === "held" ? t.c.held() : null;
    if (how !== "reconnect") await close();
    if (how === "reset" || how === "uncertain") room.begin();
    let seen = false;
    room.doc.tree.on("update", () => {
      seen ||= room.text().includes("creek");
    });
    if (how === "reconnect") {
      const retry = timers.pending().find((e) => [100, 200, 400, 800, 1600, 2500].includes(e.delay));
      if (retry) timers.fireByDelay(retry.delay);
      room.accept(t.socks.at(-1)!);
    } else if (how === "uncertain") {
      // The old history has been claimed when comparing the edits fails. Keep a private
      // copy of all the words and publish none, even the independent edit after East.
      const edits = { ...(await import(EDITS)) };
      mock.module(EDITS, () => ({
        ...edits,
        survivingEdits() {
          throw new RangeError("cannot compare histories");
        },
      }));
      try {
        t = await load();
      } finally {
        mock.module(EDITS, () => edits);
      }
    } else t = await load();
    if (held) t.c.merge(held);
    await settle();
    for (const socket of t.socks)
      for (const m of socket.sent) {
        if (typeof m !== "string" && new TextDecoder().decode(m).includes("creek")) seen = true;
      }
    out.push([room.text(), t.c.current(), drafts, seen]);
    await close();
  }
  return out;
}

/**
 * The room lost its history while the tab was away, and the merge of what the tab kept (adopt) throws: put in for
 * this script (mock.module), so the safety net stays held whatever the real merge does (main's threw on paragraphs
 * joined by both, as these texts are). The tab's word goes in all the same, with the room's, by a plain merge by
 * lines; the page says once that it did so, and its socket tells the room once.
 */
async function mergeThrows(host: Host, timers: Timers) {
  const room = new Room({ [PAGE]: "<p>a b a b</p>\n<p>c a a</p>\n<p>b</p>\n" });
  const settle = async () => {
    do await idle();
    while (room.pump());
  };
  const load = async () => {
    const t = openTab([], { keep: "doc", start: Promise.resolve(room.start()) });
    await idle();
    room.accept(t.socks[0]);
    await settle();
    t.c.join(ADA, PAGE, null);
    t.editor = await started(t.c);
    await settle();
    return t;
  };
  const a = await load();
  // Off the network she joins the first two paragraphs and types a word; the room puts a paragraph in, and stores.
  a.socks[0].closes(1006);
  a.c.push(change(a.editor, "<p>a b a b c a a</p>\n<p>B0</p>\n"));
  room.edit("<p>a b a b</p>\n<p>R0x</p>\n<p>c a a</p>\n<p>b</p>\n");
  room.store();
  host.fire("pagehide");
  await idle();
  host.clear();
  for (const e of timers.pending()) e.cleared = true;
  room.begin();
  let said = 0;
  const { error } = console;
  console.error = () => void said++;
  const merge = { ...(await import(MERGE)) };
  mock.module(MERGE, () => ({
    ...merge,
    rebaseOnce: () => {
      throw new RangeError("a merge that throws, put in by the law");
    },
  }));
  try {
    const b = await load();
    // (A reconnect tells it no second time.)
    b.socks.at(-1)!.closes(1006);
    for (const e of timers.pending()) timers.fireByDelay(e.delay);
    await idle();
    if (b.socks.at(-1)!.readyState == WebSocket.CONNECTING) room.accept(b.socks.at(-1)!);
    await settle();
    const told = b.socks.flatMap((ws) => ws.sent).filter((m) => m === MERGE_FELL_BACK).length;
    const out = { room: room.text(), agreed: agreed(b) == room.text(), said, told };
    b.c.close();
    await idle();
    return out;
  } finally {
    mock.module(MERGE, () => merge);
    console.error = error;
  }
}
/** The merge, as collab.ts imports it. */
const MERGE = "../../../document/model/merge.ts";

export const SCRIPTS: Record<Script["mode"], (host: Host, timers: Timers) => Promise<unknown>> = {
  sync,
  paths,
  standby,
  ping,
  ends,
  reload,
  "stale-hello": staleHello,
  "two-tabs": twoTabs,
  "offline-draft": offlineDraft,
  "offline-draft-sync": offlineDraftSync,
  "merge-throws": mergeThrows,
};
