// Oracles for deploy/hosts/cloudflare/account.ts and deploy/hosts/cloudflare/deployer/cloudflare.ts.
// Imported by dev/oracles/deploy/deploy-cloudflare.oracle.test.ts.

import { Arbitrary, Effect, Schema } from "effect";
import { DeployError, Unhealthy } from "../../../deploy/deployer/http.ts";
import { NoTable } from "../../../deploy/deployer/instance.ts";
import { certificateOf, ensureBuckets, findDatabase, listScripts, zoneIdOf } from "../../../deploy/hosts/cloudflare/account.ts";
import { Cloudflare } from "../../../deploy/hosts/cloudflare/deployer/cloudflare-api.ts";
import {
  assetHash,
  boundDatabase,
  CLOUDFLARE_STEPS,
  type CloudflareRun,
  d1Api,
  d1Sql,
  hasDeployer,
  HEALTH_FRESH_MS,
  healthRow,
  liveDeployment,
  liveRelease,
  readHealth,
  restorePoint,
  rollbackTo,
  secretNames,
  setSchedule,
  settledHealth,
  uploadAssets,
  uploadLarge,
} from "../../../deploy/hosts/cloudflare/deployer/cloudflare.ts";
import { DEPLOYER_TAG, deployerName } from "../../../deploy/hosts/cloudflare/deployer/worker-form.ts";
import type { Target } from "../../../deploy/hosts/cloudflare/pipeline.ts";
import { defineOracle, differs, pass } from "../index.ts";
import { ACC, makeJwt, makeStepsRelease as makeRelease, makeStepsSpec as makeSpec, runWithTestClock } from "./cloudflare-worker-harness.ts";

const ACC_PATH = `/accounts/${ACC}`;

// ================================================================ 1. deploy/hosts/cloudflare/account.ts

const AccountHistorySchema = Schema.Struct({
  bucketState: Schema.Literals(["missing", "exists", "denied-403", "denied-401", "error-500"]),
  scriptsMode: Schema.Literals(["listed", "scoped-missing-fallback", "forbidden-fallback", "not-found-404", "error-500"]),
  certMode: Schema.Literals(["exact", "wildcard", "none", "error"]),
  dbPresent: Schema.Boolean,
  zonePresent: Schema.Boolean,
});
type AccountHistory = typeof AccountHistorySchema.Type;

defineOracle({
  id: "deploy.cloudflare.account",
  owns: ["deploy/hosts/cloudflare/account.ts"],
  law: {
    id: "cloudflare-account-helpers",
    statement:
      "ensureBuckets creates missing R2 buckets and ignores 401/403 while propagating other errors; listScripts falls back to worker settings on 403 or scoped list miss; certificateOf prefers exact over wildcard and returns null on error; findDatabase and zoneIdOf match exact names.",
    authority: "deploy/hosts/cloudflare/account.ts",
  },
  arbitrary: Arbitrary.schema(AccountHistorySchema),
  histories: {
    fixedSeeds: [3501, 3502],
    runs: 20,
    fixed: [
      {
        name: "account-create-bucket-listed-exact-cert",
        enters: ["bucket:created", "scripts:listed", "cert:exact"],
        history: { bucketState: "missing", scriptsMode: "listed", certMode: "exact", dbPresent: true, zonePresent: true },
      },
      {
        name: "account-existing-bucket-scoped-fallback-wildcard",
        enters: ["bucket:skipped", "scripts:fallback-settings", "cert:wildcard"],
        history: {
          bucketState: "exists",
          scriptsMode: "scoped-missing-fallback",
          certMode: "wildcard",
          dbPresent: false,
          zonePresent: false,
        },
      },
      {
        name: "account-403-bucket-403-scripts-none-cert",
        enters: ["bucket:denied-ok", "scripts:fallback-settings", "cert:none"],
        history: { bucketState: "denied-403", scriptsMode: "forbidden-fallback", certMode: "none", dbPresent: true, zonePresent: true },
      },
      {
        name: "account-401-bucket-404-scripts-err-cert",
        enters: ["bucket:denied-ok", "scripts:empty-404", "cert:none"],
        history: { bucketState: "denied-401", scriptsMode: "not-found-404", certMode: "error", dbPresent: false, zonePresent: true },
      },
      {
        name: "account-500-errors-rethrow",
        enters: ["bucket:rethrow", "scripts:rethrow"],
        history: { bucketState: "error-500", scriptsMode: "error-500", certMode: "exact", dbPresent: true, zonePresent: true },
      },
    ],
  },
  states: [
    "bucket:created",
    "bucket:skipped",
    "bucket:denied-ok",
    "bucket:rethrow",
    "scripts:listed",
    "scripts:fallback-settings",
    "scripts:empty-404",
    "scripts:rethrow",
    "cert:exact",
    "cert:wildcard",
    "cert:none",
  ],
  model: (h: AccountHistory) => ({
    bucketOk: h.bucketState != "error-500",
    bucketCreated: h.bucketState == "missing",
    scriptsOk: h.scriptsMode != "error-500",
    scriptCount: h.scriptsMode == "not-found-404" || h.scriptsMode == "error-500" ? 0 : 1,
    hasDocHostHandler: h.scriptsMode == "scoped-missing-fallback",
    fallbackHasErgaTag: h.scriptsMode == "scoped-missing-fallback",
    certStatus: h.certMode == "exact" ? "active" : h.certMode == "wildcard" ? "pending_validation" : null,
    dbId: h.dbPresent ? "db-uuid-1" : null,
    zoneId: h.zonePresent ? "z-id-1" : null,
    zoneErrorMatches: !h.zonePresent,
  }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h, observe) => {
        const createdBuckets: string[] = [];
        const net = async (input: string | URL | Request, init?: RequestInit) => {
          const url = new URL(String(input));
          const method = init?.method ?? "GET";
          if (url.pathname.endsWith("/r2/buckets") && method == "GET") {
            if (h.bucketState == "denied-403") return Response.json({ success: false, errors: [{ message: "no r2" }] }, { status: 403 });
            if (h.bucketState == "denied-401") return Response.json({ success: false, errors: [{ message: "unauth" }] }, { status: 401 });
            if (h.bucketState == "error-500") return Response.json({ success: false, errors: [{ message: "boom" }] }, { status: 500 });
            const buckets = h.bucketState == "exists" ? [{ name: "erga-example-files" }] : [{ name: "erga-example-files-other" }];
            return Response.json({ success: true, result: { buckets } });
          }
          if (url.pathname.endsWith("/r2/buckets") && method == "POST") {
            const body = JSON.parse(String(init?.body ?? "{}")) as { name: string };
            createdBuckets.push(body.name);
            return Response.json({ success: true, result: { name: body.name } });
          }
          if (url.pathname.endsWith("/workers/scripts") && method == "GET") {
            if (h.scriptsMode == "forbidden-fallback")
              return Response.json({ success: false, errors: [{ message: "scoped" }] }, { status: 403 });
            if (h.scriptsMode == "error-500") return Response.json({ success: false, errors: [{ message: "srv" }] }, { status: 500 });
            if (h.scriptsMode == "listed") return Response.json({ success: true, result: [{ id: "erga-example", tags: ["erga"] }] });
            if (h.scriptsMode == "not-found-404") return Response.json({ success: true, result: null });
            return Response.json({ success: true, result: [{ id: "other-worker", tags: [] }] });
          }
          if (url.pathname.endsWith("/workers/scripts/erga-example/settings") && method == "GET") {
            if (h.scriptsMode == "not-found-404")
              return Response.json({ success: false, errors: [{ message: "missing" }] }, { status: 404 });
            if (h.scriptsMode == "forbidden-fallback")
              return Response.json({
                success: true,
                result: {
                  bindings: [{ type: "durable_object_namespace", class_name: "OtherObject" }],
                },
              });
            return Response.json({
              success: true,
              result: {
                tags: ["erga"],
                bindings: [{ type: "durable_object_namespace", class_name: "DocumentObject" }],
              },
            });
          }
          if (url.pathname.includes("/ssl/certificate_packs") && method == "GET") {
            if (h.certMode == "error") return Response.json({ success: false, errors: [{ message: "denied" }] }, { status: 403 });
            const packs =
              h.certMode == "exact"
                ? [
                    { hosts: ["*.example.com"], status: "pending_validation" },
                    { hosts: ["erga.example.com"], status: "active" },
                  ]
                : h.certMode == "wildcard"
                  ? [{ hosts: ["*.example.com"], status: "pending_validation" }]
                  : [{ hosts: ["other.example.net"], status: "active" }];
            return Response.json({ success: true, result: packs });
          }
          if (url.pathname.endsWith("/d1/database") && method == "GET") {
            if (!h.dbPresent && h.scriptsMode == "not-found-404") return Response.json({ success: true, result: null });
            const dbs = h.dbPresent
              ? [
                  { uuid: "db-other", name: "erga-example-2" },
                  { uuid: "db-uuid-1", name: "erga-example" },
                ]
              : [{ uuid: "db-other", name: "erga-example-2" }];
            return Response.json({ success: true, result: dbs });
          }
          if (url.pathname.endsWith("/zones") && method == "GET") {
            if (!h.zonePresent && h.scriptsMode == "scoped-missing-fallback") return Response.json({ success: true, result: null });
            const zones = h.zonePresent
              ? [
                  { id: "z-other", name: "other.example.com" },
                  { id: "z-id-1", name: "example.com" },
                ]
              : [{ id: "z-other", name: "other.example.com" }];
            return Response.json({ success: true, result: zones });
          }
          return Response.json({ success: false, errors: [{ message: `unexpected ${method} ${url.pathname}` }] }, { status: 405 });
        };

        const cf = new Cloudflare("tok", net as unknown as typeof fetch);
        const target = { workerName: "erga-example" } as Target;
        const release = makeRelease();

        let bucketOk = true;
        try {
          await ensureBuckets(cf, ACC_PATH, release, target);
          if (createdBuckets.length) observe("reach", "bucket:created");
          else if (h.bucketState == "exists") observe("reach", "bucket:skipped");
          else observe("reach", "bucket:denied-ok");
        } catch {
          bucketOk = false;
          observe("reach", "bucket:rethrow");
        }

        let scriptsOk = true;
        let scripts: Awaited<ReturnType<typeof listScripts>> = [];
        try {
          scripts = await listScripts(cf, ACC_PATH, target);
          if (h.scriptsMode == "listed") observe("reach", "scripts:listed");
          else if (scripts.length == 0) observe("reach", "scripts:empty-404");
          else observe("reach", "scripts:fallback-settings");
        } catch {
          scriptsOk = false;
          observe("reach", "scripts:rethrow");
        }

        const certStatus = await certificateOf(cf, "z-id-1", "erga.example.com");
        observe("reach", certStatus == "active" ? "cert:exact" : certStatus == "pending_validation" ? "cert:wildcard" : "cert:none");

        const dbId = await findDatabase(cf, ACC_PATH, "erga-example");
        let zoneId: string | null = null;
        let zoneErrorMatches = false;
        try {
          zoneId = await zoneIdOf(cf, ACC, "example.com");
        } catch (e) {
          zoneErrorMatches = e instanceof DeployError && e.message.includes("no zone called example.com");
        }

        observe("account", {
          bucketOk,
          bucketCreated: createdBuckets.length == 1 && createdBuckets[0] == "erga-example-files",
          scriptsOk,
          scriptCount: scripts.length,
          hasDocHostHandler: Boolean(scripts[0]?.named_handlers?.some((x) => x.name == "DocumentObject")),
          fallbackHasErgaTag: h.scriptsMode != "listed" && Boolean(scripts[0]?.tags?.includes("erga")),
          certStatus,
          dbId,
          zoneId,
          zoneErrorMatches,
        });
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "account")?.value;
    return differs("cloudflare-account-helpers", "account", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "wildcard-preferred-over-exact-cert-caught",
      law: "cloudflare-account-helpers",
      history: "account-create-bucket-listed-exact-cert",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint == "account" ? { ...o, value: { ...(o.value as Record<string, unknown>), certStatus: "pending_validation" } } : o
        ),
    },
  ],
});

// ================================================================ 2. deploy/hosts/cloudflare/deployer/cloudflare.ts

const StepsCaseSchema = Schema.Literals([
  "full-pipeline-batch-healthy",
  "single-asset-and-large-upload",
  "live-unhealthy-fails-unhealthy",
  "live-ticking-timeout-unhealthy",
  "live-new-cron-timeout-deploy-err",
  "missing-large-bytes-refused",
  "missing-db-refused",
  "upload-assets-errors",
  "already-migrated-and-edge-helpers",
]);

const StepsHistorySchema = Schema.Struct({
  kind: StepsCaseSchema,
  existingWorker: Schema.Boolean,
});
type StepsHistory = typeof StepsHistorySchema.Type;

defineOracle({
  id: "deploy.cloudflare.steps",
  owns: ["deploy/hosts/cloudflare/deployer/cloudflare.ts"],
  law: {
    id: "cloudflare-deploy-steps-contract",
    statement:
      "CLOUDFLARE_STEPS, restorePoint, liveDeployment, liveRelease, hasDeployer, readHealth, settledHealth, rollbackTo, uploadAssets, uploadLarge, d1Sql, boundDatabase, and secretNames handle migrations, single/batch asset uploads, R2 large blobs, Cron schedule, health classification, and D1 NoTable mapping accurately.",
    authority: "deploy/hosts/cloudflare/deployer/cloudflare.ts",
  },
  arbitrary: Arbitrary.schema(StepsHistorySchema),
  histories: {
    fixedSeeds: [3503, 3504],
    runs: 20,
    fixed: [
      {
        name: "cf-steps-full-pipeline-batch-healthy",
        enters: ["steps:all-ok"],
        history: { kind: "full-pipeline-batch-healthy", existingWorker: true },
      },
      {
        name: "cf-steps-single-asset-and-large",
        enters: ["steps:all-ok"],
        history: { kind: "single-asset-and-large-upload", existingWorker: false },
      },
      {
        name: "cf-steps-live-unhealthy",
        enters: ["steps:unhealthy"],
        history: { kind: "live-unhealthy-fails-unhealthy", existingWorker: true },
      },
      {
        name: "cf-steps-live-ticking-timeout",
        enters: ["steps:unhealthy"],
        history: { kind: "live-ticking-timeout-unhealthy", existingWorker: true },
      },
      {
        name: "cf-steps-live-new-cron-timeout",
        enters: ["steps:deploy-err"],
        history: { kind: "live-new-cron-timeout-deploy-err", existingWorker: false },
      },
      {
        name: "cf-steps-missing-large-bytes",
        enters: ["steps:deploy-err"],
        history: { kind: "missing-large-bytes-refused", existingWorker: true },
      },
      {
        name: "cf-steps-missing-db",
        enters: ["steps:deploy-err"],
        history: { kind: "missing-db-refused", existingWorker: false },
      },
      {
        name: "cf-steps-upload-assets-errors",
        enters: ["steps:asset-errors-ok"],
        history: { kind: "upload-assets-errors", existingWorker: true },
      },
      {
        name: "cf-steps-already-migrated-and-edge-helpers",
        enters: ["steps:all-ok"],
        history: { kind: "already-migrated-and-edge-helpers", existingWorker: false },
      },
    ],
  },
  states: ["steps:all-ok", "steps:unhealthy", "steps:deploy-err", "steps:asset-errors-ok"],
  model: (h: StepsHistory) => ({
    readHealthMatrixOk: true,
    helpersOk: true,
    d1SqlNoTableOk: true,
    outcome:
      h.kind == "full-pipeline-batch-healthy" || h.kind == "single-asset-and-large-upload" || h.kind == "already-migrated-and-edge-helpers"
        ? "all-ok"
        : h.kind == "live-unhealthy-fails-unhealthy"
          ? "unhealthy:db: down"
          : h.kind == "live-ticking-timeout-unhealthy"
            ? "unhealthy:ticking-timeout"
            : h.kind == "live-new-cron-timeout-deploy-err"
              ? "deploy-err:new-cron"
              : h.kind == "missing-large-bytes-refused"
                ? "deploy-err:large-bytes"
                : h.kind == "missing-db-refused"
                  ? "deploy-err:no-db"
                  : "asset-errors-ok",
  }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h, observe) => {
        const now = 1_700_000_000_000;
        // 1. Pure readHealth matrix (exact boundary, messages, joins, null/ok variants)
        const rhNull = readHealth(null, "aaaaaaaaaaaa", now);
        const rhExactFresh = readHealth(
          { at: now - HEALTH_FRESH_MS, version: "aaaaaaaaaaaa", ok: true, checks: { db: { ok: true, ms: 4 }, kv: { ok: true } } },
          "aaaaaaaaaaaa",
          now
        );
        const rhTooOld = readHealth({ at: now - HEALTH_FRESH_MS - 1, version: "aaaaaaaaaaaa", ok: true, checks: {} }, "aaaaaaaaaaaa", now);
        const rhWrongNullVer = readHealth({ at: now - 1000, version: null, ok: true, checks: {} }, "aaaaaaaaaaaa", now);
        const rhWrongVer = readHealth({ at: now - 1000, version: "bbbbbbbbbbbb", ok: true, checks: {} }, "aaaaaaaaaaaa", now);
        const rhAfterEq = readHealth({ at: now - 1000, version: "aaaaaaaaaaaa", ok: true, checks: {} }, "aaaaaaaaaaaa", now, now - 1000);
        const rhAfterGt = readHealth({ at: now - 999, version: "aaaaaaaaaaaa", ok: true, checks: {} }, "aaaaaaaaaaaa", now, now - 1000);
        const rhBadMulti = readHealth(
          { at: now - 1000, version: "aaaaaaaaaaaa", ok: false, checks: { db: { ok: false, error: "bad" }, kv: { ok: false } } },
          "aaaaaaaaaaaa",
          now
        );
        const rhBadEmpty = readHealth({ at: now - 1000, version: "aaaaaaaaaaaa", ok: false, checks: {} }, "aaaaaaaaaaaa", now);
        const rhAnyVer = readHealth({ at: now - 1000, version: "zzzzzzzzzzzz", ok: true, checks: {} }, null, now);
        const readHealthMatrixOk =
          rhNull.healthy === null &&
          rhNull.why == "the server wrote no health row yet" &&
          rhExactFresh.healthy === true &&
          rhExactFresh.summary == "db ok 4 ms, kv ok" &&
          rhExactFresh.why == "" &&
          rhTooOld.healthy === null &&
          rhTooOld.why.includes("3 minutes old") &&
          rhWrongNullVer.healthy === null &&
          rhWrongNullVer.why == "the health row is of release ?, not aaaaaaaaaaaa" &&
          rhWrongVer.healthy === null &&
          rhWrongVer.why == "the health row is of release bbbbbbbbbbbb, not aaaaaaaaaaaa" &&
          rhAfterEq.healthy === null &&
          rhAfterEq.why == "the server wrote no health row since the deploy" &&
          rhAfterGt.healthy === true &&
          rhAfterGt.summary == "no checks" &&
          rhBadMulti.healthy === false &&
          rhBadMulti.why == "db: bad; kv: failed" &&
          rhBadMulti.summary == "" &&
          rhBadEmpty.healthy === false &&
          rhBadEmpty.why == "the health row says not ok" &&
          rhAnyVer.healthy === true;

        const release = makeRelease(
          h.kind == "single-asset-and-large-upload"
            ? {
                large: [
                  { path: "/_erga/have.wasm", source: "have.wasm", sha256: "1".repeat(64), size: 30_000_000, bytes: new Uint8Array([1]) },
                  { path: "/_erga/new.wasm", source: "new.wasm", sha256: "2".repeat(64), size: 30_000_000, bytes: new Uint8Array([2, 3]) },
                ],
                migrations: { "0001_a'b.sql": "CREATE TABLE t (x INT)" },
              }
            : h.kind == "missing-large-bytes-refused"
              ? { large: [{ path: "/_erga/miss.wasm", source: "miss.wasm", sha256: "3".repeat(64), size: 30_000_000 }] }
              : h.kind == "already-migrated-and-edge-helpers"
                ? {
                    large: [
                      { path: "/_erga/one.wasm", source: "one.wasm", sha256: "2".repeat(64), size: 10_000_000, bytes: new Uint8Array([9]) },
                    ],
                  }
                : {}
        );
        const indexHash = await assetHash("/index.html", release.assets["/index.html"]!);
        const appHash = await assetHash("/app.js", release.assets["/app.js"]!);
        const singleJwt = makeJwt({ wrangler_single_asset_uploads: true });
        const batchJwt = makeJwt({ wrangler_single_asset_uploads: false });
        let workerUploaded = false;
        let workerFormOk = false;
        let scheduleBodyOk = false;
        let rollbackBodyOk = false;
        let singleUploads = 0;
        let singleAssetOk = true;
        let batchAssetOk = false;
        let createMigrationsTableSeen = false;
        let noParamOmittedOk = false;
        let largePutCount = 0;
        let uploadedHookRan = false;
        let settingsCalls = 0;
        let healthPollAfterUpload = 0;
        const appliedMigrations: string[] = [];

        const net = async (input: string | URL | Request, init?: RequestInit) => {
          const url = new URL(String(input));
          const method = init?.method ?? "GET";
          if (url.pathname.endsWith("/workers/scripts/erga-example/settings") && method == "GET") {
            settingsCalls++;
            if (h.kind == "missing-db-refused") return Response.json({ success: false, errors: [{ message: "404" }] }, { status: 404 });
            return Response.json({
              success: true,
              result: {
                bindings: [
                  { type: "plain_text", name: "DB", text: "not-a-db" },
                  h.kind == "already-migrated-and-edge-helpers"
                    ? { type: "d1", name: "DB", id: "db-1" }
                    : { type: "d1", name: "DB", database_id: "db-1" },
                  { type: "d1", name: "OTHER_DB", database_id: "db-other" },
                  { type: "secret_text", name: "Z_SECRET" },
                  { type: "secret_text", name: "A_SECRET" },
                ],
              },
            });
          }
          if (url.pathname.endsWith("/workers/scripts/erga-example/deployments") && method == "GET") {
            if (h.kind == "already-migrated-and-edge-helpers") return Response.json({ success: true, result: { deployments: [] } });
            return Response.json({
              success: true,
              result: {
                deployments: [
                  { id: "d-old", created_on: "2026-11-01T00:00:00Z", versions: [{ version_id: "v-old", percentage: 100 }] },
                  {
                    id: "d-new",
                    created_on: "2026-12-01T00:00:00Z",
                    versions: [
                      { version_id: "v-minor", percentage: 10 },
                      { version_id: "v-main-1234", percentage: 90 },
                    ],
                  },
                ],
              },
            });
          }
          if (url.pathname.endsWith("/workers/scripts/erga-example/deployments") && method == "POST") {
            const body = JSON.parse(String(init?.body ?? "{}")) as {
              strategy?: string;
              versions?: { version_id: string; percentage: number }[];
              annotations?: Record<string, string>;
            };
            rollbackBodyOk =
              url.searchParams.get("force") == "true" &&
              body.strategy == "percentage" &&
              body.versions?.[0]?.version_id == "v-main-1234" &&
              body.versions?.[0]?.percentage == 100 &&
              body.annotations?.["workers/message"]?.length == 900;
            return Response.json({ success: true, result: { id: "d-rb" } });
          }
          if (url.pathname.endsWith("/workers/scripts/erga-example/versions/v-main-1234") && method == "GET") {
            if (h.kind == "already-migrated-and-edge-helpers") {
              return Response.json({
                success: true,
                result: {
                  resources: {
                    bindings: [
                      { type: "plain_text", name: "NO_TEXT" },
                      { type: "secret_text", name: "ERGA_VERSION", text: "ignored" },
                      { type: "plain_text", name: "ERGA_DEPLOY", text: "not-json" },
                      { type: "d1", name: "OTHER", database_id: "db-wrong" },
                      { type: "d1", name: "DB", id: "db-from-id" },
                    ],
                  },
                },
              });
            }
            return Response.json({
              success: true,
              result: {
                resources: {
                  bindings: [
                    { type: "plain_text", name: "ERGA_VERSION", text: "000000000000" },
                    { type: "plain_text", name: "ERGA_DEPLOY", text: '{"from":"ci"}' },
                    { type: "d1", name: "DB", database_id: "db-1" },
                  ],
                },
              },
            });
          }
          if (url.pathname.endsWith("/workers/scripts") && method == "GET") {
            if (h.kind == "already-migrated-and-edge-helpers") return Response.json({ success: true, result: null });
            return Response.json({
              success: true,
              result: [{ id: deployerName("erga-example"), tags: [DEPLOYER_TAG] }],
            });
          }
          if (url.pathname.endsWith("/d1/database/db-1/time_travel/bookmark") && method == "GET") {
            if (h.kind == "already-migrated-and-edge-helpers") return Response.json({ success: true, result: {} });
            return Response.json({ success: true, result: { bookmark: "bm-123" } });
          }
          if (url.pathname.endsWith("/d1/database/db-1/query") && method == "POST") {
            const body = JSON.parse(String(init?.body ?? "{}")) as { sql: string; params?: unknown[] };
            if (body.sql.includes("CREATE TABLE IF NOT EXISTS d1_migrations")) {
              createMigrationsTableSeen = true;
              noParamOmittedOk = !("params" in body);
              return Response.json({ success: true, result: [{ results: [] }] });
            }
            if (body.sql.includes("FROM d1_migrations")) {
              const applied = h.kind == "already-migrated-and-edge-helpers" ? [{ name: "0001_init.sql" }] : [];
              return Response.json({ success: true, result: [{ results: applied }] });
            }
            if (body.sql.includes("INSERT INTO d1_migrations")) {
              appliedMigrations.push(body.sql);
              return Response.json({ success: true, result: [{ results: [] }] });
            }
            if (body.sql.includes("FROM health")) {
              if (!workerUploaded) {
                if (h.kind == "already-migrated-and-edge-helpers") {
                  return Response.json({ success: false, errors: [{ message: "no such table: health" }] }, { status: 400 });
                }
                const row =
                  h.kind == "live-new-cron-timeout-deploy-err"
                    ? []
                    : [{ at: now - 10_000, version: "000000000000", ok: 1, checks: '{"db":{"ok":true,"ms":2}}' }];
                return Response.json({ success: true, result: [{ results: row }] });
              }
              healthPollAfterUpload++;
              if (h.kind == "live-unhealthy-fails-unhealthy") {
                return Response.json({
                  success: true,
                  result: [{ results: [{ at: now + 5000, version: "aaaaaaaaaaaa", ok: 0, checks: '{"db":{"ok":false,"error":"down"}}' }] }],
                });
              }
              if (h.kind == "live-ticking-timeout-unhealthy" || h.kind == "live-new-cron-timeout-deploy-err") {
                return Response.json({ success: true, result: [{ results: [] }] });
              }
              if (h.kind == "already-migrated-and-edge-helpers" && healthPollAfterUpload == 1) {
                return Response.json({ success: true, result: [{ results: [] }] });
              }
              return Response.json({
                success: true,
                result: [{ results: [{ at: now + 5000, version: "aaaaaaaaaaaa", ok: 1, checks: '{"db":{"ok":true,"ms":3}}' }] }],
              });
            }
            if (body.sql.includes("FROM missing_table")) {
              return Response.json({ success: false, errors: [{ message: "no such table: missing_table" }] }, { status: 400 });
            }
            if (body.sql.includes("FROM boom_table")) {
              return Response.json({ success: false, errors: [{ message: "syntax error" }] }, { status: 500 });
            }
            if (body.sql.includes("WITH_PARAM")) {
              return Response.json({ success: true, result: [{ results: [{ v: String(body.params?.[0] ?? "none") }] }] });
            }
            return Response.json({ success: true, result: [{ results: [{ r: "erga:7b7d" }] }] });
          }
          if (url.pathname.includes("/r2/buckets/erga-example-files/objects/") && method == "GET") {
            const exists = url.pathname.includes("1".repeat(64));
            return new Response(null, { status: exists ? 200 : 404 });
          }
          if (url.pathname.includes("/r2/buckets/erga-example-files/objects/") && method == "PUT") {
            largePutCount++;
            return Response.json({ success: true, result: {} });
          }
          if (url.pathname.endsWith("/assets-upload-session") && method == "POST") {
            return Response.json({
              success: true,
              result: {
                jwt:
                  h.kind == "single-asset-and-large-upload"
                    ? singleJwt
                    : h.kind == "already-migrated-and-edge-helpers"
                      ? "bad-jwt"
                      : batchJwt,
                buckets: [[], [indexHash, appHash]],
              },
            });
          }
          if (
            (url.pathname.includes(`/workers/assets/upload/${indexHash}`) || url.pathname.includes(`/workers/assets/upload/${appHash}`)) &&
            method == "POST"
          ) {
            const blob = init?.body as Blob | undefined;
            singleUploads++;
            if (!(blob instanceof Blob) || blob.size == 0) singleAssetOk = false;
            return Response.json({ success: true, result: singleUploads == 1 ? {} : { jwt: "done-single-jwt" } });
          }
          if (url.pathname.includes("/workers/assets/upload") && url.searchParams.get("base64") == "true" && method == "POST") {
            const fd = init?.body as FormData | undefined;
            const f1 = fd?.get(indexHash) as File | null;
            const f2 = fd?.get(appHash) as File | null;
            batchAssetOk = fd instanceof FormData && Boolean(f1 && f1.size > 0 && f2 && f2.size > 0);
            return Response.json({ success: true, result: { jwt: "done-batch-jwt" } });
          }
          if (url.pathname.endsWith("/workers/scripts/erga-example") && method == "PUT") {
            workerUploaded = true;
            const fd = init?.body as FormData | undefined;
            const meta = fd ? (JSON.parse(String(fd.get("metadata"))) as { main_module?: string; assets?: { jwt?: string } }) : null;
            workerFormOk = meta?.main_module == "index.js" && Boolean(meta?.assets?.jwt) && fd?.get("index.js") != null;
            return Response.json({ success: true, result: {} });
          }
          if (url.pathname.endsWith("/workers/scripts/erga-example/schedules") && method == "PUT") {
            const body = JSON.parse(String(init?.body ?? "[]")) as { cron?: string }[];
            scheduleBodyOk = body.length == 1 && body[0]?.cron == "* * * * *";
            return Response.json({ success: true, result: [] });
          }
          return Response.json({ success: false, errors: [{ message: `unexpected ${method} ${url.pathname}` }] }, { status: 405 });
        };

        const cf = new Cloudflare("tok", net as unknown as typeof fetch);
        const spec = makeSpec();
        const db = d1Api(cf, ACC_PATH, "db-1");

        // 2. Direct helper checks (including restorePoint errors & liveRelease edge bindings)
        const dep = await liveDeployment(cf, ACC, "erga-example");
        const rel = await liveRelease(cf, ACC, "erga-example", "v-main-1234");
        const hasDep = await hasDeployer(cf, spec.target);
        const rp = await restorePoint(cf, spec.target, { database: db, existing: h.existingWorker, at: now });
        const errCf = new Cloudflare("tok", (async () =>
          Response.json({ success: false, errors: [{ message: "cf-down" }] }, { status: 500 })) as unknown as typeof fetch);
        const rpErr = await restorePoint(errCf, spec.target, {
          database: {
            query: async () => [],
            apply: async () => {},
            bookmark: async () => {
              throw new Error("bm-down");
            },
          },
          existing: true,
          at: now,
        });
        const rpNoDep = await restorePoint(
          new Cloudflare("tok", (async () => Response.json({ success: true, result: { deployments: [] } })) as unknown as typeof fetch),
          spec.target,
          { database: { query: async () => [], apply: async () => {}, bookmark: async () => null }, existing: true, at: now }
        );
        const secs = await secretNames(cf, ACC_PATH, "erga-example");
        const bDb = await boundDatabase(cf, ACC_PATH, "erga-example");
        await setSchedule(cf, ACC_PATH, "erga-example");
        await rollbackTo(cf, spec.target, "v-main-1234", "x".repeat(950));
        const hr = await healthRow(db);
        const { result: shRes } = await runWithTestClock(settledHealth(db, "000000000000", 5_000), now, 5_000, 10);
        const sh = shRes._tag == "Success" ? shRes.success : null;
        const hrNullRow = await healthRow({
          query: async () => [{ at: now, version: null, ok: 0, checks: null }],
          apply: async () => {},
          bookmark: async () => null,
        });
        const hrThrows = await healthRow({
          query: async () => {
            throw new DeployError({ message: "other db error" });
          },
          apply: async () => {},
          bookmark: async () => null,
        }).then(
          () => false,
          () => true
        );
        const helpersOk =
          (h.kind == "already-migrated-and-edge-helpers"
            ? dep == null &&
              rel.version == null &&
              rel.facts == null &&
              rel.database == "db-from-id" &&
              !hasDep &&
              rp.point.bookmark == null
            : dep?.id == "d-new" &&
              dep?.versionId == "v-main-1234" &&
              rel.version == "000000000000" &&
              (rel.facts as { from?: string } | null)?.from == "ci" &&
              rel.database == "db-1" &&
              hasDep &&
              rp.point.bookmark == "bm-123") &&
          (h.existingWorker
            ? h.kind == "already-migrated-and-edge-helpers"
              ? rp.why == "the Worker has no deployment yet; no bookmark of the database"
              : rp.point.versionId == "v-main-1234" && rp.point.version == "000000000000" && rp.why == ""
            : rp.why.startsWith("a new Worker")) &&
          rpErr.why.includes("deployments couldn't be read") &&
          rpErr.why.includes("; ") &&
          rpErr.why.includes("bookmark couldn't be read: bm-down") &&
          rpNoDep.why == "the Worker has no deployment yet; no bookmark of the database" &&
          (h.kind == "missing-db-refused" ? secs.length == 0 && bDb == null : secs.join(",") == "A_SECRET,Z_SECRET" && bDb == "db-1") &&
          scheduleBodyOk &&
          rollbackBodyOk &&
          hrNullRow?.version === null &&
          hrNullRow?.ok === false &&
          Object.keys(hrNullRow?.checks ?? {}).length == 0 &&
          hrThrows &&
          (h.kind == "live-new-cron-timeout-deploy-err" || h.kind == "already-migrated-and-edge-helpers"
            ? hr == null && sh?.healthy === null
            : hr != null && sh?.healthy === true);

        // 3. d1Sql NoTable, caching, params & non-NoTable error propagation
        const beforeSqlSettings = settingsCalls;
        const sql = d1Sql(cf, spec.target);
        const sqlMissing = await Effect.runPromise(Effect.result(sql("SELECT * FROM missing_table", [])));
        const sqlParam = await Effect.runPromise(Effect.result(sql("SELECT WITH_PARAM", ["p42"])));
        const sqlBoom = await Effect.runPromise(Effect.result(sql("SELECT * FROM boom_table", [])));
        const d1SqlNoTableOk =
          sqlMissing._tag == "Failure" &&
          sqlMissing.failure instanceof NoTable &&
          (h.kind == "missing-db-refused"
            ? sqlParam._tag == "Failure" && sqlParam.failure instanceof NoTable
            : sqlParam._tag == "Success" &&
              sqlParam.success[0] == "p42" &&
              sqlBoom._tag == "Failure" &&
              !(sqlBoom.failure instanceof NoTable) &&
              settingsCalls == beforeSqlSettings + 1);

        // 4. Pipeline run or uploadAssets error matrix
        let outcome = "all-ok";
        if (h.kind == "upload-assets-errors") {
          const cfNoJwt = new Cloudflare("tok", (async () => Response.json({ success: true, result: {} })) as unknown as typeof fetch);
          const cfUnknownHash = new Cloudflare("tok", (async () =>
            Response.json({ success: true, result: { jwt: batchJwt, buckets: [["deadbeef"]] } })) as unknown as typeof fetch);
          const cfNoDone = new Cloudflare("tok", (async (u: string | URL | Request) =>
            String(u).includes("assets-upload-session")
              ? Response.json({ success: true, result: { jwt: batchJwt, buckets: [[indexHash]] } })
              : Response.json({ success: true, result: {} })) as unknown as typeof fetch);
          const cfEmpty = new Cloudflare("tok", (async () =>
            Response.json({ success: true, result: { jwt: "instant-jwt", buckets: [] } })) as unknown as typeof fetch);
          let attempts400 = 0;
          const cf400 = new Cloudflare("tok", (async (u: string | URL | Request) => {
            if (String(u).includes("assets-upload-session"))
              return Response.json({ success: true, result: { jwt: batchJwt, buckets: [[indexHash]] } });
            attempts400++;
            return Response.json({ success: false, errors: [{ message: "bad asset" }] }, { status: 400 });
          }) as unknown as typeof fetch);
          let attempts429 = 0;
          const cf429ThenOk = new Cloudflare("tok", (async (u: string | URL | Request) => {
            if (String(u).includes("assets-upload-session"))
              return Response.json({ success: true, result: { jwt: batchJwt, buckets: [[indexHash]] } });
            attempts429++;
            if (attempts429 == 1) return Response.json({ success: false, errors: [{ message: "rate" }] }, { status: 429 });
            return Response.json({ success: true, result: { jwt: "retried-jwt" } });
          }) as unknown as typeof fetch);
          let attempts500 = 0;
          const cf500ThenOk = new Cloudflare("tok", (async (u: string | URL | Request) => {
            if (String(u).includes("assets-upload-session"))
              return Response.json({ success: true, result: { jwt: batchJwt, buckets: [[indexHash]] } });
            attempts500++;
            if (attempts500 == 1) return Response.json({ success: false, errors: [{ message: "srv" }] }, { status: 500 });
            return Response.json({ success: true, result: { jwt: "retried-500-jwt" } });
          }) as unknown as typeof fetch);
          const { result: r1 } = await runWithTestClock(uploadAssets(cfNoJwt, ACC_PATH, "erga-example", release.assets), now, 1_000, 20);
          const { result: r2 } = await runWithTestClock(
            uploadAssets(cfUnknownHash, ACC_PATH, "erga-example", release.assets),
            now,
            1_000,
            20
          );
          const { result: r3 } = await runWithTestClock(uploadAssets(cfNoDone, ACC_PATH, "erga-example", release.assets), now, 1_000, 20);
          const { result: r4 } = await runWithTestClock(uploadAssets(cfEmpty, ACC_PATH, "erga-example", release.assets), now, 1_000, 20);
          const { result: r5 } = await runWithTestClock(uploadAssets(cf400, ACC_PATH, "erga-example", release.assets), now, 1_000, 20);
          const { result: r6 } = await runWithTestClock(
            uploadAssets(cf429ThenOk, ACC_PATH, "erga-example", release.assets),
            now,
            1_000,
            20
          );
          const { result: r7 } = await runWithTestClock(
            uploadAssets(cf500ThenOk, ACC_PATH, "erga-example", release.assets),
            now,
            1_000,
            20
          );
          const rLargeEmpty = await Effect.runPromise(uploadLarge(cf, ACC_PATH, "erga-example-files", []));
          const noJwtWorker = await Effect.runPromise(
            Effect.result(CLOUDFLARE_STEPS[2].run({ cf, spec, release, carry: { dbId: "db-1" } }))
          );
          const dbParamRow = await db.query("SELECT WITH_PARAM", ["q1"], "p");
          if (
            r1._tag == "Failure" &&
            r2._tag == "Failure" &&
            r2.failure.message.includes("release doesn't have") &&
            r3._tag == "Failure" &&
            r4._tag == "Success" &&
            r4.success == "instant-jwt" &&
            r5._tag == "Failure" &&
            attempts400 == 1 &&
            r6._tag == "Success" &&
            r6.success == "retried-jwt" &&
            attempts429 == 2 &&
            r7._tag == "Success" &&
            r7.success == "retried-500-jwt" &&
            attempts500 == 2 &&
            rLargeEmpty == "" &&
            dbParamRow[0]?.v == "q1" &&
            noJwtWorker._tag == "Failure" &&
            noJwtWorker.failure.message.includes("weren't uploaded first")
          ) {
            outcome = "asset-errors-ok";
            observe("reach", "steps:asset-errors-ok");
          } else {
            outcome = "asset-errors-bad";
          }
        } else {
          const run: CloudflareRun = {
            cf,
            spec,
            release,
            carry: h.kind == "missing-db-refused" ? {} : h.existingWorker ? {} : { dbId: "db-1", existing: false },
            waitMs: h.kind == "live-ticking-timeout-unhealthy" || h.kind == "live-new-cron-timeout-deploy-err" ? undefined : 15_000,
            uploaded: Effect.sync(() => {
              uploadedHookRan = true;
            }),
          };
          const details: Record<string, string> = {};
          let liveElapsedMs = 0;
          for (const step of CLOUDFLARE_STEPS) {
            const { result: res, elapsedMs } = await runWithTestClock(step.run(run), now, 5_000, 260);
            if (step.id == "live") liveElapsedMs = elapsedMs;
            if (res._tag == "Failure") {
              const e = res.failure;
              if (e instanceof Unhealthy) {
                outcome =
                  e.why == "db: down"
                    ? "unhealthy:db: down"
                    : liveElapsedMs >= 180_000 && liveElapsedMs <= 190_000
                      ? "unhealthy:ticking-timeout"
                      : `unhealthy:bad-wait:${liveElapsedMs}`;
                observe("reach", "steps:unhealthy");
              } else if (e.message.includes("15 minutes")) {
                outcome =
                  liveElapsedMs >= 900_000 && liveElapsedMs <= 910_000 ? "deploy-err:new-cron" : `deploy-err:bad-wait:${liveElapsedMs}`;
                observe("reach", "steps:deploy-err");
              } else if (e.message.includes("no bytes of it")) {
                outcome = "deploy-err:large-bytes";
                observe("reach", "steps:deploy-err");
              } else if (e.message.includes("not there, or it has no database")) {
                outcome = "deploy-err:no-db";
                observe("reach", "steps:deploy-err");
              } else {
                outcome = `other-err:${e.message}`;
              }
              break;
            }
            details[step.id] = res.success;
          }
          if (outcome == "all-ok") {
            const migOk =
              h.kind == "already-migrated-and-edge-helpers"
                ? appliedMigrations.length == 0 && details.migrations?.startsWith("already up to date; no restore point (")
                : h.kind == "single-asset-and-large-upload"
                  ? appliedMigrations.length == 1 &&
                    appliedMigrations[0]!.includes("CREATE TABLE t (x INT);\nINSERT INTO d1_migrations (name) VALUES ('0001_a''b.sql');") &&
                    details.migrations?.startsWith("applied 0001_a'b.sql; restore point: ")
                  : appliedMigrations.length == 1 &&
                    appliedMigrations[0]!.includes("CREATE TABLE t (x INT);\nINSERT INTO d1_migrations (name) VALUES ('0001_init.sql');") &&
                    !appliedMigrations[0]!.includes(";;") &&
                    (h.existingWorker
                      ? details.migrations ==
                        "applied 0001_init.sql; restore point: version v-main-1 (release 000000000000), database bookmark bm-123"
                      : details.migrations == "applied 0001_init.sql; restore point: no version, database bookmark bm-123");
            const assetsOk =
              h.kind == "single-asset-and-large-upload"
                ? singleAssetOk &&
                  singleUploads == 2 &&
                  largePutCount == 1 &&
                  details.assets == "2 files; 2 large shared files in the bucket erga-example-files (1 new)"
                : h.kind == "already-migrated-and-edge-helpers"
                  ? batchAssetOk &&
                    largePutCount == 1 &&
                    details.assets == "2 files; 1 large shared file in the bucket erga-example-files (1 new)"
                  : batchAssetOk && details.assets == "2 files";
            const extraOk =
              createMigrationsTableSeen &&
              noParamOmittedOk &&
              uploadedHookRan &&
              workerFormOk &&
              run.carry.assetsJwt === undefined &&
              details.worker == "erga-example, release aaaaaaaaaaaa; its Cron Trigger runs each minute" &&
              details.live == "release aaaaaaaaaaaa, healthy (db ok 3 ms)" &&
              (h.kind == "already-migrated-and-edge-helpers" ? healthPollAfterUpload == 2 : true) &&
              migOk &&
              assetsOk;
            if (!extraOk) outcome = "all-ok-missing-side-effect";
            else observe("reach", "steps:all-ok");
          }
        }

        observe("steps", {
          readHealthMatrixOk,
          helpersOk,
          d1SqlNoTableOk,
          outcome,
        });
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "steps")?.value;
    return differs("cloudflare-deploy-steps-contract", "steps", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "unhealthy-release-not-flagged-caught",
      law: "cloudflare-deploy-steps-contract",
      history: "cf-steps-live-unhealthy",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint == "steps" ? { ...o, value: { ...(o.value as Record<string, unknown>), outcome: "all-ok" } } : o)),
    },
  ],
});
