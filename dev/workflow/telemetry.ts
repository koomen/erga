// Append-only velocity telemetry (.erga/telemetry.jsonl) and pure gate-failure classification for `bun erga`.
// Each line is one JSON event (gate, rerun, flake: a journey file that the suite ran once more, merge, release, live) with timestamps, duration, outcome and load.
// Telemetry is best-effort: a write error never fails the command that recorded it.

import { appendFileSync, mkdirSync } from "node:fs";
import { availableParallelism, loadavg } from "node:os";
import { join } from "node:path";
import { isLoadSpike } from "../turn";

export type GateFailReason = "time-limit" | "flaky" | "infra" | "real";

/** True when every test step passed and the suite failed only on its wall-clock time limit. */
export function isTimeLimitOnly(out: string, failed: string[]): boolean {
  if (failed.length > 0) return false;
  if (!/^== time limit: FAILED\b/m.test(out)) return false;
  return !/^== (?!time limit\b).+: FAILED\b/m.test(out);
}

/**
 * The log's own words: not a type checker's diagnostic, nor a line of source that a failure quotes (by its line
 * number, as biome and e2e print it). The type checker's warning about `setTimeout` is in every gate's log: with it,
 * each failed gate was "flaky" (picture-description's count holds, 2026-12-13).
 */
const ownWords = (text: string) =>
  text
    .split("\n")
    .filter((l) => !/^\S+\(\d+,\d+\): (?:warning|error) TS\d+:/.test(l) && !/^\s*>?\s*\d+(?:\s+\d+)?\s*[|│]/.test(l))
    .join("\n");

/** Classifies a failed gate run from its log output, failed browser tests and note. */
export function classifyGateFailure(out: string, failed: string[], note = ""): GateFailReason {
  if (isTimeLimitOnly(out, failed)) return "time-limit";
  const text = ownWords(`${out}\n${note}`);
  if (/bun install failed|git could not make|No space left|ENOSPC/i.test(text)) return "infra";
  if (
    /timed out|(?<![A-Za-z])timeout|TimedOut|beforeAll|afterAll|ECONNRESET|ECONNREFUSED|Target page, context or browser has been closed|page\.goto: net::/i.test(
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

/** The unit tests that failed, as `bun test` names them ("(fail) <name> [<time>]"), each one time, for the gate's telemetry. */
export const unitFailedOf = (out: string): string[] => [
  ...new Set([...out.matchAll(/^\(fail\) (.+?) \[[\d.]+m?s\]$/gm)].map((m) => m[1]!)),
];

/** The editor's scripts before it takes typing, in bytes, as the suite's build says it (tests/e2e/run.ts), or null. */
export const beforeTypingOf = (out: string): number | null => {
  const m = /the editor's scripts before it takes typing: (\d+) bytes/.exec(out);
  return m ? Number(m[1]) : null;
};

/** main's number: the newest gate on main's tree (`tree`) that has one, in the telemetry's lines. */
export function mainBeforeTyping(lines: string, tree: string): number | null {
  let found: number | null = null;
  for (const l of lines.split("\n")) {
    if (!l.includes(tree)) continue;
    try {
      const r = JSON.parse(l) as { kind?: string; tree?: string; beforeTypingBytes?: unknown };
      if (r.kind == "gate" && r.tree == tree && typeof r.beforeTypingBytes == "number") found = r.beforeTypingBytes;
    } catch {}
  }
  return found;
}

/**
 * The gate's line about the editor's scripts before it takes typing, passed or failed: what the branch adds or removes
 * against main, so that creep shows before it reaches the limit (tests/e2e/shell/release.e2e.ts).
 */
export function beforeTypingNote(bytes: number, main: number | null): string {
  const n = (x: number) => x.toLocaleString("en-US");
  if (main == null) return `NOTE  The editor's scripts before it takes typing: ${n(bytes)} bytes (main's number is not known yet).`;
  const d = bytes - main;
  return `NOTE  The editor's scripts before it takes typing: ${n(bytes)} bytes, ${d > 0 ? "+" : d < 0 ? "−" : "±"}${n(Math.abs(d))} against main's ${n(main)}.`;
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

/** Appends a `load_spike` event to `<dir>/telemetry.jsonl` when 1-minute load reaches the spike threshold. */
export function recordLoadSpike(
  dir: string,
  o: {
    trigger: string;
    active?: Record<string, number | boolean>;
    cores?: number;
    load?: readonly [number, number, number];
  }
): boolean {
  const cores = o.cores ?? availableParallelism();
  const [l1, l5, l15] = o.load ?? (loadavg() as [number, number, number]);
  if (!isLoadSpike(l1, cores)) return false;
  const ts = new Date().toISOString();
  recordTelemetry(dir, {
    id: `load_spike:${ts}:${o.trigger}`,
    kind: "load_spike",
    ts,
    trigger: o.trigger,
    load1m: Math.round(l1 * 100) / 100,
    load5m: Math.round(l5 * 100) / 100,
    load15m: Math.round(l15 * 100) / 100,
    cores,
    ...(o.active ? { active: o.active } : {}),
  });
  return true;
}
