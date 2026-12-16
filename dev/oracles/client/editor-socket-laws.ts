// Oracle for the editor's start and its socket, as the app tab relays them to the document's frame
// (client/shell/shell-room.ts, page-runtime/room/port-socket.ts).
//
// The frame holds no socket: the tab's shell has one, and the room's messages go between it and the frame's editor
// over a port. The shell also asks for the start (GET /api/start: the hello and the room's whole state) beside its
// socket; the frame's editor opens from that answer, and the socket joins when it is up. The law, for any order of the
// start's answer, the frame, the socket and its hello (or a hello that the server cannot make), typing, a socket that
// drops, tries that the network refuses (the shell's waits have a jitter, drawn by the history; the frame's have none),
// a server that restarts (with its history or without), a demotion and a removal:
//
//   1. the editor never starts from an answer that was refused or says "may not edit";
//   2. nothing typed is lost or doubled: what an editor typed is in the room one time, once their socket has joined;
//   3. a socket of another history than the one the tab holds is refused, and nothing of the tab's merges into the room.
//
// The real target is the real code on both sides, in one process: ShellRoom, the port's socket and Collab for the tab;
// Participants and Room on storage in memory for the server. Only the wires are this file's: the socket (the network
// lets it through when a step says so), the port (a MessageChannel's rules, delivered in order), and the timers (a
// clock that a step moves). The toy is the law as a small machine. Both run each history; they must agree.
//
// The frame back after the next socket's hello (Pete's words typed offline, 2026-12-11) needs the shell's wait to end
// before the frame's: a jitter near 0, and enough refused tries that the frame's wait reaches its cap. Random histories
// reached it in 0 of 3 runs; the fixed history "typed-offline-the-frame-back-after-the-socket's-hello" is its catch, and
// so is tests/unit/client/shell-room.test.ts.
//
// Limits: one person, one tab, one page. A page that loads again after a refusal (the browser's kept replica, adopt)
// is not here: tests/unit/document/stored.test.ts and tests/e2e/sync/restart.e2e.ts hold that. The start's answer is
// made as document/api/http.ts makes it (the hello for the person's role, the room's state); the route's own check of
// who asks is held by tests/unit/server/own-origin.test.ts.

import { ChangeSet } from "@codemirror/state";
import { Arbitrary, Schema } from "effect";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import * as Y from "yjs";
import { ShellRoom } from "../../../client/shell/shell-room.ts";
import type { Hello } from "../../../contracts/http/document.ts";
import { encodeStart, type StartPart } from "../../../contracts/room/socket.ts";
import { textAt } from "../../../document/model/content.ts";
import { Participants, type Tab, type TabSocket } from "../../../document/room/participants.ts";
import { Room } from "../../../document/room/room.ts";
import { FileStore, fileStoreOf, KEYS, StateStore, stateStoreOf } from "../../../document/store/storage.ts";
import { Collab } from "../../../page-runtime/room/collab.ts";
import { makePortSocket } from "../../../page-runtime/room/port-socket.ts";
import { MemoryStorage } from "../../../tests/helpers/memory-store.ts";
import { defineOracle, differs, type Observation, type OracleTarget, pass, violation } from "../index.ts";
import "./live-socket-room-protocol.ts";
import "./page-frame-tools-protocol.ts";
import "./shell-room-protocol.ts";

const LAW = "editor-start-and-socket";
const PAGE = "index.html";
const ADA = { user: "ada", name: "Ada", color: "#2f6fec", kind: "person" as const };

const StepSchema = Schema.Union([
  /** The server answers the start's request, as the person's role is now. */
  Schema.Struct({ op: Schema.Literal("serve") }),
  /** That answer reaches the tab. */
  Schema.Struct({ op: Schema.Literal("deliver") }),
  /** The document's frame starts: the port, and the editor's replica on it. */
  Schema.Struct({ op: Schema.Literal("attach") }),
  /** The network lets the tab's socket through to the server (its first, or the next one that it tries): it joins the room. */
  Schema.Struct({ op: Schema.Literal("socket") }),
  /** The network refuses the tab's next try at once, as a browser offline does: the socket never opens. */
  Schema.Struct({ op: Schema.Literal("refuse") }),
  /** The server's hello on that socket arrives (it comes after the room's first messages: the server looks the person up for it). */
  Schema.Struct({ op: Schema.Literal("hello") }),
  /** The server cannot make that hello (its lookup of the person fails): it closes the socket. */
  Schema.Struct({ op: Schema.Literal("nohello") }),
  /** The person types (if they have an editor). */
  Schema.Struct({ op: Schema.Literal("type") }),
  /** The socket drops. */
  Schema.Struct({ op: Schema.Literal("drop") }),
  /** The browser goes offline: both the shell and the frame hear the browser's `offline` event. */
  Schema.Struct({ op: Schema.Literal("offline") }),
  /** The server restarts: as a deploy does (its history stored), or as a crash that loses the room's history. */
  Schema.Struct({ op: Schema.Literal("restart"), lose: Schema.Boolean }),
  /** The person may only view from now on. */
  Schema.Struct({ op: Schema.Literal("demote") }),
  /** The person is removed. */
  Schema.Struct({ op: Schema.Literal("remove") }),
]);
type Step = typeof StepSchema.Type;
/** In a history, also: the server lets the socket in and it closes before its hello, this many times in a row. */
const FlapSchema = Schema.Struct({ op: Schema.Literal("flap"), times: Schema.Literals([1, 2, 3, 4]) });
/** In a history, also: the network refuses the tab's tries this many times in a row (offline: the waits reach their longest). */
const RefusedSchema = Schema.Struct({ op: Schema.Literal("refused"), times: Schema.Literals([2, 4, 8]) });
const HistorySchema = Schema.Struct({
  steps: Schema.Array(Schema.Union([StepSchema, FlapSchema, RefusedSchema])).check(Schema.isMaxLength(12)),
  /**
   * What Math.random gives, in turn: the shell's wait before its next try has a jitter of its own (shell-room.ts), the
   * frame's has none. A wait of the frame's that ends after the shell's next socket said hello is a history of its own.
   */
  jitter: Schema.Array(Schema.Literals([0, 0.25, 0.5, 0.75, 0.99])).check(Schema.isMinLength(1), Schema.isMaxLength(4)),
});
type History = typeof HistorySchema.Type;
type Plan = { steps: readonly Step[]; jitter: readonly number[] };

/** Each history ends the same way: the answer comes, the frame starts, and the socket gets its tries. */
const CLOSING: readonly Step[] = [
  { op: "serve" },
  { op: "deliver" },
  { op: "attach" },
  { op: "socket" },
  { op: "hello" },
  { op: "socket" },
  { op: "hello" },
  { op: "socket" },
  { op: "hello" },
  { op: "socket" },
  { op: "hello" },
];
const resolve = (h: History): Plan => ({
  steps: [
    ...h.steps.flatMap((s): Step[] =>
      s.op == "flap"
        ? Array.from({ length: s.times }, () => [{ op: "socket" }, { op: "drop" }] as Step[]).flat()
        : s.op == "refused"
          ? Array.from({ length: s.times }, (): Step => ({ op: "refuse" }))
          : [s]
    ),
    ...CLOSING,
  ],
  jitter: h.jitter,
});

type Role = "editor" | "viewer" | "none";
/** What both targets say at the end of a history. */
interface Final {
  /** What the start's answer was when the server made it. */
  served: "editor" | "viewer" | "refused";
  /** The tab's shell took its first hello from the start's answer. */
  shellFromStart: boolean;
  /** The frame's editor was given the room's state from the start's answer. */
  frameFromStart: boolean;
  /** The frame's editor has a state (it shows, and takes keys). */
  editor: boolean;
  /** How the tab's socket ended, if it did: the page loads again, or it gave up. */
  end: "reload" | "refused" | null;
  /** The numbers of what the person typed. */
  typed: number[];
  /** Of those, the ones typed while they could edit and the tab was alive. */
  asEditor: number[];
  /** The room's page at the end: how many headings, and each typed number in it with how often. */
  room: { h1: number; tokens: [number, number][] };
}
const token = (k: number) => ` ~${k}~`;
const count = (text: string, part: string) => text.split(part).length - 1;

// ------------------------------------------------------------------------------------------------ the toy: the law

function toy(plan: Plan): { final: Final; reach: string[] } {
  const reach = new Set<string>();
  let role: Role = "editor",
    epoch = 0;
  /** The typed numbers in the room, and in its files (what a room that lost its history starts from). */
  let room = new Set<number>(),
    stored = new Set<number>();
  let served: { kind: Final["served"]; epoch: number } | null = null;
  let delivered = false,
    attached = false;
  /**
   * The tab: the history its shell holds; its shell's first hello; `unchecked`, the start's history not yet checked
   * against a socket's hello; `startBytes`, the start's state for the frame, until a socket's hello.
   */
  let held: number | null = null,
    greeted = false,
    unchecked = false,
    startBytes = false;
  /** The socket; `joined`: it said its hello, and only from then on is it the frame's. */
  let conn: "editor" | "viewer" | null = null,
    helloDue = false,
    joined = false,
    firstSocket = true,
    fails = 0;
  /** The socket closed under the tab: one more failure, counted from its last hello (shared/socket-phase.ts). */
  const cut = () => {
    // (To a frame that was never in, three sockets that never opened are a refusal. These opened.)
    if (conn && !joined && attached && !editor && ++unheard == 3) reach.add("three-sockets-closed-before-a-hello");
    if (conn) fails++;
    conn = null;
    helloDue = joined = false;
  };
  /** The frame's editor is on the socket: it has the room's state, and what an editor typed goes to the room. */
  const onSocket = () => {
    frameKnows = editor = true;
    if (conn != "editor") return;
    if (mine.some((k) => !room.has(k))) reach.add("typed-before-socket-arrives");
    for (const k of mine) room.add(k);
  };
  let end: Final["end"] = null;
  let shellFromStart = false,
    frameFromStart = false,
    frameKnows = false,
    editor = false,
    unheard = 0;
  const mine: number[] = [],
    asEditor: number[] = [];
  let next = 0;
  /** The frame hears of the start one time: its state, while the shell has it and no socket said hello. */
  const tellFrame = () => {
    if (frameKnows) return;
    frameKnows = true;
    if (startBytes) {
      frameFromStart = editor = true;
      reach.add("editor-from-start");
    }
  };
  for (const s of plan.steps) {
    if (s.op == "serve") {
      if (!served) served = { kind: role == "none" ? "refused" : role, epoch };
      if (served.kind != "editor") reach.add(`start-${served.kind}`);
    } else if (s.op == "deliver") {
      if (!served || delivered) continue;
      delivered = true;
      // An editor's answer that comes too late is not used: a socket said hello already, or the tab's socket ended.
      if (served.kind == "editor" && (greeted || end)) reach.add(end ? "start-after-the-socket-ended" : "start-after-a-hello");
      if (served.kind == "editor" && !greeted && !end) {
        greeted = shellFromStart = unchecked = true;
        held = served.epoch;
        startBytes = true;
      }
      if (attached) tellFrame();
    } else if (s.op == "attach") {
      if (attached) continue;
      attached = true;
      if (delivered) tellFrame();
      // A socket that said hello is the frame's: it waits no more for the start, and takes the room's state.
      if (conn && joined) onSocket();
    } else if (s.op == "socket") {
      if (end || conn) continue;
      // (The first socket names no history: it opens before anything is known.)
      const names: number | null = firstSocket ? null : held;
      firstSocket = false;
      if (role == "none") {
        if (!greeted && ++fails >= 3) end = "refused";
        continue;
      }
      // Another history than the one the tab holds, which the socket names: the server refuses it.
      if (names != null && names != epoch) {
        end = "reload";
        reach.add("other-history-refused");
        continue;
      }
      conn = role;
      helloDue = true;
    } else if (s.op == "refuse") {
      // (A try that never opens: one more failure, and a refusal on the third if the tab was never in.)
      if (end || conn) continue;
      if (!greeted && ++fails >= 3) end = "refused";
    } else if (s.op == "hello") {
      if (!conn || !helloDue || end) continue;
      helloDue = false;
      // The first socket names no history: its hello says which one it is on.
      if (unchecked && held != epoch) {
        conn = null;
        end = "reload";
        reach.add("other-history-refused");
        continue;
      }
      held = epoch;
      greeted = joined = true;
      unchecked = startBytes = false;
      fails = 0;
      if (attached) onSocket();
    } else if (s.op == "nohello") {
      if (!conn || !helloDue || end) continue;
      // No hello will come on this socket: the server closes it, and the tab tries again.
      reach.add("hello-failed");
      cut();
    } else if (s.op == "type") {
      if (!editor || end) continue;
      const k = next++;
      mine.push(k);
      if (role == "editor") asEditor.push(k);
      if (conn == "editor" && joined) room.add(k);
      else if (!conn) reach.add("typed-with-no-socket");
    } else if (s.op == "drop") {
      cut();
    } else if (s.op == "offline") {
      if (conn) {
        reach.add("offline-while-connected");
        cut();
      }
    } else if (s.op == "restart") {
      if (conn && !joined && s.lose) reach.add("history-lost-before-the-hello");
      if (!conn && frameFromStart && !end) reach.add("restart-before-socket-joins");
      cut();
      if (s.lose) {
        room = new Set(stored);
        epoch++;
      } else stored = new Set(room);
    } else if (s.op == "demote") {
      if (role != "editor") continue;
      role = "viewer";
      reach.add("demoted");
      // (An editor's socket is closed, to join again as a viewer's.)
      if (conn == "editor") cut();
    } else {
      if (role == "none") continue;
      role = "none";
      reach.add("removed");
      if (conn) {
        cut();
        end = "reload";
      }
    }
  }
  return {
    final: {
      served: served!.kind,
      shellFromStart,
      frameFromStart,
      editor,
      end,
      typed: mine,
      asEditor,
      room: { h1: 1, tokens: [...room].sort((a, b) => a - b).map((k) => [k, 1]) },
    },
    reach: [...reach],
  };
}

// ------------------------------------------------------------------------------------------- the real code, wired

/** What happens next, in order: each message on a wire, one at a time. */
class Wires {
  private queue: (() => unknown)[] = [];
  /** Timers with no wait, which run on the real clock: counted, so `settle` waits for them. */
  soon = 0;
  push(f: () => unknown): void {
    this.queue.push(f);
  }
  /** Runs all that is on its way, and what that starts, until nothing moves. */
  async settle(): Promise<void> {
    for (let quiet = 0; quiet < 3; ) {
      const f = this.queue.shift();
      if (f) await f();
      quiet = f || this.soon ? 0 : quiet + 1;
      await new Promise<void>((r) => setImmediate(r));
    }
  }
}

/** One end of a MessageChannel: its messages wait until the end has a handler, and a transferred buffer is gone from the sender. */
class Port {
  other!: Port;
  private handler: ((e: MessageEvent) => void) | null = null;
  private waiting: unknown[] | null = [];
  private shut = false;
  constructor(private wires: Wires) {}
  get onmessage() {
    return this.handler;
  }
  set onmessage(h: ((e: MessageEvent) => void) | null) {
    this.handler = h;
    for (const d of (h && this.waiting) || []) this.wires.push(() => this.handler?.({ data: d } as MessageEvent));
    if (h) this.waiting = null;
  }
  postMessage(data: unknown, transfer: Transferable[] = []): void {
    const copy = structuredClone(data, { transfer });
    const to = this.other;
    if (this.shut || to.shut) return;
    if (to.waiting) to.waiting.push(copy);
    else this.wires.push(() => to.handler?.({ data: copy } as MessageEvent));
  }
  close(): void {
    this.shut = true;
  }
}

/** The tab's end of its socket. */
class TabWire {
  readyState = 0;
  binaryType = "blob";
  onopen: ((e: Event) => void) | null = null;
  onmessage: ((e: MessageEvent) => void) | null = null;
  onclose: ((e: CloseEvent) => void) | null = null;
  onerror: ((e: Event) => void) | null = null;
  /** The server's end, once the network let it through. */
  server: ServerWire | null = null;
  constructor(
    readonly url: string,
    private wires: Wires
  ) {}
  send(data: string | ArrayBuffer | Uint8Array): void {
    if (this.readyState != 1) return;
    const m = typeof data == "string" ? data : data instanceof ArrayBuffer ? new Uint8Array(data.slice(0)) : data.slice();
    this.wires.push(() => this.server?.heard(m));
  }
  /** The tab closes it. */
  close(): void {
    if (this.readyState == 3) return;
    this.readyState = 3;
    this.wires.push(() => this.server?.gone());
  }
  /** The server's message arrives. */
  deliver(m: string | Uint8Array): void {
    if (this.readyState == 1) this.onmessage?.({ data: typeof m == "string" ? m : m.slice().buffer } as MessageEvent);
  }
  /** It closes under the tab: the server closed it, or the network did. */
  cut(code: number): void {
    if (this.readyState == 3) return;
    this.readyState = 3;
    this.onclose?.({ code } as CloseEvent);
  }
}

/** The server's end of a tab's socket (document/room/participants.ts, TabSocket). */
class ServerWire implements TabSocket {
  open = true;
  constructor(
    public tab: Tab,
    private tabEnd: TabWire,
    private wires: Wires,
    private server: { socks: Set<ServerWire>; participants: Participants<ServerWire> }
  ) {}
  send(m: string | Uint8Array): void {
    const copy = typeof m == "string" ? m : m.slice();
    if (this.open) this.wires.push(() => this.tabEnd.deliver(copy));
  }
  close(code = 1000): void {
    if (!this.gone()) return;
    this.wires.push(() => this.tabEnd.cut(code));
  }
  /** The socket is no more, for the server. */
  gone(): boolean {
    if (!this.open) return false;
    this.open = false;
    this.server.participants.closed(this);
    this.server.socks.delete(this);
    return true;
  }
  heard(m: string | Uint8Array): unknown {
    return this.open ? Effect.runPromise(this.server.participants.message(this, m)) : undefined;
  }
}

/** A clock that only a step moves: every timer with a wait is on it. */
function clock(wires: Wires) {
  const g = globalThis as unknown as Record<string, unknown>;
  const real = { setTimeout: g.setTimeout, clearTimeout: g.clearTimeout, setInterval: g.setInterval, clearInterval: g.clearInterval };
  const realSet = real.setTimeout as (f: () => void, ms: number) => unknown;
  let now = 0,
    ids = 0;
  const timers = new Map<number, { at: number; every: number; run: () => void }>();
  const set =
    (every: boolean) =>
    (run: (...a: unknown[]) => void, ms = 0, ...args: unknown[]) => {
      if (!every && ms <= 0) {
        wires.soon++;
        return realSet(() => {
          wires.soon--;
          run(...args);
        }, 0);
      }
      timers.set(++ids, { at: now + ms, every: every ? Math.max(1, ms) : 0, run: () => run(...args) });
      return ids;
    };
  const clear = (id: unknown) => void (typeof id == "number" ? timers.delete(id) : (real.clearTimeout as (id: unknown) => void)(id));
  Object.assign(g, { setTimeout: set(false), setInterval: set(true), clearTimeout: clear, clearInterval: clear });
  return {
    /** Time passes: each timer that comes due runs, in order, and what it starts settles. */
    async pass(ms: number): Promise<void> {
      const until = now + ms;
      for (;;) {
        const due = [...timers].filter(([, t]) => t.at <= until).sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
        if (!due) break;
        const [id, t] = due;
        now = t.at;
        if (t.every) t.at += t.every;
        else timers.delete(id);
        t.run();
        await wires.settle();
      }
      now = until;
    },
    restore: () => void Object.assign(g, real),
  };
}

const realTarget: OracleTarget<Plan> = {
  name: "real",
  kind: "real",
  async drive(plan, observe) {
    const g = globalThis as unknown as Record<string, unknown>;
    const was = {
      window: g.window,
      document: g.document,
      location: g.location,
      addEventListener: g.addEventListener,
      random: Math.random,
    };
    const wires = new Wires();
    const time = clock(wires);
    const evListeners = new Map<string, Set<() => void>>();
    let frameReloads = 0;
    g.window = globalThis;
    g.document = { hidden: false, hasFocus: () => true, addEventListener() {}, removeEventListener() {} };
    g.location = { reload: () => void frameReloads++ };
    g.addEventListener = (type: string, fn: () => void, opts?: { signal?: AbortSignal }) => {
      if (opts?.signal?.aborted) return;
      let set = evListeners.get(type);
      if (!set) evListeners.set(type, (set = new Set()));
      set.add(fn);
      opts?.signal?.addEventListener("abort", () => set!.delete(fn), { once: true });
    };
    let draws = 0;
    Math.random = () => plan.jitter[draws++ % plan.jitter.length]!;

    // The server: a room on storage that lasts across its restarts, and the tabs' sockets.
    const storage = new MemoryStorage();
    await storage.put(KEYS.file + PAGE, new TextEncoder().encode("<h1>Launch notes</h1>"));
    let role: Role = "editor";
    let room!: Room, scope!: Scope.Closeable;
    const socks = new Set<ServerWire>();
    const hellos: ((fails: boolean) => void)[] = [];
    const helloOf = (canEdit: boolean): Hello => ({
      type: "hello",
      info: { name: PAGE, path: PAGE, dir: "ada", user: "Ada", userId: "ada", writeDelay: 400, canEdit } as Hello["info"],
      tree: { entries: [{ path: PAGE, type: "page" }], canEdit, moved: [], pages: 1 },
      epoch: room.epoch,
    });
    const participants: Participants<ServerWire> = new Participants<ServerWire>(
      { all: () => [...socks], tabOf: (s) => s.tab, keep: (s, t) => void (s.tab = t) },
      {
        isOpen: () => true,
        reopen: () => Effect.succeed(true),
        activity() {},
        viewed: () => Effect.succeed(null),
        greet() {},
        avatarOf: () => undefined,
        // (The hello waits for its step: on a real server it comes after the room's first messages.)
        hello: (_person, canEdit) =>
          new Promise((done, fail) => hellos.push((fails) => (fails ? fail(new Error("no database")) : done(helloOf(canEdit))))),
        joined() {},
        left() {},
        cutVersion: async () => null,
        setTitle: async () => true,
      }
    );
    const open = async () => {
      scope = Effect.runSync(Scope.make());
      room = await Effect.runPromise(
        Room.make({ writeDelay: 3_600_000, fileDelay: 3_600_000 }).pipe(
          Effect.provideService(FileStore, fileStoreOf(storage, { touch: async () => {} })),
          Effect.provideService(StateStore, stateStoreOf(storage)),
          Scope.provide(scope)
        )
      );
      // (As open.ts does: the room holds its index page from the start.)
      await Effect.runPromise(room.texts.needPaths([PAGE]));
      participants.opened(room, null);
    };
    await open();
    const roomText = () => textAt(room.doc, PAGE)?.toString() ?? "";

    // The tab: its shell, with the socket it opens as the page parses and the start it asks for beside it.
    let pending = null as TabWire | null,
      up = null as TabWire | null;
    let answer: ArrayBuffer | null | undefined;
    let served: Final["served"] | null = null;
    let delivered = false;
    let gotStart!: (bytes: ArrayBuffer | null) => void;
    let reloads = 0,
      socketHellos = 0,
      shellGreeted = false,
      shellFromStart = false;
    const shell = new ShellRoom({
      url: () => "ws://erga.test/d/doc1/api/room?events=1&shell=1&relay=1",
      start: new Promise<ArrayBuffer | null>((r) => (gotStart = r)),
      relay: true,
      onEvent: (m) => void (m.type == "hello" && socketHellos++),
      onPresence() {},
      onStatus() {},
      onReload: () => void reloads++,
      createSocket: (url) => (pending = new TabWire(url, wires)) as unknown as WebSocket,
    });
    let refused = false;
    shell.hello.then(
      () => {
        shellGreeted = true;
        shellFromStart = socketHellos == 0;
      },
      () => void (refused = true)
    );

    // The frame: the other end of the room's port, and the editor's replica on it.
    let collab: Collab | null = null;
    let frameStart: ArrayBuffer | null | undefined;
    let editor = false,
      stale = false;
    const typed: number[] = [],
      asEditor: number[] = [];
    const ended = () => reloads > 0 || refused;

    try {
      for (const s of plan.steps) {
        if (s.op == "serve") {
          if (served == null) {
            served = role == "none" ? "refused" : role;
            answer =
              role == "none"
                ? null
                : encodeStart(
                    helloOf(role == "editor"),
                    ...[...room.doc.all()].map(([key, d]): StartPart => [key, Y.encodeStateAsUpdate(d)])
                  ).slice().buffer;
          }
        } else if (s.op == "deliver") {
          if (served != null && !delivered) {
            delivered = true;
            gotStart(answer ?? null);
          }
        } else if (s.op == "attach") {
          if (!collab) {
            const a = new Port(wires),
              b = new Port(wires);
            a.other = b;
            b.other = a;
            shell.attachRoomPort(a as unknown as MessagePort);
            const relay = makePortSocket(b as unknown as MessagePort);
            void relay.start.then((bytes) => void (frameStart = bytes));
            collab = new Collab({
              onEvent() {},
              onRemote() {},
              onFiles() {},
              onPresence() {},
              onStatus() {},
              onStale: () => void (stale = true),
              url: () => "ws://erga-relay.invalid/room",
              createSocket: relay.create,
              start: relay.start,
            });
            collab.join(ADA, PAGE, null);
            collab.ready(3_600_000).then(
              () => void (editor = true),
              () => {}
            );
          }
        } else if (s.op == "socket") {
          // The tab's next try comes after its wait: time passes until it is on its way (none, if the tab gave up), in
          // slices small enough that the frame's own wait may end after it.
          for (let i = 0; i < 120 && !pending && !ended() && up?.readyState != 1; i++) await time.pass(50);
          const wire = pending;
          pending = null;
          if (wire && wire.readyState == 0) {
            if (role == "none") wire.cut(1006);
            else {
              const epoch = new URL(wire.url).searchParams.get("epoch");
              const tab: Tab = {
                id: `t${socks.size}-${wire.url.length}-${reloads}`,
                readOnly: role == "viewer",
                epoch,
                person: { id: "ada", name: "Ada" },
                events: true,
                shell: true,
                relay: true,
                who: { login: "ada" },
              };
              const sock = new ServerWire(tab, wire, wires, { socks, participants });
              wire.server = sock;
              socks.add(sock);
              const joined = participants.join(sock);
              wire.readyState = 1;
              up = wire;
              wire.onopen?.(new Event("open"));
              if (!joined) sock.close(4409);
            }
          }
        } else if (s.op == "refuse") {
          for (let i = 0; i < 120 && !pending && !ended() && up?.readyState != 1; i++) await time.pass(50);
          const wire = pending;
          pending = null;
          if (wire && wire.readyState == 0) wire.cut(1006);
        } else if (s.op == "hello" || s.op == "nohello") {
          for (const say of hellos.splice(0)) say(s.op == "nohello");
        } else if (s.op == "type") {
          if (collab && editor && !ended() && !stale && !frameReloads) {
            const k = typed.length;
            typed.push(k);
            if (role == "editor") asEditor.push(k);
            const text = collab.current();
            collab.push(ChangeSet.of({ from: text.indexOf("</h1>"), insert: token(k) }, text.length));
          }
        } else if (s.op == "drop") {
          for (const sock of [...socks]) sock.close(1006);
        } else if (s.op == "offline") {
          for (const fn of [...(evListeners.get("offline") ?? [])]) fn();
        } else if (s.op == "restart") {
          // A deploy stores all on its way out. A crash stores nothing more, and here it loses the room's history too.
          const before = new Map(storage.data);
          for (const sock of [...socks]) sock.close(1006);
          participants.detach();
          await Effect.runPromise(Scope.close(scope, Exit.void));
          if (s.lose) {
            storage.data.clear();
            for (const [k, v] of before) if (!k.startsWith(KEYS.tree) && !k.startsWith(KEYS.text)) storage.data.set(k, v);
          }
          await open();
        } else if (s.op == "demote") {
          if (role == "editor") {
            role = "viewer";
            await participants.permissionsChanged(async () => "viewer");
          }
        } else if (role != "none") {
          role = "none";
          participants.evict("ada");
        }
        await wires.settle();
      }
      // (Time passes: a frame's editor that waits out its own wait is back on the socket.)
      await time.pass(5000);
      const text = roomText();
      const final: Final = {
        served: served!,
        shellFromStart: shellGreeted && shellFromStart,
        frameFromStart: frameStart != null,
        editor,
        end: reloads ? "reload" : refused ? "refused" : null,
        typed,
        asEditor,
        room: { h1: count(text, "<h1>"), tokens: typed.map((k): [number, number] => [k, count(text, token(k))]).filter(([, n]) => n > 0) },
      };
      observe("final", final);
    } finally {
      collab?.close();
      shell.close();
      await wires.settle();
      await Effect.runPromise(Scope.close(scope, Exit.void));
      time.restore();
      Math.random = was.random;
      for (const k of ["window", "document", "location", "addEventListener"] as const) {
        if (was[k] === undefined) delete g[k];
        else g[k] = was[k];
      }
    }
  },
};

const toyTarget: OracleTarget<Plan> = {
  name: "toy",
  kind: "toy",
  drive(plan, observe) {
    const { final, reach } = toy(plan);
    for (const r of reach) observe("reach", r);
    observe("final", final);
  },
};

const finalOf = (trace: readonly Observation[]) => trace.find((o) => o.checkpoint === "final")?.value as Final;

const steps = (...ops: (Step["op"] | Step)[]): History => ({
  steps: ops.map((o) => (typeof o == "string" ? ({ op: o } as Step) : o)),
  jitter: [0.5],
});

defineOracle<History, Plan, { final: Final; reach: string[] }>({
  id: "client.editor-start-and-socket",
  owns: ["client/shell/shell-room.ts", "page-runtime/room/port-socket.ts"],
  law: {
    id: LAW,
    statement:
      "For any order of the start's answer, the frame, the socket and its hello (or a hello that the server cannot make), typing, a dropped socket, a browser offline event, tries that the network refuses (whatever the jitter of the tab's waits, so that the frame's editor may come back after the socket's hello), a server restart (with or without its history), a demotion and a removal: the editor starts from the start's answer only if that answer was an editor's. A frame that missed the tab's first hello still opens when the connection returns. What an editor typed is in the room exactly one time once their socket has joined. A socket of another history than the tab's is refused and nothing of the tab's merges into the room.",
    authority: "client/shell/shell-room.ts, page-runtime/room/port-socket.ts, page-runtime/room/collab.ts, document/room/participants.ts",
    limits: [
      "One person, one tab, one page.",
      "The page that loads again after a refusal (the kept replica, adopt) is outside: stored.test.ts and the restart journey hold it.",
      "The route's check of who asks for the start is outside: own-origin.test.ts holds it.",
    ],
  },
  arbitrary: Arbitrary.schema(HistorySchema),
  resolve,
  states: [
    "editor-from-start",
    "start-viewer",
    "start-refused",
    "restart-before-socket-joins",
    "start-after-a-hello",
    "start-after-the-socket-ended",
    "typed-with-no-socket",
    "typed-before-socket-arrives",
    "history-lost-before-the-hello",
    "three-sockets-closed-before-a-hello",
    "hello-failed",
    "other-history-refused",
    "offline-while-connected",
    "demoted",
    "removed",
  ],
  histories: {
    fixedSeeds: [11, 12, 13],
    runs: 60,
    fixed: [
      {
        name: "start-then-typing-then-socket",
        enters: ["editor-from-start", "typed-with-no-socket", "typed-before-socket-arrives"],
        history: steps("serve", "deliver", "attach", "type", "type", "socket", "hello", "type"),
      },
      {
        name: "restart-with-history-before-the-socket-joins",
        enters: ["editor-from-start", "restart-before-socket-joins", "typed-before-socket-arrives"],
        history: steps("serve", "deliver", "attach", "type", { op: "restart", lose: false }, "type", "socket", "hello"),
      },
      {
        name: "history-lost-before-the-first-socket",
        enters: ["editor-from-start", "other-history-refused"],
        history: steps("serve", "deliver", "attach", "type", { op: "restart", lose: true }, "socket", "type", "hello"),
      },
      {
        name: "a-viewer's-start",
        enters: ["start-viewer", "demoted"],
        history: steps("demote", "serve", "deliver", "attach", "socket", "hello", "type"),
      },
      { name: "a-removed-person's-start", enters: ["start-refused", "removed"], history: steps("remove", "serve", "deliver", "attach") },
      {
        name: "removed-after-the-start",
        enters: ["editor-from-start", "removed"],
        history: steps("serve", "deliver", "attach", "type", "remove", "type", "socket", "hello"),
      },
      {
        name: "demoted-with-text-typed-from-the-start",
        enters: ["editor-from-start", "demoted", "typed-with-no-socket"],
        history: steps("serve", "deliver", "attach", "type", "demote", "socket", "hello", "type"),
      },
      {
        name: "a-start-that-comes-after-the-socket's-hello",
        enters: ["start-after-a-hello"],
        history: steps("socket", "hello", "serve", "deliver", "attach", "type"),
      },
      {
        name: "a-start-that-comes-after-the-socket-gave-up",
        enters: ["removed", "start-after-the-socket-ended"],
        history: steps("serve", "remove", "socket", "socket", "socket", "deliver", "attach", "type"),
      },
      {
        // (The browser's re-render check, history `reload`: the tab offline, the person types, and each try the network
        // refuses closes the frame's socket too. The shell's wait, jittered, ends before the frame's: its next socket
        // says hello while the frame still waits. The room's first messages, its ask for what the tab has among them,
        // must wait for the frame; given to its closed socket, they were lost, and the text with them.)
        name: "typed-offline-the-frame-back-after-the-socket's-hello",
        enters: ["editor-from-start", "offline-while-connected"],
        history: {
          steps: [
            ...steps("serve", "deliver", "attach", "socket", "hello", "offline", "type").steps,
            { op: "refused", times: 8 },
            ...steps("socket", "hello").steps,
          ],
          jitter: [0],
        },
      },
      {
        // The shell heard a hello before the frame existed. The frame must still join once the network comes back.
        name: "frame-attaches-after-the-shell-lost-its-connection-and-retries-are-refused",
        history: {
          steps: [{ op: "socket" }, { op: "hello" }, { op: "flap", times: 4 }, { op: "attach" }, { op: "refused", times: 8 }],
          jitter: [0.75],
        },
      },
      {
        name: "socket-first-then-a-late-start",
        history: steps("socket", "serve", "attach", "type", "deliver", "hello", "drop", "type", "socket", "hello"),
      },
      {
        name: "the-start-comes-after-sockets-that-closed-before-a-hello",
        enters: ["editor-from-start"],
        history: {
          steps: [
            { op: "serve" },
            { op: "attach" },
            { op: "flap", times: 3 },
            { op: "deliver" },
            { op: "type" },
            { op: "socket" },
            { op: "hello" },
          ],
          jitter: [0.5],
        },
      },
      {
        name: "typing-while-the-socket-is-down",
        enters: ["typed-with-no-socket", "typed-before-socket-arrives"],
        history: steps("attach", "socket", "hello", "type", "drop", "type", "type", "socket", "hello", "type"),
      },
      {
        name: "offline-then-online-keeps-syncing",
        enters: ["offline-while-connected", "typed-with-no-socket", "typed-before-socket-arrives"],
        history: steps("attach", "socket", "hello", "type", "offline", "type", "socket", "hello", "type"),
      },
      {
        name: "restart-with-history-under-a-joined-tab",
        enters: ["typed-with-no-socket", "typed-before-socket-arrives"],
        history: steps("socket", "hello", "attach", "type", { op: "restart", lose: false }, "type", "socket", "hello"),
      },
      {
        name: "history-lost-under-a-joined-tab",
        enters: ["other-history-refused"],
        history: steps("socket", "hello", "attach", "type", { op: "restart", lose: true }, "type", "socket", "hello"),
      },
      {
        name: "history-lost-before-the-first-hello",
        enters: ["history-lost-before-the-hello"],
        history: steps("socket", "attach", "type", { op: "restart", lose: true }, "type", "socket", "hello", "type"),
      },
      {
        name: "frame-first-then-history-lost-before-the-hello",
        enters: ["history-lost-before-the-hello"],
        history: steps("attach", "socket", "type", { op: "restart", lose: true }, "type"),
      },
      {
        name: "three-sockets-closed-before-the-first-hello",
        enters: ["three-sockets-closed-before-a-hello"],
        history: steps("attach", "socket", "drop", "socket", "drop", "socket", "drop", "socket", "hello", "type"),
      },
      {
        name: "sockets-closed-before-a-hello-under-a-frame-that-was-in",
        history: {
          steps: [
            ...steps("socket", "hello", "attach", "type", "drop").steps,
            { op: "flap", times: 4 },
            ...steps("type", "socket", "hello").steps,
          ],
          jitter: [0.5],
        },
      },
      {
        name: "a-hello-that-fails-then-one-that-comes",
        enters: ["hello-failed", "typed-with-no-socket", "typed-before-socket-arrives"],
        history: steps("attach", "socket", "nohello", "type", "socket", "hello", "type", "drop", "type", "socket", "nohello", "type"),
      },
      {
        name: "three-hellos-that-fail-then-one-that-comes",
        enters: ["hello-failed", "three-sockets-closed-before-a-hello"],
        history: steps("attach", "socket", "nohello", "socket", "nohello", "socket", "nohello", "socket", "hello", "type"),
      },
      { name: "a-viewer", enters: ["demoted"], history: steps("demote", "attach", "socket", "hello", "type") },
      { name: "a-removed-person", enters: ["removed"], history: steps("remove", "attach") },
      {
        name: "removed-while-typing",
        enters: ["removed"],
        history: steps("attach", "socket", "hello", "type", "remove", "type", "socket", "hello"),
      },
      {
        name: "demoted-with-text-not-yet-sent",
        enters: ["demoted", "typed-with-no-socket"],
        history: steps("attach", "socket", "hello", "drop", "type", "demote", "socket", "hello", "type"),
      },
    ],
  },
  model: (plan) => toy(plan),
  reached: (_plan, _trace, expected) => expected.reach,
  targets: [realTarget, toyTarget],
  check: (_plan, trace, expected) => {
    const f = finalOf(trace);
    if (!f) return violation(LAW, "final", "the history gave no final state");
    // 1. Only an editor's answer starts the editor.
    if ((f.shellFromStart || f.frameFromStart) && f.served != "editor")
      return violation(LAW, "final.served", "the editor started from an answer that was refused or says 'may not edit'", {
        actual: { shellFromStart: f.shellFromStart, frameFromStart: f.frameFromStart },
        expected: f.served,
      });
    // 2 and 3. Nothing is doubled, whatever happened: one heading, and each typed number at most one time.
    const doubled = f.room.tokens.filter(([, n]) => n > 1);
    if (f.room.h1 != 1 || doubled.length)
      return violation(LAW, "final.room", "the room's page is doubled", {
        actual: f.room,
        expected: "one heading, each typed number once",
      });
    // 2. Nothing is lost: what an editor typed is in the room, unless the tab was refused (it loads again) or its
    // person's rights changed.
    const e = expected.final;
    const whole =
      e.end == null &&
      e.served == "editor" &&
      e.typed.length == e.asEditor.length &&
      expected.reach.every((r) => r != "demoted" && r != "removed");
    const lost = whole ? f.typed.filter((k) => !f.room.tokens.some(([t]) => t == k)) : [];
    if (lost.length) return violation(LAW, "final.room", "typed text is not in the room", { actual: f.room.tokens, expected: f.typed });
    return differs(LAW, "final", f, e, "the real code and the law's machine disagree") ?? pass;
  },
  calibrations: [
    {
      name: "a-viewer's-answer-that-starts-the-editor-is-caught",
      law: LAW,
      difference: "refused or says 'may not edit'",
      history: "a-viewer's-start",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "final" ? { ...o, value: { ...(o.value as Final), frameFromStart: true } } : o)),
    },
    {
      name: "a-doubled-page-is-caught",
      law: LAW,
      difference: "doubled",
      history: "history-lost-under-a-joined-tab",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint === "final" ? { ...o, value: { ...(o.value as Final), room: { h1: 2, tokens: [] } } } : o)),
    },
    {
      name: "lost-text-is-caught",
      law: LAW,
      difference: "not in the room",
      history: "typing-while-the-socket-is-down",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "final" ? { ...o, value: { ...(o.value as Final), room: { h1: 1, tokens: [[0, 1]] as [number, number][] } } } : o
        ),
    },
  ],
  determinism: true,
  differential: { against: ["real", "toy"], project: (trace) => finalOf(trace) },
});
