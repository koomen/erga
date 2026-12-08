// A page's live socket and its owner: a WebSocket to this server that connects again after a failure. The phase is
// shared/socket-phase.ts's; this wraps its effects with Effect 4 fibers, scopes, Schedule backoff/pings, typed errors,
// and a serialized FIFO event queue so a stale socket, ping interval, or retry timer can never race a stop or swap.
// The viewer (client/viewer/live.ts), the live lists (client/common/live-rows.ts) and the agent panel
// (client/agent/stream.ts) each give it an address and what to do with what comes.

import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import { PING, PONG } from "../../contracts/room/socket";
import { SIGNED_OUT, socketStep, type PhaseEvent, type PhaseRules, type SocketPhase } from "../../shared/socket-phase";
import { asUser } from "../common/tools";
import { live, type ConnectionState } from "./client";

/** Minimal WebSocket shape used by `liveSocket` (satisfied by browser `WebSocket` and test doubles). */
export interface WebSocketLike {
  readonly readyState: number;
  onopen: ((e: Event) => void) | null;
  onmessage: ((e: MessageEvent) => void) | null;
  onclose: ((e: CloseEvent) => void) | null;
  onerror: ((e: Event) => void) | null;
  send(data: string | ArrayBufferLike | Blob | ArrayBufferView): void;
  close(code?: number, reason?: string): void;
}

export class SocketSendError extends Data.TaggedError("SocketSendError")<{ readonly cause: unknown }> {}
export class SocketCloseError extends Data.TaggedError("SocketCloseError")<{ readonly cause: unknown }> {}
export class SocketProbeError extends Data.TaggedError("SocketProbeError")<{ readonly path: string; readonly cause: unknown }> {}

/** Reconnect backoff: 0.5 s exponential doubling capped at 10 s, jittered (+/- 20%) via Effect Random. */
export const liveBackoffSchedule: Schedule.Schedule<Duration.Duration> = Schedule.min([
  Schedule.exponential("500 millis"),
  Schedule.spaced("10 seconds"),
]).pipe(Schedule.jittered);

/** Ping cadence, silent-socket drop threshold, and handshake-failure auth probe cooldown (ms). */
export const LIVE_PING_INTERVAL = Duration.seconds(30);
export const LIVE_IDLE_LIMIT_MS = 75_000;
export const LIVE_PROBE_COOLDOWN_MS = 60_000;

/** Environment dependencies for `makeLiveSocket`, swapped with a test layer + `TestClock` in unit tests. */
export interface SocketEnvShape {
  readonly wsUrl: (path: string) => string;
  readonly createSocket: (url: string) => Effect.Effect<WebSocketLike>;
  readonly isOnline: Effect.Effect<boolean>;
  readonly probe: (path: string) => Effect.Effect<void, SocketProbeError>;
  readonly notifyConnection: (name: string, state: ConnectionState | null, note?: string | null) => Effect.Effect<void>;
  readonly subscribeSignedOut: (onOut: () => void) => Effect.Effect<void>;
  readonly backoff: Schedule.Schedule<Duration.Duration>;
}

export class SocketEnv extends Context.Service<SocketEnv, SocketEnvShape>()("erga/client/SocketEnv") {}

/** Default browser implementation of `SocketEnv`. */
export const BrowserSocketEnv: Layer.Layer<SocketEnv> = Layer.succeed(SocketEnv, {
  wsUrl: (path) => `${location.protocol == "https:" ? "wss" : "ws"}://${location.host}${asUser(path)}`,
  createSocket: (url) => Effect.sync(() => new WebSocket(url)),
  isOnline: Effect.sync(() => navigator.onLine),
  probe: (path) =>
    Effect.tryPromise({
      try: async (signal) => {
        const r = await fetch(asUser(path), { credentials: "same-origin", headers: { "X-Erga-Check": "socket" }, signal });
        await r.body?.cancel();
      },
      catch: (cause) => new SocketProbeError({ path, cause }),
    }),
  notifyConnection: (name, state, note) => Effect.sync(() => live((l) => l.connection(name, state, note))),
  subscribeSignedOut: (onOut) => Effect.sync(() => live((l) => l.signedOut(onOut))),
  backoff: liveBackoffSchedule,
});

export interface LiveSocket {
  /** Its name for live.ts. */
  name: string;
  /** Its address on this host (local development's ?user= goes on it). */
  path: string;
  /** Which close codes end it for good (none without). */
  rules?: PhaseRules;
  /** The server answers a ping: an idle socket is pinged, and closed if it stays silent. */
  ping?: boolean;
  /** It opened, the first time and each time it comes back. */
  up?(ws: WebSocket): void;
  /** A message came (never a ping's answer). */
  message(e: MessageEvent): void;
  /** It ended for good (`why`: its rules' reason): what the corner says. */
  ended?(why: string): string;
}

export interface LiveSocketHandle {
  readonly start: Effect.Effect<void>;
  readonly stop: Effect.Effect<void>;
  readonly phase: Effect.Effect<SocketPhase>;
}

type Command =
  | { readonly _tag: "phase"; readonly event: PhaseEvent }
  | { readonly _tag: "closed"; readonly ws: WebSocketLike; readonly code: number; readonly opened: boolean }
  | { readonly _tag: "opened"; readonly ws: WebSocketLike }
  | { readonly _tag: "signed-out" };

const safeSend = (ws: WebSocketLike, data: string): Effect.Effect<void, SocketSendError> =>
  Effect.try({ try: () => ws.send(data), catch: (cause) => new SocketSendError({ cause }) });

const safeClose = (ws: WebSocketLike): Effect.Effect<void, SocketCloseError> =>
  Effect.try({ try: () => ws.close(), catch: (cause) => new SocketCloseError({ cause }) });

/**
 * Effect-native scoped live socket: owns a child connection `Scope` (socket + ping fiber), a scoped backoff retry
 * fiber driven by `Schedule`, and a FIFO `Queue<Command>` feeding the pure `socketStep` state machine.
 */
export const makeLiveSocket = (o: LiveSocket): Effect.Effect<LiveSocketHandle, never, Scope.Scope | SocketEnv> =>
  Effect.gen(function* () {
    const env = yield* SocketEnv;
    const clock = yield* Clock.Clock;
    const ownerScope = yield* Scope.Scope;
    const step = socketStep(o.rules);

    const phaseRef = yield* Ref.make<SocketPhase>({ at: "stopped" });
    const outRef = yield* Ref.make(false);
    const askedRef = yield* Ref.make<number | null>(null);
    const hearsRef = yield* Ref.make(false);
    const activeConnRef = yield* Ref.make<{ ws: WebSocketLike; scope: Scope.Closeable } | null>(null);
    const retryFiberRef = yield* Ref.make<Fiber.Fiber<void, never> | null>(null);
    const backoffStepRef = yield* Ref.make<(() => Effect.Effect<Duration.Duration, unknown>) | null>(null);
    const commands = yield* Queue.unbounded<Command>();

    const enqueue = (cmd: Command): void => {
      Queue.offerUnsafe(commands, cmd);
    };

    const cancelRetry = Effect.gen(function* () {
      const f = yield* Ref.getAndSet(retryFiberRef, null);
      if (f) yield* Effect.forkIn(Fiber.interrupt(f), ownerScope);
    });

    const closeConn = Effect.gen(function* () {
      const cur = yield* Ref.getAndSet(activeConnRef, null);
      if (cur) {
        cur.ws.onopen = cur.ws.onmessage = cur.ws.onclose = cur.ws.onerror = null;
        yield* safeClose(cur.ws).pipe(Effect.catchTag("SocketCloseError", () => Effect.void));
        yield* Effect.forkIn(Scope.close(cur.scope, Exit.void), ownerScope);
      }
    });

    const maybeProbe = Effect.gen(function* () {
      const out = yield* Ref.get(outRef);
      const online = yield* env.isOnline;
      const now = yield* Clock.currentTimeMillis;
      const asked = yield* Ref.get(askedRef);
      if (out || !online || (asked !== null && now - asked <= LIVE_PROBE_COOLDOWN_MS)) return;
      yield* Ref.set(askedRef, now);
      yield* env.probe(o.path).pipe(
        Effect.catchTag("SocketProbeError", () => Effect.void),
        Effect.forkIn(ownerScope)
      );
    });

    const connect: Effect.Effect<void> = Effect.gen(function* () {
      yield* closeConn;
      const connScope = yield* Scope.fork(ownerScope);
      const ws = yield* Effect.acquireRelease(env.createSocket(env.wsUrl(o.path)), (sock) =>
        Effect.sync(() => {
          sock.onopen = sock.onmessage = sock.onclose = sock.onerror = null;
        }).pipe(
          Effect.andThen(safeClose(sock)),
          Effect.catchTag("SocketCloseError", () => Effect.void)
        )
      ).pipe(Scope.provide(connScope));

      yield* Ref.set(activeConnRef, { ws, scope: connScope });
      let heard = clock.currentTimeMillisUnsafe();
      let opened = false;

      if (o.ping) {
        const pingOnce = Effect.gen(function* () {
          if (ws.readyState != 1) return;
          const now = yield* Clock.currentTimeMillis;
          if (now - heard > LIVE_IDLE_LIMIT_MS) {
            yield* safeClose(ws).pipe(Effect.catchTag("SocketCloseError", () => Effect.void));
            return;
          }
          yield* safeSend(ws, PING).pipe(Effect.catchTag("SocketSendError", () => Effect.void));
        });
        const pingLoop = Effect.sleep(LIVE_PING_INTERVAL).pipe(
          Effect.andThen(Effect.repeat(pingOnce, Schedule.spaced(LIVE_PING_INTERVAL))),
          Effect.asVoid
        );
        yield* Effect.forkIn(pingLoop, connScope);
      }

      ws.onopen = () => {
        opened = true;
        enqueue({ _tag: "opened", ws });
      };
      ws.onmessage = (e) => {
        heard = clock.currentTimeMillisUnsafe();
        if (e.data != PONG) o.message(e);
      };
      ws.onclose = (e) => {
        enqueue({ _tag: "closed", ws, code: e.code, opened });
      };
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

    const stepPhase = (ev: PhaseEvent): Effect.Effect<void> =>
      Effect.gen(function* () {
        const prev = yield* Ref.get(phaseRef);
        const next = step(prev, ev);
        yield* Ref.set(phaseRef, next.phase);
        if (next.phase.at != "backoff") yield* cancelRetry;

        for (const f of next.effects) {
          if (f.do == "connect") yield* connect;
          else if (f.do == "retry") yield* scheduleRetry(f.tries);
          else if (f.do == "up") {
            yield* Ref.set(backoffStepRef, null);
            const cur = yield* Ref.get(activeConnRef);
            if (cur) {
              // Prime workerd hibernatable WebSockets with a client frame so server-initiated close codes (4403/4404) flush.
              if (o.ping && cur.ws.readyState == 1) {
                yield* safeSend(cur.ws, PING).pipe(Effect.catchTag("SocketSendError", () => Effect.void));
              }
              o.up?.(cur.ws as unknown as WebSocket);
            }
            yield* env.notifyConnection(o.name, "up");
          } else if (f.do == "down") yield* env.notifyConnection(o.name, "down");
          else if (f.do == "end")
            yield* f.why == SIGNED_OUT ? env.notifyConnection(o.name, null) : env.notifyConnection(o.name, "gone", o.ended?.(f.why));
          else if (f.do == "shut") {
            yield* closeConn;
            yield* Ref.set(backoffStepRef, null);
            yield* env.notifyConnection(o.name, null);
          }
        }
      });

    const handle = (cmd: Command): Effect.Effect<void> =>
      Effect.gen(function* () {
        switch (cmd._tag) {
          case "phase":
            return yield* stepPhase(cmd.event);
          case "signed-out":
            yield* Ref.set(outRef, true);
            return yield* stepPhase({ type: "out" });
          case "opened": {
            const cur = yield* Ref.get(activeConnRef);
            if (cur?.ws !== cmd.ws) return;
            return yield* stepPhase({ type: "opened" });
          }
          case "closed": {
            const cur = yield* Ref.get(activeConnRef);
            if (cur?.ws !== cmd.ws) return;
            yield* closeConn;
            if (!cmd.opened) yield* maybeProbe;
            const out = yield* Ref.get(outRef);
            return yield* stepPhase({ type: "closed", code: cmd.code, out });
          }
        }
      });

    // Serialized FIFO command loop: owns every phase transition for the lifetime of `ownerScope`.
    yield* Effect.forkIn(Effect.forever(Queue.take(commands).pipe(Effect.flatMap(handle))), ownerScope);

    yield* Scope.addFinalizer(
      ownerScope,
      Effect.gen(function* () {
        yield* cancelRetry;
        yield* closeConn;
        yield* Queue.shutdown(commands);
      })
    );

    const start = Effect.gen(function* () {
      const alreadyHeard = yield* Ref.getAndSet(hearsRef, true);
      if (!alreadyHeard) {
        yield* env.subscribeSignedOut(() => enqueue({ _tag: "signed-out" }));
      }
      yield* stepPhase({ type: "start" });
    });

    const stop = stepPhase({ type: "stop" });

    return { start, stop, phase: Ref.get(phaseRef) };
  });

/** A live socket, stopped: `start` connects it, and it stays connected until `stop`. */
export function liveSocket(o: LiveSocket): { start(): void; stop(): void } {
  let scope: Scope.Closeable | null = null;
  let handle: LiveSocketHandle | null = null;

  const ensure = (): LiveSocketHandle => {
    if (handle) return handle;
    scope = Effect.runSync(Scope.make());
    handle = Effect.runSync(makeLiveSocket(o).pipe(Scope.provide(scope), Effect.provide(BrowserSocketEnv)));
    return handle;
  };

  return {
    start: () => {
      // (From its first start: a socket may be made where there is no window yet.)
      Effect.runSync(ensure().start);
    },
    stop: () => {
      if (handle) Effect.runSync(handle.stop);
    },
  };
}
