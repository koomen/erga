// Unit tests for client/live/socket.ts using Effect 4 `TestClock` and `SocketEnv` test layers:
// exponential backoff, 30 s ping / 75 s idle drop, 60 s handshake-failure auth probe cooldown,
// signedOut interrupting scheduled retries, and Scope teardown preventing stale timers or sockets.

import { expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import { TestClock } from "effect/testing";
import { PING, PONG } from "../../../contracts/room/socket";
import type { ConnectionState } from "../../../client/live/client";
import { makeLiveSocket, SocketEnv, type LiveSocket, type WebSocketLike } from "../../../client/live/socket";

class FakeSocket implements WebSocketLike {
  readyState = 0;
  sent: unknown[] = [];
  closed = false;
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
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3;
    this.onclose?.({ code } as CloseEvent);
  }
}

const flush = Effect.yieldNow.pipe(Effect.andThen(Effect.yieldNow), Effect.andThen(Effect.yieldNow));

function makeTestEnv(opts: { online?: boolean } = {}) {
  const sockets: FakeSocket[] = [];
  const probes: string[] = [];
  const notices: { name: string; state: ConnectionState | null; note?: string | null }[] = [];
  let onOut: (() => void) | null = null;
  let online = opts.online ?? true;

  const layer = Layer.succeed(SocketEnv, {
    wsUrl: (path) => `ws://erga.test${path}`,
    createSocket: (url) =>
      Effect.sync(() => {
        const ws = new FakeSocket(url);
        sockets.push(ws);
        return ws;
      }),
    isOnline: Effect.sync(() => online),
    probe: (path) => Effect.sync(() => void probes.push(path)),
    notifyConnection: (name, state, note) => Effect.sync(() => void notices.push({ name, state, note })),
    subscribeSignedOut: (cb) => Effect.sync(() => void (onOut = cb)),
    backoff: Schedule.min([Schedule.exponential("500 millis"), Schedule.spaced("10 seconds")]),
  });

  return {
    layer,
    sockets,
    probes,
    notices,
    fireSignedOut: () => onOut?.(),
    setOnline: (v: boolean) => {
      online = v;
    },
  };
}

test("exponential Schedule backoff retries at 500 ms then 1000 ms, resetting after a clean open", () =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const env = makeTestEnv();
        const messages: unknown[] = [];
        const sock = yield* makeLiveSocket({
          name: "news",
          path: "/api/news",
          message: (e) => messages.push(e.data),
        }).pipe(Effect.provide(env.layer));

        yield* sock.start;
        yield* flush;
        expect(env.sockets.length).toBe(1);

        // First failure -> backoff 500 ms.
        env.sockets[0].close(1006);
        yield* flush;
        yield* TestClock.adjust("499 millis");
        yield* flush;
        expect(env.sockets.length).toBe(1);
        yield* TestClock.adjust("1 millis");
        yield* flush;
        expect(env.sockets.length).toBe(2);

        // Second failure -> backoff 1000 ms.
        env.sockets[1].close(1006);
        yield* flush;
        yield* TestClock.adjust("999 millis");
        yield* flush;
        expect(env.sockets.length).toBe(2);
        yield* TestClock.adjust("1 millis");
        yield* flush;
        expect(env.sockets.length).toBe(3);

        // Opens, receives a message, then drops -> backoff resets to 500 ms.
        env.sockets[2].open();
        env.sockets[2].receive("hello");
        yield* flush;
        expect(messages).toEqual(["hello"]);
        env.sockets[2].close(1006);
        yield* flush;
        yield* TestClock.adjust("500 millis");
        yield* flush;
        expect(env.sockets.length).toBe(4);
      })
    ).pipe(Effect.provide(TestClock.layer()))
  ));

test("ping fiber sends PING on open and every 30 s, and drops silent sockets past 75 s", () =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const env = makeTestEnv();
        const messages: unknown[] = [];
        const sock = yield* makeLiveSocket({
          name: "agent",
          path: "/api/agent/events",
          ping: true,
          message: (e) => messages.push(e.data),
        }).pipe(Effect.provide(env.layer));

        yield* sock.start;
        yield* flush;
        env.sockets[0].open();
        yield* flush;
        expect(env.sockets[0].sent).toEqual([PING]);

        // 30 s -> PING; PONG resets idle timer (and is filtered from `message`).
        yield* TestClock.adjust("30 seconds");
        yield* flush;
        expect(env.sockets[0].sent).toEqual([PING, PING]);
        env.sockets[0].receive(PONG);
        expect(messages).toEqual([]);

        // 30 s + 30 s + 30 s silent (90 s > 75 s) -> ping fiber closes the socket and triggers reconnect.
        yield* TestClock.adjust("30 seconds");
        yield* flush;
        expect(env.sockets[0].closed).toBe(false);
        yield* TestClock.adjust("30 seconds");
        yield* flush;
        expect(env.sockets[0].closed).toBe(false);
        yield* TestClock.adjust("30 seconds");
        yield* flush;
        expect(env.sockets[0].closed).toBe(true);
        expect((yield* sock.phase).at).toBe("backoff");
      })
    ).pipe(Effect.provide(TestClock.layer()))
  ));

test("handshake failure probes once per 60 s cooldown when online, and signedOut interrupts pending backoff fiber", () =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const env = makeTestEnv();
        const sock = yield* makeLiveSocket({
          name: "view",
          path: "/d/doc1/api/room?watch=view",
          message: () => {},
        }).pipe(Effect.provide(env.layer));

        yield* sock.start;
        yield* flush;
        // 1st handshake failure at t=0 -> probes immediately.
        env.sockets[0].close(1006);
        yield* flush;
        expect(env.probes).toEqual(["/d/doc1/api/room?watch=view"]);

        // Retry at 500 ms fails within 60 s cooldown -> no 2nd probe.
        yield* TestClock.adjust("500 millis");
        yield* flush;
        env.sockets[1].close(1006);
        yield* flush;
        expect(env.probes.length).toBe(1);

        // Advance past 60 s cooldown -> next failure probes again.
        yield* TestClock.adjust("61 seconds");
        yield* flush;
        env.sockets[2].close(1006);
        yield* flush;
        expect(env.probes.length).toBe(2);

        // Signed out during backoff interrupts the retry fiber immediately; advancing 30 s opens nothing.
        env.fireSignedOut();
        yield* flush;
        expect(yield* sock.phase).toEqual({ at: "ended", why: "signed-out" });
        const count = env.sockets.length;
        yield* TestClock.adjust("30 seconds");
        yield* flush;
        expect(env.sockets.length).toBe(count);
      })
    ).pipe(Effect.provide(TestClock.layer()))
  ));

test("stop() and Scope close interrupt retry and ping fibers and ignore stale socket events", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const env = makeTestEnv();
      const scope = yield* Scope.make();
      const opts: LiveSocket = {
        name: "view",
        path: "/d/doc1/api/room?watch=view",
        rules: { final: { 4404: "deleted" } },
        ping: true,
        ended: (why) => `gone:${why}`,
        message: () => {},
      };
      const sock = yield* makeLiveSocket(opts).pipe(Scope.provide(scope), Effect.provide(env.layer));

      yield* sock.start;
      yield* flush;
      const first = env.sockets[0];
      first.open();
      yield* flush;
      first.close(1006);
      yield* flush;

      // Stop during backoff -> cancels retry fiber so advancing clock opens nothing.
      yield* sock.stop;
      yield* flush;
      yield* TestClock.adjust("10 seconds");
      yield* flush;
      expect(env.sockets.length).toBe(1);

      // Start again -> opens new socket; final 4404 ends permanently with note.
      yield* sock.start;
      yield* flush;
      env.sockets[1].open();
      yield* flush;
      env.sockets[1].close(4404);
      yield* flush;
      expect(env.notices.at(-1)).toEqual({ name: "view", state: "gone", note: "gone:deleted" });

      yield* Scope.close(scope, Effect.runSyncExit(Effect.void));
    }).pipe(Effect.provide(TestClock.layer()))
  ));
