// The collab law's scripts (./room-collab.ts): fixed runs of one tab against the room, each with what it must give.
// What random sessions cannot reach is here: how the link ends, the calls at a reload, presence only once the replica
// says so, a start and a link of two histories, two tabs on one kept replica.

import { mock } from "bun:test";
import { ChangeSet } from "@codemirror/state";
import * as Y from "yjs";
import { MERGE_FELL_BACK } from "../../../contracts/room/socket.ts";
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
import { SLOW_MS } from "../../../page-runtime/room/replica-state.ts";
import { flushMicrotasks } from "./room-timers.ts";
import {
  Timers,
  idle,
  settledOr,
  refused,
  started,
  epochOf,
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
} from "./room-collab-room.ts";

export const MODES = [
  "sync",
  "paths",
  "standby",
  "presence-goes-with-the-link",
  "ends",
  "reload",
  "slow-new-history",
  "two-tabs",
  "offline-draft",
  "offline-draft-sync",
  "merge-throws",
] as const;
export type Script = { mode: (typeof MODES)[number] };

export const EXPECTED: Record<Script["mode"], unknown> = {
  sync: {
    hello: "ep-1",
    beforeReady: ["Ada", null, 0],
    text: "<p>Hello</p>",
    tag: "Ada",
    typed: ["<p>Hello!</p>", "<p>Hello</p>", 2, "<p>Hello</p>", "Ada", false],
    quiet: [0, 0],
    remote: ["<p>Hello world</p>", ["Bob"], 0],
    files: ["img.png+style.css", "new.css"],
    moved: ["moved.html", "<p>Hello world, moved</p>", "<p>Hello world, moved!</p>", "<p>Hello world, moved!</p>", "moved.html", 0, PAGE],
    replaced: "<p>Fresh</p>",
    deleted: ["", 0, 0],
    asked: "Ada",
    left: [true, true, true, true, true],
  },
  paths: {
    page1: "<p>One</p>",
    tags: [null, "Ada"],
    moved: [null, "<p>Two</p>", "two.html", true],
    noStart: true,
    waiting: [false, true],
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
  "presence-goes-with-the-link": { log: ["up", "up", "up"], open: [true, 1], closed: [false, 0], absent: 0, present: "Ada" },
  ends: { stale: ["up", "stale"], kept: ["waiting", "<p>Kept</p>"] },
  reload: {
    held: ["ep-1", true, true, true],
    merged: ["<p>Base</p>", "<p>Base+Held</p>", "<p>Base+Held</p>"],
    waited: [true, "waiting", true, "waiting", false],
    flushed: [true, "waiting", "waiting", true, false, false],
  },
  "slow-new-history": { slow: ["waiting", 0], log: ["up"], room: "<p>One two</p>", agreed: true },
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
    link = t.link,
    c = t.c;
  const me = c.doc.clientID,
    here = () => (room.pump(), room.here.get(me)),
    edits = () => link.sent.filter(isUpdate).length;
  // (The start's: the link is not open yet.)
  await idle();
  const hello = epochOf(c);
  room.accept(link);
  await idle();
  c.join(ADA, PAGE, {});
  // Before the first sync its presence is in the room; its name tag is not, and no file is announced.
  const beforeReady = [here()?.user?.name, authors(room.doc.tree).get(String(me))?.name ?? null, t.files.length];
  const text = (t.editor = await started(c));
  room.pump();
  const tag = authors(room.doc.tree).get(String(me))?.name;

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
  const quiet = [link.sent.length - (room.pump(), link.read), edits() - sent - 2];

  // The other person edits the page, another file (with a new asset), makes a file, makes the page anew, deletes it.
  const echo = link.sent.length;
  room.edit("<p>Hello world</p>");
  const remote = [agreed(t), [...t.by], link.sent.length - echo];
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
  link.hears(frame(R.MSG_QUERY_AWARENESS));
  const asked = here()?.user?.name;
  host.fire("pagehide");
  const left = [here() === null, c.awareness.getLocalState() === null];
  c.setCursor(null, null);
  c.present();
  left.push(here()?.user?.name == "Ada", (c.close(), here() === null));
  return {
    hello,
    beforeReady,
    text,
    tag,
    typed,
    quiet,
    remote,
    files: t.files.sort(),
    moved,
    replaced,
    deleted,
    asked,
    left: [...left, link.closed],
  };
}

async function paths(_host: Host, timers: Timers) {
  const room = new Room({ "one.html": "<p>One</p>", "two.html": "<p>Two</p>" });
  const a = openTab([]),
    c = a.c;
  await idle();
  room.accept(a.link);
  c.join(ADA, "one.html", null);
  const page1 = await started(c);
  const tag = () => (room.pump(), authors(room.doc.tree).get(String(c.doc.clientID))?.name ?? null);
  const tags = [tag(), (c.present(), tag())];
  c.setCursor(3, 5);
  const moved = [c.setPath("nope.html"), c.setPath("two.html"), c.pagePath, c.awareness.getLocalState()?.cursor === null];
  c.close();

  // A start that does not decode brings nothing: the first sync does. A page that the room has not is refused.
  const b = openTab([], { start: Promise.resolve(new Uint8Array([255, 255]).buffer) });
  await idle();
  room.accept(b.link);
  b.c.join(ADA, "missing.html", null);
  const noStart = await refused(b.c.ready(500));
  b.c.close();

  // No answer to its first sync (another's edit is none): the editor waits, an edit does nothing, ready gives up.
  const w = openTab([]);
  w.c.join(ADA, "one.html", null);
  w.c.push(change("", "x"));
  const down = w.c.connected;
  await idle();
  w.link.opens();
  w.link.hears(updateFrame(Y.encodeStateAsUpdate(room.doc.tree)));
  const ready = w.c.ready(250);
  await idle();
  timers.fireByDelay(250);
  const waiting = [down, await refused(ready)];
  w.c.close();
  return {
    page1,
    tags,
    moved,
    noStart,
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
      room.accept(t.link);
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

// The presence of everyone else goes with the link. A link that opens is told the tab's presence, unless it is absent.
async function presenceGoes() {
  const room = new Room({ [PAGE]: "<p>Here</p>" });
  const log: string[] = [],
    { c, link } = openTab(log);
  await idle();
  room.accept(link);
  await idle();
  c.join(ADA, PAGE, {});
  await started(c);
  const bob = new R.Awareness(new Y.Doc());
  bob.setLocalState({ user: BOB, active: 10, cursor: null });
  link.hears(awarenessFrame(bob));
  const open = [c.connected, c.others().length];
  c.absent();
  link.closes();
  const closed = [c.connected, c.others().length];
  link.opens();
  const absent = link.fresh.filter((m) => typeof m != "string" && m[0] == R.MSG_AWARENESS).length;
  c.present();
  link.closes();
  room.here.clear();
  room.accept(link);
  const present = room.here.get(c.doc.clientID)?.user?.name;
  c.close();
  return { log, open, closed, absent, present };
}

async function ends(host: Host) {
  // The room lost the history.
  const log: string[] = [],
    stale = openTab(log);
  stale.link.opens();
  stale.link.closes("stale");
  await idle();
  stale.c.close();
  // While the shell tries again, a page that loads with no room opens from what the browser kept. Once it tries no more
  // (the document was deleted, or is no longer theirs), the page stays closed.
  const room = new Room({ [PAGE]: "<p>Kept</p>" });
  const load = async (start: Promise<ArrayBuffer | null>) => {
    const t = openTab([], { keep: "ends", start });
    await idle();
    t.c.join(ADA, PAGE, null);
    return t;
  };
  const was = await load(Promise.resolve(room.start()));
  await started(was.c);
  host.fire("pagehide");
  await idle();
  was.c.close();
  const kept: unknown[] = [];
  for (const end of ["over", "again"] as const) {
    const t = await load(Promise.resolve(null));
    t.link.closes(end);
    kept.push(await settledOr(t.c.ready(500), "waiting"));
    t.c.close();
  }
  return { stale: log, kept };
}

async function reload(_host: Host, timers: Timers) {
  const room = new Room({ [PAGE]: "<p>Base</p>" });
  const open = async (answer: boolean) => {
    const t = openTab([]);
    if (answer) room.accept(t.link);
    await idle();
    room.pump();
    t.c.join(ADA, PAGE, {});
    if (answer) t.editor = await started(t.c);
    return t;
  };
  const now = (p: Promise<boolean>) => settledOr(p, "waiting");
  const t = await open(true),
    c = t.c;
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
  t.link.hears(updateFrame(Y.encodeStateAsUpdate(ahead.tree)));
  waited.push(await now(future), await now(late));
  timers.fireByDelay(300);
  waited.push(await now(late));

  // flushed: once the link is open and its first sync is done; false when that takes too long, or the page left.
  const spin = async (f: Promise<boolean>) => {
    for (let i = 0; i < 3; i++) {
      for (const delay of [50, 150]) if (timers.fireByDelay(delay)) await flushMicrotasks(4);
    }
    return now(f);
  };
  const flushed: unknown[] = [await spin(c.flushed())];
  const o = await open(false),
    opening = o.c.flushed();
  flushed.push(await spin(opening));
  o.link.opens();
  flushed.push(await spin(opening));
  room.accept(o.link);
  flushed.push(await spin(opening));
  o.link.closes();
  flushed.push(await now(o.c.flushed()));
  c.close();
  o.c.close();
  flushed.push(await now(c.flushed()));
  return { held, merged, waited, flushed };
}

// The page loads again at a room that lost its history and is slow to answer: what the browser kept is of the lost one.
// The editor waits for the room, and what was typed goes in as edits.
async function slowNewHistory(host: Host, timers: Timers) {
  const room = new Room({ [PAGE]: "<p>One</p>" });
  const was = openTab([], { keep: "doc", start: Promise.resolve(room.start()) });
  await idle();
  room.accept(was.link);
  was.c.join(ADA, PAGE, null);
  const text = await started(was.c);
  room.pump();
  was.link.closes();
  was.c.push(change(text, "<p>One two</p>"));
  host.fire("pagehide");
  await idle();
  host.clear();
  for (const e of timers.pending()) e.cleared = true;
  room.begin();
  const log: string[] = [],
    t = openTab(log, { keep: "doc", fresh: true });
  await idle();
  t.link.opens(room.epoch);
  t.c.join(ADA, PAGE, null);
  timers.fireByDelay(SLOW_MS);
  const slow = [await settledOr(t.c.ready(500), "waiting"), t.link.sent.filter(isUpdate).length];
  room.links.add(t.link);
  do await idle();
  while (room.pump());
  t.editor = await started(t.c);
  const out = { slow, log, room: room.text(), agreed: agreed(t) == room.text() };
  t.c.close();
  await idle();
  return out;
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
      room.accept(t.link);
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
  // The tab loses its link, and types. Meanwhile the new file gets a letter more, the edited file is deleted, and
  // the room writes its files.
  a.link.closes();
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
async function offlineDraftSync() {
  const room = new Room({ [PAGE]: "<p>East</p><p>Boots</p>" });
  const kept: string[] = [];
  const t = openTab([], { start: Promise.resolve(room.start()), onDraft: (_path, text) => kept.push(text) });
  await idle();
  const { link } = t;
  room.accept(link);
  t.c.join(ADA, PAGE, null);
  t.editor = await started(t.c);
  room.pump();
  const reconnect = () => {
    link.closes();
    room.pump();
    link.opens(room.epoch);
  };
  const ask = () => frame(R.MSG_SYNC, (e) => R.writeSyncStep1(e, room.doc.tree));
  const answer = () =>
    frame(R.MSG_SYNC, (e) => {
      e.writeUint(R.SYNC_STEP2);
      e.writeBytes(Y.encodeStateAsUpdate(room.doc.tree));
    });
  reconnect();
  room.edit("<p>East</p>");
  link.hears(ask());
  const type = (word: string, after: string) => {
    const next = t.editor.replace(after, after + word);
    t.c.push(change(t.editor, next));
    t.editor = next;
  };
  type(" creek", "Boots");
  const during = link.fresh.filter(isUpdate).length;
  link.hears(answer());
  type("!", "East");
  const after = link.fresh.filter(isUpdate).length;
  room.links.add(link);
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

  reconnect();
  link.hears(ask());
  reconnect();
  link.hears(answer());
  const unsolicited = link.fresh.filter((m) => typeof m !== "string" && m[0] === R.MSG_SYNC && m[1] === R.SYNC_STEP2).length;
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
      room.accept(t.link);
      await settle();
      t.c.join(ADA, PAGE, null);
      t.editor = await started(t.c);
      await settle();
      return t;
    };
    let t = await load();
    t.link.closes();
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
      room.accept(t.link);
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
    for (const m of t.link.sent) {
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
 * lines; the page says once that it did so, and tells the room once.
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
    room.accept(t.link);
    await settle();
    t.c.join(ADA, PAGE, null);
    t.editor = await started(t.c);
    await settle();
    return t;
  };
  const a = await load();
  // Off the network she joins the first two paragraphs and types a word; the room puts a paragraph in, and stores.
  a.link.closes();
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
    b.link.closes();
    room.accept(b.link);
    await settle();
    const told = b.link.sent.filter((m) => m === MERGE_FELL_BACK).length;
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
  "presence-goes-with-the-link": presenceGoes,
  ends,
  reload,
  "slow-new-history": slowNewHistory,
  "two-tabs": twoTabs,
  "offline-draft": offlineDraft,
  "offline-draft-sync": offlineDraftSync,
  "merge-throws": mergeThrows,
};
