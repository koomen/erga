// In-memory Storage and BlobStore test doubles (moved out of document/store/ so production files hold no test fakes).

import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { type BlobBody, BlobMismatch, type BlobStore } from "../../document/store/blobs.ts";
import * as Layer from "effect/Layer";
import { FileStore, Journal, KEYS, type Storage } from "../../document/store/storage.ts";
import * as Y from "yjs";
import { DocSet, textIds } from "../../document/model/content.ts";
import { sha256Hex } from "../../shared/bytes.ts";

/** Blobs in memory, for tests. */
export class MemoryBlobs implements BlobStore {
  readonly data = new Map<string, Uint8Array>();
  async head(hash: string) {
    const b = this.data.get(hash);
    return b ? { size: b.length } : null;
  }
  async get(hash: string, range?: { start: number; end: number }): Promise<BlobBody | null> {
    const b = this.data.get(hash);
    if (!b) return null;
    return range ? { body: b.subarray(range.start, range.end + 1), size: b.length, range } : { body: b, size: b.length };
  }
  async bytes(hash: string) {
    return this.data.get(hash) ?? null;
  }
  async put(hash: string, data: Uint8Array | ReadableStream<Uint8Array>, size: number) {
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(await new Response(data).arrayBuffer());
    if (bytes.length != size) throw new BlobMismatch({ message: `the blob is ${bytes.length} bytes, not ${size}` });
    if ((await sha256Hex(bytes)) != hash) throw new BlobMismatch({ message: "the bytes aren't the blob's: their sha256 differs" });
    this.data.set(hash, bytes.slice());
  }
}

/** A Storage in memory, for tests: `wake` runs when the alarm comes due. */
export class MemoryStorage implements Storage {
  readonly data = new Map<string, unknown>();
  private alarm: number | null = null;
  private timer: Fiber.Fiber<void> | null = null;
  constructor(private wake: () => void | Promise<void> = () => {}) {}

  get<T = unknown>(key: string): Promise<T | undefined>;
  get<T = unknown>(keys: string[]): Promise<Map<string, T>>;
  async get<T>(key: string | string[]): Promise<unknown> {
    if (Array.isArray(key)) {
      const out = new Map<string, T>();
      for (const k of key) if (this.data.has(k)) out.set(k, this.data.get(k) as T);
      return out;
    }
    return this.data.get(key) as T | undefined;
  }
  put<T>(key: string, value: T): Promise<void>;
  put<T>(entries: Record<string, T>): Promise<void>;
  async put(key: string | Record<string, unknown>, value?: unknown): Promise<void> {
    if (typeof key == "string") this.data.set(key, value);
    else for (const [k, v] of Object.entries(key)) this.data.set(k, v);
  }
  delete(key: string): Promise<boolean>;
  delete(keys: string[]): Promise<number>;
  async delete(key: string | string[]): Promise<boolean | number> {
    if (Array.isArray(key)) return key.reduce((n, k) => n + (this.data.delete(k) ? 1 : 0), 0);
    return this.data.delete(key);
  }
  async list<T = unknown>(options: { prefix?: string; startAfter?: string; limit?: number } = {}): Promise<Map<string, T>> {
    const out = new Map<string, T>();
    for (const k of [...this.data.keys()].sort()) {
      if (options.prefix != null && !k.startsWith(options.prefix)) continue;
      if (options.startAfter != null && k <= options.startAfter) continue;
      if (options.limit != null && out.size >= options.limit) break;
      out.set(k, this.data.get(k) as T);
    }
    return out;
  }
  async deleteAll(): Promise<void> {
    this.data.clear();
  }
  async getAlarm(): Promise<number | null> {
    return this.alarm;
  }
  async setAlarm(at: number): Promise<void> {
    await this.deleteAlarm();
    this.alarm = at;
    const due = Effect.sleep(Math.max(0, at - Date.now())).pipe(
      Effect.andThen(
        Effect.sync(() => {
          this.alarm = null;
          this.timer = null;
        })
      ),
      Effect.andThen(Effect.promise(async () => this.wake()))
    );
    this.timer = Effect.runFork(due);
  }
  async deleteAlarm(): Promise<void> {
    if (this.timer) Effect.runFork(Fiber.interrupt(this.timer));
    this.timer = null;
    this.alarm = null;
  }
  async sync(): Promise<void> {}
}

/** A document's files in memory, as a room reads and writes them. */
export const memoryFiles = (data: Map<string, Uint8Array>) =>
  Layer.succeed(FileStore, {
    list: Effect.sync(() => [...data.keys()]),
    read: (path: string) => Effect.sync(() => data.get(path) ?? null),
    write: (path: string, s: string) => Effect.sync(() => void data.set(path, new TextEncoder().encode(s))),
  } as never);

/** The document a split history in `storage` keeps (the tree's journal, then each text's), read as a new room reads it. */
export async function savedSet(storage: Storage): Promise<DocSet> {
  const set = new DocSet();
  for (const u of (await new Journal(storage, undefined, KEYS.tree).load())?.updates ?? []) Y.applyUpdate(set.tree, u);
  for (const [id, { updates }] of await Journal.loadEach(storage, KEYS.text)) for (const u of updates) Y.applyUpdate(set.textDoc(id), u);
  return set;
}

/** Loads each text of a split room that it does not hold (document/room/lazy.ts): for a test that reads them all. */
export const loadAll = (room: { doc: DocSet; texts: { need: (ids: Iterable<string>) => Effect.Effect<void, unknown> } }) =>
  Effect.runPromise(room.texts.need(textIds(room.doc)));
