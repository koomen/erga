// Core oracle runner on Effect 4.1 (`effect/Arbitrary`) and `bun:test`.
// Separates law, histories, observation-only driver, pure model, and check; adds law-latch shrinking,
// reach tracking, calibrations, determinism checks, and a programmatic reproducible runner for `gaps.ts`.

import { describe, test } from "bun:test";
import { Arbitrary, Effect } from "effect";
import { assertObservationData, encodeData, OracleDataError, sameData } from "./data.ts";

export interface Law {
  readonly id: string;
  readonly statement: string;
  readonly authority: string;
  readonly limits?: readonly string[];
}

export interface Observation {
  readonly checkpoint: string;
  readonly value: unknown;
}

export type Verdict =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly law: string;
      readonly checkpoint: string;
      readonly difference: string;
      readonly actual?: unknown;
      readonly expected?: unknown;
      readonly cause?: unknown;
    };

export const pass: Verdict = { ok: true };

export function violation(
  law: string,
  checkpoint: string,
  difference: string,
  values?: { readonly actual: unknown; readonly expected: unknown },
  cause?: unknown
): Verdict {
  return {
    ok: false,
    law,
    checkpoint,
    difference,
    ...(values ? { actual: values.actual, expected: values.expected } : {}),
    ...(cause !== undefined ? { cause } : {}),
  };
}

/** Exact data comparison: returns a violation when `actual` and `expected` differ, else `undefined` for chaining (`??`). */
export function differs(
  law: string,
  checkpoint: string,
  actual: unknown,
  expected: unknown,
  difference = "observed value differs from expected value"
): Verdict | undefined {
  return sameData(actual, expected) ? undefined : violation(law, checkpoint, difference, { actual, expected });
}

export type DriveResult = void | Promise<void> | Effect.Effect<void, unknown>;

export interface OracleTarget<P> {
  readonly name: string;
  readonly kind: "real" | "toy" | "adapter" | "diagram";
  drive(plan: P, observe: (checkpoint: string, value: unknown) => void): DriveResult;
}

export interface ConstructedHistory<H> {
  readonly name: string;
  readonly enters: readonly string[];
  readonly bases?: number;
  readonly build: (base: H, seed: number) => H;
}

export interface FixedHistory<H> {
  readonly name: string;
  readonly history: H;
  readonly enters?: readonly string[];
}

export interface EnumeratedHistory<H> {
  readonly name: string;
  readonly history: H;
}

export interface Calibration<P> {
  readonly name: string;
  readonly law: string;
  readonly difference?: string | RegExp;
  /** Name of a fixed, constructed, or enumerated history to calibrate on. */
  readonly history: string;
  /** Target name (defaults to the first target). */
  readonly target?: string;
  readonly corrupt?: (trace: Observation[], plan: P) => Observation[] | undefined;
  readonly driver?: OracleTarget<P>["drive"];
}

export interface DifferentialSpec<P> {
  readonly against: readonly [string, string];
  readonly project?: (trace: readonly Observation[], plan: P) => unknown;
  /** Return a non-null reason string to allow an intentional abstraction divergence for `plan`. */
  readonly allow?: (plan: P) => string | null;
}

export interface OracleSpec<H, P = H, E = unknown> {
  readonly id: string;
  readonly law: Law;
  /** Owned production source paths (repo-relative) so `gaps.ts --oracle <file>` can auto-discover targets. */
  readonly owns?: readonly string[];
  /** Target names or kinds expected to fail with a law violation (for executable findings kept in one green suite). */
  readonly expectFailureOn?: readonly string[];
  readonly arbitrary?: Arbitrary.Arbitrary<H>;
  readonly resolve?: (history: H) => P;
  readonly histories: {
    readonly fixedSeeds?: readonly number[];
    readonly runs?: number;
    readonly size?: number;
    readonly maxShrinks?: number;
    readonly random?: boolean;
    readonly constructed?: readonly ConstructedHistory<H>[];
    readonly fixed?: readonly FixedHistory<H>[];
    readonly enumerated?: readonly EnumeratedHistory<H>[];
  };
  /** Required states that must be entered by declared constructed/fixed/enumerated histories. */
  readonly states?: readonly string[];
  /** Optional states that are counted without gating. */
  readonly measured?: readonly string[];
  readonly model: (plan: P, trace: readonly Observation[]) => E;
  /** Optional model-side reach extraction; defaults to `observe("reach", state)` values. */
  readonly reached?: (plan: P, trace: readonly Observation[], expected: E) => Iterable<string>;
  readonly targets: readonly OracleTarget<P>[];
  readonly check: (plan: P, trace: readonly Observation[], expected: E) => Verdict;
  readonly differential?: DifferentialSpec<P>;
  readonly calibrations?: readonly Calibration<P>[];
  readonly determinism?: boolean;
}

export type RouteKind =
  | "fixed-history"
  | "enumerated"
  | "constructed"
  | "fixed-seed"
  | "random-seed"
  | "differential"
  | "calibration"
  | "determinism";

export interface FailureDetail {
  readonly kind: "violation" | "driver-error" | "missed-reach" | "undeclared-reach" | "model-error" | "check-error" | "data-error";
  readonly classKey: string;
  readonly law?: string;
  readonly checkpoint?: string;
  readonly message: string;
  readonly actual?: unknown;
  readonly expected?: unknown;
  readonly cause?: unknown;
}

export interface EvalOutcome {
  readonly ok: boolean;
  readonly trace: Observation[];
  readonly reached: Set<string>;
  readonly failure?: FailureDetail;
}

export class OracleViolationError extends Error {
  override name = "OracleViolationError";
  constructor(
    message: string,
    readonly detail?: FailureDetail
  ) {
    super(message);
  }
}

export interface ProgrammaticResult {
  readonly ok: boolean;
  readonly oracleId: string;
  readonly target: string;
  readonly route: RouteKind;
  readonly unit: string;
  readonly failure?: FailureDetail;
}

export interface ReproCase {
  readonly oracleId: string;
  readonly target: string;
  readonly route: RouteKind;
  readonly unit: string;
  run(): Promise<FailureDetail | null>;
}

export interface RegisteredOracle {
  readonly id: string;
  readonly law: Law;
  readonly owns: readonly string[];
  readonly targets: readonly string[];
  runReproducible(targetFilter?: string): Promise<ProgrammaticResult>;
  runRandom(targetFilter?: string): Promise<ProgrammaticResult>;
  buildReproCases(targetFilter?: string): Promise<ReproCase[]>;
}

declare global {
  var __ergaOracles: RegisteredOracle[] | undefined;
  var __ergaGapsSilent: boolean | undefined;
}

export function getRegisteredOracles(): readonly RegisteredOracle[] {
  return globalThis.__ergaOracles ?? [];
}

export function clearRegisteredOracles(): void {
  globalThis.__ergaOracles = [];
}

async function runDrive<P>(drive: OracleTarget<P>["drive"], plan: P, observe: (checkpoint: string, value: unknown) => void): Promise<void> {
  const res = drive(plan, observe);
  if (res === undefined) return;
  if (Effect.isEffect(res)) {
    await Effect.runPromise(res as Effect.Effect<void, unknown, never>);
    return;
  }
  await res;
}

function allowedStatesOf<H, P, E>(spec: OracleSpec<H, P, E>): Set<string> | null {
  if (!spec.states && !spec.measured) return null;
  return new Set([...(spec.states ?? []), ...(spec.measured ?? [])]);
}

function resolvePlan<H, P, E>(spec: OracleSpec<H, P, E>, history: H): P {
  return spec.resolve ? spec.resolve(history) : (history as unknown as P);
}

/** Runs one history through one target driver, then evaluates model + check (even on partial traces if the driver threw). */
export async function evaluateOnce<H, P, E>(
  spec: OracleSpec<H, P, E>,
  targetDrive: OracleTarget<P>["drive"],
  history: H,
  requiredReach?: readonly string[],
  corrupt?: (trace: Observation[], plan: P) => Observation[] | undefined
): Promise<EvalOutcome> {
  const plan = resolvePlan(spec, history);
  const trace: Observation[] = [];
  let driverError: unknown;
  let dataError: OracleDataError | undefined;

  const observe = (checkpoint: string, value: unknown) => {
    const idx = trace.length;
    try {
      assertObservationData(value, `observation ${idx} (${JSON.stringify(checkpoint)})`);
    } catch (err) {
      if (err instanceof OracleDataError) {
        dataError = err;
        throw err;
      }
      throw err;
    }
    trace.push({ checkpoint, value });
  };

  try {
    await runDrive(targetDrive, plan, observe);
  } catch (err) {
    if (!dataError) driverError = err;
  }

  if (dataError) {
    return {
      ok: false,
      trace,
      reached: new Set(),
      failure: {
        kind: "data-error",
        classKey: "data-error",
        message: dataError.message,
        cause: dataError,
      },
    };
  }

  let effectiveTrace = trace;
  if (corrupt) {
    const copy = trace.map((o) => ({ checkpoint: o.checkpoint, value: o.value }));
    const mutated = corrupt(copy, plan);
    if (mutated !== undefined) effectiveTrace = mutated;
    else effectiveTrace = copy;
  }

  let expected: E;
  try {
    expected = spec.model(plan, effectiveTrace);
  } catch (err) {
    return {
      ok: false,
      trace: effectiveTrace,
      reached: new Set(),
      failure: {
        kind: "model-error",
        classKey: "model-error",
        message: `model threw: ${err instanceof Error ? err.message : String(err)}`,
        cause: err,
      },
    };
  }

  // (A check that throws is its law's failure: bun fails the test on the throw, and the fault tool names the law.)
  let verdict: ReturnType<typeof spec.check>;
  try {
    verdict = spec.check(plan, effectiveTrace, expected);
  } catch (err) {
    const message = `check threw: ${err instanceof Error ? err.message : String(err)}`;
    return {
      ok: false,
      trace: effectiveTrace,
      reached: new Set(),
      failure: { kind: "check-error", classKey: "check-error", law: spec.law.id, message, cause: err },
    };
  }
  if (!verdict.ok) {
    const cause = verdict.cause !== undefined ? verdict.cause : driverError;
    return {
      ok: false,
      trace: effectiveTrace,
      reached: new Set(),
      failure: {
        kind: "violation",
        classKey: `violation:${verdict.law}`,
        law: verdict.law,
        checkpoint: verdict.checkpoint,
        message: `[${verdict.law} @ ${verdict.checkpoint}] ${verdict.difference}`,
        actual: verdict.actual,
        expected: verdict.expected,
        cause,
      },
    };
  }

  if (driverError !== undefined) {
    return {
      ok: false,
      trace: effectiveTrace,
      reached: new Set(),
      failure: {
        kind: "driver-error",
        classKey: "driver-error",
        message: `driver threw: ${driverError instanceof Error ? driverError.message : String(driverError)}`,
        cause: driverError,
      },
    };
  }

  const reached = new Set<string>();
  if (spec.reached) {
    for (const s of spec.reached(plan, effectiveTrace, expected)) reached.add(s);
  } else {
    for (const obs of effectiveTrace) {
      if (obs.checkpoint === "reach" && typeof obs.value === "string") reached.add(obs.value);
    }
  }

  const allowed = allowedStatesOf(spec);
  if (allowed) {
    for (const s of reached) {
      if (!allowed.has(s)) {
        return {
          ok: false,
          trace: effectiveTrace,
          reached,
          failure: {
            kind: "undeclared-reach",
            classKey: `undeclared-reach:${s}`,
            message: `undeclared reach state ${JSON.stringify(s)} (declare in states or measured)`,
          },
        };
      }
    }
  }

  if (requiredReach && requiredReach.length > 0) {
    for (const req of requiredReach) {
      if (!reached.has(req)) {
        return {
          ok: false,
          trace: effectiveTrace,
          reached,
          failure: {
            kind: "missed-reach",
            classKey: `missed-reach:${req}`,
            message: `required reach state ${JSON.stringify(req)} was not entered (entered: ${[...reached].join(", ") || "none"})`,
          },
        };
      }
    }
  }

  return { ok: true, trace: effectiveTrace, reached };
}

function formatFailureMessage<H, P, E>(
  spec: OracleSpec<H, P, E>,
  targetName: string,
  unit: string,
  failure: FailureDetail,
  input?: unknown,
  replay?: string
): string {
  const lines = [
    `Oracle ${spec.id} (${targetName} :: ${unit}) failed`,
    `Law: ${spec.law.id} — ${spec.law.statement}`,
    `Authority: ${spec.law.authority}`,
    `Reason: ${failure.message}`,
  ];
  if (failure.actual !== undefined || failure.expected !== undefined) {
    lines.push(`Actual:   ${safeFormat(failure.actual)}`);
    lines.push(`Expected: ${safeFormat(failure.expected)}`);
  }
  if (input !== undefined) {
    lines.push(`Input:    ${safeFormat(input)}`);
  }
  if (replay) {
    const replayTarget = targetName.includes("<->") ? "all" : targetName;
    lines.push(
      `Replay:   ORACLE_REPLAY=${JSON.stringify(replay)} ORACLE_ID=${JSON.stringify(spec.id)} ORACLE_TARGET=${JSON.stringify(replayTarget)} bun test <oracle-file>`
    );
  }
  if (failure.cause) {
    lines.push(`Cause:    ${failure.cause instanceof Error ? (failure.cause.stack ?? failure.cause.message) : String(failure.cause)}`);
  }
  return lines.join("\n");
}

function safeFormat(value: unknown): string {
  try {
    return encodeData(value, { canonicalKeyOrder: false });
  } catch {
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
}

function scaledRuns(base?: number): number {
  const env = Number(process.env.ORACLE_RUNS);
  if (Number.isFinite(env) && env > 0) return Math.floor(env);
  return base ?? 40;
}

/** Runs an Effect 4 `Arbitrary.checkEffect` campaign with law-latch shrinking so shrinking never drifts across laws. */
export async function runCampaign<H, P, E>(
  spec: OracleSpec<H, P, E>,
  target: OracleTarget<P>,
  opts: { seed?: number; replay?: string; runs?: number; maxShrinks?: number; unit: string }
): Promise<{ ok: true } | { ok: false; failure: FailureDetail; shrunkInput: H; replay: string }> {
  if (!spec.arbitrary) throw new Error(`Oracle ${spec.id} has no arbitrary for campaign ${opts.unit}`);
  let latchedClass: string | null = null;
  let lastLatchedFailure: FailureDetail | null = null;
  const maxShrinks = opts.maxShrinks ?? (globalThis.__ergaGapsSilent ? 0 : (spec.histories.maxShrinks ?? 200));

  const checkRes = await Effect.runPromise(
    Arbitrary.checkEffect(
      spec.arbitrary,
      (history) =>
        Effect.promise(async () => {
          const outcome = await evaluateOnce(spec, target.drive, history);
          if (outcome.ok) return true;
          const fail = outcome.failure!;
          if (latchedClass === null) {
            latchedClass = fail.classKey;
            lastLatchedFailure = fail;
            return false;
          }
          // Preserve failure class during shrinking: a smaller input that fails for a different law counts as passing.
          if (fail.classKey !== latchedClass) return true;
          lastLatchedFailure = fail;
          return false;
        }),
      opts.replay
        ? { replay: opts.replay }
        : {
            runs: opts.runs ?? scaledRuns(spec.histories.runs),
            size: spec.histories.size,
            maxShrinks,
            ...(opts.seed !== undefined ? { seed: opts.seed } : {}),
          }
    )
  );

  if (checkRes._tag === "Passed") return { ok: true };
  // Effect 4 returns ReplayMismatch("PropertyPassed") when a previously failing counterexample now passes.
  if (checkRes._tag === "ReplayMismatch" && checkRes.reason === "PropertyPassed") return { ok: true };
  if (checkRes._tag === "Falsified") {
    const failure: FailureDetail = lastLatchedFailure ?? {
      kind: "violation",
      classKey: "violation:unknown",
      message: Arbitrary.formatCheckFailure(checkRes) ?? "property falsified",
    };
    return { ok: false, failure, shrunkInput: checkRes.shrunkInput, replay: checkRes.replay };
  }
  const msg = Arbitrary.formatCheckFailure(checkRes) ?? `check ended with ${checkRes._tag}`;
  return {
    ok: false,
    failure: { kind: "driver-error", classKey: `check:${checkRes._tag}`, message: msg },
    shrunkInput: undefined as unknown as H,
    replay: "",
  };
}

export async function sampleConstructedBases<H>(
  arb: Arbitrary.Arbitrary<H>,
  count: number,
  seed: number,
  size?: number
): Promise<readonly H[]> {
  return Effect.runPromise(Arbitrary.sampleEffect(arb, { count, seed, ...(size !== undefined ? { size } : {}) }));
}

async function sampleCampaignHistories<H>(
  arb: Arbitrary.Arbitrary<H>,
  opts: { seed: number; runs: number; size?: number }
): Promise<H[] | null> {
  const out: H[] = [];
  const res = await Effect.runPromise(
    Arbitrary.checkEffect(
      arb,
      (history) =>
        Effect.sync(() => {
          out.push(history);
          return true;
        }),
      { runs: opts.runs, seed: opts.seed, size: opts.size, maxShrinks: 0 }
    )
  );
  return res._tag === "Passed" ? out : null;
}

function clonerOf<H>(h: H): () => H {
  try {
    structuredClone(h);
    return () => structuredClone(h);
  } catch {
    return () => h;
  }
}

export function selectTargets<P>(targets: readonly OracleTarget<P>[], filter?: string): readonly OracleTarget<P>[] {
  const f = (filter ?? process.env.ORACLE_TARGET ?? "all").trim();
  if (!f || f === "all") return targets;
  if (f === "real" || f === "toy" || f === "adapter" || f === "diagram") return targets.filter((t) => t.kind === f);
  return targets.filter((t) => t.name === f);
}

/** Validates oracle structure and registers `bun:test` units plus programmatic runners for `gaps.ts`. */
export function registerOracle<H, P = H, E = unknown>(
  spec: OracleSpec<H, P, E>,
  differentialRunner?: {
    runFixed: (spec: OracleSpec<H, P, E>, history: H, label: string) => Promise<FailureDetail | null>;
    runCampaign: (
      spec: OracleSpec<H, P, E>,
      seed: number,
      runs: number
    ) => Promise<{ failure: FailureDetail; input: H; replay: string } | null>;
  }
): RegisteredOracle {
  if (!spec.targets.length) throw new Error(`Oracle ${spec.id}: targets must be non-empty`);
  const targetNames = new Set(spec.targets.map((t) => t.name));
  if (targetNames.size !== spec.targets.length) throw new Error(`Oracle ${spec.id}: duplicate target names`);

  const fixedMap = new Map<string, FixedHistory<H>>();
  for (const f of spec.histories.fixed ?? []) {
    if (fixedMap.has(f.name)) throw new Error(`Oracle ${spec.id}: duplicate fixed history ${f.name}`);
    fixedMap.set(f.name, f);
  }
  const constructedMap = new Map<string, { item: ConstructedHistory<H>; index: number }>();
  for (let i = 0; i < (spec.histories.constructed ?? []).length; i++) {
    const c = spec.histories.constructed![i]!;
    if (constructedMap.has(c.name) || fixedMap.has(c.name)) throw new Error(`Oracle ${spec.id}: duplicate history name ${c.name}`);
    constructedMap.set(c.name, { item: c, index: i });
  }
  const enumeratedMap = new Map<string, EnumeratedHistory<H>>();
  for (const e of spec.histories.enumerated ?? []) {
    if (enumeratedMap.has(e.name)) throw new Error(`Oracle ${spec.id}: duplicate enumerated history ${e.name}`);
    enumeratedMap.set(e.name, e);
  }

  // Verify every required state in `spec.states` is covered by at least one constructed/fixed history (or enumerated mode).
  if (spec.states && spec.states.length > 0 && !(spec.histories.enumerated && spec.histories.enumerated.length > 0)) {
    const promised = new Set<string>();
    for (const c of spec.histories.constructed ?? []) for (const s of c.enters) promised.add(s);
    for (const f of spec.histories.fixed ?? []) for (const s of f.enters ?? []) promised.add(s);
    for (const s of spec.states) {
      if (!promised.has(s)) {
        throw new Error(
          `Oracle ${spec.id}: required state ${JSON.stringify(s)} has no constructed or fixed history declaring it in enters`
        );
      }
    }
  }

  async function resolveHistoryByName(name: string): Promise<{ history: H; enters?: readonly string[] }> {
    const fixed = fixedMap.get(name);
    if (fixed) return { history: fixed.history, enters: fixed.enters };
    const enumItem = enumeratedMap.get(name);
    if (enumItem) return { history: enumItem.history };
    const con = constructedMap.get(name);
    if (con) {
      if (!spec.arbitrary) throw new Error(`Oracle ${spec.id}: constructed history ${name} requires arbitrary`);
      const baseSeed = (spec.histories.fixedSeeds?.[0] ?? 0) + 1000 + con.index;
      const bases = await sampleConstructedBases(spec.arbitrary, 1, baseSeed, spec.histories.size);
      return { history: con.item.build(bases[0]!, baseSeed), enters: con.item.enters };
    }
    throw new Error(`Oracle ${spec.id}: calibration references unknown history ${JSON.stringify(name)}`);
  }

  const runReproducible = async (targetFilter?: string): Promise<ProgrammaticResult> => {
    const targets = selectTargets(spec.targets, targetFilter);
    const fixedSeeds = spec.histories.fixedSeeds ?? (spec.arbitrary ? [0, 1] : []);

    for (const target of targets) {
      for (const f of spec.histories.fixed ?? []) {
        const res = await evaluateOnce(spec, target.drive, f.history, f.enters);
        if (!res.ok)
          return { ok: false, oracleId: spec.id, target: target.name, route: "fixed-history", unit: f.name, failure: res.failure };
      }

      if (spec.histories.enumerated && spec.histories.enumerated.length > 0) {
        const allReached = new Set<string>();
        for (const e of spec.histories.enumerated) {
          const res = await evaluateOnce(spec, target.drive, e.history);
          if (!res.ok)
            return { ok: false, oracleId: spec.id, target: target.name, route: "enumerated", unit: e.name, failure: res.failure };
          for (const s of res.reached) allReached.add(s);
        }
        for (const req of spec.states ?? []) {
          if (!allReached.has(req)) {
            return {
              ok: false,
              oracleId: spec.id,
              target: target.name,
              route: "enumerated",
              unit: "reach",
              failure: {
                kind: "missed-reach",
                classKey: `missed-reach:${req}`,
                message: `enumerated histories never entered ${JSON.stringify(req)}`,
              },
            };
          }
        }
      }

      if (spec.arbitrary) {
        for (let idx = 0; idx < (spec.histories.constructed ?? []).length; idx++) {
          const c = spec.histories.constructed![idx]!;
          const baseCount = c.bases ?? (c.build.length === 0 ? 1 : 3);
          const seed = (fixedSeeds[0] ?? 0) + 1000 + idx;
          const bases = await sampleConstructedBases(spec.arbitrary, baseCount, seed, spec.histories.size);
          for (let b = 0; b < bases.length; b++) {
            const h = c.build(bases[b]!, seed + b);
            const res = await evaluateOnce(spec, target.drive, h, c.enters);
            if (!res.ok) {
              return {
                ok: false,
                oracleId: spec.id,
                target: target.name,
                route: "constructed",
                unit: `${c.name}#${b}`,
                failure: res.failure,
              };
            }
          }
        }

        for (const seed of fixedSeeds) {
          const res = await runCampaign(spec, target, { seed, unit: `fixed seed ${seed}` });
          if (!res.ok) {
            return {
              ok: false,
              oracleId: spec.id,
              target: target.name,
              route: "fixed-seed",
              unit: `fixed seed ${seed}`,
              failure: res.failure,
            };
          }
        }
      }
    }

    if (spec.differential && differentialRunner) {
      const [a, b] = spec.differential.against;
      const activeNames = new Set(targets.map((t) => t.name));
      if (activeNames.has(a) && activeNames.has(b)) {
        for (const f of spec.histories.fixed ?? []) {
          const fail = await differentialRunner.runFixed(spec, f.history, `fixed:${f.name}`);
          if (fail)
            return { ok: false, oracleId: spec.id, target: `${a}<->${b}`, route: "differential", unit: `fixed:${f.name}`, failure: fail };
        }
        if (spec.arbitrary) {
          for (let idx = 0; idx < (spec.histories.constructed ?? []).length; idx++) {
            const c = spec.histories.constructed![idx]!;
            const baseCount = c.bases ?? (c.build.length === 0 ? 1 : 3);
            const seed = (fixedSeeds[0] ?? 0) + 1000 + idx;
            const bases = await sampleConstructedBases(spec.arbitrary, baseCount, seed, spec.histories.size);
            for (let bIdx = 0; bIdx < bases.length; bIdx++) {
              const h = c.build(bases[bIdx]!, seed + bIdx);
              const fail = await differentialRunner.runFixed(spec, h, `constructed:${c.name}#${bIdx}`);
              if (fail) {
                return {
                  ok: false,
                  oracleId: spec.id,
                  target: `${a}<->${b}`,
                  route: "differential",
                  unit: `constructed:${c.name}#${bIdx}`,
                  failure: fail,
                };
              }
            }
          }
          const seed = fixedSeeds[0] ?? 0;
          const fail = await differentialRunner.runCampaign(spec, seed, Math.min(20, scaledRuns(spec.histories.runs)));
          if (fail)
            return {
              ok: false,
              oracleId: spec.id,
              target: `${a}<->${b}`,
              route: "differential",
              unit: `seed:${seed}`,
              failure: fail.failure,
            };
        }
      }
    }

    return { ok: true, oracleId: spec.id, target: targets.map((t) => t.name).join(","), route: "fixed-seed", unit: "all" };
  };

  const runRandom = async (targetFilter?: string): Promise<ProgrammaticResult> => {
    if (!spec.arbitrary || spec.histories.random === false) {
      return { ok: true, oracleId: spec.id, target: "none", route: "random-seed", unit: "skipped" };
    }
    const targets = selectTargets(spec.targets, targetFilter);
    for (const target of targets) {
      const res = await runCampaign(spec, target, { unit: "random seed" });
      if (!res.ok)
        return { ok: false, oracleId: spec.id, target: target.name, route: "random-seed", unit: "random seed", failure: res.failure };
    }
    return { ok: true, oracleId: spec.id, target: targets.map((t) => t.name).join(","), route: "random-seed", unit: "random seed" };
  };

  const buildReproCases = async (targetFilter?: string): Promise<ReproCase[]> => {
    const targets = selectTargets(spec.targets, targetFilter);
    const fixedSeeds = spec.histories.fixedSeeds ?? (spec.arbitrary ? [0, 1] : []);
    const cases: ReproCase[] = [];

    const constructedCache: { name: string; enters: readonly string[]; histories: (() => H)[] }[] = [];
    if (spec.arbitrary) {
      for (let idx = 0; idx < (spec.histories.constructed ?? []).length; idx++) {
        const c = spec.histories.constructed![idx]!;
        const baseCount = c.bases ?? (c.build.length === 0 ? 1 : 3);
        const seed = (fixedSeeds[0] ?? 0) + 1000 + idx;
        const bases = await sampleConstructedBases(spec.arbitrary, baseCount, seed, spec.histories.size);
        constructedCache.push({
          name: c.name,
          enters: c.enters,
          histories: bases.map((base, b) => clonerOf(c.build(base, seed + b))),
        });
      }
    }

    const seedHistories = new Map<number, (() => H)[]>();
    if (spec.arbitrary) {
      const runs = scaledRuns(spec.histories.runs);
      for (const seed of fixedSeeds) {
        const sampled = (await sampleCampaignHistories(spec.arbitrary, { seed, runs, size: spec.histories.size })) ?? [];
        seedHistories.set(seed, sampled.map(clonerOf));
      }
    }

    for (const target of targets) {
      for (const f of spec.histories.fixed ?? []) {
        cases.push({
          oracleId: spec.id,
          target: target.name,
          route: "fixed-history",
          unit: f.name,
          run: async () => {
            const res = await evaluateOnce(spec, target.drive, f.history, f.enters);
            return res.ok ? null : res.failure!;
          },
        });
      }

      if (spec.histories.enumerated && spec.histories.enumerated.length > 0) {
        const items = spec.histories.enumerated;
        cases.push({
          oracleId: spec.id,
          target: target.name,
          route: "enumerated",
          unit: "enumerated",
          run: async () => {
            const allReached = new Set<string>();
            for (const e of items) {
              const res = await evaluateOnce(spec, target.drive, e.history);
              if (!res.ok) return res.failure!;
              for (const s of res.reached) allReached.add(s);
            }
            for (const req of spec.states ?? []) {
              if (!allReached.has(req)) {
                return {
                  kind: "missed-reach",
                  classKey: `missed-reach:${req}`,
                  message: `enumerated histories never entered ${JSON.stringify(req)}`,
                };
              }
            }
            return null;
          },
        });
      }

      for (const c of constructedCache) {
        for (let b = 0; b < c.histories.length; b++) {
          const next = c.histories[b]!;
          cases.push({
            oracleId: spec.id,
            target: target.name,
            route: "constructed",
            unit: `${c.name}#${b}`,
            run: async () => {
              const res = await evaluateOnce(spec, target.drive, next(), c.enters);
              return res.ok ? null : res.failure!;
            },
          });
        }
      }

      for (const seed of fixedSeeds) {
        const list = seedHistories.get(seed) ?? [];
        for (let k = 0; k < list.length; k++) {
          const next = list[k]!;
          cases.push({
            oracleId: spec.id,
            target: target.name,
            route: "fixed-seed",
            unit: `fixed seed ${seed}#${k}`,
            run: async () => {
              const res = await evaluateOnce(spec, target.drive, next());
              return res.ok ? null : res.failure!;
            },
          });
        }
      }
    }

    if (spec.differential && differentialRunner) {
      const [a, b] = spec.differential.against;
      const activeNames = new Set(targets.map((t) => t.name));
      if (activeNames.has(a) && activeNames.has(b)) {
        const pair = `${a}<->${b}`;
        for (const f of spec.histories.fixed ?? []) {
          cases.push({
            oracleId: spec.id,
            target: pair,
            route: "differential",
            unit: `fixed:${f.name}`,
            run: () => differentialRunner.runFixed(spec, f.history, `fixed:${f.name}`),
          });
        }
        for (const c of constructedCache) {
          for (let bIdx = 0; bIdx < c.histories.length; bIdx++) {
            const next = c.histories[bIdx]!;
            cases.push({
              oracleId: spec.id,
              target: pair,
              route: "differential",
              unit: `constructed:${c.name}#${bIdx}`,
              run: () => differentialRunner.runFixed(spec, next(), `constructed:${c.name}#${bIdx}`),
            });
          }
        }
        if (spec.arbitrary) {
          const seed = fixedSeeds[0] ?? 0;
          const diffRuns = Math.min(20, scaledRuns(spec.histories.runs));
          const diffList =
            seedHistories.get(seed)?.slice(0, diffRuns) ??
            ((await sampleCampaignHistories(spec.arbitrary, { seed, runs: diffRuns, size: spec.histories.size })) ?? []).map(clonerOf);
          for (let k = 0; k < diffList.length; k++) {
            const next = diffList[k]!;
            cases.push({
              oracleId: spec.id,
              target: pair,
              route: "differential",
              unit: `seed:${seed}#${k}`,
              run: () => differentialRunner.runFixed(spec, next(), `seed:${seed}`),
            });
          }
        }
      }
    }

    return cases;
  };

  const registered: RegisteredOracle = {
    id: spec.id,
    law: spec.law,
    owns: spec.owns ?? [],
    targets: spec.targets.map((t) => t.name),
    runReproducible,
    runRandom,
    buildReproCases,
  };

  if (!globalThis.__ergaOracles) globalThis.__ergaOracles = [];
  globalThis.__ergaOracles.push(registered);

  if (globalThis.__ergaGapsSilent) return registered;

  // Replay mode: run ONLY the targeted oracle & target with Effect 4's exact replay token.
  const replayToken = process.env.ORACLE_REPLAY;
  const replayOracleId = process.env.ORACLE_ID;
  if (replayToken) {
    if (replayOracleId && replayOracleId !== spec.id) return registered;
    const targets = selectTargets(spec.targets);
    describe(spec.id, () => {
      for (const target of targets) {
        test(`[${target.name}] replay`, async () => {
          const res = await runCampaign(spec, target, { replay: replayToken, unit: "replay" });
          if (!res.ok) {
            throw new OracleViolationError(
              formatFailureMessage(spec, target.name, "replay", res.failure, res.shrunkInput, res.replay),
              res.failure
            );
          }
        });
      }
    });
    return registered;
  }

  const targets = selectTargets(spec.targets);
  const fixedSeeds = spec.histories.fixedSeeds ?? (spec.arbitrary ? [0, 1] : []);
  const expectFailSet = new Set(spec.expectFailureOn ?? []);
  const expectsFailure = (t: OracleTarget<P>) => expectFailSet.has(t.name) || expectFailSet.has(t.kind);

  // Memoize resolved deterministic histories and passing traces across targets/differential within one bun:test run.
  const conBasesMemo = new Map<number, readonly (() => H)[]>();
  const getConstructed = async (idx: number): Promise<readonly (() => H)[]> => {
    const c = spec.histories.constructed![idx]!;
    const seed = (fixedSeeds[0] ?? 0) + 1000 + idx;
    let bases = conBasesMemo.get(idx);
    if (!bases) {
      const baseCount = c.bases ?? (c.build.length === 0 ? 1 : 3);
      bases = (await sampleConstructedBases(spec.arbitrary!, baseCount, seed, spec.histories.size)).map(clonerOf);
      conBasesMemo.set(idx, bases);
    }
    return bases.map((base, b) => () => c.build(base(), seed + b));
  };
  const seedMemo = new Map<number, readonly (() => H)[] | null>();
  const getSeedList = async (seed: number): Promise<readonly (() => H)[] | null> => {
    if (seedMemo.has(seed)) return seedMemo.get(seed)!;
    const sampled = await sampleCampaignHistories(spec.arbitrary!, {
      seed,
      runs: scaledRuns(spec.histories.runs),
      size: spec.histories.size,
    });
    const list = sampled ? sampled.map(clonerOf) : null;
    seedMemo.set(seed, list);
    return list;
  };
  const traceMemo = spec.determinism !== false ? new Map<string, Observation[]>() : null;
  let detGenMemo: readonly (() => H)[] | null = null;

  describe(spec.id, () => {
    for (const target of targets) {
      const wantFail = expectsFailure(target);
      const judge = (ok: boolean, unit: string, failMsg: () => string, failure?: FailureDetail) => {
        if (wantFail) {
          if (ok) {
            throw new OracleViolationError(
              `Oracle ${spec.id} (${target.name} :: ${unit}) unexpectedly PASSED (marked expectFailureOn — remove mark if bug is fixed!)`
            );
          }
          return;
        }
        if (!ok) throw new OracleViolationError(failMsg(), failure);
      };

      describe(`[${target.kind}${wantFail ? ":expected-fail" : ""}] ${target.name}`, () => {
        for (const f of spec.histories.fixed ?? []) {
          test(`fixed: ${f.name}`, async () => {
            const res = await evaluateOnce(spec, target.drive, f.history, f.enters);
            if (res.ok && traceMemo && !wantFail) traceMemo.set(`${target.name}:fixed:${f.name}`, res.trace);
            judge(
              res.ok,
              `fixed: ${f.name}`,
              () => formatFailureMessage(spec, target.name, `fixed: ${f.name}`, res.failure!, f.history),
              res.failure
            );
          });
        }

        if (spec.histories.enumerated && spec.histories.enumerated.length > 0) {
          test(`enumerated (${spec.histories.enumerated.length} histories)`, async () => {
            const allReached = new Set<string>();
            let firstFail: { name: string; history: H; failure: FailureDetail } | null = null;
            for (const e of spec.histories.enumerated!) {
              const res = await evaluateOnce(spec, target.drive, e.history);
              if (!res.ok) {
                firstFail = { name: e.name, history: e.history, failure: res.failure! };
                break;
              }
              if (traceMemo && !wantFail) traceMemo.set(`${target.name}:enum:${e.name}`, res.trace);
              for (const s of res.reached) allReached.add(s);
            }
            if (firstFail) {
              judge(
                false,
                `enumerated: ${firstFail.name}`,
                () => formatFailureMessage(spec, target.name, `enumerated: ${firstFail.name}`, firstFail.failure, firstFail.history),
                firstFail.failure
              );
              return;
            }
            for (const req of spec.states ?? []) {
              if (!allReached.has(req)) {
                const fail: FailureDetail = {
                  kind: "missed-reach",
                  classKey: `missed-reach:${req}`,
                  message: `enumerated histories never entered ${JSON.stringify(req)}`,
                };
                judge(false, "enumerated reach", () => formatFailureMessage(spec, target.name, "enumerated reach", fail), fail);
                return;
              }
            }
            judge(true, "enumerated", () => "");
          });
        }

        if (spec.arbitrary) {
          for (let idx = 0; idx < (spec.histories.constructed ?? []).length; idx++) {
            const c = spec.histories.constructed![idx]!;
            test(`constructed: ${c.name}`, async () => {
              const list = await getConstructed(idx);
              let failed: { b: number; h: H; failure: FailureDetail } | null = null;
              for (let b = 0; b < list.length; b++) {
                const h = list[b]!();
                const res = await evaluateOnce(spec, target.drive, h, c.enters);
                if (!res.ok) {
                  failed = { b, h, failure: res.failure! };
                  break;
                }
                if (traceMemo && !wantFail) traceMemo.set(`${target.name}:con:${c.name}#${b}`, res.trace);
              }
              if (failed) {
                judge(
                  false,
                  `constructed: ${c.name}`,
                  () => formatFailureMessage(spec, target.name, `constructed: ${c.name} (base ${failed.b})`, failed.failure, failed.h),
                  failed.failure
                );
              } else {
                judge(true, `constructed: ${c.name}`, () => "");
              }
            });
          }

          for (const seed of fixedSeeds) {
            test(`fixed seed ${seed}`, async () => {
              if (!wantFail) {
                const list = await getSeedList(seed);
                if (list) {
                  let okAll = true;
                  for (let k = 0; k < list.length; k++) {
                    const res = await evaluateOnce(spec, target.drive, list[k]!());
                    if (!res.ok) {
                      okAll = false;
                      break;
                    }
                    if (traceMemo && spec.differential) traceMemo.set(`${target.name}:seed:${seed}#${k}`, res.trace);
                  }
                  if (okAll) return;
                }
              }
              const res = await runCampaign(spec, target, { seed, unit: `fixed seed ${seed}` });
              judge(
                res.ok,
                `fixed seed ${seed}`,
                () =>
                  res.ok ? "" : formatFailureMessage(spec, target.name, `fixed seed ${seed}`, res.failure, res.shrunkInput, res.replay),
                res.ok ? undefined : res.failure
              );
            });
          }

          if (spec.histories.random !== false) {
            test("random seed", async () => {
              const res = await runCampaign(spec, target, { unit: "random seed" });
              judge(
                res.ok,
                "random seed",
                () => (res.ok ? "" : formatFailureMessage(spec, target.name, "random seed", res.failure, res.shrunkInput, res.replay)),
                res.ok ? undefined : res.failure
              );
            });
          }
        }

        if (spec.determinism !== false) {
          test("determinism", async () => {
            const samples: { label: string; key?: string; history: () => H }[] = [];
            for (const f of spec.histories.fixed ?? [])
              samples.push({ label: `fixed:${f.name}`, key: `${target.name}:fixed:${f.name}`, history: clonerOf(f.history) });
            for (const e of (spec.histories.enumerated ?? []).slice(0, 6))
              samples.push({ label: `enum:${e.name}`, key: `${target.name}:enum:${e.name}`, history: clonerOf(e.history) });
            if (spec.arbitrary) {
              for (let idx = 0; idx < (spec.histories.constructed ?? []).length; idx++) {
                const c = spec.histories.constructed![idx]!;
                const list = await getConstructed(idx);
                if (list.length > 0)
                  samples.push({ label: `constructed:${c.name}`, key: `${target.name}:con:${c.name}#0`, history: list[0]! });
              }
              if (!detGenMemo) {
                detGenMemo = (await sampleConstructedBases(spec.arbitrary, 3, (fixedSeeds[0] ?? 0) + 777, spec.histories.size)).map(
                  clonerOf
                );
              }
              for (let i = 0; i < detGenMemo.length; i++) samples.push({ label: `generated:${i}`, history: detGenMemo[i]! });
            }
            for (const s of samples) {
              const t1 = (s.key ? traceMemo?.get(s.key) : undefined) ?? (await evaluateOnce(spec, target.drive, s.history())).trace;
              const r2 = await evaluateOnce(spec, target.drive, s.history());
              const e1 = encodeData(t1, { canonicalKeyOrder: false });
              const e2 = encodeData(r2.trace, { canonicalKeyOrder: false });
              if (e1 !== e2) {
                throw new OracleViolationError(
                  `Oracle ${spec.id} (${target.name} :: determinism) trace differed between runs on ${s.label}\nRun 1: ${e1}\nRun 2: ${e2}`
                );
              }
            }
          });
        }
      });
    }

    for (const cal of spec.calibrations ?? []) {
      const calTarget = cal.target ? targets.find((t) => t.name === cal.target) : targets[0];
      if (!calTarget) continue;
      test(`calibration [${calTarget.name}]: ${cal.name}`, async () => {
        const { history, enters } = await resolveHistoryByName(cal.history);
        const clean = await evaluateOnce(spec, calTarget.drive, history, enters);
        if (!clean.ok) {
          throw new OracleViolationError(
            `Calibration ${cal.name} premise failed on clean run:\n${formatFailureMessage(spec, calTarget.name, cal.name, clean.failure!, history)}`
          );
        }
        const mutated = cal.driver
          ? await evaluateOnce(spec, cal.driver, history)
          : await evaluateOnce(spec, calTarget.drive, history, undefined, cal.corrupt);
        if (mutated.ok) {
          throw new OracleViolationError(
            `Calibration ${cal.name} PASSED on planted fault; expected rejection under law ${JSON.stringify(cal.law)}`
          );
        }
        if (mutated.failure!.kind !== "violation" || mutated.failure!.law !== cal.law) {
          throw new OracleViolationError(
            `Calibration ${cal.name} rejected with ${mutated.failure!.classKey} (${mutated.failure!.message}), expected violation:${cal.law}`
          );
        }
        if (cal.difference !== undefined) {
          const matched =
            typeof cal.difference === "string"
              ? mutated.failure!.message.includes(cal.difference)
              : cal.difference.test(mutated.failure!.message);
          if (!matched) {
            throw new OracleViolationError(
              `Calibration ${cal.name} rejected under ${cal.law} but message ${JSON.stringify(mutated.failure!.message)} did not match ${String(cal.difference)}`
            );
          }
        }
      });
    }

    if (spec.differential && differentialRunner) {
      const diff = spec.differential;
      const [a, b] = diff.against;
      const activeNames = new Set(targets.map((t) => t.name));
      const diffCheck = async (key: string, history: H, label: string): Promise<FailureDetail | null> => {
        const tA = traceMemo?.get(`${a}:${key}`);
        const tB = traceMemo?.get(`${b}:${key}`);
        if (tA && tB) {
          const plan = resolvePlan(spec, history);
          if (diff.allow && diff.allow(plan) !== null) return null;
          const projA = diff.project ? diff.project(tA, plan) : tA;
          const projB = diff.project ? diff.project(tB, plan) : tB;
          if (sameData(projA, projB)) return null;
        }
        return differentialRunner.runFixed(spec, history, label);
      };
      if (activeNames.has(a) && activeNames.has(b)) {
        describe(`differential [${a} <-> ${b}]`, () => {
          for (const f of spec.histories.fixed ?? []) {
            test(`fixed: ${f.name}`, async () => {
              const fail = await diffCheck(`fixed:${f.name}`, f.history, `fixed:${f.name}`);
              if (fail) throw new OracleViolationError(formatFailureMessage(spec, `${a}<->${b}`, `fixed:${f.name}`, fail, f.history), fail);
            });
          }
          if (spec.arbitrary) {
            for (let idx = 0; idx < (spec.histories.constructed ?? []).length; idx++) {
              const c = spec.histories.constructed![idx]!;
              test(`constructed: ${c.name}`, async () => {
                const list = await getConstructed(idx);
                for (let bIdx = 0; bIdx < list.length; bIdx++) {
                  const h = list[bIdx]!();
                  const fail = await diffCheck(`con:${c.name}#${bIdx}`, h, `constructed:${c.name}#${bIdx}`);
                  if (fail) {
                    throw new OracleViolationError(
                      formatFailureMessage(spec, `${a}<->${b}`, `constructed:${c.name} (base ${bIdx})`, fail, h),
                      fail
                    );
                  }
                }
              });
            }
            for (const seed of fixedSeeds) {
              test(`fixed seed ${seed}`, async () => {
                const list = await getSeedList(seed);
                if (list) {
                  let okAll = true;
                  for (let k = 0; k < list.length; k++) {
                    const fail = await diffCheck(`seed:${seed}#${k}`, list[k]!(), `seed:${seed}`);
                    if (fail) {
                      okAll = false;
                      break;
                    }
                  }
                  if (okAll) return;
                }
                const fail = await differentialRunner.runCampaign(spec, seed, scaledRuns(spec.histories.runs));
                if (fail) {
                  throw new OracleViolationError(
                    formatFailureMessage(spec, `${a}<->${b}`, `fixed seed ${seed}`, fail.failure, fail.input, fail.replay),
                    fail.failure
                  );
                }
              });
            }
          }
        });
      }
    }
  });

  return registered;
}
