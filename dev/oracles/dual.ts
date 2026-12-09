// Dual-target and lockstep differential verification (`real` <-> `toy`).
// Runs the exact same generated history on both named targets and checks that their projected
// public observation traces match unless `differential.allow(plan)` explicitly names a divergence.

import { Arbitrary, Effect } from "effect";
import { encodeData, sameData } from "./data.ts";
import { evaluateOnce, type FailureDetail, type OracleSpec, type RegisteredOracle, registerOracle } from "./core.ts";

function findTargets<H, P, E>(spec: OracleSpec<H, P, E>) {
  const diff = spec.differential!;
  const [nameA, nameB] = diff.against;
  const targetA = spec.targets.find((t) => t.name === nameA);
  const targetB = spec.targets.find((t) => t.name === nameB);
  if (!targetA || !targetB) {
    throw new Error(`Oracle ${spec.id}: differential targets [${nameA}, ${nameB}] not found in targets`);
  }
  return { diff, targetA, targetB };
}

async function compareOnce<H, P, E>(spec: OracleSpec<H, P, E>, history: H, label: string): Promise<FailureDetail | null> {
  const { diff, targetA, targetB } = findTargets(spec);
  const plan = spec.resolve ? spec.resolve(history) : (history as unknown as P);
  if (diff.allow && diff.allow(plan) !== null) return null;

  const [resA, resB] = await Promise.all([evaluateOnce(spec, targetA.drive, history), evaluateOnce(spec, targetB.drive, history)]);

  if (!resA.ok) {
    return {
      ...resA.failure!,
      message: `(${targetA.name} failed on ${label}) ${resA.failure!.message}`,
    };
  }
  if (!resB.ok) {
    return {
      ...resB.failure!,
      message: `(${targetB.name} failed on ${label}) ${resB.failure!.message}`,
    };
  }

  const projA = diff.project ? diff.project(resA.trace, plan) : resA.trace;
  const projB = diff.project ? diff.project(resB.trace, plan) : resB.trace;
  if (sameData(projA, projB)) return null;

  return {
    kind: "violation",
    classKey: `differential:${targetA.name}<->${targetB.name}`,
    law: `${spec.law.id}:differential`,
    checkpoint: "differential",
    message: `projected traces diverged between ${targetA.name} and ${targetB.name} on ${label}\n  ${targetA.name}: ${encodeData(projA)}\n  ${targetB.name}: ${encodeData(projB)}`,
    actual: projA,
    expected: projB,
  };
}

async function compareCampaign<H, P, E>(
  spec: OracleSpec<H, P, E>,
  seed: number,
  runs: number
): Promise<{ failure: FailureDetail; input: H; replay: string } | null> {
  if (!spec.arbitrary) return null;
  let lastFailure: FailureDetail | null = null;
  const res = await Effect.runPromise(
    Arbitrary.checkEffect(
      spec.arbitrary,
      (history) =>
        Effect.promise(async () => {
          const fail = await compareOnce(spec, history, `seed:${seed}`);
          if (!fail) return true;
          lastFailure = fail;
          return false;
        }),
      { runs, seed, size: spec.histories.size, maxShrinks: globalThis.__ergaGapsSilent ? 0 : (spec.histories.maxShrinks ?? 120) }
    )
  );
  if (res._tag === "Passed") return null;
  if (res._tag === "Falsified") {
    return {
      failure: lastFailure ?? {
        kind: "violation",
        classKey: "differential",
        message: Arbitrary.formatCheckFailure(res) ?? "differential failed",
      },
      input: res.shrunkInput,
      replay: res.replay,
    };
  }
  return {
    failure: { kind: "driver-error", classKey: `differential:${res._tag}`, message: Arbitrary.formatCheckFailure(res) ?? res._tag },
    input: undefined as unknown as H,
    replay: "",
  };
}

/** Defines and registers an oracle (with optional dual-target lockstep differential checks). */
export function defineOracle<H, P = H, E = unknown>(spec: OracleSpec<H, P, E>): RegisteredOracle {
  return registerOracle(spec, {
    runFixed: compareOnce,
    runCampaign: compareCampaign,
  });
}
