// Wire protocol between the local Erga bridge (bridge/) and a person's PersonAgent Durable Object
// (agents/person/sessions.ts), over /api/agent/bridge. Each message is defined once, as an Effect Schema: its type and
// its decoder both come from it. Browser code may only use `import type` from this file (tests/rules/imports.test.ts).

import * as Schema from "effect/Schema";
import type { Log, LogEvent } from "../http/agent-log.ts";
import type { Attachment } from "../../shared/attach.ts";

/** The close code of a bridge that restarts for an update: the panel says "Updating … connection…", not "Disconnected". */
export const BRIDGE_UPDATING = 4012;

/** Prefix for a connected local agent in the panel's model/agent dropdown. */
export const LOCAL_PREFIX = "local:";
export const EMBEDDED_THREAD = "embedded";
export const localChoice = (bridgeId: string): string => `${LOCAL_PREFIX}${bridgeId}`;
export const localThreadKey = (bridgeId: string, threadId: string): string => `${LOCAL_PREFIX}${bridgeId}:${threadId}`;
export const isLocalChoice = (choice: string | null | undefined): choice is string =>
  typeof choice == "string" && choice.startsWith(LOCAL_PREFIX) && choice.length > LOCAL_PREFIX.length;
export const bridgeIdOf = (choice: string): string | null => (isLocalChoice(choice) ? choice.slice(LOCAL_PREFIX.length) : null);

/** One option in the agent panel's menu: either a connected local agent or an embedded model. */
export interface PanelOption {
  id: string;
  label: string;
  group: "local" | "embedded";
  key?: "own" | "server";
  agent?: string;
  attached?: boolean;
  disconnected?: boolean;
}

const { String: Str, Boolean: Bool, NullOr, optionalKey: opt, Literal, Struct } = Schema;
/** A value that the decoder takes as any JSON object, and the code reads as `T` (contracts/http/agent-log.ts, shared/attach.ts). */
const objectAs = <T>() => Schema.Record(Str, Schema.Unknown) as unknown as Schema.Codec<T>;
const doc = NullOr(Str);

/** A model that a connected local agent advertises. */
const BridgeModel = Struct({ id: Str, label: Str });
export type BridgeModel = typeof BridgeModel.Type;

/**
 * Messages the local bridge daemon sends to PersonAgent.
 * `hello`: introduces the bridge (stable id, agent preset, display label, bundle version, optional doc/thread).
 * `bind`: binds this bridge to a document (so its panel auto-switches to this local agent's own thread).
 * `unbind`: detaches a document binding without closing the bridge.
 * `event`: streams one LogEvent (text, thinking, tool, asking, user, read, busy, error, reset) for a document thread.
 * `log`: replaces the stored transcript for a document thread.
 * `turn_done`: tells Erga that a turn finished on `doc`, so the document cuts a version.
 * `steered`: the answer to a `prompt` with `steer`: the agent has message `id` (`ok`; `waiting`: an event `read` says when it reads it),
 *   doesn't take it while it works (`busy`), can't take it (`reason`), or lost the receipt (`unconfirmed`).
 */
const FromBridge = Schema.Union([
  Struct({
    type: Literal("hello"),
    id: Str,
    agent: Str,
    label: Str,
    version: opt(Str),
    doc: opt(doc),
    sessionId: opt(doc),
    threadId: opt(doc),
    cwd: opt(doc),
    model: opt(doc),
    models: opt(Schema.Array(BridgeModel)),
    attached: opt(Bool),
    /** Its agent takes a message into the turn that runs (`prompt` with `steer`), and answers with `steered`. */
    steer: opt(Bool),
    reconnect: opt(Bool),
    /** The same process as at its last hello: it knows each message it was given. */
    kept: opt(Bool),
  }),
  Struct({
    type: Literal("bind"),
    doc: Str,
    label: opt(Str),
    sessionId: opt(doc),
    threadId: opt(doc),
    cwd: opt(doc),
    attached: opt(Bool),
    reconnect: opt(Bool),
  }),
  Struct({ type: Literal("unbind"), doc: Str }),
  Struct({ type: Literal("event"), doc, ev: objectAs<LogEvent>() }),
  Struct({
    type: Literal("log"),
    doc,
    log: Struct({
      items: Schema.Array(Schema.Record(Str, Schema.Unknown)),
      busy: Bool,
      undoable: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    }) as unknown as Schema.Codec<Log>,
  }),
  Struct({ type: Literal("turn_done"), doc }),
  Struct({
    type: Literal("steered"),
    doc,
    id: Str,
    ok: Bool,
    reason: opt(Str),
    unconfirmed: opt(Literal(true)),
    busy: opt(Literal(true)),
    waiting: opt(Literal(true)),
  }),
]);
export type FromBridge = typeof FromBridge.Type;

/**
 * Messages PersonAgent sends to the local bridge daemon.
 * `prompt`: a user message from the browser chat panel (or @agent comment) for `doc`. With `steer`: the agent takes it
 *   now, into the turn that runs or as a new one, or not at all, and the bridge answers `steered`. Without it: for an idle agent.
 * `reset`: start a fresh conversation on `doc`.
 * `disconnect`: the person disconnected this agent from the page: the bridge ends its session and forgets it.
 * `answer`: the user's Approve/Deny answer to a pending permission/question card `id`.
 * `model`: optional model change inside the local agent.
 * `update`: tells the bridge daemon that this server has a newer version of it (at /bridge/bridge.js).
 */
const ToBridge = Schema.Union([
  Struct({
    type: Literal("prompt"),
    doc,
    docAddress: opt(doc),
    text: Str,
    context: doc,
    files: opt(Schema.Array(objectAs<Attachment>())),
    id: opt(Str),
    steer: opt(Bool),
  }),
  Struct({ type: Literal("reset"), doc, threadId: opt(Str) }),
  Struct({ type: Literal("answer"), doc, id: Str, approve: Bool, choice: opt(Str) }),
  Struct({ type: Literal("model"), doc, model: Str }),
  Struct({ type: Literal("disconnect") }),
  Struct({ type: Literal("update"), version: Str, sha256: Str }),
  Struct({
    type: Literal("problem"),
    doc: Str,
    docAddress: opt(doc),
    path: Str,
    line: Schema.Int,
    column: opt(Schema.Int),
    message: Str,
    source: Schema.Literals(["syntax", "runtime"]),
    savedAt: Schema.Finite,
  }),
  Struct({ type: Literal("problems_clear"), doc: Str, paths: Schema.Array(Str) }),
]);
export type ToBridge = typeof ToBridge.Type;

const decodeFromBridge = Schema.decodeUnknownOption(Schema.fromJsonString(FromBridge));
const decodeToBridge = Schema.decodeUnknownOption(Schema.fromJsonString(ToBridge));

/** Parses one JSON text frame from the local bridge; null if malformed or unknown. */
export const parseFromBridge = (raw: string): FromBridge | null => {
  const res = decodeFromBridge(raw);
  return res._tag == "Some" ? res.value : null;
};

/** Parses one JSON text frame from PersonAgent; null if malformed or unknown. */
export const parseToBridge = (raw: string): ToBridge | null => {
  const res = decodeToBridge(raw);
  return res._tag == "Some" ? res.value : null;
};
