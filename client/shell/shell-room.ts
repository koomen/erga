// The editor shell's lightweight JSON-only room client (?events=1&shell=1): hears the document's hello, the user's
// events (renames, tree changes, uploads, live page asks, undo counts) and JSON presence snapshots. Holds no Yjs doc,
// no CodeMirror state, and writes nothing to IndexedDB. For offline reloads, it caches the small JSON hello in
// localStorage (cleared on sign-out in shared/browser/offline.ts).
//
// Prototype branch (`effect-client-prototype`): wraps the pure `socketStep` state machine in Effect 4 fibers, scopes,
// `Schedule` backoff & heartbeats, `Deferred` for `hello` and `title-ack` waits, `Schema` message decoding, typed
// errors (zero bare `catch {}`), and a `RoomEnv` service for deterministic `TestClock` unit tests.
//
// Trap: workerd's hibernatable WebSockets (ctx.acceptWebSocket) can drop server-initiated close frames (4403/4404/4408)
// on a socket that has never sent a client frame. Sending PING when the socket opens primes it (answered by
// setWebSocketAutoResponse without waking the Durable Object).

import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import type { Hello } from "../../contracts/http/document";
import { PING, PONG } from "../../contracts/room/socket";
import type { Author } from "../../shared/author";
import { keepWrite } from "../../shared/browser/offline";
import { SIGNED_OUT, socketStep, type PhaseEffect, type PhaseEvent, type SocketPhase } from "../../shared/socket-phase";

/** What the page shows of the socket. */
export type RoomStatus = "up" | "down" | "gone";

/** A message on the socket: the document's details (hello), or one of its events. */
export type SocketEvent = Hello | { type: string; [k: string]: unknown };

/** Minimal WebSocket shape used by `ShellRoom` (satisfied by browser `WebSocket` and test doubles). */
export interface RoomSocketLike {
  readonly readyState: number;
  early?: (string | ArrayBuffer)[];
  onopen: ((e: Event) => void) | null;
  onmessage: ((e: MessageEvent) => void) | null;
  onclose: ((e: CloseEvent) => void) | null;
  onerror: ((e: Event) => void) | null;
  send(data: string | ArrayBufferLike | Blob | ArrayBufferView): void;
  close(code?: number, reason?: string): void;
}

/** The socket the page opened as it parsed (client/inline/viewer-editing-head.ts), with any early messages buffered. */
export type EarlySocket = WebSocket & { early?: (string | ArrayBuffer)[] };

/** One participant in the room's JSON presence list (document/room/participants.ts). */
export interface ShellPresence {
  client: number;
  user: Author;
  busy?: boolean;
  activity?: string | null;
  cursorPath?: string | null;
  activeAt?: number;
  tab?: string;
}

// ------------------------------------------------------------------ typed errors & Effect 4 wire Schemas

export class RoomClosedError extends Data.TaggedError("RoomClosedError")<{
  readonly reason: "gone" | "refused";
  readonly message: string;
}> {}

export class RoomSocketError extends Data.TaggedError("RoomSocketError")<{
  readonly op: "send" | "close";
  readonly cause: unknown;
}> {}

export class RoomStorageError extends Data.TaggedError("RoomStorageError")<{
  readonly op: "get" | "set" | "remove";
  readonly cause: unknown;
}> {}

export class InvalidRoomMessage extends Data.TaggedError("InvalidRoomMessage")<{
  readonly reason: string;
  readonly raw: unknown;
}> {}

const Str = Schema.String;
const Num = Schema.Number;
const Bool = Schema.Boolean;
const Literal = Schema.Literal;
const Literals = Schema.Literals;
const Struct = Schema.Struct;
const Union = Schema.Union;
const Unknown = Schema.Unknown;
const NullOr = Schema.NullOr;
const Arr = Schema.Array;
const opt = Schema.optionalKey;

const DocNameSchema = Struct({
  id: Str,
  owner: Str,
  title: Str,
  slug: Str,
  address: Str,
  titleSet: Bool,
  slugSet: Bool,
});

const DocInfoSchema = Struct({
  name: Str,
  path: Str,
  dir: Str,
  user: Str,
  userId: Str,
  avatar: opt(Str),
  writeDelay: Num,
  canEdit: opt(Bool),
  docName: opt(DocNameSchema),
  maxFileMb: opt(Num),
});

const HelloSchema = Struct({
  type: Literal("hello"),
  info: DocInfoSchema,
  tree: Struct({
    entries: Schema.mutable(Arr(Struct({ path: Str, type: Str, title: opt(Str), relative: opt(Bool) }))),
    canEdit: Bool,
    moved: Schema.mutable(Arr(Struct({ from: Str, to: Str }))),
    pages: Num,
  }),
  epoch: Str,
});

const AuthorSchema = Struct({
  user: Str,
  name: Str,
  color: Str,
  kind: Literals(["person", "agent"]),
  avatar: opt(Str),
  via: opt(Str),
});

const ShellPresenceSchema = Struct({
  client: Num,
  user: AuthorSchema,
  busy: opt(Bool),
  activity: opt(NullOr(Str)),
  cursorPath: opt(NullOr(Str)),
  activeAt: opt(Num),
  tab: opt(Str),
});

const PresenceFrameSchema = Struct({
  type: Literal("presence"),
  list: Schema.mutable(Arr(ShellPresenceSchema)),
});

const TitleAckFrameSchema = Struct({
  type: Literal("title-ack"),
  id: Num,
  ok: Bool,
});

const GenericEventFrameSchema = Schema.Record(Str, Unknown)
  .check(Schema.makeFilter((r) => typeof r.type == "string" && r.type != "hello" && r.type != "presence" && r.type != "title-ack"))
  .pipe(
    Schema.decodeTo(
      Struct({ type: Literal("other"), event: Schema.Record(Str, Unknown) }),
      SchemaTransformation.transform({
        decode: (event) => ({ type: "other" as const, event }),
        encode: (m) => m.event,
      })
    )
  );

export const ShellRoomFrameSchema = Union([HelloSchema, PresenceFrameSchema, TitleAckFrameSchema, GenericEventFrameSchema]);
export type ShellRoomFrame = typeof ShellRoomFrameSchema.Type;

const decodeFrameJson = Schema.decodeUnknownEffect(Schema.fromJsonString(ShellRoomFrameSchema));
const decodeCachedHello = Schema.decodeUnknownEffect(Schema.fromJsonString(HelloSchema));

// ------------------------------------------------------------------ service & config

/** Reconnect backoff: 100 ms exponential doubling capped at 2.5 s, jittered (+/- 20%). */
export const roomBackoffSchedule: Schedule.Schedule<Duration.Duration> = Schedule.min([
  Schedule.exponential("100 millis"),
  Schedule.spaced("2500 millis"),
]).pipe(Schedule.jittered);

/** How often an idle socket sends PING, and how long PONG may take before the socket is dropped. */
export const ROOM_PING_EVERY = Duration.seconds(30);
export const ROOM_PONG_WITHIN = Duration.seconds(8);

export interface RoomEnvShape {
  readonly createSocket: (url: string) => Effect.Effect<RoomSocketLike>;
  readonly getStorage: (key: string) => Effect.Effect<string | null, RoomStorageError>;
  readonly persistHello: (key: string, json: string) => Effect.Effect<void, RoomStorageError>;
  readonly subscribeOffline: (onOffline: () => void) => Effect.Effect<() => void>;
  readonly reload: () => Effect.Effect<void>;
  readonly backoff: Schedule.Schedule<Duration.Duration>;
}

export class RoomEnv extends Context.Service<RoomEnv, RoomEnvShape>()("erga/client/RoomEnv") {}

export const BrowserRoomEnv: Layer.Layer<RoomEnv> = Layer.succeed(RoomEnv, {
  createSocket: (url) => Effect.sync(() => new WebSocket(url) as unknown as RoomSocketLike),
  getStorage: (key) =>
    Effect.try({
      try: () => localStorage.getItem(key),
      catch: (cause) => new RoomStorageError({ op: "get", cause }),
    }),
  persistHello: (key, json) =>
    Effect.tryPromise({
      try: () =>
        keepWrite(
          async () => {
            localStorage.setItem(key, json);
          },
          async () => {
            localStorage.removeItem(key);
          }
        ),
      catch: (cause) => new RoomStorageError({ op: "set", cause }),
    }),
  subscribeOffline: (onOffline) =>
    Effect.sync(() => {
      if (typeof addEventListener != "function") return () => {};
      addEventListener("offline", onOffline);
      return () => removeEventListener("offline", onOffline);
    }),
  reload: () => Effect.sync(() => location.reload()),
  backoff: roomBackoffSchedule,
});

export interface ShellRoomOptions {
  /** The socket's address. */
  url: () => string;
  /** The socket the page opened as it parsed, if any. */
  early?: EarlySocket;
  /** Cache key for offline hello persistence in localStorage (`erga:hello:${keep}`). */
  keep?: string;
  /** A text event from the host (hello, tree, name, uploads, live, open, undoable, access, versions, publishing). */
  onEvent: (msg: SocketEvent) => void;
  /** The JSON presence list changed. */
  onPresence: () => void;
  /** The socket is up, down (it comes back by itself), or gone (4404: the document was deleted). */
  onStatus: (status: RoomStatus) => void;
  /** Optional socket factory for unit tests. */
  createSocket?: (url: string) => WebSocket;
  /** Optional reload handler on 4403 (defaults to location.reload()). */
  onReload?: () => void;
}

/** 4404: deleted. 4403: unshared (reload). 4408: role changed (reconnects). Never connected: refused on 3rd failure. */
const roomStep = socketStep({ final: { 4404: "gone", 4403: "reload" }, refuseAfter: 2 });
const statusOf = (p: SocketPhase): RoomStatus => (p.at == "open" ? "up" : p.at == "ended" && p.why == "gone" ? "gone" : "down");

const safeSend = (ws: RoomSocketLike, data: string): Effect.Effect<void, RoomSocketError> =>
  Effect.try({ try: () => ws.send(data), catch: (cause) => new RoomSocketError({ op: "send", cause }) });

const safeClose = (ws: RoomSocketLike): Effect.Effect<void, RoomSocketError> =>
  Effect.try({ try: () => ws.close(), catch: (cause) => new RoomSocketError({ op: "close", cause }) });

/** Deduplicates presence list by activeAt then clientID, omitting `meUser`'s own person tabs while keeping agents. */
export function shownPresence(presence: readonly ShellPresence[], meUser: string): ShellPresence[] {
  const agents: ShellPresence[] = [];
  const persons = new Map<string, ShellPresence>();
  for (const p of presence) {
    if (p.user.kind != "person") {
      agents.push(p);
      continue;
    }
    if (p.user.user == meUser) continue;
    const prev = persons.get(p.user.user);
    const pa = p.activeAt ?? 0;
    const preva = prev?.activeAt ?? 0;
    if (!prev || pa > preva || (pa == preva && p.client > prev.client)) persons.set(p.user.user, p);
  }
  return [...persons.values(), ...agents];
}

export interface ShellRoomHandle {
  readonly hello: Effect.Effect<Hello, RoomClosedError>;
  readonly status: Effect.Effect<RoomStatus>;
  readonly connected: Effect.Effect<boolean>;
  readonly presence: Effect.Effect<readonly ShellPresence[]>;
  readonly statusUnsafe: () => RoomStatus;
  readonly presenceUnsafe: () => ShellPresence[];
  readonly persist: Effect.Effect<void>;
  readonly signedOut: Effect.Effect<void>;
  readonly close: Effect.Effect<void>;
  readonly sendTitle: (title: string) => Effect.Effect<boolean>;
}

type RoomCommand =
  | { readonly _tag: "phase"; readonly event: PhaseEvent }
  | { readonly _tag: "opened"; readonly ws: RoomSocketLike }
  | { readonly _tag: "message"; readonly ws: RoomSocketLike; readonly data: unknown }
  | { readonly _tag: "closed"; readonly ws: RoomSocketLike; readonly code: number }
  | { readonly _tag: "drop"; readonly ws: RoomSocketLike }
  | { readonly _tag: "offline" }
  | { readonly _tag: "signed-out" }
  | { readonly _tag: "persist" }
  | { readonly _tag: "close" };

/**
 * Effect-native scoped `ShellRoom`: owns a child connection `Scope` (socket + 30s/8s heartbeat fiber), a scoped
 * backoff retry fiber driven by `Schedule`, `Deferred` waits for `hello` and `title-ack`, `Schema` decoding for every
 * incoming frame, and a serialized FIFO `Queue<RoomCommand>`.
 */
export const makeShellRoom = (opts: ShellRoomOptions): Effect.Effect<ShellRoomHandle, never, Scope.Scope | RoomEnv> =>
  Effect.gen(function* () {
    const env = yield* RoomEnv;
    const ownerScope = yield* Scope.Scope;
    const helloDeferred = yield* Deferred.make<Hello, RoomClosedError>();

    const phaseRef = yield* Ref.make<SocketPhase>({ at: "connecting", tries: 0 });
    const activeConnRef = yield* Ref.make<{ ws: RoomSocketLike; scope: Scope.Closeable } | null>(null);
    const retryFiberRef = yield* Ref.make<Fiber.Fiber<void, never> | null>(null);
    const backoffStepRef = yield* Ref.make<(() => Effect.Effect<Duration.Duration, unknown>) | null>(null);
    const answeredRef = yield* Ref.make(true);
    const outRef = yield* Ref.make(false);
    const greetedRef = yield* Ref.make(false);
    const canPersistRef = yield* Ref.make(false);
    const lastHelloRef = yield* Ref.make<Hello | null>(null);
    const presenceRef = yield* Ref.make<ShellPresence[]>([]);
    const titleSeqRef = yield* Ref.make(0);
    const titleWaits = new Map<number, Deferred.Deferred<boolean>>();
    const commands = yield* Queue.unbounded<RoomCommand>();

    // Read cached offline hello through Effect Schema (typed RoomStorageError / InvalidRoomMessage, zero bare catch).
    let cached: Hello | null = null;
    if (opts.keep) {
      const raw = yield* env.getStorage(`erga:hello:${opts.keep}`).pipe(Effect.catchTag("RoomStorageError", () => Effect.succeed(null)));
      if (raw) {
        const parsed = yield* decodeCachedHello(raw).pipe(
          Effect.map((h) => h as Hello),
          Effect.catch(() => Effect.succeed(null))
        );
        if (parsed) cached = parsed;
      }
    }

    const enqueue = (cmd: RoomCommand): void => {
      Queue.offerUnsafe(commands, cmd);
    };

    const failTitleWaits = Effect.suspend(() =>
      Effect.forEach(
        [...titleWaits.entries()],
        ([id, d]) => {
          titleWaits.delete(id);
          return Deferred.succeed(d, false);
        },
        { discard: true }
      )
    );

    const cancelRetry = Effect.gen(function* () {
      const f = yield* Ref.getAndSet(retryFiberRef, null);
      if (f) yield* Fiber.interrupt(f);
    });

    const closeConn = Effect.gen(function* () {
      const cur = yield* Ref.getAndSet(activeConnRef, null);
      if (cur) yield* Scope.close(cur.scope, Exit.void);
    });

    const flushPersist = Effect.gen(function* () {
      const can = yield* Ref.get(canPersistRef);
      const last = yield* Ref.get(lastHelloRef);
      const out = yield* Ref.get(outRef);
      if (!can || !opts.keep || !last || out) return;
      yield* env.persistHello(`erga:hello:${opts.keep}`, JSON.stringify(last)).pipe(
        Effect.catchTag("RoomStorageError", () => Effect.void),
        Effect.forkIn(ownerScope)
      );
    });

    const greet = (h: Hello) =>
      Effect.gen(function* () {
        yield* Ref.set(greetedRef, true);
        yield* Deferred.succeed(helloDeferred, h);
      });

    const scheduleRetry = (tries: number): Effect.Effect<void> =>
      Effect.gen(function* () {
        yield* cancelRetry;
        let nextDelay = yield* Ref.get(backoffStepRef);
        if (tries == 0 || !nextDelay) {
          const stepFn = yield* Schedule.toStepWithSleep(env.backoff);
          nextDelay = () => stepFn(undefined);
          yield* Ref.set(backoffStepRef, nextDelay);
        }
        const runStep = nextDelay;
        const f = yield* Effect.forkIn(
          runStep().pipe(
            Effect.andThen(Effect.sync(() => enqueue({ _tag: "phase", event: { type: "timer" } }))),
            Effect.catch(() => Effect.void)
          ),
          ownerScope
        );
        yield* Ref.set(retryFiberRef, f);
      });

    const startHeartbeat = (ws: RoomSocketLike, connScope: Scope.Closeable): Effect.Effect<void> => {
      const beat = Effect.gen(function* () {
        const cur = yield* Ref.get(activeConnRef);
        const phase = yield* Ref.get(phaseRef);
        if (cur?.ws !== ws || statusOf(phase) != "up") return;
        const answered = yield* Ref.getAndSet(answeredRef, false);
        if (!answered) {
          enqueue({ _tag: "drop", ws });
          return;
        }
        if (ws.readyState == 1) {
          yield* safeSend(ws, PING).pipe(Effect.catchTag("RoomSocketError", () => Effect.void));
        }
        yield* Effect.sleep(ROOM_PONG_WITHIN);
        const stillSame = (yield* Ref.get(activeConnRef))?.ws === ws;
        const gotPong = yield* Ref.get(answeredRef);
        if (stillSame && !gotPong) enqueue({ _tag: "drop", ws });
      });
      const loop = Effect.sleep(ROOM_PING_EVERY).pipe(Effect.andThen(Effect.repeat(beat, Schedule.spaced(ROOM_PING_EVERY))), Effect.asVoid);
      return Effect.forkIn(loop, connScope).pipe(Effect.asVoid);
    };

    const receive = (data: unknown): Effect.Effect<void> =>
      Effect.gen(function* () {
        yield* Ref.set(answeredRef, true);
        if (typeof data != "string" || data == PONG) return;
        const frame = yield* decodeFrameJson(data).pipe(
          Effect.mapError((err) => new InvalidRoomMessage({ reason: String(err), raw: data })),
          Effect.catchTag("InvalidRoomMessage", () => Effect.succeed(null))
        );
        if (!frame) return;

        if (frame.type == "presence") {
          yield* Ref.set(presenceRef, frame.list as ShellPresence[]);
          opts.onPresence();
          return;
        }
        if (frame.type == "title-ack") {
          const d = titleWaits.get(frame.id);
          if (d) {
            titleWaits.delete(frame.id);
            yield* Deferred.succeed(d, frame.ok);
          }
          return;
        }
        if (frame.type == "hello") {
          const h = frame as unknown as Hello;
          yield* Ref.set(lastHelloRef, h);
          yield* greet(h);
          yield* flushPersist;
          const phase = yield* Ref.get(phaseRef);
          if (phase.at == "open" && !phase.ready) yield* stepPhase({ type: "ready" });
          opts.onEvent(h);
          return;
        }
        opts.onEvent(frame.event as SocketEvent);
      });

    const handleClosed = (code: number): Effect.Effect<void> =>
      Effect.gen(function* () {
        yield* closeConn;
        yield* failTitleWaits;
        const hadPresence = (yield* Ref.get(presenceRef)).length > 0;
        if (hadPresence) {
          yield* Ref.set(presenceRef, []);
          opts.onPresence();
        }
        const greeted = yield* Ref.get(greetedRef);
        const out = yield* Ref.get(outRef);
        yield* stepPhase({ type: "closed", code, known: greeted || !!cached, out });
      });

    const runEffect = (f: PhaseEffect): Effect.Effect<void> =>
      Effect.gen(function* () {
        switch (f.do) {
          case "connect":
            return yield* connect();
          case "up": {
            yield* Ref.set(backoffStepRef, null);
            yield* Ref.set(answeredRef, true);
            const cur = yield* Ref.get(activeConnRef);
            if (cur) {
              if (cur.ws.readyState == 1) {
                yield* safeSend(cur.ws, PING).pipe(Effect.catchTag("RoomSocketError", () => Effect.void));
              }
              yield* startHeartbeat(cur.ws, cur.scope);
            }
            opts.onStatus("up");
            return;
          }
          case "down":
            if (f.open) opts.onStatus("down");
            return;
          case "retry": {
            const greeted = yield* Ref.get(greetedRef);
            if (!greeted && cached) yield* greet(cached);
            yield* scheduleRetry(f.tries);
            return;
          }
          case "shut":
            yield* closeConn;
            yield* Ref.set(backoffStepRef, null);
            return;
          case "end":
            if (f.why == "gone") {
              yield* Deferred.fail(helloDeferred, new RoomClosedError({ reason: "gone", message: "the document was deleted" }));
              opts.onStatus("gone");
              return;
            }
            if (f.why == "refused") {
              yield* Deferred.fail(helloDeferred, new RoomClosedError({ reason: "refused", message: "the host refused the connection" }));
              return;
            }
            if (f.open) opts.onStatus("down");
            if (f.why == SIGNED_OUT) return;
            return yield* opts.onReload ? Effect.sync(opts.onReload) : env.reload();
        }
      });

    const stepPhase = (ev: PhaseEvent): Effect.Effect<void> =>
      Effect.gen(function* () {
        const prev = yield* Ref.get(phaseRef);
        const { phase, effects } = roomStep(prev, ev);
        yield* Ref.set(phaseRef, phase);
        if (phase.at != "backoff") yield* cancelRetry;
        for (const f of effects) yield* runEffect(f);
      });

    const connect = (early?: EarlySocket): Effect.Effect<void> =>
      Effect.gen(function* () {
        yield* closeConn;
        const connScope = yield* Scope.fork(ownerScope);
        const adopted = !!early && early.readyState < 2;
        if (early && !adopted) {
          yield* safeClose(early as unknown as RoomSocketLike).pipe(Effect.catchTag("RoomSocketError", () => Effect.void));
        }
        const acquire = adopted
          ? Effect.succeed(early as unknown as RoomSocketLike)
          : opts.createSocket
            ? Effect.sync(() => opts.createSocket!(opts.url()) as unknown as RoomSocketLike)
            : env.createSocket(opts.url());

        const ws = yield* Effect.acquireRelease(acquire, (sock) =>
          Effect.sync(() => {
            sock.onopen = sock.onmessage = sock.onclose = sock.onerror = null;
          }).pipe(
            Effect.andThen(safeClose(sock)),
            Effect.catchTag("RoomSocketError", () => Effect.void)
          )
        ).pipe(Scope.provide(connScope));

        yield* Ref.set(activeConnRef, { ws, scope: connScope });
        ws.onmessage = (e) => enqueue({ _tag: "message", ws, data: e.data });
        ws.onopen = () => enqueue({ _tag: "opened", ws });
        ws.onclose = (e) => enqueue({ _tag: "closed", ws, code: e.code });
        ws.onerror = () => {};

        if (ws.readyState == 1) yield* stepPhase({ type: "opened" });
        for (const data of ws.early?.splice(0) ?? []) yield* receive(data);
      });

    const handleCommand = (cmd: RoomCommand): Effect.Effect<void> =>
      Effect.gen(function* () {
        switch (cmd._tag) {
          case "phase":
            return yield* stepPhase(cmd.event);
          case "opened":
            if ((yield* Ref.get(activeConnRef))?.ws !== cmd.ws) return;
            return yield* stepPhase({ type: "opened" });
          case "message":
            if ((yield* Ref.get(activeConnRef))?.ws !== cmd.ws) return;
            return yield* receive(cmd.data);
          case "closed":
            if ((yield* Ref.get(activeConnRef))?.ws !== cmd.ws) return;
            return yield* handleClosed(cmd.code);
          case "drop":
            if ((yield* Ref.get(activeConnRef))?.ws !== cmd.ws) return;
            return yield* handleClosed(1006);
          case "offline": {
            const cur = yield* Ref.get(activeConnRef);
            const phase = yield* Ref.get(phaseRef);
            if (cur && statusOf(phase) == "up") yield* handleClosed(1006);
            return;
          }
          case "signed-out":
            yield* Ref.set(outRef, true);
            return yield* stepPhase({ type: "out" });
          case "persist":
            yield* Ref.set(canPersistRef, true);
            return yield* flushPersist;
          case "close":
            yield* failTitleWaits;
            return yield* stepPhase({ type: "stop" });
        }
      });

    // Scoped window `offline` listener (replaces manual AbortController).
    yield* Effect.acquireRelease(
      env.subscribeOffline(() => enqueue({ _tag: "offline" })),
      (unsubscribe) => Effect.sync(unsubscribe)
    );

    // Connect immediately on creation (adopts early socket and drains its buffered frames synchronously).
    yield* connect(opts.early);

    // Serialized FIFO command loop for all subsequent events.
    yield* Effect.forkIn(Effect.forever(Queue.take(commands).pipe(Effect.flatMap(handleCommand))), ownerScope);

    yield* Scope.addFinalizer(
      ownerScope,
      Effect.gen(function* () {
        yield* cancelRetry;
        yield* closeConn;
        yield* failTitleWaits;
        yield* Queue.shutdown(commands);
      })
    );

    const sendTitle = (title: string): Effect.Effect<boolean> =>
      Effect.gen(function* () {
        const cur = yield* Ref.get(activeConnRef);
        const phase = yield* Ref.get(phaseRef);
        if (!cur || statusOf(phase) != "up" || cur.ws.readyState != 1) return false;
        const id = yield* Ref.updateAndGet(titleSeqRef, (n) => n + 1);
        const wait = yield* Deferred.make<boolean>();
        titleWaits.set(id, wait);
        const sent = yield* safeSend(cur.ws, JSON.stringify({ type: "title", id, title })).pipe(
          Effect.as(true),
          Effect.catchTag("RoomSocketError", () => Effect.succeed(false))
        );
        if (!sent) {
          titleWaits.delete(id);
          return false;
        }
        return yield* Deferred.await(wait);
      });

    return {
      hello: Deferred.await(helloDeferred),
      status: Ref.get(phaseRef).pipe(Effect.map(statusOf)),
      connected: Ref.get(phaseRef).pipe(Effect.map((p) => statusOf(p) == "up")),
      presence: Ref.get(presenceRef),
      statusUnsafe: () => statusOf(Ref.getUnsafe(phaseRef)),
      presenceUnsafe: () => Ref.getUnsafe(presenceRef),
      persist: Queue.offer(commands, { _tag: "persist" }).pipe(Effect.asVoid),
      signedOut: Queue.offer(commands, { _tag: "signed-out" }).pipe(Effect.asVoid),
      close: Queue.offer(commands, { _tag: "close" }).pipe(Effect.asVoid),
      sendTitle,
    };
  });

/** Browser class facade over `makeShellRoom` keeping `client/shell/main.ts`'s exact API. */
export class ShellRoom {
  private readonly scope: Scope.Closeable;
  private readonly handle: ShellRoomHandle;
  readonly hello: Promise<Hello>;

  constructor(opts: ShellRoomOptions) {
    this.scope = Effect.runSync(Scope.make());
    this.handle = Effect.runSync(makeShellRoom(opts).pipe(Scope.provide(this.scope), Effect.provide(BrowserRoomEnv)));
    this.hello = Effect.runPromise(this.handle.hello);
    this.hello.catch(() => {});
  }

  /** Everyone currently present in the room, as last broadcast by the host. */
  get presence(): ShellPresence[] {
    return this.handle.presenceUnsafe();
  }

  /** Whether the socket is open now. */
  get connected(): boolean {
    return this.handle.statusUnsafe() == "up";
  }

  /** What the page shows of the socket: up, down, or gone. */
  get status(): RoomStatus {
    return this.handle.statusUnsafe();
  }

  /** Enables and flushes localStorage caching of the last live hello (call after keepOffline unmarks sign-out). */
  persist(): void {
    Effect.runFork(this.handle.persist);
  }

  /** This browser is signed out: an open socket stays, and no new try is made (shared/socket-phase.ts). */
  signedOut(): void {
    Effect.runFork(this.handle.signedOut);
  }

  /** Closes the socket for good and stops listeners. */
  close(): void {
    Effect.runFork(Scope.close(this.scope, Exit.void));
  }

  /** Sends a title rename over the shell socket (handled by document/room/participants.ts). */
  sendTitle(title: string): Promise<boolean> {
    return Effect.runPromise(this.handle.sendTitle(title));
  }

  /** Everyone present in the room (with no argument), or everyone except `meUser`'s own person tabs (agents stay). */
  others(meUser?: string): ShellPresence[] {
    return meUser ? this.presence.filter((p) => p.user.kind != "person" || p.user.user != meUser) : [...this.presence];
  }

  /** Everyone else as they're shown: one presence per other person from their most recently active tab, plus agents. */
  shown(meUser: string): ShellPresence[] {
    return shownPresence(this.presence, meUser);
  }

  /** Whether participant `p` currently has a caret in `path`. */
  hasCaret(p: ShellPresence, path: string): boolean {
    return p.cursorPath == path;
  }
}
