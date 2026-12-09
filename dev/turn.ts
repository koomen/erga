// Machine-wide coordination of heavy jobs across all worktrees, via `.erga/jobs/` in the main clone:
//   - `takeTurn`: one `bun run test` at a time (`tests.lock`, FIFO `tests.queue/`), yielding first to active `live` slots.
//   - `takeSlot`: bounded FIFO concurrency slots (`<kind>.slots/`): `live` (max 2), `gaps` (max 1), `check` (max 2).
//   - `waitUntilClear`: yields before starting when higher-priority locks/slots are held by a non-ancestor process.
//   - Pure sizing & spike helpers (`gapsDefaultJobs`, `checkUnitJobs`, `isLoadSpike`) keep load bounded on multi-agent hosts.
//
// A child of a lock/slot holder inherits its parent's turn (checked via `ancestors(process.pid)`) so nested runs
// (such as `bun erga test` spawning `bun run test`, or `oracles.test.ts` spawning `gaps.ts`) never deadlock.

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { lockPath, takeLock } from "./workflow/jobs";
import { alive, ownStart } from "./workflow/pid";

export const GAPS_MAX_JOBS = 4;
export const LOAD_SPIKE_FACTOR = 2;

/** Default `--jobs` cap for `dev/oracles/gaps.ts`: gentle on multi-agent machines (4 on 16-core). */
export const gapsDefaultJobs = (cores: number): number => Math.min(GAPS_MAX_JOBS, Math.max(1, Math.floor(cores / 4)));

/** Unit-test worker cap for `dev/check.ts`: full speed when quiet, throttled to 2 beside gate/live or high load. */
export function checkUnitJobs(cores: number, o: { busy: boolean; load1m: number }): number {
  if (o.busy || o.load1m >= Math.max(16, cores * 1.25)) return 2;
  return Math.min(6, Math.max(2, Math.ceil(cores / 3)));
}

/** True when 1-minute load average exceeds the machine's spike threshold (32 on 16-core, floor 24). */
export const isLoadSpike = (load1m: number, cores: number): boolean => load1m >= Math.max(24, cores * LOAD_SPIKE_FACTOR);

export interface SlotHolder {
  pid: number;
  pidStart: string | null;
  command: string;
  started: string;
}

/** The time of the last run, in seconds (60 before the first), for the wait to expect: tests/e2e/run.ts notes it. */
const lastFile = (dir: string) => join(dir, "jobs", "tests.seconds");
export const noteRun = (dir: string, seconds: number) => writeFileSync(lastFile(dir), `${Math.round(seconds)}\n`);
const runSeconds = (dir: string) => {
  try {
    return Number(readFileSync(lastFile(dir), "utf8")) || 60;
  } catch {
    return 60;
  }
};

/** The process's ancestors, nearest first. */
function ancestors(pid: number): number[] {
  const out: number[] = [];
  for (let p = pid; p > 1 && out.length < 64; ) {
    p =
      Number(
        Bun.spawnSync(["ps", "-o", "ppid=", "-p", String(p)], { stdout: "pipe", stderr: "ignore" })
          .stdout.toString()
          .trim()
      ) || 0;
    if (p > 1) out.push(p);
  }
  return out;
}

/** Returns the live holder of `<dir>/jobs/<host>.lock`, or null if free or stale. */
export function activeLock(dir: string, host: string, isAlive: (pid: number, start: unknown) => boolean = alive): SlotHolder | null {
  try {
    const h = JSON.parse(readFileSync(lockPath(dir, host), "utf8")) as SlotHolder;
    return h && isAlive(h.pid, h.pidStart) ? h : null;
  } catch {
    return null;
  }
}

const slotsDir = (dir: string, kind: string) => join(dir, "jobs", `${kind}.slots`);

/** Returns live holders in `<dir>/jobs/<kind>.slots/`, reaping any whose process is gone. */
export function activeSlots(dir: string, kind: string, isAlive: (pid: number, start: unknown) => boolean = alive): SlotHolder[] {
  const folder = slotsDir(dir, kind);
  if (!existsSync(folder)) return [];
  const out: SlotHolder[] = [];
  for (const name of readdirSync(folder).sort()) {
    const p = join(folder, name);
    try {
      const h = JSON.parse(readFileSync(p, "utf8")) as SlotHolder;
      if (h && isAlive(h.pid, h.pidStart)) {
        out.push(h);
        continue;
      }
    } catch {}
    rmSync(p, { force: true });
  }
  return out;
}

/** Snapshot of active heavy jobs across the machine (for telemetry & throttling). */
export function machineActive(
  dir: string,
  isAlive: (pid: number, start: unknown) => boolean = alive
): { tests: boolean; live: number; gaps: number; check: number } {
  return {
    tests: activeLock(dir, "tests", isAlive) != null,
    live: activeSlots(dir, "live", isAlive).length,
    gaps: activeSlots(dir, "gaps", isAlive).length,
    check: activeSlots(dir, "check", isAlive).length,
  };
}

export interface Turn {
  /** How long it waited. */
  waitedMs: number;
  free(): void;
}

/**
 * Waits up to `maxWaitMs` (default 90 s) while any listed lock or slot is held by a live non-ancestor process.
 * Skipped when `ERGA_NO_LOAD_WAIT=1`. Returns total wait duration in ms.
 */
export async function waitUntilClear(o: {
  dir: string;
  locks?: readonly string[];
  slots?: readonly string[];
  what: string;
  log: (line: string) => void;
  maxWaitMs?: number;
  pollMs?: number;
  parents?: number[];
  isAlive?: (pid: number, start: unknown) => boolean;
}): Promise<number> {
  if (process.env.ERGA_NO_LOAD_WAIT == "1") return 0;
  const isAlive = o.isAlive ?? alive;
  const fam = new Set([process.pid, ...(o.parents ?? ancestors(process.pid))]);
  const blocker = (): string | null => {
    for (const host of o.locks ?? []) {
      const h = activeLock(o.dir, host, isAlive);
      if (h && !fam.has(h.pid)) return `${host} (${h.command})`;
    }
    for (const kind of o.slots ?? []) {
      const others = activeSlots(o.dir, kind, isAlive).filter((h) => !fam.has(h.pid));
      if (others.length) return `${kind} (${others.length} active)`;
    }
    return null;
  };
  const t0 = Date.now();
  const limit = o.maxWaitMs ?? 90_000;
  let last = "";
  for (;;) {
    const why = blocker();
    if (!why) return last ? Date.now() - t0 : 0;
    if (Date.now() - t0 >= limit) return Date.now() - t0;
    if (why != last) {
      o.log(`waiting for ${why} to finish before ${o.what}`);
      last = why;
    }
    await Bun.sleep(o.pollMs ?? 500);
  }
}

/**
 * Acquires one of at most `limit` concurrent FIFO slots for `kind` under `<dir>/jobs/<kind>.slots/`.
 * A child of an existing holder of `kind` inherits the slot with zero wait.
 */
export async function takeSlot(o: {
  dir: string;
  kind: string;
  limit: number;
  what: string;
  log: (line: string) => void;
  maxWaitMs?: number;
  pollMs?: number;
  parents?: number[];
  isAlive?: (pid: number, start: unknown) => boolean;
}): Promise<Turn> {
  if (process.env.ERGA_NO_LOAD_WAIT == "1") return { waitedMs: 0, free() {} };
  const t0 = Date.now();
  const isAlive = o.isAlive ?? alive;
  const fam = new Set(o.parents ?? ancestors(process.pid));
  const existing = activeSlots(o.dir, o.kind, isAlive);
  if (existing.some((h) => fam.has(h.pid))) return { waitedMs: 0, free() {} };

  const folder = slotsDir(o.dir, o.kind);
  mkdirSync(folder, { recursive: true });
  const mine = `${String(t0).padStart(15, "0")}-${String(process.pid).padStart(8, "0")}-${Math.random().toString(36).slice(2, 6)}.json`;
  const path = join(folder, mine);
  writeFileSync(
    path,
    JSON.stringify({ pid: process.pid, pidStart: ownStart(), command: o.what, started: new Date(t0).toISOString() } satisfies SlotHolder)
  );
  const free = () => rmSync(path, { force: true });
  const limit = Math.max(1, o.limit);
  const maxWaitMs = o.maxWaitMs ?? 120_000;
  let said = -1;
  try {
    for (;;) {
      const live: string[] = [];
      for (const name of readdirSync(folder).sort()) {
        const p = join(folder, name);
        if (name == mine) {
          live.push(name);
          continue;
        }
        try {
          const h = JSON.parse(readFileSync(p, "utf8")) as SlotHolder;
          if (h && isAlive(h.pid, h.pidStart)) {
            live.push(name);
            continue;
          }
        } catch {}
        rmSync(p, { force: true });
      }
      const rank = live.indexOf(mine);
      if (rank < 0 || rank < limit || Date.now() - t0 >= maxWaitMs) return { waitedMs: Date.now() - t0, free };
      const place = rank - limit + 1;
      if (place != said) {
        o.log(`waiting for ${o.kind} slot: place ${place} in queue (limit ${limit} at once on this machine)`);
        said = place;
      }
      await Bun.sleep(o.pollMs ?? 500);
    }
  } catch (e) {
    free();
    throw e;
  }
}

/** Waits for this process's turn and takes it. `dir`: .erga in the main clone. `pollMs`, `parents` and `isAlive` are for the tests. */
export async function takeTurn(o: {
  dir: string;
  what: string;
  log: (line: string) => void;
  pollMs?: number;
  maxLiveWaitMs?: number;
  parents?: number[];
  isAlive?: (pid: number, start: unknown) => boolean;
}): Promise<Turn> {
  const t0 = Date.now();
  const isAlive = o.isAlive ?? alive;
  const parents = o.parents ?? ancestors(process.pid);
  const holder = () => {
    try {
      return JSON.parse(readFileSync(lockPath(o.dir, "tests"), "utf8")) as { pid: number; pidStart: string | null; started: string };
    } catch {
      return null;
    }
  };
  const held = holder();
  if (held && parents.includes(held.pid)) return { waitedMs: 0, free() {} };

  await waitUntilClear({
    dir: o.dir,
    slots: ["live"],
    what: o.what,
    log: o.log,
    maxWaitMs: o.maxLiveWaitMs ?? 90_000,
    pollMs: o.pollMs,
    parents,
    isAlive,
  });

  const queue = join(o.dir, "jobs", "tests.queue");
  mkdirSync(queue, { recursive: true });
  const mine = `${String(Date.now()).padStart(15, "0")}-${process.pid}`;
  writeFileSync(join(queue, mine), JSON.stringify({ pid: process.pid, pidStart: ownStart() }));
  const leave = () => rmSync(join(queue, mine), { force: true });
  /** The live tickets before this one; a ticket of a process that is gone is removed. */
  const before = () =>
    readdirSync(queue)
      .filter((name) => name < mine)
      .filter((name) => {
        try {
          const t = JSON.parse(readFileSync(join(queue, name), "utf8")) as { pid: number; pidStart: string | null };
          if (isAlive(t.pid, t.pidStart)) return true;
        } catch {}
        rmSync(join(queue, name), { force: true });
        return false;
      }).length;
  let said = -1;
  try {
    for (;;) {
      const ahead = before();
      if (!ahead)
        try {
          const free = takeLock(o.dir, "tests", o.what);
          return { waitedMs: Date.now() - t0, free };
        } catch (e) {
          if (!/ is locked: /.test((e as Error).message)) throw e;
        }
      // The runs before this one: each ticket, and the run that holds the lock now.
      const place = ahead + 1;
      if (place != said) {
        const h = holder();
        const each = runSeconds(o.dir);
        const left = Math.max(5, each - (h ? (Date.now() - Date.parse(h.started)) / 1000 : 0));
        o.log(
          `waiting for the tests' turn: place ${place} in the queue, about ${Math.round(left + ahead * each)} s (one run at a time on this machine)`
        );
        said = place;
      }
      await Bun.sleep(o.pollMs ?? 500);
    }
  } finally {
    leave();
  }
}
