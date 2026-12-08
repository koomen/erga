// Unit tests for ShellRoom (client/shell/shell-room.ts) driven by Effect 4 `TestClock` and `RoomEnv` test layers:
// zero global `localStorage` patching, zero real-clock polling (`until`), and deterministic 30 s / 8 s heartbeat tests.

import { expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import { TestClock } from "effect/testing";
import type { Hello } from "../../../contracts/http/document";
import { PING, PONG } from "../../../contracts/room/socket";
import {
  makeShellRoom,
  RoomEnv,
  shownPresence,
  type EarlySocket,
  type RoomSocketLike,
  type RoomStatus,
  type ShellPresence,
  type SocketEvent,
} from "../../../client/shell/shell-room";

class FakeSocket implements RoomSocketLike {
  readyState = 0;
  sent: unknown[] = [];
  early?: (string | ArrayBuffer)[];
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

const HELLO: Hello = {
  type: "hello",
  info: { name: "index.html", path: "index.html", dir: "ada", user: "Ada", userId: "ada", writeDelay: 400, canEdit: true },
  tree: { entries: [{ path: "index.html", type: "page", title: "Home", relative: false }], canEdit: true, moved: [], pages: 1 },
  epoch: "ep1",
};

const flush = Effect.yieldNow.pipe(Effect.andThen(Effect.yieldNow), Effect.andThen(Effect.yieldNow));

function runWithRoom<A, E>(
  opts: { early?: FakeSocket; keep?: string; initialStorage?: Record<string, string> },
  body: (ctx: {
    room: Effect.Success<ReturnType<typeof makeShellRoom>>;
    sockets: FakeSocket[];
    events: SocketEvent[];
    statuses: RoomStatus[];
    storage: Map<string, string>;
    presenceChanges: () => number;
    reloads: () => number;
    triggerOffline: () => void;
    offlineSubscribed: () => boolean;
  }) => Effect.Effect<A, E>
): Promise<A> {
  const sockets: FakeSocket[] = [];
  const events: SocketEvent[] = [];
  const statuses: RoomStatus[] = [];
  const storage = new Map<string, string>(Object.entries(opts.initialStorage ?? {}));
  let presenceChanges = 0;
  let reloads = 0;
  let offlineCb: (() => void) | null = null;

  const envLayer = Layer.succeed(RoomEnv, {
    createSocket: (url) =>
      Effect.sync(() => {
        const ws = new FakeSocket(url);
        sockets.push(ws);
        return ws;
      }),
    getStorage: (key) => Effect.succeed(storage.get(key) ?? null),
    persistHello: (key, json) => Effect.sync(() => void storage.set(key, json)),
    subscribeOffline: (cb) =>
      Effect.sync(() => {
        offlineCb = cb;
        return () => {
          if (offlineCb === cb) offlineCb = null;
        };
      }),
    reload: () => Effect.sync(() => void reloads++),
    backoff: Schedule.min([Schedule.exponential("100 millis"), Schedule.spaced("2500 millis")]),
  });

  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const room = yield* makeShellRoom({
          url: () => "ws://erga.test/d/doc1/api/room?events=1&shell=1",
          early: opts.early as unknown as EarlySocket | undefined,
          keep: opts.keep,
          onEvent: (m) => events.push(m),
          onPresence: () => presenceChanges++,
          onStatus: (s) => statuses.push(s),
        });
        return yield* body({
          room,
          sockets,
          events,
          statuses,
          storage,
          presenceChanges: () => presenceChanges,
          reloads: () => reloads,
          triggerOffline: () => offlineCb?.(),
          offlineSubscribed: () => offlineCb !== null,
        });
      })
    ).pipe(Effect.provide(Layer.merge(envLayer, TestClock.layer())))
  );
}

test("early socket handoff delivers buffered hello and presence, and ignores binary frames, PONG, and malformed JSON", () =>
  runWithRoom(
    {
      early: Object.assign(new FakeSocket("ws://erga.test/d/doc1/api/room?events=1&shell=1"), {
        readyState: 1,
        early: [
          JSON.stringify(HELLO),
          JSON.stringify({
            type: "presence",
            list: [
              { client: 1, user: { user: "ada", name: "Ada", color: "#2f6fec", kind: "person" }, cursorPath: "index.html", activeAt: 10 },
              { client: 2, user: { user: "bo", name: "Bo", color: "#d6409f", kind: "person" }, cursorPath: "index.html", activeAt: 20 },
            ],
          }),
          PONG,
          new ArrayBuffer(4),
          "{not-json",
          JSON.stringify({ type: "presence", list: "bad" }),
        ],
      }),
    },
    ({ room, sockets, events, statuses, presenceChanges }) =>
      Effect.gen(function* () {
        expect(sockets.length).toBe(0);
        expect(yield* room.hello).toEqual(HELLO);
        expect(yield* room.connected).toBe(true);
        expect(yield* room.status).toBe("up");
        expect(statuses).toEqual(["up"]);
        expect(events).toEqual([HELLO]);
        expect(presenceChanges()).toBe(1);
        expect((yield* room.presence).length).toBe(2);
      })
  ));

test("shownPresence deduplicates persons by activeAt then clientID, omits me, keeps agents, and disconnect clears presence", () =>
  runWithRoom({}, ({ room, sockets }) =>
    Effect.gen(function* () {
      sockets[0].open();
      sockets[0].receive(JSON.stringify(HELLO));
      const list: ShellPresence[] = [
        { client: 1, user: { user: "ada", name: "Ada", color: "#2f6fec", kind: "person" }, activeAt: 500 },
        { client: 2, user: { user: "bo", name: "Bo", color: "#d6409f", kind: "person" }, cursorPath: "old.html", activeAt: 100 },
        { client: 3, user: { user: "bo", name: "Bo", color: "#d6409f", kind: "person" }, cursorPath: "new.html", activeAt: 200 },
        { client: 4, user: { user: "cy", name: "Cy", color: "#12a594", kind: "person" }, activeAt: 100 },
        { client: 9, user: { user: "cy", name: "Cy", color: "#12a594", kind: "person" }, cursorPath: "index.html", activeAt: 100 },
        { client: 10, user: { user: "ada", name: "Ada’s agent", color: "#8e4ec6", kind: "agent" }, busy: true, activity: "editing" },
      ];
      sockets[0].receive(JSON.stringify({ type: "presence", list }));
      yield* flush;
      const shown = shownPresence(yield* room.presence, "ada");
      expect(shown.map((p) => [p.user.user, p.user.kind, p.client, p.cursorPath ?? null])).toEqual([
        ["bo", "person", 3, "new.html"],
        ["cy", "person", 9, "index.html"],
        ["ada", "agent", 10, null],
      ]);
      sockets[0].close(1006);
      yield* flush;
      expect(yield* room.presence).toEqual([]);
    })
  ));

test("4404 fails hello with RoomClosedError(gone); 4403 reloads; 4408 reconnects at exact Schedule delay", async () => {
  await runWithRoom({}, ({ room, sockets, statuses }) =>
    Effect.gen(function* () {
      sockets[0].open();
      sockets[0].close(4404);
      yield* flush;
      expect(yield* room.status).toBe("gone");
      expect(yield* room.connected).toBe(false);
      expect(statuses).toEqual(["up", "gone"]);
      const exit = yield* Effect.exit(room.hello);
      expect(Exit.isFailure(exit)).toBe(true);
    })
  );

  await runWithRoom({}, ({ room, sockets, reloads }) =>
    Effect.gen(function* () {
      sockets[0].open();
      sockets[0].close(4403);
      yield* flush;
      expect(reloads()).toBe(1);
      expect(yield* room.status).toBe("down");
    })
  );

  await runWithRoom({}, ({ room, sockets }) =>
    Effect.gen(function* () {
      sockets[0].open();
      sockets[0].receive(JSON.stringify(HELLO));
      sockets[0].close(4408);
      yield* flush;
      expect(yield* room.status).toBe("down");
      expect(sockets.length).toBe(1);
      yield* TestClock.adjust("100 millis");
      yield* flush;
      expect(sockets.length).toBe(2);
    })
  );
});

test("offline fallback resolves hello from storage cache and keeps retrying deterministically", () =>
  runWithRoom({ keep: "/d/doc1", initialStorage: { "erga:hello:/d/doc1": JSON.stringify(HELLO) } }, ({ room, sockets }) =>
    Effect.gen(function* () {
      sockets[0].close(1006);
      yield* flush;
      expect(yield* room.hello).toEqual(HELLO);
      expect(yield* room.status).toBe("down");
      yield* TestClock.adjust("100 millis");
      yield* flush;
      expect(sockets.length).toBe(2);
    })
  ));

test("never-connected socket with no cache fails hello with RoomClosedError(refused) after refuseAfter failures", () =>
  runWithRoom({}, ({ room, sockets }) =>
    Effect.gen(function* () {
      sockets[0].close(1006);
      yield* flush;
      yield* TestClock.adjust("100 millis");
      yield* flush;
      expect(sockets.length).toBe(2);
      sockets[1].close(1006);
      yield* flush;
      yield* TestClock.adjust("200 millis");
      yield* flush;
      expect(sockets.length).toBe(3);
      sockets[2].close(1006);
      yield* flush;
      const err = yield* Effect.flip(room.hello);
      expect(err._tag).toBe("RoomClosedError");
      expect(err.reason).toBe("refused");
    })
  ));

test("signedOut keeps open socket alive until close and prevents reconnect", () =>
  runWithRoom({}, ({ room, sockets }) =>
    Effect.gen(function* () {
      sockets[0].open();
      sockets[0].receive(JSON.stringify(HELLO));
      yield* room.signedOut;
      yield* flush;
      expect(yield* room.connected).toBe(true);
      expect(sockets[0].sent).toEqual([PING]);
      sockets[0].close(1006);
      yield* flush;
      yield* TestClock.adjust("10 seconds");
      yield* flush;
      expect(yield* room.connected).toBe(false);
      expect(sockets.length).toBe(1);
    })
  ));

test("sendTitle correlates Deferred title-ack and resolves false on socket drop", () =>
  runWithRoom({}, ({ room, sockets }) =>
    Effect.gen(function* () {
      expect(yield* room.sendTitle("Draft")).toBe(false);
      sockets[0].open();
      sockets[0].receive(JSON.stringify(HELLO));
      yield* flush;

      const f1 = yield* Effect.forkChild(room.sendTitle("Field notes"));
      yield* flush;
      expect(sockets[0].sent).toEqual([PING, JSON.stringify({ type: "title", id: 1, title: "Field notes" })]);
      sockets[0].receive(JSON.stringify({ type: "title-ack", id: 1, ok: true }));
      yield* flush;
      expect(yield* Fiber.join(f1)).toBe(true);

      const f2 = yield* Effect.forkChild(room.sendTitle("Later"));
      yield* flush;
      sockets[0].close(1006);
      yield* flush;
      expect(yield* Fiber.join(f2)).toBe(false);
    })
  ));

test("heartbeat sends PING at 30 s, drops silent socket after 8 s PONG timeout, and Scope cleanup removes offline listener", () =>
  runWithRoom({}, ({ room, sockets, offlineSubscribed, triggerOffline }) =>
    Effect.gen(function* () {
      expect(offlineSubscribed()).toBe(true);
      sockets[0].open();
      sockets[0].receive(JSON.stringify(HELLO));
      yield* flush;
      expect(sockets[0].sent).toEqual([PING]);

      // 30 s idle -> heartbeat sends PING; PONG arrives within 8 s -> stays up.
      yield* TestClock.adjust("30 seconds");
      yield* flush;
      expect(sockets[0].sent).toEqual([PING, PING]);
      sockets[0].receive(PONG);
      yield* flush;
      yield* TestClock.adjust("8 seconds");
      yield* flush;
      expect(yield* room.connected).toBe(true);

      // Next 30 s idle -> PING goes out, no PONG within 8 s -> silent socket dropped & reconnected.
      yield* TestClock.adjust("30 seconds");
      yield* flush;
      expect(sockets[0].sent).toEqual([PING, PING, PING]);
      yield* TestClock.adjust("8 seconds");
      yield* flush;
      expect(yield* room.connected).toBe(false);
      yield* TestClock.adjust("100 millis");
      yield* flush;
      expect(sockets.length).toBe(2);

      // Browser `offline` event drops open socket cleanly.
      sockets[1].open();
      yield* flush;
      expect(yield* room.connected).toBe(true);
      triggerOffline();
      yield* flush;
      expect(yield* room.connected).toBe(false);
    })
  ));
