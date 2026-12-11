// Oracle for what the PersonAgent object passes on when a bridge's socket ends (`worker/objects/person-agent.ts`): a
// close goes to the sessions with its code, an error with none.
// Why it stays: a bridge that restarts for an update closes with BRIDGE_UPDATING, and only that code lets the agent
// pane say "Updating Claude Code connection…" in place of "Disconnected"; without it no deployed pane ever says it
// (the merger's R14 on connection-lost, 2026-12-11). Only this law loads the object itself.
// Survivors: not counted. gaps.ts over the Room oracle did not finish in 580 s on 2026-12-11 (load 11 to 17). This law
// guards only webSocketClose and webSocketError: a fault planted elsewhere in the file survives here by design
// (security.agent-auth-fixes also owns the file). A close that drops its code fails this law (checked by hand).

import { Arbitrary, Schema } from "effect";
import { BRIDGE_UPDATING } from "../../../contracts/bridge/protocol.ts";
import { objectSql } from "../../../tests/helpers/memory-sql.ts";
import { defineOracle, differs, pass } from "../index.ts";
import { installWorkerRuntimeMocks, workerMod } from "./worker-harness.ts";

installWorkerRuntimeMocks();
(globalThis as { WebSocketRequestResponsePair?: unknown }).WebSocketRequestResponsePair ??= class {};

/** How each of a bridge socket's ends comes: a close with its code, or an error. */
const EndsSchema = Schema.Array(Schema.Literals([BRIDGE_UPDATING, 1000, 1006, "error"]));
type Ends = typeof EndsSchema.Type;
type Told = readonly (readonly [string, number | null])[];

interface PersonAgentObject {
  webSocketClose(ws: never, code: number, reason: string): Promise<void>;
  webSocketError(ws: never): Promise<void>;
}

async function run(ends: Ends): Promise<Told> {
  const { PersonAgent } = (await import(workerMod("objects/person-agent.ts"))) as {
    PersonAgent: new (ctx: never, env: never) => PersonAgentObject;
  };
  const sql = objectSql();
  const ctx = {
    setWebSocketAutoResponse() {},
    getWebSockets: () => [],
    storage: { sql: { exec: (q: string, ...p: (string | number | null)[]) => ({ toArray: () => sql.exec(q, ...p) }) } },
  };
  const object = new PersonAgent(ctx as never, {} as never);
  const told: [string, number | null][] = [];
  (object as unknown as { agents: object }).agents = {
    bridgeClosed: async (sockId: string, code?: number) => void told.push([sockId, code ?? null]),
  };
  for (const [i, end] of ends.entries()) {
    const ws = { deserializeAttachment: () => ({ kind: "bridge", sockId: `s${i}`, info: {} }), close() {} };
    if (end == "error") await object.webSocketError(ws as never);
    else await object.webSocketClose(ws as never, end, "");
  }
  return told;
}

defineOracle<Ends, Ends, Told>({
  id: "worker.objects.person-agent-close",
  owns: ["worker/objects/person-agent.ts"],
  law: {
    id: "worker-person-agent-close",
    statement:
      "When a bridge's socket to the PersonAgent object ends, the sessions hear of it once, for that socket: a close with its code (BRIDGE_UPDATING when the bridge restarts for an update), an error with no code.",
    authority: "worker/objects/person-agent.ts",
  },
  arbitrary: Arbitrary.schema(EndsSchema),
  histories: {
    fixedSeeds: [0],
    runs: 10,
    fixed: [{ name: "an-update-close-keeps-its-code", history: [BRIDGE_UPDATING, 1000, "error"] }],
  },
  model: (ends) => ends.map((end, i) => [`s${i}`, end == "error" ? null : end] as const),
  targets: [{ name: "real", kind: "real", drive: async (ends, observe) => observe("told", await run(ends)) }],
  check: (_ends, trace, expected) =>
    differs("worker-person-agent-close", "told", trace.find((o) => o.checkpoint == "told")?.value, expected) ?? pass,
  calibrations: [
    {
      name: "catches-a-close-that-drops-its-code",
      law: "worker-person-agent-close",
      history: "an-update-close-keeps-its-code",
      corrupt: (trace) => trace.map((o) => (o.checkpoint == "told" ? { ...o, value: (o.value as Told).map(([s]) => [s, null]) } : o)),
    },
  ],
});
