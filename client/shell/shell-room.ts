// The editor shell's lightweight JSON-only room client (?events=1&shell=1): hears the document's hello, the user's
// events (renames, tree changes, uploads, live page asks, undo counts) and JSON presence snapshots. Holds no Yjs doc,
// no CodeMirror state, and writes nothing to IndexedDB. For offline reloads, it caches the small JSON hello in
// localStorage (cleared on sign-out in shared/browser/offline.ts).
//
// It does not wait for its socket to say hello. A new socket costs a connection of its own (and, on Cloudflare, a new
// copy of the Worker), so the page asks for the start as it parses, on the connection it came on (GET /api/start: the
// hello and the room's whole state, client/inline/viewer-editing-head.ts). The hello of that answer is the document's
// first, and its state goes to the frame's editor over the room's port (`start`): the editor opens from it, and the
// socket joins when it is up, as after a reconnect. Only for one who may edit, and only the room's own state.
//
// Trap: the room's messages come on a socket before its hello, and only the hello says which history the socket is
// on (a socket names the history of the last hello, and the first one names none: it opens before anything is known).
// So a socket is the frame's only from its hello on: until then nothing of the room goes to the frame, and nothing of
// the frame to the room. Else the frame could hold a history that this never heard the name of, or the start's, and a
// room that lost its history in between would take the frame's old one in
// (dev/oracles/client/editor-socket-laws.ts).
//
// Trap: the frame's editor judges its socket as this judges its own (shared/socket-phase.ts: three that never opened
// refuse one who was never in). So the frame's socket goes through the same opens and closes as this one; only the
// room's messages wait for the hello. A socket that the server let in and that closed before its hello was open: the
// frame hears "open" and "close" of it then, with nothing between. (Not "close" alone: its editor would count a
// refusal, and give up while this goes on. Not nothing: a socket that fails is how it falls back to its kept copy.)
//
// Trap: workerd's hibernatable WebSockets (ctx.acceptWebSocket) can drop server-initiated close frames (4403/4404/4408)
// on a socket that has never sent a client frame. Sending PING when the socket opens primes it (answered by
// setWebSocketAutoResponse without waking the Durable Object).

import type { Hello } from "../../contracts/http/document";
import type { Author } from "../../shared/author";
import { ms } from "../../shared/browser/timescale";
import { decodeStart, MERGE_FELL_BACK, PING, PONG } from "../../contracts/room/socket";
import { SIGNED_OUT, socketStep, type PhaseEffect, type PhaseEvent, type SocketPhase } from "../../shared/socket-phase";
import { keepWrite } from "../../shared/browser/offline";
import { noteBytes } from "../../shared/browser/stalls";

/** What the page shows of the socket. */
export type RoomStatus = "up" | "down" | "gone";

/** A message on the socket: the document's details (hello), or one of its events. */
export type SocketEvent = Hello | { type: string; [k: string]: unknown };

/** The socket the page opened as it parsed (client/inline/viewer-editing-head.ts), with any early messages buffered. */
export type EarlySocket = WebSocket & { early?: (string | ArrayBuffer)[] };

/** One participant in the room's JSON presence list (document/room/participants.ts). */
export interface ShellPresence {
  client: number;
  user: Author;
  busy?: boolean;
  activity?: string | null;
  cursorPath?: string | null;
  activeAt?: number;
  tab?: string;
}

export interface ShellRoomOptions {
  /** The socket's address. */
  url: () => string;
  /** The socket the page opened as it parsed, if any. */
  early?: EarlySocket;
  /** The start's answer, asked for as the page parsed (GET /api/start), if it was: null, refused or not reached. */
  start?: Promise<ArrayBuffer | null>;
  /** Cache key for offline hello persistence in localStorage (`erga:hello:${keep}`). */
  keep?: string;
  /** A text event from the host (hello, tree, name, uploads, live, open, undoable, access, versions, publishing). */
  onEvent: (msg: SocketEvent) => void;
  /** The JSON presence list changed. */
  onPresence: () => void;
  /** The socket is up, down (it comes back by itself), or gone (4404: the document was deleted). */
  onStatus: (status: RoomStatus) => void;
  /** Optional socket factory for unit tests. */
  createSocket?: (url: string) => WebSocket;
  /** Optional reload handler on 4403 (defaults to location.reload()). */
  onReload?: () => void;
  /** Parent-fetch relay mode: carry binary Yjs sync/awareness frames over this socket and relay to an attached MessagePort. */
  relay?: boolean;
}

/** 4404: deleted. 4403: unshared (reload). 4409: stale epoch in relay mode (reload). 4408: role changed, 4500: no hello (reconnects). */
const roomStep = socketStep({ final: { 4404: "gone", 4403: "reload", 4409: "reload" }, refuseAfter: 2 });
/** Wire tags (contracts/room/yjs.ts) kept as plain constants so the shell bundle stays free of yjs. */
const MSG_QUERY_AWARENESS = 3;
const MSG_STORED = 4;
const MSG_DOC = 5;

/** Which doc a stored message is of: "" the tree's (MSG_STORED), else the text's id that MSG_DOC carries; null for another message. */
function storedOf(b: Uint8Array): string | null {
  if (b[0] == MSG_STORED) return "";
  if (b[0] != MSG_DOC) return null;
  // (The key's length, a varint, then its bytes, then the message.)
  let n = 0,
    i = 1;
  for (let mult = 1; ; mult *= 128) {
    n += (b[i] & 127) * mult;
    if (b[i++] < 128) break;
  }
  return b[i + n] == MSG_STORED ? new TextDecoder().decode(b.subarray(i, i + n)) : null;
}
const waitFor = (tries: number) => Math.min(2500, 100 * 2 ** tries) * (0.75 + Math.random() * 0.5);
const statusOf = (p: SocketPhase): RoomStatus => (p.at == "open" ? "up" : p.at == "ended" && p.why == "gone" ? "gone" : "down");

/** How often an idle socket sends PING (below AWS ALB's 25 s idle timeout), and how long PONG may take before the socket is dropped. */
export const PING_EVERY = 15_000,
  PONG_WITHIN = 8_000;

export class ShellRoom {
  private ws: WebSocket | null = null;
  private phase: SocketPhase = { at: "connecting", tries: 0 };
  private timer: ReturnType<typeof setTimeout> | undefined;
  private pinger: ReturnType<typeof setInterval> | undefined;
  private ponger: ReturnType<typeof setTimeout> | undefined;
  private answered = true;
  private out = false;
  private greeted = false;
  private canPersist = false;
  private lastHello: Hello | null = null;
  private cached: Hello | null = null;
  private titleSeq = 0;
  private titleWaits = new Map<number, (ok: boolean) => void>();
  private livePort: MessagePort | null = null;
  private roomPort: MessagePort | null = null;
  private earlyBinary: ArrayBuffer[] = [];
  /** The last stored message of each doc, by its key: a frame that attaches hears them. */
  private readonly lastStored = new Map<string, ArrayBuffer>();
  /** The start's answer is in (or there is none to wait for): each port hears of it one time. */
  private startKnown: boolean;
  /** The start's answer, for the frame's editor, from when this opened from its hello until a socket's hello names the same history. */
  private startBytes: ArrayBuffer | null = null;
  /** The history of the start this opened from: the first socket's hello must be of the same one. */
  private startEpoch: string | null = null;
  private readonly listening = new AbortController();
  private gotHello!: (h: Hello) => void;
  private noHello!: (e: Error) => void;
  readonly hello = new Promise<Hello>((resolve, reject) => {
    this.gotHello = resolve;
    this.noHello = reject;
  });
  /** Everyone currently present in the room, as last broadcast by the host. */
  presence: ShellPresence[] = [];

  constructor(private opts: ShellRoomOptions) {
    this.hello.catch(() => {});
    if (opts.keep) {
      try {
        const raw = localStorage.getItem(`erga:hello:${opts.keep}`);
        if (raw) {
          const parsed = JSON.parse(raw) as Hello | null;
          if (parsed?.type == "hello" && parsed.info && parsed.tree) this.cached = parsed;
        }
      } catch {
        /* no storage */
      }
    }
    if (typeof addEventListener == "function") {
      addEventListener(
        "offline",
        () => {
          if (this.connected) this.drop();
        },
        { signal: this.listening.signal }
      );
    }
    this.startKnown = !opts.start;
    this.connect(opts.early);
    void opts.start?.then(
      (bytes) => this.started(bytes),
      () => this.started(null)
    );
  }

  /**
   * The start's answer. If no socket said hello before it (and none ended for good), and it is for one who may edit,
   * its hello is the document's first; and the frame's editor is given the answer, on the port it has now or the next one.
   */
  private started(bytes: ArrayBuffer | null): void {
    this.startKnown = true;
    let hello: Hello | null = null;
    try {
      if (bytes && !this.greeted && this.phase.at != "ended") hello = decodeStart<Hello>(new Uint8Array(bytes)).hello;
    } catch {
      /* not a start: the socket's hello is waited for */
    }
    if (hello?.type == "hello" && hello.tree?.canEdit && hello.epoch) {
      this.startBytes = bytes;
      this.startEpoch = hello.epoch;
      this.lastHello = hello;
      this.greet(hello);
      if (this.canPersist) this.persist();
    }
    if (this.livePort) this.sendStart(this.livePort);
  }

  /** Tells a port of the start, one time: its bytes while they are the newest this has of the room, else that there is none. */
  private sendStart(port: MessagePort): void {
    const bytes = this.startBytes?.slice(0) ?? null;
    port.postMessage({ type: "start", bytes }, bytes ? [bytes] : []);
  }

  /** The socket is open and said its hello: it is the frame's (the trap above). */
  private get joined(): boolean {
    return this.ws?.readyState == 1 && this.phase.at == "open" && this.phase.ready;
  }

  /** The socket is the frame's from now on: the port hears that it is open, and what came on it meanwhile. */
  private openPort(port: MessagePort): void {
    if (!this.joined || this.roomPort != port) return;
    port.postMessage({ type: "open" });
    if (this.earlyBinary.length) {
      for (const buf of this.earlyBinary.splice(0)) port.postMessage(buf, [buf]);
    } else {
      for (const stored of this.lastStored.values()) {
        const copy = stored.slice(0);
        port.postMessage(copy, [copy]);
      }
      try {
        this.ws!.send(new Uint8Array([MSG_QUERY_AWARENESS]));
      } catch {}
    }
  }

  /** Whether the socket is open now. */
  get connected(): boolean {
    return statusOf(this.phase) == "up";
  }

  /** What the page shows of the socket: up, down, or gone. */
  get status(): RoomStatus {
    return statusOf(this.phase);
  }

  /** Enables and flushes localStorage caching of the last live hello (call after keepOffline unmarks sign-out). */
  persist(): void {
    this.canPersist = true;
    if (!this.opts.keep || !this.lastHello || this.out) return;
    const key = `erga:hello:${this.opts.keep}`;
    const json = JSON.stringify(this.lastHello);
    void keepWrite(
      async () => {
        try {
          localStorage.setItem(key, json);
        } catch {
          /* no storage */
        }
      },
      async () => {
        try {
          localStorage.removeItem(key);
        } catch {
          /* no storage */
        }
      }
    );
  }

  /** This browser is signed out: an open socket stays, and no new try is made (shared/socket-phase.ts). */
  signedOut(): void {
    this.out = true;
    this.go({ type: "out" });
  }

  /** Closes the socket for good and stops listeners. */
  close(): void {
    this.listening.abort();
    this.failTitleWaits();
    if (this.livePort) {
      this.livePort.onmessage = null;
      this.livePort.close();
      this.livePort = this.roomPort = null;
    }
    this.go({ type: "stop" });
  }

  /** Attaches the frame editor's MessagePort so binary Yjs sync/awareness frames relay over this shell's socket. */
  attachRoomPort(port: MessagePort): void {
    if (this.livePort && this.livePort != port) {
      this.livePort.onmessage = null;
      this.livePort.close();
    }
    this.livePort = port;
    this.roomPort = port;
    if (this.startKnown) this.sendStart(port);
    port.onmessage = (e) => {
      if (this.livePort != port) return;
      const d = e.data;
      if (d instanceof ArrayBuffer) {
        if (this.roomPort == port && this.joined) {
          try {
            this.ws!.send(d);
          } catch {}
        }
        return;
      }
      // The one text the page's replica sends the room (its PING the port answers itself).
      if (d?.type == "text" && d.data == MERGE_FELL_BACK) {
        try {
          this.ws?.send(d.data);
        } catch {}
        return;
      }
      if (d?.type == "attach") {
        this.roomPort = port;
        this.openPort(port);
      } else if (d?.type == "detach") {
        // Keep port.onmessage alive so a reconnecting frame (e.g. after browser `offline` or ping drop) can re-attach.
        this.roomPort = null;
      }
    };
    this.openPort(port);
  }

  /** Sends a title rename over the shell socket (handled by document/room/participants.ts). */
  sendTitle(title: string): Promise<boolean> {
    const ws = this.ws;
    if (!ws || !this.connected || ws.readyState != 1) return Promise.resolve(false);
    const id = ++this.titleSeq;
    return new Promise((resolve) => {
      this.titleWaits.set(id, resolve);
      try {
        ws.send(JSON.stringify({ type: "title", id, title }));
      } catch {
        this.titleWaits.delete(id);
        resolve(false);
      }
    });
  }

  /** Reports a normalized runtime page problem to the document host over the shell socket. */
  sendProblem(problem: { kind: "script" | "resource"; path: string; line: number; message: string; page: string }): boolean {
    const ws = this.ws;
    if (!ws || !this.connected || ws.readyState != 1) return false;
    try {
      ws.send(JSON.stringify({ type: "problem", ...problem }));
      return true;
    } catch {
      return false;
    }
  }

  private failTitleWaits(): void {
    for (const done of this.titleWaits.values()) done(false);
    this.titleWaits.clear();
  }

  /**
   * Everyone present in the room (with no argument), or everyone except `meUser`'s own person tabs (agents stay).
   * Matches Collab.others() semantics for shell inspection and tests.
   */
  others(meUser?: string): ShellPresence[] {
    return meUser ? this.presence.filter((p) => p.user.kind != "person" || p.user.user != meUser) : [...this.presence];
  }

  /**
   * Everyone else as they're shown: one presence per other person from their most recently active tab, and none for
   * your own person tabs. Agents are their own participants, each shown as it is.
   */
  shown(meUser: string): ShellPresence[] {
    const agents: ShellPresence[] = [];
    const persons = new Map<string, ShellPresence>();
    for (const p of this.presence) {
      if (p.user.kind != "person") {
        agents.push(p);
        continue;
      }
      if (p.user.user == meUser) continue;
      const prev = persons.get(p.user.user);
      const pa = p.activeAt ?? 0;
      const preva = prev?.activeAt ?? 0;
      if (!prev || pa > preva || (pa == preva && p.client > prev.client)) persons.set(p.user.user, p);
    }
    return [...persons.values(), ...agents];
  }

  /** Whether participant `p` currently has a caret in `path`. */
  hasCaret(p: ShellPresence, path: string): boolean {
    return p.cursorPath == path;
  }

  private greet(h: Hello): void {
    this.greeted = true;
    this.gotHello(h);
  }

  private go(e: PhaseEvent): void {
    const { phase, effects } = roomStep(this.phase, e);
    this.phase = phase;
    if (phase.at != "backoff") clearTimeout(this.timer);
    for (const f of effects) this.effect(f);
  }

  private effect(f: PhaseEffect): void {
    switch (f.do) {
      case "connect":
        return this.connect();
      case "up":
        this.answered = true;
        if (this.ws?.readyState == 1) this.ws.send(PING);
        clearInterval(this.pinger);
        clearTimeout(this.ponger);
        this.pinger = setInterval(() => this.ping(), PING_EVERY);
        return this.opts.onStatus("up");
      case "down":
        if (f.open) this.opts.onStatus("down");
        return;
      case "retry":
        if (!this.greeted && this.cached) this.greet(this.cached);
        this.timer = setTimeout(() => this.go({ type: "timer" }), ms(waitFor(f.tries)));
        return;
      case "shut": {
        const ws = this.ws;
        this.ws = null;
        clearInterval(this.pinger);
        clearTimeout(this.ponger);
        if (ws) ws.onclose = ws.onmessage = ws.onopen = null;
        try {
          ws?.close();
        } catch {
          /* gone */
        }
        return;
      }
      case "end": {
        const frames =
          typeof window != "undefined" ? (window as { ergaFrames?: { clearDocCache?: () => Promise<void> } }).ergaFrames : undefined;
        if (f.why == "gone") {
          void frames?.clearDocCache?.();
          this.noHello(new Error("the document was deleted"));
          return this.opts.onStatus("gone");
        }
        if (f.why == "refused") return this.noHello(new Error("the host refused the connection"));
        if (f.open) this.opts.onStatus("down");
        if (f.why == SIGNED_OUT) {
          void frames?.clearDocCache?.();
          return;
        }
        const reload = () => (this.opts.onReload ? this.opts.onReload() : location.reload());
        const clearing = frames?.clearDocCache?.();
        if (clearing) void clearing.finally(reload);
        else reload();
        return;
      }
    }
  }

  private connect(early?: EarlySocket): void {
    const adopted = !!early && early.readyState < 2;
    let url = this.opts.url();
    if (!adopted && this.opts.relay && this.lastHello?.epoch) {
      const sep = url.includes("?") ? "&" : "?";
      url += `${sep}epoch=${encodeURIComponent(this.lastHello.epoch)}`;
    }
    const ws: EarlySocket = adopted ? early! : (this.opts.createSocket ?? ((u) => new WebSocket(u)))(url);
    if (this.opts.relay) ws.binaryType = "arraybuffer";
    if (early && !adopted) {
      try {
        early.close();
      } catch {
        /* gone */
      }
    }
    this.ws = ws;
    ws.onmessage = (e) => {
      if (this.ws == ws) this.receive(e.data);
    };
    ws.onopen = () => {
      if (this.ws == ws) this.go({ type: "opened" });
    };
    ws.onclose = (e) => {
      if (this.ws == ws) this.closed(e.code);
    };
    ws.onerror = () => {};
    if (ws.readyState == 1) this.go({ type: "opened" });
    for (const data of ws.early?.splice(0) ?? []) this.receive(data);
  }

  private closed(code: number): void {
    const unheard = this.phase.at == "open" && !this.phase.ready;
    this.ws = null;
    clearInterval(this.pinger);
    clearTimeout(this.ponger);
    this.failTitleWaits();
    this.earlyBinary = [];
    this.lastStored.clear();
    // (It was open, and never the frame's: the trap above.)
    if (this.roomPort && unheard) this.roomPort.postMessage({ type: "open" });
    // The shell may have heard its hello and lost the socket before the frame attached. Without that news
    // the frame counts three failed reconnects as a refusal and stops listening while the shell keeps trying.
    const known = this.greeted || !!this.cached;
    if (this.roomPort) this.roomPort.postMessage({ type: "close", code, known });
    // (The frame's socket closed with it, and opens again after a wait of its own, which may end after the next
    // socket's hello: the room's messages wait for its "attach", its ask for what the frame has among them. Else they
    // went to the closed socket, and what was typed offline never reached the room.)
    this.roomPort = null;
    if (this.presence.length) {
      this.presence = [];
      this.opts.onPresence();
    }
    this.go({ type: "closed", code, known, out: this.out });
  }

  private ping(): void {
    const ws = this.ws;
    if (!ws || !this.connected) return;
    // (Or it never said hello: the frame waits for that, so the socket is tried again.)
    if (!this.answered || !this.joined) {
      this.drop();
      return;
    }
    this.answered = false;
    if (ws.readyState == 1) ws.send(PING);
    clearTimeout(this.ponger);
    this.ponger = setTimeout(() => {
      if (this.ws == ws && !this.answered) this.ping();
    }, PONG_WITHIN);
  }

  /** Gives the socket up, as if it had closed with `code` (1006: it died without a word). */
  private drop(code = 1006): void {
    const ws = this.ws;
    if (!ws) return;
    ws.onclose = ws.onmessage = ws.onopen = null;
    try {
      ws.close();
    } catch {
      /* gone */
    }
    this.closed(code);
  }

  private receive(data: unknown): void {
    this.answered = true;
    if (data instanceof ArrayBuffer) {
      noteBytes(data.byteLength);
      if (!this.opts.relay) return;
      const stored = storedOf(new Uint8Array(data));
      if (stored != null) this.lastStored.set(stored, data.slice(0));
      if (this.roomPort && this.joined) this.roomPort.postMessage(data, [data]);
      else if (this.earlyBinary.length < 128) this.earlyBinary.push(data);
      return;
    }
    if (typeof data != "string" || data == PONG) return;
    let msg: SocketEvent;
    try {
      msg = JSON.parse(data);
    } catch {
      return;
    }
    if (this.opts.relay && msg?.type == "comments" && this.roomPort) {
      this.roomPort.postMessage({ type: "text", data });
      return;
    }
    const list = (msg as { list?: unknown }).list;
    if (msg?.type == "presence" && Array.isArray(list)) {
      this.presence = list as ShellPresence[];
      this.opts.onPresence();
      return;
    }
    const ack = msg as { id?: unknown; ok?: unknown };
    if (msg?.type == "title-ack" && typeof ack.id == "number") {
      const done = this.titleWaits.get(ack.id);
      if (done) {
        this.titleWaits.delete(ack.id);
        done(ack.ok === true);
      }
      return;
    }
    if (msg?.type == "hello") {
      const h = msg as Hello;
      // The room lost its history between the start's answer and this socket: as a socket on another history (4409).
      if (this.startEpoch && h.epoch != this.startEpoch) return this.drop(4409);
      this.startEpoch = this.startBytes = null;
      this.lastHello = h;
      this.greet(h);
      if (this.canPersist) this.persist();
      if (this.phase.at == "open" && !this.phase.ready) {
        this.go({ type: "ready" });
        // The socket said which history it is on: the frame's from here.
        if (this.roomPort) this.openPort(this.roomPort);
      }
    }
    this.opts.onEvent(msg);
  }
}
