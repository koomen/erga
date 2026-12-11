// A script that nothing else can load again loads the page again: after 1 s, 4 s, 15 s, then not again; once it runs,
// its next failure starts over (client/common/module-retry.ts).
import { expect, test } from "bun:test";
import { RETRY_WAITS, reloadToRetry, retried } from "../../../client/common/module-retry";

test("the waits grow, then stop; a script that ran starts over; each script counts its own", () => {
  const kept = new Map<string, string>();
  const waits: number[] = [];
  const g = globalThis as Record<string, unknown>;
  const before = { sessionStorage: g.sessionStorage, setTimeout: g.setTimeout };
  g.sessionStorage = {
    getItem: (k: string) => kept.get(k) ?? null,
    setItem: (k: string, v: string) => void kept.set(k, v),
    removeItem: (k: string) => void kept.delete(k),
  };
  g.setTimeout = (_fn: () => void, ms: number) => waits.push(ms);
  try {
    for (let i = 0; i < 4; i++) reloadToRetry("live");
    expect(waits).toEqual(RETRY_WAITS);
    expect(RETRY_WAITS).toEqual([1000, 4000, 15_000]);
    reloadToRetry("other");
    expect(waits.at(-1)).toBe(1000);
    retried("live");
    reloadToRetry("live");
    expect(waits).toEqual([...RETRY_WAITS, 1000, 1000]);
    // No storage (a browser that refuses it): no reload, so never a loop.
    g.sessionStorage = {
      getItem: () => {
        throw new Error("refused");
      },
    };
    reloadToRetry("live");
    expect(waits.length).toBe(5);
  } finally {
    Object.assign(g, before);
  }
});
