// Append-only velocity telemetry (.erga/telemetry.jsonl) and pure gate-failure classification for `bun erga`.
// Each line is one JSON event (gate, rerun, merge, release, live) with timestamps, duration, outcome and load.
// Telemetry is best-effort: a write error never fails the command that recorded it.

import { appendFileSync, mkdirSync } from "node:fs";
import { loadavg } from "node:os";
import { join } from "node:path";

export type GateFailReason = "time-limit" | "flaky" | "infra" | "real";

/** True when every test step passed and the suite failed only on its wall-clock time limit. */
export function isTimeLimitOnly(out: string, failed: string[]): boolean {
  if (failed.length > 0) return false;
  if (!/^== time limit: FAILED\b/m.test(out)) return false;
  return !/^== (?!time limit\b).+: FAILED\b/m.test(out);
}

/** Classifies a failed gate run from its log output, failed browser tests and note. */
export function classifyGateFailure(out: string, failed: string[], note = ""): GateFailReason {
  if (isTimeLimitOnly(out, failed)) return "time-limit";
  const text = `${out}\n${note}`;
  if (/bun install failed|git could not make|No space left|ENOSPC/i.test(text)) return "infra";
  if (
    /timed out|timeout|TimedOut|beforeAll|afterAll|ECONNRESET|ECONNREFUSED|Target page, context or browser has been closed|page\.goto: net::/i.test(
      text
    )
  )
    return "flaky";
  return "real";
}

/** Per-step durations (seconds) parsed from `bun run test` output. */
export function parseStepSeconds(out: string): Record<string, number> {
  const steps: Record<string, number> = {};
  for (const m of out.matchAll(/^== ([^:\n]+): (?:passed|FAILED) \((\d+) s\)/gm)) steps[m[1]] = Number(m[2]);
  const run = /^the run: (\d+) s/m.exec(out);
  if (run) steps.suite = Number(run[1]);
  return steps;
}

export const telemetryPath = (dir: string) => join(dir, "telemetry.jsonl");

/** Appends one JSONL event to `<dir>/telemetry.jsonl` (best-effort, never throws). */
export function recordTelemetry(dir: string, event: Record<string, unknown>): void {
  try {
    mkdirSync(dir, { recursive: true });
    const row = {
      ...event,
      ...(event.load1m === undefined ? { load1m: Math.round(loadavg()[0] * 100) / 100 } : {}),
    };
    appendFileSync(telemetryPath(dir), `${JSON.stringify(row)}\n`, "utf8");
  } catch {
    /* telemetry never breaks a workflow command */
  }
}
