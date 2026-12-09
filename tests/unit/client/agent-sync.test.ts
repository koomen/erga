// Deterministic unit tests for client/agent/agent-sync.ts (POST retry backoff and latest-wins state loading).
import { describe, expect, test } from "bun:test";
import { POST_RETRY_MS, retryPost } from "../../../client/agent/agent-sync";

describe("retryPost (POST /api/agent single-draw backoff)", () => {
  test("draws backoff once per attempt so a retry never overruns the 45 s deadline", async () => {
    let clock = 1_000_000;
    const start = clock;
    const sleeps: number[] = [];
    const delayCalls: number[] = [];
    // Simulate a 36 s request before retry, leaving 9 s in the 45 s budget.
    // On main, two backoff draws per attempt let draw 1 (7.5 s <= 9 s) pass the check while draw 2 (12.5 s) overruns 45 s.
    const draws = [7_500, 12_500];
    let attempts = 0;

    const res = await retryPost(
      async () => {
        attempts++;
        if (attempts == 1) clock += 36_000;
        return new Response("gateway", { status: 503 });
      },
      {
        now: () => clock,
        wait: async (ms) => {
          sleeps.push(ms);
          clock += ms;
        },
        delay: (i) => {
          delayCalls.push(i);
          return draws.shift() ?? 12_500;
        },
      }
    );

    expect(res).toBeInstanceOf(Response);
    expect((res as Response).status).toBe(503);
    expect(delayCalls).toEqual([0, 1]);
    expect(sleeps).toEqual([7_500]);
    expect(clock - start).toBeLessThanOrEqual(POST_RETRY_MS);
  });

  test("with real backoff and alternating random draws, never oversleeps past deadline", async () => {
    let clock = 0;
    const sleeps: number[] = [];
    let randomCalls = 0;
    const origRandom = Math.random;
    // Attempt 0..4 consume budget up to ~36 s; alternating 0 and 1 exposes double-draw overrun on real backoff().
    Math.random = () => (randomCalls++ % 2 == 0 ? 0 : 1);
    try {
      let attempts = 0;
      await retryPost(
        async () => {
          attempts++;
          if (attempts == 1) clock += 36_000;
          return new Response("unavailable", { status: 503 });
        },
        {
          now: () => clock,
          wait: async (ms) => {
            sleeps.push(ms);
            clock += ms;
          },
        }
      );
      expect(clock).toBeLessThanOrEqual(POST_RETRY_MS);
      // Every sleep corresponds to exactly one random draw (plus the final draw that breaks out of the loop).
      expect(randomCalls).toBe(sleeps.length + 1);
    } finally {
      Math.random = origRandom;
    }
  });

  test("retries transient errors until ok, and stops immediately on non-transient or TimeoutError", async () => {
    let clock = 0;
    const sleeps: number[] = [];
    let n = 0;
    const okRes = await retryPost(
      async () => {
        n++;
        if (n == 1) throw new TypeError("network down");
        if (n == 2) return new Response("bad gateway", { status: 502 });
        return new Response("ok", { status: 200 });
      },
      {
        now: () => clock,
        wait: async (ms) => {
          sleeps.push(ms);
          clock += ms;
        },
        delay: (i) => 500 * (i + 1),
      }
    );
    expect(okRes instanceof Response && okRes.ok).toBe(true);
    expect(sleeps).toEqual([500, 1000]);

    const badSleeps: number[] = [];
    const badRes = await retryPost(async () => new Response("bad", { status: 400 }), {
      now: () => 0,
      wait: async (ms) => {
        badSleeps.push(ms);
      },
    });
    expect(badRes instanceof Response && badRes.status).toBe(400);
    expect(badSleeps).toEqual([]);

    const timeoutErr = Object.assign(new Error("timed out"), { name: "TimeoutError" });
    const toRes = await retryPost(
      async () => {
        throw timeoutErr;
      },
      {
        now: () => 0,
        wait: async (ms) => {
          badSleeps.push(ms);
        },
      }
    );
    expect(toRes).toBe(timeoutErr);
    expect(badSleeps).toEqual([]);
  });
});

import { createAgentLoader } from "../../../client/agent/agent-sync";
import type { Log } from "../../../contracts/http/agent-log";

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (v: T) => void;
  reject: (e: Error) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void;
  let reject!: (e: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const jsonRes = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const emptyLog: Log = { items: [], busy: false, undoable: 0 };

describe("createAgentLoader (latest-wins cancellation)", () => {
  test("concurrent load() aborts earlier in-flight /api/agent and /api/agent/conversation fetches and applies only latest", async () => {
    const calls: { path: string; signal?: AbortSignal; res: Deferred<Response> }[] = [];
    const applied: { model?: string | null; log?: Log }[] = [];
    const loader = createAgentLoader({
      call: (path, init) => {
        const res = deferred<Response>();
        const signal = init?.signal ?? undefined;
        signal?.addEventListener("abort", () => res.reject(Object.assign(new Error("aborted"), { name: "AbortError" })), { once: true });
        calls.push({ path, signal, res });
        return res.promise;
      },
      isService: () => false,
      heard: () => 0,
      onService: async () => {},
      onState: (a, l) => applied.push({ model: a.model, log: l }),
    });

    const p1 = loader.load(0, false);
    expect(calls.map((c) => c.path)).toEqual(["/api/agent/conversation", "/api/agent"]);
    const [conv1, agent1] = calls;
    expect(conv1.signal).toBeDefined();
    expect(agent1.signal).toBeDefined();
    expect(conv1.signal?.aborted).toBe(false);
    expect(agent1.signal?.aborted).toBe(false);

    // Start a newer fresh load before load 1 resolves -> load 1's fetches must abort immediately.
    const p2 = loader.load(0, true);
    expect(conv1.signal?.aborted).toBe(true);
    expect(agent1.signal?.aborted).toBe(true);
    expect(calls.slice(2).map((c) => c.path)).toEqual(["/api/agent/conversation", "/api/agent?fresh"]);

    const [conv2, agent2] = calls.slice(2);
    agent2.res.resolve(jsonRes({ enabled: true, model: "newer", log: emptyLog }));
    await p2;
    await p1;

    // Unneeded conversation fetch for load 2 is aborted once a.log arrives.
    expect(conv2.signal?.aborted).toBe(true);
    expect(applied).toEqual([{ model: "newer", log: emptyLog }]);
  });

  test("supersede() cancels an in-flight load so slow older state cannot overwrite change() or WS model updates", async () => {
    const calls: { path: string; signal?: AbortSignal; res: Deferred<Response> }[] = [];
    const applied: string[] = [];
    const loader = createAgentLoader({
      call: (path, init) => {
        const res = deferred<Response>();
        calls.push({ path, signal: init?.signal ?? undefined, res });
        return res.promise;
      },
      isService: () => false,
      heard: () => 0,
      onService: async () => {},
      onState: (a) => applied.push(a.model ?? a.reason ?? "off"),
    });

    // Start load 1; before it returns, change() applies newer model "B" and supersedes in-flight load.
    const p1 = loader.load();
    applied.push("B-from-change");
    loader.supersede(false);

    // Even if the fetch implementation ignores AbortSignal and resolves late with stale "A", it must never overwrite "B".
    expect(calls[1].signal?.aborted).toBe(true);
    calls[1].res.resolve(jsonRes({ enabled: true, model: "A-stale", log: emptyLog }));
    calls[0].res.resolve(jsonRes({ log: emptyLog }));
    await p1;

    expect(applied).toEqual(["B-from-change"]);
  });

  test("supersede(true) aborts stale initial load and starts a fresh reload to fetch missing conversation log", async () => {
    const calls: { path: string; signal?: AbortSignal; res: Deferred<Response> }[] = [];
    const applied: { model?: string | null; hasLog: boolean }[] = [];
    const done = deferred<void>();
    const loader = createAgentLoader({
      call: (path, init) => {
        const res = deferred<Response>();
        calls.push({ path, signal: init?.signal ?? undefined, res });
        return res.promise;
      },
      isService: () => false,
      heard: () => 0,
      onService: async () => {},
      onState: (a, l) => {
        applied.push({ model: a.model, hasLog: !!l });
        done.resolve();
      },
    });

    const p1 = loader.load(0, true);
    loader.supersede(true);
    expect(calls[0].signal?.aborted).toBe(true);
    expect(calls[1].signal?.aborted).toBe(true);
    // Fresh retry started immediately, preserving fresh=true.
    expect(calls.slice(2).map((c) => c.path)).toEqual(["/api/agent/conversation", "/api/agent?fresh"]);

    // Resolve stale load 1 first, then fresh load 2 -> only load 2 applies.
    calls[1].res.resolve(jsonRes({ enabled: true, model: "stale" }));
    calls[0].res.resolve(jsonRes({ log: emptyLog }));
    await p1;
    expect(applied).toEqual([]);

    calls[3].res.resolve(jsonRes({ enabled: true, model: "fresh-B" }));
    calls[2].res.resolve(jsonRes({ log: emptyLog }));
    await done.promise;
    expect(applied).toEqual([{ model: "fresh-B", hasLog: true }]);
  });

  test("transient 503 retry preserves fresh flag and cancels cleanly on dispose() or newer load()", async () => {
    const calls: { path: string; signal?: AbortSignal; res: Deferred<Response> }[] = [];
    const timers: { fn: () => void; ms: number; cleared: boolean }[] = [];
    const applied: string[] = [];
    const loader = createAgentLoader({
      call: (path, init) => {
        const res = deferred<Response>();
        calls.push({ path, signal: init?.signal ?? undefined, res });
        return res.promise;
      },
      isService: () => false,
      heard: () => 0,
      onService: async () => {},
      onState: (a) => applied.push(a.model ?? a.reason ?? "off"),
      delay: (n) => 500 * (n + 1),
      setTimer: (fn, ms) => {
        const entry = { fn, ms, cleared: false };
        timers.push(entry);
        return entry as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimer: (id) => {
        (id as unknown as { cleared: boolean }).cleared = true;
      },
    });

    const p1 = loader.load(0, true);
    calls[1].res.resolve(new Response("restarting", { status: 503 }));
    await p1;

    expect(calls[0].signal?.aborted).toBe(true);
    expect(timers).toHaveLength(1);
    expect(timers[0].ms).toBe(500);

    // Trigger retry timer -> must keep ?fresh.
    timers[0].fn();
    expect(calls.slice(2).map((c) => c.path)).toEqual(["/api/agent/conversation", "/api/agent?fresh"]);

    // dispose() aborts in-flight retry fetches cleanly.
    loader.dispose();
    expect(calls[2].signal?.aborted).toBe(true);
    expect(calls[3].signal?.aborted).toBe(true);
    calls[3].res.resolve(jsonRes({ enabled: true, model: "late", log: emptyLog }));
    await Promise.resolve();
    await Promise.resolve();
    expect(applied).toEqual([]);
  });
});
