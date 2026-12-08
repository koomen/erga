// Unit tests for client/agent/stream.ts using Effect 4 `TestClock` and test layers (`AgentStreamEnv` + `SocketEnv`):
// proves latest-wins `load()` interruption prevents stale-state overwrites, `Schedule` transient retries on both
// `GET /api/agent` and `POST /api/agent`, 15 s timeout non-retry, `heard` race resync, Schema validation, and scoped
// 3 s reconnected-banner auto-clear cancellation.

import { expect, test } from "bun:test";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import { TestClock } from "effect/testing";
import type { AgentState } from "../../../contracts/http/agent";
import type { Log, LogEvent } from "../../../contracts/http/agent-log";
import { AgentNetworkError, AgentStreamEnv, makeAgentStream, type AgentStreamConfig } from "../../../client/agent/stream";
import { SocketEnv, type WebSocketLike } from "../../../client/live/socket";

class FakeSocket implements WebSocketLike {
  readyState = 0;
  sent: unknown[] = [];
  onopen: ((e: Event) => void) | null = null;
  onmessage: ((e: MessageEvent) => void) | null = null;
  onclose: ((e: CloseEvent) => void) | null = null;
  onerror: ((e: Event) => void) | null = null;
  constructor(readonly url: string) {}
  send(data: unknown): void {
    this.sent.push(data);
  }
  open(): void {
    this.readyState = 1;
    this.onopen?.(new Event("open"));
  }
  receive(data: unknown): void {
    this.onmessage?.({ data } as MessageEvent);
  }
  close(code = 1000): void {
    if (this.readyState == 3) return;
    this.readyState = 3;
    this.onclose?.({ code } as CloseEvent);
  }
}

const flush = TestClock.adjust("0 millis").pipe(
  Effect.andThen(Effect.yieldNow),
  Effect.andThen(Effect.yieldNow),
  Effect.andThen(TestClock.adjust("0 millis"))
);

const makeState = (model: string, extra: Partial<AgentState> = {}): AgentState => ({
  enabled: true,
  model,
  choice: model.toLowerCase(),
  thread: "embedded",
  models: [{ id: model.toLowerCase(), label: model, group: "embedded" }],
  log: { items: [], busy: false, undoable: 0 },
  ...extra,
});

function makeLayers(handler: (path: string, init?: RequestInit) => Effect.Effect<Response, AgentNetworkError>) {
  const sockets: FakeSocket[] = [];
  const socketLayer = Layer.succeed(SocketEnv, {
    wsUrl: (p) => `ws://erga.test${p}`,
    createSocket: (url) =>
      Effect.sync(() => {
        const ws = new FakeSocket(url);
        sockets.push(ws);
        return ws;
      }),
    isOnline: Effect.succeed(true),
    probe: () => Effect.void,
    notifyConnection: () => Effect.void,
    subscribeSignedOut: () => Effect.void,
    backoff: Schedule.min([Schedule.exponential("500 millis"), Schedule.spaced("10 seconds")]),
  });

  const streamLayer = Layer.succeed(AgentStreamEnv, {
    request: handler,
    loadBackoff: Schedule.min([Schedule.exponential("500 millis"), Schedule.spaced("10 seconds")]).pipe(Schedule.upTo({ times: 7 })),
    postBackoff: Schedule.min([Schedule.exponential("500 millis"), Schedule.spaced("10 seconds")]).pipe(
      Schedule.upTo({ duration: "45 seconds" })
    ),
  });

  return { sockets, layer: Layer.mergeAll(socketLayer, streamLayer, TestClock.layer()) };
}

test("latest-wins load() interrupts stale in-flight GET /api/agent so an older slow response never overwrites fresh state", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const slowGate = yield* Deferred.make<Response>();
      let slowInterrupted = false;
      const loaded: string[] = [];

      const { layer } = makeLayers((path) => {
        if (path == "/api/agent") {
          return Deferred.await(slowGate).pipe(Effect.onInterrupt(() => Effect.sync(() => void (slowInterrupted = true))));
        }
        if (path == "/api/agent?fresh") {
          return Effect.succeed(Response.json(makeState("FreshModel")));
        }
        return Effect.succeed(Response.json({ log: { items: [], busy: false, undoable: 0 } }));
      });

      yield* Effect.scoped(
        Effect.gen(function* () {
          const stream = yield* makeAgentStream({
            inThread: (p) => p,
            onLoaded: (s) => loaded.push(s.model ?? "off"),
            onModel: () => {},
            onLog: () => {},
            onAgent: () => {},
          });

          // Kick off slow initial load, then trigger a newer fresh load before slow finishes.
          yield* stream.load(false);
          yield* flush;
          yield* stream.load(true);
          yield* flush;

          expect(slowInterrupted).toBe(true);
          expect(loaded).toEqual(["FreshModel"]);

          // Even if the slow response resolves afterwards, nothing overwrites FreshModel.
          yield* Deferred.succeed(slowGate, Response.json(makeState("StaleModel")));
          yield* flush;
          expect(loaded).toEqual(["FreshModel"]);
        })
      ).pipe(Effect.provide(layer));
    })
  ));

test("pushed model frame interrupts in-flight load() and Schema rejects malformed WebSocket frames", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const slowGate = yield* Deferred.make<Response>();
      let slowInterrupted = false;
      const loaded: string[] = [];
      const models: (string | null | undefined)[] = [];
      const agentEvents: LogEvent[] = [];
      const logs: Log[] = [];

      const { sockets, layer } = makeLayers((path) => {
        if (path == "/api/agent") {
          return Deferred.await(slowGate).pipe(Effect.onInterrupt(() => Effect.sync(() => void (slowInterrupted = true))));
        }
        return Effect.succeed(Response.json({ log: { items: [], busy: false, undoable: 0 } }));
      });

      yield* Effect.scoped(
        Effect.gen(function* () {
          const stream = yield* makeAgentStream({
            inThread: (p) => p,
            onLoaded: (s) => loaded.push(s.model ?? "off"),
            onModel: (m) => models.push(m.model),
            onLog: (_t, l) => void logs.push(l),
            onAgent: (_t, ev) => void agentEvents.push(ev),
          });

          yield* stream.start;
          yield* flush;
          sockets[0].open();
          yield* flush;

          // Malformed JSON and invalid schema frames are safely ignored.
          sockets[0].receive("{broken");
          sockets[0].receive(JSON.stringify({ type: "agent", ev: { t: "bogus" } }));
          sockets[0].receive(JSON.stringify({ type: "log", log: { items: "not-array" } }));
          // Valid pushed model frame interrupts the slow in-flight load triggered by `up`.
          sockets[0].receive(JSON.stringify({ type: "model", enabled: true, model: "LocalBridge", choice: "local:b1" }));
          sockets[0].receive(JSON.stringify({ type: "agent", thread: "embedded", ev: { t: "busy", busy: true } }));
          yield* flush;

          expect(slowInterrupted).toBe(true);
          expect(models).toEqual(["LocalBridge"]);
          expect(agentEvents).toEqual([{ t: "busy", busy: true }]);
          expect(loaded).toEqual([]);
          expect(logs).toEqual([]);
        })
      ).pipe(Effect.provide(layer));
    })
  ));

test("GET /api/agent retries transient 503 with Schedule and POST /api/agent retries 502 but does not retry 15 s timeout", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      let getTries = 0;
      let postTries = 0;
      let hangPost = false;
      const loaded: AgentState[] = [];

      const { layer } = makeLayers((path, init) => {
        if (init?.method == "POST") {
          postTries++;
          if (hangPost) return Effect.never;
          if (postTries < 3) return Effect.succeed(new Response("restarting", { status: 502 }));
          return Effect.succeed(Response.json({ ok: true }));
        }
        if (path == "/api/agent") {
          getTries++;
          if (getTries < 3) return Effect.succeed(new Response("restarting", { status: 503 }));
          return Effect.succeed(Response.json(makeState("Recovered")));
        }
        return Effect.succeed(Response.json({ log: { items: [], busy: false, undoable: 0 } }));
      });

      yield* Effect.scoped(
        Effect.gen(function* () {
          const cfg: AgentStreamConfig = {
            inThread: (p) => p,
            onLoaded: (s) => loaded.push(s),
            onModel: () => {},
            onLog: () => {},
            onAgent: () => {},
          };
          const stream = yield* makeAgentStream(cfg);

          // Transient 503 x2 -> succeeds on 3rd attempt after 500 ms + 1000 ms.
          yield* stream.load(false);
          yield* flush;
          expect(getTries).toBe(1);
          expect(loaded.length).toBe(0);
          yield* TestClock.adjust("500 millis");
          yield* flush;
          expect(getTries).toBe(2);
          yield* TestClock.adjust("1000 millis");
          yield* flush;
          expect(getTries).toBe(3);
          expect(loaded.map((s) => s.model)).toEqual(["Recovered"]);

          // POST /api/agent retries transient 502 x2 -> succeeds on 3rd attempt.
          const postFiber = yield* Effect.forkChild(stream.postPrompt({ text: "hi" }, false));
          yield* flush;
          expect(postTries).toBe(1);
          yield* TestClock.adjust("500 millis");
          yield* flush;
          yield* TestClock.adjust("1000 millis");
          yield* flush;
          yield* Fiber.join(postFiber);
          expect(postTries).toBe(3);

          // POST /api/agent hanging past 15 s fails with AgentTimeoutError without retrying.
          hangPost = true;
          const beforeHang = postTries;
          const timeoutFiber = yield* Effect.forkChild(Effect.flip(stream.postPrompt({ text: "slow" }, false)));
          yield* flush;
          yield* TestClock.adjust("15 seconds");
          const err = yield* Fiber.join(timeoutFiber);
          expect(err._tag).toBe("AgentTimeoutError");
          expect(postTries).toBe(beforeHang + 1);
        })
      ).pipe(Effect.provide(layer));
    })
  ));

test("scoped 3 s reconnected-banner timer fires on TestClock and is cancelled cleanly on cancelBannerClear", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { layer } = makeLayers(() => Effect.succeed(Response.json({})));
      let cleared = 0;

      yield* Effect.scoped(
        Effect.gen(function* () {
          const stream = yield* makeAgentStream({
            inThread: (p) => p,
            onLoaded: () => {},
            onModel: () => {},
            onLog: () => {},
            onAgent: () => {},
          });

          yield* stream.scheduleBannerClear(() => void cleared++);
          yield* TestClock.adjust("2 seconds");
          yield* stream.cancelBannerClear;
          yield* TestClock.adjust("5 seconds");
          expect(cleared).toBe(0);

          yield* stream.scheduleBannerClear(() => void cleared++);
          yield* TestClock.adjust("3 seconds");
          expect(cleared).toBe(1);
        })
      ).pipe(Effect.provide(layer));
    })
  ));
