// Machine-wide coordination of heavy jobs across all worktrees, via `.erga/jobs/` in the main clone:
//   - `takeTurn`: one `bun run test` at a time (`tests.lock`, FIFO `tests.queue/`), yielding first to active `live` slots.
//   - `takeSlot`: bounded FIFO concurrency slots (`<kind>.slots/`): `live` (max 3), `gaps` (max 1 a worktree), `check`
//     (max 2). A real queue: a waiter never takes a live holder's slot, however long it waits; a dead holder's slot is
//     freed. A short run (`small`) goes before the long runs that wait. With a `lane`, only the same lane's runs count.
//   - `waitUntilClear`: yields before starting when higher-priority locks/slots are held by a non-ancestor process.
//   - `pauseHeavyJobs`: branch-independent SIGSTOP/SIGCONT gate guard for unslotted/non-yielding heavy test or gaps.ts
//     processes (with a crash-safe watchdog so even SIGKILL resumes every paused PID within 1 s).
//   - Pure sizing & spike helpers (`gapsDefaultJobs`, `checkUnitJobs`, `isLoadSpike`) keep load bounded on multi-agent hosts.
//
// A child of a lock/slot holder inherits its parent's turn (checked via `ancestors(process.pid)`) so nested runs
// (such as `bun erga test` spawning `bun run test`, or `oracles.test.ts` spawning `gaps.ts`) never deadlock.

import { msLeft } from "./oracles/gaps-progress";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { scratchRoot } from "../deploy/root";
import { markPaused } from "./paused";
import { lockPath, takeLock } from "./workflow/jobs";
import { alive, ownStart } from "./workflow/pid";

export const GAPS_MAX_JOBS = 4;
/**
 * Test runs (`bun run test`, a gate's, or `bun run test:e2e`) at once on the machine, from every worktree: the others
 * wait (`gate` slots under scratchRoot(), tests/e2e/run.ts). 2026-12-15: load 30 to 48 on 16 cores, at times 116, and
 * Pete could not work on the Mac. Each run has at most E2E_MAX_JOBS browser workers (tests/e2e/helpers/cores.ts).
 */
export const GATE_RUNS = 2;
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
  /** False while queued or cooperatively yielded to a gate/live run (omitted in older slot files -> treated as active). */
  active?: boolean;
  /** True when the holder cooperatively yields between work units on tests.lock/live.slots without needing SIGSTOP. */
  yields?: boolean;
  /** True once it has its slot, yielded or not; false while it waits. */
  held?: boolean;
  /** A short run: it waits only for the short holders and the short runs before it. */
  small?: boolean;
  /** The folder it runs in: whose run it is. */
  cwd?: string;
  /** Its queue: runs of other lanes neither wait for it nor make it wait. */
  lane?: string;
  /** How far a long run is: `since`, when its work began; `eta`, when it will end at its pace so far. */
  progress?: { done: number; total: number; since: string; eta?: string };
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

/** True while the process is stopped (SIGSTOP: ps's state T). */
function stopped(pid: number): boolean {
  const r = Bun.spawnSync(["ps", "-o", "stat=", "-p", String(pid)], { stdout: "pipe", stderr: "ignore" });
  return r.stdout.toString().trim().startsWith("T");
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

/** Returns live active holders in `<dir>/jobs/<kind>.slots/`, reaping dead entries and skipping queued/yielded waiters. */
export function activeSlots(dir: string, kind: string, isAlive: (pid: number, start: unknown) => boolean = alive): SlotHolder[] {
  const folder = slotsDir(dir, kind);
  if (!existsSync(folder)) return [];
  const out: SlotHolder[] = [];
  for (const name of readdirSync(folder).sort()) {
    if (!name.endsWith(".json")) continue;
    const p = join(folder, name);
    try {
      const h = JSON.parse(readFileSync(p, "utf8")) as SlotHolder;
      if (h && isAlive(h.pid, h.pidStart)) {
        if (h.active !== false) out.push(h);
        continue;
      }
    } catch {}
    rmSync(p, { force: true });
  }
  return out;
}

/** Returns all live slot holders (active or waiting) in `<dir>/jobs/<kind>.slots/`, for process-tree protection. */
function liveSlotHolders(dir: string, kind: string, isAlive: (pid: number, start: unknown) => boolean = alive): SlotHolder[] {
  const folder = slotsDir(dir, kind);
  if (!existsSync(folder)) return [];
  const out: SlotHolder[] = [];
  for (const name of readdirSync(folder).sort()) {
    if (!name.endsWith(".json")) continue;
    const p = join(folder, name);
    try {
      const h = JSON.parse(readFileSync(p, "utf8")) as SlotHolder;
      if (h && isAlive(h.pid, h.pidStart)) out.push(h);
    } catch {}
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
  /** True when the lock/slot was inherited from an ancestor process (caller should not free or spawn another guard). */
  inherited?: boolean;
  /** Marks a held slot active or yielded while cooperatively pausing for a higher-priority gate or live run. */
  setActive?: (active: boolean) => void;
  /** Writes how far it is (`done` of `total` in `elapsedMs`) and when it will end, to its slot file. */
  progress?: (done: number, total: number, elapsedMs: number) => void;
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

/** takeSlot's wait ran past its `giveUpMs`, with the holders before it still alive. */
export class SlotWaitTooLong extends Error {
  constructor(kind: string, ms: number) {
    super(`the ${kind} slot is still held after ${Math.round(ms / 60_000)} min`);
  }
}

/**
 * Acquires one of at most `limit` concurrent FIFO slots for `kind` under `<dir>/jobs/<kind>.slots/`. It waits for as long
 * as the holders before it live (2026-12-11: a takeover after 120 s let five gaps runs hold the one slot at once).
 * A child of an existing holder of `kind` inherits the slot with zero wait. `giveUpMs`: it stops waiting, and throws
 * SlotWaitTooLong, after that long.
 */
export async function takeSlot(o: {
  dir: string;
  kind: string;
  limit: number;
  what: string;
  log: (line: string) => void;
  giveUpMs?: number;
  pollMs?: number;
  parents?: number[];
  yields?: boolean;
  /** A short run (gaps.ts: SMALL_GAPS faults at most): it goes before the long runs that wait, and beside a long one that holds. */
  small?: boolean;
  /** Its own queue: gaps.ts gives its worktree, so a branch's run never waits for another branch's (2026-12-13: a
   * branch's fault runs waited 87 to 177 min behind other branches' runs). */
  lane?: string;
  /** It takes a slot at once, past the limit and the queue: the run that holds tests.lock, whose gate has stopped the
   * other runs (2026-12-15: a gate stopped the two runs that held both slots, its own run waited for one, and every
   * gate and merge stood still 16 min). */
  first?: boolean;
  isAlive?: (pid: number, start: unknown) => boolean;
}): Promise<Turn> {
  if (process.env.ERGA_NO_LOAD_WAIT == "1") return { waitedMs: 0, free() {}, setActive() {} };
  const t0 = Date.now();
  const isAlive = o.isAlive ?? alive;
  const fam = new Set(o.parents ?? ancestors(process.pid));
  const existing = liveSlotHolders(o.dir, o.kind, isAlive);
  if (existing.some((h) => fam.has(h.pid))) return { waitedMs: 0, free() {}, setActive() {} };

  const folder = slotsDir(o.dir, o.kind);
  mkdirSync(folder, { recursive: true });
  const mine = `${String(t0).padStart(15, "0")}-${String(process.pid).padStart(8, "0")}-${Math.random().toString(36).slice(2, 6)}.json`;
  const path = join(folder, mine);
  const holderBase: SlotHolder = {
    pid: process.pid,
    pidStart: ownStart(),
    command: o.what,
    started: new Date(t0).toISOString(),
    cwd: process.cwd(),
    ...(o.yields ? { yields: true } : {}),
    ...(o.small ? { small: true } : {}),
    ...(o.lane ? { lane: o.lane } : {}),
  };
  let held = false;
  let progress: SlotHolder["progress"];
  // (Whole, by a rename: a reader that found it half written took it for a broken file and removed it.)
  const writeState = (active: boolean) => {
    try {
      writeFileSync(`${path}.tmp`, JSON.stringify({ ...holderBase, pidStart: ownStart(), active, held, progress } satisfies SlotHolder));
      renameSync(`${path}.tmp`, path);
    } catch {}
  };
  writeState(false);
  let freed = false;
  const free = () => {
    freed = true;
    rmSync(path, { force: true });
  };
  let active = false;
  const setActive = (on: boolean) => {
    active = on;
    if (!freed) writeState(on);
  };
  const setProgress = (done: number, total: number, elapsedMs: number) => {
    const now = Date.now();
    const eta = done ? new Date(now + msLeft(done, total, elapsedMs)).toISOString() : undefined;
    progress = { done, total, since: new Date(now - elapsedMs).toISOString(), eta };
    if (!freed) writeState(active);
  };
  const limit = Math.max(1, o.limit);
  /** The live ones ahead of this one: the holders, and unless `holders`, the waiters before it, short runs first. */
  const ahead = (holders: boolean) => {
    let n = 0;
    for (const name of readdirSync(folder).sort()) {
      const p = join(folder, name);
      if (name.endsWith(".tmp")) {
        // (A write that its process did not finish, by its rename. Gone since the listing: its rename came.)
        const s = statSync(p, { throwIfNoEntry: false });
        if (s && Date.now() - s.mtimeMs > 60_000) rmSync(p, { force: true });
        continue;
      }
      if (name == mine || !name.endsWith(".json")) continue;
      try {
        const h = JSON.parse(readFileSync(p, "utf8")) as SlotHolder;
        if (h && isAlive(h.pid, h.pidStart)) {
          // (A stopped run, holder or waiter, which a gate paused, is not ahead until it resumes: 2026-12-15, a gate
          // paused the two runs that held both slots, then a run waited for a slot, and every gate and merge stood still
          // 16 min. At the gate's end the resumed runs hold their slots again, beside the ones that started meanwhile.)
          if (h.lane != o.lane || stopped(h.pid)) continue;
          // (A file without the mark, an older run's, holds while it runs. One that waits ranks the others as the
          // older code does, which this one's rank keeps: counted as a holder, the two would wait for each other, as
          // a queue of 10 did on 2026-12-13. The cost: a holder of the code before any mark looks like a waiter while it
          // yields to a gate, and a run may start beside it. Worktrees on an older commit share this folder until each rebases.)
          const holds = h.held ?? h.active !== false;
          // (A short run has a lane of its own beside a long one that holds: 2026-12-14, one run of 10,866 faults held
          // the slot for 3 hours while 12 short runs waited behind it, a few minutes of work in all.)
          if (holds && o.small && !h.small) continue;
          if (holds || (!holders && ((h.small && !o.small) || (!h.small == !o.small && name < mine)))) n++;
          continue;
        }
      } catch {}
      rmSync(p, { force: true });
    }
    return n;
  };
  if (o.first) {
    held = active = true;
    writeState(true);
    return { waitedMs: 0, free, setActive, progress: setProgress };
  }
  let said = -1;
  try {
    for (;;) {
      const rank = ahead(false);
      if (rank < limit) {
        held = active = true;
        writeState(true);
        // (Two that looked at once can both have found the slot free: each looks again once its claim is written, and
        // gives it back if the holders are already enough. The later of two claims sees the earlier.)
        if (ahead(true) < limit) return { waitedMs: Date.now() - t0, free, setActive, progress: setProgress };
        held = active = false;
        writeState(false);
        await Bun.sleep(Math.random() * (o.pollMs ?? 500));
        continue;
      }
      if (o.giveUpMs != null && Date.now() - t0 >= o.giveUpMs) throw new SlotWaitTooLong(o.kind, o.giveUpMs);
      const place = rank - limit + 1;
      if (place != said) {
        o.log(`waiting for a ${o.kind} slot (${place} ahead; ${limit} at once on this machine)`);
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
  if (held && parents.includes(held.pid)) return { waitedMs: 0, inherited: true, free() {} };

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

export interface PsEntry {
  pid: number;
  ppid: number;
  stat: string;
  /** Seconds since it started. */
  age: number;
  args: string;
}

/** Parses `ps -axo pid=,ppid=,stat=,etime=,args=` output (etime: [[dd-]hh:]mm:ss) into process entries. */
export function parsePsTable(output: string): PsEntry[] {
  const out: PsEntry[] = [];
  for (const line of output.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)\s+(.*)$/.exec(line);
    if (!m) continue;
    const age = ((Number(m[4] ?? 0) * 24 + Number(m[5] ?? 0)) * 60 + Number(m[6])) * 60 + Number(m[7]);
    out.push({ pid: Number(m[1]), ppid: Number(m[2]), stat: m[3]!, age, args: m[8]!.trim() });
  }
  return out;
}

/** A gaps or law run this old with no parent is a stray: what a run that ended left behind (2026-12-14: three law runs
 * of a branch ran on 40 min after their shell, through four gates). */
export const STRAY_AFTER_S = 30 * 60;
export const isStrayRun = (e: PsEntry): boolean =>
  e.ppid == 1 && e.age >= STRAY_AFTER_S && /dev\/oracles\/gaps\.ts|\btest\b.*dev\/oracles\//.test(e.args);

/**
 * True when a process command line is a heavy local test, oracle, typecheck, build, or lint job (never a shell wrapper,
 * agent, IDE language server, editor daemon, bridge, or `bun erga live` check).
 */
export function isHeavyJobCommand(args: string): boolean {
  const trimmed = args.trim();
  if (!trimmed) return false;
  if (/deploy\/live\/|\berga\s+live\b|erga-bridge|\blsp(?:-proxy)?\b|__run_server|tsserver|language-server/i.test(trimmed)) return false;
  const sp = trimmed.search(/\s/);
  const bin = basename(sp < 0 ? trimmed : trimmed.slice(0, sp));
  const rest = sp < 0 ? "" : trimmed.slice(sp + 1).trim();
  if (bin == "bun") {
    if (/(?:^|\s|\/)dev\/oracles\/(?:gaps|map)\.ts(?:\s|$)/.test(rest)) return true;
    if (/(?:^|\s|\/)(?:dev\/(?:check|unit)\.ts|client\/build\.ts|tests\/e2e\/(?:run|look)\.ts)(?:\s|$)/.test(rest)) return true;
    if (/^(?:-\S+\s+)*(?:test(?:\s|$)|run\s+(?:test|test:e2e|check|typecheck|build|lint|format|look)(?:\s|$))/.test(rest)) return true;
    return false;
  }
  if (bin == "bunx") {
    return /^(?:-\S+\s+)*(?:tsc|tsgo|biome|vitest|e2e)(?:\s|$)/.test(rest);
  }
  if (bin == "node") {
    return /node_modules\/(?:\.bin\/(?:e2e|vitest|tsc|tsgo|effect-tsgo|biome)|(?:e2e|vitest)\/|typescript\/bin\/tsc(?:\s|$)|@typescript\/[^/\s]+\/lib\/tsc(?:\s|$)|@biomejs\/[^/\s]+\/biome(?:\s|$))/.test(
      rest
    );
  }
  return bin == "vitest" || bin == "e2e" || bin == "tsc" || bin == "tsgo" || bin == "effect-tsgo" || bin == "biome";
}

/**
 * Pure selection of heavy process roots and all their descendants to pause (SIGSTOP) during a gate run:
 * excludes `selfPid` (its ancestors and descendants), live `tests.lock` / `live.slots` trees, cooperative
 * `yields: true` slot holders, runs waiting in `tests.queue/` (with their callers), and processes already stopped (`T`)
 * or zombie (`Z`). Returns PIDs parent-first.
 */
export function heavyProcessesToPause(o: {
  entries: readonly PsEntry[];
  selfPid: number;
  dir?: string;
  protectedPids?: readonly number[];
  isAlive?: (pid: number, start: unknown) => boolean;
}): { roots: PsEntry[]; pids: number[] } {
  const byPid = new Map<number, PsEntry>();
  const children = new Map<number, number[]>();
  for (const e of o.entries) {
    byPid.set(e.pid, e);
    let list = children.get(e.ppid);
    if (!list) {
      list = [];
      children.set(e.ppid, list);
    }
    list.push(e.pid);
  }
  const addDescendants = (start: number, out: Set<number>) => {
    const queue = [start];
    while (queue.length) {
      const p = queue.shift()!;
      if (out.has(p)) continue;
      out.add(p);
      for (const c of children.get(p) ?? []) queue.push(c);
    }
  };

  const excluded = new Set<number>();
  // Own process tree: self + all descendants first, then all ancestors.
  addDescendants(o.selfPid, excluded);
  for (let p = byPid.get(o.selfPid)?.ppid ?? 0, steps = 0; p > 1 && steps < 64; steps++) {
    excluded.add(p);
    p = byPid.get(p)?.ppid ?? 0;
  }

  const protect = new Set<number>(o.protectedPids ?? []);
  if (o.dir && !o.protectedPids) {
    const isAlive = o.isAlive ?? alive;
    const tLock = activeLock(o.dir, "tests", isAlive);
    if (tLock) protect.add(tLock.pid);
    for (const h of liveSlotHolders(o.dir, "live", isAlive)) protect.add(h.pid);
    // (A gaps run in its slot is paused like the rest: yielding, it ran on the faults in hand through the gate.)
    for (const h of liveSlotHolders(o.dir, "check", isAlive)) if (h.yields) protect.add(h.pid);
  }
  for (const pid of protect) addDescendants(pid, excluded);
  // A run that waits in the tests' queue uses nothing: paused, an agent's shell lost it (exit 143). It and its callers stay.
  if (o.dir && !o.protectedPids) {
    const isAlive = o.isAlive ?? alive;
    const queue = join(o.dir, "jobs", "tests.queue");
    for (const name of existsSync(queue) ? readdirSync(queue) : []) {
      try {
        const t = JSON.parse(readFileSync(join(queue, name), "utf8")) as { pid: number; pidStart: string | null };
        if (!isAlive(t.pid, t.pidStart)) continue;
        addDescendants(t.pid, excluded);
        for (let p = byPid.get(t.pid)?.ppid ?? 0, steps = 0; p > 1 && steps < 64; steps++, p = byPid.get(p)?.ppid ?? 0) excluded.add(p);
      } catch {}
    }
  }

  const matched = new Map<number, PsEntry>();
  for (const e of o.entries) {
    if (excluded.has(e.pid)) continue;
    if (/[TZ]/.test(e.stat)) continue;
    if (isHeavyJobCommand(e.args)) matched.set(e.pid, e);
  }

  // Keep only top-most matched roots (skip matched children whose parent is also matched) for clean logging.
  const roots: PsEntry[] = [];
  for (const e of matched.values()) {
    let anc = e.ppid;
    let covered = false;
    for (let steps = 0; anc > 1 && steps < 64; steps++) {
      if (matched.has(anc)) {
        covered = true;
        break;
      }
      anc = byPid.get(anc)?.ppid ?? 0;
    }
    if (!covered) roots.push(e);
  }

  // Collect roots + all non-excluded, non-stopped descendants parent-first so parents pause before spawning more children.
  const pids: number[] = [];
  const seen = new Set<number>();
  for (const r of roots) {
    const queue = [r.pid];
    while (queue.length) {
      const p = queue.shift()!;
      if (seen.has(p) || excluded.has(p)) continue;
      const entry = byPid.get(p);
      if (!entry || /[TZ]/.test(entry.stat)) continue;
      seen.add(p);
      pids.push(p);
      for (const c of children.get(p) ?? []) queue.push(c);
    }
  }
  return { roots, pids };
}

export interface PauseGuard {
  /** Number of distinct PIDs paused over the lifetime of this guard. */
  pausedCount(): number;
  /** Short summaries of paused heavy root commands (for telemetry). */
  pausedCommands(): string[];
  /** Resumes all paused PIDs (SIGCONT), stops the watchdog, and removes signal/exit handlers. Idempotent. */
  resume(): void;
}

/**
 * Branch-independent gate protection: pauses (SIGSTOP) any heavy test/oracle/check processes outside `.erga/jobs`
 * cooperative slots (including their worker children) for the gate's duration, sweeps periodically to catch jobs
 * launched mid-gate, and guarantees SIGCONT on normal return, exit, signal, or crash (via a POSIX watchdog).
 */
export function pauseHeavyJobs(o: {
  dir: string;
  log: (line: string) => void;
  /** What pauses them (a gate), told to each paused run at its resume (dev/paused.ts). */
  what?: string;
  mark?: (pid: number, by: string) => void;
  pollMs?: number;
  readPs?: () => string;
  signal?: (pid: number, sig: "SIGSTOP" | "SIGCONT") => void;
  isAlive?: (pid: number, start: unknown) => boolean;
}): PauseGuard {
  if (process.env.ERGA_NO_LOAD_WAIT == "1" || process.platform == "win32") {
    return { pausedCount: () => 0, pausedCommands: () => [], resume() {} };
  }
  const readPs =
    o.readPs ??
    (() => Bun.spawnSync(["ps", "-axo", "pid=,ppid=,stat=,etime=,args="], { stdout: "pipe", stderr: "ignore" }).stdout.toString());
  const sendSig =
    o.signal ??
    ((pid: number, sig: "SIGSTOP" | "SIGCONT") => {
      try {
        process.kill(pid, sig);
      } catch {}
    });

  const paused = new Set<number>();
  const loggedRoots = new Set<number>();
  const loggedCoop = new Set<number>();
  const rootCommands: string[] = [];
  let pidFile = "";
  let watchdog: ReturnType<typeof Bun.spawn> | null = null;
  let resumed = false;

  const ensureWatchdog = () => {
    if (!pidFile) pidFile = join(scratchRoot(), `erga-paused-${process.pid}-${Math.random().toString(36).slice(2, 6)}.pids`);
    try {
      writeFileSync(pidFile, `${[...paused].join("\n")}\n`);
    } catch {}
    if (!watchdog && !o.signal) {
      // Safety net: if this gate process is SIGKILLed, resume every paused PID within 1 s.
      watchdog = Bun.spawn(
        [
          "sh",
          "-c",
          'p="$1"; f="$2"; while kill -0 "$p" 2>/dev/null; do sleep 1; done; [ -f "$f" ] && { xargs kill -CONT < "$f" 2>/dev/null || true; rm -f "$f"; }',
          "_",
          String(process.pid),
          pidFile,
        ],
        { stdin: "ignore", stdout: "ignore", stderr: "ignore" }
      );
      watchdog.unref();
    }
  };

  const sweep = () => {
    if (resumed) return;
    for (const h of liveSlotHolders(o.dir, "check", o.isAlive)) {
      if (!h.yields || loggedCoop.has(h.pid)) continue;
      loggedCoop.add(h.pid);
      o.log(
        `NOTE  Cooperative check job during gate (${h.active === false ? "yielded" : "yielding"}): ${h.pid} (${h.command.slice(0, 80)})`
      );
    }
    const entries = parsePsTable(readPs());
    const { roots, pids } = heavyProcessesToPause({ entries, selfPid: process.pid, dir: o.dir, isAlive: o.isAlive });
    const fresh = pids.filter((p) => !paused.has(p));
    if (!fresh.length) return;
    for (const p of fresh) paused.add(p);
    ensureWatchdog();
    for (const p of fresh) {
      (o.mark ?? markPaused)(p, o.what ?? `the gate of pid ${process.pid}`);
      sendSig(p, "SIGSTOP");
    }
    const newRoots = roots.filter((r) => !loggedRoots.has(r.pid));
    for (const r of newRoots) {
      loggedRoots.add(r.pid);
      rootCommands.push(`${r.pid}:${r.args.slice(0, 100)}`);
    }
    if (newRoots.length) {
      // A root with no parent (pid 1) may be what a run that ended left behind: it is named, to be found and stopped.
      const desc = newRoots
        .map(
          (r) =>
            `${r.pid} (${r.args.slice(0, 80)})${isStrayRun(r) ? ` [STRAY: ${Math.round(r.age / 60)} min with no parent; its owner stops it]` : r.ppid == 1 ? " [no parent: left behind?]" : ""}`
        )
        .join(", ");
      o.log(
        `NOTE  Paused ${fresh.length} heavy process(es) during gate: ${desc}. A wait that says exit 145 for a paused child is the pause: not a failure, never retry on it; it resumes after the gate.`
      );
    }
  };

  const timer = setInterval(sweep, o.pollMs ?? 2_000);
  timer.unref();

  const onSig = (sig: NodeJS.Signals) => {
    resume();
    process.kill(process.pid, sig);
  };
  const onSigInt = () => onSig("SIGINT");
  const onSigTerm = () => onSig("SIGTERM");
  const onSigHup = () => onSig("SIGHUP");

  const resume = () => {
    if (resumed) return;
    resumed = true;
    clearInterval(timer);
    process.off("exit", resume);
    process.off("SIGINT", onSigInt);
    process.off("SIGTERM", onSigTerm);
    process.off("SIGHUP", onSigHup);
    if (paused.size) {
      for (const p of paused) sendSig(p, "SIGCONT");
      o.log(`NOTE  Resumed ${paused.size} paused heavy process(es) after gate.`);
    }
    if (pidFile) rmSync(pidFile, { force: true });
    if (watchdog) {
      try {
        watchdog.kill("SIGKILL");
      } catch {}
      watchdog = null;
    }
  };

  process.once("exit", resume);
  process.once("SIGINT", onSigInt);
  process.once("SIGTERM", onSigTerm);
  process.once("SIGHUP", onSigHup);
  sweep();

  return {
    pausedCount: () => paused.size,
    pausedCommands: () => [...rootCommands],
    resume,
  };
}
