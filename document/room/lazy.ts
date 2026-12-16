// A split room's texts, each held from its first use (projects/version-cut-stall, the 18:45Z design: "lazy texts").
// The room opens with its tree alone; a text loads from its own journal (StateStore.loadText) when a tab or the bridge
// asks for it or sends it an edit, an operation reads or writes it, or a write has to put its file in storage.
//
// Trap: a text that is not held is not empty. Reading or making it throws NotLoaded (content.ts): every way into a
// text goes through `need` first, which loads it. An empty doc in its place would take its edits over the journal's.

import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Semaphore from "effect/Semaphore";
import * as Y from "yjs";
import { idAt, isTextFile, pathOf, textAt, textIds, type DocSet } from "../model/content.ts";
import type { StoreError } from "../store/storage.ts";
import { docOfMessage, MSG_SYNC, SYNC_STEP1 } from "../../contracts/room/yjs.ts";
import type { Connection } from "./room.ts";

export class LazyTexts {
  /** One load at a time: two asks for one text load it once. */
  private readonly loading = Semaphore.makeUnsafe(1);

  /** What each reader keeps of a text (PerText), forgotten as the text changes. */
  private readonly kept = new Set<Map<string, unknown>>();

  constructor(
    private readonly set: DocSet,
    private readonly read: (id: string, peek?: boolean) => Effect.Effect<Uint8Array[], StoreError>,
    /** A text is held now (its history loaded). */
    private readonly loaded: (id: string, doc: Y.Doc) => void,
    /** Storage's file at a path: a text that is not held is as the room has it there (none is unloaded unwritten). */
    private readonly file: (path: string) => Effect.Effect<Uint8Array | null, StoreError>,
    /** The file at `path` is this text from now on (null: none): its history was unreadable. */
    private readonly replace: (path: string, text: string | null) => void
  ) {}

  /** The text at `path` if the room holds it now; null: no text there, or one not loaded (`now` reads it). */
  held(path: string): string | null {
    const id = idAt(this.set, path);
    return id == null || this.set.isUnloaded(id) ? null : (textAt(this.set, path)?.toString() ?? null);
  }

  /** The text at `path`, loaded first if the room does not hold it. */
  text(path: string): Effect.Effect<string | null, StoreError> {
    return Effect.map(this.needPaths([path]), () => this.held(path));
  }

  /** The text at `path` as the room has it, held or not (one not held is storage's file: it is not loaded). */
  now(path: string): Effect.Effect<string | null, StoreError> {
    const held = this.held(path);
    if (held != null || !isTextFile(this.set, path)) return Effect.succeed(held);
    return Effect.map(this.file(path), (bytes) => (bytes ? new TextDecoder().decode(bytes) : null));
  }

  /**
   * Text `id` as a doc of its own, not held by the room, for a walk (a start): held, the room's own; else made from its
   * journal for this walk alone (`own`: destroy it after).
   */
  peek(id: string): Effect.Effect<{ doc: Y.Doc; own: boolean }, StoreError> {
    const held = this.set.doc(id);
    if (held) return Effect.succeed({ doc: held, own: false });
    return Effect.map(this.read(id, true), (updates) => {
      const doc = new Y.Doc();
      Y.applyUpdate(doc, Y.mergeUpdates(updates));
      return { doc, own: true };
    });
  }

  /** How many times each file changed: a value worked out while it changed is not kept. */
  private readonly changes = new Map<string, number>();

  /** These files' texts changed (or their paths): what was worked out of them goes. */
  changed(paths: Iterable<string>): void {
    for (const path of paths) {
      this.changes.set(path, (this.changes.get(path) ?? 0) + 1);
      for (const m of this.kept) m.delete(path);
    }
  }

  /** A value worked out of each text, kept until it changes (`changed`): a text not held is not loaded for it. */
  perText<T>(of: (text: string, path: string) => T): (path: string) => Effect.Effect<T | null, StoreError> {
    const kept = new Map<string, T>();
    this.kept.add(kept);
    return (path) => {
      if (kept.has(path)) return Effect.succeed(kept.get(path)!);
      const before = this.changes.get(path);
      return Effect.map(this.now(path), (text) => {
        if (text == null) return null;
        const v = of(text, path);
        if (this.changes.get(path) === before) kept.set(path, v);
        return v;
      });
    };
  }

  /** Each text's size in UTF-8 bytes, as the room has it (a listing's, the uploads' room left). */
  readonly size = this.perText((text) => new TextEncoder().encode(text).length);

  /** When each held text was last asked for (`need`): one nobody asks for leaves memory (`sweeper`). */
  private readonly used = new Map<string, number>();

  /** Loads each of these texts (by file id) that the set has and does not hold. */
  need(ids: Iterable<string>): Effect.Effect<void, StoreError> {
    const all = [...new Set(ids)];
    const want = all.filter((id) => this.set.isUnloaded(id));
    const used = Effect.map(Clock.currentTimeMillis, (now) => all.forEach((id) => this.used.set(id, now)));
    if (!want.length) return used;
    const self = this;
    return Effect.andThen(
      used,
      Semaphore.withPermit(
        this.loading,
        Effect.gen(function* () {
          for (const id of want) {
            if (!self.set.isUnloaded(id)) continue;
            const updates = yield* self.read(id);
            if (!self.set.isUnloaded(id)) continue;
            const doc = Result.try(() => self.set.load(id, updates));
            if (Result.isSuccess(doc)) self.loaded(id, doc.success);
            else yield* self.broken(id);
          }
        })
      )
    );
  }

  /**
   * A text whose history is unreadable starts again from its file, as the room does when it loses its history
   * (room.ts, restore): the same file (its id, so its comments), a new history. Trap: a tab that still holds the old
   * history would double the text; a whole room that starts again takes a new epoch, which refuses it.
   */
  private broken(id: string): Effect.Effect<void, StoreError> {
    const path = pathOf(this.set, id);
    this.set.load(id, []);
    if (path == null) return Effect.void;
    return Effect.map(this.file(path), (bytes) => this.replace(path, bytes && new TextDecoder().decode(bytes)));
  }

  /** How long a text nobody asks for stays held (ms). */
  idle = 30_000;

  /**
   * After a write, in the room's queue: lets go of each text nobody asked for in `idle` whose edits are all in storage
   * (`dirty`: keys with unsaved updates, paths with files to write). A text not held is never dirty.
   */
  sweep(now: number, dirty: Iterable<string>): void {
    const busy = new Set([...dirty].flatMap((k) => [k, idAt(this.set, k) ?? k]));
    for (const id of textIds(this.set)) {
      if (!this.set.doc(id) || busy.has(id)) continue;
      if (!this.used.has(id)) this.used.set(id, now);
      if (now - this.used.get(id)! < this.idle) continue;
      if (this.set.unload(id)) this.used.delete(id);
    }
  }

  /**
   * A tab's message, to `conn`: one for a text the room does not hold loads it if it is an edit; a tab's ask (step 1)
   * is answered from the text's journal, and an update with nothing in it (as a tab answers the room's ask) is dropped,
   * so a tab that joins loads no text. False: malformed.
   */
  take(conn: Connection, data: Uint8Array): Effect.Effect<boolean, StoreError> {
    const [key, sync] = kindOf(data);
    if (!key || !this.set.isUnloaded(key)) return Effect.sync(() => conn.receive(data));
    if (sync == "nothing") return Effect.succeed(true);
    if (sync != "ask")
      return Effect.andThen(
        this.need([key]),
        Effect.sync(() => conn.receive(data))
      );
    return Effect.map(this.peek(key), ({ doc, own }) => {
      // (Loaded meanwhile, it may have an edit the journal has not yet: the room's own answers.)
      const ok = conn.receive(data, this.set.isUnloaded(key) ? doc : undefined);
      if (own) doc.destroy();
      return ok;
    });
  }

  /** The same, by the files' paths (a path with no file, or a file that is no text, needs nothing). */
  needPaths(paths: Iterable<string>): Effect.Effect<void, StoreError> {
    return this.need([...paths].flatMap((p) => idAt(this.set, p) ?? []));
  }

  /** Each of `paths()` held (and used), asked again after each load: a text not held may move meanwhile (a write's files). */
  needAll(paths: () => Iterable<string>): Effect.Effect<void, StoreError> {
    return Effect.suspend(() =>
      Effect.andThen(this.needPaths(paths()), () =>
        [...paths()].some((p) => this.set.isUnloaded(idAt(this.set, p) ?? "")) ? this.needAll(paths) : Effect.void
      )
    );
  }
}

/** The text a message is for ("" the tree's, or none), and whether it is a sync's ask (step 1) or an empty update. */
function kindOf(data: Uint8Array): [key: string, sync: "ask" | "nothing" | null] {
  try {
    const [key, inner] = docOfMessage(data);
    if (inner[0] != MSG_SYNC) return [key, null];
    if (inner[1] == SYNC_STEP1) return [key, "ask"];
    // (An update of no item and no deletion: Yjs writes it as two zeros.)
    return [key, inner.length == 5 && inner[2] == 2 && inner[3] == 0 && inner[4] == 0 ? "nothing" : null];
  } catch {
    return ["", null];
  }
}
