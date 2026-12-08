// The agent panel's live event stream and HTTP retry/sync owner (client/agent/person-agent.ts).
//
// Prototype branch (`effect-client-prototype`): composes `makeLiveSocket` inside one Effect 4 `Scope`, decodes every
// `/api/agent/events` WebSocket frame and `/api/agent` HTTP payload with `Schema`, runs `load()` as a latest-wins
// interruptible fiber (fixing stale-load overwrites when a slower `GET /api/agent` finishes after a newer load or
// `"model"` push), retries transient 502/503/504/network failures with `Schedule` (fixing the double-random `backoff(i)`
// bug in `postMessage`), manages the 3 s reconnected-banner timer as a scoped fiber, and replaces bare `catch {}`
// blocks with typed `Data.TaggedError` failures.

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
import * as Schema from "effect/Schema";
import type { AgentState } from "../../contracts/http/agent";
import type { Log, LogEvent } from "../../contracts/http/agent-log";
import { asUser } from "../common/tools";
import { transient } from "../live/client";
import { BrowserSocketEnv, makeLiveSocket, SocketEnv, type LiveSocketHandle } from "../live/socket";

// ------------------------------------------------------------------ typed errors

export class AgentHttpError extends Data.TaggedError("AgentHttpError")<{
  readonly status: number;
  readonly reason: string;
  readonly transient: boolean;
}> {}

export class AgentNetworkError extends Data.TaggedError("AgentNetworkError")<{
  readonly reason: string;
  readonly transient: boolean;
  readonly cause: unknown;
}> {}

export class AgentTimeoutError extends Data.TaggedError("AgentTimeoutError")<{
  readonly ms: number;
}> {}

export class AgentDecodeError extends Data.TaggedError("AgentDecodeError")<{
  readonly reason: string;
  readonly raw: unknown;
}> {}

export class InvalidAgentEvent extends Data.TaggedError("InvalidAgentEvent")<{
  readonly reason: string;
  readonly raw: unknown;
}> {}

export type AgentRequestError = AgentHttpError | AgentNetworkError | AgentTimeoutError | AgentDecodeError;

// ------------------------------------------------------------------ Effect 4 wire Schemas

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
const Rec = Schema.Record;
const opt = Schema.optionalKey;

const AgentModelOptionSchema = Struct({
  id: Str,
  label: Str,
  group: Literals(["local", "embedded"]),
  key: opt(Literals(["own", "server"])),
  agent: opt(Str),
  attached: opt(Bool),
  disconnected: opt(Bool),
});

const LogSchema = Struct({
  items: Schema.mutable(Arr(Rec(Str, Unknown))),
  busy: Bool,
  undoable: Num,
}) as unknown as Schema.Codec<Log>;

const LogEventSchema = Union([
  Struct({ t: Literal("user"), text: Str, files: opt(Arr(Rec(Str, Unknown))), id: opt(Str), at: opt(Num) }),
  Struct({ t: Literal("text"), delta: Str, at: opt(Num) }),
  Struct({ t: Literal("thinking"), delta: Str, at: opt(Num) }),
  Struct({
    t: Literal("tool"),
    id: Str,
    name: Str,
    path: NullOr(Str),
    status: Literals(["running", "asking", "done", "error"]),
    detail: opt(Str),
    call: opt(Struct({ tool: Str, args: Rec(Str, Unknown) })),
    choices: opt(Arr(Struct({ id: Str, label: Str, kind: opt(Literals(["allow", "always", "deny"])) }))),
    image: opt(Str),
    via: opt(Literal("external")),
    at: opt(Num),
  }),
  Struct({ t: Literal("error"), text: Str, at: opt(Num) }),
  Struct({ t: Literal("busy"), busy: Bool }),
  Struct({ t: Literal("undoable"), count: Num, redo: Num }),
  Struct({ t: Literal("reset") }),
]) as unknown as Schema.Codec<LogEvent>;

/** Wire Schema for `GET /api/agent` (mirrors `contracts/http/agent.ts` `AgentState` without pulling in `effect/http-api`). */
export const AgentStateSchema = Struct({
  enabled: Bool,
  reason: opt(Str),
  model: opt(NullOr(Str)),
  choice: opt(NullOr(Str)),
  thread: opt(Str),
  disconnected: opt(Bool),
  models: opt(Arr(AgentModelOptionSchema)),
  log: opt(LogSchema),
});

/** Wire Schema for `GET /api/agent/conversation`. */
export const ConversationSchema = Struct({ log: opt(LogSchema) });

/** Wire Schema for `/api/agent/events` WebSocket messages (`model`, `log`, `agent`). */
export const AgentStreamMessageSchema = Union([
  Struct({
    type: Literal("model"),
    enabled: opt(Bool),
    reason: opt(Str),
    model: opt(NullOr(Str)),
    choice: opt(NullOr(Str)),
    thread: opt(Str),
    disconnected: opt(Bool),
    models: opt(Arr(AgentModelOptionSchema)),
    log: opt(LogSchema),
  }),
  Struct({
    type: Literal("log"),
    thread: opt(Str),
    log: LogSchema,
  }),
  Struct({
    type: Literal("agent"),
    thread: opt(Str),
    ev: LogEventSchema,
  }),
]);
export type AgentStreamMessage = typeof AgentStreamMessageSchema.Type;

const decodeStreamMessage = Schema.decodeUnknownEffect(Schema.fromJsonString(AgentStreamMessageSchema));
const decodeAgentState = Schema.decodeUnknownEffect(AgentStateSchema);
const decodeConversation = Schema.decodeUnknownEffect(ConversationSchema);

// ------------------------------------------------------------------ schedules & service

const baseBackoff = Schedule.min([Schedule.exponential("500 millis"), Schedule.spaced("10 seconds")]).pipe(Schedule.jittered);

/** Retry schedule for transient `GET /api/agent` failures while the server restarts (up to 7 retries = 8 tries). */
export const agentLoadBackoff: Schedule.Schedule<Duration.Duration> = baseBackoff.pipe(Schedule.upTo({ times: 7 }));

/** Retry schedule for transient `POST /api/agent` failures during a redeploy (capped at 45 s total elapsed). */
export const agentPostBackoff: Schedule.Schedule<Duration.Duration> = baseBackoff.pipe(Schedule.upTo({ duration: "45 seconds" }));

export const RECONNECTED_BANNER_MS = Duration.seconds(3);

export interface AgentStreamEnvShape {
  readonly request: (path: string, init?: RequestInit) => Effect.Effect<Response, AgentNetworkError>;
  readonly loadBackoff: Schedule.Schedule<Duration.Duration>;
  readonly postBackoff: Schedule.Schedule<Duration.Duration>;
}

export class AgentStreamEnv extends Context.Service<AgentStreamEnv, AgentStreamEnvShape>()("erga/client/AgentStreamEnv") {}

export const BrowserAgentStreamEnv: Layer.Layer<AgentStreamEnv> = Layer.succeed(AgentStreamEnv, {
  request: (path, init) =>
    Effect.tryPromise({
      try: (signal) => fetch(asUser(path), { ...init, credentials: "same-origin", signal }),
      catch: (cause) => {
        const err = cause instanceof Error ? cause : new Error(String(cause));
        return new AgentNetworkError({ reason: err.message || "the server didn't answer", transient: transient(err), cause });
      },
    }),
  loadBackoff: agentLoadBackoff,
  postBackoff: agentPostBackoff,
});

export interface AgentStreamConfig {
  /** Thread-scoped path helper (`?doc=...` on document pages). */
  readonly inThread: (path: string) => string;
  /** Called once `GET /api/agent` settles (enabled, or disabled after non-transient error / exhausted retries). */
  readonly onLoaded: (state: AgentState, log: Log | undefined) => void;
  /** Called when a `"model"` frame arrives on `/api/agent/events`. */
  readonly onModel: (state: Partial<AgentState>) => void;
  /** Called when a `"log"` frame arrives; return `"resync"` to trigger a fresh `load()`. */
  readonly onLog: (thread: string | undefined, log: Log) => "resync" | void;
  /** Called when an `"agent"` frame arrives; return `"resync"` to trigger a fresh `load()`. */
  readonly onAgent: (thread: string | undefined, ev: LogEvent) => "resync" | void;
}

export interface AgentStreamHandle {
  /** Starts `/api/agent/events` live socket (idempotent). */
  readonly start: Effect.Effect<void>;
  /** Stops `/api/agent/events` live socket. */
  readonly stop: Effect.Effect<void>;
  /** Interrupts any prior in-flight `load` and fetches fresh agent state (retrying transient 502/503/504 and heard races). */
  readonly load: (fresh?: boolean) => Effect.Effect<void>;
  /** Posts a prompt to `POST /api/agent` with transient retry (`Schedule`) and timeout (`15 s` / `60 s` with files). */
  readonly postPrompt: (body: object, withFiles: boolean) => Effect.Effect<void, AgentHttpError | AgentNetworkError | AgentTimeoutError>;
  /** Schedules the 3 s auto-clear of the "Reconnected" banner as a scoped fiber, cancelling any prior timer. */
  readonly scheduleBannerClear: (onTimeout: () => void) => Effect.Effect<void>;
  /** Cancels any pending banner-clear fiber. */
  readonly cancelBannerClear: Effect.Effect<void>;
}

const isTransientError = (e: AgentRequestError): boolean => (e._tag == "AgentHttpError" || e._tag == "AgentNetworkError") && e.transient;

const readJsonSafely = (r: Response): Effect.Effect<unknown, AgentDecodeError> =>
  Effect.tryPromise({
    try: () => r.json(),
    catch: (cause) => new AgentDecodeError({ reason: String(cause), raw: r }),
  });

const errorReasonFromResponse = (r: Response): Effect.Effect<string> =>
  readJsonSafely(r).pipe(
    Effect.map((body) => {
      const obj = body && typeof body == "object" ? (body as { error?: unknown; reason?: unknown }) : null;
      if (typeof obj?.reason == "string" && obj.reason) return obj.reason;
      if (typeof obj?.error == "string" && obj.error) return obj.error.replace(/\.$/, "");
      return `the server answered ${r.status}`;
    }),
    Effect.catchTag("AgentDecodeError", () => Effect.succeed(`the server answered ${r.status}`))
  );

/** Formats a typed prompt submission failure into the panel's user-facing reason line. */
export const formatPromptError = (e: AgentHttpError | AgentNetworkError | AgentTimeoutError): string => {
  switch (e._tag) {
    case "AgentHttpError":
      return e.reason;
    case "AgentTimeoutError":
      return "the server didn't answer in time";
    case "AgentNetworkError":
      return "the server didn't answer";
  }
};

/**
 * Effect-native scoped agent event stream: owns the `/api/agent/events` live socket, latest-wins `load()` fiber,
 * `Schedule`-driven transient retries for both `load()` and `postPrompt()`, and a FIFO event queue decoded by `Schema`.
 */
export const makeAgentStream = (
  cfg: AgentStreamConfig
): Effect.Effect<AgentStreamHandle, never, Scope.Scope | AgentStreamEnv | SocketEnv> =>
  Effect.gen(function* () {
    const env = yield* AgentStreamEnv;
    const ownerScope = yield* Scope.Scope;

    const heardRef = yield* Ref.make(0);
    const begunRef = yield* Ref.make(false);
    const loadFiberRef = yield* Ref.make<Fiber.Fiber<void, never> | null>(null);
    const bannerFiberRef = yield* Ref.make<Fiber.Fiber<void, never> | null>(null);
    type InboxItem = { readonly _tag: "up" } | { readonly _tag: "frame"; readonly data: unknown };
    const inbox = yield* Queue.unbounded<InboxItem>();

    const cancelLoad = Effect.gen(function* () {
      const prev = yield* Ref.getAndSet(loadFiberRef, null);
      if (prev) yield* Fiber.interrupt(prev);
    });

    const cancelBannerClear = Effect.gen(function* () {
      const prev = yield* Ref.getAndSet(bannerFiberRef, null);
      if (prev) yield* Fiber.interrupt(prev);
    });

    const scheduleBannerClear = (onTimeout: () => void): Effect.Effect<void> =>
      Effect.gen(function* () {
        yield* cancelBannerClear;
        const f = yield* Effect.forkIn(Effect.sleep(RECONNECTED_BANNER_MS).pipe(Effect.andThen(Effect.sync(onTimeout))), ownerScope);
        yield* Ref.set(bannerFiberRef, f);
      });

    const fetchStateOnce = (fresh: boolean): Effect.Effect<AgentState, AgentRequestError> =>
      Effect.gen(function* () {
        const r = yield* env.request(cfg.inThread(fresh ? "/api/agent?fresh" : "/api/agent"));
        if (!r.ok) {
          const reason = yield* errorReasonFromResponse(r);
          return yield* Effect.fail(new AgentHttpError({ status: r.status, reason, transient: transient(r) }));
        }
        const json = yield* readJsonSafely(r);
        return yield* decodeAgentState(json).pipe(
          Effect.map((s) => s as AgentState),
          Effect.mapError((err) => new AgentDecodeError({ reason: String(err), raw: json }))
        );
      });

    const fetchConversation: Effect.Effect<Log | undefined> = env.request(cfg.inThread("/api/agent/conversation")).pipe(
      Effect.flatMap((r) => (r.ok ? readJsonSafely(r) : Effect.succeed(null))),
      Effect.flatMap((json) => (json ? decodeConversation(json).pipe(Effect.map((c) => c.log)) : Effect.succeed(undefined))),
      Effect.catch(() => Effect.succeed(undefined))
    );

    const runLoadAttempt = (fresh: boolean, tries: number): Effect.Effect<void> =>
      Effect.gen(function* () {
        const was = yield* Ref.get(heardRef);
        // Fetch conversation in parallel with retried `/api/agent` state.
        const convFiber = yield* Effect.forkChild(fetchConversation);
        const stateResult = yield* fetchStateOnce(fresh).pipe(
          Effect.retry({ schedule: env.loadBackoff, while: isTransientError }),
          Effect.catch((err) => {
            const reason =
              err._tag == "AgentHttpError" || err._tag == "AgentNetworkError" || err._tag == "AgentDecodeError"
                ? err.reason
                : "the server didn't answer in time";
            return Effect.succeed<AgentState>({ enabled: false, reason });
          })
        );
        const keptLog = yield* Fiber.join(convFiber);
        const log = stateResult.log ?? keptLog;
        const nowHeard = yield* Ref.get(heardRef);
        if (nowHeard != was && tries < 5) {
          return yield* runLoadAttempt(fresh, tries + 1);
        }
        cfg.onLoaded(stateResult, log);
      });

    const load = (fresh = false): Effect.Effect<void> =>
      Effect.gen(function* () {
        // Latest-wins: interrupt any prior in-flight load (aborting its fetch) so stale state can never overwrite fresh state.
        yield* cancelLoad;
        const f = yield* Effect.forkIn(runLoadAttempt(fresh, 0), ownerScope);
        yield* Ref.set(loadFiberRef, f);
      });

    const postPrompt = (body: object, withFiles: boolean): Effect.Effect<void, AgentHttpError | AgentNetworkError | AgentTimeoutError> => {
      const timeoutMs = withFiles ? 60_000 : 15_000;
      const attempt = Effect.gen(function* () {
        const r = yield* env.request(cfg.inThread("/api/agent"), {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        if (!r.ok) {
          const reason = yield* errorReasonFromResponse(r);
          return yield* Effect.fail(new AgentHttpError({ status: r.status, reason, transient: transient(r) }));
        }
      }).pipe(
        Effect.timeoutOption(Duration.millis(timeoutMs)),
        Effect.flatMap((opt) => (opt._tag == "Some" ? Effect.void : Effect.fail(new AgentTimeoutError({ ms: timeoutMs }))))
      );
      return attempt.pipe(Effect.retry({ schedule: env.postBackoff, while: isTransientError }));
    };

    const handleMessage = (raw: unknown): Effect.Effect<void> =>
      Effect.gen(function* () {
        if (typeof raw != "string") return;
        const msg = yield* decodeStreamMessage(raw).pipe(
          Effect.mapError((err) => new InvalidAgentEvent({ reason: String(err), raw })),
          Effect.catchTag("InvalidAgentEvent", () => Effect.succeed(null))
        );
        if (!msg) return;
        yield* Ref.update(heardRef, (n) => n + 1);
        if (msg.type == "model") {
          // A server-pushed model change supersedes any older in-flight GET /api/agent.
          yield* cancelLoad;
          cfg.onModel(msg as Partial<AgentState>);
          return;
        }
        if (msg.type == "log") {
          if (cfg.onLog(msg.thread, msg.log) == "resync") yield* load(false);
          return;
        }
        if (msg.type == "agent") {
          if (cfg.onAgent(msg.thread, msg.ev) == "resync") yield* load(false);
        }
      });

    const socket: LiveSocketHandle = yield* makeLiveSocket({
      name: "agent",
      path: cfg.inThread("/api/agent/events"),
      ping: true,
      up: () => {
        Queue.offerUnsafe(inbox, { _tag: "up" });
      },
      message: (e) => {
        Queue.offerUnsafe(inbox, { _tag: "frame", data: e.data });
      },
    });

    // Unified FIFO consumer: `up` reconnect loads and incoming WebSocket frames run in order inside `ownerScope`.
    yield* Effect.forkIn(
      Effect.forever(Queue.take(inbox).pipe(Effect.flatMap((item) => (item._tag == "up" ? load(false) : handleMessage(item.data))))),
      ownerScope
    );

    yield* Scope.addFinalizer(
      ownerScope,
      Effect.gen(function* () {
        yield* cancelLoad;
        yield* cancelBannerClear;
        yield* Queue.shutdown(inbox);
      })
    );

    const start = Effect.gen(function* () {
      const already = yield* Ref.getAndSet(begunRef, true);
      if (!already) yield* socket.start;
    });

    return {
      start,
      stop: socket.stop,
      load,
      postPrompt,
      scheduleBannerClear,
      cancelBannerClear,
    };
  });

/** Synchronous browser facade over `makeAgentStream` for `client/agent/person-agent.ts`. */
export function mountAgentStream(cfg: AgentStreamConfig) {
  const scope = Effect.runSync(Scope.make());
  const layer = Layer.merge(BrowserAgentStreamEnv, BrowserSocketEnv);
  const handle = Effect.runSync(makeAgentStream(cfg).pipe(Scope.provide(scope), Effect.provide(layer)));

  return {
    start: () => Effect.runFork(handle.start),
    stop: () => Effect.runFork(handle.stop),
    load: (fresh = false) => Effect.runFork(handle.load(fresh)),
    postPrompt: (body: object, withFiles: boolean): Promise<string | null> =>
      Effect.runPromise(
        handle.postPrompt(body, withFiles).pipe(
          Effect.as<string | null>(null),
          Effect.catch((e) => Effect.succeed<string | null>(formatPromptError(e)))
        )
      ),
    scheduleBannerClear: (onTimeout: () => void) => Effect.runFork(handle.scheduleBannerClear(onTimeout)),
    cancelBannerClear: () => Effect.runFork(handle.cancelBannerClear),
    dispose: () => Effect.runFork(Scope.close(scope, Exit.void)),
  };
}
