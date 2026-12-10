// Dual-target Erga Oracles for Deployer Core & Rollback:
//   - deploy/deployer/job.ts
//   - deploy/deployer/deploy.ts
//   - deploy/deployer/rollback.ts

import { Arbitrary, Clock, Duration, Effect, Schema } from "effect";
import { deploy } from "../../../deploy/deployer/deploy.ts";
import { DeployError } from "../../../deploy/deployer/http.ts";
import { type Event as JobEvent, type Job, step as jobStep } from "../../../deploy/deployer/job.ts";
import type { Release } from "../../../deploy/deployer/release-format.ts";
import { previousVersion, rollback } from "../../../deploy/deployer/rollback.ts";
import type { Spec } from "../../../deploy/deployer/spec.ts";
import type { AwsApi } from "../../../deploy/hosts/aws/deployer/aws.ts";
import { Cloudflare } from "../../../deploy/hosts/cloudflare/deployer/cloudflare-api.ts";
import { defineOracle, differs, pass, scheduleFrom, violation } from "../index.ts";
import { type ToyAwsDeployScenario, toyAwsDeploy, toyAwsRollback, toyJobStep, toyPreviousVersion } from "./toy.ts";

// ================================================================ 1. Deploy job state machine

const StepSpec = Schema.Struct({
  id: Schema.Literals(["bucket", "machine", "files", "worker", "live"]),
  title: Schema.Literals(["Upload", "Migrate", "Load", "Health"]),
});

const JobEventSchema = Schema.Union([
  Schema.Struct({ type: Schema.Literal("start"), steps: Schema.Array(StepSpec).check(Schema.isMaxLength(4)) }),
  Schema.Struct({ type: Schema.Literal("done"), detail: Schema.Literals(["", "3 files", "healthy"]) }),
  Schema.Struct({
    type: Schema.Literal("failed"),
    why: Schema.Literals(["unhealthy", "timeout", "refused"]),
    restore: Schema.NullOr(Schema.Literals(["v-old", "aaaaaaaaaaaa"])),
  }),
  Schema.Struct({ type: Schema.Literal("rolled back") }),
  Schema.Struct({ type: Schema.Literal("rollback failed"), why: Schema.Literals(["api down", "no version"]) }),
]);

const JobHistorySchema = Schema.Struct({
  events: Schema.Array(JobEventSchema).check(Schema.isMinLength(1), Schema.isMaxLength(10)),
});
type JobHistory = typeof JobHistorySchema.Type;

function driveJob(
  stepper: (j: Job, e: JobEvent) => ReturnType<typeof jobStep>,
  h: JobHistory,
  observe: (cp: string, v: unknown) => void
): void {
  let job: Job = { at: "new" };
  const transitions: Array<{ at: string; effects: readonly unknown[]; serializable: boolean }> = [];
  for (const ev of h.events) {
    const next = stepper(job, ev);
    const roundtrip = JSON.stringify(JSON.parse(JSON.stringify(next.job))) === JSON.stringify(next.job);
    observe("reach", `state:${next.job.at}`);
    if (next.effects.length === 0 && JSON.stringify(next.job) === JSON.stringify(job)) observe("reach", "ignored-event");
    if (next.job.at === "rollback") observe("reach", "entered-rollback");
    if (next.job.at === "failed" && next.job.rolledBack) observe("reach", "rolled-back");
    if (next.job.at === "failed" && !next.job.rolledBack) observe("reach", "failed-no-rollback");
    transitions.push({ at: next.job.at, effects: next.effects, serializable: roundtrip });
    job = next.job;
  }
  observe("final", job);
  observe("transitions", transitions);
}

defineOracle({
  id: "deploy-job-machine",
  owns: ["deploy/deployer/job.ts"],
  law: {
    id: "deploy-job-state-machine",
    statement:
      "deploy/deployer/job.ts executes steps in strict order, rolls back only with a restore target, ignores out-of-state events, and stays plain JSON data.",
    authority: "deploy/deployer/job.ts",
  },
  arbitrary: Arbitrary.schema(JobHistorySchema),
  histories: {
    fixedSeeds: [101, 202],
    runs: 30,
    fixed: [
      {
        name: "happy-path-steps",
        enters: ["state:step", "state:done"],
        history: {
          events: [
            {
              type: "start",
              steps: [
                { id: "files", title: "Upload" },
                { id: "live", title: "Health" },
              ],
            },
            { type: "done", detail: "3 files" },
            { type: "done", detail: "" },
          ],
        },
      },
      {
        name: "empty-steps-done",
        enters: ["state:done"],
        history: { events: [{ type: "start", steps: [] }] },
      },
      {
        name: "rollback-success-and-ignored-after",
        enters: ["entered-rollback", "rolled-back", "ignored-event"],
        history: {
          events: [
            { type: "start", steps: [{ id: "live", title: "Health" }] },
            { type: "failed", why: "unhealthy", restore: "v-old" },
            { type: "rolled back" },
            { type: "done", detail: "3 files" },
          ],
        },
      },
      {
        name: "rollback-failed",
        enters: ["entered-rollback", "failed-no-rollback"],
        history: {
          events: [
            { type: "start", steps: [{ id: "live", title: "Health" }] },
            { type: "failed", why: "unhealthy", restore: "v-old" },
            { type: "rollback failed", why: "api down" },
          ],
        },
      },
      {
        name: "failed-without-restore",
        enters: ["failed-no-rollback"],
        history: {
          events: [
            { type: "start", steps: [{ id: "bucket", title: "Upload" }] },
            { type: "failed", why: "refused", restore: null },
          ],
        },
      },
    ],
  },
  states: ["state:step", "state:done", "entered-rollback", "rolled-back", "failed-no-rollback", "ignored-event"],
  measured: ["state:new", "state:rollback", "state:failed"],
  model: (h) => {
    let job: Job = { at: "new" };
    const transitions: Array<{ at: string; effects: readonly unknown[]; serializable: boolean }> = [];
    for (const ev of h.events) {
      const next = toyJobStep(job, ev);
      transitions.push({ at: next.job.at, effects: next.effects, serializable: true });
      job = next.job;
    }
    return { final: job, transitions };
  },
  targets: [
    { name: "real", kind: "real", drive: (h, observe) => driveJob(jobStep, h, observe) },
    { name: "toy", kind: "toy", drive: (h, observe) => driveJob(toyJobStep, h, observe) },
  ],
  differential: {
    against: ["real", "toy"],
    project: (trace) => trace.filter((o) => o.checkpoint !== "reach"),
  },
  check: (_h, trace, expected) => {
    const final = trace.find((o) => o.checkpoint === "final")?.value;
    const transitions = trace.find((o) => o.checkpoint === "transitions")?.value;
    return (
      differs("deploy-job-state-machine", "final", final, expected.final) ??
      differs("deploy-job-state-machine", "transitions", transitions, expected.transitions) ??
      pass
    );
  },
  calibrations: [
    {
      name: "dropped-rollback-effect-caught",
      law: "deploy-job-state-machine",
      history: "rollback-success-and-ignored-after",
      corrupt: (trace) => trace.map((o) => (o.checkpoint === "final" ? { ...o, value: { at: "done" } } : o)),
    },
  ],
});

// ================================================================ 2. Deploy & Rollback Orchestrator (AWS + Cloudflare)

const VersionLit = Schema.Literals(["aaaaaaaaaaaa", "bbbbbbbbbbbb", "cccccccccccc"]);
const OkFail = Schema.Literals(["ok", "fail"]);

const AwsDeploySchema = Schema.Struct({
  hasApi: Schema.Boolean,
  onBranch: Schema.Literals(["yes", "no", "err"]),
  deployedBefore: Schema.Array(VersionLit).check(Schema.isMaxLength(3)),
  version: VersionLit,
  bucketOutcome: OkFail,
  deployedOutcome: OkFail,
  loadOutcome: OkFail,
  setLiveOutcome: OkFail,
  rollbackOutcome: OkFail,
  scheduleChoices: Schema.Array(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 5 }))).check(Schema.isMaxLength(6)),
});

const AwsRollbackSchema = Schema.Struct({
  hasApi: Schema.Boolean,
  deployedErr: Schema.Boolean,
  deployed: Schema.Array(VersionLit).check(Schema.isMaxLength(4)),
  confirm: Schema.Boolean,
  loadOutcome: OkFail,
  setLiveOutcome: OkFail,
});

const PrevEntrySchema = Schema.Struct({
  versions: Schema.Array(
    Schema.Struct({
      version_id: Schema.Literals(["", "v1", "v2", "v3"]),
      // -1 encodes NaN percentage so Schema.Literals remains finite
      percentage: Schema.Literals([-1, 0, 25, 50, 100]),
    })
  ).check(Schema.isMaxLength(3)),
});

const decodePrev = (deps: readonly { readonly versions: readonly { readonly version_id: string; readonly percentage: number }[] }[]) =>
  deps.map((d) => ({
    versions: d.versions.map((v) => ({ version_id: v.version_id, percentage: v.percentage < 0 ? Number.NaN : v.percentage })),
  }));

const OrchestratorHistorySchema = Schema.Struct({
  awsDeploy: AwsDeploySchema,
  awsRollback: AwsRollbackSchema,
  prevDeployments: Schema.Array(PrevEntrySchema).check(Schema.isMaxLength(4)),
  cfMissingApi: Schema.Boolean,
  cfBadBinding: Schema.Boolean,
  cfRollbackOk: Schema.Boolean,
  cfRollbackScenario: Schema.Literals(["ok", "unhealthy", "stale", "missing-version", "missing-db", "no-prev", "bad-dates", "now-unknown"]),
});
type OrchestratorHistory = typeof OrchestratorHistorySchema.Type;

function makeAwsSpec(): Spec {
  return {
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
    settings: { FOO: "bar" },
    secrets: [],
  };
}

function makeCfSpec(): Spec {
  return {
    repo: "github.com/example/erga",
    branch: "main",
    target: {
      kind: "cloudflare",
      account: "0123456789abcdef0123456789abcdef",
      worker: "erga-example",
      database: "erga-example",
      app: { kind: "domain", zoneName: "example.com", hostname: "erga.example.com" },
      pages: { kind: "zone", zoneName: "pages.example.com" },
    },
    settings: {},
    secrets: [],
  };
}

function makeRelease(version: string, badBinding = false): Release {
  return {
    version,
    built: "2026-12-01T00:00:00Z",
    worker: {
      name: "erga",
      compatibilityDate: "2026-11-01",
      env: badBinding ? { WEIRD: { type: "unknown-kind" } } : { DB: { type: "d1" } },
    },
    mainModule: "index.js",
    modules: { "index.js": new Uint8Array([1]) },
    assets: {},
    migrations: {},
  };
}

function classifyDeployError(msg: string): ToyAwsDeployScenario extends never ? never : string {
  if (msg.includes("has no AWS API")) return "no-api";
  if (msg.includes("branch-check-err")) return "on-branch-err";
  if (msg.includes("is not a commit of")) return "not-on-branch";
  if (msg.includes("It is rolled back to")) return "rolled-back";
  if (msg.includes("failed too:")) return "rollback-failed";
  return "step-failed";
}

async function driveRealOrchestrator(h: OrchestratorHistory, observe: (cp: string, v: unknown) => void): Promise<void> {
  // 1. AWS deploy with deterministic async interleaving via scheduleFrom
  const d = h.awsDeploy;
  const sched = scheduleFrom(d.scheduleChoices);
  const calls: string[] = [];
  const logs: string[] = [];
  const awsApi: AwsApi = {
    putRelease: (rel) =>
      Effect.tryPromise({
        try: async () => {
          calls.push(`putRelease:${rel.version}`);
          const p = sched.schedule(d.bucketOutcome, "bucket");
          await sched.waitIdle();
          if ((await p) === "fail") throw new DeployError({ message: "bucket-fail" });
          return 1_500_000;
        },
        catch: (e) => (e instanceof DeployError ? e : new DeployError({ message: String(e) })),
      }),
    deployed: Effect.suspend(() => {
      calls.push("deployed");
      return d.deployedOutcome === "fail" ? Effect.fail(new DeployError({ message: "deployed-fail" })) : Effect.succeed(d.deployedBefore);
    }),
    load: (ver) =>
      Effect.suspend(() => {
        calls.push(`load:${ver}`);
        const isRollback = ver !== d.version;
        const outcome = isRollback ? d.rollbackOutcome : d.loadOutcome;
        return outcome === "fail" ? Effect.fail(new DeployError({ message: "load-fail" })) : Effect.succeed(`runs ${ver}`);
      }),
    back: Effect.suspend(() => {
      calls.push("back");
      return d.rollbackOutcome === "fail" ? Effect.fail(new DeployError({ message: "back-fail" })) : Effect.succeed("runs before");
    }),
    setLive: (ver) =>
      Effect.suspend(() => {
        calls.push(`setLive:${ver}`);
        return d.setLiveOutcome === "fail" ? Effect.fail(new DeployError({ message: "setLive-fail" })) : Effect.void;
      }),
  };

  const deployRes = await Effect.runPromise(
    Effect.result(
      deploy(makeAwsSpec(), makeRelease(d.version), {
        aws: d.hasApi ? awsApi : undefined,
        onBranch: (v) =>
          Effect.suspend(() => {
            calls.push(`onBranch:${v}`);
            if (d.onBranch === "err") return Effect.fail(new DeployError({ message: "branch-check-err" }));
            return Effect.succeed(d.onBranch === "yes");
          }),
        log: (line) => logs.push(line),
      })
    )
  );
  const awsDeployResult = {
    ok: deployRes._tag === "Success",
    errorKind: deployRes._tag === "Success" ? "none" : classifyDeployError(deployRes.failure.message),
    calls,
    logCount: logs.length,
  };
  observe("reach", `aws-deploy:${awsDeployResult.errorKind}`);
  observe("aws_deploy", awsDeployResult);

  // 2. AWS rollback
  const rb = h.awsRollback;
  const rbCalls: string[] = [];
  const rbApi: AwsApi = {
    putRelease: () => Effect.succeed(0),
    deployed: Effect.suspend(() => {
      rbCalls.push("deployed");
      return rb.deployedErr ? Effect.fail(new DeployError({ message: "deployed-err" })) : Effect.succeed(rb.deployed);
    }),
    load: (ver) =>
      Effect.suspend(() => {
        rbCalls.push(`load:${ver}`);
        return rb.loadOutcome === "fail" ? Effect.fail(new DeployError({ message: "rb-load-fail" })) : Effect.succeed(`runs ${ver}`);
      }),
    back: Effect.succeed(""),
    setLive: (ver) =>
      Effect.suspend(() => {
        rbCalls.push(`setLive:${ver}`);
        return rb.setLiveOutcome === "fail" ? Effect.fail(new DeployError({ message: "rb-live-fail" })) : Effect.void;
      }),
  };
  const rbLogs: string[] = [];
  const rbRes = await Effect.runPromise(
    Effect.result(
      rollback(makeAwsSpec(), {
        aws: rb.hasApi ? rbApi : undefined,
        log: (l) => rbLogs.push(l),
        ok: Effect.sync(() => {
          rbCalls.push("confirm");
          return rb.confirm;
        }),
      })
    )
  );
  const awsRollbackResult = {
    ok: rbRes._tag === "Success",
    targetVersion: rbRes._tag === "Success" ? rbRes.success : null,
    calls: rbCalls,
  };
  observe("reach", awsRollbackResult.ok ? "aws-rollback:ok" : "aws-rollback:fail");
  observe("aws_rollback", awsRollbackResult);
  if (rb.hasApi && !rb.deployedErr && rb.deployed.length === 0) {
    observe("aws_rb_empty_msg", rbRes._tag === "Failure" && rbRes.failure.message.includes("the one that it runs"));
  }

  // 3. previousVersion
  const prev = previousVersion(decodePrev(h.prevDeployments));
  observe("previous_version", prev);
  observe("reach", prev ? "prev:found" : "prev:none");

  // 4. Cloudflare preflight & rollback paths (real-only invariants)
  const cfSpec = makeCfSpec();
  if (h.cfMissingApi) {
    const noCfDeploy = await Effect.runPromise(
      Effect.result(deploy(cfSpec, makeRelease("aaaaaaaaaaaa"), { onBranch: () => Effect.succeed(true), log: () => {} }))
    );
    const noCfRollback = await Effect.runPromise(Effect.result(rollback(cfSpec, { log: () => {}, ok: Effect.succeed(true) })));
    observe("cf_missing_api", {
      deployErr: noCfDeploy._tag === "Failure" && noCfDeploy.failure.message.includes("no Cloudflare API"),
      rollbackErr: noCfRollback._tag === "Failure" && noCfRollback.failure.message.includes("no Cloudflare API"),
    });
    observe("reach", "cf:no-api");
  }
  if (h.cfBadBinding) {
    const cf = new Cloudflare("tok", async () => Response.json({ success: true, result: {} }));
    const badRes = await Effect.runPromise(
      Effect.result(
        deploy(cfSpec, makeRelease("aaaaaaaaaaaa", true), { cloudflare: cf, onBranch: () => Effect.succeed(true), log: () => {} })
      )
    );
    observe("cf_bad_binding", badRes._tag === "Failure" && badRes.failure.message.includes("WEIRD"));
    observe("reach", "cf:bad-binding");
  }

  // Cloudflare rollback end-to-end with synthetic Cloudflare API & instant deterministic clock
  const cfCalls: string[] = [];
  const cfLogs: string[] = [];
  let postedBody = "";
  let clockNow = 1_800_000_000_000;
  const instantClock: Clock.Clock = {
    currentTimeMillisUnsafe: () => clockNow,
    currentTimeMillis: Effect.sync(() => clockNow),
    currentTimeNanosUnsafe: () => BigInt(clockNow) * 1_000_000n,
    currentTimeNanos: Effect.sync(() => BigInt(clockNow) * 1_000_000n),
    monotonicTimeNanosUnsafe: () => BigInt(clockNow) * 1_000_000n,
    monotonicTimeNanos: Effect.sync(() => BigInt(clockNow) * 1_000_000n),
    sleep: (d) => Effect.sync(() => void (clockNow += Duration.toMillis(d))),
  };
  const nowMs = clockNow;
  const sc = h.cfRollbackScenario;
  const cfFetch = async (input: Request | string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const path = url.pathname;
    cfCalls.push(`${init?.method ?? "GET"} ${path}`);
    if (path.endsWith("/deployments") && (init?.method ?? "GET") === "GET") {
      const deployments =
        sc === "no-prev"
          ? [{ created_on: "2026-12-02T00:00:00Z", versions: [{ version_id: "ver-2", percentage: 100 }] }]
          : sc === "bad-dates"
            ? [
                { created_on: "not-a-date", versions: [{ version_id: "ver-1", percentage: 100 }] },
                { created_on: "2026-12-02T00:00:00Z", versions: [{ version_id: "ver-2", percentage: 100 }] },
              ]
            : [
                { created_on: "2026-12-01T00:00:00Z", versions: [{ version_id: "ver-1", percentage: 100 }] },
                { created_on: "2026-12-02T00:00:00Z", versions: [{ version_id: "ver-2", percentage: 100 }] },
              ];
      return Response.json({ success: true, result: { deployments } });
    }
    if (path.endsWith("/versions/ver-2")) {
      const bindings =
        sc === "now-unknown"
          ? []
          : [
              { name: "ERGA_VERSION", type: "plain_text", text: "bbbbbbbbbbbb" },
              { name: "DB", type: "d1", id: "db-1" },
            ];
      return Response.json({ success: true, result: { resources: { bindings } } });
    }
    if (path.endsWith("/versions/ver-1")) {
      const bindings =
        sc === "missing-version"
          ? [{ name: "DB", type: "d1", id: "db-1" }]
          : sc === "missing-db"
            ? [{ name: "ERGA_VERSION", type: "plain_text", text: "aaaaaaaaaaaa" }]
            : [
                { name: "ERGA_VERSION", type: "plain_text", text: "aaaaaaaaaaaa" },
                { name: "DB", type: "d1", id: "db-1" },
              ];
      return Response.json({ success: true, result: { resources: { bindings } } });
    }
    if (path.endsWith("/deployments") && init?.method === "POST") {
      postedBody = String(init.body ?? "");
      return Response.json({ success: true, result: { id: "dep-rb" } });
    }
    if (path.includes("/d1/database/db-1/query")) {
      const row =
        sc === "ok" || sc === "bad-dates" || sc === "now-unknown"
          ? { at: nowMs, version: "aaaaaaaaaaaa", ok: 1, checks: JSON.stringify({ db: { ok: true, ms: 1 } }) }
          : sc === "unhealthy"
            ? { at: nowMs, version: "aaaaaaaaaaaa", ok: 0, checks: JSON.stringify({ db: { ok: false, error: "broken" } }) }
            : { at: nowMs - 600_000, version: "bbbbbbbbbbbb", ok: 1, checks: "{}" };
      return Response.json({ success: true, result: [{ results: [row] }] });
    }
    return Response.json({ success: false, errors: [{ message: "unexpected" }] }, { status: 404 });
  };
  const cfRbRes = await Effect.runPromise(
    Effect.result(
      Effect.provideService(
        rollback(cfSpec, {
          cloudflare: new Cloudflare("tok", cfFetch),
          log: (l) => cfLogs.push(l),
          ok: Effect.succeed(h.cfRollbackOk),
          waitMs: 10_000,
        }),
        Clock.Clock,
        instantClock
      )
    )
  );
  const postedRollback = cfCalls.some((c) => c.startsWith("POST "));
  observe("cf_rollback", {
    ok: cfRbRes._tag === "Success",
    version: cfRbRes._tag === "Success" ? cfRbRes.success : null,
    postedRollback,
    postedHasRollbackNote: !postedRollback || postedBody.includes("rollback"),
    err: cfRbRes._tag === "Failure" ? cfRbRes.failure.message : null,
    logs: cfLogs,
  });
  observe("reach", `cf-rollback:${sc === "no-prev" ? "no-prev" : h.cfRollbackOk ? sc : "cancelled"}`);
}

function driveToyOrchestrator(h: OrchestratorHistory, observe: (cp: string, v: unknown) => void): void {
  const d = h.awsDeploy;
  const awsDeployResult = toyAwsDeploy({
    hasApi: d.hasApi,
    onBranch: d.onBranch,
    deployedBefore: d.deployedBefore,
    version: d.version,
    bucketOutcome: d.bucketOutcome,
    deployedOutcome: d.deployedOutcome,
    loadOutcome: d.loadOutcome,
    setLiveOutcome: d.setLiveOutcome,
    rollbackOutcome: d.rollbackOutcome,
  });
  observe("reach", `aws-deploy:${awsDeployResult.errorKind}`);
  observe("aws_deploy", awsDeployResult);

  const rb = h.awsRollback;
  const awsRollbackResult = toyAwsRollback({
    hasApi: rb.hasApi,
    deployed: rb.deployedErr ? "err" : rb.deployed,
    confirm: rb.confirm,
    loadOutcome: rb.loadOutcome,
    setLiveOutcome: rb.setLiveOutcome,
  });
  observe("reach", awsRollbackResult.ok ? "aws-rollback:ok" : "aws-rollback:fail");
  observe("aws_rollback", awsRollbackResult);

  const prev = toyPreviousVersion(decodePrev(h.prevDeployments));
  observe("previous_version", prev);
  observe("reach", prev ? "prev:found" : "prev:none");
  const sc = h.cfRollbackScenario;
  observe("reach", `cf-rollback:${sc === "no-prev" ? "no-prev" : h.cfRollbackOk ? sc : "cancelled"}`);
}

defineOracle({
  id: "deploy-orchestrator-rollback",
  owns: ["deploy/deployer/deploy.ts", "deploy/deployer/rollback.ts"],
  law: {
    id: "deploy-rollback-orchestration",
    statement:
      "deploy() and rollback() enforce branch checks, step ordering, automatic rollback on unhealthy loads, duplicate-safe previous version selection, and user confirmation.",
    authority: "deploy/deployer/deploy.ts, deploy/deployer/rollback.ts",
  },
  arbitrary: Arbitrary.schema(OrchestratorHistorySchema),
  histories: {
    fixedSeeds: [303, 404],
    runs: 30,
    fixed: [
      {
        name: "aws-deploy-happy-and-cf-rollback-ok",
        enters: ["aws-deploy:none", "aws-rollback:ok", "prev:found", "cf-rollback:ok"],
        history: {
          awsDeploy: {
            hasApi: true,
            onBranch: "yes",
            deployedBefore: ["aaaaaaaaaaaa"],
            version: "bbbbbbbbbbbb",
            bucketOutcome: "ok",
            deployedOutcome: "ok",
            loadOutcome: "ok",
            setLiveOutcome: "ok",
            rollbackOutcome: "ok",
            scheduleChoices: [0, 1],
          },
          awsRollback: {
            hasApi: true,
            deployedErr: false,
            deployed: ["aaaaaaaaaaaa", "bbbbbbbbbbbb"],
            confirm: true,
            loadOutcome: "ok",
            setLiveOutcome: "ok",
          },
          prevDeployments: [{ versions: [{ version_id: "v2", percentage: 100 }] }, { versions: [{ version_id: "v1", percentage: 100 }] }],
          cfMissingApi: true,
          cfBadBinding: true,
          cfRollbackOk: true,
          cfRollbackScenario: "ok",
        },
      },
      {
        name: "aws-load-fail-rollback-and-duplicate-deployed-list",
        enters: ["aws-deploy:rolled-back", "aws-rollback:ok", "cf-rollback:cancelled"],
        history: {
          awsDeploy: {
            hasApi: true,
            onBranch: "yes",
            deployedBefore: ["aaaaaaaaaaaa"],
            version: "bbbbbbbbbbbb",
            bucketOutcome: "ok",
            deployedOutcome: "ok",
            loadOutcome: "fail",
            setLiveOutcome: "ok",
            rollbackOutcome: "ok",
            scheduleChoices: [0],
          },
          awsRollback: {
            hasApi: true,
            deployedErr: false,
            deployed: ["aaaaaaaaaaaa", "bbbbbbbbbbbb", "bbbbbbbbbbbb"],
            confirm: true,
            loadOutcome: "ok",
            setLiveOutcome: "ok",
          },
          prevDeployments: [{ versions: [{ version_id: "", percentage: 100 }] }, { versions: [{ version_id: "v1", percentage: 100 }] }],
          cfMissingApi: false,
          cfBadBinding: false,
          cfRollbackOk: false,
          cfRollbackScenario: "ok",
        },
      },
      {
        name: "setlive-fail-rollback-fail-and-cf-unhealthy",
        enters: ["aws-deploy:rollback-failed", "aws-rollback:fail", "cf-rollback:unhealthy"],
        history: {
          awsDeploy: {
            hasApi: true,
            onBranch: "yes",
            deployedBefore: ["aaaaaaaaaaaa"],
            version: "bbbbbbbbbbbb",
            bucketOutcome: "ok",
            deployedOutcome: "ok",
            loadOutcome: "ok",
            setLiveOutcome: "fail",
            rollbackOutcome: "fail",
            scheduleChoices: [0],
          },
          awsRollback: {
            hasApi: true,
            deployedErr: false,
            deployed: [],
            confirm: true,
            loadOutcome: "ok",
            setLiveOutcome: "ok",
          },
          prevDeployments: [
            {
              versions: [
                { version_id: "v1", percentage: -1 },
                { version_id: "v2", percentage: 50 },
              ],
            },
            { versions: [{ version_id: "v1", percentage: 100 }] },
          ],
          cfMissingApi: false,
          cfBadBinding: false,
          cfRollbackOk: true,
          cfRollbackScenario: "unhealthy",
        },
      },
      {
        name: "not-on-branch-and-cf-missing-version",
        enters: ["aws-deploy:not-on-branch", "prev:none", "cf-rollback:missing-version"],
        history: {
          awsDeploy: {
            hasApi: true,
            onBranch: "no",
            deployedBefore: [],
            version: "aaaaaaaaaaaa",
            bucketOutcome: "ok",
            deployedOutcome: "ok",
            loadOutcome: "ok",
            setLiveOutcome: "ok",
            rollbackOutcome: "ok",
            scheduleChoices: [],
          },
          awsRollback: {
            hasApi: false,
            deployedErr: false,
            deployed: [],
            confirm: false,
            loadOutcome: "ok",
            setLiveOutcome: "ok",
          },
          prevDeployments: [],
          cfMissingApi: false,
          cfBadBinding: false,
          cfRollbackOk: true,
          cfRollbackScenario: "missing-version",
        },
      },
      {
        name: "cf-missing-db-and-no-prev",
        enters: ["cf-rollback:missing-db"],
        history: {
          awsDeploy: {
            hasApi: true,
            onBranch: "yes",
            deployedBefore: [],
            version: "aaaaaaaaaaaa",
            bucketOutcome: "ok",
            deployedOutcome: "ok",
            loadOutcome: "ok",
            setLiveOutcome: "ok",
            rollbackOutcome: "ok",
            scheduleChoices: [],
          },
          awsRollback: {
            hasApi: true,
            deployedErr: false,
            deployed: ["bbbbbbbbbbbb", "bbbbbbbbbbbb"],
            confirm: true,
            loadOutcome: "ok",
            setLiveOutcome: "ok",
          },
          prevDeployments: [],
          cfMissingApi: false,
          cfBadBinding: false,
          cfRollbackOk: true,
          cfRollbackScenario: "missing-db",
        },
      },
      {
        name: "cf-bad-dates-and-now-unknown",
        enters: ["cf-rollback:now-unknown"],
        history: {
          awsDeploy: {
            hasApi: true,
            onBranch: "yes",
            deployedBefore: [],
            version: "aaaaaaaaaaaa",
            bucketOutcome: "ok",
            deployedOutcome: "ok",
            loadOutcome: "ok",
            setLiveOutcome: "ok",
            rollbackOutcome: "ok",
            scheduleChoices: [],
          },
          awsRollback: {
            hasApi: true,
            deployedErr: false,
            deployed: ["aaaaaaaaaaaa"],
            confirm: true,
            loadOutcome: "ok",
            setLiveOutcome: "ok",
          },
          prevDeployments: [],
          cfMissingApi: false,
          cfBadBinding: false,
          cfRollbackOk: true,
          cfRollbackScenario: "now-unknown",
        },
      },
    ],
  },
  states: [
    "aws-deploy:none",
    "aws-deploy:rolled-back",
    "aws-deploy:rollback-failed",
    "aws-deploy:not-on-branch",
    "aws-rollback:ok",
    "aws-rollback:fail",
    "prev:found",
    "prev:none",
    "cf-rollback:ok",
    "cf-rollback:cancelled",
    "cf-rollback:unhealthy",
    "cf-rollback:missing-version",
    "cf-rollback:missing-db",
    "cf-rollback:now-unknown",
  ],
  measured: [
    "aws-deploy:no-api",
    "aws-deploy:on-branch-err",
    "aws-deploy:step-failed",
    "cf:no-api",
    "cf:bad-binding",
    "cf-rollback:stale",
    "cf-rollback:no-prev",
    "cf-rollback:bad-dates",
  ],
  model: (h) => ({
    awsDeploy: toyAwsDeploy({
      hasApi: h.awsDeploy.hasApi,
      onBranch: h.awsDeploy.onBranch,
      deployedBefore: h.awsDeploy.deployedBefore,
      version: h.awsDeploy.version,
      bucketOutcome: h.awsDeploy.bucketOutcome,
      deployedOutcome: h.awsDeploy.deployedOutcome,
      loadOutcome: h.awsDeploy.loadOutcome,
      setLiveOutcome: h.awsDeploy.setLiveOutcome,
      rollbackOutcome: h.awsDeploy.rollbackOutcome,
    }),
    awsRollback: toyAwsRollback({
      hasApi: h.awsRollback.hasApi,
      deployed: h.awsRollback.deployedErr ? "err" : h.awsRollback.deployed,
      confirm: h.awsRollback.confirm,
      loadOutcome: h.awsRollback.loadOutcome,
      setLiveOutcome: h.awsRollback.setLiveOutcome,
    }),
    prev: toyPreviousVersion(decodePrev(h.prevDeployments)),
  }),
  targets: [
    { name: "real", kind: "real", drive: driveRealOrchestrator },
    { name: "toy", kind: "toy", drive: driveToyOrchestrator },
  ],
  differential: {
    against: ["real", "toy"],
    project: (trace) =>
      trace.filter((o) => o.checkpoint === "aws_deploy" || o.checkpoint === "aws_rollback" || o.checkpoint === "previous_version"),
  },
  check: (h, trace, expected) => {
    const d = trace.find((o) => o.checkpoint === "aws_deploy")?.value;
    const rb = trace.find((o) => o.checkpoint === "aws_rollback")?.value;
    const prev = trace.find((o) => o.checkpoint === "previous_version")?.value;
    const base =
      differs("deploy-rollback-orchestration", "aws_deploy", d, expected.awsDeploy) ??
      differs("deploy-rollback-orchestration", "aws_rollback", rb, expected.awsRollback) ??
      differs("deploy-rollback-orchestration", "previous_version", prev, expected.prev);
    if (base) return base;

    const cfRb = trace.find((o) => o.checkpoint === "cf_rollback")?.value as
      | { ok: boolean; version: string | null; postedRollback: boolean; postedHasRollbackNote: boolean; err: string | null; logs: string[] }
      | undefined;
    if (cfRb) {
      const sc = h.cfRollbackScenario;
      if (!cfRb.postedHasRollbackNote) {
        return violation("deploy-rollback-orchestration", "cf_rollback", "rollback POST must carry rollback annotation");
      }
      if (sc === "no-prev") {
        if (cfRb.ok || cfRb.postedRollback || !cfRb.err?.includes("no deployment of another version")) {
          return violation("deploy-rollback-orchestration", "cf_rollback", "no-prev rollback must fail before posting", {
            actual: cfRb,
            expected: "no deployment error",
          });
        }
      } else if (!h.cfRollbackOk) {
        if (cfRb.ok || cfRb.postedRollback || cfRb.err !== "Not rolled back.") {
          return violation("deploy-rollback-orchestration", "cf_rollback", "cancelled rollback must fail with 'Not rolled back.'", {
            actual: cfRb,
            expected: { ok: false, postedRollback: false, err: "Not rolled back." },
          });
        }
      } else if (sc === "ok" || sc === "bad-dates" || sc === "now-unknown") {
        if (!cfRb.ok || cfRb.version !== "aaaaaaaaaaaa" || !cfRb.postedRollback) {
          return violation("deploy-rollback-orchestration", "cf_rollback", "healthy Cloudflare rollback must return prior version", {
            actual: cfRb,
            expected: { ok: true, version: "aaaaaaaaaaaa", postedRollback: true },
          });
        }
        if (sc === "now-unknown" && !cfRb.logs[0]?.includes("runs release ?")) {
          return violation("deploy-rollback-orchestration", "cf_rollback", "unknown current release should log '?'", {
            actual: cfRb.logs,
            expected: "runs release ?",
          });
        }
        if (sc === "ok" && !cfRb.logs[1]?.includes("(release aaaaaaaaaaaa)")) {
          return violation("deploy-rollback-orchestration", "cf_rollback", "known target release should log '(release ...)'", {
            actual: cfRb.logs,
            expected: "(release aaaaaaaaaaaa)",
          });
        }
      } else if (sc === "missing-version" || sc === "missing-db") {
        if (cfRb.ok || !cfRb.err?.includes("names no release")) {
          return violation("deploy-rollback-orchestration", "cf_rollback", `${sc} rollback must fail with names no release`, {
            actual: cfRb,
            expected: "names no release",
          });
        }
        if (sc === "missing-version" && (!cfRb.logs[2]?.includes("release ?") || cfRb.logs[1]?.includes("(release "))) {
          return violation("deploy-rollback-orchestration", "cf_rollback", "missing-version log format mismatch", {
            actual: cfRb.logs,
            expected: "release ?",
          });
        }
      } else if (sc === "unhealthy") {
        if (cfRb.ok || !cfRb.err?.startsWith("The health check fails after the rollback:")) {
          return violation("deploy-rollback-orchestration", "cf_rollback", "unhealthy rollback must report health check failure", {
            actual: cfRb,
            expected: "The health check fails after the rollback: ...",
          });
        }
      } else if (sc === "stale") {
        if (cfRb.ok || !cfRb.err?.startsWith("No health row after the rollback:")) {
          return violation("deploy-rollback-orchestration", "cf_rollback", "stale rollback must report missing health row", {
            actual: cfRb,
            expected: "No health row after the rollback: ...",
          });
        }
      }
    }
    const emptyMsg = trace.find((o) => o.checkpoint === "aws_rb_empty_msg")?.value;
    if (emptyMsg !== undefined && emptyMsg !== true) {
      return violation("deploy-rollback-orchestration", "aws_rb_empty_msg", "empty deployed list must say 'the one that it runs'");
    }
    const cfMissing = trace.find((o) => o.checkpoint === "cf_missing_api")?.value as
      | { deployErr: boolean; rollbackErr: boolean }
      | undefined;
    if (cfMissing && (!cfMissing.deployErr || !cfMissing.rollbackErr)) {
      return violation("deploy-rollback-orchestration", "cf_missing_api", "missing Cloudflare API must be rejected cleanly");
    }
    const cfBad = trace.find((o) => o.checkpoint === "cf_bad_binding")?.value;
    if (cfBad !== undefined && cfBad !== true) {
      return violation("deploy-rollback-orchestration", "cf_bad_binding", "unknown binding must be rejected before deploy");
    }
    return pass;
  },
  calibrations: [
    {
      name: "duplicate-rollback-target-caught",
      law: "deploy-rollback-orchestration",
      history: "aws-load-fail-rollback-and-duplicate-deployed-list",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint === "aws_rollback"
            ? {
                ...o,
                value: {
                  ok: true,
                  targetVersion: "bbbbbbbbbbbb",
                  calls: ["deployed", "confirm", "load:bbbbbbbbbbbb", "setLive:bbbbbbbbbbbb"],
                },
              }
            : o
        ),
    },
  ],
});
