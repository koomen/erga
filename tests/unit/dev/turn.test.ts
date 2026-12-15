// dev/turn.ts: one run of `bun run test` at a time. A run waits while another holds the lock or an older ticket waits,
// says its place one time, and goes when the lock is free; the lock holder's own child has its turn already.

import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { markErgaNoIndex, markNoIndex, scratchRoot } from "../../../deploy/root";
import { markPaused, takePauseNote } from "../../../dev/paused";
import { lockPath, takeLock } from "../../../dev/workflow/jobs";
import { alive, ownStart, processStart } from "../../../dev/workflow/pid";
import { recordLoadSpike, telemetryPath } from "../../../dev/workflow/telemetry";
import {
  activeSlots,
  checkUnitJobs,
  GATE_RUNS,
  gapsDefaultJobs,
  heavyProcessesToPause,
  isHeavyJobCommand,
  isLoadSpike,
  machineActive,
  parsePsTable,
  pauseHeavyJobs,
  SlotWaitTooLong,
  takeSlot,
  takeTurn,
  waitUntilClear,
} from "../../../dev/turn";

const dir = () => mkdtempSync(join(tmpdir(), "erga-turn-"));

test("a free machine gives the turn at once, and frees the lock after", async () => {
  const d = dir();
  const said: string[] = [];
  const turn = await takeTurn({ dir: d, what: "a run", log: (l) => said.push(l) });
  expect(existsSync(lockPath(d, "tests"))).toBe(true);
  expect(said).toEqual([]);
  turn.free();
  expect(existsSync(lockPath(d, "tests"))).toBe(false);
  expect(readdirSync(join(d, "jobs", "tests.queue"))).toEqual([]);
});

test("a run waits for the holder, says its place one time, and goes when the lock is free", async () => {
  const d = dir();
  const free = takeLock(d, "tests", "the gate's run");
  const said: string[] = [];
  let got = false;
  const waiting = takeTurn({ dir: d, what: "a run", log: (l) => said.push(l), pollMs: 5, parents: [] }).then((t) => ((got = true), t));
  while (!said.length) await Bun.sleep(1);
  expect(said).toEqual([expect.stringMatching(/^waiting for the tests' turn: place 1 in the queue, about \d+ s/)]);
  expect(got).toBe(false);
  free();
  const turn = await waiting;
  expect(said.length).toBe(1);
  expect(turn.waitedMs).toBeGreaterThan(0);
  turn.free();
});

test("an older ticket goes first; the ticket of a process that is gone does not count", async () => {
  const d = dir();
  const queue = join(d, "jobs", "tests.queue");
  mkdirSync(queue, { recursive: true });
  writeFileSync(join(queue, "000000000000001-1"), JSON.stringify({ pid: process.pid, pidStart: ownStart() }));
  writeFileSync(join(queue, "000000000000002-2"), JSON.stringify({ pid: 999_999_999, pidStart: "never" }));
  const said: string[] = [];
  let got = false;
  const waiting = takeTurn({ dir: d, what: "a run", log: (l) => said.push(l), pollMs: 5, parents: [] }).then((t) => ((got = true), t));
  while (!said.length) await Bun.sleep(1);
  expect(said[0]).toContain("place 2 in the queue");
  expect(got).toBe(false);
  rmSync(join(queue, "000000000000001-1"));
  (await waiting).free();
  expect(readdirSync(queue)).toEqual([]);
});

test("a run that the lock's holder started has its turn already", async () => {
  const d = dir();
  const free = takeLock(d, "tests", "the gate's run");
  const turn = await takeTurn({ dir: d, what: "its bun run test", log: () => {}, parents: [process.pid] });
  expect(turn.waitedMs).toBe(0);
  turn.free();
  expect(existsSync(lockPath(d, "tests"))).toBe(true);
  free();
});

test("sizing and spike helpers cap gaps workers, throttle quick checks under load, and detect spikes", () => {
  expect(gapsDefaultJobs(16)).toBe(4);
  expect(gapsDefaultJobs(32)).toBe(4);
  expect(gapsDefaultJobs(4)).toBe(1);
  expect(checkUnitJobs(16, { busy: false, load1m: 10 })).toBe(6);
  expect(checkUnitJobs(16, { busy: true, load1m: 5 })).toBe(2);
  expect(checkUnitJobs(16, { busy: false, load1m: 25 })).toBe(2);
  expect(isLoadSpike(31.9, 16)).toBe(false);
  expect(isLoadSpike(32, 16)).toBe(true);
  expect(isLoadSpike(24, 8)).toBe(true);
});

test("two test runs at once on the machine: a third waits, says how many are ahead, and goes when one ends", async () => {
  const d = dir();
  const gate = (what: string, log: (l: string) => void = () => {}) =>
    takeSlot({ dir: d, kind: "gate", limit: GATE_RUNS, what, log, pollMs: 5, parents: [] });
  // (A run whose process is gone holds nothing.)
  mkdirSync(join(d, "jobs", "gate.slots"), { recursive: true });
  writeFileSync(
    join(d, "jobs", "gate.slots", "000000000000001-dead.json"),
    JSON.stringify({ pid: 999_999_999, pidStart: "gone", command: "dead", started: "2026-01-01T00:00:00Z", held: true })
  );
  const first = await gate("run 1");
  await gate("run 2");
  const said: string[] = [];
  let third = false;
  const p3 = gate("run 3", (l) => said.push(l)).then((t) => {
    third = true;
    return t;
  });
  while (!said.length) await Bun.sleep(1);
  expect(said[0]).toBe("waiting for a gate slot (1 ahead; 2 at once on this machine)");
  expect(third).toBe(false);
  first.free();
  (await p3).free();
  expect(third).toBe(true);
});

test("the run that holds tests.lock takes a gate slot at once, while stopped runs hold both", async () => {
  const d = dir();
  const gate = (what: string, first?: boolean) =>
    takeSlot({ dir: d, kind: "gate", limit: GATE_RUNS, what, first, log: () => {}, pollMs: 5, parents: [], giveUpMs: 1000 });
  await gate("run 1");
  await gate("run 2");
  const t = await gate("the gate's run", true);
  // (Sorted: two slots taken in the same millisecond list in a random order.)
  expect(
    activeSlots(d, "gate")
      .map((h) => h.command)
      .sort()
  ).toEqual(["run 1", "run 2", "the gate's run"]);
  t.free();
  expect(await gate("run 3").catch((e) => e)).toBeInstanceOf(SlotWaitTooLong);
});

test("runs that a gate stopped are not ahead: a run takes a slot while stopped runs hold both and one waits", async () => {
  const d = dir();
  const folder = join(d, "jobs", "gate.slots");
  mkdirSync(folder, { recursive: true });
  const runs = [Bun.spawn(["sleep", "60"]), Bun.spawn(["sleep", "60"]), Bun.spawn(["sleep", "60"])];
  try {
    // Two hold both slots and one waits before this run; a gate stopped all three (pauseHeavyJobs).
    runs.forEach((r, i) => {
      writeFileSync(
        join(folder, `00000000000000${i}-run.json`),
        JSON.stringify({ pid: r.pid, pidStart: processStart(r.pid), command: `run ${i}`, started: "2026-01-01T00:00:00Z", held: i < 2 })
      );
      process.kill(r.pid, "SIGSTOP");
    });
    const t = await takeSlot({
      dir: d,
      kind: "gate",
      limit: GATE_RUNS,
      what: "a run",
      log: () => {},
      pollMs: 5,
      parents: [],
      giveUpMs: 3000,
    });
    t.free();
  } finally {
    for (const r of runs) r.kill("SIGKILL");
  }
});

test("takeSlot caps concurrent heavy jobs in FIFO order and reaps dead processes", async () => {
  const d = dir();
  const folder = join(d, "jobs", "gaps.slots");
  mkdirSync(folder, { recursive: true });
  writeFileSync(
    join(folder, "000000000000001-dead.json"),
    JSON.stringify({ pid: 999_999_999, pidStart: "gone", command: "dead", started: "2026-01-01T00:00:00Z" })
  );
  const s1 = await takeSlot({ dir: d, kind: "gaps", limit: 1, what: "gaps 1", log: () => {}, pollMs: 5, parents: [] });
  expect(activeSlots(d, "gaps").length).toBe(1);
  expect(machineActive(d).gaps).toBe(1);

  const said: string[] = [];
  let got2 = false;
  const p2 = takeSlot({ dir: d, kind: "gaps", limit: 1, what: "gaps 2", log: (l) => said.push(l), pollMs: 5, parents: [] }).then((t) => {
    got2 = true;
    return t;
  });
  while (!said.length) await Bun.sleep(1);
  expect(said[0]).toContain("waiting for a gaps slot (1 ahead; 1 at once");
  expect(got2).toBe(false);
  // Queued waiter stays invisible to machineActive() until it actually acquires the slot.
  expect(machineActive(d).gaps).toBe(1);
  // Cooperatively yielding marks the active holder inactive without releasing FIFO ownership.
  s1.setActive?.(false);
  expect(machineActive(d).gaps).toBe(0);
  s1.setActive?.(true);
  expect(machineActive(d).gaps).toBe(1);
  s1.free();
  const s2 = await p2;
  expect(s2.waitedMs).toBeGreaterThan(0);
  s2.free();
  expect(activeSlots(d, "gaps")).toEqual([]);
});

test("takeSlot with a lane waits only for its own lane: a branch's gaps run never waits for another branch's", async () => {
  const d = dir();
  const take = (lane: string, said: string[] = []) =>
    takeSlot({ dir: d, kind: "gaps", limit: 1, lane, what: `gaps ${lane}`, log: (l) => said.push(l), pollMs: 5, parents: [] });
  const a = await take("/wt/a");
  const said: string[] = [];
  const a2 = take("/wt/a", said);
  while (!said.length) await Bun.sleep(1);
  expect(said[0]).toContain("(1 ahead;");
  // Branch b's run starts at once, beside a's run and before a's waiter.
  const b = await take("/wt/b");
  expect(b.waitedMs).toBeLessThan(500);
  b.free();
  a.free();
  (await a2).free();
});

test("takeSlot never hands a live holder's slot to a waiter: it takes over only from a dead pid", async () => {
  // 2026-12-11: a waiter took the gaps slot after 120 s while its holder ran on, and five gaps runs held it at once.
  const d = dir();
  const folder = join(d, "jobs", "gaps.slots");
  mkdirSync(folder, { recursive: true });
  const holder = 4_000_001;
  const running = new Set([holder]);
  writeFileSync(
    join(folder, "000000000000001-holder.json"),
    JSON.stringify({ pid: holder, pidStart: "x", command: "gaps 1", started: "2026-01-01T00:00:00Z", active: true, held: true })
  );
  const isAlive = (pid: number) => pid == process.pid || running.has(pid);
  let got = false;
  const waiting = takeSlot({ dir: d, kind: "gaps", limit: 1, what: "gaps 2", log: () => {}, pollMs: 5, parents: [], isAlive }).then((t) => {
    got = true;
    return t;
  });
  const end = Date.now() + 300;
  while (Date.now() < end && !got) await Bun.sleep(10);
  expect(got).toBe(false);
  // A waiter with a limit gives up (and leaves the queue); it never takes the slot.
  const late = takeSlot({ dir: d, kind: "gaps", limit: 1, what: "gaps 3", log: () => {}, pollMs: 5, parents: [], isAlive, giveUpMs: 30 });
  expect(await late.catch((e) => e)).toBeInstanceOf(SlotWaitTooLong);
  running.delete(holder);
  const t = await waiting;
  expect(activeSlots(d, "gaps").map((h) => h.command)).toEqual(["gaps 2"]);
  t.free();
});

test("a short gaps run waits only for a short holder and the short runs before it, never for a long run's place", async () => {
  // 2026-12-13: a run of a few faults waited 2 hours at place 4 behind whole-file runs of 5 hours each.
  const d = dir();
  const folder = join(d, "jobs", "gaps.slots");
  mkdirSync(folder, { recursive: true });
  const [holder, long] = [4_000_011, 4_000_012];
  const running = new Set([holder, long]);
  const entry = (name: string, pid: number, more: object) =>
    writeFileSync(join(folder, name), JSON.stringify({ pid, pidStart: "x", command: name, started: "2026-01-01T00:00:00Z", ...more }));
  entry("000000000000001-holder.json", holder, { active: false, held: true, small: true });
  entry("000000000000002-long.json", long, { active: false, held: false });
  const isAlive = (pid: number) => pid == process.pid || running.has(pid);
  const said: string[] = [];
  let got = false;
  const short = takeSlot({
    dir: d,
    kind: "gaps",
    limit: 1,
    small: true,
    what: "short",
    log: (l) => said.push(l),
    pollMs: 5,
    parents: [],
    isAlive,
  }).then((t) => {
    got = true;
    return t;
  });
  while (!said.length) await Bun.sleep(1);
  // (The holder keeps its slot while it yields to a gate.)
  expect(said[0]).toContain("(1 ahead;");
  expect(got).toBe(false);
  running.delete(holder);
  const t = await short;
  expect(activeSlots(d, "gaps", isAlive).map((h) => h.command)).toEqual(["short"]);
  t.free();
});

test("of two gaps runs that find the slot free at once, one gives it back; a half-written file is no holder", async () => {
  const d = dir();
  const folder = join(d, "jobs", "gaps.slots");
  mkdirSync(folder, { recursive: true });
  const long = 4_000_021;
  let running = true;
  const file = join(folder, "000000000000001-long.json");
  const entry = (more: object) =>
    writeFileSync(file, JSON.stringify({ pid: long, pidStart: "x", command: "long", started: "2026-01-01T00:00:00Z", ...more }));
  entry({ active: false, held: false, small: true });
  // (A write that a killed process left: not counted, and not a broken holder to remove.)
  writeFileSync(join(folder, "000000000000002-gone.json.tmp"), '{"pid": 4');
  // The long run takes its slot just after the short one looked at it, as a waiter.
  let claimed = false;
  const isAlive = (pid: number) => {
    // (Once the short one waits: its own file is there.)
    if (pid == long && !claimed && readdirSync(folder).filter((n) => n.endsWith(".json")).length == 2) {
      claimed = true;
      entry({ active: true, held: true, small: true });
    }
    return pid == process.pid || (pid == long && running);
  };
  let got = false;
  const short = takeSlot({
    dir: d,
    kind: "gaps",
    limit: 1,
    small: true,
    what: "short",
    log: () => {},
    pollMs: 5,
    parents: [],
    isAlive,
  }).then((t) => {
    got = true;
    return t;
  });
  const end = Date.now() + 200;
  while (Date.now() < end && !got) await Bun.sleep(10);
  expect(claimed).toBe(true);
  expect(got).toBe(false);
  expect(activeSlots(d, "gaps", isAlive).map((h) => h.command)).toEqual(["long"]);
  running = false;
  const t = await short;
  expect(activeSlots(d, "gaps", isAlive).map((h) => h.command)).toEqual(["short"]);
  expect(readdirSync(folder)).toContain("000000000000002-gone.json.tmp");
  t.free();
});

test("a short run goes beside a long one that holds the slot, and a long run waits for both", async () => {
  // 2026-12-14: one run of 10,866 faults held the slot for 3 hours, its workers idle, and short runs waited behind it.
  const d = dir();
  const folder = join(d, "jobs", "gaps.slots");
  mkdirSync(folder, { recursive: true });
  const long = 4_000_061;
  let running = true;
  // (Yielded to a gate, and of the code before the marks: no held mark, no small mark.)
  writeFileSync(
    join(folder, "000000000000001-long.json"),
    JSON.stringify({ pid: long, pidStart: "x", command: "long", started: "2026-01-01T00:00:00Z", yields: true, active: true })
  );
  const isAlive = (pid: number) => pid == process.pid || (pid == long && running);
  const t = await takeSlot({ dir: d, kind: "gaps", limit: 1, small: true, what: "short", log: () => {}, pollMs: 5, parents: [], isAlive });
  expect(activeSlots(d, "gaps", isAlive).map((h) => h.command)).toEqual(["long", "short"]);
  const said: string[] = [];
  const next = takeSlot({ dir: d, kind: "gaps", limit: 1, what: "next long", log: (l) => said.push(l), pollMs: 5, parents: [], isAlive });
  while (!said.length) await Bun.sleep(1);
  expect(said[0]).toContain("(2 ahead;");
  running = false;
  t.free();
  (await next).free();
});

test("a short run goes before an older long one that waits with no held mark: the older code ranks it first", async () => {
  // 2026-12-13 23:37Z: the queue of 10 stood still. A long run of the code before the held mark (it writes the mark only
  // once it holds) waited for two short runs, and they counted it as a holder.
  const d = dir();
  const folder = join(d, "jobs", "gaps.slots");
  mkdirSync(folder, { recursive: true });
  const long = 4_000_051;
  writeFileSync(
    join(folder, "000000000000001-long.json"),
    JSON.stringify({ pid: long, pidStart: "x", command: "long", started: "2026-01-01T00:00:00Z", yields: true, active: false })
  );
  const isAlive = (pid: number) => pid == process.pid || pid == long;
  const t = await takeSlot({ dir: d, kind: "gaps", limit: 1, small: true, what: "short", log: () => {}, pollMs: 5, parents: [], isAlive });
  expect(activeSlots(d, "gaps", isAlive).map((h) => h.command)).toEqual(["short"]);
  t.free();
});

test("a slot file with no held mark, an older run's, holds the slot; a run's file says where it runs and how far it is", async () => {
  // 2026-12-13: two runs that started before the held mark planted faults at once, and the newer code counted both as
  // waiters; the queue of 9 runs told no one which would end when.
  const d = dir();
  const folder = join(d, "jobs", "gaps.slots");
  mkdirSync(folder, { recursive: true });
  const old = 4_000_041;
  let running = true;
  writeFileSync(
    join(folder, "000000000000001-old.json"),
    JSON.stringify({ pid: old, pidStart: "x", command: "old", started: "2026-01-01T00:00:00Z", active: true })
  );
  // (And one after it, of the older code too, that waits: it waits for this one.)
  writeFileSync(
    join(folder, "999999999999999-waits.json"),
    JSON.stringify({ pid: old + 1, pidStart: "x", command: "waits", started: "2026-01-01T00:00:00Z", active: false })
  );
  const isAlive = (pid: number) => pid == process.pid || (pid == old && running) || pid == old + 1;
  const said: string[] = [];
  const mine = takeSlot({ dir: d, kind: "gaps", limit: 1, what: "mine", log: (l) => said.push(l), pollMs: 5, parents: [], isAlive });
  while (!said.length) await Bun.sleep(1);
  expect(said[0]).toContain("(1 ahead;");
  const file = () => JSON.parse(readFileSync(join(folder, readdirSync(folder).find((n) => !/old|waits/.test(n))!), "utf8"));
  expect(file()).toMatchObject({ held: false, cwd: process.cwd() });
  running = false;
  const t = await mine;
  const t0 = Date.now();
  t.progress?.(25, 100, 60_000);
  const { progress } = file();
  expect(progress).toMatchObject({ done: 25, total: 100 });
  expect(Math.abs(Date.parse(progress.eta) - (t0 + 180_000))).toBeLessThan(1_000);
  expect(Math.abs(Date.parse(progress.since) - (t0 - 60_000))).toBeLessThan(1_000);
  t.free();
});

test("a slot file renamed away between the listing and its look is no crash: it counts as gone", async () => {
  // 2026-12-13 20:07Z: two slot-takers at once; one's .tmp was renamed into place after the other listed the folder, and
  // `bun erga live` stopped with "undefined is not an object (evaluating ...mtimeMs)".
  const d = dir();
  const folder = join(d, "jobs", "gaps.slots");
  mkdirSync(folder, { recursive: true });
  const other = 4_000_031;
  const tmp = join(folder, "000000000000002-other.json.tmp");
  writeFileSync(
    join(folder, "000000000000001-first.json"),
    JSON.stringify({ pid: other, pidStart: "x", command: "first", started: "2026-01-01T00:00:00Z" })
  );
  writeFileSync(tmp, "{}");
  // (Its write ends while this one, waiting, looks at the entry before it.)
  const isAlive = (pid: number) => {
    if (existsSync(tmp) && readdirSync(folder).length == 3) renameSync(tmp, join(folder, "000000000000002-other.json"));
    return pid == process.pid;
  };
  const t = await takeSlot({ dir: d, kind: "gaps", limit: 1, what: "mine", log: () => {}, pollMs: 5, parents: [], isAlive });
  expect(activeSlots(d, "gaps", isAlive).map((h) => h.command)).toEqual(["mine"]);
  t.free();
});

test("alive: a process that is there and a ps that could not run keeps its turn; another start or no process does not", () => {
  expect(alive(process.pid, "x", () => null)).toBe(true);
  expect(alive(process.pid, "x", () => "y")).toBe(false);
  expect(alive(process.pid, ownStart(), processStart)).toBe(true);
  expect(alive(999_999_999, "x", () => null)).toBe(false);
  expect(alive(process.pid, null, () => null)).toBe(false);
});

test("waitUntilClear and takeTurn yield to active live slots and skip ancestor locks", async () => {
  const d = dir();
  const live = await takeSlot({ dir: d, kind: "live", limit: 2, what: "live staging", log: () => {}, pollMs: 5, parents: [] });
  // Ancestor holding tests.lock never deadlocks waitUntilClear.
  const testsFree = takeLock(d, "tests", "parent gate");
  const ancWait = await waitUntilClear({
    dir: d,
    locks: ["tests"],
    what: "child gaps",
    log: () => {},
    pollMs: 5,
    parents: [process.pid],
  });
  expect(ancWait).toBe(0);
  testsFree();

  // takeTurn yields while a live slot is active (from another process), then acquires tests.lock once live ends.
  const folder = join(d, "jobs", "live.slots");
  live.free();
  const liveFile = join(folder, "000000000000001-live.json");
  writeFileSync(liveFile, JSON.stringify({ pid: 424242, pidStart: "x", command: "live", started: "2026-01-01T00:00:00Z" }));
  const said: string[] = [];
  let gotTurn = false;
  const liveAlive = (pid: number) => pid == 424242 || pid == process.pid;
  const pendingTurn = takeTurn({
    dir: d,
    what: "agent gate",
    log: (l) => said.push(l),
    pollMs: 5,
    parents: [],
    isAlive: liveAlive,
  }).then((t) => {
    gotTurn = true;
    return t;
  });
  while (!said.length) await Bun.sleep(1);
  expect(said[0]).toContain("waiting for live (1 active)");
  expect(gotTurn).toBe(false);
  rmSync(liveFile);
  const turn = await pendingTurn;
  expect(turn.waitedMs).toBeGreaterThan(0);
  turn.free();
});

test("recordLoadSpike appends a load_spike event only above threshold", () => {
  const d = dir();
  expect(recordLoadSpike(d, { trigger: "gate:start", cores: 16, load: [12, 10, 9] })).toBe(false);
  expect(existsSync(telemetryPath(d))).toBe(false);
  expect(recordLoadSpike(d, { trigger: "gate:start", cores: 16, load: [45.25, 31.1, 22.0], active: { tests: true, live: 1 } })).toBe(true);
  const row = JSON.parse(readFileSync(telemetryPath(d), "utf8").trim()) as Record<string, unknown>;
  expect(row.kind).toBe("load_spike");
  expect(row.trigger).toBe("gate:start");
  expect(row.load1m).toBe(45.25);
  expect(row.active).toEqual({ tests: true, live: 1 });
});

test("markNoIndex and scratchRoot place Spotlight exclusion markers on macOS without creating missing dirs", () => {
  const root = dir();
  const existing = join(root, ".build");
  const erga = join(root, ".erga");
  mkdirSync(existing);
  mkdirSync(erga);
  markErgaNoIndex(root, erga);
  markNoIndex(join(root, "does-not-exist"));
  expect(existsSync(join(root, "does-not-exist"))).toBe(false);
  if (process.platform == "darwin") {
    expect(existsSync(join(existing, ".metadata_never_index"))).toBe(true);
    expect(existsSync(join(erga, ".metadata_never_index"))).toBe(true);
    expect(scratchRoot()).toBe("/private/tmp/erga.noindex");
    expect(existsSync("/private/tmp/erga.noindex/.metadata_never_index")).toBe(true);
  }
});

test("isHeavyJobCommand and heavyProcessesToPause select unslotted heavy trees and protect gate, live, shells, and yielding slots", () => {
  expect(isHeavyJobCommand("/Users/x/.bun/bin/bun dev/oracles/gaps.ts server/app.ts --oracle a.oracle.test.ts")).toBe(true);
  expect(isHeavyJobCommand("/Users/x/.bun/bin/bun dev/oracles/map.ts --scores")).toBe(true);
  expect(isHeavyJobCommand("bun test tests/unit/a.test.ts")).toBe(true);
  expect(isHeavyJobCommand("bun -b test tests/unit/a.test.ts")).toBe(true);
  expect(isHeavyJobCommand("bun run check")).toBe(true);
  expect(isHeavyJobCommand("bun run typecheck")).toBe(true);
  expect(isHeavyJobCommand("node_modules/.bin/effect-tsgo tsc -p .")).toBe(true);
  expect(isHeavyJobCommand("bun run build")).toBe(true);
  expect(isHeavyJobCommand("bun client/build.ts --inline")).toBe(true);
  expect(isHeavyJobCommand("bunx tsc --noEmit")).toBe(true);
  expect(isHeavyJobCommand("/repo/node_modules/@typescript/typescript-darwin-arm64/lib/tsc --noEmit")).toBe(true);
  expect(isHeavyJobCommand("/repo/node_modules/@biomejs/cli-darwin-arm64/biome format .")).toBe(true);
  expect(isHeavyJobCommand("/opt/homebrew/bin/node /tmp/w/node_modules/.bin/e2e run")).toBe(true);
  expect(isHeavyJobCommand("/opt/homebrew/bin/node /tmp/w/node_modules/typescript/bin/tsc -p .")).toBe(true);
  expect(isHeavyJobCommand("vitest run")).toBe(true);
  // Shells, live rounds, bridges, IDE language servers, and agent processes are never matched.
  expect(isHeavyJobCommand("/opt/homebrew/bin/bash -c 'bun erga test foo && bun dev/oracles/gaps.ts'")).toBe(false);
  expect(isHeavyJobCommand("bun erga live staging.erga.dev")).toBe(false);
  expect(isHeavyJobCommand("bun deploy/live/checks.ts")).toBe(false);
  expect(isHeavyJobCommand("bun bridge/cli.ts erga-bridge")).toBe(false);
  expect(isHeavyJobCommand("biome lsp-proxy")).toBe(false);
  expect(isHeavyJobCommand("biome __run_server")).toBe(false);
  expect(isHeavyJobCommand("tsgo --lsp --stdio")).toBe(false);
  expect(
    isHeavyJobCommand(
      "/opt/homebrew/bin/node /Users/x/.local/share/nvim/mason/packages/typescript-language-server/node_modules/typescript/lib/tsserver.js --serverMode partialSemantic"
    )
  ).toBe(false);
  expect(
    isHeavyJobCommand(
      "/opt/homebrew/bin/node --max-old-space-size=3072 /Users/x/.local/share/nvim/mason/packages/vtsls/node_modules/@vtsls/language-server/node_modules/typescript/lib/tsserver.js"
    )
  ).toBe(false);
  expect(isHeavyJobCommand("bun start")).toBe(false);

  const psText = [
    "  100     1 S 00:05    /bin/zsh",
    "  200   100 S 00:05    bun dev/workflow/test-run.ts", // gate (self)
    "  201   200 S 00:05    bun tests/e2e/run.ts", // gate child
    "  202   201 S 00:05    node /tmp/node_modules/.bin/e2e run", // gate grandchild
    "  300     1 S 00:05    bun dev/oracles/gaps.ts --oracle old-branch.oracle.test.ts", // unslotted rogue gaps.ts!
    "  301   300 R 00:05    /Users/x/.bun/bin/bun run /repo/dev/oracles/gaps.ts", // rogue worker 1
    "  302   300 R 00:05    /Users/x/.bun/bin/bun run /repo/dev/oracles/gaps.ts", // rogue worker 2
    "  400     1 S 00:05    bun dev/oracles/gaps.ts --oracle yielding.oracle.test.ts", // cooperative slot holder
    "  401   400 S 00:05    /Users/x/.bun/bin/bun run /repo/dev/oracles/gaps.ts", // cooperative worker
    "  500     1 S 00:05    bun erga live staging.erga.dev", // live slot holder
    "  501   500 S 00:05    node /tmp/node_modules/.bin/e2e run", // child of live
    "  600     1 T 00:05    bun test already-stopped.test.ts", // already stopped
    "  700     1 S 00:05    bun test unslotted-unit.test.ts", // unslotted bun test
  ].join("\n");
  const entries = parsePsTable(psText);
  expect(entries.length).toBe(13);

  const d = dir();
  const gapsFolder = join(d, "jobs", "gaps.slots");
  const liveFolder = join(d, "jobs", "live.slots");
  mkdirSync(gapsFolder, { recursive: true });
  mkdirSync(liveFolder, { recursive: true });
  writeFileSync(
    join(gapsFolder, "0001-yielding.json"),
    JSON.stringify({ pid: 400, pidStart: "x", command: "gaps", started: "2026-01-01T00:00:00Z", active: true, yields: true })
  );
  writeFileSync(
    join(liveFolder, "0001-live.json"),
    JSON.stringify({ pid: 500, pidStart: "x", command: "live", started: "2026-01-01T00:00:00Z", active: true })
  );

  const sel = heavyProcessesToPause({ entries, selfPid: 200, dir: d, isAlive: () => true });
  // A gaps run in its slot stops too, with its workers: one that only yields runs on the faults it has in hand, and a
  // gate with a gaps run beside it failed 22% of the time against 14% (2026-12-11, 154 busy gate starts).
  expect(sel.roots.map((r) => r.pid)).toEqual([300, 400, 700]);
  // Parent-first order: 300 before its workers 301 & 302; gate (200..202), live (500..501), stopped (600) excluded.
  expect(sel.pids).toEqual([300, 301, 302, 400, 401, 700]);
});

test("pauseHeavyJobs pauses initial and mid-gate heavy jobs and resumes every PID once on resume()", async () => {
  const d = dir();
  const events: string[] = [];
  const logs: string[] = [];
  let scan = 0;
  const readPs = () => {
    scan++;
    return scan == 1
      ? `  9001     1 R 00:05    bun dev/oracles/gaps.ts --oracle a.oracle.test.ts\n  9002  9001 R 00:05    bun run /x/dev/oracles/gaps.ts\n`
      : `  9001     1 T 00:05    bun dev/oracles/gaps.ts --oracle a.oracle.test.ts\n  9002  9001 T 00:05    bun run /x/dev/oracles/gaps.ts\n  9003     1 R 00:05    bun test late.test.ts\n`;
  };
  const guard = pauseHeavyJobs({
    dir: d,
    log: (l) => logs.push(l),
    pollMs: 15,
    readPs,
    signal: (pid, sig) => events.push(`${sig}:${pid}`),
    mark: (pid, by) => events.push(`mark:${pid}:${by}`),
    what: "bun erga test: a branch",
  });
  expect(guard.pausedCount()).toBe(2);
  expect(events).toEqual(["mark:9001:bun erga test: a branch", "SIGSTOP:9001", "mark:9002:bun erga test: a branch", "SIGSTOP:9002"]);
  events.length = 0;
  // Wait for one periodic sweep to catch late-arriving PID 9003 mid-gate.
  const deadline = Date.now() + 2000;
  while (guard.pausedCount() < 3 && Date.now() < deadline) await Bun.sleep(5);
  expect(guard.pausedCount()).toBe(3);
  expect(events).toEqual(["mark:9003:bun erga test: a branch", "SIGSTOP:9003"]);
  expect(guard.pausedCommands().length).toBe(2);

  guard.resume();
  guard.resume(); // idempotent
  expect(events).toEqual(["mark:9003:bun erga test: a branch", "SIGSTOP:9003", "SIGCONT:9001", "SIGCONT:9002", "SIGCONT:9003"]);
  expect(logs.some((l) => l.includes("Paused 2 heavy"))).toBe(true);
  // A root with no parent is named as one: it may be a run's leftover (a stand-in alive 1.5 h, 2026-12-10).
  expect(logs.find((l) => l.includes("Paused 2 heavy"))).toContain(
    "9001 (bun dev/oracles/gaps.ts --oracle a.oracle.test.ts) [no parent: left behind?]"
  );
  expect(logs.some((l) => l.includes("Resumed 3 paused heavy"))).toBe(true);
});

/**
 * The stand-in heavy run of the next tests: a bun that ticks until it is killed. Trap: its argv names gaps.ts, so every
 * gate pauses it; a run of these tests that was cut short (killed, past its time limit) left one alive for 1.5 h
 * (2026-12-10). It ends by itself when its parent is gone (an orphan's parent is pid 1), and after 20 s whatever happens.
 */
const STAND_IN =
  'console.log("up"); setInterval(() => { if (process.ppid == 1) process.exit(); console.log("tick"); }, 30); setTimeout(() => process.exit(), 20_000);';

test("the stand-in run ends by itself when the test that started it is gone", async () => {
  if (process.platform == "win32") return;
  // A parent that starts the stand-in and is gone at once, as a test run that was killed.
  const parent = Bun.spawnSync(["sh", "-c", `bun -e '${STAND_IN}' -- dev/oracles/gaps.ts >/dev/null 2>&1 </dev/null & echo $!`], {
    stdout: "pipe",
    stderr: "ignore",
  });
  const pid = Number(parent.stdout.toString().trim());
  expect(pid).toBeGreaterThan(1);
  const alive = () => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const deadline = Date.now() + 3000;
  while (alive() && Date.now() < deadline) await Bun.sleep(20);
  const left = alive();
  if (left) process.kill(pid, "SIGKILL");
  expect(left).toBe(false);
});

test("pauseHeavyJobs really SIGSTOPs and SIGCONT-resumes a live subprocess without stranding it, and the run says it was paused", async () => {
  if (process.platform == "win32") return;
  const d = dir();
  // Spawn a real benign bun subprocess whose argv matches a test command (sleeps until signaled to exit).
  // It loads the unit tests' preload that tells a paused run (tests/helpers/paused-note.ts).
  const preload = join(import.meta.dirname, "../../helpers/paused-note.ts");
  const child = Bun.spawn(["bun", "--preload", preload, "-e", STAND_IN, "--", "dev/oracles/gaps.ts"], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  try {
    const reader = child.stdout.getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toContain("up");

    const guard = pauseHeavyJobs({
      dir: d,
      log: () => {},
      what: "bun erga test: a branch",
      pollMs: 5000,
      readPs: () => `  ${child.pid}     1 S 00:05    bun dev/oracles/gaps.ts --oracle fake.oracle.test.ts\n`,
    });
    expect(guard.pausedCount()).toBe(1);
    const statPaused = Bun.spawnSync(["ps", "-o", "stat=", "-p", String(child.pid)], { stdout: "pipe" })
      .stdout.toString()
      .trim();
    expect(statPaused).toContain("T");

    guard.resume();
    const readStat = () =>
      Bun.spawnSync(["ps", "-o", "stat=", "-p", String(child.pid)], { stdout: "pipe" })
        .stdout.toString()
        .trim();
    const deadline = Date.now() + 2000;
    let statAfter = readStat();
    while (Date.now() < deadline && (!statAfter || statAfter.includes("T"))) await Bun.sleep(5).then(() => (statAfter = readStat()));
    expect(statAfter).not.toContain("T");
    reader.releaseLock();
    const errs = child.stderr.getReader();
    let said = "";
    while (!said.includes("\n")) {
      const { value, done } = await errs.read();
      if (done) break;
      said += new TextDecoder().decode(value);
    }
    expect(said).toMatch(
      /^NOTE {2}paused \d+ s by a gate \(bun erga test: a branch\): a test's time limit counted those \d+ s too\. If a shell's wait said exit 145 for it, that was the pause: not a failure, never retry on it\.\n/
    );
    errs.releaseLock();
  } finally {
    try {
      process.kill(child.pid, "SIGCONT");
    } catch {}
    child.kill("SIGKILL");
    await child.exited;
  }
});

test("a browser-test run that a gate paused says so too: tests/e2e/run.ts reads its pause mark", () => {
  // 2026-12-11: stale-assets' run of open.e2e.ts and release.e2e.ts stood still 73 s in a gate and timed out, and said
  // nothing of the pause: only `bun test` preloads the note (bunfig.toml), and its mark stayed in the temp folder.
  const run = readFileSync(join(import.meta.dir, "../../e2e/run.ts"), "utf8");
  expect(run).toMatch(/^import "\.\.\/helpers\/paused-note(\.ts)?";$/m);
});

test("a paused run's note says how long and by what, one time", () => {
  const d = dir();
  markPaused(4242, "bun erga test: a branch", 1_000, d);
  expect(takePauseNote(4242, 50_400, d)).toBe(
    "NOTE  paused 49 s by a gate (bun erga test: a branch): a test's time limit counted those 49 s too. If a shell's wait said exit 145 for it, that was the pause: not a failure, never retry on it."
  );
  expect(takePauseNote(4242, 60_000, d)).toBeNull();
  expect(takePauseNote(4243, 60_000, d)).toBeNull();
});

test("heavyProcessesToPause skips check slots that declare yields:true while still pausing non-yielding checks", () => {
  const d = dir();
  const folder = join(d, "jobs", "check.slots");
  mkdirSync(folder, { recursive: true });
  writeFileSync(
    join(folder, "000000000000001-yielding.json"),
    JSON.stringify({
      pid: 7001,
      pidStart: null,
      command: "bun dev/check.ts --no-limit",
      started: "2026-12-09T00:00:00Z",
      active: true,
      yields: true,
    })
  );
  writeFileSync(
    join(folder, "000000000000002-legacy.json"),
    JSON.stringify({ pid: 7002, pidStart: null, command: "bun dev/check.ts --no-limit", started: "2026-12-09T00:00:00Z", active: true })
  );
  const entries = parsePsTable(
    [
      "  100     1 S 00:05    bun deploy/cli/main.ts test dev-velocity",
      " 7001     1 S 00:05    bun dev/check.ts --no-limit",
      " 7011  7001 S 00:05    bun test ./tests/unit/server/access.test.ts",
      " 7002     1 S 00:05    bun dev/check.ts --no-limit",
      " 7012  7002 S 00:05    bun test ./tests/unit/server/other.test.ts",
    ].join("\n")
  );
  const res = heavyProcessesToPause({ entries, selfPid: 100, dir: d, isAlive: () => true });
  expect(res.roots.map((r) => r.pid)).toEqual([7002]);
  expect(res.pids).toEqual([7002, 7012]);
});

test("heavyProcessesToPause leaves a run that waits in the tests' queue: it uses nothing, and an agent's shell lost it", () => {
  // (2026-12-10: runs of `bun run test <file>` in the queue, paused by a gate, ended with 143 in agents' shells.)
  const d = dir();
  const queue = join(d, "jobs", "tests.queue");
  mkdirSync(queue, { recursive: true });
  writeFileSync(join(queue, "000001796900000-9002"), JSON.stringify({ pid: 9002, pidStart: null }));
  const entries = parsePsTable(
    [
      "  100     1 S 00:05    bun deploy/cli/main.ts test dev-velocity",
      " 9001     1 S 00:05    bun run test tests/e2e/shell/offline.e2e.ts",
      " 9002  9001 S 00:05    bun tests/e2e/run.ts tests/e2e/shell/offline.e2e.ts",
      " 9101     1 S 00:05    bun run test tests/e2e/agent/tools.e2e.ts",
      " 9102  9101 S 00:05    bun tests/e2e/run.ts tests/e2e/agent/tools.e2e.ts",
    ].join("\n")
  );
  const res = heavyProcessesToPause({ entries, selfPid: 100, dir: d, isAlive: () => true });
  expect(res.pids).toEqual([9101, 9102]);
});

test("pauseHeavyJobs names a gaps or law run with no parent that has run 30 min or more as a stray", () => {
  const entries = parsePsTable("  9001     1 S    1-02:03:04 bun test x\n");
  expect(entries[0]!.age).toBe(((24 + 2) * 60 + 3) * 60 + 4);
  const logs: string[] = [];
  pauseHeavyJobs({
    dir: dir(),
    log: (l) => logs.push(l),
    pollMs: 5000,
    isAlive: () => true,
    readPs: () =>
      [
        " 8001     1 S    47:00 bun dev/oracles/gaps.ts --oracle dev/oracles/room/room.oracle.test.ts",
        " 8002     1 S    1:02:00 bun test dev/oracles/room/room.oracle.test.ts -t moves",
        " 8003     1 S    05:00 bun dev/oracles/gaps.ts --oracle dev/oracles/api/api.oracle.test.ts",
        " 8004  7000 S    47:00 bun test dev/oracles/edits/edits.oracle.test.ts",
        " 8005     1 S    47:00 bun test tests/unit/document/moves.test.ts",
      ].join("\n"),
    signal: () => {},
    mark: () => {},
  }).resume();
  const paused = logs.find((l) => l.includes("Paused"))!;
  expect(paused.match(/\d+ (?=\([^)]*\) \[STRAY)/g)).toEqual(["8001 ", "8002 "]);
  expect(paused).toContain("[STRAY: 62 min with no parent; its owner stops it]");
});

test("pauseHeavyJobs pauses a gaps run in its slot, and unslotted tsc/biome jobs", () => {
  const d = dir();
  const gapsFolder = join(d, "jobs", "gaps.slots");
  mkdirSync(gapsFolder, { recursive: true });
  writeFileSync(
    join(gapsFolder, "000000000000001-coop.json"),
    JSON.stringify({
      pid: 8001,
      pidStart: null,
      command: "gaps.ts dev/oracles/room/room-wire.oracle.test.ts",
      started: "2026-12-09T00:00:00Z",
      active: false,
      yields: true,
    })
  );
  const logs: string[] = [];
  const events: string[] = [];
  const guard = pauseHeavyJobs({
    dir: d,
    log: (l) => logs.push(l),
    pollMs: 5000,
    isAlive: () => true,
    readPs: () =>
      [
        " 8001     1 S 00:05    bun dev/oracles/gaps.ts --oracle dev/oracles/room/room-wire.oracle.test.ts",
        " 8002     1 R 00:05    /repo/node_modules/@typescript/typescript-darwin-arm64/lib/tsc --noEmit",
      ].join("\n"),
    signal: (pid, sig) => events.push(`${sig}:${pid}`),
    mark: () => {},
  });
  expect(events).toEqual(["SIGSTOP:8001", "SIGSTOP:8002"]);
  expect(logs.some((l) => l.includes("Cooperative gaps job"))).toBe(false);
  expect(logs.some((l) => l.includes("Paused 2 heavy process(es) during gate: 8001"))).toBe(true);
  // 2026-12-11: a retry loop took a paused child's exit 145 for a failure and started its gaps run 4 times.
  expect(
    logs.some((l) =>
      l.endsWith("A wait that says exit 145 for a paused child is the pause: not a failure, never retry on it; it resumes after the gate.")
    )
  ).toBe(true);
  guard.resume();
  expect(events).toEqual(["SIGSTOP:8001", "SIGSTOP:8002", "SIGCONT:8001", "SIGCONT:8002"]);
});
