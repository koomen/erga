// Erga Oracle for the page's side of the room (`page-runtime/room/collab.ts`). One law over random sessions (a model
// of two paragraphs and their clocks), random presence, and scripts of the socket's phases and the calls at a reload.
//
// Survivors: 473 of the 563 faults that gaps.ts plants in collab.ts are caught.
//   - Names and texts (11): an origin's name, an error's or a warning's words. An origin is compared only with itself.
//   - A return of nothing (5), undefined for null or "" (9): no caller reads the result; the room always names its
//     history; `== null`, `> 0` and keepReplica take either (with no kept vector its first write is the whole state).
//   - Guards that hold already (22): a socket let go has no handlers or is closed, so there is none outside the open
//     phase, and the pinger stops with it; the start's hello names its state's history; the files hold only texts,
//     each with its key; two seats never share a client; `local` is compared, not read; `answered` is set at each
//     open; a settled wait ignores its listener; with no name readKept finds nothing; what a guard skips throws or
//     returns the same a line later.
//   - The base's bookkeeping (21): without keep nothing is stored; a base text written again or an empty patch
//     stores the same; a write asked late is asked again at the next edit; a tab is ready before its first pause.
//   - A stamp too many (5): adopt's when it changed nothing or also inserted (`deleted` begun as true, which
//     gaps.ts shows at line 318; line 330), push's with an insert (line 731). It names the same person again.
//   - Not reached, or the same end (9): a kept text equal to its base (no change comes of it) and a kept file
//     without a base (line 324), a kept hello of another history, a question to the room with no socket or before
//     the start is in, activate by a tab that has not joined or has no presence, the default WebSocket, stale()
//     without stop (the page loads again, and its pagehide writes the same).
//   - The page made anew, lines 711 and 713 (4): what the editor is given there is reported as a fault, not held.
//   - The timer cleared on a phase change (4): one that fires outside backoff does nothing (socket-phase.ts).

import { ChangeSet, Text } from "@codemirror/state";
import { Arbitrary, Schema } from "effect";
import * as Y from "yjs";
import { PING, PONG } from "../../../contracts/room/socket.ts";
import * as R from "../../../contracts/room/yjs.ts";
import { assets, authors, files, stateVector } from "../../../document/model/content.ts";
import { rebaseOnce } from "../../../document/model/merge.ts";
import { type CollabOptions, type EarlySocket } from "../../../page-runtime/room/collab.ts";
import { defineOracle, differs, pass } from "../index.ts";
import { flushMicrotasks, withFakeTimers } from "./room-helpers.ts";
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
  PAGE,
  ADA,
  BOB,
  CAT,
  BOT,
  Room,
  makeHost,
  Host,
  openTab,
  Tab,
} from "./room-collab-room.ts";

/** The tab's text, if its editor agrees with its replica. */
const agreed = (t: Tab) =>
  t.editor == t.c.current() && t.c.currentLength() == t.editor.length ? t.editor : `editor ${t.editor} ≠ replica ${t.c.current()}`;

// A session. The page has two paragraphs: the tab types in the first, the other person in the second, so the text
// after any merge is known without Yjs. Each update has a clock in its writer's stream; a text is the last one of
// each paragraph that a vector of clocks covers.

const edit = (by: "tab" | "other") =>
  Schema.Struct({ op: Schema.Literals(["type", "cut", "swap"]), by: Schema.Literal(by), at: Schema.Literals([0, 1, 2, 3]) });
const SessionSchema = Schema.Struct({
  mode: Schema.Literal("session"),
  keep: Schema.Boolean,
  ops: Schema.Array(
    Schema.Union([
      edit("tab"),
      edit("other"),
      // The browser loses its network, or only this socket closes.
      Schema.Struct({ op: Schema.Literal("drop"), how: Schema.Literals(["offline", "close"]) }),
      // back: the network returns. store: the room writes its files. reset: it loses its history. pause: the typing pauses,
      // and the tab writes what waits. away: the editor leaves the room (close: the page stays), the room loses its
      // history meanwhile, and the editor comes back.
      Schema.Struct({ op: Schema.Literals(["back", "store", "reset", "pause", "away"]) }),
      // The room makes the page anew (deleted and made again on disk): in two transactions (deleted, then made:
      // document/room/room.ts) or in one; with the same text, a word more, or another text.
      Schema.Struct({ op: Schema.Literal("remake"), two: Schema.Boolean, text: Schema.Literals(["same", "more", "other"]) }),
      // The page loads again. held: with what the page before held. start: its answer comes before the socket's, after
      // it, later still (offline: when the socket has failed and its next try is on its way), or there is none.
      Schema.Struct({ op: Schema.Literal("reload"), held: Schema.Boolean, start: Schema.Literals(["first", "last", "late", "none"]) }),
    ])
  ).check(Schema.isMaxLength(12)),
});
type Session = typeof SessionSchema.Type;
type Op = Session["ops"][number];

const PARTS = /^<p>(.*)<\/p>\n<p>(.*)<\/p>$/;
const FIRST = "<p>one two</p>\n<p>six</p>";

/** The page after one edit of a paragraph's words: one put in, taken out, or changed (or put last). */
function editPage(text: string, other: boolean, op: "type" | "cut" | "swap", at: number, word: string): string {
  const parts = PARTS.exec(text)!.slice(1),
    was = parts[+other].split(" ").filter(Boolean),
    k = at % (was.length + 1);
  was.splice(k, op == "type" ? 0 : 1, ...(op == "cut" ? [] : [word]));
  parts[+other] = was.join(" ");
  return `<p>${parts[0]}</p>\n<p>${parts[1]}</p>`;
}

/** The text of a page made anew. */
const remade = (was: string, text: "same" | "more" | "other", i: number) =>
  text == "same" ? was : text == "more" ? editPage(was, true, "type", 0, `m${i}`) : "<p>new</p>\n<p>page</p>";

type Vec = Readonly<Record<string, number>>;
const has = (v: Vec, need: Vec) => Object.entries(need).every(([s, n]) => (v[s] ?? 0) >= n);
const both = (a: Vec, b: Vec): Vec => Object.fromEntries(Object.keys({ ...a, ...b }).map((s) => [s, Math.max(a[s] ?? 0, b[s] ?? 0)]));

/** After each step: [the tab's text, the room's, the edits the tab sent, what the page heard]. */
function sessionModel(h: Session) {
  // (A page made anew is another text: an edit of the one before, also one that the room had not heard, is not in it.)
  const hist: { s: string; n: number; text: string; page: number }[][] = [[], []];
  let gen = 0,
    pages = 0,
    tabs = 0,
    tabGen = 0,
    net = true,
    up = false,
    live = false,
    keeping = false,
    // The socket on its way was made before the replica held a history: it names none, so no room refuses it.
    blind = false;
  // The clocks of the room, its files and the tab; of the files as the tab heard, and of its base; its updates that wait.
  let at: Vec = {},
    filed: Vec = {},
    tabAt: Vec = {},
    heard: Vec = {},
    baseAt: Vec | null = null,
    waits: Vec[] = [];
  // What the browser keeps: the replica, of which history, and the base's texts as last written.
  let kept: { gen: number; at: Vec; base: Vec | null } | null = null;
  let said: string[] = [];
  const covers = (v: Vec, e: { s: string; n: number }) => (v[e.s] ?? 0) >= e.n;
  const pageAt = (v: Vec) => Math.max(0, ...hist.flat().map((e) => (covers(v, e) ? e.page : 0)));
  const textAt = (v: Vec) => {
    const page = pageAt(v);
    const [mine, theirs] = hist.map((list) => list.reduce((text, e) => (e.page == page && covers(v, e) ? e.text : text), ""));
    return `<p>${mine}</p>\n<p>${theirs}</p>`;
  };
  /** A write by one who holds `v`: the paragraphs it changes. With no `v`: the page, made anew. */
  const write = (s: string, n: number, text: string, v?: Vec) => {
    const old = PARTS.exec(v ? textAt(v) : "<p>\0</p>\n<p>\0</p>")!,
      now = PARTS.exec(text)!,
      page = v ? pageAt(v) : ++pages;
    for (const i of [0, 1]) if (now[i + 1] != old[i + 1]) hist[i].push({ s, n, text: now[i + 1], page });
  };
  const begin = (text: string) => {
    write(`r${++gen}`, 1, text);
    at = filed = { [`r${gen}`]: 1 };
  };
  const settle = () => {
    for (const w of waits) if (has(heard, w)) baseAt = both(baseAt ?? {}, w);
    waits = waits.filter((w) => !has(heard, w));
  };
  /** The tab's replica takes an update: what is new to it waits until the files hold it. */
  const take = (from: Vec, room: boolean) => {
    const news = Object.fromEntries(Object.entries(from).filter(([s, n]) => n > (tabAt[s] ?? 0)));
    if (!Object.keys(news).length) return;
    const was = textAt(tabAt);
    waits.push(news);
    tabAt = both(tabAt, news);
    if (room) settle();
    if (live && textAt(tabAt) != was) said.push("remote");
  };
  const connect = () => {
    up = true;
    blind = false;
    said.push("up");
    heard = both(heard, filed);
    settle();
    take(at, true);
    at = both(at, tabAt);
  };
  const flush = () => {
    if (keeping) kept = { gen: tabGen, at: tabAt, base: baseAt ?? (kept?.gen == tabGen ? kept.base : null) };
  };
  /** A replica of a lost history: its text goes in as edits against its base (document/model/merge.ts). */
  const adopt = (k: NonNullable<typeof kept>) => {
    kept = null;
    const cur = textAt(tabAt);
    if (!k.base || textAt(k.at) == textAt(k.base)) return;
    const next = rebaseOnce(textAt(k.base), cur, textAt(k.at))
      .apply(Text.of(cur.split("\n")))
      .toString();
    if (next == cur) return;
    write(`t${tabs}`, 1, next, tabAt);
    waits.push({ [`t${tabs}`]: 1 });
    tabAt = { ...tabAt, [`t${tabs}`]: 1 };
  };
  const boot = (o: { held: boolean; start?: string }) => {
    const held = o.held ? { gen: tabGen, at: tabAt } : null,
      k = h.keep ? kept : null;
    tabs++;
    up = live = false;
    blind = !net && o.start == "late";
    waits = [];
    heard = tabAt = {};
    baseAt = null;
    if (net) {
      tabGen = gen;
      take(at, true);
      if (k?.gen == gen) take(k.at, false);
      else if (k) adopt(k);
      connect();
    } else {
      tabGen = k!.gen;
      take(k!.at, false);
    }
    said.push(`hello ep-${tabGen}`);
    live = true;
    keeping = h.keep;
    flush();
    if (held?.gen == tabGen) {
      take(held.at, false);
      if (up) at = both(at, tabAt);
    }
  };
  /** The tab hears that its history is lost: it writes what waits (the replica and the base), and the page loads again. */
  const stale = () => {
    said.push("stale");
    flush();
    keeping = false;
    boot({ held: false });
  };
  const step = (o: Op, i: number) => {
    said = [];
    let sent: number | null = null;
    if ("by" in o) {
      const other = o.by == "other",
        v = other ? at : tabAt,
        s = other ? `o${gen}` : `t${tabs}`,
        n = (v[s] ?? 0) + 1;
      const was = textAt(v),
        next = editPage(was, other, o.op, o.at, `${other ? "b" : "a"}${i}`);
      sent = 0;
      if (next != was) write(s, n, next, v);
      if (next != was && other) {
        at = { ...at, [s]: n };
        if (up) take(at, true);
      } else if (next != was) {
        tabAt = { ...tabAt, [s]: n };
        waits.push({ [s]: n });
        if (up) at = { ...at, [s]: n };
        if (up) sent = 1;
      }
    } else if (o.op == "drop") {
      if (o.how == "offline") net = false;
      if (up) said.push("down");
      up = false;
    } else if (o.op == "back") {
      net = true;
      if (!up && tabGen == gen) connect();
      else if (!up) {
        // (A socket that names the lost history is closed. One that names none hears the new history's hello.)
        said.push(...(blind ? ["up"] : ["up", "down"]));
        stale();
      }
    } else if (o.op == "store") {
      filed = at;
      if (up) heard = both(heard, filed);
      if (up) settle();
    } else if (o.op == "reset") {
      begin(textAt(filed));
      if (up) said.push("down");
      if (up) stale();
    } else if (o.op == "remake") {
      const n = (at[`o${gen}`] ?? 0) + 1;
      write(`o${gen}`, n, remade(textAt(at), o.text, i));
      at = { ...at, [`o${gen}`]: n };
      if (up) take(at, true);
    } else if (o.op == "pause") flush();
    else if ((o.op == "reload" || o.op == "away") && (net || h.keep)) {
      // (Leaving the room writes what waits, as a page that goes does.)
      flush();
      if (o.op == "away") begin(textAt(filed));
      boot(o.op == "away" ? { held: false } : o);
    }
    return [textAt(tabAt), textAt(at), sent, said.join(" ")];
  };
  begin(FIRST);
  boot({ held: false });
  return { open: [textAt(tabAt), said.join(" ")], steps: [...h.ops, { op: "back" } as const].map(step) };
}

const BACKOFF = [100, 200, 400, 800, 1600, 2500];

async function session(h: Session, host: Host, timers: Timers, reach: (state: string) => void) {
  const room = new Room({ [PAGE]: FIRST }),
    log: string[] = [];
  let net = true,
    tab: Tab | null = null;
  const settle = async () => {
    do await idle();
    while (room.pump());
  };
  const sock = () => tab!.socks[tab!.socks.length - 1];
  const pause = async () => {
    while (timers.fireByDelay(250) || timers.fireByDelay(1000)) await idle();
  };
  const sent = () => tab!.socks.reduce((n, ws) => n + ws.sent.filter(isUpdate).length, 0);
  /** The socket's wait for its next try ends, if it waits: another socket is on its way. */
  const retry = () => {
    const wait = timers.pending().find((e) => BACKOFF.includes(e.delay));
    if (wait) timers.fireByDelay(wait.delay);
  };
  /** The page loads: the one before goes (and writes its kept replica), a new replica starts. */
  const boot = async (o: { held: boolean; start: "first" | "last" | "late" | "none" }, hide = true) => {
    const held = o.held ? tab?.c.held() : null;
    if (tab && hide) {
      host.fire("pagehide");
      await idle();
      host.clear();
      for (const e of timers.pending()) e.cleared = true;
      for (const ws of tab.socks) ws.onopen = ws.onmessage = ws.onclose = null;
    }
    let give: (answer: ArrayBuffer | null) => void = () => {};
    const start = o.start == "none" ? {} : { start: new Promise<ArrayBuffer | null>((r) => (give = r)) };
    const t = (tab = openTab(log, { ...start, ...(h.keep ? { keep: "doc" } : {}) }));
    const answer = net ? room.start() : null;
    const socket = () => (net ? room.accept(sock()) : (reach("opened-offline"), sock().closes(1006)));
    if (o.start == "first" || o.start == "none") {
      give(answer);
      await idle();
      socket();
    } else {
      socket();
      await settle();
      if (o.start == "late") retry();
      give(answer);
    }
    await settle();
    // (As frame.ts: no presence, what the page before held, then its presence.)
    t.c.join(ADA, PAGE, null);
    t.editor = await started(t.c);
    log.push(`hello ${await epochOf(t.c)}`);
    t.c.merge(held ?? undefined);
    t.c.present({ tab: 1 });
    await settle();
  };
  const step = async (o: Op, i: number) => {
    log.length = 0;
    const t = tab!,
      before = sent();
    if ("by" in o) {
      const other = o.by == "other",
        was = other ? room.text() : t.editor,
        next = editPage(was, other, o.op, o.at, `${other ? "b" : "a"}${i}`);
      if (next != was && other) room.edit(next);
      else if (next != was) {
        t.c.push(change(was, next));
        t.editor = next;
      }
    } else if (o.op == "drop") {
      if (o.how == "offline") {
        net = false;
        host.fire("offline");
      } else if (t.c.connected) sock().closes(1006);
    } else if (o.op == "back") {
      net = true;
      if (!t.c.connected) retry();
      if (sock().readyState == WebSocket.CONNECTING) room.accept(sock());
    } else if (o.op == "store") room.store();
    else if (o.op == "reset") room.begin();
    else if (o.op == "pause") await pause();
    else if (o.op == "remake") {
      reach("remade");
      const text = remade(room.text(), o.text, i);
      if (o.two) files(room.other).delete(PAGE);
      files(room.other).set(PAGE, new Y.Text(text));
    } else if (o.op == "reload" && (net || h.keep)) await boot(o);
    else if (o.op == "away" && (net || h.keep)) {
      // (The page stays: no pagehide. What close() writes is written before the editor comes back.)
      reach("away");
      t.c.close();
      await idle();
      room.begin();
      await boot({ held: false, start: "first" }, false);
    }
    await settle();
    // (A stale history: the page loads again, as frame.ts does.)
    if (log.includes("stale")) {
      reach("history-reset");
      await boot({ held: false, start: "first" });
    }
    return [agreed(tab!), room.text(), "by" in o ? sent() - before : null, log.join(" ")];
  };
  await boot({ held: false, start: "first" });
  const open = [agreed(tab!), log.join(" ")];
  const steps: unknown[] = [];
  for (const [i, o] of [...h.ops, { op: "back" } as const].entries()) steps.push(await step(o, i));
  return { open, steps };
}

// Presence: seats come to the room in turn (some leave again), and the tab says who it shows.

const PresenceSchema = Schema.Struct({
  mode: Schema.Literal("presence"),
  // Whether the tab said who it is (join), and whether it has the focus then.
  joined: Schema.Boolean,
  focus: Schema.Boolean,
  seats: Schema.Array(
    Schema.Struct({
      // ada: another tab of the tab's own person. bot: that person's agent.
      who: Schema.Literals(["ada", "bob", "cat", "bot"]),
      // When it was last used (-1: it does not say).
      active: Schema.Literals([-1, 0, 5, 9e15]),
      busy: Schema.Boolean,
      // Its caret: on the page, a selection there, on another page, or on this page by name but in another's text.
      caret: Schema.Literals(["none", "at", "range", "elsewhere", "stray"]),
      left: Schema.Boolean,
    })
  ).check(Schema.isMaxLength(6)),
});
type Presence = typeof PresenceSchema.Type;
const WHO = { ada: ADA, bob: BOB, cat: CAT, bot: BOT };
/** The seats' Yjs clients: not in the order they come in. */
const IDS = [14, 12, 16, 11, 15, 13];

function presenceModel(h: Presence) {
  const seats = h.seats.map((s, i) => ({ ...s, i, id: IDS[i], used: Math.max(0, s.active) })),
    here = seats.filter((s) => !s.left);
  const persons = new Map<string, (typeof here)[number]>();
  for (const s of here) {
    const p = persons.get(s.who);
    if (s.who == "bot" || (h.joined && s.who == "ada")) continue;
    if (!p || s.used > p.used || (s.used == p.used && s.id > p.id)) persons.set(s.who, s);
  }
  const shown = [...persons.values(), ...here.filter((s) => s.who == "bot")];
  const many = new Set([...here.filter((s) => s.who != "bot").map((s) => s.who), ...(h.joined ? ["ada"] : [])]).size > 1;
  const label = many ? "Ada’s agent · editing" : "Agent · editing";
  const peers = shown
    .filter((s) => h.joined && (s.who != "bot" || s.busy) && (s.caret == "at" || s.caret == "range"))
    .map((s) => [s.i, WHO[s.who].name, s.caret == "at" ? 3 : 4, s.caret == "at" ? null : 7, s.who == "bot", s.who == "bot" ? label : null]);
  // Its own other tabs' newest use: it takes the lead from them only if it does not have it.
  const newest = Math.max(-1, ...here.filter((s) => s.who == "ada").map((s) => s.used)),
    mine = h.focus ? 1e13 : 0,
    moves = h.joined && mine <= newest;
  const after = !h.joined ? null : moves ? (newest > 1e13 ? newest + 1 : "now") : h.focus ? "now" : 0;
  const notified = seats.length + seats.length - here.length;
  return {
    local: h.joined ? ["Ada", h.focus] : [null, false],
    echoed: 0,
    notified,
    others: here.map((s) => s.i),
    shown: shown.map((s) => s.i),
    peers,
    activate: [
      [moves ? 1 : 0, after],
      [0, after],
    ],
    label,
    carets: h.joined ? [1, 0, 1, 0, 1, 0] : [0, 0, 0, 0, 0, 0],
    closed: [0, notified + (here.length ? 1 : 0)],
  };
}

async function presence(h: Presence, host: Host) {
  host.focus = h.focus;
  const room = new Room({ [PAGE]: "<p>Hello world</p>", "two.html": "<p>Two</p>" });
  const t = openTab([]),
    ws = t.socks[0],
    c = t.c;
  room.accept(ws);
  await idle();
  room.pump();
  if (h.joined) c.join(ADA, PAGE, {});
  if (h.joined) t.editor = await started(c);
  const rel = (path: string, i: number) => Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(files(c.doc).get(path)!, i));
  const carets = {
    none: null,
    at: { path: PAGE, anchor: rel(PAGE, 3), head: null },
    range: { path: PAGE, anchor: rel(PAGE, 4), head: rel(PAGE, 7) },
    elsewhere: { path: "two.html", anchor: rel("two.html", 1), head: null },
    stray: { path: PAGE, anchor: rel("two.html", 1), head: null },
  };
  const local = () => c.awareness.getLocalState(),
    count = () => ws.sent.length,
    before = count();
  h.seats.forEach((s, i) => {
    const d = new Y.Doc();
    d.clientID = IDS[i];
    const aw = new R.Awareness(d);
    aw.setLocalState({
      user: WHO[s.who],
      cursor: carets[s.caret],
      busy: s.busy,
      activity: "editing",
      ...(s.active < 0 ? {} : { active: s.active }),
    });
    ws.hears(awarenessFrame(aw));
    if (s.left) aw.setLocalState(null);
    if (s.left) ws.hears(awarenessFrame(aw));
  });
  const seat = (client: number) => IDS.indexOf(client);
  const activate = () => {
    const n = count(),
      a = (c.activate(), local()?.active);
    return [count() - n, a > 1e12 && a < 9e15 ? "now" : (a ?? null)];
  };
  const caret = (anchor: number | null, head: number | null) => {
    const n = count();
    c.setCursor(anchor, head);
    return count() - n;
  };
  const out = {
    local: [local()?.user?.name ?? null, local()?.active > 0],
    echoed: count() - before,
    notified: t.presence,
    others: c.others().map((p) => seat(p.client)),
    shown: c.shown().map((p) => seat(p.client)),
    peers: c.peers().map((p) => [seat(p.key), p.name, p.anchor, p.head, !!p.agent, p.label?.label ?? null]),
    activate: [activate(), activate()],
    label: c.agentLabel(BOT, "editing").label,
    // A caret is sent when it moves, not when it is the same, nor when the text before it grows; and taken off one time.
    carets: [
      caret(3, 3),
      caret(3, null),
      caret(3, 5),
      (c.push(change(t.editor, `<p>${t.editor}`)), caret(6, 8)),
      caret(null, null),
      caret(null, null),
    ],
    closed: [0, 0],
  };
  ws.closes(1006);
  out.closed = [c.others().length, t.presence];
  c.close();
  return out;
}

const MODES = ["sync", "paths", "ping", "ends", "reload", "stale-hello", "two-tabs"] as const;
type Script = { mode: (typeof MODES)[number] };

const EXPECTED: Record<Script["mode"], unknown> = {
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
    files: ["img.png", "new.css", "style.css"],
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
  // The offline word is in the new history one time; the file that was deleted stays deleted, the new one is there.
  "two-tabs": { tabs: ["<p>one two</p>", "<p>one two</p>"], room: "<p>one two</p>", files: ["index.html", "new.html"] },
};

async function sync(host: Host) {
  const room = new Room({ [PAGE]: "<p>Hello</p>", "style.css": "body{}" });
  assets(room.doc).set("old.png", "h0");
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
  const beforeReady = [here()?.user?.name, authors(room.doc).get(String(me))?.name ?? null, t.files.length];
  const text = (t.editor = await started(c));
  room.pump();
  const tag = authors(room.doc).get(String(me))?.name;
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
    files(room.other).get("style.css")!.insert(0, "/*x*/");
    assets(room.other).set("img.png", "hash1");
  });
  files(room.other).set("new.css", new Y.Text("p{}"));
  files(room.other).set(PAGE, new Y.Text("<p>Fresh</p>"));
  const replaced = c.current(),
    told = t.by.length;
  files(room.other).delete(PAGE);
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
  // Absent when the editor starts: no name tag goes into the document until it is present.
  c.absent();
  const page1 = await started(c);
  const tag = () => (room.pump(), authors(room.doc).get(String(c.doc.clientID))?.name ?? null);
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
  w.socks[0].hears(updateFrame(Y.encodeStateAsUpdate(room.doc)));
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
  const size = (Y.encodeStateAsUpdate(c.doc).length * 4) / 3;
  const held = [c.held()?.epoch, c.held(1) === null, c.held(size) !== null, c.held(size - 1) === null];
  const was = new Y.Doc();
  Y.applyUpdate(was, Y.encodeStateAsUpdate(room.doc));
  files(was).get(PAGE)!.insert(7, "+Held");
  const update = Buffer.from(Y.encodeStateAsUpdate(was)).toString("base64");
  // Of another history, not an update at all, or nothing: ignored. Of this one: merged, and the room has it too.
  c.merge({ epoch: "wrong", update });
  c.merge({ epoch: "ep-1", update: "!!!not-base64!!!" });
  c.merge(undefined);
  const merged = [agreed(t), (c.merge({ epoch: "ep-1", update }), agreed(t)), (room.pump(), room.text())];

  // waitFor: at once for what it has; when the edit comes, not at another one; false when the time is up.
  const ahead = new Y.Doc(),
    never = new Y.Doc();
  Y.applyUpdate(ahead, Y.encodeStateAsUpdate(c.doc));
  files(ahead).get(PAGE)!.insert(0, " ");
  never.getText("x").insert(0, "z");
  const future = c.waitFor(stateVector(ahead), 500),
    late = c.waitFor(stateVector(never), 300);
  const waited: unknown[] = [await settledOr(c.waitFor(c.vector(), 100), false), await now(future)];
  ws.hears(updateFrame(Y.encodeStateAsUpdate(ahead)));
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
  files(room.other).set("new.html", new Y.Text("n"));
  room.edit("x!", "gone.html");
  await settle();
  // The tab loses its socket, and types. Meanwhile the edited file is deleted, and the room writes its files.
  a.socks[0].closes(1006);
  a.c.push(change(a.editor, "<p>one two</p>"));
  files(room.other).delete("gone.html");
  room.store();
  // The page goes, and the room loses its history.
  host.fire("pagehide");
  await idle();
  host.clear();
  for (const e of timers.pending()) e.cleared = true;
  room.begin();
  const tabs = [await load(), await load()];
  for (const t of tabs) await t.start();
  const out = { tabs: tabs.map(agreed), room: room.text(), files: [...files(room.doc).keys()].sort() };
  // (What the tabs write as they close is written before this browser's next run.)
  for (const t of tabs) t.c.close();
  await idle();
  return out;
}

const SCRIPTS: Record<Script["mode"], (host: Host, timers: Timers) => Promise<unknown>> = {
  sync,
  paths,
  ping,
  ends,
  reload,
  "stale-hello": staleHello,
  "two-tabs": twoTabs,
};

type History = Session | Presence | Script;

/**
 * A session, written out. `tab+1`: the tab types a word at place 1 (`-`: takes the word there out, `~`: changes it);
 * `other+1`: the other person does. offline, close: the network goes, or only the socket. reload: the page loads again
 * (`reload+held`: with what the page before held), and after a colon when its start answers (else first).
 * `remake:more`: the room makes the page anew, with a word more (same, other); `delete+remake`: in two transactions.
 */
function ops(keep: boolean, words: string): Session {
  const kinds: Record<string, string> = { "+": "type", "-": "cut", "~": "swap" };
  const list = words.split(" ").map((w) => {
    const edit = /^(tab|other)([-+~])(\d)$/.exec(w),
      [verb, start = "first"] = w.split(":");
    if (edit) return { op: kinds[edit[2]], by: edit[1], at: +edit[3] };
    if (verb.startsWith("reload")) return { op: "reload", held: verb == "reload+held", start };
    if (verb.endsWith("remake")) return { op: "remake", two: verb != "remake", text: start };
    return verb == "offline" || verb == "close" ? { op: "drop", how: verb } : { op: verb };
  });
  return Schema.decodeUnknownSync(SessionSchema)({ mode: "session", keep, ops: list });
}

const SESSIONS: [name: string, enters: string, keep: boolean, words: string][] = [
  // What the tab typed and took out with no network is in the room when the network returns, with the other's word.
  ["offline-edits-reach-the-room", "session", false, "tab+0 offline tab+1 tab-0 other+0 back"],
  // Edits that never left the tab go to the next page in what the tab held, and from there to the room.
  ["held-across-a-reload", "session", false, "close tab+0 tab~1 reload+held:last tab+0"],
  // The same edit is in what the page held and in what the browser kept: it goes in one time.
  ["held-and-kept-go-in-once", "session", true, "close tab+0 reload+held:none tab+1"],
  // With no network the page opens from what the browser kept: whether its start answers after the socket failed,
  // not at all, or when the socket's next try is on its way. Its edits reach the room when the network returns.
  ["kept-opens-offline", "opened-offline", true, "offline tab+0 reload:last tab+2 reload:none tab+1 reload:late back store pause"],
  // The room loses its history while the tab is away: what it kept goes into the new one as edits.
  ["kept-goes-into-a-new-history", "history-reset", true, "tab+0 store pause tab+1 close tab+2 other+0 reset back"],
  // A socket made before the page opened from what it kept names no history: the new history's hello says it is stale.
  ["kept-meets-a-new-history-by-its-hello", "history-reset", true, "tab+0 offline tab+1 reload:late reset back"],
  // The room loses its history under a tab that is connected, two times.
  ["new-history-while-connected", "history-reset", true, "other+0 tab+0 store tab+0 tab-1 reset tab+0 reset"],
  // The files took a word while the tab was away; it takes the word out, and the word stays out of the new history.
  ["base-follows-the-files", "history-reset", true, "tab+0 close store reload:none tab-0 close reset back"],
  // A word the tab took out stays out when the history is lost two times before the room writes its files (the
  // edit that goes into the new history only deletes: the base takes it when the files do, not before).
  ["a-cut-stays-cut-through-two-resets", "history-reset", true, "tab-3 reset reset"],
  // The files hold a word the tab typed; the tab takes it out, and the history is lost before the typing pauses:
  // the tab writes the base that waits as it hears so, and the word stays out.
  ["stale-writes-the-base-that-waits", "history-reset", true, "tab+0 store tab-0 reset"],
  // The same, but the editor leaves the room before the typing pauses, and comes back after the history is lost.
  ["leaving-writes-the-base-that-waits", "away", true, "tab+0 store tab-0 away"],
  // The page is deleted and made again, or replaced in one go: the editor is given a change of the text it holds (in
  // which a word taken out before has no part), and holds the page's text after it, as the replica and the room do.
  ["a-page-deleted-and-made-again", "remade", false, "tab-1 tab+1 delete+remake:more tab+0"],
  ["a-page-replaced-in-one-go", "remade", false, "other-0 other+1 remake:other other+0"],
];
/** Seats in short: who/when it was used/its caret, then busy or left. */
const seats = (short: string) =>
  short.split(" ").map((w) => {
    const [who, active, caret = "none", ...more] = w.split("/");
    return { who, active: +active, caret, busy: more.includes("busy"), left: more.includes("left") };
  });
const PRESENCES: [name: string, joined: boolean, focus: boolean, short: string][] = [
  ["presence", true, true, "ada/9e15/at bob/5/at bob/5/range bot/-1/at/busy cat/0/stray/left"],
  // Two tabs of a person used at the same time, or one that never said when: the higher client shows.
  ["presence-ties", false, false, "bob/5 bob/5 ada/-1 cat/0 cat/-1 ada/5"],
  // Its own other tab was used as lately as it; an idle agent shows no caret.
  ["presence-own-tab", true, false, "bob/-1/at ada/0 bob/0/at bot/0/at"],
];

const LAW = "room-collab-sync-edits-presence-and-offline-keep";

defineOracle<History>({
  id: "page.room-collab",
  owns: ["page-runtime/room/collab.ts"],
  law: {
    id: LAW,
    statement:
      "A tab's replica and the room end with the same text, each edit in it one time, across a lost connection, a page loaded again and a room that lost its history. The editor gets each remote change and none of its own. One presence shows per person, from the tab used last. Close codes end, reload or refuse as they say.",
    authority: "page-runtime/room/collab.ts",
  },
  arbitrary: Arbitrary.schema(Schema.Union([SessionSchema, PresenceSchema])) as Arbitrary.Arbitrary<History>,
  states: ["session", "opened-offline", "history-reset", "remade", "away", "presence", ...MODES],
  histories: {
    fixedSeeds: [0, 1],
    runs: 40,
    fixed: [
      ...MODES.map((mode) => ({
        name: mode,
        enters: [mode],
        history: { mode },
      })),
      ...SESSIONS.map(([name, enters, keep, words]) => ({ name, enters: [enters], history: ops(keep, words) })),
      ...PRESENCES.map(([name, joined, focus, short]) => ({
        name,
        enters: ["presence"],
        history: Schema.decodeUnknownSync(PresenceSchema)({ mode: "presence", joined, focus, seats: seats(short) }),
      })),
    ],
  },
  model: (h) => (h.mode == "session" ? sessionModel(h) : h.mode == "presence" ? presenceModel(h) : EXPECTED[h.mode]),
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(h, observe) {
        const host = makeHost(),
          { warn, error } = console;
        console.warn = console.error = () => {};
        try {
          await withFakeTimers(async (timers) => {
            const reach = (state: string) => observe("reach", state);
            reach(h.mode);
            if (h.mode == "session") observe("out", await session(h, host, timers, reach));
            else observe("out", h.mode == "presence" ? await presence(h, host) : await SCRIPTS[h.mode](host, timers));
          });
        } finally {
          Object.assign(console, { warn, error });
          host.restore();
        }
      },
    },
  ],
  check: (_h, trace, exp) => differs(LAW, "out", trace.find((o) => o.checkpoint == "out")?.value, exp, "room collab diverged") ?? pass,
  calibrations: [
    {
      name: "an-offline-edit-lost-is-caught",
      law: LAW,
      difference: "diverged",
      history: "offline-edits-reach-the-room",
      corrupt: (trace) => trace.map((o) => ({ ...o, value: o.checkpoint == "out" ? sessionModel(ops(false, "offline")) : o.value })),
    },
  ],
  determinism: true,
});
