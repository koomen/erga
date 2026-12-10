// What the room's laws share, and no law: microtasks run to their end, deterministic fake timers, and globals
// put back after a history. (It was in room-helpers.ts, which holds laws: a module of another oracle that took a
// helper from there took those laws too.)

export async function flushMicrotasks(n = 16): Promise<void> {
  for (let i = 0; i < n; i++) await Promise.resolve();
}

interface FakeTimerEntry {
  id: number;
  fn: () => void;
  delay: number;
  cleared: boolean;
  fired: boolean;
}

export function withFakeTimers<T>(
  run: (timers: {
    entries: FakeTimerEntry[];
    pending: () => FakeTimerEntry[];
    fireNext: () => boolean;
    fireAll: () => number;
    fireByDelay: (delay: number) => boolean;
  }) => Promise<T> | T
): Promise<T> {
  const g = globalThis as Record<string, unknown>;
  const origSet = g.setTimeout;
  const origClear = g.clearTimeout;
  const entries: FakeTimerEntry[] = [];
  let nextId = 1;
  g.setTimeout = ((fn: () => void, delay = 0) => {
    const entry: FakeTimerEntry = { id: nextId++, fn, delay: Number(delay), cleared: false, fired: false };
    entries.push(entry);
    return entry.id as unknown as ReturnType<typeof setTimeout>;
  }) as unknown;
  g.clearTimeout = ((id: unknown) => {
    const found = entries.find((e) => e.id === Number(id));
    if (found) found.cleared = true;
  }) as unknown;
  const pending = () => entries.filter((e) => !e.cleared && !e.fired);
  const fireEntry = (e: FakeTimerEntry | undefined) => {
    if (!e) return false;
    e.fired = true;
    e.fn();
    return true;
  };
  const api = {
    entries,
    pending,
    fireNext: () => fireEntry(pending()[0]),
    fireAll: () => {
      let n = 0;
      for (const e of pending()) {
        if (e.cleared || e.fired) continue;
        e.fired = true;
        e.fn();
        n++;
      }
      return n;
    },
    fireByDelay: (delay: number) => fireEntry(pending().find((e) => e.delay === delay)),
  };
  return Promise.resolve()
    .then(() => run(api))
    .finally(() => {
      g.setTimeout = origSet;
      g.clearTimeout = origClear;
    });
}

export function saveGlobals(keys: readonly string[]) {
  const g = globalThis as Record<string, unknown>;
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const k of keys) saved.set(k, Object.getOwnPropertyDescriptor(globalThis, k));
  return {
    set(key: string, value: unknown) {
      Object.defineProperty(globalThis, key, { value, writable: true, configurable: true });
    },
    restore() {
      for (const [k, d] of saved) {
        if (d) Object.defineProperty(globalThis, k, d);
        else delete g[k];
      }
    },
  };
}
