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
 * hung mutant dies fast), 10 times that in the suite and in `bun test` (a loaded machine never fails a correct run).
 */
export const deadline = (ms: number): number => (process.env.ERGA_GAPS_MODE ? ms : ms * 10);
