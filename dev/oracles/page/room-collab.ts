// Erga Oracle for the page's side of the room (`page-runtime/room/collab.ts`). One law over random sessions (a model
// of two paragraphs and their clocks), random presence, and scripts (./room-collab-scripts.ts) of the socket's phases,
// the calls at a reload and presence only once the replica says so. The room it plays against: ./room-collab-room.ts.
//
// Survivors: 484 of the 564 faults that gaps.ts plants in collab.ts are caught. Of the 82 in the groups below, the
// frame's law (./room-frame.ts) catches two: `if (this.base)` (line 217), `this.opts.keep ? … : null` (line 257).
//   - Names and texts (11): an origin's name, an error's or a warning's words. An origin is compared only with itself.
//   - A return of nothing (5), undefined for null or "" (9): no caller reads the result; the room always names its
//     history; `== null`, `> 0` and keepReplica take either (with no kept vector its first write is the whole state).
//   - Guards that hold already (21): a socket let go has no handlers or is closed, so there is none outside the open
//     phase, and the pinger stops with it; the start's hello names its state's history; the files hold only texts,
//     each with its key; two seats never share a client; `local` is compared, not read; `answered` is set at each
//     open; a settled wait ignores its listener; with no name readKept finds nothing; what a guard skips throws or
//     returns the same a line later.
//   - The base's bookkeeping (21): without keep nothing is stored; a base text written again or an empty patch
//     stores the same; a write asked late is asked again at the next edit; a tab is ready before its first pause.
//   - A stamp too many (5): adopt's when it changed nothing or also inserted (`deleted` begun as true, which
//     gaps.ts shows at line 320; line 332), push's with an insert (line 737). It names the same person again.
//   - Not reached, or the same end (8): a kept hello of another history, a question to the room with no socket or
//     before the start is in, activate by a tab that has not joined or has no presence, the default WebSocket,
//     stale() without stop (the page loads again, and its pagehide writes the same).
//   - The timer cleared in every phase (2): a wait's timer is set after the clear, and while the socket waits no
//     event comes but its timer's, a stop or a sign-out, which each leave the wait (shared/socket-phase.ts).

import { Text } from "@codemirror/state";
import { Arbitrary, Schema } from "effect";
import * as Y from "yjs";
import * as R from "../../../contracts/room/yjs.ts";
import { files } from "../../../document/model/content.ts";
import { rebaseOnce } from "../../../document/model/merge.ts";
import { defineOracle, differs, pass } from "../index.ts";
import { withFakeTimers } from "./room-timers.ts";
import {
  Timers,
  idle,
  started,
  epochOf,
  awarenessFrame,
  isUpdate,
  change,
  agreed,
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
import { EXPECTED, MODES, SCRIPTS, type Script } from "./room-collab-scripts.ts";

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

/** After each step: [the tab's text, the room's, the edits the tab sent, what the page heard]. No warning, no error. */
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
    else if (o.op == "reload" && (net || h.keep)) {
      flush();
      boot(o);
    } else if (o.op == "away" && (net || h.keep)) {
      // (Leaving the room writes what waits, as a page that goes does.)
      flush();
      begin(textAt(filed));
      boot({ held: false });
    }
    return [textAt(tabAt), textAt(at), sent, said.join(" ")];
  };
  begin(FIRST);
  boot({ held: false });
  return { open: [textAt(tabAt), said.join(" ")], steps: [...h.ops, { op: "back" } as const].map(step), warned: 0 };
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
      room.remake(remade(room.text(), o.text, i), o.two);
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

type History = Session | Presence | Script;

/**
 * A session, written out. `tab+1`: the tab types a word at place 1 (`-`: takes the word there out, `~`: changes it);
 * `other+1`: the other person does. offline, close: the network goes, or only the socket. reload: the page loads again
 * (`reload+held`: with what the page before held), and after a colon when its start answers (else first).
 * `remake:more`: the room makes the page anew, with a word more (same, other); `delete+remake`: in two transactions.
 * The other words (back, store, pause, reset, away) are the schema's own.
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
  owns: ["page-runtime/room/collab.ts", "page-runtime/room/offline-edits.ts"],
  law: {
    id: LAW,
    statement:
      "Across reloads and lost connections the tab and room agree. On reconnect, wait for deletions before answering that connection. Publish each surviving edit once. Keep words with no clear place as private drafts. The editor gets each remote change and none of its own, and a session logs no warning or error. A replica is in the room for the others only once it is present; one presence shows per person, from the tab used last. Close codes end, reload or refuse as they say.",
    authority: "page-runtime/room/collab.ts, page-runtime/room/offline-edits.ts",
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
        let warned = 0;
        console.warn = console.error = () => void warned++;
        try {
          await withFakeTimers(async (timers) => {
            const reach = (state: string) => observe("reach", state);
            reach(h.mode);
            if (h.mode == "session") observe("out", { ...(await session(h, host, timers, reach)), warned });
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
