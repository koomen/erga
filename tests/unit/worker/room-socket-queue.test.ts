// Per-socket FIFO ordering, 3 s throttled D1 checks, and revocation tombstones for DocumentObject room WebSockets
// (worker/objects/room-socket-queue.ts).

import { expect, test } from "bun:test";
import { memoryRefusals, ROOM_CHECK_MS, RoomSocketQueue, type RoomTab } from "../../../worker/objects/room-socket-queue.ts";

test("room frames stay in strict FIFO order under shuffled D1 delays and async reopen, and push evict during in-flight D1 drops all queued frames", async () => {
  let nowMs = 1_000_000;
  let grantLive = true;
  let userAllowed = true;
  let d1Calls = 0;
  const pending: (() => void)[] = [];
  const revokedEvents: { login: string; grant?: string }[] = [];

  const defer = (val: () => boolean) =>
    new Promise<boolean>((resolve) => {
      d1Calls++;
      pending.push(() => resolve(val()));
    });

  let seed = 0x1337_beef;
  const nextRand = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed;
  };
  const drainUntil = async <T>(p: Promise<T>): Promise<T> => {
    let done = false;
    const tracked = p.finally(() => {
      done = true;
    });
    while (!done) {
      if (pending.length > 0) {
        const batch = pending.splice(0);
        for (let i = batch.length - 1; i > 0; i--) {
          const j = nextRand() % (i + 1);
          [batch[i], batch[j]] = [batch[j]!, batch[i]!];
        }
        for (const fn of batch) fn();
      }
      await Promise.resolve();
    }
    return tracked;
  };

  const queue = new RoomSocketQueue<object>({
    refusals: memoryRefusals(),
    grantLive: () => defer(() => grantLive),
    userAllowed: () => defer(() => userAllowed),
    onUnsure: () => {},
    onRevoked: (login, grant) => {
      revokedEvents.push(grant != null ? { login, grant } : { login });
    },
    now: () => nowMs,
  });

  // 1. 30 rapid room frames with held async reopen() + shuffled D1 delays execute strictly 0..29 with only 1 D1 check (2 calls).
  const ws1 = {};
  const tab1: RoomTab = { grant: "g1", who: { login: "ada" } };
  const applied: number[] = [];
  let releaseReopen!: () => void;
  const reopenHold = new Promise<void>((r) => {
    releaseReopen = r;
  });

  const frames = Array.from({ length: 30 }, (_, i) =>
    queue.message(
      ws1,
      () => tab1,
      async () => {
        if (i == 0) await reopenHold;
        applied.push(i);
      }
    )
  );
  // Drain the initial D1 check on frame 0 while reopenHold keeps frame 0 suspended.
  while (pending.length === 0) await Promise.resolve();
  for (const fn of pending.splice(0)) fn();
  while (pending.length === 0) await Promise.resolve();
  for (const fn of pending.splice(0)) fn();
  await Promise.resolve();
  expect(applied).toEqual([]);
  releaseReopen();
  await drainUntil(Promise.all(frames));

  expect(applied).toEqual(Array.from({ length: 30 }, (_, i) => i));
  expect(d1Calls).toBe(2);

  // 2. Anonymous viewer tab (no `who`) triggers zero D1 calls.
  const anonWs = {};
  let anonRan = false;
  await queue.message(
    anonWs,
    () => ({}),
    async () => {
      anonRan = true;
    }
  );
  expect(anonRan).toBe(true);
  expect(d1Calls).toBe(2);

  // 3. Push evict() while frame 0's D1 check is in flight (pre-revoke read resolving `true`) must NOT re-populate checkedAt
  //    or execute frame 0 or any queued frames behind it!
  const ws2 = {};
  const tab2: RoomTab = { grant: "g2", who: { login: "ada" } };
  const leaked: number[] = [];
  const inflight2 = Array.from({ length: 6 }, (_, i) =>
    queue.message(
      ws2,
      () => tab2,
      async () => {
        leaked.push(i);
      }
    )
  );
  while (pending.length === 0) await Promise.resolve();
  const preRevokeCheck = pending.splice(0);
  expect(preRevokeCheck.length).toBe(1);

  // Revoke + push evict while D1 read is still in flight.
  queue.markEvicted("ada", "g2", [ws2]);

  // Pre-revoke D1 read now resolves `true` (and users.allowed also resolves `true`).
  for (const fn of preRevokeCheck) fn();
  await drainUntil(Promise.all(inflight2));
  expect(leaked).toEqual([]);

  // Even another message arriving immediately on ws2 is dropped synchronously.
  let lateRan = false;
  await queue.message(
    ws2,
    () => tab2,
    async () => {
      lateRan = true;
    }
  );
  expect(lateRan).toBe(false);

  // 4. Defense-in-depth: when 3 s elapse and grantLive returns false, ws1 is marked revoked and queued frames are dropped.
  grantLive = false;
  nowMs += ROOM_CHECK_MS;
  const afterRevoke: number[] = [];
  await drainUntil(
    Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        queue.message(
          ws1,
          () => tab1,
          async () => {
            afterRevoke.push(i);
          }
        )
      )
    )
  );
  expect(afterRevoke).toEqual([]);
  expect(revokedEvents).toEqual([{ login: "ada", grant: "g1" }]);

  // 5. Whole-user removal evicts human tab after 3 s check window.
  grantLive = true;
  userAllowed = false;
  nowMs += ROOM_CHECK_MS;
  const wsHuman = {};
  const tabHuman: RoomTab = { who: { login: "ada" } };
  let humanRan = false;
  await drainUntil(
    queue.message(
      wsHuman,
      () => tabHuman,
      async () => {
        humanRan = true;
      }
    )
  );
  expect(humanRan).toBe(false);
  expect(revokedEvents).toEqual([{ login: "ada", grant: "g1" }, { login: "ada" }]);
});

test("the refusals kept in the object's SQLite: one row a key, the later time kept, and dropped", async () => {
  const { Database } = await import("bun:sqlite");
  const { sqlRefusals } = await import("../../../worker/objects/room-checks.ts");
  const db = new Database(":memory:");
  const kept = sqlRefusals(<T>(q: string, ...p: (string | number)[]) => db.query(q).all(...p) as T[]);
  expect(kept.all()).toEqual([]);
  kept.put("u:bo", 1);
  kept.put("g:bo:g1", 2);
  kept.put("u:bo", 3);
  expect(kept.all().sort()).toEqual([
    ["g:bo:g1", 2],
    ["u:bo", 3],
  ]);
  kept.drop("u:bo");
  // Another object over the same storage (a wake) has what is left.
  expect(sqlRefusals(<T>(q: string, ...p: (string | number)[]) => db.query(q).all(...p) as T[]).all()).toEqual([["g:bo:g1", 2]]);
  // A deleted document's storage goes, and its table with it: nothing refused, nothing fails, and no table is made again.
  db.run("DROP TABLE room_refused");
  expect(kept.all()).toEqual([]);
  kept.drop("g:bo:g1");
  expect(db.query("SELECT name FROM sqlite_master WHERE name = 'room_refused'").all()).toEqual([]);
});

test("a room check that takes 250 ms or more is logged with each part's time, so a socket's wait for D1 shows", async () => {
  const lines: string[] = [];
  let clock = 1_000_000;
  // Each D1 answer comes after the time the test gives it.
  const takes: number[] = [];
  const later = async () => {
    clock += takes.shift()!;
    return true;
  };
  const queue = new RoomSocketQueue<object>({
    refusals: memoryRefusals(),
    grantLive: later,
    userAllowed: later,
    onUnsure: () => {},
    onRevoked: () => {},
    log: (l) => lines.push(l),
    now: () => clock,
  });
  const tab: RoomTab = { who: { login: "ada" }, grant: "g1" };
  takes.push(100, 149);
  await queue.message(
    {},
    () => tab,
    async () => {}
  );
  expect(lines).toEqual([]);
  clock += ROOM_CHECK_MS;
  takes.push(100, 150);
  await queue.message(
    {},
    () => tab,
    async () => {}
  );
  clock += ROOM_CHECK_MS;
  takes.push(1400, 1500);
  await queue.message(
    {},
    () => tab,
    async () => {}
  );
  expect(lines).toEqual([
    "  room check 250 ms (token 100 ms, person 150 ms): yes",
    "  room check 2900 ms (token 1400 ms, person 1500 ms): yes",
  ]);
});
