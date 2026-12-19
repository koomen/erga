// A document whose object sleeps while its tabs stay connected
// (document/room/participants.ts, as worker/objects/document.ts uses it with the
// WebSocket hibernation API): the document closes when nothing happens,
// presence still passes between tabs, and the next edit opens it again from
// its journal, even in a new object that remembers nothing, with every tab
// joined to it.

import * as Effect from "effect/Effect";
import { expect, jest, spyOn, test } from "bun:test";
import type { Participant } from "../../../document/room/room";
import { IDLE_MS, type ShellPresence } from "../../../document/room/participants";
import * as Y from "yjs";
import { Awareness, OUTDATED_MS, Encoder, Decoder, applyAwarenessUpdate, encodeAwarenessUpdate } from "../../../contracts/room/yjs";
import { KEYS } from "../../../document/store/storage";
import { DocSet, authorOf, authors, idAt, introduce, textAt } from "../../../document/model/content";
import { colorFor, type Author } from "../../../shared/author";
import { applyStart, decodeStart, wholeStart } from "../../../contracts/room/socket";
import { Directory } from "../../../server/directory/index.ts";
import { until } from "../../helpers/until";
import type { AgentSettings } from "../../../agents/models";
import { memory } from "../../helpers/memory-sql";
import { FakeTab, World } from "../../helpers/room-world";

async function made(settings?: () => Promise<AgentSettings>, closeIdleMs?: number) {
  const dir = new Directory(memory(), { admins: ["ada"] });
  await dir.add({ id: "sleep123", owner: "ada", title: "Sleepy", created: Date.now(), expires: null });
  const w = new World(dir, settings, closeIdleMs);
  await Effect.runPromise(
    w.document.create("ada", "sleep123", { "index.html": "<p>Hi</p>", "notes.html": "<p>Notes</p>" }, "index.html", { expires: null })
  );
  return w;
}

const awareness = (bytes: number[]) => {
  const e = new Encoder();
  e.writeUint(1);
  e.writeBytes(new Uint8Array(bytes));
  return e.toBytes();
};

const presenceIn = (tab: FakeTab) =>
  ([...tab.events].reverse().find((e) => (e as { type: string }).type == "presence") as { list: ShellPresence[] }).list;
const agentIn = (tab: FakeTab) => presenceIn(tab).find((p) => p.user.kind == "agent");

// The socket adapter fails as the room announces the call, before its body runs.
async function failedStart(w: World, p: Participant, turn: string | null) {
  const sockets = spyOn(w.sockets, Symbol.iterator).mockImplementationOnce(() => {
    throw new Error("no socket list");
  });
  try {
    await expect(w.tabs.during(p, { turn, activity: "reading", changes: false }, async () => {})).rejects.toThrow("no socket list");
  } finally {
    sockets.mockRestore();
  }
}

test("a failed announcement on the first call of a turn still marks the turn for Undo", async () => {
  const w = await made(undefined, 0);
  await w.connectShell();
  const p = w.tabs.of({ id: "ada", name: "Ada" }, "their agent", true);
  await failedStart(w, p, "next");
  await w.tabs.during(p, { turn: "next", activity: "editing", changes: true }, async () => w.tabs.edited(p, "index.html", 4));
  w.tabs.done(p);
  expect(w.tabs.undoable("ada").turn?.files).toEqual(["index.html"]);
});

test("an outside agent's failed start leaves no call running after an overlapping edit finishes", async () => {
  const w = await made(undefined, 0);
  const tab = await w.connectShell();
  const p = w.tabs.of({ id: "ada", name: "Ada" }, "a shared agent (Ink)", true);
  const check = { turn: null, activity: "reading", changes: false };
  jest.useFakeTimers();
  try {
    await w.tabs.during(p, { ...check, activity: "editing", changes: true }, async () => {
      w.tabs.edited(p, "index.html", 4);
      await failedStart(w, p, null);
      jest.advanceTimersByTime(IDLE_MS + 1);
      expect(agentIn(tab)).toMatchObject({ busy: true, cursorPath: "index.html" });
    });
    // One last check restarts the wait. Crossing the first deadline must not end this one.
    jest.advanceTimersByTime(1);
    await w.tabs.during(p, check, async () => {});
    jest.advanceTimersByTime(IDLE_MS - 1);
    expect(agentIn(tab)).toMatchObject({ busy: true, cursorPath: "index.html" });
    jest.advanceTimersByTime(1);
    expect(w.tabs.working()).toBe(false);
    expect(agentIn(tab)).toMatchObject({ busy: false, activity: null, cursorPath: "index.html" });
  } finally {
    jest.useRealTimers();
  }
});

test.each(["join", "renewal", "read"])("an agent's idle deadline passes before the timer runs: %s", async (next) => {
  const w = await made(undefined, 0);
  const tab = await w.connectShell();
  const p = w.tabs.of({ id: "ada", name: "Ada" }, "a shared agent (Pen)", true);
  if (next == "renewal") jest.useFakeTimers();
  try {
    await w.tabs.during(p, { turn: null, activity: "editing", changes: true }, async () => w.tabs.edited(p, "index.html", 4));
    // Idle keeps the avatar badge. A new call must not light up the last edit again.
    const clock = spyOn(Date, "now").mockReturnValue(Date.now() + OUTDATED_MS);
    try {
      if (next == "join") expect(agentIn(await w.connectShell())).toMatchObject({ busy: false, cursorPath: "index.html" });
      else if (next == "renewal") jest.advanceTimersByTime(OUTDATED_MS / 10);
      else await w.tabs.during(p, { turn: null, activity: "reading", changes: false }, async () => {});
      expect(agentIn(tab)).toMatchObject({ busy: next == "read", cursorPath: next == "read" ? null : "index.html" });
    } finally {
      clock.mockRestore();
    }
  } finally {
    if (next == "renewal") jest.useRealTimers();
  }
});

test("idle, the document closes and tabs stay; presence passes between them without opening it; an edit wakes it, in a new object too", async () => {
  const w = await made();
  const a = await w.connect(),
    b = await w.connect();
  const events = await w.connect(true);
  expect(a.text()).toBe("<p>Hi</p>");
  a.type(3, "one ");
  await w.settle();
  expect(b.text()).toBe("<p>one Hi</p>");
  // Each tab now holds this history: it's kept with its socket.
  expect(a.tab.epoch).toBeTruthy();
  // An editor's tab hears first who it is and what the document holds.
  expect(events.events[0]).toMatchObject({
    type: "hello",
    info: { userId: "ada", path: "index.html" },
    tree: { entries: [{ path: "index.html" }, { path: "notes.html" }] },
  });
  // Its hello names the room's history, which the tab's start (GET /api/start) must be of.
  expect((events.events[0] as { epoch: string }).epoch).toBe(a.tab.epoch!);
  // The start of a tab on index.html: the same hello, the tree and that page's text, in one answer. (Each other text
  // opens as the tab uses it: page-runtime/room/collab.ts.)
  const started = await Effect.runPromise(
    w.document.handle(
      new Request("http://doc/api/start?page=index.html", {
        headers: { "x-erga-person": JSON.stringify({ id: "ada", name: "Ada" }), "x-erga-who": JSON.stringify({ login: "ada" }) },
      })
    )
  );
  const { hello, parts } = decodeStart<{ type: string; epoch: string }>(new Uint8Array(await started.arrayBuffer()));
  expect(hello).toMatchObject({ type: "hello", epoch: a.tab.epoch! });
  const fresh = new DocSet();
  applyStart(fresh, parts);
  expect(textAt(fresh, "index.html")?.toString()).toBe("<p>one Hi</p>");
  expect([idAt(fresh, "notes.html") != null, textAt(fresh, "notes.html")]).toEqual([true, undefined]);

  // Nothing happens: a version is cut, then the document closes. The tabs stay connected.
  await until(() => !w.document.isOpen());
  expect(a.closed).toBeNull();
  expect(b.closed).toBeNull();

  // Presence while closed goes straight to the other tabs, and opens nothing. It has the name of its socket, whatever
  // the tab says.
  const says = (state: object) => {
    const here = new Encoder();
    here.writeUint(1);
    here.writeUint(7);
    here.writeUint(1);
    here.writeString(JSON.stringify(state));
    return awareness([...here.toBytes()]);
  };
  w.deliver(a, says({ user: { name: "Someone else" }, cursor: null }));
  await w.settle();
  expect(b.presence.at(-1)).toEqual(says({ user: { user: "ada", name: "Ada", color: colorFor("ada"), kind: "person" }, cursor: null }));
  expect(w.document.isOpen()).toBe(false);
  // Bytes that are no presence close their own socket, as when the document is open, and reach no other tab.
  const hostile = await w.connect();
  await until(() => !w.document.isOpen());
  const before = b.presence.length;
  w.deliver(hostile, awareness([5, 1, 2]));
  await w.settle();
  expect([hostile.closed, b.presence.length, w.document.isOpen()]).toEqual([4400, before, false]);
  // A message for every tab reaches the event channels while it's closed.
  w.tabs.tellAll({ type: "publishing" });
  expect(events.events).toContainEqual({ type: "publishing" });

  // The object sleeps and wakes with nothing in memory: a new one, on the same storage and sockets.
  w.boot();
  b.type(3, "two ");
  await w.settle();
  // B's edit reached the reopened room, and A (joined as it opened) got it. (Idle for 60 ms, it is closed again.)
  expect(a.text()).toBe("<p>two one Hi</p>");
  // And A's edits flow the other way, through the new object.
  a.type(0, "<!-- a -->");
  await w.settle();
  expect(b.text()).toBe("<!-- a --><p>two one Hi</p>");
  // The new object's events reach the event channel joined as it opened.
  w.tabs.tellAll({ type: "site" });
  expect(events.events).toContainEqual({ type: "site" });
  // Written: the file, through the reopened room.
  const page = async () => new TextDecoder().decode((await w.storage.get<Uint8Array>("files/index.html"))!);
  await until(async () => (await page()) == "<!-- a --><p>two one Hi</p>");
});

test("marking replies seen refreshes only the reader's tabs", async () => {
  const w = await made();
  const bo = { id: "bo", name: "Bo" };
  const a = await w.connect(),
    b = await w.connect(false, bo),
    other = await w.connect(false, bo);
  a.tab.comments = b.tab.comments = other.tab.comments = true;
  w.tabs.commentsChanged("bo");
  expect([a, b, other].map((t) => t.events.some((e) => (e as { type?: string }).type == "comments"))).toEqual([false, true, true]);
});

test("a tab whose sign-in has ended hears nothing more and says nothing more: it leaves the room and closes with 4401, awake and as the document wakes; a tab with no end, or one to come, stays", async () => {
  const real = Date.now;
  let ahead = 0;
  const clock = spyOn(Date, "now").mockImplementation(() => real() + ahead);
  try {
    const DAY = 24 * 3_600_000;
    const w = await made();
    const bo = { id: "bo", name: "Bo" };
    const a = await w.connect();
    const aShell = await w.connectShell();
    // Bo's sign-in ends in a day: his tab and its shell; and a tab of his from a sign-in that ends in three.
    const b = await w.connect(false, bo, Date.now() + DAY);
    const bShell = await w.connectShell(bo, { ends: Date.now() + DAY });
    const later = await w.connect(false, bo, Date.now() + 3 * DAY);
    const heard = (t: typeof a, type: string) => t.events.filter((e) => (e as { type?: string }).type == type).length;
    // Before its end, a tab is as any other.
    a.type(3, "one ");
    b.type(b.text()!.length, "<p>Bo</p>");
    w.tabs.tellAll({ type: "news" });
    await w.settle();
    expect([b.text(), a.text(), heard(bShell, "news"), b.closed, bShell.closed]).toEqual([
      "<p>one Hi</p><p>Bo</p>",
      "<p>one Hi</p><p>Bo</p>",
      1,
      null,
      null,
    ]);
    // Two days on: the next edit of another reaches the tabs whose sign-in goes on, and not his. His tab and its shell close.
    ahead = 2 * DAY;
    a.type(3, "two ");
    w.tabs.tellAll({ type: "news" });
    w.tabs.tell("bo", { type: "yours" });
    w.tabs.commentsChanged();
    await w.settle();
    expect([a.text(), later.text(), b.text()]).toEqual([
      "<p>two one Hi</p><p>Bo</p>",
      "<p>two one Hi</p><p>Bo</p>",
      "<p>one Hi</p><p>Bo</p>",
    ]);
    expect([b.closed, bShell.closed, a.closed, aShell.closed, later.closed]).toEqual([4401, 4401, null, null, null]);
    expect([heard(bShell, "news"), heard(bShell, "yours"), heard(aShell, "news")]).toEqual([1, 0, 2]);
    // What a tab types after its end reaches no one.
    const c = await w.connect(false, bo, Date.now() + DAY);
    ahead = 4 * DAY;
    c.type(0, "late ");
    await w.settle();
    expect([c.closed, a.text()]).toEqual([4401, "<p>two one Hi</p><p>Bo</p>"]);
    // A tab that sleeps through its end: the document closes, and as it wakes the tab joins no room.
    const d = await w.connect(false, bo, Date.now() + DAY);
    const dShell = await w.connectShell(bo, { ends: Date.now() + DAY });
    await until(() => !w.document.isOpen());
    ahead = 6 * DAY;
    w.boot();
    a.type(3, "three ");
    await w.settle();
    await until(() => d.closed != null && dShell.closed != null);
    expect([a.text(), d.text(), d.closed, dShell.closed, a.closed]).toEqual([
      "<p>three two one Hi</p><p>Bo</p>",
      "<p>two one Hi</p><p>Bo</p>",
      4401,
      4401,
      null,
    ]);
  } finally {
    clock.mockRestore();
  }
});

test("an agent's connection that only listens hears nothing more once its token has ended, and closes as a revoked one's; a renewed token keeps it open, awake and after a sleep, until its new end", async () => {
  const real = Date.now;
  let ahead = 0;
  const clock = spyOn(Date, "now").mockImplementation(() => real() + ahead);
  try {
    const DAY = 24 * 3_600_000;
    const w = await made();
    const bo = { id: "bo", name: "Bo" };
    const start = Date.now();
    // Two agents of Bo listen, each with a token that ends in a day.
    w.tokens.set("bo g-ends", start + DAY).set("bo g-renewed", start + DAY);
    const agent = (grant: string) => w.connectShell(bo, { who: { login: "Bo" }, ends: start + DAY, grant });
    const ended = await agent("g-ends");
    const renewed = await agent("g-renewed");
    const news = (t: typeof ended) => t.events.flatMap((e) => ((e as { n?: number }).n != null ? [(e as { n: number }).n] : []));
    w.tabs.tellAll({ type: "news", n: 1 });
    await w.settle();
    expect([news(ended), news(renewed), w.asked]).toEqual([[1], [1], 0]);
    // Bo approves one agent again: its token ends in three days now. Two days on, the room asks the server one time
    // for each: the renewed one hears all that came meanwhile, in order; the other hears none of it, and closes.
    w.tokens.set("bo g-renewed", start + 3 * DAY);
    ahead = 2 * DAY;
    w.tabs.tellAll({ type: "news", n: 2 });
    w.tabs.tellAll({ type: "site", n: 3 });
    await w.settle();
    w.tabs.tellAll({ type: "news", n: 4 });
    await w.settle();
    expect([news(ended), ended.closed, news(renewed), renewed.closed, renewed.tab.ends, w.asked]).toEqual([
      [1],
      4403,
      [1, 2, 3, 4],
      null,
      start + 3 * DAY,
      2,
    ]);
    // The object sleeps and wakes with nothing in memory: the new end is kept with the socket, and nothing is asked.
    await until(() => !w.document.isOpen());
    w.boot();
    w.tabs.tellAll({ type: "news", n: 5 });
    await w.settle();
    expect([news(renewed), renewed.closed, w.asked]).toEqual([[1, 2, 3, 4, 5], null, 2]);
    // At its new end the token is over: the connection hears nothing more, and closes.
    ahead = 3 * DAY;
    w.tabs.tellAll({ type: "news", n: 6 });
    await w.settle();
    expect([news(renewed), renewed.closed, w.asked]).toEqual([[1, 2, 3, 4, 5], 4403, 3]);
  } finally {
    clock.mockRestore();
  }
});

test("a tab holding another history (the document's was lost) is closed as the document opens again, never merged", async () => {
  const w = await made();
  const a = await w.connect(),
    b = await w.connect();
  await until(() => !w.document.isOpen());
  w.boot();
  // As if B's history were another epoch's.
  b.tab = { ...b.tab, epoch: "another-epoch" };
  a.type(3, "x");
  await w.settle();
  expect(b.closed).toBe(4409);
  expect(a.closed).toBeNull();
  expect(a.text()).toBe("<p>xHi</p>");
});

test("a viewer's page on a closed document opens nothing: it hears the version kept, and each change once someone edits", async () => {
  const w = await made();
  // What viewers see is kept with the document's files, as after any view of it.
  const got = await Effect.runPromise(w.document.viewed());
  expect(got?.ver).toBeTruthy();
  const ver = got!.ver;
  // A new object, with nothing in memory: the reader's page connects.
  w.boot();
  const reader = await w.watch();
  expect(w.document.isOpen()).toBe(false);
  expect(reader.events).toEqual([{ type: "view", ver, ...(got!.digests ? { digests: got!.digests } : {}) }]);
  // Someone starts to edit: the room opens, the reader's page joins it and hears the new version.
  const a = await w.connect();
  a.type(3, "new ");
  await w.settle();
  const heard = (tab: FakeTab) => tab.events.some((e) => (e as { type: string }).type == "view" && (e as { ver: string }).ver != ver);
  await until(() => heard(reader));
  // On an open document, a viewer's page joins at once.
  const second = await w.watch();
  await until(() => heard(second));
  // No such document: no socket.
  const none = new World(w.dir);
  expect(
    await Effect.runPromise(
      none.tabs.watch({ id: "x", readOnly: true, epoch: null, person: { id: "bo", name: "Bo" }, events: true, watch: true }, () => {
        throw new Error("accepted");
      })
    )
  ).toBeNull();
});

test("truncated, corrupt and unknown Yjs messages: the room keeps its text, and edits still flow", async () => {
  const w = await made();
  const a = await w.connect();
  const text = a.text();
  const msg = (...parts: ((e: Encoder) => void)[]) => {
    const e = new Encoder();
    for (const p of parts) p(e);
    return e.toBytes();
  };
  const bad: Uint8Array[] = [
    msg((e) => e.writeUint(0)), // sync, nothing else
    msg(
      (e) => e.writeUint(0),
      (e) => e.writeUint(2)
    ), // update, no payload
    msg(
      (e) => e.writeUint(0),
      (e) => e.writeUint(2),
      (e) => e.writeBytes(new Uint8Array([1, 1, 200, 3, 0, 9, 9, 9]))
    ), // corrupt update
    msg(
      (e) => e.writeUint(0),
      (e) => e.writeUint(1),
      (e) => e.writeBytes(new Uint8Array([255, 255, 255, 255, 15]))
    ), // corrupt step 2
    msg(
      (e) => e.writeUint(1),
      (e) => e.writeBytes(new Uint8Array([5, 1, 2]))
    ), // corrupt awareness
    msg((e) => e.writeUint(99)), // unknown type
    msg(
      (e) => e.writeUint(0),
      (e) => e.writeUint(7)
    ), // unknown sync step
  ];
  // Each from a socket of its own, as a hostile client sends it; then a text frame that isn't binary.
  const raws: FakeTab[] = [];
  // A message the room can't read closes its own socket (4400: malformed), and no other. A corrupt update or step 2 is
  // dropped, and one of a type the room doesn't know is passed over: those sockets stay.
  const CLOSED = [4400, 4400, null, null, 4400, null, 4400];
  // (An update that Yjs can't read is logged where it is dropped: contracts/room/yjs.ts.)
  const logged = spyOn(console, "error").mockImplementation(() => {});
  try {
    for (const m of bad) {
      const raw = await w.connect();
      w.deliver(raw, m);
      await w.settle();
      raws.push(raw);
    }
    // (A socket's close can come after its message is taken, when the room was still opening for it: on a busy
    // machine the list read at once had a null where the close came a moment later.)
    await until(() => CLOSED.every((code, i) => code == null || raws[i].closed == code));
    await w.settle();
    expect(logged.mock.calls.map((c) => c[0])).toEqual(Array(2).fill("Caught error while handling a Yjs update"));
  } finally {
    logged.mockRestore();
  }
  const raw = await w.connect();
  await Effect.runPromise(w.tabs.message(raw, "a text frame, not binary"));
  expect(raw.closed).toBeNull();
  expect(raws.map((r) => r.closed)).toEqual(CLOSED);
  expect(a.closed).toBeNull();
  // The room holds the text from before, and still carries an edit between two newcomers. (Not a check that it is
  // open now: idle for 60 ms, this document closes, and on a busy machine it had.)
  const x = await w.connect(),
    y = await w.connect();
  expect(x.text()).toBe(text);
  x.type(3, "ALIVE ");
  await w.settle();
  expect(y.text()).toBe("<p>ALIVE Hi</p>");
  expect(a.text()).toBe("<p>ALIVE Hi</p>");
});

test("the server names each edit from its socket: a tab that writes another user's name gets its own", async () => {
  const w = await made();
  const versions = async () => (await Effect.runPromise(w.document.versionsState()))!;
  const bo = await w.connect(false, { id: "bo", name: "Bo" });
  // Bo's tab says that it is Ada: a tab writes its own entry of the authors map.
  introduce(bo.doc.tree, { user: "ada", name: "Ada", color: "#2f6fec", kind: "person" });
  bo.type(3, "forged ");
  await w.settle();
  await until(async () => (await versions()).total == 2);
  expect((await versions()).current.authors).toEqual(["bo"]);
  // A delete that the tab does not stamp has Bo's name too.
  textAt(bo.doc, "index.html")!.delete(3, 7);
  await w.settle();
  await until(async () => (await versions()).total == 3);
  expect((await versions()).current.authors).toEqual(["bo"]);
});

test("the server names each tab's presence and name tag from its socket: a tab that says it is another user shows as itself", async () => {
  // The document stays open: the room names the tabs here. (Closed, the tabs' relay does: the first test.)
  const w = await made(undefined, 60_000);
  const ada = await w.connect();
  const bo = await w.connect(false, { id: "bo", name: "Bo" });
  const forged: Author = { user: "ada", name: "Ada", color: colorFor("ada"), kind: "person" };
  const real: Author = { user: "bo", name: "Bo", color: colorFor("bo"), kind: "person" };
  // An honest tab's name tag is right already: the room writes nothing.
  const others = () => [...Y.decodeStateVector(Y.encodeStateVector(ada.doc.tree))].filter(([client]) => client != ada.doc.clientID);
  const was = others();
  introduce(ada.doc.tree, forged);
  ada.type(3, "Ada ");
  await w.settle();
  expect(others()).toEqual(was);
  expect(bo.text()).toBe("<p>Ada Hi</p>");

  // Bo's tab says in its presence that it is Ada: the others see Bo, with Bo's colour.
  const aw = new Awareness(bo.doc.tree);
  const present = (n: number) => {
    aw.setLocalState({ user: forged, cursor: null, n });
    w.deliver(bo, awareness([...encodeAwarenessUpdate(aw, [bo.doc.clientID])]));
  };
  /** Bo's presence as a tab heard it last. */
  const heard = (tab: FakeTab) => {
    const all = new Awareness(new Y.Doc());
    for (const m of tab.presence.splice(0)) applyAwarenessUpdate(all, new Decoder(m.subarray(1)).readBytes(), null);
    const state = all.getStates().get(bo.doc.clientID);
    all.destroy();
    return state;
  };
  present(1);
  await w.settle();
  expect(heard(ada)).toEqual({ user: real, cursor: null, n: 1 });

  // Its name tag says Ada too: the mark on its edit, as Ada's tab shows it, has Bo's name, and so has the tag after.
  const marks: (string | undefined)[] = [];
  textAt(ada.doc, "index.html")!.observe((_e, tr) => marks.push(authorOf(tr.doc, tr)?.name));
  introduce(bo.doc.tree, forged);
  bo.type(3, "forged ");
  await w.settle();
  expect(ada.text()).toBe("<p>forged Ada Hi</p>");
  expect(marks).toEqual(["Bo"]);
  expect(authors(ada.doc.tree).get(String(bo.doc.clientID))).toEqual(real);
  // Bo's own tab hears what the room made of its tag.
  expect(authors(bo.doc.tree).get(String(bo.doc.clientID))).toEqual(real);
  // It can't write Ada's tag, nor take it away.
  authors(bo.doc.tree).set(String(ada.doc.clientID), { ...forged, name: "Nobody" });
  await w.settle();
  expect(authors(ada.doc.tree).get(String(ada.doc.clientID))).toEqual(forged);
  authors(bo.doc.tree).delete(String(ada.doc.clientID));
  await w.settle();
  expect(authors(ada.doc.tree).get(String(ada.doc.clientID))).toEqual(forged);
  expect(authors(bo.doc.tree).get(String(ada.doc.clientID))).toEqual(forged);
  // Nor can its presence speak for Ada's tab: Ada's caret stays hers.
  const adas = new Awareness(ada.doc.tree);
  adas.setLocalState({ user: forged, cursor: null });
  w.deliver(ada, awareness([...encodeAwarenessUpdate(adas, [ada.doc.clientID])]));
  await w.settle();
  const fake = new Encoder();
  fake.writeUint(1);
  fake.writeUint(ada.doc.clientID);
  fake.writeUint(99);
  fake.writeString(JSON.stringify({ user: forged, cursor: { path: "index.html" } }));
  const before = bo.presence.length;
  w.deliver(bo, awareness([...fake.toBytes()]));
  await w.settle();
  const third = await w.connect(false, { id: "cy", name: "Cy" });
  const known = new Awareness(new Y.Doc());
  for (const m of third.presence) applyAwarenessUpdate(known, new Decoder(m.subarray(1)).readBytes(), null);
  expect(known.getStates().get(ada.doc.clientID)).toEqual({ user: forged, cursor: null });
  known.destroy();
  expect(bo.presence.length).toBe(before);

  aw.destroy();
  adas.destroy();
});

test("a shell tab (?shell=1) gets zero binary Yjs frames, receives hello, JSON presence, events, and survives hibernation", async () => {
  const dir = new Directory(memory(), { admins: ["ada"] });
  await dir.add({ id: "shell123", owner: "ada", title: "Shell Doc", created: Date.now(), expires: null });
  const w = new World(dir);
  await Effect.runPromise(
    w.document.create(
      "ada",
      "shell123",
      {
        "index.html": '<!doctype html><link rel="stylesheet" href="style.css"><p>Hi</p>',
        "plain.html": '<!doctype html><a href="https://example.com">External</a><p>Plain</p>',
      },
      "index.html",
      { expires: null }
    )
  );
  const shell = await w.connectShell({ id: "ada", name: "Ada" }, { who: { login: "ada" } });
  const a = await w.connect(false, { id: "ada", name: "Ada" });
  const bo = await w.connect(false, { id: "bo", name: "Bo" });

  // Hello arrives with relative-link metadata on pages, and zero binary frames ever hit the shell socket.
  await until(() => shell.events.some((e) => (e as { type?: string }).type == "hello"));
  const hello = shell.events.find((e) => (e as { type?: string }).type == "hello") as {
    type: string;
    tree: { entries: { path: string; relative?: boolean }[] };
  };
  expect(hello.tree.entries.find((e) => e.path == "index.html")?.relative).toBe(true);
  expect(hello.tree.entries.find((e) => e.path == "plain.html")?.relative).toBe(false);
  expect(shell.binary).toEqual([]);

  // Edits from full Yjs tabs do not send binary frames to the shell tab.
  a.type(a.text()!.indexOf("Hi"), "hello ");
  await w.settle();
  expect(bo.text()).toContain("hello Hi");
  expect(shell.binary).toEqual([]);

  // Awareness updates on the room broadcast plain JSON presence snapshots to the shell tab.
  const boAw = new Awareness(bo.doc.tree);
  boAw.setLocalState({
    user: { user: "bo", name: "Bo", color: colorFor("bo"), kind: "person" },
    cursor: { path: "index.html", anchor: { type: null, tname: "files" }, head: null },
    active: 12345,
    tab: "bo-tab",
  });
  w.deliver(bo, awareness([...encodeAwarenessUpdate(boAw, [bo.doc.clientID])]));
  await w.settle();
  expect(presenceIn(shell)).toContainEqual({
    client: bo.doc.clientID,
    user: { user: "bo", name: "Bo", color: colorFor("bo"), kind: "person" },
    cursorPath: "index.html",
    activeAt: 12345,
    tab: "bo-tab",
  });
  expect(shell.binary).toEqual([]);

  // User-targeted events (tabsOf / tell) and broadcast events (tellAll) reach the shell tab.
  expect(w.tabs.tabsOf("ada")).toEqual([shell]);
  w.tabs.tell("ada", { type: "open", path: "plain.html" });
  w.tabs.tellAll({ type: "publishing" });
  expect(shell.events).toContainEqual({ type: "open", path: "plain.html" });
  expect(shell.events).toContainEqual({ type: "publishing" });

  // Idle hibernation: document closes; binary awareness relayed while closed skips the shell tab.
  await until(() => !w.document.isOpen());
  const says = (state: object) => {
    const here = new Encoder();
    here.writeUint(1);
    here.writeUint(7);
    here.writeUint(1);
    here.writeString(JSON.stringify(state));
    return awareness([...here.toBytes()]);
  };
  w.deliver(a, says({ user: { name: "Ada" }, cursor: null }));
  await w.settle();
  expect(shell.binary).toEqual([]);
  expect(w.document.isOpen()).toBe(false);

  // Wake in a fresh object: shell tab re-attaches, gets a new hello and presence, still zero binary frames.
  const hellosBefore = shell.events.filter((e) => (e as { type?: string }).type == "hello").length;
  w.boot();
  a.type(0, "<!-- wake -->");
  await w.settle();
  await until(() => shell.events.filter((e) => (e as { type?: string }).type == "hello").length > hellosBefore);
  expect(shell.binary).toEqual([]);
  expect(shell.closed).toBeNull();

  // Shell title rename: sets title in the room, broadcasts { type: "name" }, and replies with title-ack.
  await Effect.runPromise(w.tabs.message(shell, JSON.stringify({ type: "title", id: 7, title: "Field notes" })));
  expect(shell.events).toContainEqual({ type: "title-ack", id: 7, ok: true });
  expect(shell.events).toContainEqual(expect.objectContaining({ type: "name", name: expect.objectContaining({ title: "Field notes" }) }));

  // Permissions change: role downgrade closes with 4408 (reconnect), unshare closes with 4403.
  const viewer = await w.connectShell({ id: "bo", name: "Bo" }, { readOnly: true, who: { login: "bo" } });
  await w.tabs.permissionsChanged(async (who) => (who.login == "ada" ? "viewer" : null));
  expect(shell.closed).toBe(4408);
  expect(viewer.closed).toBe(4403);
  boAw.destroy();
});

// Before, the failure was dropped: the socket stayed open with no hello, and the tab's page waited for nothing.
test("a tab whose hello cannot be made is closed with 4500, to try again; one that gets its hello stays", async () => {
  const dir = new Directory(memory(), { admins: ["ada"] });
  await dir.add({ id: "greet123", owner: "ada", title: "Greeting", created: Date.now(), expires: null });
  const w = new World(dir);
  await Effect.runPromise(w.document.create("ada", "greet123", { "index.html": "<p>Hi</p>" }, "index.html", { expires: null }));
  const greeted = (tab: FakeTab) => tab.events.some((e) => (e as { type?: string }).type == "hello");
  // The hello reads a setting of the server: its database fails for now.
  const get = dir.config.get;
  dir.config.get = async () => {
    throw new Error("no database");
  };
  // A shell's tab, and an editor's that joins the room.
  for (const connect of [() => w.connectShell(), () => w.connect(true)]) {
    const tab = await connect();
    await until(() => tab.closed != null);
    expect([tab.closed, greeted(tab)]).toEqual([4500, false]);
  }
  dir.config.get = get;
  for (const connect of [() => w.connectShell(), () => w.connect(true)]) {
    const tab = await connect();
    await until(() => greeted(tab));
    expect(tab.closed).toBeNull();
  }
});

test("a closed document redirects clean subpage links without waking its room, preserves query strings, and wakes for unwritten pages", async () => {
  const dir = new Directory(memory(), { admins: ["ada"] });
  await dir.add({ id: "sub123", owner: "ada", title: "Subpages", created: Date.now(), expires: null });
  const w = new World(dir);
  await Effect.runPromise(
    w.document.create(
      "ada",
      "sub123",
      {
        "index.html": "<h1>Home</h1>",
        "projects/plan/index.html": "<h1>Plan</h1>",
        "blog.html": "<h1>Blog file</h1>",
        "blog/index.html": "<h1>Blog folder</h1>",
      },
      "index.html",
      { expires: null }
    )
  );
  // Fresh object with room closed: every stored-file redirect runs without opening the room.
  w.boot();
  expect(w.document.isOpen()).toBe(false);
  const ask = (path: string) =>
    Effect.runPromise(w.document.handle(new Request(`http://doc${path}`, { headers: { "x-erga-checked": "1" } })));

  // Clean subpage address -> relative redirect to <name>/index.html; room stays closed.
  const clean = await ask("/doc/projects/plan");
  expect([clean.status, clean.headers.get("location"), clean.headers.get("cache-control")]).toEqual([302, "plan/index.html", "no-store"]);
  expect(w.document.isOpen()).toBe(false);

  // Trailing slash -> relative redirect to index.html.
  const slash = await ask("/doc/projects/plan/");
  expect([slash.status, slash.headers.get("location")]).toEqual([302, "index.html"]);

  // Sibling .html wins over folder/index.html (matching resolvePage), and query strings are kept.
  const blog = await ask("/doc/blog?foo=1&bar=2");
  expect([blog.status, blog.headers.get("location")]).toEqual([302, "blog.html?foo=1&bar=2"]);

  // Explicit folder/index resolves to folder/index.html even when sibling .html exists.
  const blogIndex = await ask("/doc/blog/index");
  expect([blogIndex.status, blogIndex.headers.get("location")]).toEqual([302, "index.html"]);

  // Slash-only path after /doc/ redirects to the root page.
  const slashes = await ask("/doc///");
  expect([slashes.status, slashes.headers.get("location")]).toEqual([302, "index.html"]);

  // Genuine missing path -> 404 without waking the room.
  const missing = await ask("/doc/projects/missing");
  expect([missing.status, w.document.isOpen()]).toEqual([404, false]);

  // If a candidate page is marked unwritten, storedFile defers to the room so the latest text is served.
  await w.storage.put(KEYS.unwritten, ["projects/plan/index.html"]);
  const unwritten = await ask("/doc/projects/plan?tab=2");
  expect([unwritten.status, unwritten.headers.get("location"), w.document.isOpen()]).toEqual([302, "plan/index.html?tab=2", true]);
});

test("a start of several answers with no page (a bridge's) ends, and has each text, though the room holds none of them", async () => {
  const dir = new Directory(memory(), { admins: ["ada"] });
  await dir.add({ id: "sleep123", owner: "ada", title: "Sleepy", created: Date.now(), expires: null });
  const w = new World(dir);
  const big = (n: number, words = 80_000) => `<p>${Array.from({ length: words }, (_, i) => ((i + n) * 7919).toString(36)).join(" ")}</p>`;
  const files: Record<string, string> = { "index.html": "<p>Hi</p>", "a.html": big(1), "b.html": "<p></p>", "c.html": big(3) };
  await Effect.runPromise(w.document.create("ada", "sleep123", files, "index.html", { expires: null }));
  // b.html, typed in many pieces (many structs: an answer may stop inside it), is over one answer: one gives part of it,
  // and the next the rest.
  const tab = await w.connect();
  const b = await until(() => textAt(tab.doc, "b.html"));
  for (let i = 0; i < 600; i++) b.insert(3, big(i, 400).slice(3, -4));
  files["b.html"] = b.toString();
  await w.settle();
  tab.close();
  await until(() => !w.document.isOpen());
  const headers = { "x-erga-person": JSON.stringify({ id: "ada", name: "Ada" }), "x-erga-who": JSON.stringify({ login: "ada" }) };
  const answer = async (init?: RequestInit) =>
    new Uint8Array(
      await (await Effect.runPromise(w.document.handle(new Request("http://doc/api/start", { headers, ...init })))).arrayBuffer()
    );
  // (Opened once and closed again: the room opens next from its journals, each text as it is used.)
  await answer();
  await until(() => !w.document.isOpen());
  let answers = 1;
  const { parts } = await wholeStart(await answer(), (next) => {
    if (++answers > 8) throw new Error("the start never ends");
    return answer({ method: "POST", body: next as Uint8Array<ArrayBuffer> });
  });
  const fresh = new DocSet();
  applyStart(fresh, parts);
  expect(answers).toBeGreaterThan(1);
  for (const [path, text] of Object.entries(files)) expect(textAt(fresh, path)?.toString()).toBe(text);
});

// A paper's title comes from the source its page names, also one the room does not hold (document/model/pages.ts,
// documentTitleOf): the page names another source, and the document's title follows it.
test("a paper's page that names another source, one the room does not hold, takes that source's title", async () => {
  const dir = new Directory(memory(), { admins: ["ada"] });
  await dir.add({ id: "sleep123", owner: "ada", title: "Sleepy", created: Date.now(), expires: null });
  const w = new World(dir, undefined, 60_000);
  const files = { "index.html": '<div data-typeset="main.typ"></div>', "main.typ": "= First paper", "other.typ": "= Second paper" };
  await Effect.runPromise(w.document.create("ada", "sleep123", files, "index.html", { expires: null }));
  const headers = { "x-erga-person": JSON.stringify({ id: "ada", name: "Ada" }), "x-erga-who": JSON.stringify({ login: "ada" }) };
  // (Its room once, which makes its history; then a new object, whose room opens from that history as the page is put,
  // holding the page and main.typ alone.)
  await Effect.runPromise(w.document.handle(new Request("http://doc/api/start", { headers })));
  await w.settle();
  w.boot();
  const put = await Effect.runPromise(
    w.document.handle(
      new Request("http://doc/api/stored/index.html", { method: "PUT", body: '<div data-typeset="other.typ"></div>', headers })
    )
  );
  expect(put.ok).toBe(true);
  await w.settle();
  await until(async () => (await dir.get("sleep123"))?.title == "Second paper");
  // A title set in a tab, then taken out: the title follows the paper again (host.ts, namingFor).
  const served = await (w.document as unknown as { current(): Promise<{ setTitle(t: string): Promise<boolean> }> }).current();
  expect(await served.setTitle("Mine")).toBe(true);
  expect((await dir.get("sleep123"))?.title).toBe("Mine");
  expect(await served.setTitle("")).toBe(true);
  expect((await dir.get("sleep123"))?.title).toBe("Second paper");
});
