// Oracle for deploy/hosts/cloudflare/deployer/worker.ts and worker-main.ts
// (specOf validation, deployer scheduled/fetch loop, lock contention, crashed-job settle,
// GitHub/GHCR digest check, admin deploy & rollback, auto-deploy, health/rollback, renew, worker-main exports).
// Imported by dev/oracles/deploy/deploy-cloudflare.oracle.test.ts.

import { Arbitrary, Schema } from "effect";
import { DEPLOYER_AGENT, MANIFEST_ACCEPT } from "../../../deploy/deployer/source.ts";
import { DeployerState } from "../../../deploy/hosts/cloudflare/deployer/store.ts";
import { seal } from "../../../deploy/hosts/cloudflare/deployer/token.ts";
import {
  deployer,
  type Env,
  type IO,
  specOf,
  type State,
  WAIT_EACH_MS,
  WAIT_MS,
} from "../../../deploy/hosts/cloudflare/deployer/worker.ts";
import { defineOracle, differs, pass } from "../index.ts";
import {
  ACC,
  DB_ID,
  KEY,
  makeBundle,
  makeCommitsAtom,
  makeD1,
  makeDb,
  makeJwt,
  makeRefsBody,
  makeStateDO,
  runUploadRetryMatrix,
  runWorkerSubCase,
  SHA1,
  SHA2,
  VER1,
  VER2,
  validSpec,
  WORKER,
} from "./cloudflare-worker-harness.ts";

const WorkerScenarioSchema = Schema.Literals([
  "auto-deploy-happy-and-renew",
  "auto-deploy-releases-single-assets-renew-fail",
  "auto-deploy-batch-assets-no-self",
  "auto-deploy-stale-retry-and-no-before",
  "auto-deploy-upload-timeout-retry",
  "auto-deploy-wait-states-and-limits",
  "auto-deploy-unhealthy-rollback",
  "auto-deploy-no-token",
  "auto-deploy-already-running",
  "admin-deploy-bad-digest",
  "admin-deploy-unknown-sha",
  "admin-deploy-edge-errors",
  "admin-rollback-happy",
  "admin-rollback-no-prev",
  "admin-rollback-and-settle-edges",
  "settle-crashed-job-rollback",
  "settle-crashed-job-healthy",
  "lock-held-skips",
  "no-spec-and-bad-spec",
  "fetch-delegates-and-worker-main",
]);

const WorkerHistorySchema = Schema.Struct({
  scenario: WorkerScenarioSchema,
  directFallback: Schema.Boolean,
});
type WorkerHistory = typeof WorkerHistorySchema.Type;

defineOracle({
  id: "deploy.cloudflare.deployer-worker",
  owns: ["deploy/hosts/cloudflare/deployer/worker.ts", "deploy/hosts/cloudflare/deployer/worker-main.ts"],
  law: {
    id: "cloudflare-deployer-worker-contract",
    statement:
      "specOf strictly validates instance identity and safe names; deployer scheduled runs enforce DO lock, crashed-job settlement, GHCR SHA-256 digest checks, admin deploy/rollback guards, auto-deploy health/rollback and self-renew, and an auto-deploy of a head that GitHub still builds waits for its release up to WAIT_MS in the same run (never for an admin's ask or releases mode); GitHub's 429 or 5xx is asked again in the same run (3 tries); worker-main exports only default and DeployerState.",
    authority: "deploy/hosts/cloudflare/deployer/worker.ts, deploy/hosts/cloudflare/deployer/worker-main.ts",
  },
  arbitrary: Arbitrary.schema(WorkerHistorySchema),
  histories: {
    fixedSeeds: [3505, 3506],
    runs: 15,
    fixed: [
      {
        name: "worker-auto-deploy-happy-and-renew",
        enters: ["worker:deployed", "worker:renewed"],
        history: { scenario: "auto-deploy-happy-and-renew", directFallback: false },
      },
      {
        name: "worker-auto-deploy-direct-fallback",
        enters: ["worker:deployed", "worker:renewed"],
        history: { scenario: "auto-deploy-happy-and-renew", directFallback: true },
      },
      {
        name: "worker-auto-deploy-releases-single-assets-renew-fail",
        enters: ["worker:deployed"],
        history: { scenario: "auto-deploy-releases-single-assets-renew-fail", directFallback: false },
      },
      {
        name: "worker-auto-deploy-batch-assets-no-self",
        enters: ["worker:deployed"],
        history: { scenario: "auto-deploy-batch-assets-no-self", directFallback: false },
      },
      {
        name: "worker-auto-deploy-stale-retry",
        enters: ["worker:rolled-back"],
        history: { scenario: "auto-deploy-stale-retry-and-no-before", directFallback: false },
      },
      {
        name: "worker-auto-deploy-no-before",
        enters: ["worker:failed"],
        history: { scenario: "auto-deploy-stale-retry-and-no-before", directFallback: true },
      },
      {
        name: "worker-auto-deploy-upload-timeout-retry",
        enters: ["worker:deployed", "worker:rolled-back"],
        history: { scenario: "auto-deploy-upload-timeout-retry", directFallback: false },
      },
      {
        name: "worker-auto-deploy-wait-states-and-limits",
        enters: ["worker:waited"],
        history: { scenario: "auto-deploy-wait-states-and-limits", directFallback: false },
      },
      {
        name: "worker-auto-deploy-unhealthy-rollback",
        enters: ["worker:rolled-back"],
        history: { scenario: "auto-deploy-unhealthy-rollback", directFallback: false },
      },
      {
        name: "worker-auto-deploy-no-token",
        enters: ["worker:waited"],
        history: { scenario: "auto-deploy-no-token", directFallback: false },
      },
      {
        name: "worker-auto-deploy-already-running",
        enters: ["worker:already-running"],
        history: { scenario: "auto-deploy-already-running", directFallback: false },
      },
      {
        name: "worker-admin-deploy-bad-digest",
        enters: ["worker:failed"],
        history: { scenario: "admin-deploy-bad-digest", directFallback: false },
      },
      {
        name: "worker-admin-deploy-unknown-sha",
        enters: ["worker:failed"],
        history: { scenario: "admin-deploy-unknown-sha", directFallback: false },
      },
      {
        name: "worker-admin-deploy-edge-errors",
        enters: ["worker:failed"],
        history: { scenario: "admin-deploy-edge-errors", directFallback: false },
      },
      {
        name: "worker-admin-rollback-happy",
        enters: ["worker:rolled-back"],
        history: { scenario: "admin-rollback-happy", directFallback: false },
      },
      {
        name: "worker-admin-rollback-no-prev",
        enters: ["worker:failed"],
        history: { scenario: "admin-rollback-no-prev", directFallback: false },
      },
      {
        name: "worker-admin-rollback-and-settle-edges",
        enters: ["worker:settled"],
        history: { scenario: "admin-rollback-and-settle-edges", directFallback: false },
      },
      {
        name: "worker-settle-crashed-rollback",
        enters: ["worker:settled"],
        history: { scenario: "settle-crashed-job-rollback", directFallback: false },
      },
      {
        name: "worker-settle-crashed-healthy",
        enters: ["worker:settled"],
        history: { scenario: "settle-crashed-job-healthy", directFallback: false },
      },
      {
        name: "worker-lock-held-skips",
        enters: ["worker:lock-held"],
        history: { scenario: "lock-held-skips", directFallback: false },
      },
      {
        name: "worker-no-spec-and-bad-spec",
        enters: ["worker:bad-spec"],
        history: { scenario: "no-spec-and-bad-spec", directFallback: false },
      },
      {
        name: "worker-fetch-and-worker-main",
        enters: ["worker:main-exports-ok"],
        history: { scenario: "fetch-delegates-and-worker-main", directFallback: false },
      },
    ],
  },
  states: [
    "worker:deployed",
    "worker:renewed",
    "worker:rolled-back",
    "worker:waited",
    "worker:already-running",
    "worker:failed",
    "worker:settled",
    "worker:lock-held",
    "worker:bad-spec",
    "worker:main-exports-ok",
  ],
  model: (h: WorkerHistory) => ({
    specOfMatrixOk: true,
    outcome:
      h.scenario == "auto-deploy-happy-and-renew"
        ? "deployed+renewed"
        : h.scenario == "auto-deploy-releases-single-assets-renew-fail"
          ? "releases-single+renew-kept"
          : h.scenario == "auto-deploy-batch-assets-no-self"
            ? "batch+no-self"
            : h.scenario == "auto-deploy-stale-retry-and-no-before"
              ? h.directFallback
                ? "failed:no-before"
                : "rolled-back:stale-retry"
              : h.scenario == "auto-deploy-upload-timeout-retry"
                ? "upload-timeout-retry-ok"
                : h.scenario == "auto-deploy-wait-states-and-limits"
                  ? "wait-states-ok"
                  : h.scenario == "auto-deploy-unhealthy-rollback"
                    ? "rolled-back-with-restore"
                    : h.scenario == "auto-deploy-no-token"
                      ? "no-token"
                      : h.scenario == "auto-deploy-already-running"
                        ? "already-running"
                        : h.scenario == "admin-deploy-bad-digest"
                          ? "failed:digest"
                          : h.scenario == "admin-deploy-unknown-sha"
                            ? "failed:unknown-sha"
                            : h.scenario == "admin-deploy-edge-errors"
                              ? "admin-edges-ok"
                              : h.scenario == "admin-rollback-happy"
                                ? "admin-rollback-ok"
                                : h.scenario == "admin-rollback-no-prev"
                                  ? "failed:no-prev"
                                  : h.scenario == "admin-rollback-and-settle-edges"
                                    ? "rollback-settle-edges-ok"
                                    : h.scenario == "settle-crashed-job-rollback"
                                      ? "settled:rolled-back"
                                      : h.scenario == "settle-crashed-job-healthy"
                                        ? "settled:healthy"
                                        : h.scenario == "lock-held-skips"
                                          ? "lock-held"
                                          : h.scenario == "no-spec-and-bad-spec"
                                            ? "bad-spec"
                                            : "main-exports-ok",
  }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h, observe) => {
        // 1. specOf validation matrix
        const base = validSpec();
        const errOf = (v: unknown) => {
          try {
            specOf(v, { ACCOUNT: ACC, WORKER });
            return "";
          } catch (e) {
            return (e as Error).message;
          }
        };
        const specOfMatrixOk =
          specOf(base, { ACCOUNT: ACC, WORKER }).target.worker == WORKER &&
          specOf({ ...base, target: { ...base.target, database: "a".repeat(63) } }, { ACCOUNT: ACC, WORKER }).target.database.length ==
            63 &&
          specOf(
            {
              ...base,
              target: {
                kind: "cloudflare",
                account: ACC,
                worker: WORKER,
                database: "erga-example",
                app: { kind: "workers.dev" },
                subdomain: "acme",
                pages: { kind: "shared" },
              },
            },
            { ACCOUNT: ACC, WORKER }
          ).target.subdomain == "acme" &&
          errOf(null).includes("another instance") &&
          errOf({ ...base, target: { ...base.target, kind: "aws" } }).includes("another instance") &&
          errOf({ ...base, target: { ...base.target, account: "b".repeat(32) } }).includes("another instance") &&
          errOf({ ...base, target: { ...base.target, worker: "other" } }).includes("another instance") &&
          errOf({ ...base, repo: "gitlab.com/a/b" }).includes("not one that this deployer reads") &&
          errOf({ ...base, repo: `github.com/a/${"b".repeat(200)}` }).includes("not one that this deployer reads") &&
          errOf({ ...base, branch: "a..b" }).includes("not one that this deployer reads") &&
          errOf({ ...base, target: { ...base.target, database: "BAD_DB" } }).includes("not one that this deployer reads") &&
          errOf({ ...base, target: { ...base.target, app: { kind: "domain", zoneName: "example.com", hostname: "bad host" } } }).includes(
            "not one that this deployer reads"
          ) &&
          errOf({ ...base, target: { ...base.target, app: { kind: "workers.dev" }, subdomain: undefined } }).includes(
            "not one that this deployer reads"
          ) &&
          errOf({ ...base, target: { ...base.target, pages: undefined } }).includes("not one that this deployer reads") &&
          errOf({ ...base, settings: undefined }).includes("not one that this deployer reads") &&
          errOf({ ...base, settings: { ERGA_SECRET: "bad" } }).includes("not one that this deployer reads") &&
          errOf({ ...base, settings: { PAGES_DOMAIN: "bad" } }).includes("not one that this deployer reads") &&
          errOf({ ...base, settings: { lowercase: "bad" } }).includes("not one that this deployer reads") &&
          errOf({ ...base, settings: { OK_KEY: 123 } }).includes("not one that this deployer reads");

        let now = 1_700_000_000_000;
        const logs: string[] = [];
        const origLog = console.log;
        console.log = (...args: unknown[]) => logs.push(args.map(String).join(" "));
        const bundle = await makeBundle(SHA2, {
          withSelf: h.scenario == "auto-deploy-happy-and-renew" || h.scenario == "auto-deploy-releases-single-assets-renew-fail",
          withHeaders: h.scenario != "auto-deploy-batch-assets-no-self",
          migration: h.scenario == "auto-deploy-unhealthy-rollback" ? "0002_add.sql" : undefined,
        });
        const workersDevSpec = {
          ...base,
          target: {
            kind: "cloudflare" as const,
            account: ACC,
            worker: WORKER,
            database: "erga-example",
            app: { kind: "workers.dev" as const },
            subdomain: "acme",
            pages: { kind: "zone" as const, zoneName: "pages.example.com" },
          },
        };

        let outcome = "unknown";
        const db = makeDb({
          spec:
            h.scenario == "no-spec-and-bad-spec"
              ? undefined
              : h.scenario == "auto-deploy-releases-single-assets-renew-fail"
                ? workersDevSpec
                : base,
          control:
            h.scenario == "admin-deploy-bad-digest"
              ? { auto: 0, ask: `deploy ${SHA2}`, ask_by: "ada", ask_at: now }
              : h.scenario == "admin-deploy-unknown-sha"
                ? { auto: 0, ask: `deploy ${"9".repeat(40)}`, ask_by: "ada", ask_at: now }
                : h.scenario == "admin-rollback-happy" || h.scenario == "admin-rollback-no-prev"
                  ? { auto: 0, ask: "rollback", ask_by: "ada", ask_at: now }
                  : h.scenario == "auto-deploy-releases-single-assets-renew-fail"
                    ? { auto: 1, auto_mode: "releases" }
                    : { auto: 1, auto_mode: "commits" },
          existingJobs:
            h.scenario == "settle-crashed-job-rollback" || h.scenario == "settle-crashed-job-healthy"
              ? [{ kind: "deploy", sha: SHA2, state: "running", alive: now }]
              : [],
        });

        try {
          if (h.scenario == "fetch-delegates-and-worker-main") {
            const g = globalThis as Record<string, unknown>;
            const prevVer = g.ERGA_DEPLOYER_VERSION;
            g.ERGA_DEPLOYER_VERSION = VER1;
            try {
              const mod = await import("../../../deploy/hosts/cloudflare/deployer/worker-main.ts");
              const exportNames = Object.keys(mod).sort();
              const doStore = makeStateDO();
              const env: Env = {
                KEY,
                ACCOUNT: ACC,
                WORKER,
                DATABASE: DB_ID,
                DB: makeD1(db),
                STATE: doStore.binding,
                INSTANCE: { fetch: async () => new Response("ok") },
              };
              const res = await mod.default.fetch(new Request("https://deployer.internal/status"), env);
              if (exportNames.join(",") == "DeployerState,default" && mod.DeployerState === DeployerState && res.status == 200) {
                outcome = "main-exports-ok";
                observe("reach", "worker:main-exports-ok");
              }
            } finally {
              if (prevVer === undefined) delete g.ERGA_DEPLOYER_VERSION;
              else g.ERGA_DEPLOYER_VERSION = prevVer;
            }
          } else if (h.scenario == "auto-deploy-upload-timeout-retry") {
            if (await runUploadRetryMatrix(base, bundle, now)) {
              outcome = "upload-timeout-retry-ok";
              observe("reach", "worker:deployed");
              observe("reach", "worker:rolled-back");
            }
          } else if (
            h.scenario == "auto-deploy-wait-states-and-limits" ||
            h.scenario == "admin-deploy-edge-errors" ||
            h.scenario == "admin-rollback-and-settle-edges"
          ) {
            const runSub = (cfg: Parameters<typeof runWorkerSubCase>[3]) => runWorkerSubCase(base, bundle, now, cfg);

            if (h.scenario == "auto-deploy-wait-states-and-limits") {
              const wOff = await runSub({ control: { auto: 0 } });
              const wOk = await runSub({ state: { tried: { sha: SHA2, n: 1, ok: true } } });
              const wMax = await runSub({ state: { tried: { sha: SHA2, n: 3, ok: false } } });
              const wNone = await runSub({ manifestMode: "404" });
              const wRefused = await runSub({ manifestMode: "refused" });
              const wNoTok = await runSub({ manifestMode: "no-token" });
              const wLastJob = await runSub({ existingJobs: [{ kind: "deploy", sha: SHA2, state: "done", alive: now - 1000 }] });
              const bLarge = await makeBundle(SHA2, {
                large: [{ path: "/_erga/big.wasm", source: "big.wasm", sha256: "a".repeat(64), size: 30_000_000 }],
              });
              const wLarge = await runSub({ subBundle: bLarge, headOk: false });
              const wTooMany = await runSub({ sessionMode: "too-many" });
              // A head that GitHub still builds: the run waits for its release up to WAIT_MS, and deploys it in the same
              // run once it is there; an admin's ask and releases mode never wait.
              const wLate = await runSub({ releaseAfterMs: 12_000 });
              const wAsk = await runSub({ control: { auto: 1, ask: `deploy ${SHA2}`, ask_by: "ada", ask_at: now }, manifestMode: "404" });
              const wRel = await runSub({ control: { auto: 1, auto_mode: "releases" }, manifestMode: "404" });
              const ok =
                wNone.waitedMs >= WAIT_MS &&
                wNone.waitedMs < WAIT_MS + WAIT_EACH_MS &&
                wNoTok.waitedMs >= WAIT_MS &&
                !wLate.line.includes("no release") &&
                wLate.jobRow != null &&
                wLate.waitedMs >= 12_000 &&
                wAsk.line.includes("has no release of") &&
                wAsk.waitedMs == 0 &&
                wRel.waitedMs == 0 &&
                wOff.line.includes("off") &&
                wOk.line.includes("nothing to deploy") &&
                wMax.line.includes("waits for a new commit") &&
                wNone.line.includes("no release of it yet") &&
                wRefused.line.includes("is not a release") &&
                wNoTok.line.includes("no release of it yet") &&
                wLastJob.line.includes("nothing to deploy") &&
                wLarge.line.includes("does not serve yet") &&
                wTooMany.line.includes("uploads of files, and the run has room for");
              if (ok) {
                outcome = "wait-states-ok";
                observe("reach", "worker:waited");
              }
            } else if (h.scenario == "admin-deploy-edge-errors") {
              const ask = { auto: 0, ask: `deploy ${SHA2}`, ask_by: "ada", ask_at: now };
              const eBadAsk = await runSub({ control: { auto: 0, ask: "rm -rf", ask_by: "ada", ask_at: now } });
              const eBusy = await runSub({
                control: ask,
                existingJobs: [{ kind: "deploy", sha: SHA1, state: "running", alive: now }],
              });
              const eNoBranch = await runSub({ refsEmpty: true });
              const eGh500 = await runSub({ refsStatus: 500 });
              // A rate limit or fault that passes in seconds: the same run asks again and goes on.
              const eGh429Once = await runSub({ control: ask, refsStatus: 429, refsRefused: 2 });
              const eGh500Once = await runSub({ control: ask, refsStatus: 500, refsRefused: 1 });
              const eBadFeed = await runSub({ badFeed: true });
              const eNoRel = await runSub({ control: ask, manifestMode: "404" });
              const eRefRel = await runSub({ control: ask, manifestMode: "refused" });
              const eBlob404 = await runSub({ control: ask, blob404: true });
              const eShortVer = await runSub({ control: ask, subBundle: await makeBundle(SHA2, { badVersion: "222" }) });
              const eBadVer = await runSub({ control: ask, subBundle: await makeBundle(SHA2, { badVersion: "000000000000" }) });
              const eMissMod = await runSub({ control: ask, subBundle: await makeBundle(SHA2, { missingModule: true }) });
              const eUnkBind = await runSub({ control: ask, subBundle: await makeBundle(SHA2, { unknownBinding: true }) });
              const eNoCfTok = await runSub({ control: ask, noToken: true });
              const eCf200False = await runSub({ control: ask, cfHttp200False: true });
              const eBadMig = await runSub({
                control: ask,
                subBundle: await makeBundle(SHA2, { migration: "0009_bad.sql", migrationSql: "INVALID SQL SYNTAX;" }),
              });
              const eNoJwt = await runSub({ control: ask, sessionMode: "no-jwt" });
              const eUnkHash = await runSub({ control: ask, sessionMode: "unknown-hash" });
              const eNoDone = await runSub({ control: ask, sessionMode: "no-done" });
              const ok =
                eBadAsk.line.includes("not one that the deployer reads") &&
                eBusy.line.includes("A job runs on the instance: the deployer waits") &&
                eNoBranch.line.includes("GitHub lists no branch") &&
                eGh500.line.includes("answered 500") &&
                eGh500.line.endsWith("(3 calls)") &&
                eGh500Once.jobRow != null &&
                !eGh429Once.line.includes("answered") &&
                eGh429Once.jobRow != null &&
                eBadFeed.line.includes("can't read GitHub's feed") &&
                eNoRel.line.includes("has no release of") &&
                eRefRel.line.includes("it is not a release") &&
                eBlob404.line.includes("does not have its bundle") &&
                eShortVer.line.includes("not that commit") &&
                eBadVer.line.includes("not that commit") &&
                eMissMod.line.includes("it has no bundle/index.js") &&
                eUnkBind.line.includes("MY_KV") &&
                eNoCfTok.line.includes("no token") &&
                eCf200False.line.includes("[code 7]") &&
                eBadMig.line.includes("database refused the migration 0009_bad.sql") &&
                eNoJwt.line.includes("gave no upload token") &&
                eUnkHash.line.includes("asked for a file that the release doesn't have") &&
                eNoDone.line.includes("didn't say that the upload was complete");
              if (ok) {
                outcome = "admin-edges-ok";
                observe("reach", "worker:failed");
              }
            } else {
              const eRbBad = await runSub({ control: { auto: 0, ask: "rollback", ask_by: "ada", ask_at: now }, healthOk: false });
              const eSettleNoUpload = await runSub({
                control: { auto: 0 },
                existingJobs: [{ kind: "deploy", sha: SHA2, state: "running", alive: now }],
                state: { job: { row: 1, sha: SHA2 } },
              });
              const eSettleNoBefore = await runSub({
                control: { auto: 0 },
                existingJobs: [{ kind: "deploy", sha: SHA2, state: "running", alive: now }],
                state: { job: { row: 1, sha: SHA2, before: null, upload: `${VER2}-1` } },
                healthOk: false,
              });
              const eSettleRbFail = await runSub({
                control: { auto: 0 },
                existingJobs: [{ kind: "deploy", sha: SHA2, state: "running", alive: now }],
                state: { job: { row: 1, sha: SHA2, before: "v-prev-1", upload: `${VER2}-1` } },
                healthOk: false,
                rollbackFail: true,
              });
              const ok =
                eRbBad.line.includes("The health check fails after the rollback") &&
                Boolean(eSettleNoUpload.jobRow?.state.includes("Nothing that the instance runs changed.")) &&
                Boolean(eSettleNoBefore.jobRow?.state.includes("no version before it to go back to.")) &&
                Boolean(eSettleRbFail.jobRow?.state.includes("The rollback to v-prev-1 failed too"));
              if (ok) {
                outcome = "rollback-settle-edges-ok";
                observe("reach", "worker:settled");
              }
            }
          } else {
            const initialDo: Record<string, unknown> = {};
            if (h.scenario != "auto-deploy-no-token") {
              initialDo.token = await seal(KEY, "cf-secret-token");
            }
            if (h.scenario == "lock-held-skips") {
              initialDo.state = { lock: now };
            } else if (h.scenario == "settle-crashed-job-rollback" || h.scenario == "settle-crashed-job-healthy") {
              initialDo.state = { job: { row: 1, sha: SHA2, before: "v-prev-1", upload: `${VER2}-1` } } satisfies State;
            }
            const doStore = makeStateDO(initialDo);
            let rolledBackTo = "";
            let rollbackMessage = "";
            let renewedDeployer = false;
            let workerUploaded = false;
            let singleUploadSeen = false;
            let batchUploadSeen = false;
            let directHealthCalls = 0;
            let headersValid = true;
            let manifestSizesOk = false;
            let headersConfigSeen = false;
            let healthUrlSeen = "";
            let lastUpload = "";

            const singleJwt = makeJwt({ wrangler_single_asset_uploads: true });

            const healthResp = () => {
              if (h.scenario == "auto-deploy-unhealthy-rollback" || h.scenario == "settle-crashed-job-rollback") {
                return Response.json({
                  ok: false,
                  version: VER2,
                  upload: lastUpload || `${VER2}-1`,
                  checks: { db: { ok: false, error: "bad" } },
                });
              }
              if (h.scenario == "auto-deploy-stale-retry-and-no-before") {
                if (h.directFallback) {
                  return workerUploaded
                    ? Response.json({ ok: false, version: VER2, upload: lastUpload || `${VER2}-1`, checks: {} })
                    : Response.json({ ok: true, version: VER1, checks: {} });
                }
                return Response.json({ ok: true, version: VER1, upload: `${VER1}-0`, checks: { db: { ok: true, ms: 1 } } });
              }
              if (h.scenario == "admin-rollback-happy") {
                return Response.json({ ok: true, version: VER1, upload: `${VER1}-0`, checks: { db: { ok: true, ms: 2 } } });
              }
              if (h.scenario == "auto-deploy-already-running") {
                return Response.json({ ok: true, version: VER2, checks: { db: { ok: true, ms: 1 } } });
              }
              if (
                (h.scenario == "auto-deploy-happy-and-renew" ||
                  h.scenario == "auto-deploy-releases-single-assets-renew-fail" ||
                  h.scenario == "auto-deploy-batch-assets-no-self") &&
                !workerUploaded
              ) {
                return Response.json({ ok: true, version: VER1, upload: `${VER1}-0`, checks: { db: { ok: true, ms: 1 } } });
              }
              return Response.json({
                ok: true,
                version: VER2,
                upload: lastUpload || `${VER2}-1`,
                checks: { db: { ok: true, ms: 3 } },
              });
            };

            const mockFetch = async (url: string, init?: RequestInit) => {
              if (!init?.signal) headersValid = false;
              const hdrs = (init?.headers ?? {}) as Record<string, string>;
              if (url.includes("/info/refs?service=git-upload-pack")) {
                if (hdrs["User-Agent"] != DEPLOYER_AGENT) headersValid = false;
                const tag = h.scenario == "auto-deploy-releases-single-assets-renew-fail" ? { name: "v1.2.3", sha: SHA2 } : undefined;
                return new Response(makeRefsBody(SHA2, tag), { status: 200 });
              }
              if (url.includes("/commits/main.atom")) return new Response(makeCommitsAtom([SHA2, SHA1]), { status: 200 });
              if (url.includes("ghcr.io/token")) return Response.json({ token: "reg-tok" });
              if (url.includes("/manifests/")) {
                if (hdrs.Accept != MANIFEST_ACCEPT || hdrs.Authorization != "Bearer reg-tok") headersValid = false;
                return Response.json({
                  layers: [{ mediaType: "application/vnd.erga.release.v1+json", digest: bundle.digest, size: bundle.size }],
                });
              }
              if (url.includes("/blobs/")) {
                const payload = h.scenario == "admin-deploy-bad-digest" ? new TextEncoder().encode("tampered") : bundle.bytes;
                return new Response(payload, { status: 200 });
              }
              if (url.includes("/deployments") && (init?.method ?? "GET") == "GET") {
                const deps =
                  h.scenario == "auto-deploy-stale-retry-and-no-before" && h.directFallback
                    ? []
                    : h.scenario == "admin-rollback-no-prev"
                      ? [{ created_on: "2026-12-01T00:00:00Z", versions: [{ version_id: "v-cur", percentage: 100 }] }]
                      : [
                          { created_on: "2026-11-01T00:00:00Z", versions: [{ version_id: "v-prev-1", percentage: 100 }] },
                          { created_on: "2026-12-01T00:00:00Z", versions: [{ version_id: "v-cur", percentage: 100 }] },
                        ];
                return Response.json({ success: true, result: { deployments: deps } });
              }
              if (url.includes("/versions/v-prev-1")) {
                return Response.json({
                  success: true,
                  result: {
                    resources: {
                      bindings: [
                        { name: "ERGA_VERSION", text: VER1 },
                        { name: "ERGA_UPLOAD", text: `${VER1}-0` },
                      ],
                    },
                  },
                });
              }
              if (url.includes("/deployments?force=true") && init?.method == "POST") {
                if (hdrs["Content-Type"] != "application/json") headersValid = false;
                const b = JSON.parse(String(init.body ?? "{}")) as {
                  strategy?: string;
                  versions?: Array<{ version_id: string }>;
                  annotations?: Record<string, string>;
                };
                if (b.strategy != "percentage") headersValid = false;
                rolledBackTo = b.versions?.[0]?.version_id ?? "";
                rollbackMessage = b.annotations?.["workers/message"] ?? "";
                return Response.json({ success: true, result: { id: "d-rb" } });
              }
              if (url.includes("/assets-upload-session") && init?.method == "POST") {
                if (hdrs["Content-Type"] != "application/json") headersValid = false;
                const body = JSON.parse(String(init.body ?? "{}")) as { manifest?: Record<string, { size: number }> };
                manifestSizesOk =
                  body.manifest?.["/a1.txt"]?.size == 1 && body.manifest?.["/a2.txt"]?.size == 2 && body.manifest?.["/a3.txt"]?.size == 3;
                if (h.scenario == "auto-deploy-releases-single-assets-renew-fail")
                  return Response.json({ success: true, result: { jwt: singleJwt, buckets: [[bundle.appHash]] } });
                if (h.scenario == "auto-deploy-batch-assets-no-self")
                  return Response.json({ success: true, result: { jwt: "not-a-jwt", buckets: [[], [bundle.appHash]] } });
                return Response.json({ success: true, result: { jwt: "done-jwt", buckets: [] } });
              }
              if (url.includes(`/assets/upload/${bundle.appHash}`) && init?.method == "POST") {
                if (hdrs["Content-Type"] != null) headersValid = false;
                singleUploadSeen = init.body instanceof Blob && hdrs.Authorization == `Bearer ${singleJwt}`;
                return Response.json({ success: true, result: { jwt: "done-single" } });
              }
              if (url.includes("/assets/upload?base64=true") && init?.method == "POST") {
                if (hdrs["Content-Type"] != null) headersValid = false;
                batchUploadSeen = init.body instanceof FormData && hdrs.Authorization == "Bearer not-a-jwt";
                return Response.json({ success: true, result: { jwt: "done-batch" } });
              }
              if (url.endsWith(`/scripts/${WORKER}`) && init?.method == "PUT") {
                if (hdrs["Content-Type"] != null) headersValid = false;
                workerUploaded = true;
                const fd = init.body as FormData;
                const meta = JSON.parse(String(fd.get("metadata"))) as {
                  bindings?: Array<{ name: string; text?: string }>;
                  assets?: { config?: { _headers?: string } };
                };
                headersConfigSeen = typeof meta.assets?.config?._headers == "string";
                lastUpload = meta.bindings?.find((b) => b.name == "ERGA_UPLOAD")?.text ?? "";
                return Response.json({ success: true, result: {} });
              }
              if (url.endsWith(`/scripts/${WORKER}-deployer`) && init?.method == "PUT") {
                if (h.scenario == "auto-deploy-releases-single-assets-renew-fail")
                  return Response.json({ success: false, errors: [{ code: 10000, message: "denied" }] }, { status: 403 });
                renewedDeployer = true;
                return Response.json({ success: true, result: {} });
              }
              if (url.endsWith("/api/health")) {
                healthUrlSeen = url;
                if (h.directFallback && h.scenario == "auto-deploy-happy-and-renew")
                  return new Response("<html>Access Login</html>", { status: 302 });
                return healthResp();
              }
              return new Response("not found", { status: 404 });
            };

            const io: IO = {
              fetch: mockFetch,
              now: () => now,
              sleep: async (ms: number) => {
                now += ms;
              },
              version: VER1,
            };
            const env: Env = {
              KEY,
              ACCOUNT: ACC,
              WORKER,
              DATABASE: DB_ID,
              DB: makeD1(db),
              STATE: doStore.binding,
              INSTANCE: {
                fetch: async () => {
                  directHealthCalls++;
                  return healthResp();
                },
              },
            };

            const w = deployer(io);
            await w.scheduled({}, env);

            if (h.scenario == "no-spec-and-bad-spec") {
              const noSpecLine = logs[0] ?? "";
              db.query("INSERT INTO deploy_spec (id, spec, at) VALUES (1, ?, 1)").run(
                JSON.stringify({ ...base, target: { ...base.target, worker: "wrong" } })
              );
              await w.scheduled({}, env);
              const badSpecLine = logs[1] ?? "";
              if (noSpecLine.includes("no spec") && badSpecLine.includes("another instance")) {
                outcome = "bad-spec";
                observe("reach", "worker:bad-spec");
              }
            } else if (h.scenario == "lock-held-skips") {
              if (logs[0]?.includes("holds its lock")) {
                outcome = "lock-held";
                observe("reach", "worker:lock-held");
              }
            } else if (h.scenario == "auto-deploy-happy-and-renew") {
              const jobRow = db.query("SELECT log FROM deploy_jobs WHERE id = 1").get() as { log: string } | null;
              if (
                headersValid &&
                manifestSizesOk &&
                headersConfigSeen &&
                healthUrlSeen == "https://erga.example.com/api/health" &&
                workerUploaded &&
                renewedDeployer &&
                logs[0]?.includes("is done.") &&
                jobRow?.log.includes("Update the deployer: done") &&
                (h.directFallback ? directHealthCalls > 0 : directHealthCalls == 0)
              ) {
                outcome = "deployed+renewed";
                observe("reach", "worker:deployed");
                observe("reach", "worker:renewed");
              }
            } else if (h.scenario == "auto-deploy-releases-single-assets-renew-fail") {
              const jobRow = db.query("SELECT log, command FROM deploy_jobs WHERE id = 1").get() as {
                log: string;
                command: string;
              } | null;
              const ctrl = db.query("SELECT latest_release FROM deploy_control WHERE id = 1").get() as {
                latest_release: string | null;
              } | null;
              if (
                headersValid &&
                manifestSizesOk &&
                healthUrlSeen == `https://${WORKER}.acme.workers.dev/api/health` &&
                workerUploaded &&
                singleUploadSeen &&
                !renewedDeployer &&
                jobRow?.command.includes("v1.2.3") &&
                jobRow.log.includes("The deployer keeps its code.") &&
                jobRow.log.includes(`A token for ${WORKER}-deployer too changes that.`) &&
                ctrl?.latest_release?.includes("v1.2.3")
              ) {
                outcome = "releases-single+renew-kept";
                observe("reach", "worker:deployed");
              }
            } else if (h.scenario == "auto-deploy-batch-assets-no-self") {
              const jobRow = db.query("SELECT log FROM deploy_jobs WHERE id = 1").get() as { log: string } | null;
              if (
                headersValid &&
                manifestSizesOk &&
                !headersConfigSeen &&
                workerUploaded &&
                batchUploadSeen &&
                !renewedDeployer &&
                jobRow?.log.includes("carries no deployer code")
              ) {
                outcome = "batch+no-self";
                observe("reach", "worker:deployed");
              }
            } else if (h.scenario == "auto-deploy-stale-retry-and-no-before") {
              if (h.directFallback) {
                if (logs[0]?.includes("There is no version before it to go back to.")) {
                  outcome = "failed:no-before";
                  observe("reach", "worker:failed");
                }
              } else {
                const st = doStore.mem.get("state") as State | undefined;
                if (
                  rolledBackTo == "v-cur" &&
                  rollbackMessage.includes("did not answer") &&
                  logs[0]?.includes("It will try once more.") &&
                  st?.tried?.n == 2
                ) {
                  outcome = "rolled-back:stale-retry";
                  observe("reach", "worker:rolled-back");
                }
              }
            } else if (h.scenario == "auto-deploy-unhealthy-rollback") {
              if (
                rolledBackTo == "v-cur" &&
                rollbackMessage.includes("was unhealthy") &&
                logs[0]?.includes("rolled back to v-cur") &&
                logs[0]?.includes("time-travel restore")
              ) {
                outcome = "rolled-back-with-restore";
                observe("reach", "worker:rolled-back");
              }
            } else if (h.scenario == "auto-deploy-no-token") {
              if (logs[0]?.includes("no token")) {
                outcome = "no-token";
                observe("reach", "worker:waited");
              }
            } else if (h.scenario == "auto-deploy-already-running") {
              if (logs[0]?.includes("nothing to deploy")) {
                outcome = "already-running";
                observe("reach", "worker:already-running");
              }
            } else if (h.scenario == "admin-deploy-bad-digest") {
              if (logs[0]?.includes("its bundle is not the one that its manifest names")) {
                outcome = "failed:digest";
                observe("reach", "worker:failed");
              }
            } else if (h.scenario == "admin-deploy-unknown-sha") {
              if (logs[0]?.includes("not one of the last commits")) {
                outcome = "failed:unknown-sha";
                observe("reach", "worker:failed");
              }
            } else if (h.scenario == "admin-rollback-happy") {
              if (rolledBackTo == "v-prev-1" && logs[0]?.includes("rollback that ada asked for is done")) {
                outcome = "admin-rollback-ok";
                observe("reach", "worker:rolled-back");
              }
            } else if (h.scenario == "admin-rollback-no-prev") {
              if (logs[0]?.includes("no deployment of another version")) {
                outcome = "failed:no-prev";
                observe("reach", "worker:failed");
              }
            } else if (h.scenario == "settle-crashed-job-rollback") {
              const row = db.query("SELECT state FROM deploy_jobs WHERE id = 1").get() as { state: string } | null;
              if (rolledBackTo == "v-prev-1" && row?.state.includes("rolled back to v-prev-1")) {
                outcome = "settled:rolled-back";
                observe("reach", "worker:settled");
              }
            } else if (h.scenario == "settle-crashed-job-healthy") {
              const row = db.query("SELECT state FROM deploy_jobs WHERE id = 1").get() as { state: string } | null;
              if (row?.state == "done") {
                outcome = "settled:healthy";
                observe("reach", "worker:settled");
              }
            }
          }
        } finally {
          console.log = origLog;
          db.close();
        }

        observe("worker", {
          specOfMatrixOk,
          outcome,
        });
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "worker")?.value;
    return differs("cloudflare-deployer-worker-contract", "worker", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "bad-digest-bundle-accepted-caught",
      law: "cloudflare-deployer-worker-contract",
      history: "worker-admin-deploy-bad-digest",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint == "worker" ? { ...o, value: { ...(o.value as Record<string, unknown>), outcome: "deployed+renewed" } } : o
        ),
    },
  ],
});
