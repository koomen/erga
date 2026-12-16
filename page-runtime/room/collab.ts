// A replica of the document room's shared Yjs doc, synced with the host over one WebSocket (/api/room?events=1:
// Yjs's sync and awareness messages (contracts/room/yjs.ts) as binary frames, the person's events as text frames of JSON:
// document/room/participants.ts), and the binding between it and an editor's CodeMirror state. The page's editor (frame.ts) has
// one, on its socket from the pages origin with an edit key; the viewer (client/shell/main.ts) has one for the source
// view, the people in the document and the agent's events.
//
// The viewer starts before its script has loaded (server/pages/viewer.ts, ergaConnect, as the page parses): one
// request for the document's details (its hello) and the room's whole state, on the connection the page came on
// (GET /api/start: contracts/room/socket.ts), and the socket at the same time. A Collab takes both over (`start`,
// `early`: the socket with whatever came on it before then). Without a start, the socket's own sync brings the state.
// Once the state is in and the socket open, the replica asks for what changed since (sync step 1), as on reconnect,
// naming the history it holds (its epoch): a socket on another history than the start's is refused.
//
// Local edits are CodeMirror transactions; each becomes one Yjs transaction on the document's Y.Text. Edits from anyone
// else arrive as Y.Text events, become CodeMirror changes and go the way agent edits go (`PageEditor.applyExternal`):
// the page patches in place and marks the change in its author's colour. Presence rides on awareness: who is here,
// their caret (Yjs relative positions), when each tab was last used, whether an agent is busy. Of the texts, a tab holds its page's and each it opens (`open`).
//
// The replica is on a file, not on a path (document/model/content.ts: a file is its id): it finds the file at the
// page's path as it joins, and stays on it when someone renames or moves it, so what the person types until the
// window around the page has followed the move (client/shell/room.ts) goes into the same file. What it keeps for a
// room that loses its history (`base`, adopt) is by the file's id too.

import * as Y from "yjs";
import {
  Encoder,
  Decoder,
  Awareness,
  writeSyncStep1,
  writeUpdate,
  readSyncMessage,
  SYNC_STEP1,
  SYNC_STEP2,
  MSG_AWARENESS,
  MSG_QUERY_AWARENESS,
  MSG_STORED,
  MSG_SYNC,
  docMessage,
  docOfMessage,
  readVector,
  applyAwarenessUpdate,
  removeAwarenessStates,
  encodeAwarenessUpdate,
} from "../../contracts/room/yjs.ts";
import type { ChangeSet } from "@codemirror/state";
import type { Hello } from "../../contracts/http/document";
import {
  applyChanges,
  assetsById,
  authorOf,
  deltaToChanges,
  idAt,
  introduce,
  pathOf,
  pathsById,
  pathsTouched,
  roomInfo,
  stamp,
  stateVector,
  textAt,
  textIds,
  textOf,
  treeMaps,
  hasSeen,
  holds,
  isText,
  DocSet,
  applyDocs,
  docsUpdate,
  readDocs,
} from "../../document/model/content";
import type { Author } from "../../shared/author";
import { changesBetween } from "../../document/model/changes";
import { applyStart, decodeStart, MERGE_FELL_BACK, PING, PONG, type StartPart } from "../../contracts/room/socket";
import { base64, fromBase64 } from "../../shared/bytes";
import { sleep } from "../../shared/time";
import { claimKept, keepReplica, readKept, textHash, type Keeper, type Kept } from "./kept";
import { adopted, separateDrafts, survivingEdits, takeAnswer, type Draft } from "./offline-edits";
import { afterPause } from "./pause";
import type { RoomClose } from "./port-socket";
import { SIGNED_OUT, socketStep, type PhaseEffect, type PhaseEvent, type SocketPhase } from "../../shared/socket-phase";
import { holdsState, replicaStep, SLOW_MS, STARTING, type Replica, type ReplicaEvent } from "./replica-state";

/** What the page shows of the socket. */
export type RoomStatus = "up" | "down" | "gone";

/**
 * The room's socket (shared/socket-phase.ts). 4404: the document was deleted. 4403: no longer theirs to open (the page
 * loads again). 4409: a stale history (the page loads again). A socket that never got in is refused on its third
 * failure: no such document, or not theirs. (4408, a role changed: it joins again, as they may now.)
 */
const roomStep = socketStep({ final: { 4404: "gone", 4403: "reload", 4409: "stale" }, refuseAfter: 2 });
/** The wait before try `tries` (from 0): 0.1 s, doubling to 2.5 s. */
const waitFor = (tries: number) => Math.min(2500, 100 * 2 ** tries);
const statusOf = (p: SocketPhase): RoomStatus => (p.at == "open" ? "up" : p.at == "ended" && p.why == "gone" ? "gone" : "down");
import type { Peer } from "../../contracts/page/editor";
import { agentLabel } from "../../shared/attribution";
import { ms } from "../../shared/browser/timescale";
import { noteBytes, noteFiles } from "../../shared/browser/stalls";

/** A text file beside the page, for a caret in it: its path in the document, and its text. */
export interface CaretFile {
  path: string;
  text: Y.Text;
}

/** Someone in the room, from awareness. */
export interface Presence {
  client: number;
  user: Author;
  busy?: boolean;
  activity?: string | null;
  cursor?: { path: string; anchor: unknown; head: unknown | null } | null;
  /** When this tab was last focused or used (ms): a person is shown by their last-used tab, its caret alone. */
  active?: number;
}

/** A message on the socket that isn't the room's: the document's details (hello), or one of its person's events. */
export type SocketEvent = Hello | { type: string; [k: string]: unknown };

export interface CollabOptions {
  /** A text message from the host: its hello (the first, and each time the document opens for this tab again), or an event. */
  onEvent: (msg: SocketEvent) => void;
  /** Someone else changed the document. */
  onRemote: (changes: ChangeSet, author: Author | null) => void;
  /** Another file in the folder changed (a stylesheet, a script, an image). */
  onFiles: (paths: string[]) => void;
  /** Who's here, or what they're doing, changed. */
  onPresence: () => void;
  /** The socket is up, down (it comes back by itself), or gone (the document was deleted: it never comes back). */
  onStatus: (status: RoomStatus) => void;
  /**
   * The room refused this tab: it holds a history from before the host lost its state, and merging it would double the
   * document. Load the page again: with `keep`, this tab's edits go in as edits of the files' text (adopt).
   */
  onStale: () => void;
  /** The socket's address, with its query (`q`: the replica's own, as its epoch). */
  url: (q: URLSearchParams) => string;
  /** The hello and the room's whole state, asked for already (GET /api/start), if they were. */
  start?: Promise<ArrayBuffer | null>;
  /** The socket the page opened as it parsed, if it did (it's taken over, with what came on it before). */
  early?: EarlySocket;
  /** Optional socket factory (parent-fetch relay mode wraps the shell's MessagePort instead of opening a WebSocket). */
  createSocket?: (url: string) => WebSocket;
  /**
   * The name this replica is kept under in this browser (kept.ts): it opens from there when the room can't be reached,
   * and what it held that the room hadn't (a tab closed offline) goes to the room once it can.
   */
  keep?: string;
  /** This page loads in place of one that kept the replica a moment ago (frame.ts): it opens from there if the room is slow. */
  fresh?: boolean;
  onDraft?: Draft;
}

/** The message types, as the room sends them (document/room/room.ts). */
/** How often an idle socket is checked (a PING, document/room/participants.ts), and how long its answer may take before it's given up for dead. */
const PING_EVERY = 15_000,
  PONG_WITHIN = 8_000;

/** The socket the page opened as it parsed (server/pages/viewer.ts, ergaConnect), with what came on it before this script did. */
export type EarlySocket = WebSocket & { early?: (string | ArrayBuffer)[] };

export class Collab {
  readonly doc = new DocSet();
  readonly awareness = new Awareness(this.doc.tree);
  private text: Y.Text | null = null;
  /** The origin of this tab's own transactions, which the observer skips. */
  private readonly local = { tab: true };
  private me: Author | null = null;
  /** The path it joined at, and the file it found there: `path` says where that file is now. */
  private joined = "";
  private file: string | null = null;
  /** Its path when it last looked (`bind`): the one a move of its file leaves. */
  private at = "";
  /** Whether this tab's caret is in a text file beside the page (setCursor). */
  private inFile = false;
  get path(): string {
    return (this.file != null && pathOf(this.doc, this.file)) || this.joined;
  }
  private ws: WebSocket | null = null;
  /** The socket's phase (shared/socket-phase.ts), and the timer of its backoff: cleared each time the phase leaves backoff. */
  private phase: SocketPhase = { at: "connecting", tries: 0 };
  private timer = 0;
  /** The listeners on the window, until this leaves the room. */
  private readonly listening = new AbortController();
  /** The history this tab holds (once it's synced), which it names on every reconnect. */
  private epoch = "";
  /** Where its first state comes from: the start's answer, the socket's sync, or what this browser kept (replica-state.ts). */
  private replica: Replica = STARTING;
  /** The history its first state was of. */
  private startEpoch: string | null = null;
  private pinger = 0;
  private answered = true;
  private gotHello!: (h: Hello) => void;
  private noHello!: (e: Error) => void;
  private greeted = false;
  /** The host's first hello (the start's); refused if neither the start nor the socket gets one (no such document, or not theirs to open). */
  readonly hello = new Promise<Hello>((resolve, reject) => {
    this.gotHello = resolve;
    this.noHello = reject;
  });
  private gotSynced!: () => void;
  private synced = new Promise<void>((r) => (this.gotSynced = r));
  /** Set once the first sync is done; until then everything arriving is the initial state. */
  private live = false;
  /** The replica this browser kept (read as this starts), and what stops keeping it. */
  private kept: Kept | null = null;
  private keeping: Keeper | null = null;
  /** Writes the base's texts beside the replica, once the room's writes pause (pause.ts). */
  private baseLater: ReturnType<typeof afterPause> | null = null;
  /**
   * With `keep`: the room's state as its files hold it, the base of this tab's edits if the room loses its history
   * (adopt): the new history starts from the files. The room says what the files hold (its message "stored": each
   * client's clock, `stored`). An update, this tab's or one from the room, waits in `unstored`, with the clocks that it
   * ends at, until the files hold all of it. So the base is never ahead of the files: the room has an edit before it
   * stores it, and may never store it.
   */
  private readonly base: DocSet | null;
  private readonly baseDirty = new Set<string>();
  private keptBaseHashes: Record<string, string> | null = null;
  private keptSv: Map<string, Uint8Array> | null = null;
  /** What the files hold of each doc, by its key. */
  private readonly stored = new Map<string, Map<number, number>>();
  private unstored: { key: string; update: Uint8Array; to: Map<number, number> }[] = [];
  /** The host's last hello, kept with the replica. */
  private lastHello: Hello | null = null;

  constructor(private opts: CollabOptions) {
    this.base = opts.keep ? new DocSet() : null;
    if (this.base) {
      this.baseLater = afterPause(() => this.keepBase());
      // (By the path that the files have it at: a room that lost its history starts from its files, by their paths.
      // Its maps are made before its first update: a transaction names the maps that were there when it ran.)
      treeMaps(this.base);
      this.base.onTransaction((key, tr) => {
        for (const path of pathsTouched(this.base!, key, tr, false)) this.baseDirty.add(path);
      });
    }
    this.hello.catch(() => {});
    // (Not in the room for the others until it says so: present.)
    this.awareness.setLocalState(null);
    this.awareness.on("change", ({ added, updated, removed }: { added: number[]; updated: number[]; removed: number[] }) => {
      // This tab's own cursor moving is no news to it.
      if ([...added, ...updated, ...removed].some((c) => c != this.doc.clientID)) opts.onPresence();
    });
    // What changes here goes to the room: this tab's edits and its presence (not what came from the room).
    this.doc.onUpdate((key, update, origin) => {
      if (this.base) {
        this.unstored.push({ key, update, to: Y.parseUpdateMeta(update).to });
        // (What the room sends may be in its files already. An edit of this tab's is not.)
        if (origin === this) this.nowStored();
        // While this tab is actively typing, defer any pending base write until typing pauses.
        else if (this.baseDirty.size) this.baseLater?.ask();
      }
      // (A doc whose answer waits for the room's: its edits go with that answer. Every other doc's go now.)
      if (origin === this || this.answerAfterSync.has(key)) return;
      const e = new Encoder();
      e.writeUint(MSG_SYNC);
      writeUpdate(e, update);
      this.send(docMessage(key, e.toBytes()));
    });
    this.awareness.on(
      "update",
      ({ added, updated, removed }: { added: number[]; updated: number[]; removed: number[] }, origin: unknown) => {
        if (origin !== this) this.sendAwareness([...added, ...updated, ...removed]);
      }
    );
    const signal = this.listening.signal;
    addEventListener("pagehide", () => removeAwarenessStates(this.awareness, [this.doc.clientID], "window unload"), { signal });
    // The browser lost its network: the socket is dead, though it can't say so yet.
    addEventListener(
      "offline",
      () => {
        if (this.connected) this.drop();
      },
      { signal }
    );
    // (The maps, before the first update: a transaction names the maps that were there when it ran.)
    treeMaps(this.doc);
    this.doc.onTransaction((key, tr) => {
      this.filesChanged(key, tr);
      // Its name tag in each text's own doc that it writes, once (the tree's: tag). Until then the room writes it.
      if (key && tr.local && this.tagged && !this.taggedIn.has(key)) {
        this.taggedIn.add(key);
        queueMicrotask(() => introduce(tr.doc, this.me!));
      }
    });
    // The page's socket, if it opened one (and it's not closed); else one of its own.
    this.connect(opts.early);
    void this.start(opts.start ?? Promise.resolve(null));
  }

  /** The start's answer: the hello, and the room's state, which this tab holds from now on. */
  private async start(answer: Promise<ArrayBuffer | null>): Promise<void> {
    const [bytes, kept] = await Promise.all([answer, this.opts.keep ? readKept(this.opts.keep) : null]);
    this.kept = kept;
    let got: { hello: Hello; parts: StartPart[] } | null = null;
    try {
      if (bytes) got = decodeStart<Hello>(new Uint8Array(bytes));
    } catch (e) {
      console.warn("the editor's start didn't decode", e);
    }
    if (got) {
      applyStart(this.doc, got.parts, this);
      this.startEpoch = got.hello.epoch;
    }
    const at = this.phase.at;
    await this.replicaGo(
      { type: "started", got: !!got, kept: !!kept, connecting: at == "connecting" || at == "backoff", fresh: !!this.opts.fresh },
      got?.hello
    );
  }

  /** An event of the replica's first state: its new state, and what that asks for, in order (replica-state.ts). */
  private async replicaGo(e: ReplicaEvent, hello?: Hello): Promise<void> {
    const { state, effects } = replicaStep(this.replica, e);
    this.replica = state;
    for (const f of effects) {
      if (f == "merge") await this.mergeKept(hello?.epoch ?? roomInfo(this.doc).get("epoch"));
      else if (f == "greet") this.greet(hello!);
      else if (f == "openKept") this.openKept();
      else if (f == "ready") this.gotSynced();
      else if (f == "wait") setTimeout(() => this.listening.signal.aborted || void this.replicaGo({ type: "slow" }), ms(SLOW_MS));
      else this.askForChanges();
    }
  }

  /** The document's hello: the start's, the socket's, or the one this browser kept. */
  private greet(hello: Hello): void {
    this.greeted = true;
    this.lastHello = hello;
    this.gotHello(hello);
  }

  /**
   * What this browser kept of the replica, into it, once the room's state is in: as it is, if it's of the same history
   * (`epoch`); else its files' text, as edits (adopt).
   */
  private async mergeKept(epoch: string | undefined): Promise<void> {
    const k = this.kept!;
    this.kept = null;
    if (k.epoch == epoch) {
      this.keptSv = k.sv;
      if (k.baseHashes) this.keptBaseHashes = k.baseHashes;
      this.mergeLocal(k.update, "kept", k.sv);
    } else await this.adopt(k);
  }

  /** Both reload paths may hold the last copy of an edit the server hasn't seen. Filter it before it
   * reaches the shared document. When the room already knows the local clocks no copy is needed. */
  private mergeLocal(update: Uint8Array, origin: "kept" | "held", sv?: Map<string, Uint8Array>) {
    const keep = this.opts.onDraft;
    const docs = readDocs(update);
    const held = (key: string, u: Uint8Array) => {
      const doc = this.doc.doc(key);
      return !!doc && holds(doc, sv?.get(key) ?? Y.encodeStateVectorFromUpdate(u));
    };
    if (!keep || [...docs].every(([key, u]) => held(key, u))) return applyDocs(this.doc, docs, origin);
    const local = new DocSet();
    try {
      applyDocs(local, docs);
      for (const [key, doc] of local.all()) {
        const into = this.doc.doc(key) ?? this.doc.textDoc(key);
        const vector = Y.encodeStateVector(into);
        separateDrafts(local, doc, Y.decodeStateVector(vector), Y.createDeleteSetFromStructStore(into.store), keep, []);
        Y.applyUpdate(into, Y.encodeStateAsUpdate(doc, vector), origin);
      }
    } finally {
      local.destroy();
    }
  }

  /**
   * A replica of a history the room lost (it started anew from its files: a new epoch), which can't merge into it: its
   * edits go in as edits of the files' text instead, made against the text that the room last said its files hold
   * (`base`). That text may be behind the files: the room stored an edit, and lost its history before this tab heard so
   * (it was off the network). So what the files' text has already goes in no second time (document/model/merge.ts,
   * rebaseOnce). One tab takes it (claimKept), so they go in once.
   * Trap: claimKept takes it out of the browser, so nothing after may throw (a merge that throws goes in by a plain
   * one: adopted) or wait (each kept text opens before; or a later load adopts), else what the tab typed is gone.
   */
  private async adopt(k: Kept): Promise<void> {
    if (!this.opts.keep) return;
    const was = new DocSet();
    applyDocs(was, readDocs(k.update));
    const opens = textIds(was).flatMap((id) => (textOf(was, id) ? [this.open(pathsById(was).get(id) ?? id)] : []));
    if (!(await Promise.race([Promise.all(opens).then(() => 1), sleep(5000)]))) return;
    const bases = await claimKept(this.opts.keep, k.epoch);
    if (!bases) return;
    this.doc.transact(() => {
      let inserted = false;
      const deleted = new Set<Y.Doc>();
      for (const id of textIds(was)) {
        const text = textOf(was, id);
        if (!text) continue;
        // The new history has other ids: the file is the one at the path it had, and its base is what the files
        // held at that path. (A replica kept before files had ids has no paths: a file's id was its path.)
        const path = pathsById(was).get(id) ?? id;
        const base = bases[path],
          ours = text.toString(),
          t = textAt(this.doc, path);
        if (base == null || ours == base) continue;
        let safe = ours;
        if (this.opts.onDraft) {
          try {
            safe = survivingEdits(path, base, t?.toString(), ours, this.opts.onDraft);
          } catch {
            // The browser's copy has been claimed. Never publish an uncertain edit or silently lose it.
            this.opts.onDraft(path, ours);
            continue;
          }
        }
        if (!t || safe === base) continue;
        const did = applyChanges(
          t,
          adopted(path, base, t.toString(), safe, () => (this.fellBack = true))
        );
        inserted ||= did.inserted;
        if (did.deleted) deleted.add(t.doc!);
      }
      // (An update that only deletes moves no clock: stamped, it has one, so the base takes it once the files do.)
      if (!inserted) for (const doc of deleted) stamp(doc, this.me!);
    }, "kept");
    was.destroy();
    this.tellFellBack();
  }

  /** A plain merge went in (adopted): the room hears so once, when the socket is up (it counts it, by the document). */
  private fellBack = false;
  private tellFellBack(): void {
    if (!this.fellBack || !this.connected) return;
    this.fellBack = false;
    this.send(MERGE_FELL_BACK);
  }

  /** Changed files' base texts go beside the kept replica, once it has any: unchanged files stay as kept. */
  private keepBase(): void {
    if (!this.keeping || !this.baseDirty.size) return;
    const prev = this.keptBaseHashes;
    this.keptBaseHashes = null;
    const patch: Record<string, string | null> = {};
    let any = false;
    for (const p of this.baseDirty) {
      const text = textAt(this.base!, p)?.toString() ?? null;
      if (prev && text != null && prev[p] === textHash(text)) continue;
      patch[p] = text;
      any = true;
    }
    this.baseDirty.clear();
    if (any) this.keeping.base(patch);
  }

  /** The files hold more, or the room sent an update: each update that the files hold whole goes into the base. */
  private nowStored(): void {
    const waits: typeof this.unstored = [];
    for (const u of this.unstored) {
      const stored = this.stored.get(u.key);
      if ([...u.to].some(([client, clock]) => clock > (stored?.get(client) ?? 0))) waits.push(u);
      else this.base!.apply(u.key, u.update);
    }
    if (waits.length == this.unstored.length) return;
    this.unstored = waits;
    this.baseLater!.ask();
  }

  /**
   * No room to sync with (the start brought nothing, and the socket failed before it synced): the replica opens from
   * what this browser kept, and syncs once the socket opens.
   */
  private openKept(): void {
    const k = this.kept!;
    this.kept = null;
    this.keptSv = k.sv;
    if (k.baseHashes) this.keptBaseHashes = k.baseHashes;
    applyDocs(this.doc, readDocs(k.update), "kept");
    this.startEpoch = k.epoch;
    const hello = k.extra as Hello | undefined;
    if (hello?.epoch == k.epoch) this.greet(hello);
  }

  /** What the room has that this tab doesn't (and, in the answer to the room's own step 1, the other way): once it has a state, on each socket. */
  private askForChanges(): void {
    if (!this.connected || this.replica.at == "starting") return;
    this.asking.clear();
    for (const [key, doc] of this.doc.all()) this.ask(key, doc);
    this.askMissing();
  }

  /** The page's text, and each this tab opened (`open`), that the tree names and this tab lacks: asked for. */
  private askMissing(): void {
    // (One the tree no longer names has no answer: its waits end.)
    for (const [id, waits] of this.opening) if (!isText(this.doc, id)) this.opening.delete(id), waits.forEach((r) => r());
    if (!this.doc.split || !this.connected) return;
    for (const id of [idAt(this.doc, this.joined), ...this.opened])
      if (id != null && isText(this.doc, id) && !this.doc.doc(id)) this.ask(id, this.doc.textDoc(id));
  }

  /** The texts this tab opened, and who waits for each answer. */
  private readonly opened = new Set<string>();
  private readonly opening = new Map<string, (() => void)[]>();

  /** Opens the text at `path` (a tab holds its page's, and each other as it uses it). Null: nothing to wait for. */
  open(path: string): Promise<void> | null {
    const id = idAt(this.doc, path);
    if (id == null || !this.doc.split || !isText(this.doc, id) || (this.doc.doc(id) && !this.asking.has(id))) return null;
    this.opened.add(id);
    const done = new Promise<void>((r) => this.opening.set(id, [...(this.opening.get(id) ?? []), r]));
    this.askMissing();
    return done;
  }

  /** The docs this tab asked the room for on this socket, until each one's answer is in: then it is synced. */
  private readonly asking = new Set<string>();
  private ask(key: string, doc: Y.Doc): void {
    const e = new Encoder();
    e.writeUint(MSG_SYNC);
    writeSyncStep1(e, doc);
    this.asking.add(key);
    this.send(docMessage(key, e.toBytes()));
  }

  /** Whether the socket is open now. */
  get connected(): boolean {
    return statusOf(this.phase) == "up";
  }

  /** What the page shows of the socket: up, down, or gone. */
  get status(): RoomStatus {
    return statusOf(this.phase);
  }

  /** The page this replica edits ("" before it joins): where its file is now. */
  get pagePath(): string {
    return this.path;
  }

  /** The room's text of that page (what a comment's anchor is in); null while the room has none. */
  get pageText(): Y.Text | null {
    return this.text;
  }

  /**
   * Who this replica is and which page it edits (once the hello has said). With `presence` (null: none yet), its
   * presence goes to the room from now on, with those fields too.
   */
  join(me: Author, path: string, presence: Record<string, unknown> | null = {}): void {
    this.me = me;
    this.joined = path;
    if (presence) this.present(presence);
  }

  /**
   * Its presence goes to the room from now on: who it is, its caret (none yet), and `extra`. Its name tag goes into the
   * document with it (now, or once it is in the room): a replica that is never present writes nothing there.
   */
  present(extra: Record<string, unknown> = {}): void {
    this.inFile = false;
    this.awareness.setLocalState({ user: this.me, cursor: null, active: document.hasFocus() ? Date.now() : 0, ...extra });
    if (this.live) this.tag();
  }

  /** Its name tag, into the document, one time. */
  private tagged = false;
  private readonly taggedIn = new Set<string>();
  private tag(): void {
    if (this.tagged) return;
    this.tagged = true;
    introduce(this.doc.tree, this.me!);
  }

  /** Its presence leaves the room; the replica stays in it. */
  absent(): void {
    this.awareness.setLocalState(null);
  }

  /** Resolves with the document's text once the first sync with the room is done (after `join`). */
  async ready(timeoutMs = 8000): Promise<string> {
    await Promise.race([this.synced, new Promise((_, reject) => setTimeout(() => reject(new Error("the room didn't answer")), timeoutMs))]);
    if (this.awareness.getLocalState()) this.tag();
    // From now on this tab holds the room's history: say which, on every reconnect.
    this.epoch = roomInfo(this.doc).get("epoch") ?? "";
    this.live = true;
    this.bind();
    if (this.opts.keep && this.epoch && !this.keeping) {
      this.keeping = keepReplica(this.opts.keep, this.doc, this.epoch, this.lastHello ?? undefined, this.keptSv ?? undefined);
      this.keptSv = null;
      this.keepBase();
    }
    if (!this.text) throw new Error(`${this.path} isn't in the room`);
    return this.text.toString();
  }

  // ------------------------------------------------------------ the socket

  private url(): string {
    return this.opts.url(new URLSearchParams(this.epoch ? { epoch: this.epoch } : {}));
  }

  /** This browser is signed out: the socket that is open stays, and no new one is tried (shared/socket-phase.ts). */
  private out = false;
  signedOut(): void {
    this.out = true;
    this.go({ type: "out" });
  }

  /** Leaves the room for good: the socket closes, and this replica's presence goes with it. */
  close(): void {
    this.listening.abort();
    this.baseLater?.now();
    this.baseLater?.stop();
    void this.keeping?.stop();
    this.keeping = null;
    removeAwarenessStates(this.awareness, [this.doc.clientID], "left");
    this.go({ type: "stop" });
  }

  /** An event of the socket's: its new phase, and what that asks for (shared/socket-phase.ts). */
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
        this.askForChanges();
        if (this.awareness.getLocalState()) this.sendAwareness([this.doc.clientID]);
        this.answered = true;
        clearInterval(this.pinger);
        this.pinger = window.setInterval(() => this.ping(), PING_EVERY);
        this.tellFellBack();
        return this.opts.onStatus("up");
      case "down":
        if (f.open) this.opts.onStatus("down");
        return;
      case "retry":
        void this.replicaGo({ type: "failed" });
        this.timer = window.setTimeout(() => this.go({ type: "timer" }), ms(waitFor(f.tries)));
        return;
      case "shut": {
        const ws = this.ws;
        this.ws = null;
        clearInterval(this.pinger);
        if (ws) ws.onclose = ws.onmessage = ws.onopen = null;
        try {
          ws?.close();
        } catch {
          /* gone */
        }
        return;
      }
      case "end":
        if (f.why == "gone") {
          // (Gone before its hello: there's nothing to open.)
          this.noHello(new Error("the document was deleted"));
          return this.opts.onStatus("gone");
        }
        // (Never in: no such document, or not theirs to open. One that was in keeps trying.)
        if (f.why == "refused") return this.noHello(new Error("the host refused the connection"));
        if (f.open) this.opts.onStatus("down");
        // (Signed out: the replica keeps what it has, and the page says "Sign in".)
        if (f.why == SIGNED_OUT) return;
        // Its person may no longer open it: the page opens again, and says so.
        return f.why == "reload" ? location.reload() : this.stale();
    }
  }

  private connect(early?: EarlySocket): void {
    const adopted = !!early && early.readyState < WebSocket.CLOSING && !this.epoch;
    const ws: EarlySocket = adopted ? early! : (this.opts.createSocket ?? ((u) => new WebSocket(u)))(this.url());
    if (early && !adopted) early.close();
    ws.binaryType = "arraybuffer";
    this.ws = ws;
    ws.onmessage = (e) => {
      if (this.ws == ws) this.receive(e.data);
    };
    ws.onopen = () => {
      if (this.ws == ws) this.go({ type: "opened" });
    };
    ws.onclose = (e) => {
      if (this.ws == ws) this.closed(e);
    };
    ws.onerror = () => {};
    // What came before this script did, in order (nothing new can come in between: each message is a task of its own).
    for (const data of ws.early?.splice(0) ?? []) this.receive(data);
    if (ws.readyState == WebSocket.OPEN) this.go({ type: "opened" });
  }

  /** The socket went (or was given up on): presence of everyone else goes with it, and a new one opens a little later. */
  private closed({ code, known }: RoomClose): void {
    // A reattached port may get a sync reply without a new request. Never answer the previous socket.
    this.answerAfterSync.clear();
    this.ws = null;
    clearInterval(this.pinger);
    removeAwarenessStates(
      this.awareness,
      [...this.awareness.getStates().keys()].filter((c) => c != this.doc.clientID),
      this
    );
    this.go({ type: "closed", code, known: known || this.greeted || this.live || holdsState(this.replica), out: this.out });
  }

  /** An idle socket that no longer answers (a laptop woken from sleep, a network that changed) is closed, and opens again. */
  private ping(): void {
    const ws = this.ws;
    if (!ws || !this.connected) return;
    if (!this.answered) {
      this.drop();
      return;
    }
    this.answered = false;
    this.send(PING);
    setTimeout(() => {
      if (this.ws == ws && !this.answered) this.ping();
    }, PONG_WITHIN);
  }

  /**
   * The room refused this replica's history (it lost its own). What this browser keeps of it stays, whole: the page that
   * loads in its place puts its edits in (adopt).
   */
  private stale(): void {
    // (The base that waits for a pause goes with it: the next adopt works against it.)
    this.baseLater?.now();
    const keeping = this.keeping;
    this.keeping = null;
    void (keeping?.stop() ?? Promise.resolve()).then(() => this.opts.onStale());
  }

  /**
   * The socket is given up for dead at once (its close can't finish without a network: it would stay open meanwhile),
   * and a new one opens a little later.
   */
  private drop(): void {
    const ws = this.ws;
    if (!ws) return;
    ws.onclose = ws.onmessage = ws.onopen = null;
    try {
      ws.close();
    } catch {
      /* gone */
    }
    this.closed({ code: 1006 });
  }

  private send(m: Uint8Array | string): void {
    if (this.ws?.readyState == WebSocket.OPEN) this.ws.send(m as string | Uint8Array<ArrayBuffer>);
  }

  private sendAwareness(clients: number[]): void {
    const e = new Encoder();
    e.writeUint(MSG_AWARENESS);
    e.writeBytes(encodeAwarenessUpdate(this.awareness, clients));
    this.send(e.toBytes());
  }

  /** On reconnect, see what disappeared before answering the room with our offline changes: the room's state vector of each doc, by its key. */
  private readonly answerAfterSync = new Map<string, Uint8Array>();

  private receive(data: string | ArrayBuffer): void {
    this.answered = true;
    if (typeof data == "string") {
      if (data == PONG) return;
      let msg: SocketEvent;
      try {
        msg = JSON.parse(data);
      } catch {
        return;
      }
      if (msg?.type == "hello") {
        // A socket on another history than the one this tab started from (the room lost its own in between): never merged.
        const epoch = (msg as Hello).epoch;
        if (this.startEpoch && epoch && epoch != this.startEpoch) {
          this.go({ type: "stop" });
          this.stale();
          return;
        }
        this.greet(msg as Hello);
      }
      this.opts.onEvent(msg);
      return;
    }
    noteBytes(data.byteLength);
    const [key, message] = docOfMessage(new Uint8Array(data));
    const decoder = new Decoder(message);
    switch (decoder.readUint()) {
      case MSG_SYNC: {
        // (A text's message before the tree says the document is split: dropped, never put in the tree. The tab asks
        // for that doc once it knows: askMissing.)
        if (key && !this.doc.split) return;
        const reply = new Encoder();
        reply.writeUint(MSG_SYNC);
        const draft = this.opts.onDraft;
        if (draft && this.live && this.phase.at === "open" && !this.phase.ready && decoder.peekUint() === SYNC_STEP1) {
          decoder.readUint();
          this.answerAfterSync.set(key, decoder.readBytes());
          return;
        }
        // A text this tab doesn't hold: its edit says that file changed.
        const doc = this.doc.doc(key);
        if (!doc) {
          const at = this.live && decoder.peekUint() != SYNC_STEP1 ? pathOf(this.doc, key) : null;
          if (at) noteFiles(new Set([at])), this.opts.onFiles([at]);
          return;
        }
        const vector = this.answerAfterSync.get(key);
        const kind = decoder.peekUint();
        if (vector && draft && kind === SYNC_STEP2) {
          decoder.readUint();
          const update = decoder.readBytes();
          takeAnswer(this.doc, key, Y.decodeStateVector(vector), update, draft, this);
          this.answerAfterSync.delete(key);
          reply.writeUint(SYNC_STEP2);
          reply.writeBytes(Y.encodeStateAsUpdate(doc, vector));
        } else readSyncMessage(decoder, reply, doc, this);
        if (reply.length > 1) this.send(docMessage(key, reply.toBytes()));
        if (kind == SYNC_STEP2) {
          this.asking.delete(key);
          for (const r of this.opening.get(key) ?? []) r();
          this.opening.delete(key);
        }
        // (The tree may name texts it holds no doc of: synced once it has them too.)
        if (!key) this.askMissing();
        if (kind == SYNC_STEP2 && !this.asking.size && this.phase.at == "open" && !this.phase.ready) {
          this.go({ type: "ready" });
          void this.replicaGo({ type: "synced" });
        }
        return;
      }
      case MSG_AWARENESS:
        applyAwarenessUpdate(this.awareness, decoder.readBytes(), this);
        return;
      case MSG_STORED: {
        if (!this.base) return;
        const stored = this.stored.get(key) ?? new Map<number, number>();
        this.stored.set(key, stored);
        for (const [client, clock] of readVector(decoder)) stored.set(client, clock);
        this.nowStored();
        return;
      }
      case MSG_QUERY_AWARENESS:
        this.sendAwareness([this.doc.clientID]);
        return;
    }
  }

  /**
   * Another of the document's pages, from now on (the editor went to it without a reload): its text, or null if the
   * room has no such page (then nothing changes). This tab's caret leaves the page it was on.
   */
  setPath(path: string): string | null {
    if (!textAt(this.doc, path)) return null;
    this.inFile = false;
    this.setCursor(null, null);
    this.joined = path;
    this.file = null;
    this.bind();
    return this.text!.toString();
  }

  /** The file it is on: the one it found, while the room has it; else the one at the path it joined at. */
  private bind(): void {
    const held = this.file != null && pathOf(this.doc, this.file) != null ? textOf(this.doc, this.file) : undefined;
    const id = held ? this.file : (idAt(this.doc, this.joined) ?? null);
    const t = held ?? (id != null ? textOf(this.doc, id) : undefined) ?? null;
    this.file = t ? id : null;
    this.at = this.path;
    if (t == this.text) return;
    this.text?.unobserve(this.observer);
    this.text = t;
    t?.observe(this.observer);
  }

  private observer = (event: Y.YTextEvent, tr: Y.Transaction) => {
    if (tr.origin === this.local) return;
    let inserted = 0,
      deleted = 0;
    for (const op of event.delta) {
      if (typeof op.insert == "string") inserted += op.insert.length;
      else if (op.delete != null) deleted += op.delete;
    }
    const before = this.text!.length - inserted + deleted;
    this.opts.onRemote(deltaToChanges(event.delta, before), authorOf(tr.doc, tr));
  };

  /** The page's text as it was when its Y.Text went: what the editor holds until a new one comes. */
  private lastText = "";

  /**
   * A change of the tree, or of another file's content. The page's own file, moved, stays the page's: nothing to do but
   * to say where its caret is now. The page itself went, or came again (deleted and made again on disk: in one
   * transaction, or one each): the editor holds the text it had until then (`rebind`). Each other file that changed,
   * came, went or moved (the path it left too) is one that changed, for the page that shows it (a stylesheet, an image).
   */
  private filesChanged(key: string, tr: Y.Transaction): void {
    if (!this.live) return;
    const others = pathsTouched(this.doc, key, tr);
    if (!tr.local) noteFiles(others);
    const was = this.at;
    if (!key && treeMaps(this.doc).some((m) => m != assetsById(this.doc) && tr.changed.has(m as Y.AbstractType<any>))) {
      const text = this.text;
      if (text) this.lastText = text._item?.deleted ? textBefore(text) : text.toString();
      this.bind();
      if (this.text && this.text != text) this.opts.onRemote(changesBetween(this.lastText, this.text.toString()), authorOf(tr.doc, tr));
      const cursor = this.awareness.getLocalState()?.cursor as { path: string } | null | undefined;
      if (cursor && cursor.path != this.path && !this.inFile) this.awareness.setLocalStateField("cursor", { ...cursor, path: this.path });
    }
    for (const own of [was, this.path]) others.delete(own);
    if (others.size) this.opts.onFiles([...others]);
  }

  /** A local edit: one Yjs transaction, attributed to this tab's person. */
  push(changes: ChangeSet): void {
    const t = this.text;
    if (!t || changes.empty) return;
    // Typing without keys (dictation, a paste from the menu) is using the tab too.
    this.activate();
    const doc = t.doc!;
    doc.transact(() => {
      const { inserted, deleted } = applyChanges(t, changes);
      if (deleted && !inserted) stamp(doc, this.me!);
    }, this.local);
  }

  /** The room's current text of the document (to check the editor agrees). */
  current(): string {
    return this.text?.toString() ?? "";
  }

  /** The length of the room's current text (a check that costs nothing, before the whole text is compared). */
  currentLength(): number {
    return this.text?.length ?? 0;
  }

  /**
   * Publishes where this tab's caret is (null when it isn't in the document): in the page's text, or in `file`, a
   * text file beside the page that the page's own script edits (file-handle.ts). While the caret is in such a file,
   * the page's own caret is not said.
   */
  setCursor(anchor: number | null, head: number | null, file?: CaretFile): void {
    if (!file && this.inFile) return;
    this.inFile = !!file && anchor != null;
    const t = file?.text ?? this.text,
      aw = this.awareness;
    const prev = aw.getLocalState() ?? {};
    if (!t || anchor == null) {
      if (prev.cursor) aw.setLocalStateField("cursor", null);
      return;
    }
    const rel = (i: number) => Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(t, i));
    const cursor = { path: file?.path ?? this.path, anchor: rel(anchor), head: head == null || head == anchor ? null : rel(head) };
    // A caret is a place in the text (relative to the character after it), so typing doesn't move it: nothing to
    // send then. (Awareness sends every set, the same or not.)
    if (prev.cursor && JSON.stringify(prev.cursor) == JSON.stringify(cursor)) return;
    aw.setLocalStateField("cursor", cursor);
  }

  /** This tab was focused or used: the one its person is shown by (newest even if clocks disagree; sent only once). */
  activate(): void {
    const aw = this.awareness;
    if (!this.me) return;
    const mine = (aw.getLocalState()?.active as number | undefined) ?? 0;
    let newest = -1;
    for (const p of this.others()) if (p.user.kind == "person" && p.user.user == this.me?.user) newest = Math.max(newest, p.active ?? 0);
    if (mine > newest) return;
    aw.setLocalStateField("active", Math.max(Date.now(), newest + 1));
  }

  /** Everyone else as shown: one presence per person, from their last-used tab (none of yours); each agent as it is. */
  shown(): Presence[] {
    const out: Presence[] = [],
      persons = new Map<string, Presence>();
    for (const p of this.others()) {
      if (p.user.kind != "person") {
        out.push(p);
        continue;
      }
      if (p.user.user == this.me?.user) continue;
      const prev = persons.get(p.user.user);
      const newer = !prev || (p.active ?? 0) > (prev.active ?? 0) || ((p.active ?? 0) == (prev.active ?? 0) && p.client > prev.client);
      if (newer) persons.set(p.user.user, p);
    }
    return [...persons.values(), ...out];
  }

  /** Everyone else in the room. */
  others(): Presence[] {
    const out: Presence[] = [];
    for (const [client, s] of this.awareness.getStates()) {
      if (client != this.doc.clientID && s.user) out.push({ client, ...(s as Omit<Presence, "client">) });
    }
    return out;
  }

  /**
   * Everyone else's caret here (as `shown`), with their name, to draw. An agent's shows while it works, so its edits
   * read like a person's typing; once it's idle, a caret left where it last edited would only linger and distract.
   */
  peers(file?: CaretFile): Peer[] {
    const peers: Peer[] = [];
    for (const p of this.shown()) {
      const agent = p.user.kind == "agent";
      if (agent && !p.busy) continue;
      const at = this.positions(p, file);
      if (at)
        peers.push({
          key: p.client,
          name: p.user.name,
          color: p.user.color,
          anchor: at.anchor,
          head: at.head,
          agent,
          ...(agent ? { label: this.agentLabel(p.user, p.activity) } : {}),
        });
    }
    return peers;
  }

  /** An agent as the page names it: short, and whose it is when more than one person is in the document (agentLabel). */
  agentLabel(agent: { name: string; via?: string }, activity: string | null | undefined): { label: string; title: string } {
    const people = new Set(
      this.others()
        .filter((o) => o.user.kind == "person")
        .map((o) => o.user.user)
    );
    if (this.me) people.add(this.me.user);
    return agentLabel(agent, activity, people.size > 1);
  }

  /** A presence's caret and selection as positions in the page's text (or in `file`'s), if it's in it. */
  positions(p: Presence, file?: CaretFile): { anchor: number; head: number | null } | null {
    const c = p.cursor,
      text = file?.text ?? this.text;
    if (!c || c.path != (file?.path ?? this.path) || !text) return null;
    const abs = (j: unknown) => {
      // (In the text's own doc: a split document's text has one.)
      const pos = Y.createAbsolutePositionFromRelativePosition(Y.createRelativePositionFromJSON(j), text.doc!);
      return pos && pos.type === text ? pos.index : null;
    };
    const anchor = abs(c.anchor);
    if (anchor == null) return null;
    return { anchor, head: c.head ? abs(c.head) : null };
  }

  /** What this browser keeps of the replica is written now: the page that loads in this one's place opens from it if the room is slow. */
  keepNow(): Promise<void> {
    return this.keeping?.flush() ?? Promise.resolve();
  }

  /**
   * Whether this tab's edits are on their way to the room: connected, synced, and nothing left in the socket's buffer
   * (live.ts waits for it before a reload for a new release). False while offline: they're kept here until it's back.
   * A socket that is opening is waited for: its first sync takes the edits. (Was a bug: the editor starts from the
   * start's answer, before its socket is open. A page that asked to load again then (frame.ts, flush) came made from
   * the room's text without this tab's edits, and asked again, over and over.)
   */
  async flushed(): Promise<boolean> {
    for (let i = 0; i < 60; i++) {
      const ws = this.ws,
        p = this.phase;
      if (p.at != "connecting" && !(p.at == "open" && !p.ready)) {
        if (p.at != "open" || !ws) return false;
        if (ws.bufferedAmount == 0) {
          await sleep(150);
          return this.connected;
        }
      }
      await sleep(50);
    }
    return false;
  }

  /**
   * Everything this tab holds of the room, for the page that reloads in its place, with the room's epoch:
   * merged into the room after the reload, it brings back any edit that hadn't reached it (and changes nothing
   * otherwise). Null when it's too big to keep in the tab.
   */
  held(max = 1_500_000): { epoch: string; update: string } | null {
    const u = docsUpdate(this.doc);
    if ((u.length * 4) / 3 > max) return null;
    return { epoch: String(roomInfo(this.doc).get("epoch") ?? ""), update: base64(u) };
  }

  /** Merges what the page before a reload held (held()), if it's of this same room's history. */
  merge(held: { epoch: string; update: string } | undefined): void {
    if (!held || typeof held.update != "string" || held.epoch != String(roomInfo(this.doc).get("epoch") ?? "")) return;
    try {
      this.mergeLocal(fromBase64(held.update), "held");
    } catch (e) {
      console.warn("couldn't merge the edits kept across the reload", e);
    }
  }

  /** This tab's state vector, so the host can wait until the room has its edits. */
  vector(): string {
    return stateVector(this.doc);
  }

  /** Waits until this tab has every edit some other participant had (a state vector), or gives up. */
  waitFor(vector: string, timeoutMs = 3000): Promise<boolean> {
    if (hasSeen(this.doc, vector)) return Promise.resolve(true);
    return new Promise((resolve) => {
      const check = () => {
        if (hasSeen(this.doc, vector)) {
          stop();
          clearTimeout(timer);
          resolve(true);
        }
      };
      const timer = setTimeout(() => {
        stop();
        resolve(false);
      }, timeoutMs);
      const stop = this.doc.onUpdate(check);
    });
  }
}

/**
 * A text as it was before `tr`, which deleted it. A deleted Y.Text reads as "", but what `tr` deleted keeps its
 * content until the transaction ends; what was deleted before has none (the doc collected it: Yjs's gc).
 */
function textBefore(t: Y.Text): string {
  let s = "";
  for (let n = t._start; n; n = n.right) s += n.content.getContent().join("");
  return s;
}
