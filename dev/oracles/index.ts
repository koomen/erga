// Erga Oracle Kit: lean, zero-extra-dependency oracle harness on Effect 4.1 (`effect/Arbitrary`) + `bun:test`.
//
// Boundary with `dev/machines/`:
//   - `dev/machines/` checks finite discrete transition tables and exhaustive row coverage.
//   - `dev/oracles/` checks unbounded behavioral laws, concrete wire/boundary formats, multi-step histories,
//     calibrations, determinism, executable toy models, and on-demand mutation gaps (`bun dev/oracles/gaps.ts`).

export {
  type Calibration,
  clearRegisteredOracles,
  type ConstructedHistory,
  type DifferentialSpec,
  differs,
  type DriveResult,
  type EnumeratedHistory,
  type EvalOutcome,
  evaluateOnce,
  type FailureDetail,
  type FixedHistory,
  getRegisteredOracles,
  type Law,
  type Observation,
  type OracleSpec,
  type OracleTarget,
  OracleViolationError,
  pass,
  type ProgrammaticResult,
  type RegisteredOracle,
  type RouteKind,
  type Verdict,
  violation,
} from "./core.ts";
export { assertObservationData, encodeData, OracleDataError, sameData } from "./data.ts";
export { defineOracle } from "./dual.ts";
export { type DataScheduler, scheduleFrom } from "./schedule.ts";

/**
 * The real-clock deadline of an oracle's wait, which ends it only when the code under test hangs: `ms` in gaps.ts (a
 * hung mutant dies fast), 10 times that in the suite and in `bun test` (a loaded machine never fails a correct run),
 * and never more than DEADLINE_CAP_MS.
 * Trap: a wait that outlives bun's own timeout for the test (15 s at the least: dev/unit.ts) ends as a timeout, not
 * as its own failure. The test's `finally` then never runs, and the globals it stubbed (setTimeout, fetch, WebSocket)
 * stay for the files after it: the gate of 2026-12-10 had bridge-daemon-deep, then bridge-auth-flows, hang 30 s each.
 */
export const deadline = (ms: number): number => (process.env.ERGA_GAPS_MODE ? ms : Math.min(ms * 10, DEADLINE_CAP_MS));
export const DEADLINE_CAP_MS = 10_000;
