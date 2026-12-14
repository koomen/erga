// Local Yjs replica of an Erga document room (/d/<id>/api/room) synced
// bidirectionally to a local folder on disk. Reuses Erga's wire protocol
// (contracts/room/yjs.ts), Y.Doc schema (document/model/content.ts), and
// 3-way word-level rebase (document/model/merge.ts) so edits made by any local
// coding agent merge cleanly with live human typing in the browser.
//
// Trap: a mount never takes the document's files over the folder unseen. The bridge keeps what it last synced of each
// file outside the folder (`base`: the text, or the digest of a file that isn't text). At a mount (`adoptDisk`) a file
// that differs from it changed while the document was not mounted: it is merged as the live sync merges, and what can't
// be merged stays beside its file (`keepAside`, <name>.offline-<date>-<time>), which never syncs. A mount deletes
// nothing in the document. Each change of what was last synced goes to the record as it is made (sync-record.ts).
//
// Trap: a file that is missing in the folder is a delete in the document only while the folder is the one that was
// mounted (`rooted`). A folder that is gone, replaced or unreadable (the home or docs/ moved, a disk unmounted, a
// second daemon's new folder) is a lost mount: the sync stops and says so (`onProblem`), sends nothing, and writes
// nothing more, to the folder or to the record. Each pass asks `rooted` first (`enqueue`), and `deleteRemote` asks
// again after the pass read the disk. It also refuses a pass that deletes more than half of the document's files.
//
// Trap: a file is its id in the document (document/model/content.ts), and a path in the folder. The sync works by
// path, through content.ts's functions, never on the maps' keys. When the document moves a file, the folder's file
// moves as it is (`followMoves`), with its record: what an agent wrote to it and the document has not yet is merged
// at its new path. The record's `places` say where each file last was, so a move made while the bridge was stopped
// is followed at the next mount. A move that can't be made (a file in the way, two files that traded places) is left
// to the passes, which merge by each path's text. A file renamed in the folder is a delete and a new file: only the
// document's own move keeps a file's comments.

import { existsSync, mkdirSync, statSync, watch, type FSWatcher } from "node:fs";
import { mkdir, readFile, rename, rm, stat } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import * as Y from "yjs";
import {
  applyChanges,
  assetAt,
  assetsById,
  dropFile,
  filePaths,
  hasFile,
  folders,
  isTextPath,
  pathOf,
  pathsById,
  putText,
  roomInfo,
  TEXT_MAX,
  textAt,
  texts,
  textsById,
} from "../../document/model/content.ts";
import { rebaseOnce, rebaseWithDrops, withShared } from "../../document/model/merge.ts";
import { cleanPath } from "../../document/model/pages.ts";
import { applyStart, PING, PONG, wholeStart } from "../../contracts/room/socket.ts";
import { COALESCE_DEBOUNCE_MS, COALESCE_MAX_WAIT_MS, createCoalescer, type Coalescer } from "../../shared/coalesce.ts";
import { isBridgeGeneratedText } from "../../shared/instructions.ts";
import {
  assetDigest,
  copyName,
  decodeUtf8,
  isBridgeGeneratedFile,
  isHashOf,
  KEPT,
  localIgnored,
  lostWhy,
  stamp,
  walk,
  writeAtomic,
} from "./folder-files.ts";
import { Refused } from "./mount-retry.ts";
import { SyncRecord } from "./sync-record.ts";
import { canSwap, LEFT, recover, writeOver } from "./write-over.ts";
import { DocProblemTracker, type BridgeProblemEntry, type RuntimeProblemInput, type SyncProblem } from "./problems.ts";
import {
  Awareness,
  Decoder,
  Encoder,
  MSG_AWARENESS,
  MSG_QUERY_AWARENESS,
  MSG_STORED,
  MSG_SYNC,
  applyAwarenessUpdate,
  encodeAwarenessUpdate,
  readSyncMessage,
  removeAwarenessStates,
  writeSyncStep1,
  writeUpdate,
} from "../../contracts/room/yjs.ts";

const PING_EVERY_MS = 15_000;
const POLL_EVERY_MS = 1_000;
const DEBOUNCE_MS = 80;

export type SyncStatus = "connecting" | "synced" | "reconnecting" | "gone" | "closed";

export interface YjsSyncOptions {
  /** Erga server origin, e.g. "https://erga.dev" or "http://localhost:4400". */
  origin: string;
  /** Erga document id. */
  docId: string;
  /** Managed local directory to mirror the document's files into (~/.erga/docs/...). */
  dir: string;
  /** Where the bridge keeps what it last synced of each file, outside `dir`: the base of the merge at the next mount. */
  base: string;
  /** Returns the current valid Bearer token for `origin`. */
  token: () => Promise<string>;
  /** Optional status listener. */
  onStatus?: (status: SyncStatus) => void;
  /** Hears of a lost mount and of a refused delete. */
  onProblem?: (problem: SyncProblem) => void;
  /** Optional log callback. */
  log?: (line: string) => void;
  /** Optional fs.watch override for deterministic testing. */
  watch?: typeof watch;
  /** Optional override for the save/runtime problem flicker-hold duration (ms; defaults to 3000). */
  problemHoldMs?: number;
  /** Optional override for the fallback disk-poll interval (ms; defaults to POLL_EVERY_MS = 1000). */
  pollEveryMs?: number;
  /** Called once a syntax or runtime problem persists past the flicker hold. */
  onCodeProblem?: (notice: string, entry: BridgeProblemEntry) => void;
  /** Called when index.html changes (remotely or locally) so per-mount disk guides can refresh. */
  onIndexChanged?: (html: string) => void;
}

/**
 * Bidirectional Yjs <-> filesystem mirror for one Erga document.
 * Local edits go through `rebase(base, current, incoming)` so concurrent
 * browser edits are preserved character-for-character.
 */
export class YjsDiskSync {
  doc = new Y.Doc();
  awareness = new Awareness(this.doc);
  private readonly LOCAL = { localDisk: true };
  private readonly REMOTE = { remoteRoom: true };
  private ws: WebSocket | null = null;
  private watcher: FSWatcher | null = null;
  private poller: ReturnType<typeof setInterval> | null = null;
  private pinger: ReturnType<typeof setInterval> | null = null;
  private debounce: ReturnType<typeof setTimeout> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private tries = 0;
  private status: SyncStatus = "connecting";
  private closed = false;
  private epoch: string | null = null;
  private needsReAdopt = false;
  /** What the bridge last synced of the folder, kept outside it (sync-record.ts). */
  private readonly record: SyncRecord;
  /** Last text synced from the remote room for each text file (used by reAdoptEpoch). */
  private remoteBase = new Map<string, string>();
  /** Relative paths queued by fs.watch or poll. */
  private dirty = new Set<string>();
  /** Remote Yjs text paths waiting for a coalesced disk write (shared/coalesce.ts). */
  private remoteDirty = new Set<string>();
  private readonly remoteCoalescer: Coalescer;
  private rescan = false;
  /** File stamps (mtimeMs:size) for fallback polling. */
  private stamps = new Map<string, string>();
  /** Serializes disk <-> Yjs sync passes so writes and reads never interleave. */
  private queue: Promise<void> = Promise.resolve();
  /** The mounted folder's identity: a folder at the same path with another one is not the mount. */
  private root = { dev: 0, ino: 0 };
  /** What this mount took from the folder: the files that changed while the document was not mounted. */
  readonly merged: string[] = [];
  /** What this mount could not merge: each file as it is now named, beside its own. */
  readonly kept: string[] = [];
  /** How long `start` took at each step (ms), and the size of the room's state it fetched: for the daemon's log. */
  readonly took = { fetchMs: 0, diskMs: 0, socketMs: 0, bytes: 0 };
  /** Tracks save-time syntax checks (`.erga-problems.json`) and server-pushed runtime problems. */
  private readonly problems: DocProblemTracker;

  constructor(private readonly opts: YjsSyncOptions) {
    this.record = new SyncRecord(opts.base);
    this.awareness.setLocalState(null);
    this.remoteCoalescer = createCoalescer({
      debounceMs: COALESCE_DEBOUNCE_MS,
      maxWaitMs: COALESCE_MAX_WAIT_MS,
      write: () =>
        this.enqueue(async () => {
          if (!this.remoteDirty.size) return;
          const paths = new Set(this.remoteDirty);
          this.remoteDirty.clear();
          await this.writeRemoteTexts(paths);
        }),
    });
    this.problems = new DocProblemTracker({
      docId: opts.docId,
      dir: opts.dir,
      holdMs: opts.problemHoldMs,
      onNotify: opts.onCodeProblem,
      log: (msg) => this.log(msg),
    });
  }

  /** Records a server-pushed runtime problem (deduped against local syntax checks) and updates `.erga-problems.json`. */
  recordRuntimeProblem(input: RuntimeProblemInput): Promise<boolean> {
    return this.problems.onRuntimeProblem(input);
  }

  /** Clears server-reported runtime problems for `paths` from `.erga-problems.json`. */
  clearRuntimeProblems(paths: readonly string[]): Promise<void> {
    return this.problems.onClear(paths);
  }

  private log(msg: string): void {
    this.opts.log?.(`[yjs ${this.opts.docId}] ${msg}`);
  }

  private setStatus(s: SyncStatus): void {
    if (this.status == s) return;
    this.status = s;
    this.opts.onStatus?.(s);
  }

  /** Connects to Erga, writes initial files to `opts.dir`, and starts live bidirectional sync. */
  async start(): Promise<void> {
    mkdirSync(this.opts.dir, { recursive: true });
    const { dev, ino } = statSync(this.opts.dir);
    this.root = { dev, ino };
    let t = performance.now();
    const lap = () => Math.round(-t + (t = performance.now()));
    try {
      await this.fetchStart();
      this.took.fetchMs = lap();
      await this.adoptDisk();
      await this.snapshotStamps();
      this.bindDoc(this.doc);
      this.startWatching();
      this.took.diskMs = lap();
      await this.connectSocket();
      this.took.socketMs = lap();
      this.setStatus("synced");
    } catch (e) {
      await this.stop();
      throw e;
    }
  }

  /** Lists all files currently in the synced Yjs document. */
  paths(): string[] {
    return filePaths(this.doc);
  }

  /** Forces any pending remote writes and local disk edits to flush right now (useful in tests & before close). */
  async flush(): Promise<void> {
    await this.remoteCoalescer.flush();
    if (this.debounce) {
      clearTimeout(this.debounce);
      this.debounce = null;
    }
    this.rescan = true;
    await this.enqueue(() => this.applyDiskChanges());
  }

  async stop(opts: { exiting?: boolean } = {}): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.problems.dispose();
    this.setStatus("closed");
    this.remoteCoalescer.discard();
    this.remoteDirty.clear();
    if (this.debounce) clearTimeout(this.debounce);
    if (this.poller) clearInterval(this.poller);
    if (this.pinger) clearInterval(this.pinger);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    // Trap: on macOS, recursive fs.watch().close() calls FSEventStreamStop and can synchronously block the event loop
    // for 5-20+ s when fseventsd is busy. When the daemon process is exiting, the kernel tears down the stream on exit.
    if (!opts.exiting) this.watcher?.close();
    this.watcher = null;
    removeAwarenessStates(this.awareness, [this.doc.clientID], "local");
    this.awareness.destroy();
    try {
      this.ws?.close(1000, "closed");
    } catch {
      /* ignore */
    }
    this.ws = null;
    this.doc.destroy();
  }

  /** True while the mount's folder is the one that was mounted. Else the mount is lost: the sync stops here. */
  private async rooted(): Promise<boolean> {
    if (this.closed) return false;
    const why = await lostWhy(this.opts.dir, this.root);
    if (!why || this.closed) return !why;
    this.log(`mount lost: ${this.opts.dir} ${why}. Sync stopped; nothing deleted in the document.`);
    await this.stop();
    this.opts.onProblem?.({
      kind: "mount_lost",
      text: `Erga stopped the sync of this document: its folder on this computer ${why}. No file was deleted. Connect the agent again.`,
    });
    return false;
  }

  // ---------------------------------------------------------------- doc bindings

  private bindDoc(doc: Y.Doc): void {
    doc.on("update", (update: Uint8Array, origin: unknown) => {
      if (origin === this.REMOTE) return;
      const e = new Encoder();
      e.writeUint(MSG_SYNC);
      writeUpdate(e, update);
      this.sendBytes(e.toBytes());
    });
    this.awareness.on("update", ({ added, updated, removed }, origin) => {
      if (origin === this.REMOTE) return;
      const clients = [...added, ...updated, ...removed];
      if (!clients.length) return;
      const e = new Encoder();
      e.writeUint(MSG_AWARENESS);
      e.writeBytes(encodeAwarenessUpdate(this.awareness, clients));
      this.sendBytes(e.toBytes());
    });
    textsById(doc).observeDeep((events) => {
      let any = false;
      /** A text of the document changed, or came: its file's path now. (One that went: the paths' observer, below.) */
      const changed = (id: unknown) => {
        const path = typeof id == "string" ? pathOf(doc, id) : undefined;
        if (path == null) return;
        this.remoteDirty.add(path);
        any = true;
      };
      for (const ev of events) {
        if (ev.transaction.origin === this.LOCAL) continue;
        if (ev.target === textsById(doc)) for (const k of (ev as Y.YMapEvent<Y.Text>).keysChanged) changed(k);
        else if (ev.path.length) changed(ev.path[0]);
      }
      if (any) this.remoteCoalescer.dirty();
    });
    assetsById(doc).observe((ev) => {
      if (ev.transaction.origin === this.LOCAL) return;
      const touched = new Set([...ev.keysChanged].flatMap((id) => pathOf(doc, id) ?? []));
      if (touched.size) void this.enqueue(() => this.syncRemoteAssets(touched));
    });
    // A file came, went or moved. The folder's own (LOCAL): where it is, at once. The document's: the folder's file
    // follows a move, and then each path that had or has a file is looked at, as the passes look at any path.
    pathsById(doc).observe((ev) => {
      const touched = new Set<string>();
      for (const [id, change] of ev.keys) {
        const now = pathOf(doc, id);
        if (ev.transaction.origin === this.LOCAL) {
          if (now != null) this.record.places.set(id, now);
          else this.record.places.delete(id);
          continue;
        }
        for (const path of [change.oldValue, now]) if (typeof path == "string") touched.add(path);
      }
      if (touched.size)
        void this.enqueue(async () => {
          await this.followMoves();
          await this.lookAgain(touched);
        });
    });
    folders(doc).observe((ev) => {
      if (ev.transaction.origin === this.LOCAL) return;
      void this.enqueue(async () => {
        for (const dir of folders(doc).keys()) {
          const clean = cleanPath(dir);
          if (clean && !localIgnored(clean)) await mkdir(join(this.opts.dir, clean), { recursive: true }).catch(() => {});
        }
      });
    });
  }

  // ---------------------------------------------------------------- network

  /** The document as Erga holds it now (all its answers). */
  private async askStart() {
    const ask = async (next?: Uint8Array) => {
      const res = await fetch(`${this.opts.origin}/d/${this.opts.docId}/api/start`, {
        headers: { Authorization: `Bearer ${await this.opts.token()}`, "User-Agent": "erga-bridge" },
        ...(next && { method: "POST", body: next as Uint8Array<ArrayBuffer> }),
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) throw new Refused(`/d/${this.opts.docId}/api/start failed (${res.status}): ${await res.text()}`, res.status);
      return new Uint8Array(await res.arrayBuffer());
    };
    return wholeStart<{ epoch?: string }>(await ask(), ask);
  }

  private async fetchStart(): Promise<void> {
    const { hello, parts } = await this.askStart();
    this.took.bytes = parts.reduce((n, p) => n + p.length, 0);
    applyStart(this.doc, parts, this.REMOTE);
    this.remoteBase.clear();
    for (const [p, t] of texts(this.doc)) this.remoteBase.set(p, t.toString());
    this.epoch = hello.epoch ?? roomInfo(this.doc).get("epoch") ?? null;
  }

  private async connectSocket(): Promise<void> {
    if (this.closed) return;
    const token = await this.opts.token();
    if (this.closed) return;
    const wsUrl = new URL(`${this.opts.origin.replace(/^http/, "ws")}/d/${this.opts.docId}/api/room`);
    if (this.epoch) wsUrl.searchParams.set("epoch", this.epoch);

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const done = (fn: () => void) => {
        if (settled) return;
        settled = true;
        fn();
      };
      // Bun's WebSocket constructor accepts custom headers in the second argument.
      const ws = new (WebSocket as unknown as new (url: string, opts: { headers: Record<string, string> }) => WebSocket)(wsUrl.toString(), {
        headers: { Authorization: `Bearer ${token}`, "User-Agent": "erga-bridge" },
      });
      ws.binaryType = "arraybuffer";
      this.ws = ws;

      ws.addEventListener("open", () => {
        if (this.closed) {
          ws.close(1000, "closed");
          done(resolve);
          return;
        }
        this.tries = 0;
        const e = new Encoder();
        e.writeUint(MSG_SYNC);
        writeSyncStep1(e, this.doc);
        this.sendBytes(e.toBytes());
        if (this.awareness.getLocalState()) {
          const aw = new Encoder();
          aw.writeUint(MSG_AWARENESS);
          aw.writeBytes(encodeAwarenessUpdate(this.awareness, [this.doc.clientID]));
          this.sendBytes(aw.toBytes());
        }
        if (this.pinger) clearInterval(this.pinger);
        this.pinger = setInterval(() => {
          try {
            if (this.ws?.readyState == WebSocket.OPEN) this.ws.send(PING);
          } catch {
            /* closing */
          }
        }, PING_EVERY_MS);
        this.setStatus("synced");
        done(resolve);
      });

      ws.addEventListener("message", (ev) => {
        if (typeof ev.data == "string") {
          if (ev.data == PONG) return;
          this.problems.onFrame(ev.data);
          return;
        }
        const bytes = ev.data instanceof ArrayBuffer ? new Uint8Array(ev.data) : new Uint8Array(ev.data as Uint8Array);
        this.handleBinary(bytes);
      });

      ws.addEventListener("close", (ev) => {
        if (this.ws === ws) this.ws = null;
        if (this.pinger) {
          clearInterval(this.pinger);
          this.pinger = null;
        }
        if (this.closed) return done(resolve);
        if (ev.code == 4404) {
          this.setStatus("gone");
          done(() => reject(new Error("Document was deleted.")));
          return;
        }
        if (ev.code == 4409) {
          this.log("stale epoch, adopting local edits onto fresh room state");
          this.needsReAdopt = true;
          void this.reAdoptEpoch();
          done(resolve);
          return;
        }
        this.setStatus("reconnecting");
        this.scheduleReconnect();
        done(resolve);
      });

      ws.addEventListener("error", () => {
        if (!settled) done(() => reject(new Error("Could not open room WebSocket.")));
      });
    });
  }

  private scheduleReconnect(): void {
    if (this.closed || this.reconnectTimer) return;
    const wait = Math.min(5_000, 250 * 2 ** Math.min(this.tries++, 5));
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.needsReAdopt) {
        void this.reAdoptEpoch();
        return;
      }
      void this.connectSocket().catch(() => this.scheduleReconnect());
    }, wait);
  }

  /** Re-syncs after a room epoch reset without losing local disk edits (document/model/merge.ts, rebaseOnce). */
  private async reAdoptEpoch(): Promise<void> {
    await this.enqueue(async () => {
      try {
        const { hello, parts } = await this.askStart();
        if (this.closed) return;
        this.remoteCoalescer.discard();
        this.remoteDirty.clear();
        const oldTexts = new Map<string, string>();
        for (const [p, t] of texts(this.doc)) oldTexts.set(p, t.toString());
        const oldRemoteBase = new Map(this.remoteBase);

        this.awareness.destroy();
        this.doc.destroy();
        this.doc = new Y.Doc();
        this.awareness = new Awareness(this.doc);
        this.awareness.setLocalState(null);

        applyStart(this.doc, parts, this.REMOTE);
        this.remoteBase.clear();
        for (const [p, t] of texts(this.doc)) this.remoteBase.set(p, t.toString());
        this.epoch = hello.epoch ?? roomInfo(this.doc).get("epoch") ?? null;

        this.doc.transact(() => {
          for (const [path, ours] of oldTexts) {
            const base = oldRemoteBase.get(path);
            const current = textAt(this.doc, path);
            if (!current) {
              if (base == null || ours != base) {
                const nt = new Y.Text();
                nt.insert(0, ours);
                putText(this.doc, path, nt);
              }
              continue;
            }
            if (base == null || ours == base) continue;
            applyChanges(current, rebaseOnce(base, current.toString(), ours));
          }
        }, this.LOCAL);
        this.needsReAdopt = false;
        await this.followMoves();
        await this.syncRemoteToDisk();
        this.bindDoc(this.doc);
        await this.connectSocket();
      } catch (e) {
        this.log(`epoch re-adopt failed: ${e instanceof Error ? e.message : e}`);
        if (!this.closed) {
          this.setStatus("reconnecting");
          this.scheduleReconnect();
        }
      }
    });
  }

  private handleBinary(bytes: Uint8Array): void {
    try {
      const d = new Decoder(bytes);
      const type = d.readUint();
      if (type == MSG_SYNC) {
        const reply = new Encoder();
        reply.writeUint(MSG_SYNC);
        readSyncMessage(d, reply, this.doc, this.REMOTE);
        if (reply.length > 1) this.sendBytes(reply.toBytes());
        const e = roomInfo(this.doc).get("epoch");
        if (e) this.epoch = e;
      } else if (type == MSG_AWARENESS) {
        applyAwarenessUpdate(this.awareness, d.readBytes(), this.REMOTE);
      } else if (type == MSG_QUERY_AWARENESS) {
        if (this.awareness.getLocalState()) {
          const aw = new Encoder();
          aw.writeUint(MSG_AWARENESS);
          aw.writeBytes(encodeAwarenessUpdate(this.awareness, [this.doc.clientID]));
          this.sendBytes(aw.toBytes());
        }
      } else if (type == MSG_STORED) {
        // Stored state vector acknowledgement; nothing required for disk mirror.
      }
    } catch (e) {
      this.log(`ignored malformed frame: ${e instanceof Error ? e.message : e}`);
    }
  }

  private sendBytes(bytes: Uint8Array): void {
    try {
      if (this.ws?.readyState == WebSocket.OPEN) this.ws.send(bytes.slice());
    } catch {
      /* reconnect will resync */
    }
  }

  // ---------------------------------------------------------------- remote -> disk

  private async syncRemoteToDisk(): Promise<void> {
    for (const dir of folders(this.doc).keys()) {
      const clean = cleanPath(dir);
      if (clean && !localIgnored(clean)) await mkdir(join(this.opts.dir, clean), { recursive: true });
    }
    // A file that the document dropped goes from the folder, unless the folder changed it (writeRemoteTexts). A file
    // that the bridge has not synced is the folder's new one (an agent made it a moment ago): the folder's pass adds
    // it to the document.
    const there = await this.walkDisk();
    await this.writeRemoteTexts(new Set([...texts(this.doc).map(([p]) => p), ...there.filter((rel) => this.record.text.has(rel))]));
    await this.syncRemoteAssets(new Set([...this.assetPaths(), ...there.filter((rel) => this.record.assets.has(rel))]));
    this.rescan = true;
    this.scheduleDiskPass();
  }

  /** The paths of the document's files that aren't text. */
  private assetPaths(): string[] {
    return filePaths(this.doc).filter((p) => assetAt(this.doc, p) != null);
  }

  /**
   * Paths whose file the document changed (one came, went or moved): each as its pass looks at it, a text's or another
   * file's. (A path with a text is the texts' only: the record of an upload that Erga kept as text stays, or the
   * folder's pass sends the file again.)
   */
  private async lookAgain(paths: Set<string>): Promise<void> {
    const of = (has: (p: string) => boolean) => new Set([...paths].filter(has));
    const text = (p: string) => !!textAt(this.doc, p);
    await this.writeRemoteTexts(of((p) => text(p) || this.record.text.has(p)));
    await this.syncRemoteAssets(
      of((p) => !text(p) && (assetAt(this.doc, p) != null || this.record.assets.has(p) || this.record.docAssets.has(p)))
    );
  }

  /**
   * Each file that the document moved since the folder last followed goes to its new path in the folder, as it is:
   * with what an agent wrote to it that the document has not yet (the pass at its new path merges that), and with
   * the bridge's record of it. A file moves only to a path where the folder has none; a move whose path is taken waits
   * for the ones before it (a file that takes the path another one left). What is left then is not moved (the top).
   */
  private async followMoves(): Promise<void> {
    let left: [from: string, to: string][] = [];
    for (const [id, was] of this.record.places) {
      const now = pathOf(this.doc, id);
      if (now != null && now != was) left.push([was, now]);
    }
    for (let moved = true; moved && left.length; ) {
      moved = false;
      const wait: typeof left = [];
      for (const [from, to] of left) {
        if (await this.moveLocal(from, to)) moved = true;
        else wait.push([from, to]);
      }
      left = wait;
    }
    await this.placed();
  }

  /** Where each file of the document is now, recorded: after a mount too, with the files it took from the folder. */
  private async placed(): Promise<void> {
    this.record.places.clear();
    for (const [id, path] of pathsById(this.doc)) if (pathOf(this.doc, id) != null) this.record.places.set(id, path);
    await this.record.save();
  }

  /** The folder's file at `from` goes to `to`, with the bridge's record of it. False: there is none, or `to` is taken or never syncs. */
  private async moveLocal(from: string, to: string): Promise<boolean> {
    const [a, b] = [join(this.opts.dir, from), join(this.opts.dir, to)];
    if (cleanPath(to) != to || localIgnored(to) || localIgnored(from) || !existsSync(a) || existsSync(b)) return false;
    await mkdir(dirname(b), { recursive: true });
    await rename(a, b);
    await this.record.move(from, to);
    const had = this.remoteBase.get(from);
    this.remoteBase.delete(from);
    if (had != null) this.remoteBase.set(to, had);
    for (const waits of [this.dirty, this.remoteDirty]) if (waits.delete(from)) waits.add(to);
    this.stamps.delete(from);
    await this.stampFile(to);
    this.log(`moved ${from} to ${to}, as the document did`);
    return true;
  }

  private async writeRemoteTexts(paths: Set<string>): Promise<void> {
    for (const raw of paths) {
      const rel = cleanPath(raw);
      if (!rel || localIgnored(rel)) continue;
      const yText = textAt(this.doc, rel);
      const abs = join(this.opts.dir, rel);
      const content = yText?.toString();
      if (content != null) this.remoteBase.set(rel, content);
      const base = this.record.text.get(rel);
      if (base === content && existsSync(abs)) continue;
      // The file has a change that the document has not yet (an agent wrote it a moment ago, or made it): the
      // document's text does not take its place, and a file that the document dropped stays. The folder's pass merges
      // the two, and writes what comes of it, or puts the file back in the document, or keeps both (applyDiskChanges).
      const there = await readFile(abs).then(
        (b) => new Uint8Array(b),
        () => null
      );
      // (Bytes that are no text are a change too.)
      const disk = there && decodeUtf8(there);
      if (there && disk !== base && disk !== content && !(rel == "AGENTS.md" && disk != null && isBridgeGeneratedText(disk))) {
        this.dirty.add(rel);
        this.scheduleDiskPass();
        continue;
      }
      if (content == null) {
        await this.record.dropText(rel);
        this.remoteBase.delete(rel);
        await rm(abs, { force: true }).catch(() => {});
        continue;
      }
      if (!(await writeOver(this.opts.dir, abs, there, content))) {
        this.dirty.add(rel);
        this.scheduleDiskPass();
        continue;
      }
      await this.record.setText(rel, content);
      await this.stampFile(rel);
      if (rel == "index.html") this.opts.onIndexChanged?.(content);
    }
  }

  private async syncRemoteAssets(paths: Set<string>): Promise<void> {
    const token = await this.opts.token().catch(() => null);
    for (const raw of paths) {
      const rel = cleanPath(raw);
      if (!rel || localIgnored(rel)) continue;
      const hash = assetAt(this.doc, rel);
      const abs = join(this.opts.dir, rel);
      if (!hash) {
        this.record.assets.delete(rel);
        this.record.docAssets.delete(rel);
        if (!textAt(this.doc, rel)) await rm(abs, { force: true }).catch(() => {});
        continue;
      }
      if ((this.record.docAssets.get(rel) == hash || this.record.assets.get(rel) == hash) && existsSync(abs)) continue;
      // (A file of this name that the folder made, and the bridge has not synced: the folder's pass keeps both.)
      if (!this.record.assets.has(rel) && !this.record.docAssets.has(rel) && existsSync(abs)) {
        this.dirty.add(rel);
        this.scheduleDiskPass();
        continue;
      }
      if (!token) continue;
      const encoded = rel.split("/").map(encodeURIComponent).join("/");
      const res = await fetch(`${this.opts.origin}/d/${this.opts.docId}/doc/${encoded}`, {
        headers: { Authorization: `Bearer ${token}`, "User-Agent": "erga-bridge" },
        signal: AbortSignal.timeout(30_000),
      }).catch(() => null);
      if (!res?.ok) continue;
      const bytes = new Uint8Array(await res.arrayBuffer());
      await writeAtomic(abs, bytes);
      await this.stampFile(rel);
      // (Each file's record as it lands, never before it: a stop between the two leaves a file that the next mount
      // knows by the document's hash, isHashOf; a record of bytes the folder doesn't hold would send old ones back.)
      this.record.docAssets.set(rel, hash);
      this.record.assets.set(rel, assetDigest(bytes));
      await this.record.save();
    }
    await this.record.save();
  }

  // ---------------------------------------------------------------- disk -> remote

  private startWatching(): void {
    try {
      this.watcher = (this.opts.watch ?? watch)(this.opts.dir, { recursive: true }, (_event, name) => {
        if (typeof name != "string") {
          this.rescan = true;
        } else {
          const rel = cleanPath(name.split(sep).join("/"));
          if (rel && !localIgnored(rel) && !isBridgeGeneratedFile(this.opts.dir, rel)) this.dirty.add(rel);
        }
        this.scheduleDiskPass();
      });
    } catch {
      /* fallback poller still runs */
    }
    this.poller = setInterval(() => {
      void this.pollDisk();
    }, this.opts.pollEveryMs ?? POLL_EVERY_MS);
  }

  private scheduleDiskPass(): void {
    if (this.closed) return;
    if (this.debounce) clearTimeout(this.debounce);
    this.debounce = setTimeout(() => {
      this.debounce = null;
      void this.enqueue(() => this.applyDiskChanges());
    }, DEBOUNCE_MS);
  }

  private walkDisk(): Promise<string[]> {
    return walk(this.opts.dir);
  }

  private async stampFile(rel: string): Promise<void> {
    const s = await stat(join(this.opts.dir, rel)).catch(() => null);
    if (s?.isFile()) this.stamps.set(rel, `${s.mtimeMs}:${s.size}`);
    else this.stamps.delete(rel);
  }

  private async snapshotStamps(): Promise<void> {
    this.stamps.clear();
    for (const rel of await this.walkDisk()) await this.stampFile(rel);
  }

  private async pollDisk(): Promise<void> {
    if (!(await this.rooted())) return;
    const seen = new Set<string>();
    let changed = false;
    for (const rel of await this.walkDisk()) {
      seen.add(rel);
      const s = await stat(join(this.opts.dir, rel)).catch(() => null);
      if (!s?.isFile()) continue;
      const stamp = `${s.mtimeMs}:${s.size}`;
      if (this.stamps.get(rel) != stamp) {
        this.stamps.set(rel, stamp);
        this.dirty.add(rel);
        changed = true;
      }
    }
    for (const old of [...this.stamps.keys()]) {
      if (!seen.has(old)) {
        this.stamps.delete(old);
        this.dirty.add(old);
        changed = true;
      }
    }
    if (changed) this.scheduleDiskPass();
  }

  private async applyDiskChanges(): Promise<void> {
    if (this.closed) return;
    await this.ended();
    const targets = new Set(this.dirty);
    this.dirty.clear();
    if (this.rescan) {
      this.rescan = false;
      for (const rel of await this.walkDisk()) targets.add(rel);
      for (const rel of this.record.text.keys()) targets.add(rel);
      for (const rel of this.record.assets.keys()) targets.add(rel);
    }
    const gone: string[] = [];
    for (const rel of targets) {
      if (localIgnored(rel) || isBridgeGeneratedFile(this.opts.dir, rel)) continue;
      const abs = join(this.opts.dir, rel);
      // (Only "no such file" is a removed file. A file that cannot be read stays as it is.)
      const s = await stat(abs).catch((e: NodeJS.ErrnoException) => (e.code == "ENOENT" || e.code == "ENOTDIR" ? null : e));
      if (s instanceof Error) continue;
      if (!s || !s.isFile()) {
        // (A file with a change of the document's on its way to the folder goes not: that change brings it back.)
        if (!this.remoteDirty.has(rel) && (this.record.text.has(rel) || this.record.assets.has(rel))) gone.push(rel);
        continue;
      }
      this.stamps.set(rel, `${s.mtimeMs}:${s.size}`);
      const bytes = new Uint8Array(await readFile(abs));
      const text = isTextPath(rel) && bytes.length <= TEXT_MAX ? decodeUtf8(bytes) : null;
      if (text != null) {
        const prev = this.record.text.get(rel);
        if (prev === text) continue;
        const theirs = textAt(this.doc, rel)?.toString();
        if (prev == null && theirs != null && theirs !== text) {
          await this.keepBoth(rel, text, theirs);
          continue;
        }
        await this.record.setText(rel, text);
        let merged = text;
        this.doc.transact(() => {
          // (Over a file of the document's that isn't text, the text takes its place: content.ts, putText.)
          const existing = textAt(this.doc, rel);
          if (!existing) {
            const nt = new Y.Text();
            nt.insert(0, text);
            putText(this.doc, rel, nt);
          } else {
            // (A change that the document has too goes in one time: withShared, as for a file that arrives whole in the room.)
            const theirs = existing.toString();
            const { changes, dropped } = rebaseWithDrops(withShared(prev ?? theirs, theirs, text), theirs, text);
            if (!changes.empty) applyChanges(existing, changes);
            if (dropped.length)
              this.log(
                `partial merge on ${rel}: ${dropped.length} change(s) not applied (${dropped.map((d) => `line ${d.line}${d.tag ? ` ${d.tag}` : ""}`).join(", ")})`
              );
            merged = existing.toString();
          }
        }, this.LOCAL);
        this.record.assets.delete(rel);
        this.record.docAssets.delete(rel);
        // (A write that the folder refused: the document's pass for the change that made `merged`, still to come, finds
        // the agent's text there and asks for this pass again.)
        if (merged !== text && (await writeOver(this.opts.dir, abs, bytes, merged))) {
          await this.record.setText(rel, merged);
          await this.stampFile(rel);
        }
        await this.problems.onSaved(rel, merged);
        if (rel == "index.html") this.opts.onIndexChanged?.(merged);
      } else {
        const hash = assetDigest(bytes);
        // (The page made a file of this name too, and the bridge has synced neither: both stay.)
        const theirs = assetAt(this.doc, rel);
        if (!this.record.assets.has(rel) && !this.record.text.has(rel) && (theirs ? !isHashOf(theirs, bytes) : !!textAt(this.doc, rel))) {
          if (!(await this.keepBothBytes(rel, bytes, hash))) continue;
          if (theirs) await this.syncRemoteAssets(new Set([rel]));
          else await this.writeRemoteTexts(new Set([rel]));
        } else if (this.record.assets.get(rel) != hash) {
          // (Erga decides the kind, and a file takes a text's place there: room.ts, putBlob. The bridge deletes no text:
          // one that Erga kept as text, at its TEXT_MAX, is the document's file.)
          if ((await this.upload(rel, bytes, hash)) && this.record.text.has(rel)) await this.record.dropText(rel);
        }
      }
    }
    if (await this.deleteRemote(gone)) await this.record.save();
  }

  /**
   * Deletes in the document the files that a person removed from the folder: never for a lost mount (false), and
   * never more than half of the document's files in one pass. A refused file stays in the document, and is tracked no
   * more: the next pass does not ask again, and the next mount brings it back to the folder.
   */
  private async deleteRemote(gone: string[]): Promise<boolean> {
    if (!(await this.rooted())) return false;
    const all = new Set(this.paths());
    const sent = gone.filter((rel) => all.has(rel));
    const refused = sent.length * 2 > all.size;
    if (refused) {
      const what = `${sent.length} of this document's ${all.size} files`;
      this.log(`refused to delete ${what} in one pass: ${sent.slice(0, 5).join(", ")}${sent.length > 5 ? ", …" : ""}`);
      this.opts.onProblem?.({
        kind: "delete_refused",
        text: `Erga did not delete ${what}: that is more than half of them. Delete them on the page.`,
      });
    }
    for (const rel of gone) {
      if (this.record.text.has(rel)) {
        await this.record.dropText(rel);
        if (!refused) {
          if (textAt(this.doc, rel)) this.doc.transact(() => void dropFile(this.doc, rel), this.LOCAL);
          await this.problems.onSaved(rel, null);
        }
      } else if (this.record.assets.delete(rel)) {
        this.record.docAssets.delete(rel);
        if (!refused && assetAt(this.doc, rel) != null) this.doc.transact(() => void dropFile(this.doc, rel), this.LOCAL);
      }
    }
    return true;
  }

  /** A file that isn't text (an image, a PDF, a font) goes to Erga whole: PUT /d/<id>/api/files/<path>. */
  private async upload(rel: string, bytes: Uint8Array, hash: string): Promise<boolean> {
    const token = await this.opts.token().catch(() => null);
    if (!token) return false;
    const encoded = rel.split("/").map(encodeURIComponent).join("/");
    const res = await fetch(`${this.opts.origin}/d/${this.opts.docId}/api/files/${encoded}`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/octet-stream", "User-Agent": "erga-bridge" },
      body: new Uint8Array(bytes),
      signal: AbortSignal.timeout(30_000),
    }).catch(() => null);
    if (res?.ok) {
      // (Erga's answer says the document's hash of it.)
      const said = (await res.json().catch(() => null)) as { hash?: unknown } | null;
      this.record.assets.set(rel, hash);
      this.record.docAssets.set(rel, typeof said?.hash == "string" ? said.hash : hash);
      return true;
    }
    this.log(`upload failed for ${rel}: ${res?.status ?? "network error"}`);
    return false;
  }

  // ---------------------------------------------------------------- the record of the last sync, and a mount

  /**
   * A mount: the document's files come to the folder, and what the folder changed since the last sync goes into the
   * document. A file as it was last synced takes the document's (or goes, if the document dropped it). A changed text
   * file is merged as the live sync merges. A new file is added. What can't be merged is kept aside. A file that is
   * missing in the folder comes back: a mount deletes nothing in the document.
   */
  private async adoptDisk(): Promise<void> {
    const known = await this.record.load();
    // (Whether the folder's files swap: write-over.ts. The writes that a stopped bridge did not end.)
    await canSwap(this.opts.dir);
    await this.ended((await walk(this.opts.dir, true)).filter((rel) => LEFT.test(rel)).map((rel) => join(this.opts.dir, rel)));
    // The document's moves while it was not mounted, first: a folder with no record has none.
    if (known) await this.followMoves();
    /** The folder's files that the document takes from here. */
    const mine = new Set<string>();
    for (const rel of await this.walkDisk()) {
      const abs = join(this.opts.dir, rel);
      const bytes = new Uint8Array(await readFile(abs));
      const theirs = textAt(this.doc, rel);
      const text = isTextPath(rel) && (theirs || bytes.length <= TEXT_MAX) ? decodeUtf8(bytes) : null;
      if (text != null) {
        const base = this.record.text.get(rel);
        if (text === base || text === theirs?.toString()) continue;
        if (theirs && base != null) {
          const now = theirs.toString();
          const { changes, dropped } = rebaseWithDrops(withShared(base, now, text), now, text);
          if (!changes.empty) this.doc.transact(() => applyChanges(theirs, changes), this.LOCAL);
          if (dropped.length)
            this.log(
              `partial merge on mount ${rel}: ${dropped.length} change(s) not applied (${dropped.map((d) => `line ${d.line}${d.tag ? ` ${d.tag}` : ""}`).join(", ")})`
            );
          await writeAtomic(abs, theirs.toString());
        } else if (!theirs && base == null && known && assetAt(this.doc, rel) == null) {
          const made = new Y.Text();
          made.insert(0, text);
          this.doc.transact(() => void putText(this.doc, rel, made), this.LOCAL);
        } else {
          await this.keepAside(rel);
          continue;
        }
        await this.record.setText(rel, textAt(this.doc, rel)!.toString());
      } else {
        const hash = assetDigest(bytes);
        const base = this.record.assets.get(rel);
        const theirHash = assetAt(this.doc, rel);
        if (hash == base) continue;
        if (isHashOf(theirHash, bytes)) {
          this.record.assets.set(rel, hash);
          this.record.docAssets.set(rel, theirHash!);
          continue;
        }
        // (Whether the document's is as at the last sync: by its hash then, not the digest `base`.)
        if (!known || theirs || theirHash != (this.record.docAssets.get(rel) ?? base)) {
          await this.keepAside(rel);
          continue;
        }
        if (!(await this.upload(rel, bytes, hash))) {
          mine.add(rel);
          continue;
        }
      }
      mine.add(rel);
      this.merged.push(rel);
    }
    for (const dir of folders(this.doc).keys()) {
      const clean = cleanPath(dir);
      if (clean && !localIgnored(clean)) await mkdir(join(this.opts.dir, clean), { recursive: true });
    }
    const held = (rel: string) => hasFile(this.doc, rel) || mine.has(rel);
    await this.writeRemoteTexts(new Set(texts(this.doc).flatMap(([rel]) => (mine.has(rel) ? [] : rel))));
    await this.syncRemoteAssets(new Set(this.assetPaths().filter((rel) => !mine.has(rel))));
    for (const rel of await this.walkDisk()) if (!held(rel)) await rm(join(this.opts.dir, rel), { force: true });
    for (const rel of [...this.record.text.keys()]) if (!textAt(this.doc, rel)) await this.record.dropText(rel);
    for (const rel of [...this.record.assets.keys()]) if (!held(rel)) this.record.assets.delete(rel);
    for (const rel of [...this.record.docAssets.keys()]) if (!held(rel)) this.record.docAssets.delete(rel);
    await this.placed();
    if (this.merged.length) this.log(`merged what changed while unmounted: ${this.merged.join(", ")}`);
  }

  /**
   * The document and the folder each made a file of one name, with other text, and the bridge has synced neither: no
   * text is the older one, so no merge is right. The document's file keeps the name; the folder's goes beside it,
   * as "<name> (agent copy).<ext>", in the document and in the folder.
   */
  private async keepBoth(rel: string, text: string, theirs: string): Promise<void> {
    const copy = this.copyName(rel);
    const made = new Y.Text();
    made.insert(0, text);
    this.doc.transact(() => void putText(this.doc, copy, made), this.LOCAL);
    for (const [path, its] of [
      [copy, text],
      [rel, theirs],
    ]) {
      await writeAtomic(join(this.opts.dir, path), its);
      await this.record.setText(path, its);
      await this.stampFile(path);
    }
    this.keptBoth(rel, copy);
  }

  /** The same for a file that is not text (an image): the folder's bytes go to Erga under the copy's name. False: they did not go. */
  private async keepBothBytes(rel: string, bytes: Uint8Array, hash: string): Promise<boolean> {
    const copy = this.copyName(rel);
    if (!(await this.upload(copy, bytes, hash))) return false;
    await rename(join(this.opts.dir, rel), join(this.opts.dir, copy));
    await this.stampFile(copy);
    this.keptBoth(rel, copy);
    return true;
  }

  /** The name beside `rel` for the folder's file: the first that neither the document nor the folder has. */
  private copyName(rel: string): string {
    return copyName(rel, (p) => hasFile(this.doc, p) || existsSync(join(this.opts.dir, p)));
  }

  private keptBoth(rel: string, copy: string): void {
    this.log(`${rel} was made in the document and in the folder at once: the folder's is kept as ${copy}`);
    this.opts.onProblem?.({
      kind: "kept_both",
      text: `"${rel}" was made on the page and in this folder at the same time. Erga kept both: the page's is "${rel}", and this folder's is now "${copy}".`,
    });
  }

  /** A file of the folder that no merge can take stays, under another name beside its own: it never syncs. */
  /** Ends the writes that did not end (write-over.ts), and the ones a kill left (`left`). */
  private ended(left?: string[]): Promise<void> {
    const known = (file: string, bytes: Uint8Array) => {
      const rel = cleanPath(relative(this.opts.dir, file).split(sep).join("/")) ?? "";
      const text = decodeUtf8(bytes);
      return text != null && (text === this.record.text.get(rel) || text === textAt(this.doc, rel)?.toString());
    };
    const keep = async (beside: string, file: string) => {
      const kept = `${file}.offline-${stamp()}`;
      await rename(beside, kept);
      this.kept.push(relative(this.opts.dir, kept));
      this.log(`a write that did not end left a text of ${file}: kept as ${kept}`);
    };
    return recover(this.opts.dir, known, keep, left);
  }

  private async keepAside(rel: string): Promise<void> {
    const kept = `${rel}.offline-${stamp()}`;
    await rename(join(this.opts.dir, rel), join(this.opts.dir, kept));
    this.kept.push(kept);
    this.log(`could not merge ${rel}, which changed while unmounted: kept as ${kept}`);
  }

  /**
   * After a last sync, the folder's files that Erga does not hold as they are here: a file kept aside, a file whose
   * upload failed. Erga is asked for the document again, a few times: an edit takes a moment to arrive. Null: Erga
   * can't be asked (the sync is closed, or the server gives no answer).
   */
  async unsynced(): Promise<string[] | null> {
    if (this.closed) return null;
    await this.flush();
    const kept = (await walk(this.opts.dir, true)).filter((rel) => KEPT.test(rel));
    for (let tries = 0; ; tries++) {
      const start = await this.askStart().catch(() => null);
      if (!start || this.closed) return null;
      const theirs = new Y.Doc();
      applyStart(theirs, start.parts);
      const differ: string[] = [];
      for (const rel of await this.walkDisk()) {
        const bytes = new Uint8Array(await readFile(join(this.opts.dir, rel)));
        const text = textAt(theirs, rel)?.toString();
        if (text != null ? decodeUtf8(bytes) !== text : !isHashOf(assetAt(theirs, rel), bytes)) differ.push(rel);
      }
      theirs.destroy();
      if (!differ.length || tries == 9) return [...differ, ...kept].sort();
      await new Promise((r) => setTimeout(r, 200));
    }
  }

  private enqueue(work: () => Promise<void>): Promise<void> {
    this.queue = this.queue
      .then(async () => {
        if (await this.rooted()) await work();
      })
      .catch((e) => this.log(`sync error: ${e instanceof Error ? e.message : e}`));
    return this.queue;
  }
}
