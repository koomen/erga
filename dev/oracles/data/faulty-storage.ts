import type { Storage } from "../../../document/store/storage.ts";

/** Independent in-memory Storage with deterministic N-th write fault injection. */
export class FaultyStorage implements Storage {
  readonly data = new Map<string, unknown>();
  alarm: number | null = null;
  private failAt: number | null = null;
  writeOps = 0;

  arm(opIndex: number | null): void {
    this.writeOps = 0;
    this.failAt = opIndex;
  }

  clone(): FaultyStorage {
    const copy = new FaultyStorage();
    for (const [k, v] of this.data) {
      copy.data.set(k, v instanceof Uint8Array ? v.slice() : structuredClone(v));
    }
    copy.alarm = this.alarm;
    return copy;
  }

  private tick(label: string): void {
    this.writeOps++;
    if (this.failAt !== null && this.writeOps === this.failAt) {
      throw new Error(`injected storage fault at op ${this.writeOps} (${label})`);
    }
  }

  async get<T = unknown>(key: string): Promise<T | undefined>;
  async get<T = unknown>(keys: string[]): Promise<Map<string, T>>;
  async get<T = unknown>(key: string | string[]): Promise<T | undefined | Map<string, T>> {
    if (Array.isArray(key)) {
      const m = new Map<string, T>();
      for (const k of key) if (this.data.has(k)) m.set(k, this.data.get(k) as T);
      return m;
    }
    return this.data.get(key) as T | undefined;
  }

  async put<T>(key: string, value: T): Promise<void>;
  async put<T>(entries: Record<string, T>): Promise<void>;
  async put<T>(a: string | Record<string, T>, b?: T): Promise<void> {
    this.tick("put");
    if (typeof a === "string") {
      this.data.set(a, b instanceof Uint8Array ? b.slice() : structuredClone(b));
      return;
    }
    for (const [k, v] of Object.entries(a)) {
      this.data.set(k, v instanceof Uint8Array ? v.slice() : structuredClone(v));
    }
  }

  async delete(key: string): Promise<boolean>;
  async delete(keys: string[]): Promise<number>;
  async delete(key: string | string[]): Promise<boolean | number> {
    this.tick("delete");
    if (Array.isArray(key)) {
      let n = 0;
      for (const k of key) if (this.data.delete(k)) n++;
      return n;
    }
    return this.data.delete(key);
  }

  async list<T = unknown>(options?: { prefix?: string; startAfter?: string; limit?: number }): Promise<Map<string, T>> {
    const prefix = options?.prefix ?? "";
    const keys = [...this.data.keys()].filter((k) => k.startsWith(prefix) && (!options?.startAfter || k > options.startAfter)).sort();
    const sliced = options?.limit != null ? keys.slice(0, options.limit) : keys;
    const out = new Map<string, T>();
    for (const k of sliced) out.set(k, this.data.get(k) as T);
    return out;
  }

  async deleteAll(): Promise<void> {
    this.tick("deleteAll");
    this.data.clear();
  }

  async getAlarm(): Promise<number | null> {
    return this.alarm;
  }

  async setAlarm(at: number): Promise<void> {
    this.alarm = at;
  }

  async deleteAlarm(): Promise<void> {
    this.alarm = null;
  }
  async sync(): Promise<void> {}
}
