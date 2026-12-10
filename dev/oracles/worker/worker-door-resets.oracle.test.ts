// Oracle for a deploy that resets a document's object while a call is on its way (`worker/objects/document-door.ts`,
// callsThrough): the call goes again only if it reads (or is create), through a new door, three tries at most; never
// an overloaded object's. Why it stays: a person's agent got "500 The tool failed: Durable Object reset because its code
// was updated" at a deploy (2026-12-10), and a write that went again could land twice.
// Survivors: document-door.ts `if (!answer.ok)` (an object behind a deploy): worker-objects.oracle.test.ts's door law holds it.

import { Arbitrary, Schema } from "effect";
import { AGAIN, CALLS, type Call, type CallAnswer, callsThrough } from "../../../worker/objects/document-door.ts";
import { defineOracle, differs, pass } from "../index.ts";

const ResetCaseSchema = Schema.Struct({
  callIndex: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: CALLS.length - 1 })),
  // How many times the object fails before it answers; whether it says it is overloaded, or fails with a plain error.
  resets: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 4 })),
  kind: Schema.Literals(["reset", "overloaded", "plain"]),
  // create's answer once it gets through: the id was taken (false), or it made the document (true).
  taken: Schema.Boolean,
});
type ResetCase = typeof ResetCaseSchema.Type;

/** What the caller sees: the answer or the error, how many doors it opened and calls it made, and its pauses. */
interface ResetObs {
  answer: unknown;
  error: string | null;
  opened: number;
  calls: number;
  pauses: number[];
}

// The reads that may go again, and create (which makes nothing twice). Every other call is a write that could land twice.
const READS_AND_CREATE = ["create", "paths", "index", "snapshot", "diskPath", "versionsState", "currentFiles", "tree", "fileList"];

function resetModel(c: ResetCase): ResetObs {
  const op = CALLS[c.callIndex]!;
  const again = READS_AND_CREATE.includes(op) && c.kind == "reset";
  const fails = again ? Math.min(c.resets, 3) : Math.min(c.resets, 1);
  const pauses = Array.from({ length: again ? Math.min(c.resets, 2) : 0 }, (_, i) => 100 * (i + 1));
  if (c.resets == 0 || (again && c.resets < 3)) {
    const value = op == "create" ? (c.resets > 0 ? true : !c.taken) : op;
    return { answer: value, error: null, opened: fails + 1, calls: fails + 1, pauses };
  }
  return { answer: null, error: c.kind, opened: fails, calls: fails, pauses };
}

async function runResets(c: ResetCase): Promise<ResetObs> {
  const op = CALLS[c.callIndex]! as Call;
  let left = c.resets;
  let calls = 0;
  let opened = 0;
  const pauses: number[] = [];
  const open = () => {
    opened++;
    return {
      call: async (o: string): Promise<CallAnswer> => {
        calls++;
        if (left-- > 0)
          throw Object.assign(
            new Error(c.kind),
            c.kind == "plain" ? {} : { retryable: true, ...(c.kind == "overloaded" ? { overloaded: true } : {}) }
          );
        // A create that a reset interrupted had made its document: the id is taken now.
        return { ok: true, value: o == "create" ? c.resets == 0 && !c.taken : o };
      },
    };
  };
  const stub = callsThrough(
    open,
    (o) => new Error(`behind:${o}`),
    async (ms) => void pauses.push(ms)
  );
  try {
    return { answer: await stub[op](), error: null, opened, calls, pauses };
  } catch (e) {
    return { answer: null, error: e instanceof Error ? e.message : String(e), opened, calls, pauses };
  }
}

const resetFixedCases: readonly { name: string; enters: string[]; history: ResetCase }[] = [
  { name: "reset-create-made-once", enters: ["reset:again"], history: { callIndex: 0, resets: 1, kind: "reset", taken: false } },
  { name: "reset-read-twice", enters: ["reset:again"], history: { callIndex: 4, resets: 2, kind: "reset", taken: false } },
  { name: "reset-read-gives-up", enters: ["reset:fails"], history: { callIndex: 14, resets: 4, kind: "reset", taken: false } },
  { name: "reset-write-fails", enters: ["reset:fails"], history: { callIndex: 3, resets: 1, kind: "reset", taken: false } },
  { name: "reset-overloaded-fails", enters: ["reset:fails"], history: { callIndex: 5, resets: 1, kind: "overloaded", taken: false } },
  { name: "reset-create-taken", enters: ["reset:again"], history: { callIndex: 0, resets: 0, kind: "plain", taken: true } },
];

defineOracle({
  id: "worker.objects.door-resets",
  owns: ["worker/objects/document-door.ts", "worker/objects/document-stub.ts"],
  law: {
    id: "worker-objects-door-resets-again",
    statement:
      "A call that fails with a reset (retryable, not overloaded) goes again through a new door after 100 ms, then 200 ms, three tries at most, only if it reads or is create; create's false after a reset is true (its own document); a write, an overloaded object or a plain error fails at once.",
    authority: "worker/objects/document-door.ts",
  },
  arbitrary: Arbitrary.schema(ResetCaseSchema),
  histories: { fixedSeeds: [5602], runs: 48, fixed: resetFixedCases },
  states: ["reset:again", "reset:fails"],
  model: resetModel,
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h, observe) => {
        const obs = await runResets(h);
        observe("reach", obs.error == null ? "reset:again" : "reset:fails");
        observe("reset", { ...obs, again: AGAIN.length == READS_AND_CREATE.length });
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "reset")?.value;
    return differs("worker-objects-door-resets-again", "reset", actual, { ...expected, again: true }) ?? pass;
  },
  calibrations: [
    {
      name: "door-retries-a-write-caught",
      law: "worker-objects-door-resets-again",
      history: "reset-write-fails",
      corrupt: (trace) => trace.map((o) => (o.checkpoint == "reset" ? { ...o, value: { ...(o.value as ResetObs), calls: 2 } } : o)),
    },
  ],
});
