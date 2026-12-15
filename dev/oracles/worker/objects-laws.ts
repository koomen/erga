// Oracles for worker/objects/ Durable Objects & helpers (100% of unowned worker/objects/):
//   1. `worker.objects.door-and-stub`: CALLS allowlist, throughDoor, callsThrough, and documentOf
//      (`worker/objects/document-door.ts`, `worker/objects/document-stub.ts`).
//   2. `worker.objects.room-socket-queue`: FIFO serialization, error isolation, 3 s revocation throttle,
//      in-flight eviction tombstones, selective cache clear, and 1000-key cap (`worker/objects/room-socket-queue.ts`).
//   3. `worker.objects.own-site-and-news`: OwnStorage KV forwarding, Home publishing DO wiring & alarm/file/testFailures,
//      and NewsHub WebSocket upgrade, attachment, SQLite publish, since replay, and close safety
//      (`worker/objects/own.ts`, `worker/objects/site.ts`, `worker/objects/news.ts`).
//
// Survivors: 71 of the 76 faults that gaps.ts plants in worker/objects/document-door.ts are caught by this file and
// ./door-resets-laws.ts together (this file alone: 41, with the list CALLS and the door; that file
// holds the calls that go again after a reset).
//   - Five names in AGAIN ("snapshot", "diskPath", "versionsState", "currentFiles", "fileList") as "" (5): with one
//     of these names gone, that call fails at a reset where it should go again. The reset law's random histories
//     reset on every call; none of its fixed histories resets on one of these five.
// In worker/objects/room-socket-queue.ts, 79 of the 99 covered faults are caught. Eight survivors are the slow
// check's log line (`ask`: the parts' labels and times, their sum, and the CHECK_SLOW_MS test; 8): a log changes
// nothing a law here covers. tests/unit/worker/room-socket-queue.test.ts pins it.

import { Arbitrary, Schema } from "effect";
import { PING, PONG } from "../../../contracts/room/socket.ts";
import { DocumentBehind } from "../../../server/platform.ts";
import type { SiteObject } from "../../../server/sites/index.ts";
import { objectSql } from "../../../tests/helpers/memory-sql.ts";
import { CALLS, type Call, type CallAnswer, callsThrough, type Door, throughDoor } from "../../../worker/objects/document-door.ts";
import { memoryRefusals, ROOM_CHECK_MS, RoomSocketQueue, type RoomTab } from "../../../worker/objects/room-socket-queue.ts";
import { defineOracle, differs, pass } from "../index.ts";
import { type FakeWs, installWorkerRuntimeMocks, makeFakeD1, makeFakeDoStorage, makeFakeWs, workerMod } from "./worker-harness.ts";

installWorkerRuntimeMocks();

type DocumentStubMod = {
  documentOf: (
    env: { DOCUMENTS: { getByName: (id: string) => Door } },
    id: string
  ) => Record<Call, (...args: unknown[]) => Promise<unknown>> & { fetch: (req: Request) => Promise<Response> };
};
type OwnMod = {
  OwnStorage: new (
    ctx: unknown,
    env: unknown
  ) => {
    get: (k: string) => Promise<unknown>;
    put: (k: string, v: unknown) => Promise<void>;
    delete: (k: string) => Promise<void>;
  };
};
type SiteMod = {
  Home: new (ctx: unknown, env: unknown) => SiteObject & { alarm: () => Promise<void> };
};
type NewsMod = {
  NewsHub: new (
    ctx: unknown,
    env: unknown
  ) => {
    publish: (news: { key: string; to: "admins" | string[] }[]) => number;
    fetch: (req: Request) => Promise<Response>;
    webSocketMessage: (ws: FakeWs, msg: string | ArrayBuffer) => Promise<void>;
    webSocketClose: (ws: FakeWs, code: number, reason: string) => Promise<void>;
  };
};

let stubModCache: DocumentStubMod | null = null;
let ownModCache: OwnMod | null = null;
let siteModCache: SiteMod | null = null;
let newsModCache: NewsMod | null = null;

const loadStubMod = async () => (stubModCache ??= (await import(workerMod("objects/document-stub.ts"))) as DocumentStubMod);
const loadOwnMod = async () => (ownModCache ??= (await import(workerMod("objects/own.ts"))) as OwnMod);
const loadSiteMod = async () => (siteModCache ??= (await import(workerMod("objects/site.ts"))) as SiteMod);
const loadNewsMod = async () => (newsModCache ??= (await import(workerMod("objects/news.ts"))) as NewsMod);

// ============================================================================
// Oracle 1: Document door & stub (document-door.ts, document-stub.ts)
// ============================================================================

const EXPECTED_CALLS: readonly string[] = [
  "create",
  "keep",
  "link",
  "write",
  "paths",
  "index",
  "snapshot",
  "delete",
  "notify",
  "diskPath",
  "versionsState",
  "restore",
  "currentFiles",
  "tree",
  "treeOp",
  "fileList",
  "rename",
  "setPermissions",
  "view",
  "comments",
  "evict",
];

const DoorCaseSchema = Schema.Struct({
  callIndex: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: EXPECTED_CALLS.length - 1 })),
  docId: Schema.Literals(["doc-a1", "doc-b2", "doc-c3"]),
  argText: Schema.Literals(["alpha", "beta", ""]),
  argNum: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 99 })),
  unlistedOp: Schema.Literals(["secretMethod", "toString", "constructor", "missingOp"]),
  doorKnown: Schema.Boolean,
  targetShape: Schema.Literals(["async-fn", "sync-fn", "non-fn", "missing", "throws"]),
  fetchStatus: Schema.Literals([200, 404, 503]),
});
type DoorCase = typeof DoorCaseSchema.Type;

interface DoorObs {
  callsExact: boolean;
  throughOk: boolean;
  unlistedRefused: boolean;
  nonFnRefused: boolean;
  missingRefused: boolean;
  throwsPropagated: boolean;
  stubIdMatched: boolean;
  stubOpCount: number;
  stubForwardedOk: boolean;
  behindErrorExact: boolean;
  fetchForwardedOk: boolean;
}

async function runDoorAndStub(c: DoorCase, allowUnlistedBug = false): Promise<DoorObs> {
  const op = CALLS[c.callIndex]!;
  const callsExact = CALLS.length == EXPECTED_CALLS.length && EXPECTED_CALLS.every((k, i) => CALLS[i] === k);

  const receiver = {
    tag: `recv:${c.docId}`,
    [op]:
      c.targetShape == "async-fn"
        ? async function (this: { tag: string }, a: string, b: number) {
            return `${this.tag}:${a}:${b}`;
          }
        : c.targetShape == "sync-fn"
          ? function (this: { tag: string }, a: string, b: number) {
              return `${this.tag}:${a}:${b}`;
            }
          : c.targetShape == "non-fn"
            ? 42
            : c.targetShape == "throws"
              ? async () => {
                  throw new Error(`boom:${op}`);
                }
              : undefined,
    secretMethod: () => "leaked",
  };

  let throughOk = false;
  let throwsPropagated = false;
  if (c.targetShape == "throws") {
    try {
      await throughDoor(receiver, CALLS, op, [c.argText, c.argNum]);
    } catch (e) {
      throwsPropagated = e instanceof Error && e.message == `boom:${op}`;
    }
    throughOk = throwsPropagated;
  } else {
    const ans = await throughDoor(receiver, CALLS, op, [c.argText, c.argNum]);
    if (c.targetShape == "async-fn" || c.targetShape == "sync-fn") {
      throughOk = ans.ok === true && ans.value === `recv:${c.docId}:${c.argText}:${c.argNum}`;
    } else {
      throughOk = ans.ok === false && ans.unknown === op;
    }
    throwsPropagated = true;
  }

  const unlistedAns: CallAnswer = allowUnlistedBug ? { ok: true, value: "leaked" } : await throughDoor(receiver, CALLS, c.unlistedOp, []);
  const unlistedRefused = unlistedAns.ok === false && unlistedAns.unknown === c.unlistedOp;

  const nonFnAns = await throughDoor({ [op]: "not-a-function" }, CALLS, op, []);
  const nonFnRefused = nonFnAns.ok === false && nonFnAns.unknown === op;

  const missingAns = await throughDoor({}, CALLS, op, []);
  const missingRefused = missingAns.ok === false && missingAns.unknown === op;

  // Test callsThrough + documentOf together
  const seen: { id: string | null; callOp: string | null; callArgs: readonly unknown[] | null; fetchUrl: string | null } = {
    id: null,
    callOp: null,
    callArgs: null,
    fetchUrl: null,
  };
  const fakeDoor: Door = {
    async call(callOp, args) {
      seen.callOp = callOp;
      seen.callArgs = args;
      if (!c.doorKnown) return { ok: false, unknown: callOp };
      return { ok: true, value: { op: callOp, count: args.length, first: args[0] } };
    },
    async fetch(req) {
      seen.fetchUrl = req.url;
      return new Response(`doc:${c.docId}`, { status: c.fetchStatus, headers: { "x-doc": c.docId } });
    },
  };

  // Direct callsThrough check with custom behind error
  const customErr = new Error(`behind:${op}`);
  const rawStub = callsThrough(
    () => ({ call: async (o) => (o == op ? { ok: false, unknown: o } : { ok: true, value: o }) }),
    () => customErr
  );
  let customBehindOk = false;
  try {
    await rawStub[op]();
  } catch (e) {
    customBehindOk = e === customErr;
  }

  const { documentOf } = await loadStubMod();
  const stub = documentOf(
    {
      DOCUMENTS: {
        getByName(id: string) {
          seen.id = id;
          return fakeDoor;
        },
      },
    },
    c.docId
  );

  const stubOpCount = CALLS.filter((k) => typeof stub[k] == "function").length;
  let stubForwardedOk = false;
  let behindErrorExact = customBehindOk;
  if (c.doorKnown) {
    const val = (await stub[op](c.argText, c.argNum)) as { op: string; count: number; first: unknown };
    stubForwardedOk =
      seen.callOp === op &&
      Array.isArray(seen.callArgs) &&
      seen.callArgs[0] === c.argText &&
      seen.callArgs[1] === c.argNum &&
      val.op === op &&
      val.count === 2 &&
      val.first === c.argText;
  } else {
    try {
      await stub[op](c.argText);
    } catch (e) {
      behindErrorExact = customBehindOk && e instanceof DocumentBehind && e.status === 503 && e.request === op;
      stubForwardedOk = seen.callOp === op;
    }
  }

  const req = new Request(`https://erga.example.com/d/${c.docId}/ws`);
  const res = await stub.fetch(req);
  const fetchForwardedOk =
    seen.fetchUrl === req.url &&
    res.status === c.fetchStatus &&
    res.headers.get("x-doc") === c.docId &&
    (await res.text()) === `doc:${c.docId}`;

  return {
    callsExact,
    throughOk,
    unlistedRefused,
    nonFnRefused,
    missingRefused,
    throwsPropagated,
    stubIdMatched: seen.id === c.docId,
    stubOpCount,
    stubForwardedOk,
    behindErrorExact,
    fetchForwardedOk,
  };
}

const doorFixedCases: readonly { name: string; enters: string[]; history: DoorCase }[] = [
  {
    name: "door-async-known-ok",
    enters: ["door:through", "door:stub"],
    history: {
      callIndex: 0,
      docId: "doc-a1",
      argText: "alpha",
      argNum: 7,
      unlistedOp: "secretMethod",
      doorKnown: true,
      targetShape: "async-fn",
      fetchStatus: 200,
    },
  },
  {
    name: "door-behind-503-throws",
    enters: ["door:through", "door:stub"],
    history: {
      callIndex: 18,
      docId: "doc-b2",
      argText: "beta",
      argNum: 0,
      unlistedOp: "toString",
      doorKnown: false,
      targetShape: "throws",
      fetchStatus: 503,
    },
  },
  {
    name: "door-nonfn-and-missing",
    enters: ["door:through", "door:stub"],
    history: {
      callIndex: 20,
      docId: "doc-c3",
      argText: "",
      argNum: 42,
      unlistedOp: "constructor",
      doorKnown: true,
      targetShape: "non-fn",
      fetchStatus: 404,
    },
  },
  {
    name: "door-sync-missing-target",
    enters: ["door:through", "door:stub"],
    history: {
      callIndex: 12,
      docId: "doc-a1",
      argText: "alpha",
      argNum: 99,
      unlistedOp: "missingOp",
      doorKnown: false,
      targetShape: "missing",
      fetchStatus: 200,
    },
  },
];

const DOOR_EXPECTED: DoorObs = {
  callsExact: true,
  throughOk: true,
  unlistedRefused: true,
  nonFnRefused: true,
  missingRefused: true,
  throwsPropagated: true,
  stubIdMatched: true,
  stubOpCount: EXPECTED_CALLS.length,
  stubForwardedOk: true,
  behindErrorExact: true,
  fetchForwardedOk: true,
};

defineOracle({
  id: "worker.objects.door-and-stub",
  owns: ["worker/objects/document-door.ts", "worker/objects/document-stub.ts"],
  law: {
    id: "worker-objects-door-and-stub-invariants",
    statement:
      "CALLS holds the exact 21 DocumentObject RPC methods; throughDoor invokes only allowlisted function methods bound to target and returns { ok: false, unknown } for unlisted, missing, or non-function names while propagating thrown errors; callsThrough and documentOf bind every Call through env.DOCUMENTS.getByName(id).call(op, args), throw DocumentBehind(op) (status 503) on { ok: false }, and forward fetch verbatim.",
    authority: "worker/objects/document-door.ts, worker/objects/document-stub.ts",
  },
  arbitrary: Arbitrary.schema(DoorCaseSchema),
  histories: {
    fixedSeeds: [5601],
    runs: 24,
    fixed: doorFixedCases,
  },
  states: ["door:through", "door:stub"],
  model: () => DOOR_EXPECTED,
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h, observe) => {
        const obs = await runDoorAndStub(h, false);
        if (obs.callsExact && obs.throughOk && obs.unlistedRefused) observe("reach", "door:through");
        if (obs.stubIdMatched && obs.stubForwardedOk && obs.behindErrorExact && obs.fetchForwardedOk) observe("reach", "door:stub");
        observe("door", obs);
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "door")?.value;
    return differs("worker-objects-door-and-stub-invariants", "door", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "door-allows-unlisted-method-caught",
      law: "worker-objects-door-and-stub-invariants",
      history: "door-async-known-ok",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint == "door" ? { ...o, value: { ...(o.value as DoorObs), unlistedRefused: false } } : o)),
    },
  ],
});

// ============================================================================
// Oracle 2: RoomSocketQueue (worker/objects/room-socket-queue.ts)
// ============================================================================

const QueueCaseSchema = Schema.Struct({
  login: Schema.Literals(["Alice", "BOB", "cy-user"]),
  grant: Schema.Literals(["g-1", "g-alpha", ""]),
  revokeKind: Schema.Literals(["none", "grant", "user", "grant-error", "user-error", "inflight-evict"]),
  evictGrantOnly: Schema.Boolean,
  testOverflowCap: Schema.Boolean,
});
type QueueCase = typeof QueueCaseSchema.Type;

interface QueueObs {
  constMsExact: boolean;
  fifoOrderExact: boolean;
  enqueueRecoversAfterError: boolean;
  anonSkipsChecks: boolean;
  throttleBoundaryExact: boolean;
  revokeBehaviorExact: boolean;
  selectiveEvictCacheExact: boolean;
  overflowCapExact: boolean;
  defaultClockWorks: boolean;
}

async function runRoomSocketQueue(c: QueueCase, skipTombstoneBug = false): Promise<QueueObs> {
  const constMsExact = ROOM_CHECK_MS === 3_000;
  let clock = 10_000;
  const loginLower = c.login.toLowerCase();
  const grantId = c.grant || undefined;

  let grantCalls = 0;
  let userCalls = 0;
  const grantLogins: string[] = [];
  const userLogins: string[] = [];
  const revokedEvents: { login: string; grant: string | undefined }[] = [];
  const unsureEvents: { login: string; grant: string | undefined }[] = [];

  let grantResult: "allow" | "deny" | "throw" | "inflight" = "allow";
  let userResult: "allow" | "deny" | "throw" = "allow";
  let releaseInflight: (() => void) | null = null;
  let inflightStarted: (() => void) | null = null;

  const q = new RoomSocketQueue<{ id: string }>({
    refusals: memoryRefusals(),
    now: () => clock,
    grantLive: async (login, _g, _now) => {
      grantCalls++;
      grantLogins.push(login);
      if (grantResult == "throw") throw new Error("d1-grant-err");
      if (grantResult == "inflight") {
        inflightStarted?.();
        await new Promise<void>((r) => {
          releaseInflight = r;
        });
        return true;
      }
      return grantResult == "allow";
    },
    userAllowed: async (login) => {
      userCalls++;
      userLogins.push(login);
      if (userResult == "throw") throw new Error("d1-user-err");
      return userResult == "allow";
    },
    onUnsure: (login, grant) => void unsureEvents.push({ login, grant }),
    onRevoked: (login, grant) => {
      revokedEvents.push({ login, grant });
    },
  });

  // 1. Strict FIFO + error recovery on enqueue
  const wsFifo = { id: "fifo" };
  const seq: string[] = [];
  let releaseFirst!: () => void;
  let markFirstStarted!: () => void;
  const firstStarted = new Promise<void>((r) => {
    markFirstStarted = r;
  });
  const p1 = q.enqueue(wsFifo, async () => {
    seq.push("1-start");
    markFirstStarted();
    await new Promise<void>((r) => {
      releaseFirst = r;
    });
    seq.push("1-end");
  });
  const p2 = q.enqueue(wsFifo, async () => {
    seq.push("2-throw");
    throw new Error("boom");
  });
  const p3 = q.enqueue(wsFifo, async () => {
    seq.push("3-after");
  });
  await firstStarted;
  releaseFirst();
  await p1;
  let p2Threw = false;
  await p2.catch(() => {
    p2Threw = true;
  });
  await p3;
  const fifoOrderExact = seq.join(",") === "1-start,1-end,2-throw,3-after";
  const enqueueRecoversAfterError = p2Threw && seq.at(-1) === "3-after";

  const send = (ws: { id: string }, tab: RoomTab | null, hit?: () => void) =>
    q.message(
      ws,
      () => tab,
      async () => {
        hit?.();
      }
    );

  // 2. Null tab and anonymous tab skip D1 checks completely
  const wsAnon = { id: "anon" };
  let anonHandled = 0;
  await send(wsAnon, null, () => anonHandled++);
  await send(wsAnon, {}, () => anonHandled++);
  const anonSkipsChecks = anonHandled === 2 && grantCalls === 0 && userCalls === 0;

  // 3. Throttle exact boundary: 0 -> check, +2999 -> cached, +3000 -> re-check (case-insensitive)
  const wsThrottle = { id: "thr" };
  let thrHandled = 0;
  const tabUpper: RoomTab = grantId ? { who: { login: c.login }, grant: grantId } : { who: { login: c.login } };
  const tabLower: RoomTab = grantId ? { who: { login: loginLower }, grant: grantId } : { who: { login: loginLower } };
  await send(wsThrottle, tabUpper, () => thrHandled++);
  const [g1, u1] = [grantCalls, userCalls];
  clock += ROOM_CHECK_MS - 1; // 2999 ms: still cached
  await send(wsThrottle, tabLower, () => thrHandled++);
  const [g2, u2] = [grantCalls, userCalls];
  clock += 1; // exactly 3000 ms: must re-check!
  await send(wsThrottle, tabUpper, () => thrHandled++);
  const [g3, u3] = [grantCalls, userCalls];
  const throttleBoundaryExact =
    thrHandled === 3 &&
    u1 === 1 &&
    u2 === 1 &&
    u3 === 2 &&
    (grantId ? g1 === 1 && g2 === 1 && g3 === 2 : g1 === 0 && g2 === 0 && g3 === 0) &&
    userLogins.every((l) => l === loginLower) &&
    grantLogins.every((l) => l === loginLower);

  // 4. Selective markEvicted cache invalidation
  clock += ROOM_CHECK_MS;
  const [wsUser, wsG1, wsG2, wsOther] = [{ id: "u" }, { id: "g1" }, { id: "g2" }, { id: "other" }];
  const tabU: RoomTab = { who: { login: c.login } };
  const tabGa: RoomTab = { who: { login: c.login }, grant: "ga" };
  const tabGb: RoomTab = { who: { login: c.login }, grant: "gb" };
  const tabOther: RoomTab = { who: { login: "other-person" }, grant: "ga" };
  await send(wsUser, tabU);
  await send(wsG1, tabGa);
  await send(wsG2, tabGb);
  await send(wsOther, tabOther);
  const [uBeforeEvict, gBeforeEvict] = [userCalls, grantCalls];
  let selectiveEvictCacheExact = false;
  if (c.evictGrantOnly) {
    // Only g:<who>:ga cleared; u:<who>, g:<who>:gb, and other-person stay cached
    q.markEvicted(c.login, "ga", []);
    await send(wsUser, tabU);
    await send(wsG2, tabGb);
    await send(wsOther, tabOther);
    const stayedCached = userCalls === uBeforeEvict && grantCalls === gBeforeEvict;
    await send(wsG1, tabGa);
    selectiveEvictCacheExact = stayedCached && userCalls === uBeforeEvict + 1 && grantCalls === gBeforeEvict + 1;
  } else {
    // Full user eviction clears u:<who> and ALL g:<who>:*, leaving other-person cached
    q.markEvicted(c.login, undefined, []);
    await send(wsOther, tabOther);
    const otherCached = userCalls === uBeforeEvict && grantCalls === gBeforeEvict;
    await send(wsUser, tabU);
    await send(wsG1, tabGa);
    await send(wsG2, tabGb);
    selectiveEvictCacheExact = otherCached && userCalls === uBeforeEvict + 3 && grantCalls === gBeforeEvict + 2;
  }

  // 5. Revocation, failing closed on a D1 error (the tab closes to come back, nothing is refused), and in-flight eviction race
  clock += ROOM_CHECK_MS;
  const wsRev = { id: "rev" };
  let revHandled = 0;
  revokedEvents.length = 0;
  let revokeBehaviorExact = false;

  if (c.revokeKind == "none") {
    await send(wsRev, { who: { login: c.login }, grant: "g-ok" }, () => revHandled++);
    revokeBehaviorExact = revHandled === 1 && revokedEvents.length === 0;
  } else if (c.revokeKind == "grant") {
    grantResult = "deny";
    const uBefore = userCalls;
    const deadTab: RoomTab = { who: { login: c.login }, grant: "g-dead" };
    await send(wsRev, deadTab, () => revHandled++);
    // Subsequent message must short-circuit without D1 calls or running handle
    const gAfterFirst = grantCalls;
    await send(wsRev, deadTab, () => revHandled++);
    // Cache was cleared on revocation, so a fresh socket for same grant checks D1 again
    grantResult = "allow";
    const gBeforeFresh = grantCalls;
    await send({ id: "fresh-g" }, deadTab, () => revHandled++);
    revokeBehaviorExact =
      revHandled === 1 &&
      userCalls === uBefore + 1 &&
      grantCalls === gAfterFirst + 1 &&
      gBeforeFresh === gAfterFirst &&
      revokedEvents.length === 1 &&
      revokedEvents[0]!.login === loginLower &&
      revokedEvents[0]!.grant === "g-dead";
  } else if (c.revokeKind == "user") {
    userResult = "deny";
    const uTab: RoomTab = { who: { login: c.login }, grant: "g-u" };
    await send(wsRev, uTab, () => revHandled++);
    const uAfterFirst = userCalls;
    await send(wsRev, uTab, () => revHandled++);
    userResult = "allow";
    await send({ id: "fresh-u" }, uTab, () => revHandled++);
    revokeBehaviorExact =
      revHandled === 1 &&
      userCalls === uAfterFirst + 1 &&
      revokedEvents.length === 1 &&
      revokedEvents[0]!.login === loginLower &&
      revokedEvents[0]!.grant === undefined;
  } else if (c.revokeKind == "grant-error") {
    grantResult = "throw";
    const errTab: RoomTab = { who: { login: c.login }, grant: "g-err" };
    await send(wsRev, errTab, () => revHandled++);
    grantResult = "allow";
    // (The tab that comes back is asked again: no check was kept.)
    const gBefore = grantCalls;
    await send({ id: "back-g" }, errTab, () => revHandled++);
    revokeBehaviorExact =
      revHandled === 1 &&
      grantCalls === gBefore + 1 &&
      revokedEvents.length === 0 &&
      JSON.stringify(unsureEvents) == JSON.stringify([{ login: loginLower, grant: "g-err" }]);
  } else if (c.revokeKind == "user-error") {
    userResult = "throw";
    const errTab: RoomTab = { who: { login: c.login } };
    await send(wsRev, errTab, () => revHandled++);
    userResult = "allow";
    const uBefore = userCalls;
    await send({ id: "back-u" }, errTab, () => revHandled++);
    revokeBehaviorExact =
      revHandled === 1 &&
      userCalls === uBefore + 1 &&
      revokedEvents.length === 0 &&
      JSON.stringify(unsureEvents) == JSON.stringify([{ login: loginLower }]);
  } else {
    // inflight-evict: markEvicted fires while grantLive is in flight -> must NOT deliver AND must NOT repopulate checkedAt
    grantResult = "inflight";
    const started = new Promise<void>((r) => {
      inflightStarted = r;
    });
    const raceTab: RoomTab = { who: { login: c.login }, grant: "g-race" };
    const msgDone = send(wsRev, raceTab, () => revHandled++);
    // Queue a second message BEFORE markEvicted so it passes message()'s fast check and hits stillAllowed()'s entry tombstone
    const queuedBeforeEvict = send(wsRev, raceTab, () => revHandled++);
    await Promise.race([started, msgDone]);
    const gAtEvict = grantCalls;
    if (!skipTombstoneBug) q.markEvicted(c.login, "g-race", [wsRev]);
    grantResult = "allow";
    if (releaseInflight) (releaseInflight as () => void)();
    await msgDone;
    await queuedBeforeEvict;
    const secondQueuedSkippedD1 = gAtEvict > 0 && grantCalls === gAtEvict;
    // Fast-path tombstone on message(): returns a real Promise and never calls tabOf() or D1
    const gBeforeNew = grantCalls;
    let tabOfCalled = false;
    const fastRet = q.message(
      wsRev,
      () => {
        tabOfCalled = true;
        return raceTab;
      },
      async () => {
        revHandled++;
      }
    );
    const fastRetIsPromise = fastRet instanceof Promise;
    await fastRet;
    await send({ id: "after-race" }, raceTab);
    revokeBehaviorExact = revHandled === 0 && secondQueuedSkippedD1 && !tabOfCalled && fastRetIsPromise && grantCalls === gBeforeNew + 1;
  }

  // 6. checkedAt.size > 1_000 cap
  let overflowCapExact = true;
  if (c.testOverflowCap) {
    let capChecks = 0;
    const capQ = new RoomSocketQueue<{ id: number }>({
      refusals: memoryRefusals(),
      now: () => 50_000,
      grantLive: async () => true,
      userAllowed: async () => {
        capChecks++;
        return true;
      },
      onUnsure: () => {},
      onRevoked: () => {},
    });
    const capSend = (ws: { id: number }, login: string) =>
      capQ.message(
        ws,
        () => ({ who: { login } }),
        async () => {}
      );
    const firstWs = { id: 0 };
    await capSend(firstWs, "u0");
    for (let i = 1; i <= 1000; i++) await capSend({ id: i }, `u${i}`);
    // At size === 1001, inserting u1001 triggers clear() before set(u1001)
    const beforeOverflow = capChecks;
    await capSend(firstWs, "u0");
    const u0StillWarmAt1001 = capChecks === beforeOverflow;
    const lastWs = { id: 1001 };
    await capSend(lastWs, "u1001");
    const afterOverflow = capChecks;
    // u1001 is warm, while u0 was cleared so it must re-check!
    await capSend(lastWs, "u1001");
    const u1001Warm = capChecks === afterOverflow;
    await capSend(firstWs, "u0");
    overflowCapExact = u0StillWarmAt1001 && u1001Warm && capChecks === afterOverflow + 1;
  }

  // 7. Default clock (deps.now omitted)
  let defChecks = 0;
  const defQ = new RoomSocketQueue<{ id: string }>({
    refusals: memoryRefusals(),
    grantLive: async () => true,
    userAllowed: async () => {
      defChecks++;
      return true;
    },
    onUnsure: () => {},
    onRevoked: () => {},
  });
  const wsDef = { id: "def" };
  const defTab: RoomTab = { who: { login: "def-user" } };
  await defQ.message(
    wsDef,
    () => defTab,
    async () => {}
  );
  await defQ.message(
    wsDef,
    () => defTab,
    async () => {}
  );
  const defaultClockWorks = defChecks === 1;

  return {
    constMsExact,
    fifoOrderExact,
    enqueueRecoversAfterError,
    anonSkipsChecks,
    throttleBoundaryExact,
    revokeBehaviorExact,
    selectiveEvictCacheExact,
    overflowCapExact,
    defaultClockWorks,
  };
}

const queueFixedCases: readonly { name: string; enters: string[]; history: QueueCase }[] = [
  {
    name: "queue-inflight-evict-and-overflow",
    enters: ["queue:fifo-throttle", "queue:revoke-evict"],
    history: { login: "Alice", grant: "g-1", revokeKind: "inflight-evict", evictGrantOnly: true, testOverflowCap: true },
  },
  {
    name: "queue-grant-revoked-user-evict",
    enters: ["queue:fifo-throttle", "queue:revoke-evict"],
    history: { login: "BOB", grant: "g-alpha", revokeKind: "grant", evictGrantOnly: false, testOverflowCap: false },
  },
  {
    name: "queue-user-revoked-no-grant",
    enters: ["queue:fifo-throttle", "queue:revoke-evict"],
    history: { login: "cy-user", grant: "", revokeKind: "user", evictGrantOnly: true, testOverflowCap: false },
  },
  {
    name: "queue-fails-closed-on-grant-error",
    enters: ["queue:fifo-throttle", "queue:revoke-evict"],
    history: { login: "Alice", grant: "g-1", revokeKind: "grant-error", evictGrantOnly: false, testOverflowCap: false },
  },
  {
    name: "queue-fails-closed-on-user-error",
    enters: ["queue:fifo-throttle", "queue:revoke-evict"],
    history: { login: "BOB", grant: "", revokeKind: "user-error", evictGrantOnly: true, testOverflowCap: false },
  },
];

const QUEUE_EXPECTED: QueueObs = {
  constMsExact: true,
  fifoOrderExact: true,
  enqueueRecoversAfterError: true,
  anonSkipsChecks: true,
  throttleBoundaryExact: true,
  revokeBehaviorExact: true,
  selectiveEvictCacheExact: true,
  overflowCapExact: true,
  defaultClockWorks: true,
};

defineOracle({
  id: "worker.objects.room-socket-queue",
  owns: ["worker/objects/room-socket-queue.ts"],
  law: {
    id: "worker-objects-room-socket-queue-invariants",
    statement:
      "RoomSocketQueue serializes per-socket work in strict FIFO order without stalling after handler rejection, skips D1 checks for null/anonymous tabs, enforces the exact 3000 ms case-insensitive throttle boundary, closes a tab to come back on a D1 error (onUnsure, its message not handled and nothing refused), tombstones revoked or in-flight-evicted sockets without re-populating checkedAt, selectively invalidates grant vs user cache keys in markEvicted, and clears checkedAt above 1000 entries.",
    authority: "worker/objects/room-socket-queue.ts",
  },
  arbitrary: Arbitrary.schema(QueueCaseSchema),
  histories: {
    fixedSeeds: [5602],
    runs: 20,
    fixed: queueFixedCases,
  },
  states: ["queue:fifo-throttle", "queue:revoke-evict"],
  model: () => QUEUE_EXPECTED,
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h, observe) => {
        const obs = await runRoomSocketQueue(h, false);
        if (obs.fifoOrderExact && obs.throttleBoundaryExact) observe("reach", "queue:fifo-throttle");
        if (obs.revokeBehaviorExact && obs.selectiveEvictCacheExact) observe("reach", "queue:revoke-evict");
        observe("queue", obs);
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "queue")?.value;
    return differs("worker-objects-room-socket-queue-invariants", "queue", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "revoked-socket-still-delivered-caught",
      law: "worker-objects-room-socket-queue-invariants",
      history: "queue-inflight-evict-and-overflow",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint == "queue" ? { ...o, value: { ...(o.value as QueueObs), revokeBehaviorExact: false } } : o)),
    },
  ],
});

// ============================================================================
// Oracle 3: OwnStorage, Home (SiteObject), and NewsHub
// ============================================================================

const DoCaseSchema = Schema.Struct({
  ownKey: Schema.Literals(["auth:github", "auth:oidc", "cfg:custom"]),
  ownVal: Schema.Literals(["enc-secret-1", "enc-secret-2"]),
  bars: Schema.Boolean,
  withLinkSecret: Schema.Boolean,
  failMarker: Schema.Boolean,
  missingDocFiles: Schema.Boolean,
  upgradeHeader: Schema.Literals(["websocket", "WebSocket", "h2c", "none"]),
  loginHeader: Schema.Literals(["alice", "bob", ""]),
  adminHeader: Schema.Literals(["1", "0", "none"]),
  closeThrows: Schema.Boolean,
});
type DoCase = typeof DoCaseSchema.Type;

interface DoObs {
  ownStorageOk: boolean;
  siteLoadAndLinkOk: boolean;
  sitePublishAndServeOk: boolean;
  siteFileAndNotifyOk: boolean;
  siteUnlinkAndForgetOk: boolean;
  newsAutoResponseOk: boolean;
  newsFetchExact: boolean;
  newsPublishAndSinceOk: boolean;
  newsBadMessagesIgnored: boolean;
  newsCloseSafe: boolean;
}

async function runOwnSiteAndNews(c: DoCase, acceptMissingLoginBug = false): Promise<DoObs> {
  // ---- 1. OwnStorage (worker/objects/own.ts) ----
  const { OwnStorage } = await loadOwnMod();
  const ownStore = makeFakeDoStorage();
  const own = new OwnStorage({ storage: ownStore.storage }, {});
  const beforeGet = await own.get(c.ownKey);
  const putRet = own.put(c.ownKey, { secret: c.ownVal });
  const putIsPromise = putRet instanceof Promise;
  await putRet;
  const afterPut = (await own.get(c.ownKey)) as { secret?: string } | undefined;
  const delRet = await own.delete(c.ownKey);
  const afterDel = await own.get(c.ownKey);
  const ownStorageOk =
    beforeGet === undefined && putIsPromise && afterPut?.secret === c.ownVal && delRet === undefined && afterDel === undefined;

  // ---- 2. Home / SiteObject (worker/objects/site.ts) ----
  const { Home } = await loadSiteMod();
  const siteStore = makeFakeDoStorage();
  // Pre-seed malformed `live` so constructor's blockConcurrencyWhile(load) logs & drops invalid shape
  siteStore.map.set("live", { invalid: true });
  const { d1, mem } = makeFakeD1();
  const nowMs = 1_700_000_000_000;
  mem.db.query("INSERT INTO users (login, name, role, created) VALUES (?1, ?2, ?3, ?4)").run("alice", "Alice", "admin", nowMs);
  mem.db
    .query("INSERT INTO documents (id, owner, slug, title, created) VALUES (?1, ?2, ?3, ?4, ?5)")
    .run("doc-site-1", "alice", "my-site", "My Site", nowMs);

  const notifications: { docId: string; payload: unknown }[] = [];
  const docHtml = c.failMarker ? "<h1>erga:test-fail-publish</h1>" : "<h1>Hello Site</h1>";
  const cssBytes = new TextEncoder().encode("h1 { color: teal; }");
  const fakeDocuments = {
    getByName(id: string): Door {
      return {
        async call(op, args) {
          if (op == "currentFiles") {
            if (c.missingDocFiles) return { ok: true, value: null };
            const files = new Map<string, Uint8Array>([
              ["index.html", new TextEncoder().encode(docHtml)],
              ["style.css", cssBytes],
            ]);
            return { ok: true, value: { index: "index.html", files, version: { n: 4 } } };
          }
          if (op == "notify") {
            notifications.push({ docId: id, payload: args[0] });
            return { ok: true, value: undefined };
          }
          return { ok: false, unknown: op };
        },
        async fetch() {
          return new Response("ok");
        },
      };
    },
  };

  const logs: string[] = [];
  const origLog = console.log;
  console.log = (...args: unknown[]) => {
    logs.push(args.map(String).join(" "));
  };
  let siteLoadAndLinkOk = false;
  let sitePublishAndServeOk = false;
  let siteFileAndNotifyOk = false;
  let siteUnlinkAndForgetOk = false;
  try {
    const loadPromises: Promise<unknown>[] = [];
    const siteCtx = {
      storage: siteStore.storage,
      blockConcurrencyWhile(fn: () => Promise<unknown>) {
        const p = fn();
        loadPromises.push(p);
        return p;
      },
    };
    const siteEnv = {
      DB: d1,
      DOCUMENTS: fakeDocuments,
      ...(c.withLinkSecret ? { ERGA_LINK_SECRET: "dev-link-secret" } : {}),
    };
    const home = new Home(siteCtx, siteEnv);
    await Promise.all(loadPromises);

    const loadLoggedInvalid = logs.some((l) => l.includes("another shape"));
    const initStatus = await home.status();
    const linked = await home.link({ doc: "doc-site-1", bars: c.bars, replace: false, by: "alice" });
    siteLoadAndLinkOk =
      loadLoggedInvalid &&
      initStatus.state === "free" &&
      !linked.refused &&
      linked.status.state === "linked" &&
      linked.status.doc === "doc-site-1" &&
      linked.status.bars === c.bars;

    const pub = await home.publish("doc-site-1", "alice");
    const alarmScheduled = siteStore.alarmSets() >= 1 && pub.status.state === "publishing";
    await home.alarm();

    const shouldFail = c.missingDocFiles || (c.withLinkSecret && c.failMarker);
    const afterAlarm = await home.status();
    const served = await home.served();

    if (shouldFail) {
      sitePublishAndServeOk = alarmScheduled && afterAlarm.state === "failed" && served === null;
      siteFileAndNotifyOk =
        (await home.file("nope", "style.css")) === null &&
        notifications.some((n) => n.docId === "doc-site-1" && (n.payload as { type?: string })?.type === "publishing");
    } else {
      const sVal =
        served != null && !served.same ? (served.served as { bars: boolean; page: { gen: string; version: number | null } }) : null;
      const okServed = sVal != null && sVal.bars === c.bars && sVal.page.version === 4;
      const gen = sVal ? sVal.page.gen : "";
      const secondServed = await home.served(gen ? `${gen}:${c.bars ? "1" : "0"}` : null);
      const cssFile = gen ? await home.file(gen, "style.css") : null;
      const missingFile = gen ? await home.file(gen, "nope.bin") : null;
      sitePublishAndServeOk =
        alarmScheduled && afterAlarm.state === "published" && okServed && secondServed != null && secondServed.same === true;
      siteFileAndNotifyOk =
        cssFile != null &&
        cssFile.type === "text/css; charset=utf-8" &&
        new TextDecoder().decode(cssFile.bytes) === "h1 { color: teal; }" &&
        missingFile === null &&
        notifications.some((n) => n.docId === "doc-site-1" && (n.payload as { type?: string })?.type === "publishing");
    }

    // unlink drops snapshot + files (exercising list(prefix) + delete(keys)), then link + forget clears everything cleanly
    const unlinked = await home.unlink("doc-site-1");
    const servedAfterUnlink = await home.served();
    const filesLeftAfterUnlink = [...siteStore.map.keys()].filter((k) => k.startsWith("f:")).length;
    await home.link({ doc: "doc-site-1", bars: false, replace: false, by: "alice" });
    await home.publish("doc-site-1", "alice");
    const forgetRet = home.forget("doc-site-1");
    const forgetIsPromise = forgetRet instanceof Promise;
    await forgetRet;
    const afterForget = await home.status();
    siteUnlinkAndForgetOk =
      unlinked.state === "free" &&
      servedAfterUnlink === null &&
      filesLeftAfterUnlink === 0 &&
      forgetIsPromise &&
      afterForget.state === "free" &&
      siteStore.alarmDeletes() >= 1;
  } finally {
    console.log = origLog;
  }

  // ---- 3. NewsHub (worker/objects/news.ts) ----
  const { NewsHub } = await loadNewsMod();
  const g = globalThis as unknown as Record<string, unknown>;
  const origPair = g.WebSocketPair;
  const origAuto = g.WebSocketRequestResponsePair;

  const wsPairState: { last: [FakeWs, FakeWs] | null } = { last: null };
  class FakeWebSocketPair {
    0: FakeWs;
    1: FakeWs;
    constructor() {
      const pair: [FakeWs, FakeWs] = [makeFakeWs(false), makeFakeWs(c.closeThrows)];
      this[0] = pair[0];
      this[1] = pair[1];
      wsPairState.last = pair;
    }
  }
  class FakeAutoResponsePair {
    constructor(
      readonly req: string,
      readonly res: string
    ) {}
  }
  g.WebSocketPair = FakeWebSocketPair;
  g.WebSocketRequestResponsePair = FakeAutoResponsePair;

  try {
    const sql = objectSql();
    let autoResp: FakeAutoResponsePair | null = null;
    const sockets: FakeWs[] = [];
    const newsCtx = {
      storage: {
        sql: {
          exec<T>(query: string, ...params: (string | number | null)[]) {
            return { toArray: () => sql.exec<T>(query, ...params) };
          },
        },
      },
      setWebSocketAutoResponse(p: FakeAutoResponsePair) {
        autoResp = p;
      },
      acceptWebSocket(ws: FakeWs) {
        sockets.push(ws);
      },
      getWebSockets() {
        return sockets;
      },
    };
    const hub = new NewsHub(newsCtx, {});
    const newsAutoResponseOk =
      autoResp !== null && (autoResp as FakeAutoResponsePair).req === PING && (autoResp as FakeAutoResponsePair).res === PONG;

    // Fetch upgrade & header validation
    const headers = new Headers();
    if (c.upgradeHeader != "none") headers.set("Upgrade", c.upgradeHeader);
    if (c.loginHeader) headers.set("x-erga-login", c.loginHeader);
    if (c.adminHeader != "none") headers.set("x-erga-admin", c.adminHeader);
    const req = new Request("https://erga.example.com/news", { headers });
    const res = acceptMissingLoginBug && !c.loginHeader ? new Response(null, { status: 101 }) : await hub.fetch(req);
    const validUpgrade = c.upgradeHeader.toLowerCase() == "websocket" && !!c.loginHeader;
    let newsFetchExact = false;
    if (validUpgrade) {
      const serverWs = wsPairState.last?.[1];
      const att = serverWs?.deserializeAttachment() as { login: string; admin: boolean } | null;
      newsFetchExact = res.status === 101 && sockets.length === 1 && att?.login === c.loginHeader && att?.admin === (c.adminHeader === "1");
    } else {
      newsFetchExact = res.status === 426 && (await res.text()) === "A WebSocket only." && sockets.length === 0;
    }

    // Ensure two connected sockets (one user, one admin) + one null-attachment socket
    sockets.length = 0;
    await hub.fetch(
      new Request("https://erga.example.com/news", {
        headers: { Upgrade: "websocket", "x-erga-login": "alice", "x-erga-admin": "0" },
      })
    );
    const aliceWs = sockets[0]!;
    await hub.fetch(
      new Request("https://erga.example.com/news", {
        headers: { Upgrade: "websocket", "x-erga-login": "bob", "x-erga-admin": "1" },
      })
    );
    const bobAdminWs = sockets[1]!;
    const nullWs = makeFakeWs(false);
    sockets.push(nullWs); // null attachment must be safely skipped

    const v1 = hub.publish([
      { key: "doc:d1", to: ["alice"] },
      { key: "admin:users", to: "admins" },
    ]);
    const v2 = hub.publish([{ key: "doc:d2", to: ["alice", "bob"] }]);

    const alicePushed = aliceWs.sent.map((s) => JSON.parse(s) as { changed: { key: string; v: number }[] });
    const bobPushed = bobAdminWs.sent.map((s) => JSON.parse(s) as { changed: { key: string; v: number }[] });
    const pushOk =
      v2 > v1 &&
      nullWs.sent.length === 0 &&
      alicePushed.length === 2 &&
      alicePushed[0]!.changed.map((x) => x.key).join(",") === "doc:d1" &&
      bobPushed.length === 2 &&
      bobPushed[0]!.changed.map((x) => x.key).join(",") === "admin:users";

    // webSocketMessage replay with valid numeric `since`
    aliceWs.sent.length = 0;
    await hub.webSocketMessage(aliceWs, JSON.stringify({ since: v1 }));
    const replay = aliceWs.sent.length === 1 ? (JSON.parse(aliceWs.sent[0]!) as { changed?: { key: string; v: number }[] }) : null;
    const newsPublishAndSinceOk =
      pushOk && replay?.changed?.length === 1 && replay.changed[0]!.key === "doc:d2" && replay.changed[0]!.v === v2;

    // Invalid messages ignored cleanly
    aliceWs.sent.length = 0;
    await hub.webSocketMessage(nullWs, JSON.stringify({ since: v1 }));
    await hub.webSocketMessage(aliceWs, new ArrayBuffer(4));
    await hub.webSocketMessage(aliceWs, "{not-json");
    await hub.webSocketMessage(aliceWs, JSON.stringify({ since: "not-a-number" }));
    await hub.webSocketMessage(aliceWs, JSON.stringify({}));
    const newsBadMessagesIgnored = aliceWs.sent.length === 0 && nullWs.sent.length === 0;

    // webSocketClose forwards code/reason and swallows throws
    const closeWs = makeFakeWs(c.closeThrows);
    let closeThrew = false;
    try {
      await hub.webSocketClose(closeWs, 1000, "bye");
    } catch {
      closeThrew = true;
    }
    const newsCloseSafe =
      !closeThrew && (c.closeThrows ? closeWs.closed === null : closeWs.closed?.code === 1000 && closeWs.closed?.reason === "bye");

    return {
      ownStorageOk,
      siteLoadAndLinkOk,
      sitePublishAndServeOk,
      siteFileAndNotifyOk,
      siteUnlinkAndForgetOk,
      newsAutoResponseOk,
      newsFetchExact,
      newsPublishAndSinceOk,
      newsBadMessagesIgnored,
      newsCloseSafe,
    };
  } finally {
    if (origPair === undefined) delete g.WebSocketPair;
    else g.WebSocketPair = origPair;
    if (origAuto === undefined) delete g.WebSocketRequestResponsePair;
    else g.WebSocketRequestResponsePair = origAuto;
  }
}

const doFixedCases: readonly { name: string; enters: string[]; history: DoCase }[] = [
  {
    name: "do-site-live-news-admin-ws",
    enters: ["do:own", "do:site", "do:news"],
    history: {
      ownKey: "auth:github",
      ownVal: "enc-secret-1",
      bars: true,
      withLinkSecret: false,
      failMarker: false,
      missingDocFiles: false,
      upgradeHeader: "WebSocket",
      loginHeader: "alice",
      adminHeader: "1",
      closeThrows: false,
    },
  },
  {
    name: "do-site-testfailure-news-missing-login",
    enters: ["do:own", "do:site", "do:news"],
    history: {
      ownKey: "auth:oidc",
      ownVal: "enc-secret-2",
      bars: false,
      withLinkSecret: true,
      failMarker: true,
      missingDocFiles: false,
      upgradeHeader: "websocket",
      loginHeader: "",
      adminHeader: "0",
      closeThrows: true,
    },
  },
  {
    name: "do-site-failmarker-ignored-without-secret",
    enters: ["do:own", "do:site", "do:news"],
    history: {
      ownKey: "cfg:custom",
      ownVal: "enc-secret-1",
      bars: false,
      withLinkSecret: false,
      failMarker: true,
      missingDocFiles: false,
      upgradeHeader: "h2c",
      loginHeader: "bob",
      adminHeader: "none",
      closeThrows: false,
    },
  },
  {
    name: "do-site-missing-files-news-no-upgrade",
    enters: ["do:own", "do:site", "do:news"],
    history: {
      ownKey: "auth:github",
      ownVal: "enc-secret-2",
      bars: true,
      withLinkSecret: true,
      failMarker: false,
      missingDocFiles: true,
      upgradeHeader: "none",
      loginHeader: "alice",
      adminHeader: "0",
      closeThrows: true,
    },
  },
];

const DO_EXPECTED: DoObs = {
  ownStorageOk: true,
  siteLoadAndLinkOk: true,
  sitePublishAndServeOk: true,
  siteFileAndNotifyOk: true,
  siteUnlinkAndForgetOk: true,
  newsAutoResponseOk: true,
  newsFetchExact: true,
  newsPublishAndSinceOk: true,
  newsBadMessagesIgnored: true,
  newsCloseSafe: true,
};

defineOracle({
  id: "worker.objects.own-site-and-news",
  owns: ["worker/objects/own.ts", "worker/objects/site.ts", "worker/objects/news.ts"],
  law: {
    id: "worker-objects-own-site-and-news-invariants",
    statement:
      "OwnStorage forwards get/put/delete (returning void) to ctx.storage; Home initializes Publishing via blockConcurrencyWhile, wires storage/alarm/directoryOf/documentOf currentFiles+notify/mimeOf/testFailures(ERGA_LINK_SECRET)/log across status/link/publish/alarm/served/file/unlink/forget; NewsHub installs PING/PONG auto-response, enforces Upgrade:websocket + x-erga-login (else 426), persists admin flag in socket attachment, publishes and replays numeric since over SQLite while ignoring malformed/null-attachment messages and swallowing close errors.",
    authority: "worker/objects/own.ts, worker/objects/site.ts, worker/objects/news.ts",
  },
  arbitrary: Arbitrary.schema(DoCaseSchema),
  histories: {
    fixedSeeds: [5603],
    runs: 16,
    fixed: doFixedCases,
  },
  states: ["do:own", "do:site", "do:news"],
  model: () => DO_EXPECTED,
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h, observe) => {
        const obs = await runOwnSiteAndNews(h, false);
        if (obs.ownStorageOk) observe("reach", "do:own");
        if (obs.siteLoadAndLinkOk && obs.sitePublishAndServeOk && obs.siteUnlinkAndForgetOk) observe("reach", "do:site");
        if (obs.newsAutoResponseOk && obs.newsFetchExact && obs.newsPublishAndSinceOk) observe("reach", "do:news");
        observe("do", obs);
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "do")?.value;
    return differs("worker-objects-own-site-and-news-invariants", "do", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "news-accepts-missing-login-caught",
      law: "worker-objects-own-site-and-news-invariants",
      history: "do-site-testfailure-news-missing-login",
      corrupt: (trace) => trace.map((o) => (o.checkpoint == "do" ? { ...o, value: { ...(o.value as DoObs), newsFetchExact: false } } : o)),
    },
  ],
});
