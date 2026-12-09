// Stateful Erga Oracle for AWS cloud deployer automatic retry after `bun erga setup` updates the gate hash:
//   - deploy/deployer/look.ts (`isGateRefusal`, `due`, `look`)
//   - deploy/deployer/instance.ts (`readLookJobs` preserving full failure reason up to MAX_STATE)
//   - deploy/hosts/aws/deployer/aws-cloud.ts (`cloudAws` `gateUpdatedAt` via SSM `LastModifiedDate`)
// Imported by `deploy-instance-look.oracle.test.ts`.

import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { Arbitrary, Clock, Duration, Effect, Schema } from "effect";
import { DeployError, type Fetch } from "../../../deploy/deployer/http.ts";
import { NoTable, readJobs, type Sql, writeSpec } from "../../../deploy/deployer/instance.ts";
import { due, isGateRefusal, look } from "../../../deploy/deployer/look.ts";
import type { Spec } from "../../../deploy/deployer/spec.ts";
import type { AwsApi } from "../../../deploy/hosts/aws/deployer/aws.ts";
import { Aws } from "../../../deploy/hosts/aws/deployer/aws-api.ts";
import { cloudAws, gateProblem } from "../../../deploy/hosts/aws/deployer/aws-cloud.ts";
import { defineOracle, differs, pass } from "../index.ts";

const SHA_HEAD = "a".repeat(40);
const SHA_PREV = "b".repeat(40);
const GATE_OLD = "1".repeat(64);
const GATE_NEW = "2".repeat(64);
const MIGRATION_SQL = readFileSync(new URL("../../../server/migrations/0001_erga.sql", import.meta.url), "utf8");

function makeClock(start = 1_800_000_000_000) {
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

function makeDb(): { db: Database; sql: Sql } {
  const db = new Database(":memory:");
  db.exec(MIGRATION_SQL);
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

const GateRetryScenario = Schema.Struct({
  priorKind: Schema.Literals(["gate-mismatch", "gate-unset", "gate-missing-in-release", "other-failure", "done"]),
  ssmTiming: Schema.Literals(["before", "equal", "after", "not-found", "error"]),
  lockHeld: Schema.Boolean,
  hasAws: Schema.Boolean,
});
type GateRetryScenario = typeof GateRetryScenario.Type;

interface GateRetryOutcome {
  dueRetried: boolean;
  queriedGate: boolean;
  lookRetried: boolean;
  ssmLastModMsExact: boolean;
}

function modelGateRetry(h: GateRetryScenario): GateRetryOutcome {
  const isRefusal = h.priorKind == "gate-mismatch" || h.priorKind == "gate-unset";
  const queriedGate = h.hasAws && !h.lockHeld && isRefusal;
  const dueRetried = !h.lockHeld && isRefusal && h.ssmTiming == "after";
  const lookRetried = queriedGate && h.ssmTiming == "after";
  return { dueRetried, queriedGate, lookRetried, ssmLastModMsExact: true };
}

function makeGithubFetch(headSha: string): Fetch {
  const refLine = `${headSha} refs/heads/main\n`;
  const pkt = (s: string) => `${(s.length + 4).toString(16).padStart(4, "0")}${s}`;
  const refsBody = `${pkt("# service=git-upload-pack\n")}0000${pkt(refLine)}0000`;
  const atom = `<feed><entry><id>tag:github.com,2008:Grit::Commit/${headSha}</id><title>head</title><updated>2026-12-09T00:00:00Z</updated></entry></feed>`;
  return (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes("/info/refs")) return new Response(refsBody, { status: 200 });
    if (url.includes("/commits/")) return new Response(atom, { status: 200 });
    if (url.includes("/token?")) return new Response(JSON.stringify({ token: "tok" }), { status: 200 });
    if (url.includes("/manifests/")) return new Response("", { status: 404 });
    return new Response("", { status: 404 });
  }) as Fetch;
}

const SPEC: Spec = {
  repo: "github.com/example/erga",
  branch: "main",
  target: {
    kind: "aws",
    account: "123456789012",
    region: "us-west-2",
    stack: "erga-example",
    bucket: "erga-bucket",
    machine: "i-0123456789abcdef0",
    app: "staging-alb.example.com",
    pages: { kind: "domain", domain: "pages.example.net" },
  },
  settings: {},
  secrets: [],
};

const con = <H>(name: string, enters: readonly string[], build: () => H) => ({ name, bases: 1, enters, build });

defineOracle<GateRetryScenario, GateRetryScenario, GateRetryOutcome>({
  id: "deploy-look-gate-retry",
  owns: ["deploy/deployer/look.ts", "deploy/deployer/instance.ts", "deploy/hosts/aws/deployer/aws-cloud.ts"],
  law: {
    id: "deploy-look-gate-retry",
    statement:
      "After `bun erga setup` updates AWS `/erga-gate/<stack>/installed`, a commit whose prior job failed only due to a gate-hash refusal (`another edge function` or `setup has not recorded`) is retried by auto-deploy iff `LastModifiedDate > tried.alive` and no job holds the lock; non-gate failures, missing-release-gate refusals, unchanged/older hashes, and SSM failures never retry and never trigger unnecessary SSM reads.",
    authority: "deploy/deployer/look.ts, deploy/deployer/instance.ts, deploy/hosts/aws/deployer/aws-cloud.ts",
  },
  arbitrary: Arbitrary.schema(GateRetryScenario),
  histories: {
    fixedSeeds: [0, 1],
    runs: 50,
    constructed: [
      con("mismatch-after-setup-retries", ["retried"], () => ({
        priorKind: "gate-mismatch",
        ssmTiming: "after",
        lockHeld: false,
        hasAws: true,
      })),
      con("unset-after-setup-retries", ["retried"], () => ({
        priorKind: "gate-unset",
        ssmTiming: "after",
        lockHeld: false,
        hasAws: true,
      })),
      con("mismatch-before-setup-waits", ["waited"], () => ({
        priorKind: "gate-mismatch",
        ssmTiming: "before",
        lockHeld: false,
        hasAws: true,
      })),
      con("mismatch-equal-ts-waits", ["waited"], () => ({
        priorKind: "gate-mismatch",
        ssmTiming: "equal",
        lockHeld: false,
        hasAws: true,
      })),
      con("missing-release-gate-never-retries", ["no-query"], () => ({
        priorKind: "gate-missing-in-release",
        ssmTiming: "after",
        lockHeld: false,
        hasAws: true,
      })),
      con("other-failure-never-retries", ["no-query"], () => ({
        priorKind: "other-failure",
        ssmTiming: "after",
        lockHeld: false,
        hasAws: true,
      })),
      con("lock-held-skips-gate-query", ["no-query"], () => ({
        priorKind: "gate-mismatch",
        ssmTiming: "after",
        lockHeld: true,
        hasAws: true,
      })),
      con("done-job-skips-gate-query", ["no-query"], () => ({
        priorKind: "done",
        ssmTiming: "after",
        lockHeld: false,
        hasAws: true,
      })),
    ],
  },
  states: ["retried", "waited", "no-query"],
  model: modelGateRetry,
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(h, observe) {
        const { db, sql } = makeDb();
        try {
          const clock = makeClock();
          const now = clock.now();
          const triedAlive = now - 60_000;
          await Effect.runPromise(Effect.provideService(writeSpec(sql, SPEC), Clock.Clock, clock.clock));
          db.run("INSERT INTO deploy_control (id, auto) VALUES (1, 1)");

          const ver = SHA_HEAD.slice(0, 12);
          const whyFor = (): string => {
            if (h.priorKind == "gate-mismatch") return gateProblem({ version: ver, gate: GATE_NEW }, GATE_OLD)!;
            if (h.priorKind == "gate-unset") return gateProblem({ version: ver, gate: GATE_NEW }, null)!;
            if (h.priorKind == "gate-missing-in-release") return gateProblem({ version: ver, gate: undefined }, GATE_OLD)!;
            return "on the machine (Failed): health check failed";
          };
          const dbState = h.priorKind == "done" ? "done" : `failed: ${whyFor()}`;
          db.run(
            "INSERT INTO deploy_jobs (kind, command, source, sha, started, alive, state, log) VALUES ('deploy', 'deploy head', 'auto-deploy', ?, ?, ?, ?, '')",
            [SHA_HEAD, triedAlive, triedAlive, dbState]
          );
          if (h.lockHeld) {
            db.run(
              "INSERT INTO deploy_jobs (kind, command, source, sha, started, alive, state, log) VALUES ('deploy', 'manual', 'terminal', ?, ?, ?, 'running', '')",
              [SHA_PREV, now - 5_000, now - 5_000]
            );
          }

          // Exercise real `cloudAws.api.gateUpdatedAt` parsing SSM `LastModifiedDate` (epoch seconds -> epoch ms) + ParameterNotFound.
          const updatedAtMs =
            h.ssmTiming == "before"
              ? triedAlive - 1_000
              : h.ssmTiming == "equal"
                ? triedAlive
                : h.ssmTiming == "after"
                  ? triedAlive + 1_000
                  : null;
          const ssmFetch: Fetch = (async () => {
            if (h.ssmTiming == "not-found")
              return new Response(JSON.stringify({ __type: "ParameterNotFound", message: "not found" }), { status: 400 });
            if (h.ssmTiming == "error")
              return new Response(JSON.stringify({ __type: "AccessDeniedException", message: "denied" }), { status: 400 });
            return new Response(
              JSON.stringify({
                Parameter: { Value: GATE_NEW, LastModifiedDate: updatedAtMs! / 1000 },
              }),
              { status: 200 }
            );
          }) as Fetch;
          const realCloud = cloudAws(new Aws({ id: "AKID", secret: "sec" }, "us-west-2", ssmFetch), {
            stack: "erga-example",
            bucket: "erga-bucket",
            machine: "i-0123456789abcdef0",
            document: "doc-1",
          });
          let ssmLastModMsExact = false;
          if (h.ssmTiming == "error") {
            const err = await Effect.runPromise(Effect.flip(realCloud.api.gateUpdatedAt!));
            ssmLastModMsExact = err instanceof DeployError;
          } else {
            const gotAt = await Effect.runPromise(realCloud.api.gateUpdatedAt!);
            ssmLastModMsExact = gotAt === updatedAtMs;
          }
          // Also check `isGateRefusal` rejects bad version lengths / non-matching prefixes.
          if (isGateRefusal("Release short is not deployed: the release has another edge function than the one installed.")) {
            ssmLastModMsExact = false;
          }
          if (isGateRefusal(`Release ${ver} is not deployed: the release does not say which edge function it has.`)) {
            ssmLastModMsExact = false;
          }

          // Exercise pure `due()` directly with readJobs row shape.
          const jobsNow = await Effect.runPromise(readJobs(sql, 5));
          const dueRetried = due(jobsNow, SHA_HEAD, now, updatedAtMs) === null;

          let queriedGate = false;
          const aws: AwsApi = {
            putRelease: () => Effect.succeed(1),
            deployed: Effect.succeed([]),
            load: () => Effect.succeed("ok"),
            back: Effect.succeed("ok"),
            setLive: () => Effect.void,
            gateUpdatedAt: Effect.suspend(() => {
              queriedGate = true;
              return realCloud.api.gateUpdatedAt!;
            }),
          };

          const line = await Effect.runPromise(
            Effect.provideService(
              look({
                sql,
                fetch: makeGithubFetch(SHA_HEAD),
                cloud: h.hasAws ? { aws } : {},
                mine: () => true,
              }),
              Clock.Clock,
              clock.clock
            )
          );
          const lookRetried = line.includes("GitHub has no release of it yet: the look waits.");
          observe("reach", !queriedGate ? "no-query" : lookRetried ? "retried" : "waited");
          observe("result", { dueRetried, queriedGate, lookRetried, ssmLastModMsExact } satisfies GateRetryOutcome);
        } finally {
          db.close();
        }
      },
    },
  ],
  check: (_h, trace, expected) =>
    differs("deploy-look-gate-retry", "result", trace.find((o) => o.checkpoint == "result")?.value, expected) ?? pass,
  calibrations: [
    {
      name: "catches-gate-refusal-never-retried-after-setup",
      law: "deploy-look-gate-retry",
      history: "mismatch-after-setup-retries",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint == "result" ? { ...o, value: { ...(o.value as GateRetryOutcome), dueRetried: false, lookRetried: false } } : o
        ),
    },
    {
      name: "catches-non-gate-failure-retried",
      law: "deploy-look-gate-retry",
      history: "other-failure-never-retries",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint == "result" ? { ...o, value: { ...(o.value as GateRetryOutcome), dueRetried: true, lookRetried: true } } : o
        ),
    },
  ],
});
