// dev/turn.ts: one run of `bun run test` at a time. A run waits while another holds the lock or an older ticket waits,
// says its place one time, and goes when the lock is free; the lock holder's own child has its turn already.

import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { markErgaNoIndex, markNoIndex, scratchRoot } from "../../../deploy/root";
import { lockPath, takeLock } from "../../../dev/workflow/jobs";
import { ownStart } from "../../../dev/workflow/pid";
import { recordLoadSpike, telemetryPath } from "../../../dev/workflow/telemetry";
import {
  activeSlots,
  checkUnitJobs,
  gapsDefaultJobs,
  isLoadSpike,
  machineActive,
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
  expect(said[0]).toContain("waiting for gaps slot: place 1 in queue (limit 1");
  expect(got2).toBe(false);
  s1.free();
  const s2 = await p2;
  expect(s2.waitedMs).toBeGreaterThan(0);
  s2.free();
  expect(activeSlots(d, "gaps")).toEqual([]);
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
