// Effect 4 Schemas and wire-frame builders shared by the System 2 Bridge oracles.

import { Schema } from "effect";
import type { FromBridge, ToBridge } from "../../../contracts/bridge/protocol.ts";
import { BRIDGE_BUNDLE, BRIDGE_LATEST } from "../../../shared/bridge-install.ts";

const SmallId = Schema.Literals(["b1", "bridge-a", "claude-1", "agy:x", "d1", "doc_2", "sess-9", "t1"]);
const OptDoc = Schema.Union([Schema.Null, Schema.Literals(["d1", "doc_2", "doc/3"])]);
const OptStr = Schema.Union([Schema.Undefined, Schema.Literals(["v1", "Label A", "/work/dir", "model-1", "ch-1"])]);
const OptNullStr = Schema.Union([Schema.Undefined, Schema.Null, Schema.Literals(["d1", "s1", "t1", "/repo", "m1"])]);
const OptBool = Schema.Union([Schema.Undefined, Schema.Boolean]);

const BridgeModelSpec = Schema.Struct({
  id: Schema.Literals(["m1", "m2", "opus"]),
  label: Schema.Literals(["Model 1", "Model 2", "Opus"]),
});

export const FromFrameSpec = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("from_hello"),
    id: SmallId,
    agent: Schema.Literals(["antigravity", "claude-code", "codex"]),
    label: Schema.Literals(["Antigravity", "Claude Code", "Codex"]),
    version: OptStr,
    doc: OptNullStr,
    sessionId: OptNullStr,
    threadId: OptNullStr,
    cwd: OptNullStr,
    model: OptNullStr,
    models: Schema.Union([Schema.Undefined, Schema.Array(BridgeModelSpec).check(Schema.isMaxLength(2))]),
    attached: OptBool,
    reconnect: OptBool,
    addExtra: Schema.Boolean,
  }),
  Schema.Struct({
    kind: Schema.Literal("from_bind"),
    doc: Schema.Literals(["d1", "doc_2"]),
    label: OptStr,
    sessionId: OptNullStr,
    threadId: OptNullStr,
    cwd: OptNullStr,
    attached: OptBool,
    reconnect: OptBool,
  }),
  Schema.Struct({ kind: Schema.Literal("from_unbind"), doc: Schema.Literals(["d1", "doc_2"]) }),
  Schema.Struct({
    kind: Schema.Literal("from_event"),
    doc: OptDoc,
    evKind: Schema.Literals(["text", "busy", "error"]),
    text: Schema.Literals(["hi", "done", "oops"]),
  }),
  Schema.Struct({
    kind: Schema.Literal("from_log"),
    doc: OptDoc,
    itemCount: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 2 })),
    busy: Schema.Boolean,
    undoable: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 5 })),
  }),
  Schema.Struct({ kind: Schema.Literal("from_turn_done"), doc: OptDoc }),
]);

export const ToFrameSpec = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("to_prompt"),
    doc: OptDoc,
    docAddress: OptNullStr,
    text: Schema.Literals(["hello", "fix bug", ""]),
    context: OptDoc,
    withFiles: Schema.Boolean,
    id: OptStr,
  }),
  Schema.Struct({ kind: Schema.Literal("to_reset"), doc: OptDoc, threadId: OptStr }),
  Schema.Struct({
    kind: Schema.Literal("to_answer"),
    doc: OptDoc,
    id: Schema.Literals(["call-1", "perm-2"]),
    approve: Schema.Boolean,
    choice: OptStr,
  }),
  Schema.Struct({ kind: Schema.Literal("to_model"), doc: OptDoc, model: Schema.Literals(["m1", "opus"]) }),
  Schema.Struct({ kind: Schema.Literal("to_disconnect") }),
  Schema.Struct({
    kind: Schema.Literal("to_update"),
    version: Schema.Literals(["1.0.0", "2.3.4"]),
    sha256: Schema.Literals(["deadbeef", "0123456789abcdef"]),
  }),
]);

export const MalformedKind = Schema.Literals([
  "bad-json",
  "json-null",
  "json-array",
  "json-number",
  "unknown-type",
  "bind-null-doc",
  "event-array-ev",
  "log-bad-undoable",
  "hello-bad-models",
  "prompt-missing-context",
  "answer-bad-approve",
  "update-missing-sha",
]);

export const ProtocolHistorySchema = Schema.Struct({
  fromFrames: Schema.Array(FromFrameSpec).check(Schema.isBetweenLength(1, 3)),
  toFrames: Schema.Array(ToFrameSpec).check(Schema.isBetweenLength(1, 3)),
  malformed: Schema.Array(MalformedKind).check(Schema.isBetweenLength(1, 3)),
  bridgeIds: Schema.Array(Schema.Literals(["", "a", "agy-1", "x:y"])).check(Schema.isBetweenLength(1, 3)),
  threadId: Schema.Literals(["t1", "thread-9"]),
  probeChoices: Schema.Array(
    Schema.Union([Schema.Null, Schema.Undefined, Schema.Literals(["", "embedded", "local:", "local:a", "remote:1"])])
  ).check(Schema.isBetweenLength(1, 3)),
});

export type ProtocolHistory = typeof ProtocolHistorySchema.Type;
export type FromFrame = typeof FromFrameSpec.Type;
export type ToFrame = typeof ToFrameSpec.Type;

function stripUndefined(obj: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) out[k] = v;
  }
  return out;
}

export function buildFromFrame(spec: FromFrame): { raw: string; expected: FromBridge; reach: string } {
  switch (spec.kind) {
    case "from_hello": {
      const clean = stripUndefined({
        type: "hello",
        id: spec.id,
        agent: spec.agent,
        label: spec.label,
        version: spec.version,
        doc: spec.doc,
        sessionId: spec.sessionId,
        threadId: spec.threadId,
        cwd: spec.cwd,
        model: spec.model,
        models: spec.models?.map((m) => ({ id: m.id, label: m.label })),
        attached: spec.attached,
        reconnect: spec.reconnect,
      });
      return {
        raw: JSON.stringify(spec.addExtra ? { ...clean, extraField: "ignored" } : clean),
        expected: clean as unknown as FromBridge,
        reach: "from-hello",
      };
    }
    case "from_bind": {
      const clean = stripUndefined({
        type: "bind",
        doc: spec.doc,
        label: spec.label,
        sessionId: spec.sessionId,
        threadId: spec.threadId,
        cwd: spec.cwd,
        attached: spec.attached,
        reconnect: spec.reconnect,
      });
      return { raw: JSON.stringify(clean), expected: clean as unknown as FromBridge, reach: "from-bind" };
    }
    case "from_unbind":
      return { raw: JSON.stringify({ type: "unbind", doc: spec.doc }), expected: { type: "unbind", doc: spec.doc }, reach: "from-unbind" };
    case "from_event": {
      const ev =
        spec.evKind === "text"
          ? { t: "text", delta: spec.text }
          : spec.evKind === "busy"
            ? { t: "busy", busy: true }
            : { t: "error", text: spec.text };
      const frame = { type: "event", doc: spec.doc, ev } as unknown as FromBridge;
      return { raw: JSON.stringify(frame), expected: frame, reach: "from-event" };
    }
    case "from_log": {
      const items = Array.from({ length: spec.itemCount }, (_, i) => ({ role: "user", n: i }));
      const frame = { type: "log", doc: spec.doc, log: { items, busy: spec.busy, undoable: spec.undoable } } as unknown as FromBridge;
      return { raw: JSON.stringify(frame), expected: frame, reach: "from-log" };
    }
    case "from_turn_done":
      return {
        raw: JSON.stringify({ type: "turn_done", doc: spec.doc }),
        expected: { type: "turn_done", doc: spec.doc },
        reach: "from-turn-done",
      };
  }
}

export function buildToFrame(spec: ToFrame): { raw: string; expected: ToBridge; reach: string } {
  switch (spec.kind) {
    case "to_prompt": {
      const clean = stripUndefined({
        type: "prompt",
        doc: spec.doc,
        docAddress: spec.docAddress,
        text: spec.text,
        context: spec.context,
        files: spec.withFiles ? [{ name: "a.txt", kind: "text", mimeType: "text/plain", data: "hi" }] : undefined,
        id: spec.id,
      });
      return { raw: JSON.stringify(clean), expected: clean as unknown as ToBridge, reach: "to-prompt" };
    }
    case "to_reset": {
      const clean = stripUndefined({ type: "reset", doc: spec.doc, threadId: spec.threadId });
      return { raw: JSON.stringify(clean), expected: clean as unknown as ToBridge, reach: "to-reset" };
    }
    case "to_answer": {
      const clean = stripUndefined({ type: "answer", doc: spec.doc, id: spec.id, approve: spec.approve, choice: spec.choice });
      return { raw: JSON.stringify(clean), expected: clean as unknown as ToBridge, reach: "to-answer" };
    }
    case "to_model":
      return {
        raw: JSON.stringify({ type: "model", doc: spec.doc, model: spec.model }),
        expected: { type: "model", doc: spec.doc, model: spec.model },
        reach: "to-model",
      };
    case "to_disconnect":
      return { raw: JSON.stringify({ type: "disconnect" }), expected: { type: "disconnect" }, reach: "to-disconnect" };
    case "to_update":
      return {
        raw: JSON.stringify({ type: "update", version: spec.version, sha256: spec.sha256 }),
        expected: { type: "update", version: spec.version, sha256: spec.sha256 },
        reach: "to-update",
      };
  }
}

export function rawMalformed(kind: typeof MalformedKind.Type): string {
  switch (kind) {
    case "bad-json":
      return "{not valid json";
    case "json-null":
      return "null";
    case "json-array":
      return "[1,2,3]";
    case "json-number":
      return "42";
    case "unknown-type":
      return JSON.stringify({ type: "ping_unknown", doc: "d1" });
    case "bind-null-doc":
      return JSON.stringify({ type: "bind", doc: null });
    case "event-array-ev":
      return JSON.stringify({ type: "event", doc: null, ev: [] });
    case "log-bad-undoable":
      return JSON.stringify({ type: "log", doc: null, log: { items: [], busy: false, undoable: "two" } });
    case "hello-bad-models":
      return JSON.stringify({ type: "hello", id: "b1", agent: "codex", label: "Codex", models: [{ id: 1, label: "x" }] });
    case "prompt-missing-context":
      return JSON.stringify({ type: "prompt", doc: null, text: "hi" });
    case "answer-bad-approve":
      return JSON.stringify({ type: "answer", doc: null, id: "c1", approve: "yes" });
    case "update-missing-sha":
      return JSON.stringify({ type: "update", version: "1.0.0" });
  }
}

export const TurnActionSchema = Schema.Union([
  Schema.Struct({ op: Schema.Literal("submit") }),
  Schema.Struct({ op: Schema.Literal("answer_ok"), pickLast: Schema.Boolean }),
  Schema.Struct({ op: Schema.Literal("answer_err"), pickLast: Schema.Boolean, msg: Schema.Literals(["busy", "timeout", "boom"]) }),
  Schema.Struct({ op: Schema.Literal("stray_idle_answer"), err: Schema.Union([Schema.Null, Schema.Literal("late")]) }),
]);

export const TurnHistorySchema = Schema.Struct({
  actions: Schema.Array(TurnActionSchema).check(Schema.isBetweenLength(1, 12)),
});
export type TurnHistory = typeof TurnHistorySchema.Type;

export const UpdaterOpSchema = Schema.Union([
  Schema.Struct({ op: Schema.Literal("check") }),
  Schema.Struct({ op: Schema.Literal("manifest_same") }),
  Schema.Struct({ op: Schema.Literal("manifest_empty_ver") }),
  Schema.Struct({ op: Schema.Literal("manifest_empty_sha") }),
  Schema.Struct({
    op: Schema.Literal("manifest_new"),
    ver: Schema.Literals(["v2", "v3"]),
    sha: Schema.Literals(["aaa111", "bbb222"]),
  }),
  Schema.Struct({ op: Schema.Literal("up_to_date") }),
  Schema.Struct({ op: Schema.Literal("swapped"), busy: Schema.Union([Schema.Undefined, Schema.Boolean]) }),
  Schema.Struct({ op: Schema.Literal("turn_idle") }),
  Schema.Struct({ op: Schema.Literal("fail"), msg: Schema.Literals(["network", "sha256 mismatch"]) }),
]);

export const UpdaterHistorySchema = Schema.Struct({
  initialVersion: Schema.Literals(["v1", "dev"]),
  ops: Schema.Array(UpdaterOpSchema).check(Schema.isBetweenLength(1, 12)),
});
export type UpdaterHistory = typeof UpdaterHistorySchema.Type;

export const PinnedCaseSchema = Schema.Struct({
  scheme: Schema.Literals(["https", "http", "ftp", "ws"]),
  host: Schema.Literals(["erga.example.com", "github.example.com", "localhost", "127.0.0.1", "[::1]"]),
  port: Schema.Literals(["", ":4400", ":8443"]),
  basePath: Schema.Literals(["", "/", "/org/repo/releases/download/bridge-latest", "/rel///"]),
  query: Schema.Literals(["", "?ref=main#top"]),
  targetPath: Schema.Literals([BRIDGE_LATEST, BRIDGE_BUNDLE, "/custom/asset.txt"]),
  payload: Schema.Literals(["", "bridge-bundle-v1", "hello\nworld"]),
});
export type PinnedCase = typeof PinnedCaseSchema.Type;

export const mkPinned = (over: Partial<PinnedCase>): PinnedCase => ({
  scheme: "https",
  host: "erga.example.com",
  port: "",
  basePath: "",
  query: "",
  targetPath: BRIDGE_BUNDLE,
  payload: "",
  ...over,
});
