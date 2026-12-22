// Stateful SQLite Erga Oracles for Deploy Instance Writer & Look Stale-Job Recovery:
//   - deploy/deployer/instance.ts
//   - deploy/deployer/look.ts
//
// Survivors in deploy/deployer/look.ts, before each of its steps was a function (254 faults, 214 caught, 40 not; the
// look's reads and writes are deploy-look-reads.ts's law, its stale jobs and retries this file's and
// deploy-look-gate-retry.ts's):
//   - The reads' concurrency ("unbounded" x4): only their order changes.
//   - known's start, null for undefined (latestRelease, the first tag), and the head's retry flag when the look
//     did not know it: nothing tells them apart (4).
//   - Two failures returned as undefined (the spec of another instance, an ask for a commit the look did not see): the
//     tool lists them as unreached (2).
//   - A fault in a job's work that is not a DeployError (3); a job that ends well, or whose row could not take all of
//     its end (6): every deploy here stops at the release's bundle, which the registry does not have.
//   - A lock that another job takes between the look's read and its open (6).
//   - deploy()'s onBranch and a release fetched whole (deployRelease): no history has a whole release (3); a
//     name of exactly 12 characters, a job's (triedFor) or a version's (now matchesRelease's) (2).
//   - An ask that changed before its job (3); a rollback ask (4); the first line of the auto-deploy job's log (2); an
//     error before the instance's row was read (1).
//
// Survivors in deploy/deployer/instance.ts (218 faults, 182 caught: 170 killed, 12 hung; 36 not, of them 13 that no
// history reaches):
//   - fit's cut of a long command, source or failure: no history has one over its cap (5).
//   - Texts and kinds these histories never meet: a rollback, the spec's empty row, a row that is not whole (3).
//   - readJobs's paging: no store here has more jobs than a page asks for, so a page that comes short ends it alike (3).
//   - readLog of a job with no row: every read here is of a job that has one (1).
//   - take's lock: two jobs that start together, and a lock older than LEASE_MS, are the look's laws below, which
//     go through `holds`, not take (7).
//   - The writer's "running" texts and its equal edges (a line that fills the log exactly gives MAX_LOG either way),
//     a retry with nothing to do, and the failed write's text put back in front: no eight events tell them apart (11).
//   - The writer's owner (startWriter's runner): its wait for a write in flight, the wake, and its words for a write
//     that never ended (6).

import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { Arbitrary, Clock, Duration, Effect, Schema } from "effect";
import { DeployError, type Fetch } from "../../../deploy/deployer/http.ts";
import {
  CHUNK,
  closeRunningJob,
  END_RETRIES,
  holds,
  LEASE_MS,
  matchesRelease,
  NoTable,
  openJob,
  readJobs,
  readLog,
  readLookJobs,
  type Sql,
  STALE_RUNNING_MS,
  settled,
  staleRunning,
  startWriter,
  stepWriter,
  type Writer,
  type WriterEffect,
  type WriterEvent,
  writeSpec,
} from "../../../deploy/deployer/instance.ts";
import { look } from "../../../deploy/deployer/look.ts";
import type { Spec } from "../../../deploy/deployer/spec.ts";
import type { AwsApi } from "../../../deploy/hosts/aws/deployer/aws.ts";
import { defineOracle, differs, pass } from "../index.ts";
import "./deploy-look-gate-retry.ts";
import "./deploy-look-reads.ts";

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const SHA_C = "c".repeat(40);
const MIGRATION_SQL = readFileSync(new URL("../../../server/migrations/0001_erga.sql", import.meta.url), "utf8");

function makeInstantClock(start = 1_800_000_000_000) {
  let now = start;
  const nanos = () => BigInt(now) * 1_000_000n;
  const clock: Clock.Clock = {
    currentTimeMillisUnsafe: () => now,
    currentTimeMillis: Effect.sync(() => now),
    currentTimeNanosUnsafe: nanos,
    currentTimeNanos: Effect.sync(nanos),
    monotonicTimeNanosUnsafe: nanos,
    monotonicTimeNanos: Effect.sync(nanos),
    sleep: (d) => Effect.sync(() => void (now += Duration.toMillis(d))),
  };
  return { clock, now: () => now, advance: (ms: number) => void (now += ms) };
}

function makeFullDeployDb(withTables = true): { db: Database; sql: Sql } {
  const db = new Database(":memory:");
  if (withTables) db.exec(MIGRATION_SQL);
  const sql: Sql = (query, params) =>
    Effect.try({
      try: () =>
        db
          .query(query)
          .all(...(params as (string | number | null)[]))
          .map((r) => String(Object.values(r as object)[0] ?? "")),
      catch: (e) => {
        const msg = e instanceof Error ? e.message : String(e);
        return /no such table/i.test(msg) ? new NoTable() : new DeployError({ message: msg });
      },
    });
  return { db, sql };
}

// ================================================================ 1. Pure Writer State Machine

const UTF8 = new TextEncoder();

const WriterEventSchema = Schema.Union([
  // ("big": a line of BIG characters, so two of them fill a log exactly, and a step before them makes the second cut.)
  Schema.Struct({ type: Schema.Literal("line"), line: Schema.Literals(["step", "ok ✓", "big"]) }),
  Schema.Struct({ type: Schema.Literal("commit"), sha: Schema.Literals([SHA_A, SHA_B]) }),
  Schema.Struct({
    type: Schema.Literal("end"),
    state: Schema.Union([
      Schema.Struct({ at: Schema.Literal("done") }),
      Schema.Struct({ at: Schema.Literal("failed"), why: Schema.Literals(["boom"]) }),
    ]),
  }),
  Schema.Struct({ type: Schema.Literal("retry") }),
  Schema.Struct({ type: Schema.Literal("written"), id: Schema.UndefinedOr(Schema.Literals([7])) }),
  Schema.Struct({ type: Schema.Literal("failed"), why: Schema.Literals(["conn closed", "busy"]) }),
]);

const WriterEventsHistorySchema = Schema.Struct({
  startId: Schema.NullOr(Schema.Literals([1])),
  events: Schema.Array(WriterEventSchema).check(Schema.isMinLength(1), Schema.isMaxLength(8)),
});
type WriterEventsHistory = typeof WriterEventsHistorySchema.Type;

/** The most text a job's log holds (instance.ts, MAX_LOG), and a line that fills half of it with its newline. */
const LOG_CAP = 400_000;
const BIG = "x".repeat(LOG_CAP / 2 - 1);
const CUT_NOTE = "(The log is cut here: the rest is only where the command ran.)\n";
const lineOf = (e: WriterEvent): WriterEvent => (e.type == "line" && e.line == "big" ? { ...e, line: BIG } : e);

function toyStepWriter(w: Writer, ev: WriterEvent): { writer: Writer; effect: WriterEffect | null } {
  if (ev.type === "failed") {
    if (!w.flight) return { writer: w, effect: null };
    const f = w.flight;
    return {
      writer: {
        ...w,
        flight: null,
        text: f.text + w.text,
        sha: w.sha ?? f.sha,
        stated: w.stated && f.state.at === "running",
        failed: ev.why,
      },
      effect: null,
    };
  }
  const next: Writer = { ...w, failed: null };
  if (ev.type === "line") {
    // The log keeps whole lines up to its cap; the first that doesn't fit leaves a note in its place, and then nothing.
    const line = `${ev.line}\n`;
    if (w.size + line.length <= LOG_CAP) {
      next.text = w.text + line;
      next.size = w.size + line.length;
    } else {
      if (w.size < LOG_CAP) next.text = w.text + CUT_NOTE;
      next.size = LOG_CAP;
    }
  } else if (ev.type === "commit") next.sha = ev.sha;
  else if (ev.type === "end" && w.state.at === "running") {
    next.state = ev.state;
    next.stated = false;
  } else if (ev.type === "written") {
    next.id = ev.id ?? w.id;
    next.offset = w.offset + (w.flight ? UTF8.encode(w.flight.text).byteLength : 0);
    next.flight = null;
  }
  const isSettled = !next.flight && !next.text && !next.sha && next.stated && (next.id != null || next.state.at === "running");
  if (next.flight || isSettled) return { writer: next, effect: null };
  if (next.id == null) {
    if (next.state.at === "running") return { writer: next, effect: null };
    const flight = { offset: 0, text: "", sha: null, state: { at: "running" } as const };
    return { writer: { ...next, flight }, effect: { do: "take" } };
  }
  // A write carries CHUNK bytes at most, in whole characters; the job's end goes with the last of the text.
  let n = 0,
    bytes = 0;
  for (const ch of next.text) {
    const b = UTF8.encode(ch).byteLength;
    if (bytes + b > CHUNK) break;
    bytes += b;
    n += ch.length;
  }
  const rest = next.text.slice(n);
  const flight = {
    offset: next.offset,
    text: next.text.slice(0, n),
    sha: next.sha,
    state: rest ? ({ at: "running" } as const) : next.state,
  };
  return {
    writer: { ...next, text: rest, sha: null, stated: next.stated || !rest, flight },
    effect: { do: "write", id: next.id, ...flight },
  };
}

function driveWriterEvents(
  stepper: (w: Writer, e: WriterEvent) => { writer: Writer; effect: WriterEffect | null },
  h: WriterEventsHistory,
  observe: (cp: string, v: unknown) => void
) {
  let w = startWriter(h.startId);
  const steps = h.events.map((e) => {
    const ev = lineOf(e);
    const prev = w;
    const out = stepper(w, ev);
    if (ev.type === "retry" && out.effect?.do === "write") observe("reach", "writer:retry-emits");
    if (ev.type === "retry" && out.effect?.do === "take") observe("reach", "writer:deferred-take-retry");
    if (ev.type === "failed" && !prev.flight) observe("reach", "writer:ignored-failed");
    if (ev.type === "end" && prev.state.at !== "running") observe("reach", "writer:second-end-ignored");
    w = out.writer;
    return {
      effect: out.effect,
      offset: w.offset,
      failed: w.failed,
      settled: settled(w),
      state: w.state,
      size: w.size,
      waiting: w.text.length,
    };
  });
  observe("steps", steps);
}

defineOracle({
  id: "deploy-writer-machine",
  owns: ["deploy/deployer/instance.ts"],
  law: {
    id: "deploy-writer-state-machine",
    statement:
      "stepWriter serializes one write at a time, advances UTF-8 byte offset only on written confirmations, preserves failed writes at the same offset for idempotent retry, ignores out-of-state failures and second ends, and retries deferred take when id is null.",
    authority: "deploy/deployer/instance.ts",
  },
  arbitrary: Arbitrary.schema(WriterEventsHistorySchema),
  histories: {
    fixedSeeds: [707, 808],
    runs: 30,
    fixed: [
      {
        name: "inflight-fail-then-retry-emits-closing-write",
        enters: ["writer:retry-emits", "writer:second-end-ignored"],
        history: {
          startId: 1,
          events: [
            { type: "line", line: "ok ✓" },
            { type: "written", id: undefined },
            { type: "line", line: "step" },
            { type: "end", state: { at: "done" } },
            { type: "end", state: { at: "failed", why: "boom" } },
            { type: "failed", why: "conn closed" },
            { type: "retry" },
            { type: "written", id: undefined },
          ],
        },
      },
      {
        name: "out-of-state-failed-ignored",
        enters: ["writer:ignored-failed"],
        history: {
          startId: 1,
          events: [{ type: "written", id: undefined }, { type: "failed", why: "busy" }, { type: "line", line: "step" }, { type: "retry" }],
        },
      },
      {
        name: "two-big-lines-fill-the-log-and-the-next-is-dropped",
        enters: [],
        history: {
          startId: 1,
          events: [
            { type: "line", line: "big" },
            { type: "line", line: "big" },
            { type: "line", line: "step" },
            { type: "end", state: { at: "done" } },
            { type: "retry" },
            { type: "written", id: undefined },
            { type: "retry" },
          ],
        },
      },
      {
        name: "a-line-past-the-cap-leaves-the-note",
        enters: [],
        history: {
          startId: 1,
          events: [
            { type: "line", line: "step" },
            { type: "written", id: undefined },
            { type: "line", line: "big" },
            { type: "line", line: "big" },
            { type: "line", line: "ok ✓" },
            { type: "written", id: undefined },
          ],
        },
      },
      {
        name: "deferred-take-retried-after-failure",
        enters: ["writer:deferred-take-retry"],
        history: {
          startId: null,
          events: [
            { type: "line", line: "step" },
            { type: "end", state: { at: "done" } },
            { type: "failed", why: "busy" },
            { type: "retry" },
            { type: "written", id: 7 },
            { type: "written", id: undefined },
          ],
        },
      },
    ],
  },
  states: ["writer:retry-emits", "writer:ignored-failed", "writer:deferred-take-retry", "writer:second-end-ignored"],
  model: (h) => {
    let w = startWriter(h.startId);
    return h.events.map((ev) => {
      const out = toyStepWriter(w, lineOf(ev));
      w = out.writer;
      return {
        effect: out.effect,
        offset: w.offset,
        failed: w.failed,
        settled: settled(w),
        state: w.state,
        size: w.size,
        waiting: w.text.length,
      };
    });
  },
  targets: [
    { name: "real", kind: "real", drive: (h, observe) => driveWriterEvents(stepWriter, h, observe) },
    { name: "toy", kind: "toy", drive: (h, observe) => driveWriterEvents(toyStepWriter, h, observe) },
  ],
  differential: {
    against: ["real", "toy"],
    project: (trace) => trace.filter((o) => o.checkpoint !== "reach"),
  },
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint === "steps")?.value;
    return differs("deploy-writer-state-machine", "steps", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "dropped-retry-effect-caught",
      law: "deploy-writer-state-machine",
      history: "inflight-fail-then-retry-emits-closing-write",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "steps"
            ? {
                ...o,
                value: (o.value as Record<string, unknown>[]).map((s, idx) => (idx === 6 ? { ...s, effect: null } : s)),
              }
            : o
        ),
    },
  ],
});

// ================================================================ 2. Instance Closing-Write Retry & Stale Predicates

const WriterScenarioSchema = Schema.Struct({
  inFlightFail: Schema.Boolean,
  landedBeforeFail: Schema.Boolean,
  failCount: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 6 })),
  noTable: Schema.Boolean,
  endKind: Schema.Literals(["done", "failed"]),
  staleAge: Schema.Literals(["fresh", "threshold", "expired"]),
  staleState: Schema.Literals(["running", "done", "failed"]),
  shaKind: Schema.Literals(["full", "short12", "short11", "null"]),
  liveKind: Schema.Literals(["match12", "match40", "other", "short11", "null"]),
});
type WriterScenario = typeof WriterScenarioSchema.Type;

function shaFromKind(kind: WriterScenario["shaKind"]): string | null {
  return kind === "full" ? SHA_A : kind === "short12" ? SHA_A.slice(0, 12) : kind === "short11" ? SHA_A.slice(0, 11) : null;
}

function liveFromKind(kind: WriterScenario["liveKind"]): string | null {
  return kind === "match12"
    ? SHA_A.slice(0, 12)
    : kind === "match40"
      ? SHA_A
      : kind === "other"
        ? SHA_B.slice(0, 12)
        : kind === "short11"
          ? SHA_A.slice(0, 11)
          : null;
}

function modelWriterScenario(h: WriterScenario) {
  const endState = h.endKind === "done" ? ({ at: "done" } as const) : ({ at: "failed", why: "err" } as const);
  let retryOut: { err: string | null; attempts: number; elapsed: number; finalState: string | null; log: string };
  if (h.noTable) {
    retryOut = {
      err: "the instance's database has no table for its deploys",
      attempts: 0,
      elapsed: 0,
      finalState: null,
      log: "",
    };
  } else {
    const totalFails = (h.inFlightFail ? 1 : 0) + h.failCount;
    const maxAttempts = 1 + END_RETRIES.length;
    const succeeded = totalFails < maxAttempts;
    const sleepsUsed = succeeded ? totalFails : END_RETRIES.length;
    const elapsed = END_RETRIES.slice(0, sleepsUsed).reduce((a, b) => a + b, 0);
    retryOut = {
      err: succeeded ? null : "connection closed",
      attempts: succeeded ? totalFails + 1 : maxAttempts,
      elapsed,
      finalState: succeeded || h.landedBeforeFail ? endState.at : "running",
      log: h.inFlightFail ? (succeeded || h.landedBeforeFail ? "first ✓\nloaded\n" : "first ✓\n") : "first ✓\nloaded\n",
    };
  }

  const sha = shaFromKind(h.shaKind);
  const live = liveFromKind(h.liveKind);
  const ageMs = h.staleAge === "fresh" ? STALE_RUNNING_MS - 1 : h.staleAge === "threshold" ? STALE_RUNNING_MS : LEASE_MS;
  const expectedStale = h.staleState === "running" && ageMs < LEASE_MS && ageMs >= STALE_RUNNING_MS && sha !== null && sha.length >= 12;
  const expectedMatch = sha !== null && sha.length >= 12 && live !== null && live.length >= 12 && sha.startsWith(live);
  const expectedClosed = h.staleState === "running";

  return { retryOut, expectedStale, expectedMatch, expectedClosed };
}

defineOracle({
  id: "deploy-instance-writer",
  owns: ["deploy/deployer/instance.ts"],
  law: {
    id: "deploy-instance-closing-retry-and-stale",
    statement:
      "openJob.end() retries transient closing/in-flight failures up to END_RETRIES on Effect Clock idempotently (no duplicate log text if a write landed before losing its reply) while skipping NoTable; staleRunning/matchesRelease/closeRunningJob only close quiet running jobs whose release is live.",
    authority: "deploy/deployer/instance.ts",
  },
  arbitrary: Arbitrary.schema(WriterScenarioSchema),
  histories: {
    fixedSeeds: [707, 808],
    runs: 30,
    fixed: [
      {
        name: "job-86-inflight-fail-retried-to-done",
        enters: ["end:recovered-inflight", "stale:yes", "match:yes", "close:closed"],
        history: {
          inFlightFail: true,
          landedBeforeFail: false,
          failCount: 2,
          noTable: false,
          endKind: "done",
          staleAge: "threshold",
          staleState: "running",
          shaKind: "full",
          liveKind: "match12",
        },
      },
      {
        name: "landed-write-dropped-reply-retried-idempotently",
        enters: ["end:idempotent-retry", "stale:yes", "match:yes", "close:closed"],
        history: {
          inFlightFail: true,
          landedBeforeFail: true,
          failCount: 2,
          noTable: false,
          endKind: "done",
          staleAge: "threshold",
          staleState: "running",
          shaKind: "full",
          liveKind: "match12",
        },
      },
      {
        name: "permanent-failure-exhausts-retries",
        enters: ["end:exhausted", "stale:no", "match:no", "close:untouched"],
        history: {
          inFlightFail: false,
          landedBeforeFail: false,
          failCount: 6,
          noTable: false,
          endKind: "failed",
          staleAge: "fresh",
          staleState: "failed",
          shaKind: "short11",
          liveKind: "short11",
        },
      },
      {
        name: "no-table-skips-retries",
        enters: ["end:no-table", "stale:no", "match:no"],
        history: {
          inFlightFail: false,
          landedBeforeFail: false,
          failCount: 0,
          noTable: true,
          endKind: "failed",
          staleAge: "expired",
          staleState: "running",
          shaKind: "short12",
          liveKind: "other",
        },
      },
      {
        name: "clean-closing-and-full-sha-match",
        enters: ["end:clean", "match:yes"],
        history: {
          inFlightFail: false,
          landedBeforeFail: false,
          failCount: 0,
          noTable: false,
          endKind: "done",
          staleAge: "threshold",
          staleState: "done",
          shaKind: "full",
          liveKind: "match40",
        },
      },
    ],
  },
  states: [
    "end:clean",
    "end:recovered-inflight",
    "end:idempotent-retry",
    "end:exhausted",
    "end:no-table",
    "stale:yes",
    "stale:no",
    "match:yes",
    "match:no",
    "close:closed",
    "close:untouched",
  ],
  model: modelWriterScenario,
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h, observe) => {
        const { db, sql: baseSql } = makeFullDeployDb(!h.noTable);
        const clock = makeInstantClock();
        try {
          let failing = false;
          let updateAttempts = 0;
          let releaseInFlight: (() => void) | null = null;
          const totalFails = (h.inFlightFail ? 1 : 0) + h.failCount;
          const wrappedSql: Sql = (query, params) => {
            if (!failing || !query.startsWith("UPDATE deploy_jobs")) return baseSql(query, params);
            const attempt = ++updateAttempts;
            if (h.inFlightFail && attempt === 1) {
              const gate = new Promise<void>((r) => (releaseInFlight = r));
              return Effect.tryPromise({
                try: async () => {
                  if (h.landedBeforeFail) await Effect.runPromise(baseSql(query, params));
                  await gate;
                  throw new Error("connection closed");
                },
                catch: (e) => new DeployError({ message: (e as Error).message }),
              });
            }
            if (attempt <= totalFails) {
              return h.landedBeforeFail
                ? Effect.flatMap(baseSql(query, params), () => Effect.fail(new DeployError({ message: "connection closed" })))
                : Effect.fail(new DeployError({ message: "connection closed" }));
            }
            return baseSql(query, params);
          };
          const start = { kind: "deploy", command: "deploy test", source: "auto-deploy" } as const;
          const job = await Effect.runPromise(Effect.provideService(openJob(wrappedSql, start), Clock.Clock, clock.clock));
          const endState = h.endKind === "done" ? ({ at: "done" } as const) : ({ at: "failed", why: "err" } as const);
          if (!h.noTable) {
            job.line("first ✓");
            await Bun.sleep(0);
          }
          let before = clock.now();
          let err: string | null;
          if (h.inFlightFail && !h.noTable) {
            failing = true;
            job.line("loaded");
            before = clock.now();
            const ending = job.end(endState);
            releaseInFlight!();
            err = await ending;
          } else {
            job.line("loaded");
            await Bun.sleep(0);
            failing = true;
            before = clock.now();
            err = await job.end(endState);
          }
          const elapsed = clock.now() - before;
          let finalState: string | null = null;
          let log = "";
          if (!h.noTable) {
            const [row] = await Effect.runPromise(readJobs(baseSql, 1));
            finalState = row.state.at;
            log = new TextDecoder().decode(await Effect.runPromise(readLog(baseSql, row.id, 0)));
          }
          const retryOut = { err, attempts: updateAttempts, elapsed, finalState, log };
          if (h.noTable) observe("reach", "end:no-table");
          else if (err) observe("reach", "end:exhausted");
          else if (h.inFlightFail && h.landedBeforeFail) observe("reach", "end:idempotent-retry");
          else if (h.inFlightFail) observe("reach", "end:recovered-inflight");
          else if (h.failCount === 0) observe("reach", "end:clean");

          const { db: db2, sql: sql2 } = makeFullDeployDb(true);
          try {
            const c2 = makeInstantClock();
            const now = c2.now();
            const sha = shaFromKind(h.shaKind);
            const live = liveFromKind(h.liveKind);
            const ageMs = h.staleAge === "fresh" ? STALE_RUNNING_MS - 1 : h.staleAge === "threshold" ? STALE_RUNNING_MS : LEASE_MS;
            const jobState = h.staleState === "failed" ? ({ at: "failed", why: "bad" } as const) : ({ at: h.staleState } as const);
            const expectedStale = staleRunning({ state: jobState, alive: now - ageMs, sha }, now);
            const expectedMatch = matchesRelease(sha, live);
            observe("reach", expectedStale ? "stale:yes" : "stale:no");
            observe("reach", expectedMatch ? "match:yes" : "match:no");

            const dbState = h.staleState === "failed" ? "failed: bad" : h.staleState;
            db2.run(
              "INSERT INTO deploy_jobs (kind, command, source, sha, started, alive, state, log) VALUES ('deploy', 'sibling', 'terminal', ?, ?, ?, 'running', 'sib\n')",
              [SHA_B, now - 10_000, now - 10_000]
            );
            db2.run(
              "INSERT INTO deploy_jobs (kind, command, source, sha, started, alive, state, log) VALUES ('deploy', 'target', 'auto-deploy', ?, ?, ?, ?, 'init\n')",
              [sha, now - ageMs, now - ageMs, dbState]
            );
            const lookRows = await Effect.runPromise(readLookJobs(sql2, now - LEASE_MS));
            const targetId = 2;
            if (holds({ state: jobState, alive: now - ageMs }, now) && !lookRows.some((r) => r.id === targetId)) {
              throw new Error("readLookJobs missing target id");
            }
            const closeAt = now + 5000;
            c2.advance(5000);
            await Effect.runPromise(Effect.provideService(closeRunningJob(sql2, targetId, "recovered"), Clock.Clock, c2.clock));
            const rowsAfter = await Effect.runPromise(readJobs(sql2, 5));
            const targetRow = rowsAfter.find((r) => r.id === targetId)!;
            const siblingRow = rowsAfter.find((r) => r.id === 1)!;
            const targetLog = new TextDecoder().decode(await Effect.runPromise(readLog(sql2, targetId, 0)));
            const expectedClosed = targetRow.state.at === "done" && targetRow.alive === closeAt && targetLog === "init\nrecovered\n";
            if (h.staleState === "running") {
              if (!expectedClosed) throw new Error("closeRunningJob failed to close running row");
              observe("reach", "close:closed");
            } else {
              if (targetRow.state.at !== h.staleState || targetLog !== "init\n" || targetRow.alive !== now - ageMs) {
                throw new Error("closeRunningJob mutated non-running row");
              }
              observe("reach", "close:untouched");
            }
            if (siblingRow.state.at !== "running") throw new Error("closeRunningJob touched sibling row");

            observe("result", { retryOut, expectedStale, expectedMatch, expectedClosed: h.staleState === "running" });
          } finally {
            db2.close();
          }
        } finally {
          db.close();
        }
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint === "result")?.value;
    return differs("deploy-instance-closing-retry-and-stale", "result", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "dropped-retry-on-inflight-failure-caught",
      law: "deploy-instance-closing-retry-and-stale",
      history: "job-86-inflight-fail-retried-to-done",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "result"
            ? {
                ...o,
                value: {
                  ...(o.value as Record<string, unknown>),
                  retryOut: { err: "connection closed", attempts: 1, elapsed: 0, finalState: "running", log: "first ✓\n" },
                },
              }
            : o
        ),
    },
    {
      name: "duplicated-log-on-landed-retry-caught",
      law: "deploy-instance-closing-retry-and-stale",
      history: "landed-write-dropped-reply-retried-idempotently",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "result"
            ? {
                ...o,
                value: {
                  ...(o.value as Record<string, unknown>),
                  retryOut: {
                    ...((o.value as Record<string, unknown>).retryOut as Record<string, unknown>),
                    log: "first ✓\nloaded\nloaded\n",
                  },
                },
              }
            : o
        ),
    },
  ],
});

// ================================================================ 3. Look Stale-Job Recovery on AWS

const AWS_SPEC: Spec = {
  repo: "github.com/example/erga",
  branch: "main",
  target: {
    kind: "aws",
    account: "123456789012",
    region: "us-east-1",
    stack: "erga-example",
    bucket: "erga-example-bucket",
    machine: "i-0123456789abcdef0",
    app: "erga.example.com",
    pages: { kind: "domain", domain: "pages.example.com" },
  },
  settings: {},
  secrets: [],
};

const pktLine = (s: string) => `${(s.length + 4).toString(16).padStart(4, "0")}${s}`;

function makeSimpleGithubFetch(head: string): Fetch {
  const refsBody = `${pktLine("# service=git-upload-pack\n")}0000${pktLine(`${head} refs/heads/main\n`)}0000`;
  const feedBody = `<feed><entry><id>tag:github.com,2008:Grit::Commit/${head}</id><title>Head</title><updated>2026-12-01T00:00:00Z</updated></entry></feed>`;
  return async (input) => {
    const url = String(input);
    if (url.includes("/info/refs")) return new Response(refsBody, { status: 200 });
    if (url.includes("/commits/")) return new Response(feedBody, { status: 200 });
    if (url.includes("/token?")) return Response.json({ token: "t" });
    if (url.includes("/manifests/")) return new Response("not found", { status: 404 });
    return new Response("not found", { status: 404 });
  };
}

const LookRecoverySchema = Schema.Struct({
  jobState: Schema.Literals(["running", "done", "failed"]),
  ageKind: Schema.Literals(["fresh", "threshold", "stale", "expired"]),
  jobShaKind: Schema.Literals(["head", "prev", "none"]),
  olderFailedHead: Schema.Boolean,
  hasAws: Schema.Boolean,
  deployedKind: Schema.Literals(["matches-last", "matches-not-last", "other", "empty", "error"]),
  hasAsk: Schema.Boolean,
});
type LookRecoveryHistory = typeof LookRecoverySchema.Type;

function modelLookRecovery(h: LookRecoveryHistory) {
  const ageMs =
    h.ageKind === "fresh"
      ? STALE_RUNNING_MS - 1
      : h.ageKind === "threshold"
        ? STALE_RUNNING_MS
        : h.ageKind === "stale"
          ? STALE_RUNNING_MS + 60_000
          : LEASE_MS;
  const holdsLock = h.jobState === "running" && ageMs < LEASE_MS;
  const isStale = holdsLock && ageMs >= STALE_RUNNING_MS && h.jobShaKind !== "none";
  const deployedQueried = isStale && h.hasAws;
  const closedAsDone = deployedQueried && h.deployedKind === "matches-last";
  const effectiveState = closedAsDone ? "done" : h.jobState;
  const stillRunning = effectiveState === "running" && ageMs < LEASE_MS;

  let outcome: "waits-ask" | "ask-ran" | "waits-auto" | "nothing-to-deploy" | "tried-once" | "waits-no-release";
  if (h.hasAsk) {
    outcome = stillRunning ? "waits-ask" : "ask-ran";
  } else if (stillRunning) {
    outcome = "waits-auto";
  } else if (h.jobShaKind === "head") {
    outcome = effectiveState === "done" ? "nothing-to-deploy" : "tried-once";
  } else if (h.olderFailedHead) {
    outcome = "tried-once";
  } else {
    outcome = "waits-no-release";
  }

  return { deployedQueried, closedAsDone, targetStateAfter: effectiveState, targetHasNote: closedAsDone, outcome };
}

defineOracle({
  id: "deploy-look-recovery",
  owns: ["deploy/deployer/look.ts"],
  law: {
    id: "deploy-look-stale-job-recovery",
    statement:
      "look() queries aws.deployed only for quiet running jobs past STALE_RUNNING_MS, closes only that stale job as done iff its commit matches the latest deployed release, leaves other listed and DB rows untouched, and immediately unblocks asks and auto-deploy.",
    authority: "deploy/deployer/look.ts",
  },
  arbitrary: Arbitrary.schema(LookRecoverySchema),
  histories: {
    fixedSeeds: [909, 1010],
    runs: 30,
    fixed: [
      {
        name: "stale-running-live-head-closed-and-nothing-to-deploy",
        enters: ["look:closed-stale", "look:nothing-to-deploy"],
        history: {
          jobState: "running",
          ageKind: "threshold",
          jobShaKind: "head",
          olderFailedHead: false,
          hasAws: true,
          deployedKind: "matches-last",
          hasAsk: false,
        },
      },
      {
        name: "stale-running-terminal-preserves-older-failed-auto-deploy-of-head",
        enters: ["look:closed-stale", "look:tried-once"],
        history: {
          jobState: "running",
          ageKind: "stale",
          jobShaKind: "prev",
          olderFailedHead: true,
          hasAws: true,
          deployedKind: "matches-last",
          hasAsk: false,
        },
      },
      {
        name: "stale-running-prev-live-unblocks-ask-in-same-look",
        enters: ["look:closed-stale", "look:ask-ran"],
        history: {
          jobState: "running",
          ageKind: "stale",
          jobShaKind: "prev",
          olderFailedHead: false,
          hasAws: true,
          deployedKind: "matches-last",
          hasAsk: true,
        },
      },
      {
        name: "fresh-running-job-waits-without-querying-aws",
        enters: ["look:no-aws-query", "look:waits-auto"],
        history: {
          jobState: "running",
          ageKind: "fresh",
          jobShaKind: "head",
          olderFailedHead: false,
          hasAws: true,
          deployedKind: "matches-last",
          hasAsk: false,
        },
      },
      {
        name: "stale-running-not-latest-deployed-keeps-waiting",
        enters: ["look:queried-not-live", "look:waits-ask"],
        history: {
          jobState: "running",
          ageKind: "stale",
          jobShaKind: "prev",
          olderFailedHead: false,
          hasAws: true,
          deployedKind: "matches-not-last",
          hasAsk: true,
        },
      },
      {
        name: "stale-running-deployed-error-and-expired-lease",
        enters: ["look:queried-error", "look:waits-auto"],
        history: {
          jobState: "running",
          ageKind: "stale",
          jobShaKind: "head",
          olderFailedHead: false,
          hasAws: true,
          deployedKind: "error",
          hasAsk: false,
        },
      },
    ],
  },
  states: [
    "look:closed-stale",
    "look:no-aws-query",
    "look:queried-not-live",
    "look:queried-error",
    "look:nothing-to-deploy",
    "look:tried-once",
    "look:ask-ran",
    "look:waits-auto",
    "look:waits-ask",
  ],
  model: modelLookRecovery,
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h, observe) => {
        const { db, sql } = makeFullDeployDb(true);
        const clock = makeInstantClock();
        try {
          await Effect.runPromise(Effect.provideService(writeSpec(sql, AWS_SPEC), Clock.Clock, clock.clock));
          if (h.hasAsk) {
            db.run("INSERT INTO deploy_control (id, auto, ask, ask_by, ask_at) VALUES (1, 1, ?, 'ada', 1)", [`deploy ${SHA_A}`]);
          } else {
            db.run("INSERT INTO deploy_control (id, auto) VALUES (1, 1)");
          }
          const now = clock.now();
          const ageMs =
            h.ageKind === "fresh"
              ? STALE_RUNNING_MS - 1
              : h.ageKind === "threshold"
                ? STALE_RUNNING_MS
                : h.ageKind === "stale"
                  ? STALE_RUNNING_MS + 60_000
                  : LEASE_MS;
          const jobSha = h.jobShaKind === "head" ? SHA_A : h.jobShaKind === "prev" ? SHA_B : null;
          const dbState = h.jobState === "failed" ? "failed: old" : h.jobState;
          db.run(
            "INSERT INTO deploy_jobs (kind, command, source, sha, started, alive, state, log) VALUES ('deploy', 'deploy older', 'auto-deploy', ?, ?, ?, 'failed: old', '')",
            [h.olderFailedHead ? SHA_A : SHA_C, now - LEASE_MS - 10_000, now - LEASE_MS - 10_000]
          );
          db.run(
            "INSERT INTO deploy_jobs (kind, command, source, sha, started, alive, state, log) VALUES ('deploy', 'deploy job', ?, ?, ?, ?, ?, '')",
            [h.olderFailedHead ? "terminal" : "auto-deploy", jobSha, now - ageMs, now - ageMs, dbState]
          );
          const targetId = 2;

          let deployedQueried = false;
          const jobShort = (jobSha ?? SHA_C).slice(0, 12);
          const otherShort = SHA_C.slice(0, 12);
          const aws: AwsApi = {
            putRelease: () => Effect.succeed(1),
            deployed: Effect.suspend(() => {
              deployedQueried = true;
              if (h.deployedKind === "error") return Effect.fail(new DeployError({ message: "ssm down" }));
              if (h.deployedKind === "empty") return Effect.succeed([]);
              if (h.deployedKind === "matches-last") return Effect.succeed([otherShort, jobShort]);
              if (h.deployedKind === "matches-not-last") return Effect.succeed([jobShort, otherShort]);
              return Effect.succeed([otherShort]);
            }),
            load: () => Effect.succeed("ok"),
            back: Effect.succeed("ok"),
            setLive: () => Effect.void,
          };

          const line = await Effect.runPromise(
            Effect.provideService(
              look({
                sql,
                fetch: makeSimpleGithubFetch(SHA_A),
                cloud: h.hasAws ? { aws } : {},
                mine: () => true,
              }),
              Clock.Clock,
              clock.clock
            )
          );

          const jobsAfter = await Effect.runPromise(readJobs(sql, 5));
          const targetRow = jobsAfter.find((r) => r.id === targetId)!;
          const olderRow = jobsAfter.find((r) => r.id === 1)!;
          if (olderRow.state.at !== "failed") throw new Error("older job row mutated");
          const targetLog = new TextDecoder().decode(await Effect.runPromise(readLog(sql, targetId, 0)));
          const targetHasNote = targetLog.includes(`release ${jobShort} is already running on the machine.`);
          const closedAsDone = h.jobState === "running" && targetRow.state.at === "done";

          let outcome: ReturnType<typeof modelLookRecovery>["outcome"];
          if (line.includes("the ask of ada waits.")) outcome = "waits-ask";
          else if (line.includes("The deploy that ada asked for")) outcome = "ask-ran";
          else if (line.includes("A job runs on the instance")) outcome = "waits-auto";
          else if (line.includes("nothing to deploy.")) outcome = "nothing-to-deploy";
          else if (line.includes("a commit is tried one time.")) outcome = "tried-once";
          else if (line.includes("GitHub has no release of it yet")) outcome = "waits-no-release";
          else throw new Error(`unexpected look line: ${line}`);

          if (!deployedQueried) observe("reach", "look:no-aws-query");
          else if (closedAsDone) observe("reach", "look:closed-stale");
          else if (h.deployedKind === "error") observe("reach", "look:queried-error");
          else observe("reach", "look:queried-not-live");
          if (
            outcome === "nothing-to-deploy" ||
            outcome === "tried-once" ||
            outcome === "ask-ran" ||
            outcome === "waits-auto" ||
            outcome === "waits-ask"
          ) {
            observe("reach", `look:${outcome}`);
          }

          observe("result", {
            deployedQueried,
            closedAsDone,
            targetStateAfter: targetRow.state.at,
            targetHasNote,
            outcome,
          });
        } finally {
          db.close();
        }
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint === "result")?.value;
    return differs("deploy-look-stale-job-recovery", "result", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "wedged-stale-job-not-closed-caught",
      law: "deploy-look-stale-job-recovery",
      history: "stale-running-live-head-closed-and-nothing-to-deploy",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "result"
            ? {
                ...o,
                value: {
                  deployedQueried: true,
                  closedAsDone: false,
                  targetStateAfter: "running",
                  targetHasNote: false,
                  outcome: "waits-auto",
                },
              }
            : o
        ),
    },
    {
      name: "closing-all-listed-jobs-instead-of-stale-id-caught",
      law: "deploy-look-stale-job-recovery",
      history: "stale-running-terminal-preserves-older-failed-auto-deploy-of-head",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "result"
            ? {
                ...o,
                value: {
                  ...(o.value as Record<string, unknown>),
                  outcome: "nothing-to-deploy",
                },
              }
            : o
        ),
    },
  ],
});
