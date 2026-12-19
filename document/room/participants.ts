// Whoever is in the document: one record for each participant, in one map, and the sockets of their tabs. A
// participant is a user in person, or a user via one of their agents: its key is the user and `via`
// (shared/attribution.ts, Act), so two agents of one user are two participants, and a user's tabs are one. The
// document knows no agent: a participant with a `via` only works on the server, where one in person works in their
// tabs. Nothing else keeps who is in the document: the room asks this file to send its messages (room.ts, `tell`).
//
// A participant has:
//   - its connections: its user's tabs that are joined to the room (a participant with a `via` has none);
//   - whether its user may edit, as the app said last (the right is the user's: every participant of theirs has it);
//   - its name tag, which others see on its edits and its caret: the room holds each tab to it (room.ts);
//   - the texts that it last read here (workspace.ts), which its writes merge from;
//   - the state of its work on the server (`Work`): its calls under way, and its turn;
//   - with a `via`: its presence (its caret, and whether it works), and an undo history of its changes, one step for
//     each call. A user in person has neither here: their tab shows them, and keeps their ⌘Z.
//
// The sockets outlive the open document. A Durable Object that holds its sockets with the hibernation API sleeps
// while they're idle, and wakes for their next message with nothing in memory: no room, no document. So each socket
// carries what it is (its attachment, `Tab`: its user, read-only or not, the epoch of the history it holds, and what
// it hears), and this file joins every socket to the document each time the document opens (`attach`), and lets
// them wait while it's closed:
//
// - a tab's edit (any message but presence) opens the document again, from its journal, and every socket joins it:
//   each tab then gets the room's sync step 1 and sends back anything the room lacks;
// - presence alone (carets, awareness) never opens it: while it's closed, a tab's presence goes straight to the
//   other tabs;
// - a message for every tab (the document's publishing state) reaches the tabs that hear events while it's closed, too.
//
// One socket is a whole tab (an editor's: ?events=1): the room's Yjs messages travel as binary frames, its user's
// events (a rename, the tree, Undo's count) as text frames of JSON. A socket without events (a headless participant,
// y-websocket's client) gets the binary frames only.
//
// Two lifetimes, then. What must stay through a sleep is in the socket's attachment. Everything else here is in
// memory, and goes when the document closes (`detach`): the records, with their undo histories, turns and presence.
//
// Trap: the sockets' four functions (`Sockets`) are the only IO of this file, so that the tests put a document to
// sleep and wake it (tests/unit/document/hibernation.test.ts). The state of a participant's work is one value and one pure
// function (`step`); the class keeps the value, the timers, the undo histories and the presence, and does what each
// step says.

import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import type * as Fiber from "effect/Fiber";
import * as Y from "yjs";
import { byLine } from "../../shared/attribution.ts";
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate, type AwarenessChange } from "../../contracts/room/yjs.ts";
import { MERGE_FELL_BACK, PING, PONG } from "../../contracts/room/socket.ts";
import { later, stop } from "../life/later.ts";
import { mayComment, type Asker, type Person, type Role } from "../model/access.ts";
import { textAt } from "../model/content.ts";
import { SetUndo } from "./undo.ts";
import { colorFor, sameAuthor, type Author } from "../../shared/author.ts";
import type { StoreError } from "../store/storage.ts";
import { Ends } from "./ends.ts";
import { type Connection, type Participant, type Room } from "./room.ts";
import { isAwareness, presenceAs } from "./messages.ts";
import { editorsOnly, readersEvent, readersPresenceMessage } from "../model/editors-only";
import { Workspace } from "./workspace.ts";

/** How long a participant counts as working after its last call ends, unless its turn is said done. */
export const IDLE_MS = 8_000;

// ---------------------------------------------------------------- the state of a participant's work

/**
 * A participant's work on the server. It works while a call runs, and for IDLE_MS after its last call ended (between
 * calls it thinks, and an outside agent never says that its turn is done). `turn`: the id of its turn, which a user's
 * own agent sends with each call.
 *
 *   resting --call--> calls under way --answered (the last one)--> waiting --idle | done--> resting (the run ended)
 *   waiting --call--> calls under way
 */
export interface Work {
  readonly calls: number;
  /** No call runs, and the timer of the idle rule does. */
  readonly waiting: boolean;
  readonly turn: string | null;
}

export const RESTING: Work = { calls: 0, waiting: false, turn: null };

export type WorkEvent =
  /** A call starts; `turn`: its turn's id, or null (an outside agent: the idle rule alone ends its run). */
  | { on: "call"; turn: string | null }
  /** A call ended. */
  | { on: "answered" }
  /** IDLE_MS passed with no call. */
  | { on: "idle" }
  /** Its user's own agent says that the turn is done. */
  | { on: "done" };

/**
 * What the owner does after a step. mark: a new turn began (a version before it, and its place in the undo history).
 * wait: start the idle timer. stop: stop it. ended: the run of calls ended (the lock goes, and a version is cut).
 */
export type WorkEffect = "mark" | "wait" | "stop" | "ended";

export const working = (w: Work): boolean => w.calls > 0 || w.waiting;

export function step(w: Work, e: WorkEvent): { work: Work; effects: WorkEffect[] } {
  switch (e.on) {
    case "call": {
      const effects: WorkEffect[] = [];
      if (e.turn != null && e.turn != w.turn) effects.push("mark");
      if (w.waiting) effects.push("stop");
      return { work: { calls: w.calls + 1, waiting: false, turn: e.turn ?? w.turn }, effects };
    }
    case "answered": {
      const calls = Math.max(0, w.calls - 1);
      return calls ? { work: { ...w, calls }, effects: [] } : { work: { ...w, calls, waiting: true }, effects: ["wait"] };
    }
    case "idle":
      return w.waiting ? { work: { ...w, waiting: false }, effects: ["ended"] } : { work: w, effects: [] };
    case "done":
      // (With a call under way, the idle rule ends the run after it.)
      return w.waiting ? { work: { ...w, waiting: false }, effects: ["stop", "ended"] } : { work: w, effects: [] };
  }
}

// ---------------------------------------------------------------- the participants

/** A turn of a participant: where it began in the undo history, the version before it, and the files it changed. */
interface Turn {
  id: string;
  from: number;
  version: string | null;
  files: Set<string>;
}

interface Entry extends Participant {
  author: Author;
  /** Whether its user may edit, as the app said last (x-erga-access), or as the server's call vouched. */
  edits: boolean;
  /** Its user's tabs that are joined to the open room, by the tab's id. */
  tabs: Map<string, Connection>;
  work: Work;
  timer: { due: number; fiber: Fiber.Fiber<void> } | null;
  /** What it does now, for its presence ("editing index.html"). */
  activity: string | null;
  workspace: Workspace | null;
  /** With a `via`, once it has worked here. */
  presence: Awareness | null;
  undo: SetUndo | null;
  turn: Turn | null;
  /** The version the document was at when its last run of calls ended. */
  lastTurn: Promise<string | null>;
}

/** What Undo can do for a user: how many of their agents' changes it can take back and put back, and their agent's last turn. */
export interface Undoable {
  count: number;
  redo: number;
  turn: { changes: number; files: string[]; version: string | null } | null;
}

/**
 * What a socket is, kept with it (its attachment): its user; read-only or not; `epoch`, the history the tab holds,
 * once it has one; `events`, whether it hears its user's events (and the document's details as it joins).
 */
export type Tab = {
  id: string;
  readOnly: boolean;
  epoch: string | null;
  person: Person;
  /** How the user acts when this socket belongs to a shared agent (x-erga-via): attributes its Yjs edits and presence. */
  via?: string;
  /** The grant id (x-erga-grant) that opened this socket, if any: used to evict its live sockets on revoke. */
  grant?: string;
  /** When what opened this socket ends (x-erga-ends, ms): a sign-in, or an agent's token as the server said last (ends.ts). */
  ends?: number;
  events: boolean;
  /** A viewer's page: it hears what every tab hears, first the version to show, and never joins the room. */
  watch?: boolean;
  /** The editor's shell (?shell=1): hears hello, events, and JSON presence — never joins Yjs sync unless `relay` is set. */
  shell?: boolean;
  /** Parent-fetch relay (?shell=1&relay=1): shell socket also joins Yjs sync and relays binary frames to the frame's MessagePort. */
  relay?: boolean;
  who?: Asker;
  /**
   * It hears that the document's comments changed (?comments=1: the page's editor, page-runtime/room/comments.ts).
   * Only a tab of someone who may comment: a viewer sees no comments, and hears of none.
   */
  comments?: boolean;
  /** It said MERGE_FELL_BACK, which counts once a tab. */
  fellBack?: boolean;
  /** Latest presence states announced by this tab while the document is closed (survives hibernation). */
  presence?: Record<string, Record<string, unknown>>;
};

/** One participant in a shell tab's JSON presence list (client/shell/shell-room.ts). */
export interface ShellPresence {
  client: number;
  user: Author;
  busy?: boolean;
  activity?: string | null;
  cursorPath?: string | null;
  activeAt?: number;
  tab?: string;
}

/** Plain JSON snapshot of everyone currently present in `entries`, for shell sockets. */
function presenceFromStates(entries: Iterable<[number, Record<string, unknown>]>): ShellPresence[] {
  const out: ShellPresence[] = [];
  for (const [client, s] of entries) {
    if (!s?.user) continue;
    const cursor = s.cursor as { path?: unknown; anchor?: unknown } | null | undefined;
    const cursorPath = typeof cursor?.path == "string" && cursor.anchor != null ? cursor.path : null;
    out.push({
      client,
      user: s.user as Author,
      ...(typeof s.busy == "boolean" ? { busy: s.busy } : {}),
      ...(s.activity !== undefined ? { activity: (s.activity as string | null) ?? null } : {}),
      cursorPath,
      ...(typeof s.active == "number" ? { activeAt: s.active } : {}),
      ...(typeof s.tab == "string" ? { tab: s.tab } : {}),
    });
  }
  return out;
}

const presenceOf = (awareness: Awareness): ShellPresence[] => presenceFromStates(awareness.getStates());

/** The presence list as a tab gets it: one that only reads sees no caret in a file for editors only (document/model/editors-only.ts). */
const presenceFor = (readOnly: boolean, list: ShellPresence[]): ShellPresence[] =>
  readOnly ? list.map((p) => (p.cursorPath && editorsOnly(p.cursorPath) ? { ...p, cursorPath: null } : p)) : list;

export interface TabSocket {
  send(message: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
}

/** The tabs' sockets, as the adapter holds them: this file's only IO. */
export interface Sockets<S extends TabSocket> {
  /** Every socket the document has (a Durable Object's, asleep or not). */
  all(): S[];
  /** What a socket is (its attachment); null for one that isn't a tab. */
  tabOf(socket: S): Tab | null;
  /** Keeps what a socket is with it. */
  keep(socket: S, tab: Tab): void;
  /**
   * The room is about to send this socket new content (an edit, presence, an event): false, its person may no longer
   * have it, and it gets nothing (ends.ts, say). The Worker's check (worker/objects/room-socket-queue.ts); none where
   * nobody is removed.
   */
  sending?(socket: S): boolean;
}

/** What the participants need of their document (document/api/host.ts gives it). */
export interface ParticipantsHost {
  isOpen(): boolean;
  /** Opens the document if it isn't (a tab's message after a sleep): false if there's no such document. */
  reopen(): Effect.Effect<boolean, StoreError>;
  /** Something happened: the document stays open a while longer. */
  activity(): void;
  /** The version (and file digests) viewers see now, where the document is closed (it stays closed); null: no document. */
  viewed(): Effect.Effect<{ ver: string; digests?: Record<string, string> } | null, StoreError>;
  /** The version (and file digests) viewers see, for a watcher that joins the open document. */
  greet(tell: (msg: { ver: string; digests?: Record<string, string> }) => void): void;
  /** A person's picture, as their tabs know it. */
  avatarOf(person: Person): string | undefined;
  /** When an agent's grant ends, as the server has it now; null: it is not live. None: an agent's tab ends as a browser's. */
  grantEnds?(login: string, grant: string): Promise<number | null>;
  /** What a tab hears first: the document's details as its user sees them, and its tree. */
  hello(person: Person, canEdit: boolean): Promise<unknown>;
  /** A tab that hears events joined: what else it hears first (the files on their way). */
  joined(send: (msg: unknown) => void): void;
  /** The last tab that may edit left: what they did is a version. */
  left(): void;
  /** Cuts a version (if the document changed since the last one), and answers the version it's at then. */
  cutVersion(): Promise<string | null>;
  /** Sets the document's title from a shell tab's rename card (client/shell/naming.ts). */
  setTitle(title: string): Promise<boolean>;
  /** A browser shell or viewer tab reported a runtime problem on the page. */
  reportProblem?(socketId: string, raw: unknown): void;
  /** A tab that may edit put what it kept in by a plain merge (MERGE_FELL_BACK): counted, by the document. */
  mergeFellBack?(): void;
}

/** A socket call that may find it closed already: nothing to do then. */
const quietly = (f: () => void) => void Result.try(f);

/** A participant's key: its user, and how they act. */
const keyOf = (login: string, via?: string | null) => `${login}\n${via ?? ""}`;

export class Participants<S extends TabSocket = TabSocket> {
  /** The one record of each participant of the open document. */
  private all = new Map<string, Entry>();
  /** The order of the undo steps and the turns, across a user's participants. */
  private seq = 0;
  /** The open document's room; null while the document is closed. `only`: a single file's one path. */
  private open: { room: Room; only: string | null } | null = null;

  /** Each message for a tab goes through it: none once the tab's sign-in or token has ended (ends.ts). */
  private ends: Ends<S>;

  constructor(
    private sockets: Sockets<S>,
    private host: ParticipantsHost
  ) {
    this.ends = new Ends<S>(sockets, host, this);
  }

  private get room(): Room {
    if (!this.open) throw new Error("the document is closed");
    return this.open.room;
  }

  // ---------------------------------------------------------------- the sockets: joined to the room while it's open

  /** The document's room opened: the participants are of this room, until `detach`, and their tabs get its messages. */
  opened(room: Room, only: string | null): void {
    this.open = { room, only };
    room.tell = (message, except) => {
      for (const e of this.all.values()) for (const conn of e.tabs.values()) if (conn !== except) conn.send(message);
    };
    // (A tab that only reads and holds the room's doc loads again: document/model/editors-only.ts.)
    room.readersStale = () => {
      for (const socket of this.sockets.all()) {
        const tab = this.sockets.tabOf(socket);
        if (tab?.readOnly && this.connOf(tab)) quietly(() => socket.close(4409, "editors-only files moved"));
      }
    };
    room.awareness.on("update", () => this.broadcastPresence(room));
  }

  /** The document opened (again): every socket joins it; one holding another history is closed (the tab reloads). */
  attach(): void {
    for (const socket of this.sockets.all()) if (!this.join(socket)) quietly(() => socket.close(4409, "stale epoch"));
  }

  /** The document closed: the sockets wait for it to open again, and what was in memory goes. */
  detach(): void {
    for (const e of this.all.values()) {
      if (e.timer) stop(e.timer.fiber);
      e.undo?.destroy();
      e.presence?.destroy();
    }
    this.all.clear();
    this.open = null;
    this.lastShellPresence = "";
  }

  /**
   * A new socket, or one waiting, joins the open document (while it's closed, it waits); false if it holds another
   * epoch's history (it's refused, never merged). Someone who may only view joins read-only: they see every edit, and
   * theirs go nowhere. Each edit that the socket sends is its user's (the room names it from the connection).
   */
  join(socket: S, tab = this.sockets.tabOf(socket)): boolean {
    if (!tab || !this.open || this.connOf(tab)) return true;
    const { room } = this.open;
    const send = (m: string | Uint8Array) => this.ends.say(socket, tab, m);
    // (Who only reads hears each message without the files for editors only: document/model/editors-only.ts.)
    const json = (msg: unknown) => {
      const shown = tab.readOnly ? readersEvent(msg) : msg;
      if (shown != null) send(JSON.stringify(shown));
    };
    // A watcher (a viewer's page): first the version to show; it never joins the room.
    if (tab.watch) {
      this.host.greet((msg) => json({ type: "view", ...msg }));
      return true;
    }
    // A join can beat a late timer. Both the shell and the page get the room's current presence below.
    for (const e of this.all.values()) this.expire(e);
    // The editor's shell (?shell=1): hears hello, its user's events, and JSON presence — never joins Yjs sync unless relay=1.
    if (tab.shell && !tab.relay) {
      this.of(tab.person, null, this.mine(tab.person.id).length ? undefined : !tab.readOnly);
      if (tab.events) {
        this.sayHello(socket, tab, json);
        this.host.joined(json);
      }
      json({ type: "presence", list: presenceFor(tab.readOnly, presenceOf(room.awareness)) });
      return true;
    }
    if (tab.epoch && tab.epoch != room.epoch) return false;
    // A tab that joins as the document wakes brings no request: what its user may do is what its socket says.
    const e = this.of(tab.person, tab.via ?? null, this.mine(tab.person.id).length ? undefined : !tab.readOnly, tab.grant) as Entry;
    // A tab that hears events (an editor's) first hears what it needs to start: the document's details as its user
    // sees them, and its tree (document/api/http.ts, hello). Its user's events come over the same socket, as text.
    if (tab.events) {
      this.sayHello(socket, tab, json);
      this.host.joined(json);
    }
    if (tab.shell) json({ type: "presence", list: presenceFor(tab.readOnly, presenceOf(room.awareness)) });
    const conn = room.connect(e, send, { epoch: tab.epoch, readOnly: tab.readOnly });
    if (!conn) return false;
    // From now on it holds this history: after a sleep, it may only join this epoch again.
    if (tab.epoch != room.epoch) this.sockets.keep(socket, { ...tab, epoch: room.epoch });
    e.tabs.set(tab.id, conn);
    return true;
  }

  /**
   * A tab's hello. Its page does nothing before it (client/shell/shell-room.ts), so a tab that cannot have one is
   * closed: it tries again, after a longer wait each time (shared/socket-phase.ts).
   */
  private sayHello(socket: S, tab: Tab, json: (msg: unknown) => void): void {
    void this.host.hello(tab.person, !tab.readOnly).then(json, () => quietly(() => socket.close(4500, "no hello")));
  }

  /** The connection of a tab that is joined to the room. */
  private connOf(tab: Tab): Connection | undefined {
    return this.all.get(keyOf(tab.person.id, tab.via))?.tabs.get(tab.id);
  }

  /**
   * A viewer's page (a watcher) connects. On an open document it joins as any tab does. A closed document stays closed,
   * with no room loaded for someone who only reads: the page hears the version kept with the files, and joins when
   * the document opens (attach). `accept` makes the socket, once there is a document; null: there's none.
   */
  watch(tab: Tab, accept: () => S): Effect.Effect<S | null, StoreError> {
    const self = this;
    return Effect.gen(function* () {
      if (!self.host.isOpen()) {
        const got = yield* self.host.viewed();
        if (got == null) return null;
        // (Still closed: with no version kept, working it out opened the document.)
        if (!self.host.isOpen()) {
          const socket = accept();
          self.ends.say(socket, tab, JSON.stringify(tab.readOnly ? readersEvent({ type: "view", ...got }) : { type: "view", ...got }));
          return socket;
        }
      }
      if (!(yield* self.host.reopen())) return null;
      const socket = accept();
      self.join(socket, tab);
      return socket;
    });
  }

  /** A message from a tab: binary, the room's; text, only PING (where nothing answered it for us). */
  message(socket: S, data: Uint8Array | string): Effect.Effect<void, StoreError> {
    const self = this;
    return Effect.gen(function* () {
      const tab = self.sockets.tabOf(socket);
      // (An agent's tab past the end it knew says on once the server answers that its token lives.)
      const over = tab && self.ends.over(socket, tab);
      if (!tab || (over && !(yield* Effect.promise(() => over)))) return;
      if (typeof data == "string") {
        if (data == PING) {
          quietly(() => socket.send(PONG));
          return;
        }
        if (data == MERGE_FELL_BACK) {
          if (!tab.readOnly && !tab.watch && !tab.fellBack) {
            self.sockets.keep(socket, { ...tab, fellBack: true });
            self.host.mergeFellBack?.();
          }
          return;
        }
        if (tab.shell || tab.watch) {
          let msg: { type?: unknown; id?: unknown; title?: unknown } | null = null;
          try {
            msg = JSON.parse(data);
          } catch {
            return;
          }
          if (msg?.type == "problem") {
            self.host.reportProblem?.(tab.id, msg);
            return;
          }
          if (tab.shell && !tab.readOnly && msg?.type == "title" && typeof msg.id == "number" && typeof msg.title == "string") {
            if (!self.host.isOpen() && !(yield* self.host.reopen())) return quietly(() => socket.close(4404, "document deleted"));
            self.host.activity();
            const ok = yield* Effect.promise(() => self.host.setTitle(msg.title as string));
            quietly(() => socket.send(JSON.stringify({ type: "title-ack", id: msg.id, ok })));
          }
        }
        return;
      }
      // A watcher or non-relay shell tab only listens.
      if (tab.watch || (tab.shell && !tab.relay)) return;
      let conn = self.connOf(tab);
      if (!conn) {
        // Presence while the document is closed: to the other tabs, with the name of its socket, and nothing opens.
        // Bytes that are no presence close their socket, as the open room does, and reach no other tab.
        if (isAwareness(data) && !self.host.isOpen()) {
          const author = self.tag(tab.person, tab.via);
          const nextPresence: Record<string, Record<string, unknown>> = { ...(tab.presence ?? {}) };
          let kept = 0;
          const presence = presenceAs(data, author, (client, state) => {
            const key = String(client);
            for (const other of self.sockets.all()) {
              const ot = self.sockets.tabOf(other);
              if (!ot || ot.id == tab.id || !ot.presence || !Object.hasOwn(ot.presence, key)) continue;
              const ownerUser = ot.presence[key]?.user as Author | undefined;
              if (ownerUser && (ownerUser.user != author.user || ownerUser.kind != author.kind)) return false;
            }
            if (state == null && !Object.hasOwn(nextPresence, key)) return false;
            if (state == null) delete nextPresence[key];
            else nextPresence[key] = state.user == null ? state : { ...state, user: author };
            kept++;
            return true;
          });
          if (!presence) return quietly(() => socket.close(4400, "malformed message"));
          if (kept > 0) {
            self.sockets.keep(socket, { ...tab, presence: nextPresence });
            self.relay(socket, tab.id, presence);
            self.broadcastClosedPresence();
          }
          return;
        }
        if (!(yield* self.host.reopen())) return quietly(() => socket.close(4404, "document deleted"));
        // Joined as it opened (attach); one refused there is closed.
        if (!self.connOf(tab) && !self.join(socket)) return quietly(() => socket.close(4409, "stale epoch"));
        conn = self.connOf(tab);
      }
      if (!conn) return;
      if (!(yield* self.room.texts.take(conn, data))) return quietly(() => socket.close(4400, "malformed message"));
      if (!isAwareness(data)) self.host.activity();
    });
  }

  /** A socket closed. */
  closed(socket: S): void {
    const tab = this.sockets.tabOf(socket);
    if (tab && !this.open && tab.presence && Object.keys(tab.presence).length) {
      this.sockets.keep(socket, { ...tab, presence: {} });
      this.broadcastClosedPresence(socket);
    }
    const conn = tab && this.connOf(tab);
    if (!conn) return;
    this.all.get(keyOf(tab.person.id, tab.via))!.tabs.delete(tab.id);
    conn.close();
    // When the last tab that may edit leaves, what they did is a version.
    if (conn.readOnly) return;
    for (const e of this.all.values()) for (const other of e.tabs.values()) if (!other.readOnly) return;
    this.host.left();
  }

  /**
   * The document's permissions changed: a tab whose user may no longer open it is closed (4403: the page opens again,
   * and says so); one whose user may edit now, or no longer, or who heard of the comments and may no longer comment, is
   * closed to join again as they may now (4408: the tab comes back by itself); every other tab hears it
   * ({ type: "access" }).
   */
  async permissionsChanged(roleOf: (who: Asker) => Promise<Role | null>): Promise<void> {
    const checked = new Set<string>();
    for (const socket of this.sockets.all()) {
      const tab = this.sockets.tabOf(socket);
      if (!tab?.who) continue;
      const role = await roleOf(tab.who);
      const edits = role == "owner" || role == "editor";
      for (const e of this.mine(tab.person.id)) e.edits = edits;
      checked.add(tab.person.id);
      if (!role) quietly(() => socket.close(4403, "not shared"));
      // A tab that holds the room without the files for editors only, and may edit now, loads again to have them: a
      // join again would keep its doc, whose state already counts their pieces (document/model/editors-only.ts).
      else if (edits && tab.readOnly && !tab.watch && this.connOf(tab)) quietly(() => socket.close(4409, "may edit now"));
      else if ((!tab.watch && edits == tab.readOnly) || (tab.comments && !mayComment(role)))
        quietly(() => socket.close(4408, "role changed"));
    }
    for (const e of this.all.values()) {
      if (checked.has(e.act.login)) continue;
      const role = await roleOf({ login: e.act.login });
      const edits = role == "owner" || role == "editor";
      for (const m of this.mine(e.act.login)) m.edits = edits;
      checked.add(e.act.login);
    }
    this.tellAll({ type: "access" });
  }

  /**
   * Closes every live or hibernated socket for `login` (or only those carrying `grant`, when given) with 4403
   * ("revoked"), detaching them from the room right away without opening a closed document. Returns how many closed.
   */
  evict(login: string, grant?: string): number {
    return this.closeTabs(login, grant, 4403, "revoked");
  }

  /**
   * As evict, but to come back (1013): the directory didn't answer whether they may still read it
   * (worker/objects/room-socket-queue.ts). The page reconnects, and is let in again as it may then.
   */
  recheck(login: string, grant?: string): number {
    return this.closeTabs(login, grant, 1013, "can't check access now");
  }

  private closeTabs(login: string, grant: string | undefined, code: number, reason: string): number {
    const who = login.toLowerCase();
    let count = 0;
    for (const socket of this.sockets.all()) {
      const tab = this.sockets.tabOf(socket);
      if (!tab || (tab.who?.login ?? tab.person.id).toLowerCase() != who) continue;
      if (grant != null && tab.grant != grant) continue;
      this.closed(socket);
      quietly(() => socket.close(code, reason));
      count++;
    }
    return count;
  }

  /** A message for every tab that hears events, whoever's (a new version, a rename, its publishing state). Opens nothing. */
  tellAll(msg: unknown): void {
    const text = JSON.stringify(msg);
    // (Who only reads hears it without the files for editors only, or not at all: document/model/editors-only.ts.)
    const shown = readersEvent(msg);
    const read = shown == null ? null : JSON.stringify(shown);
    for (const socket of this.sockets.all()) {
      const tab = this.sockets.tabOf(socket);
      if (!tab?.events) continue;
      if (!tab.readOnly) this.ends.say(socket, tab, text);
      else if (read != null) this.ends.say(socket, tab, read);
    }
  }

  /** A message for a user's own tabs (an editor's: not a watcher, which hears only what every tab does). */
  tell(login: string, msg: unknown): void {
    const text = JSON.stringify(msg);
    for (const socket of this.tabsOf(login)) this.ends.say(socket, this.sockets.tabOf(socket), text);
  }

  /** A user's own tabs: the sockets that hear their events. */
  tabsOf(login: string): S[] {
    return this.sockets.all().filter((socket) => {
      const tab = this.sockets.tabOf(socket);
      return !!tab && tab.events && !tab.watch && !tab.via && tab.person.id == login;
    });
  }

  /** The document's comments changed: the tabs that hear it read them again. Opens nothing. */
  commentsChanged(only?: string): void {
    for (const socket of this.sockets.all()) {
      const tab = this.sockets.tabOf(socket);
      if (tab?.comments && (!only || tab.person.id == only)) this.ends.say(socket, tab, JSON.stringify({ type: "comments" }));
    }
  }

  private broadcastPresence(room: Room): void {
    if (this.open?.room !== room) return;
    this.sendShellPresence(presenceOf(room.awareness));
  }

  private broadcastClosedPresence(except?: S): void {
    if (this.open) return;
    const entries: [number, Record<string, unknown>][] = [];
    for (const s of this.sockets.all()) {
      if (s === except) continue;
      const t = this.sockets.tabOf(s);
      if (!t?.presence) continue;
      for (const [cid, st] of Object.entries(t.presence)) entries.push([Number(cid), st]);
    }
    this.sendShellPresence(presenceFromStates(entries));
  }

  private lastShellPresence = "";

  private sendShellPresence(list: ShellPresence[]): void {
    const shells = this.sockets.all().filter((s) => this.sockets.tabOf(s)?.shell);
    if (!shells.length) {
      this.lastShellPresence = "";
      return;
    }
    const text = JSON.stringify({ type: "presence", list });
    if (text == this.lastShellPresence) return;
    this.lastShellPresence = text;
    const shown = JSON.stringify({ type: "presence", list: presenceFor(true, list) });
    for (const socket of shells) {
      const tab = this.sockets.tabOf(socket);
      this.ends.say(socket, tab, tab?.readOnly ? shown : text);
    }
  }

  private relay(from: S, id: string, data: Uint8Array): void {
    for (const socket of this.sockets.all()) {
      if (socket === from) continue;
      const tab = this.sockets.tabOf(socket);
      if (tab && tab.id != id && !tab.watch && (!tab.shell || tab.relay))
        this.ends.say(socket, tab, tab.readOnly ? readersPresenceMessage(data) : data);
    }
  }

  // ---------------------------------------------------------------- the participants of the open document

  /**
   * The participant for a user, in person or via one of their agents: made the first time. `edits`: whether the user
   * may edit, when the caller knows (the app said so, or the server's own call checked it): every participant of
   * theirs has that right then.
   */
  of(user: Person, via?: string | null, edits?: boolean, grant?: string | null): Participant {
    const mine = this.mine(user.id);
    if (edits != null) for (const e of mine) e.edits = edits;
    const key = keyOf(user.id, via);
    const author = this.tag(user, via);
    const had = this.all.get(key);
    if (had) {
      // (Who they are as the app says it now: a call of the server's own knows only the login.)
      if ((user.name != user.id || user.avatar) && !sameAuthor(had.author, author)) had.author = author;
      if (grant != null) had.act.grant = grant;
      return had;
    }
    const e: Entry = {
      act: { login: user.id, ...(via ? { via } : {}), ...(grant ? { grant } : {}) },
      author,
      edits: edits ?? mine[0]?.edits ?? false,
      canEdit: () => e.edits,
      tabs: new Map(),
      work: RESTING,
      timer: null,
      activity: null,
      workspace: null,
      presence: null,
      undo: null,
      turn: null,
      lastTurn: Promise.resolve(null),
    };
    this.all.set(key, e);
    return e;
  }

  /** A user's participants: in person, and via each of their agents. */
  private mine(login: string): Entry[] {
    return [...this.all.values()].filter((e) => e.act.login == login);
  }

  /** The name tag of a user in person, or via one of their agents: what the others see on their edits and their caret. */
  private tag(user: Person, via?: string | null): Author {
    if (via) return { user: user.id, name: byLine(user.name, via), color: colorFor(user.id, true), kind: "agent", via };
    const avatar = this.host.avatarOf(user);
    return { user: user.id, name: user.name, color: colorFor(user.id), kind: "person", ...(avatar ? { avatar } : {}) };
  }

  /** The participant's view of the text: the texts that it last read, and its edits (workspace.ts). */
  workspace(p: Participant): Workspace {
    const e = p as Entry;
    return (e.workspace ??= new Workspace(this.room, e, this.open?.only ?? null, (path, anchor, head) =>
      this.present(e, { cursor: { path, anchor: Y.relativePositionToJSON(anchor), head: head && Y.relativePositionToJSON(head) } })
    ));
  }

  /** Whether any participant is in the middle of its work on the server. */
  working(): boolean {
    for (const e of this.all.values()) if (working(e.work)) return true;
    return false;
  }

  /**
   * Runs one call of a participant's work. `turn`: its turn's id (null: none). `changes`: it changes the document.
   * Throws if the participant may only view, before anything runs.
   */
  async during<A>(p: Participant, call: { turn: string | null; activity: string; changes: boolean }, run: () => Promise<A>): Promise<A> {
    const e = p as Entry;
    const { room } = this;
    if (call.changes) {
      const no = room.refusal(e);
      if (no) throw new Error(no.message);
      // Its undo history starts before its first change.
      if (e.act.via) this.history(e);
    }
    this.expire(e);
    e.activity = call.activity;
    try {
      // go counts the call before it tells the tabs. Even a failure telling them must release that call.
      const { marked } = this.go(e, { on: "call", turn: call.turn });
      if (marked) await marked;
      const answer = await run();
      // What the call changed is in the journal before its answer: with nobody in the room, no tab holds it.
      if (call.changes) await Effect.runPromise(room.save);
      return answer;
    } finally {
      e.activity = "working";
      this.go(e, { on: "answered" });
    }
  }

  /** The participant's turn is done (its user's own agent says so): it works here no more. */
  done(p: Participant): void {
    const e = p as Entry;
    const { effects } = this.go(e, { on: "done" });
    if (!effects.includes("ended") && e.work.calls == 0) {
      const before = e.lastTurn;
      e.lastTurn = this.host.cutVersion().catch(() => before);
    }
  }

  /** A call changed a file, up to `at`: one undo step for each call, its turn's files, and its caret where it last wrote. */
  edited(p: Participant, path: string, at: number): void {
    const e = p as Entry;
    e.undo?.settle();
    this.told(e);
    if (e.turn && e.turn.id == e.work.turn) e.turn.files.add(path);
    const t = textAt(this.room.doc, path);
    if (t)
      this.present(e, { cursor: { path, anchor: Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(t, at)), head: null } });
  }

  /** The version the document was at when the participant's last run of calls ended; null before its first. */
  lastTurn(p: Participant): Promise<string | null> {
    return (p as Entry).lastTurn;
  }

  // ---------------------------------------------------------------- undo, for a user: the changes of their agents

  /** What Undo and Redo can do for a user, and their agent's last turn (or the one under way). */
  undoable(login: string): Undoable {
    const mine = this.histories(login);
    const e = this.turnOf(login);
    return {
      count: mine.reduce((n, x) => n + x.undo!.count("undo"), 0),
      redo: mine.reduce((n, x) => n + x.undo!.count("redo"), 0),
      turn: e?.turn
        ? { changes: Math.max(0, (e.undo?.count("undo") ?? 0) - e.turn.from), files: [...e.turn.files].sort(), version: e.turn.version }
        : null,
    };
  }

  /**
   * Takes back the newest change of the user's agents (one call), if any; or puts back the one taken back last.
   * `why`: it can't now (another participant holds the lock for source edits, or the user may only view).
   */
  replay(login: string, which: "undo" | "redo"): { ok: boolean; why?: string } {
    const at = (e: Entry) => e.undo!.newest(which);
    const newest = this.histories(login)
      .filter((e) => at(e) >= 0)
      .sort((a, b) => at(b) - at(a))[0];
    if (!newest) return { ok: false };
    const no = this.room.refusal(newest);
    return no ? { ok: false, why: no.message } : { ok: this.step(newest, which) };
  }

  /** Takes back every change of the user's agent's last turn that Undo still can, at once: how many. */
  undoTurn(login: string): number {
    const e = this.turnOf(login);
    let n = 0;
    while (e?.turn && e.undo && e.undo.count("undo") > e.turn.from && this.step(e, "undo")) n++;
    return n;
  }

  /** The user's participants that have an undo history. */
  private histories(login: string): Entry[] {
    return this.mine(login).filter((e) => e.undo);
  }

  /** The user's participant that has a turn (their own agent's). */
  private turnOf(login: string): Entry | undefined {
    return this.mine(login).find((e) => e.turn);
  }

  private history(e: Entry): SetUndo {
    // One step for each call: its changes merge until the call ends (edited, settle).
    // (A file that the participant made: its text and its path, so that Undo takes back both.)
    return (e.undo ??= new SetUndo(this.room.doc, e, () => ++this.seq));
  }

  /**
   * Undo or Redo of one step of a participant, through the room's door: the change is the participant's, also when
   * it only deletes, and it changes only the participant's own text (what anyone typed since stays). The history
   * files the step on the other stack only if its flag is still on when the transaction ends, after undo()/redo()
   * turned it off: so it is turned on again until then.
   */
  private step(e: Entry, which: "undo" | "redo"): boolean {
    const undo = e.undo!;
    if (undo.newest(which) < 0 || this.room.refusal(e)) return false;
    this.room.as(e, () => undo.take(which), undo);
    // A call still under way goes on in a step of its own.
    undo.settle();
    this.told(e);
    return true;
  }

  /** The user's tabs hear Undo's and Redo's counts as they change. */
  private told(e: Entry): void {
    if (!e.undo) return;
    const { count, redo } = this.undoable(e.act.login);
    this.tell(e.act.login, { type: "undoable", count, redo });
  }

  // ---------------------------------------------------------------- the owner of each participant's work

  /** If the idle timer is overdue, end the run before anyone sees or extends it. A running call has no timer. */
  private expire(e: Entry): boolean {
    if (!e.timer || Date.now() < e.timer.due) return false;
    stop(e.timer.fiber);
    e.timer = null;
    this.go(e, { on: "idle" });
    return true;
  }

  /** Takes a step of a participant's work, and does what it says. Answers the effects. */
  private go(e: Entry, event: WorkEvent): { effects: WorkEffect[]; marked: Promise<void> | null } {
    const starting = event.on == "call" && !working(e.work);
    const { work, effects } = step(e.work, event);
    e.work = work;
    let marked: Promise<void> | null = null;
    for (const f of effects) {
      if ((f == "stop" || f == "wait") && e.timer) stop(e.timer.fiber);
      if (f == "mark") {
        // Record the new turn before announcing it: even if that fails, later calls use this turn for Undo.
        const turn: Turn = { id: work.turn!, from: e.undo?.count("undo") ?? 0, version: null, files: new Set() };
        e.turn = turn;
        this.seq++;
        marked = this.host
          .cutVersion()
          .catch(() => null)
          .then((version) => {
            turn.version = version;
          });
      } else if (f == "stop") e.timer = null;
      else if (f == "wait") {
        e.timer = {
          due: Date.now() + IDLE_MS,
          fiber: later(IDLE_MS, () => {
            e.timer = null;
            this.go(e, { on: "idle" });
          }),
        };
      } else if (f == "ended") {
        // The run of calls ended: the document cuts a version of it.
        const before = e.lastTurn;
        e.lastTurn = this.host.cutVersion().catch(() => before);
      }
    }
    // The idle avatar badge uses the last edit's position. A new run must not revive it as a live caret.
    const on = working(work);
    this.present(e, { busy: on, activity: on ? (e.activity ?? "working") : null, ...(starting ? { cursor: null } : {}) });
    return { effects, marked };
  }

  /**
   * The presence of a participant with a `via`: its name tag, its caret and whether it works, for every tab. It is a
   * real Awareness with a client number of its own, which renews its state while the room is open; the room's
   * Awareness takes each update, as it takes a tab's.
   */
  private present(e: Entry, patch: Record<string, unknown>): void {
    if (!e.act.via) return;
    let aw = e.presence;
    if (!aw) {
      aw = e.presence = new Awareness(new Y.Doc());
      const mine = aw;
      aw.on("update", ({ added, updated, removed }: AwarenessChange) => {
        // A renewal after the deadline publishes the idle state instead (expire calls present).
        if (updated.length && this.expire(e)) return;
        applyAwarenessUpdate(this.room.awareness, encodeAwarenessUpdate(mine, [...added, ...updated, ...removed]), e);
      });
      aw.setLocalState({ user: e.author, busy: false, activity: null, cursor: null });
    }
    aw.setLocalState({ ...aw.getLocalState(), user: e.author, ...patch });
  }
}
