// Oracles for deploy/hosts/cloudflare/deployer.ts and deploy/hosts/cloudflare/pipeline.ts.
// Imported by dev/oracles/deploy/deploy-cloudflare.oracle.test.ts.

import { Arbitrary, Clock, Effect, Schema } from "effect";
import { DeployError } from "../../../deploy/deployer/http.ts";
import type { Release } from "../../../deploy/deployer/release-format.ts";
import { Cloudflare } from "../../../deploy/hosts/cloudflare/deployer/cloudflare-api.ts";
import { assetHash, WORKER_TAG } from "../../../deploy/hosts/cloudflare/deployer/cloudflare.ts";
import { DEPLOYER_TAG, deployerName } from "../../../deploy/hosts/cloudflare/deployer/worker-form.ts";
import { deployerModule, installDeployer, removeDeployer, updateDeployer } from "../../../deploy/hosts/cloudflare/deployer.ts";
import {
  boundDatabaseName,
  ensurePagesAddress,
  guardTarget,
  PAGES_RECORD,
  pagesAddressOf,
  runPipeline,
  runWith,
  STEPS,
  specTarget,
  type StepId,
  type Target,
  targetFacts,
  targetHost,
  targetPagesShown,
} from "../../../deploy/hosts/cloudflare/pipeline.ts";
import { defineOracle, differs, pass } from "../index.ts";

const ACC = "a".repeat(32);
const ACC_PATH = `/accounts/${ACC}`;
const WORKER = "erga-example";

function makeRelease(over: Partial<Release> = {}): Release {
  return {
    version: "aaaaaaaaaaaa",
    built: "2026-12-01T00:00:00Z",
    worker: {
      name: "erga",
      compatibilityDate: "2026-11-01",
      env: { DB: { type: "d1" }, FILES: { type: "r2" } },
    },
    mainModule: "index.js",
    modules: { "index.js": new TextEncoder().encode("export default {}") },
    assets: { "/index.html": new TextEncoder().encode("<h1>ok</h1>") },
    migrations: { "0001_init.sql": "CREATE TABLE t (x INT);" },
    ...over,
  };
}

function makeTarget(over: Partial<Target> = {}): Target {
  return {
    label: "erga.example.com",
    accountId: ACC,
    workerName: WORKER,
    databaseName: "erga-example",
    app: { kind: "domain", zoneName: "example.com", hostname: "erga.example.com" },
    pages: { kind: "zone", zoneName: "pages.example.com", domain: "p.pages.example.com" },
    vars: { SITE_NAME: "Demo" },
    secrets: { SESSION_SECRET: "sec-1" },
    ...over,
  };
}

// ================================================================ 1. deploy/hosts/cloudflare/deployer.ts

const DeployerCaseSchema = Schema.Literals([
  "install-fresh",
  "install-kept",
  "install-too-long",
  "install-no-db",
  "install-stranger-worker-refused",
  "update-happy",
  "update-no-deployer",
  "update-no-module",
  "update-no-db",
  "remove-present",
  "remove-missing",
]);

const DeployerHistorySchema = Schema.Struct({
  kind: DeployerCaseSchema,
});
type DeployerHistory = typeof DeployerHistorySchema.Type;

let cachedCommitShort = "";

defineOracle({
  id: "deploy.cloudflare.deployer-install",
  owns: ["deploy/hosts/cloudflare/deployer.ts"],
  law: {
    id: "cloudflare-deployer-lifecycle",
    statement:
      "deployerModule builds and caches the deployer ESM bundle with version baked in; installDeployer enforces the 63-char name limit, bound DB requirement, and fail-closed stranger Worker guard, creates a 64-hex KEY only on fresh install while preserving secrets on upgrade, disables workers.dev, and sets the minute Cron Trigger; updateDeployer and removeDeployer operate only on tagged Erga deployers.",
    authority: "deploy/hosts/cloudflare/deployer.ts",
  },
  arbitrary: Arbitrary.schema(DeployerHistorySchema),
  histories: {
    fixedSeeds: [3601, 3602],
    runs: 15,
    fixed: [
      { name: "deployer-install-fresh", enters: ["deployer:installed-fresh"], history: { kind: "install-fresh" } },
      { name: "deployer-install-kept", enters: ["deployer:installed-kept"], history: { kind: "install-kept" } },
      { name: "deployer-install-too-long", enters: ["deployer:refused"], history: { kind: "install-too-long" } },
      { name: "deployer-install-no-db", enters: ["deployer:refused"], history: { kind: "install-no-db" } },
      {
        name: "deployer-install-stranger-refused",
        enters: ["deployer:refused"],
        history: { kind: "install-stranger-worker-refused" },
      },
      { name: "deployer-update-happy", enters: ["deployer:updated"], history: { kind: "update-happy" } },
      { name: "deployer-update-no-deployer", enters: ["deployer:noop"], history: { kind: "update-no-deployer" } },
      { name: "deployer-update-no-module", enters: ["deployer:noop"], history: { kind: "update-no-module" } },
      { name: "deployer-update-no-db", enters: ["deployer:noop"], history: { kind: "update-no-db" } },
      { name: "deployer-remove-present", enters: ["deployer:removed"], history: { kind: "remove-present" } },
      { name: "deployer-remove-missing", enters: ["deployer:noop"], history: { kind: "remove-missing" } },
    ],
  },
  states: [
    "deployer:installed-fresh",
    "deployer:installed-kept",
    "deployer:refused",
    "deployer:updated",
    "deployer:removed",
    "deployer:noop",
  ],
  model: (h: DeployerHistory) => ({
    moduleCacheOk: true,
    outcome: h.kind,
  }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h, observe) => {
        if (!cachedCommitShort) {
          cachedCommitShort = Bun.spawnSync(["git", "rev-parse", "HEAD"]).stdout.toString().trim().slice(0, 12) || "dev";
        }
        const v1a = await deployerModule("aaaaaaaaaaaa");
        const v1b = await deployerModule("aaaaaaaaaaaa");
        const v2 = await deployerModule("bbbbbbbbbbbb");
        const moduleCacheOk = v1a === v1b && v1a.length > 200 && v1a.includes("aaaaaaaaaaaa") && v2.includes("bbbbbbbbbbbb") && v1a !== v2;

        const depName = deployerName(WORKER);
        const exact63Worker = "w".repeat(54); // 54 + 9 = 63
        const exact63Name = deployerName(exact63Worker);
        let putCount = 0;
        let putMeta: { bindings?: { name: string; type: string; text?: string }[]; keep_bindings?: string[] } | null = null;
        let putCode = "";
        let subdomainDisabled = false;
        let scheduleSet = false;
        let deleteForce = false;

        const net = async (input: string | URL | Request, init?: RequestInit) => {
          const url = new URL(String(input));
          const method = init?.method ?? "GET";
          if (
            (url.pathname.endsWith(`/workers/scripts/${WORKER}/settings`) ||
              url.pathname.endsWith(`/workers/scripts/${exact63Worker}/settings`)) &&
            method == "GET"
          ) {
            if (h.kind == "install-no-db" || h.kind == "update-no-db")
              return Response.json({ success: false, errors: [{ message: "404" }] }, { status: 404 });
            return Response.json({ success: true, result: { bindings: [{ type: "d1", name: "DB", database_id: "db-1" }] } });
          }
          if (url.pathname.endsWith("/workers/scripts") && method == "GET") {
            if (h.kind == "install-fresh") return Response.json({ success: true, result: null });
            if (h.kind == "update-no-deployer" || h.kind == "remove-missing")
              return Response.json({ success: true, result: [{ id: WORKER, tags: [WORKER_TAG] }] });
            if (h.kind == "install-stranger-worker-refused")
              return Response.json({ success: true, result: [{ id: depName, tags: ["not-erga"] }] });
            return Response.json({ success: true, result: [{ id: depName, tags: [DEPLOYER_TAG] }] });
          }
          if (
            (url.pathname.endsWith(`/workers/scripts/${depName}`) || url.pathname.endsWith(`/workers/scripts/${exact63Name}`)) &&
            method == "PUT"
          ) {
            putCount++;
            const fd = init?.body as FormData | undefined;
            putMeta = fd ? JSON.parse(String(fd.get("metadata"))) : null;
            const wf = fd?.get("worker.js");
            putCode = wf instanceof Blob ? await wf.text() : String(wf ?? "");
            return Response.json({ success: true, result: {} });
          }
          if (
            (url.pathname.endsWith(`/workers/scripts/${depName}/subdomain`) ||
              url.pathname.endsWith(`/workers/scripts/${exact63Name}/subdomain`)) &&
            method == "POST"
          ) {
            const b = JSON.parse(String(init?.body ?? "{}")) as { enabled?: boolean; previews_enabled?: boolean };
            subdomainDisabled = b.enabled === false && b.previews_enabled === false;
            return Response.json({ success: true, result: {} });
          }
          if (
            (url.pathname.endsWith(`/workers/scripts/${depName}/schedules`) ||
              url.pathname.endsWith(`/workers/scripts/${exact63Name}/schedules`)) &&
            method == "PUT"
          ) {
            const b = JSON.parse(String(init?.body ?? "[]")) as { cron?: string }[];
            scheduleSet = b.length == 1 && b[0]?.cron == "* * * * *";
            return Response.json({ success: true, result: [] });
          }
          if (url.pathname.endsWith(`/workers/scripts/${depName}`) && method == "DELETE") {
            deleteForce = url.searchParams.get("force") == "true";
            return Response.json({ success: true, result: {} });
          }
          return Response.json({ success: false, errors: [{ message: `unexpected ${method} ${url.pathname}` }] }, { status: 405 });
        };

        const cf = new Cloudflare("tok", net as unknown as typeof fetch);
        let outcome = "bad";

        if (h.kind == "install-fresh" || h.kind == "install-kept") {
          const r = await installDeployer(cf, { account: ACC, worker: WORKER });
          const meta = putMeta as { bindings?: { name: string; type: string; text?: string }[]; keep_bindings?: string[] } | null;
          const keyBinding = meta?.bindings?.find((b) => b.name == "KEY");
          const exact63Ok =
            h.kind != "install-fresh" || (await installDeployer(cf, { account: ACC, worker: exact63Worker })).name == exact63Name;
          const ok =
            r.name == depName &&
            r.kept == (h.kind == "install-kept") &&
            putCount == (h.kind == "install-fresh" ? 2 : 1) &&
            putCode.includes(cachedCommitShort) &&
            subdomainDisabled &&
            scheduleSet &&
            exact63Ok &&
            (h.kind == "install-fresh"
              ? keyBinding?.type == "secret_text" && /^[0-9a-f]{64}$/.test(keyBinding.text ?? "")
              : !keyBinding && Boolean(meta?.keep_bindings?.includes("secret_text")));
          if (ok) {
            outcome = h.kind;
            observe("reach", h.kind == "install-fresh" ? "deployer:installed-fresh" : "deployer:installed-kept");
          }
        } else if (h.kind == "install-too-long") {
          const longWorker = "w".repeat(55); // 55 + 9 ("-deployer") = 64 > 63
          try {
            await installDeployer(cf, { account: ACC, worker: longWorker });
          } catch (e) {
            if (e instanceof DeployError && e.message.includes("more than 63 characters") && putCount == 0) {
              outcome = h.kind;
              observe("reach", "deployer:refused");
            }
          }
        } else if (h.kind == "install-no-db" || h.kind == "install-stranger-worker-refused") {
          try {
            await installDeployer(cf, { account: ACC, worker: WORKER });
          } catch (e) {
            const want = h.kind == "install-no-db" ? "not there, or it has no database" : "that Erga did not make";
            if (e instanceof DeployError && e.message.includes(want) && putCount == 0) {
              outcome = h.kind;
              observe("reach", "deployer:refused");
            }
          }
        } else if (h.kind.startsWith("update-")) {
          const msg = await updateDeployer(
            cf,
            { account: ACC, worker: WORKER },
            {
              version: "1234567890ab",
              deployer: h.kind == "update-no-module" ? undefined : new TextEncoder().encode("export default {}"),
            }
          );
          if (h.kind == "update-happy" && msg?.includes("1234567890ab") && putCount == 1) {
            outcome = h.kind;
            observe("reach", "deployer:updated");
          } else if (h.kind == "update-no-deployer" && msg === null && putCount == 0) {
            outcome = h.kind;
            observe("reach", "deployer:noop");
          } else if (h.kind == "update-no-module" && msg?.includes("does not carry the deployer module") && putCount == 0) {
            outcome = h.kind;
            observe("reach", "deployer:noop");
          } else if (h.kind == "update-no-db" && msg?.includes("has no database") && putCount == 0) {
            outcome = h.kind;
            observe("reach", "deployer:noop");
          }
        } else if (h.kind == "remove-present" || h.kind == "remove-missing") {
          const removed = await removeDeployer(cf, { account: ACC, worker: WORKER });
          if (h.kind == "remove-present" && removed === true && deleteForce) {
            outcome = h.kind;
            observe("reach", "deployer:removed");
          } else if (h.kind == "remove-missing" && removed === false && !deleteForce) {
            outcome = h.kind;
            observe("reach", "deployer:noop");
          }
        }

        observe("deployer", { moduleCacheOk, outcome });
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "deployer")?.value;
    return differs("cloudflare-deployer-lifecycle", "deployer", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "stranger-deployer-overwritten-caught",
      law: "cloudflare-deployer-lifecycle",
      history: "deployer-install-stranger-refused",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint == "deployer" ? { ...o, value: { ...(o.value as Record<string, unknown>), outcome: "install-kept" } } : o
        ),
    },
  ],
});

// ================================================================ 2. deploy/hosts/cloudflare/pipeline.ts

const PipelineCaseSchema = Schema.Literals([
  "domain-fresh-with-custom-domain",
  "workers-dev-create-subdomain-existing-db",
  "existing-worker-do-empty-db-pending-cert",
  "guard-target-refused",
  "unknown-binding-refused",
  "subdomain-missing-no-create",
  "subdomain-mismatch",
  "stranger-worker-refused",
  "stranger-db-refused",
  "db-create-missing-uuid",
  "domain-taken-by-other-worker",
  "custom-domain-no-zone",
  "pages-route-taken-by-other",
  "account-500-rethrows",
]);

const PipelineHistorySchema = Schema.Struct({
  kind: PipelineCaseSchema,
  account403: Schema.Boolean,
});
type PipelineHistory = typeof PipelineHistorySchema.Type;

defineOracle({
  id: "deploy.cloudflare.pipeline",
  owns: ["deploy/hosts/cloudflare/pipeline.ts"],
  law: {
    id: "cloudflare-deploy-pipeline-contract",
    statement:
      "runPipeline validates target domains and release bindings before touching Cloudflare, runs all 8 STEPS in order, refuses overwriting non-Erga Workers, non-Erga D1 databases, custom domains owned by other Workers, and pages routes pointing to other Workers, creates missing subdomains/databases/records/routes idempotently, and advances virtual Clock time via runWith(sleep).",
    authority: "deploy/hosts/cloudflare/pipeline.ts",
  },
  arbitrary: Arbitrary.schema(PipelineHistorySchema),
  histories: {
    fixedSeeds: [3603, 3604],
    runs: 20,
    fixed: [
      {
        name: "pipeline-domain-fresh-with-custom-domain",
        enters: ["pipeline:deployed"],
        history: { kind: "domain-fresh-with-custom-domain", account403: false },
      },
      {
        name: "pipeline-workers-dev-create-subdomain-existing-db",
        enters: ["pipeline:deployed"],
        history: { kind: "workers-dev-create-subdomain-existing-db", account403: true },
      },
      {
        name: "pipeline-existing-worker-do-empty-db-pending-cert",
        enters: ["pipeline:deployed"],
        history: { kind: "existing-worker-do-empty-db-pending-cert", account403: false },
      },
      {
        name: "pipeline-guard-target-refused",
        enters: ["pipeline:refused-early"],
        history: { kind: "guard-target-refused", account403: false },
      },
      {
        name: "pipeline-unknown-binding-refused",
        enters: ["pipeline:refused-early"],
        history: { kind: "unknown-binding-refused", account403: false },
      },
      {
        name: "pipeline-subdomain-missing-no-create",
        enters: ["pipeline:refused-step"],
        history: { kind: "subdomain-missing-no-create", account403: false },
      },
      {
        name: "pipeline-subdomain-mismatch",
        enters: ["pipeline:refused-step"],
        history: { kind: "subdomain-mismatch", account403: false },
      },
      {
        name: "pipeline-stranger-worker-refused",
        enters: ["pipeline:refused-step"],
        history: { kind: "stranger-worker-refused", account403: false },
      },
      {
        name: "pipeline-stranger-db-refused",
        enters: ["pipeline:refused-step"],
        history: { kind: "stranger-db-refused", account403: false },
      },
      {
        name: "pipeline-db-create-missing-uuid",
        enters: ["pipeline:refused-step"],
        history: { kind: "db-create-missing-uuid", account403: false },
      },
      {
        name: "pipeline-domain-taken-by-other",
        enters: ["pipeline:refused-step"],
        history: { kind: "domain-taken-by-other-worker", account403: false },
      },
      {
        name: "pipeline-custom-domain-no-zone",
        enters: ["pipeline:refused-step"],
        history: { kind: "custom-domain-no-zone", account403: false },
      },
      {
        name: "pipeline-pages-route-taken",
        enters: ["pipeline:refused-step"],
        history: { kind: "pages-route-taken-by-other", account403: false },
      },
      {
        name: "pipeline-account-500-rethrows",
        enters: ["pipeline:refused-step"],
        history: { kind: "account-500-rethrows", account403: false },
      },
    ],
  },
  states: ["pipeline:deployed", "pipeline:refused-early", "pipeline:refused-step"],
  model: (h: PipelineHistory) => ({
    helpersOk: true,
    clockOk: true,
    outcome:
      h.kind == "domain-fresh-with-custom-domain" ||
      h.kind == "workers-dev-create-subdomain-existing-db" ||
      h.kind == "existing-worker-do-empty-db-pending-cert"
        ? `deployed:${h.kind}`
        : `refused:${h.kind}`,
  }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h, observe) => {
        // 1. Pure helpers + guardTarget + runWith virtual clock
        const tDom = makeTarget({ domains: ["blog.other.example"] });
        const tWd = makeTarget({
          subdomain: "acme",
          app: { kind: "workers.dev" },
          pages: { kind: "zone", zoneName: "pages.example.com" },
        });
        const stDom = specTarget(tDom);
        const stWd = specTarget(tWd);
        const helpersOk =
          targetHost(tDom) == "erga.example.com" &&
          targetHost(tWd) == `${WORKER}.acme.workers.dev` &&
          targetPagesShown(tDom) == "*.p.pages.example.com" &&
          targetPagesShown(tWd) == "*.pages.example.com" &&
          stDom.kind == "cloudflare" &&
          stDom.domains?.[0] == "blog.other.example" &&
          !("subdomain" in stDom) &&
          stWd.subdomain == "acme" &&
          !("domains" in stWd) &&
          targetFacts(tDom).worker == WORKER &&
          PAGES_RECORD.type == "AAAA" &&
          PAGES_RECORD.content == "100::" &&
          guardTarget(tDom) === null &&
          Boolean(guardTarget(makeTarget({ domains: ["ERGA.EXAMPLE.COM"] }))?.includes("custom domain")) &&
          Boolean(guardTarget(makeTarget({ domains: ["p.pages.example.com"] }))?.includes("custom domain")) &&
          Boolean(guardTarget(makeTarget({ domains: ["doc.p.pages.example.com"] }))?.includes("custom domain")) &&
          Boolean(
            guardTarget(makeTarget({ pages: { kind: "zone", zoneName: "pages.example.com" }, domains: ["a.pages.example.com"] }))?.includes(
              "custom domain"
            )
          ) &&
          guardTarget(makeTarget({ pages: { kind: "zone", zoneName: "pages.example.com" }, domains: ["p.pages.example.com"] })) !== null;

        const sleeps: number[] = [];
        const wallStart = Date.now();
        const dt = await runWith(
          async (ms) => {
            sleeps.push(ms);
          },
          Effect.gen(function* () {
            const a = yield* Clock.currentTimeMillis;
            yield* Effect.sleep("50 millis");
            const b = yield* Clock.currentTimeMillis;
            return b - a;
          })
        );
        const wallMs = Date.now() - wallStart;
        const directClock = await runWith(undefined, Effect.succeed(42));
        const clockOk = dt >= 50 && wallMs < 35 && sleeps.length == 1 && sleeps[0] == 50 && directClock == 42;

        // 2. Build target & release for this scenario
        const target = makeTarget(
          h.kind == "domain-fresh-with-custom-domain"
            ? { domains: ["docs.pub.example"] }
            : h.kind == "workers-dev-create-subdomain-existing-db"
              ? { subdomain: "acme", createSubdomain: true, app: { kind: "workers.dev" } }
              : h.kind == "existing-worker-do-empty-db-pending-cert"
                ? {
                    domains: ["docs.pub.example"],
                    pages: { kind: "zone", zoneId: "z-pages", zoneName: "pages.example.com", domain: "p.pages.example.com" },
                  }
                : h.kind == "guard-target-refused"
                  ? { domains: ["sub.p.pages.example.com"] }
                  : h.kind == "subdomain-missing-no-create"
                    ? { subdomain: "acme", createSubdomain: false, app: { kind: "workers.dev" } }
                    : h.kind == "subdomain-mismatch"
                      ? { subdomain: "wanted", createSubdomain: false, app: { kind: "workers.dev" } }
                      : h.kind == "custom-domain-no-zone"
                        ? { domains: ["orphan.nowhere.example"] }
                        : {}
        );
        const release = makeRelease(
          h.kind == "unknown-binding-refused"
            ? {
                worker: {
                  name: "erga",
                  compatibilityDate: "2026-11-01",
                  env: { DB: { type: "d1" }, MY_KV: { type: "kv_namespace" } },
                },
              }
            : {}
        );

        const indexHash = await assetHash("/index.html", release.assets["/index.html"]!);
        let apiCalls = 0;
        let subdomainCreated = false;
        let workersDevEnabled = false;
        let dbCreated = false;
        let domainPuts: string[] = [];
        let dnsRecordCreated = false;
        let routeCreated = false;
        let workerUploaded = false;
        const now = Date.now();

        const net = async (input: string | URL | Request, init?: RequestInit) => {
          apiCalls++;
          const url = new URL(String(input).replace("/client/v4/", "/"));
          const method = init?.method ?? "GET";
          if (url.pathname == ACC_PATH && method == "GET") {
            if (h.kind == "account-500-rethrows")
              return Response.json({ success: false, errors: [{ message: "acc-500" }] }, { status: 500 });
            if (h.account403) return Response.json({ success: false, errors: [{ message: "no-acc" }] }, { status: 403 });
            return Response.json({ success: true, result: { id: ACC, name: "Acme Cloud" } });
          }
          if (url.pathname == `${ACC_PATH}/workers/subdomain` && method == "GET") {
            if (h.kind == "subdomain-mismatch") return Response.json({ success: true, result: { subdomain: "actual-sub" } });
            return Response.json({ success: false, errors: [{ message: "404" }] }, { status: 404 });
          }
          if (url.pathname == `${ACC_PATH}/workers/subdomain` && method == "PUT") {
            subdomainCreated = true;
            return Response.json({ success: true, result: { subdomain: "acme" } });
          }
          if (url.pathname == `${ACC_PATH}/workers/scripts` && method == "GET") {
            if (h.kind == "stranger-worker-refused") return Response.json({ success: true, result: [{ id: WORKER, tags: ["other"] }] });
            if (h.kind == "existing-worker-do-empty-db-pending-cert")
              return Response.json({ success: true, result: [{ id: WORKER, named_handlers: [{ name: "DocumentObject" }] }] });
            return Response.json({ success: true, result: [] });
          }
          if (url.pathname == `${ACC_PATH}/workers/scripts/${WORKER}/settings` && method == "GET") {
            if (!workerUploaded && h.kind != "existing-worker-do-empty-db-pending-cert")
              return Response.json({ success: false, errors: [{ message: "404" }] }, { status: 404 });
            return Response.json({ success: true, result: { bindings: [{ type: "d1", name: "DB", database_id: "db-1" }] } });
          }
          if (url.pathname == `${ACC_PATH}/workers/scripts/${WORKER}/deployments` && method == "GET") {
            return Response.json({ success: true, result: { deployments: [] } });
          }
          if (url.pathname == `${ACC_PATH}/workers/scripts/${WORKER}` && method == "PUT") {
            workerUploaded = true;
            return Response.json({ success: true, result: {} });
          }
          if (url.pathname == `${ACC_PATH}/workers/scripts/${WORKER}/schedules` && method == "PUT") {
            return Response.json({ success: true, result: [] });
          }
          if (url.pathname == `${ACC_PATH}/workers/scripts/${WORKER}/subdomain` && method == "POST") {
            const b = JSON.parse(String(init?.body ?? "{}")) as { enabled?: boolean; previews_enabled?: boolean };
            workersDevEnabled = b.enabled === true && b.previews_enabled === false;
            return Response.json({ success: true, result: {} });
          }
          if (url.pathname == `${ACC_PATH}/d1/database` && method == "GET") {
            if (
              h.kind == "workers-dev-create-subdomain-existing-db" ||
              h.kind == "existing-worker-do-empty-db-pending-cert" ||
              h.kind == "stranger-db-refused"
            )
              return Response.json({ success: true, result: [{ uuid: "db-1", name: "erga-example" }] });
            return Response.json({ success: true, result: [] });
          }
          if (url.pathname == `${ACC_PATH}/d1/database` && method == "POST") {
            dbCreated = true;
            if (h.kind == "db-create-missing-uuid") return Response.json({ success: true, result: {} });
            return Response.json({ success: true, result: { uuid: "db-new-1" } });
          }
          if (url.pathname.includes("/d1/database/") && url.pathname.endsWith("/time_travel/bookmark")) {
            return Response.json({ success: true, result: { bookmark: "bm-1" } });
          }
          if (url.pathname.includes("/d1/database/") && url.pathname.endsWith("/query")) {
            const b = JSON.parse(String(init?.body ?? "{}")) as { sql: string };
            if (b.sql.includes("sqlite_master")) {
              if (h.kind == "stranger-db-refused")
                return Response.json({ success: true, result: [{ results: [{ name: "stranger_tbl" }] }] });
              if (h.kind == "existing-worker-do-empty-db-pending-cert")
                return Response.json({ success: true, result: [{ results: [{ name: "d1_migrations" }] }] });
              return Response.json({ success: true, result: [{ results: [{ name: "d1_migrations" }, { name: "docs" }] }] });
            }
            if (b.sql.includes("FROM d1_migrations")) {
              const applied = h.kind == "workers-dev-create-subdomain-existing-db" ? [{ name: "0001_init.sql" }] : [];
              return Response.json({ success: true, result: [{ results: applied }] });
            }
            if (b.sql.includes("FROM health")) {
              const row = workerUploaded ? [{ at: now + 5000, version: "aaaaaaaaaaaa", ok: 1, checks: '{"db":{"ok":true,"ms":1}}' }] : [];
              return Response.json({ success: true, result: [{ results: row }] });
            }
            return Response.json({ success: true, result: [{ results: [] }] });
          }
          if (url.pathname == `${ACC_PATH}/r2/buckets` && method == "GET") {
            return Response.json({ success: true, result: { buckets: [{ name: `${WORKER}-files` }] } });
          }
          if (url.pathname.endsWith("/assets-upload-session")) {
            return Response.json({ success: true, result: { jwt: "done-jwt", buckets: [] } });
          }
          if (url.pathname == "/zones" && method == "GET") {
            const name = url.searchParams.get("name");
            const all = [
              { id: "z-app", name: "example.com" },
              { id: "z-pages", name: "pages.example.com" },
              { id: "z-pub", name: "pub.example" },
              { id: "z-pub-sub", name: "docs.pub.example" },
            ];
            return Response.json({ success: true, result: name ? all.filter((z) => z.name == name) : all });
          }
          if (url.pathname == `${ACC_PATH}/workers/domains` && method == "GET") {
            const host = url.searchParams.get("hostname");
            if (h.kind == "domain-taken-by-other-worker")
              return Response.json({ success: true, result: [{ hostname: host, service: "other-worker" }] });
            if (h.kind == "existing-worker-do-empty-db-pending-cert")
              return Response.json({ success: true, result: [{ hostname: host, service: WORKER }] });
            return Response.json({ success: true, result: [] });
          }
          if (url.pathname == `${ACC_PATH}/workers/domains` && method == "PUT") {
            const b = JSON.parse(String(init?.body ?? "{}")) as { hostname: string; zone_id: string };
            domainPuts.push(`${b.hostname}@${b.zone_id}`);
            return Response.json({ success: true, result: {} });
          }
          if (url.pathname.includes("/ssl/certificate_packs")) {
            const status = h.kind == "existing-worker-do-empty-db-pending-cert" ? "pending_validation" : "active";
            return Response.json({ success: true, result: [{ hosts: ["erga.example.com"], status }] });
          }
          if (url.pathname.includes("/dns_records") && method == "GET") {
            const exists = h.kind == "existing-worker-do-empty-db-pending-cert" ? [{ id: "rec-1" }] : [];
            return Response.json({ success: true, result: exists });
          }
          if (url.pathname.includes("/dns_records") && method == "POST") {
            const b = JSON.parse(String(init?.body ?? "{}")) as {
              type?: string;
              content?: string;
              proxied?: boolean;
              comment?: string;
            };
            dnsRecordCreated = b.type == "AAAA" && b.content == "100::" && b.proxied === true && b.comment == "Erga: documents' pages";
            return Response.json({ success: true, result: { id: "rec-new" } });
          }
          if (url.pathname.includes("/workers/routes") && method == "GET") {
            if (h.kind == "pages-route-taken-by-other")
              return Response.json({ success: true, result: [{ pattern: "*.p.pages.example.com/*", script: "other-w" }] });
            if (h.kind == "existing-worker-do-empty-db-pending-cert")
              return Response.json({ success: true, result: [{ pattern: "*.p.pages.example.com/*", script: WORKER }] });
            return Response.json({ success: true, result: [] });
          }
          if (url.pathname.includes("/workers/routes") && method == "POST") {
            const b = JSON.parse(String(init?.body ?? "{}")) as { pattern?: string; script?: string };
            routeCreated = b.pattern == "*.p.pages.example.com/*" && b.script == WORKER;
            return Response.json({ success: true, result: { id: "rt-1" } });
          }
          return Response.json({ success: false, errors: [{ message: `unexpected ${method} ${url.pathname}` }] }, { status: 405 });
        };

        const cf = new Cloudflare("tok", net as unknown as typeof fetch);

        // Also check boundDatabaseName and pagesAddressOf/ensurePagesAddress directly on happy case
        let extraHelpersOk = true;
        if (h.kind == "domain-fresh-with-custom-domain") {
          const cfDb = new Cloudflare("tok", (async (u: string | URL | Request, init?: RequestInit) => {
            const s = String(u);
            if ((init?.method ?? "GET") != "GET") return Response.json({ success: false }, { status: 405 });
            if (s.includes("/settings"))
              return Response.json({ success: true, result: { bindings: [{ type: "d1", name: "DB", database_id: "db-1" }] } });
            return Response.json({ success: true, result: [{ uuid: "db-1", name: "erga-db" }] });
          }) as unknown as typeof fetch);
          const cfDbMiss = new Cloudflare("tok", (async (u: string | URL | Request) => {
            const s = String(u);
            if (s.includes("/settings"))
              return Response.json({ success: true, result: { bindings: [{ type: "d1", name: "DB", database_id: "db-missing" }] } });
            return Response.json({ success: true, result: null });
          }) as unknown as typeof fetch);
          const cfNoDb = new Cloudflare("tok", (async () =>
            Response.json({ success: false, errors: [{ message: "404" }] }, { status: 404 })) as unknown as typeof fetch);
          const n1 = await boundDatabaseName(cfDb, ACC_PATH, WORKER);
          const nMiss = await boundDatabaseName(cfDbMiss, ACC_PATH, WORKER);
          const n2 = await boundDatabaseName(cfNoDb, ACC_PATH, WORKER);
          const epTarget = {
            accountId: ACC,
            workerName: WORKER,
            pages: { kind: "zone" as const, zoneId: "z1", zoneName: "pages.example.com" },
          };
          const makeEpCf = (hasRec: boolean, hasRt: boolean) =>
            new Cloudflare("tok", (async (u: string | URL | Request, init?: RequestInit) => {
              const s = String(u);
              if (init?.method == "POST") return Response.json({ success: true, result: { id: "new" } });
              if (s.includes("/dns_records")) return Response.json({ success: true, result: hasRec ? [{ id: "r1" }] : null });
              return Response.json({
                success: true,
                result: hasRt ? [{ pattern: "*.pages.example.com/*", script: WORKER }] : null,
              });
            }) as unknown as typeof fetch);
          const epBoth = await ensurePagesAddress(makeEpCf(false, false), epTarget);
          const epOnlyRt = await ensurePagesAddress(makeEpCf(true, false), epTarget);
          const epOnlyRec = await ensurePagesAddress(makeEpCf(false, true), epTarget);
          const epNone = await ensurePagesAddress(makeEpCf(true, true), epTarget);
          const pa = await pagesAddressOf(
            new Cloudflare("tok", (async (u: string | URL | Request) => {
              const s = String(u);
              if (s.includes("/dns_records")) return Response.json({ success: true, result: [] });
              return Response.json({ success: true, result: [{ pattern: "*.p.pages.example.com/*" }] });
            }) as unknown as typeof fetch),
            {
              accountId: ACC,
              workerName: WORKER,
              pages: { kind: "zone", zoneId: "z1", zoneName: "pages.example.com", domain: "p.pages.example.com" },
            }
          );
          const epTaken = await ensurePagesAddress(
            new Cloudflare("tok", (async (u: string | URL | Request) => {
              const s = String(u);
              if (s.includes("/dns_records")) return Response.json({ success: true, result: [] });
              return Response.json({ success: true, result: [{ pattern: "*.p.pages.example.com/*" }] });
            }) as unknown as typeof fetch),
            {
              accountId: ACC,
              workerName: WORKER,
              pages: { kind: "zone", zoneId: "z1", zoneName: "pages.example.com", domain: "p.pages.example.com" },
            }
          ).then(
            () => false,
            (e) => e instanceof DeployError && e.message.includes("(none)")
          );
          extraHelpersOk =
            n1 == "erga-db" &&
            nMiss === null &&
            n2 === null &&
            epBoth.name == "pages.example.com" &&
            epBoth.made.join(",") == "record,route" &&
            epOnlyRt.made.join(",") == "route" &&
            epOnlyRec.made.join(",") == "record" &&
            epNone.made.length == 0 &&
            pa.taken == "none" &&
            epTaken &&
            indexHash.length == 32;
        }

        const log: { step: StepId; status: "running" | "done"; detail?: string }[] = [];
        const carry: { dbId?: string; existing?: boolean } = {};
        let outcome = "bad";
        try {
          const deployed = await runPipeline(cf, release, target, {
            report: (step, status, detail) => log.push({ step, status, detail }),
            sleep: async () => {},
            waitMs: 5_000,
            carry,
          });
          const doneSteps = log.filter((e) => e.status == "done").map((e) => e.step);
          const detailOf = (id: StepId) => log.find((e) => e.step == id && e.status == "done")?.detail ?? "";
          const orderOk = doneSteps.join(",") == STEPS.map((s) => s.id).join(",") && carry.dbId == deployed.database;
          const caseOk =
            h.kind == "domain-fresh-with-custom-domain"
              ? deployed.url == "https://erga.example.com" &&
                deployed.database == "db-new-1" &&
                carry.existing === false &&
                dbCreated &&
                dnsRecordCreated &&
                routeCreated &&
                domainPuts.includes("erga.example.com@z-app") &&
                domainPuts.includes("docs.pub.example@z-pub-sub") &&
                detailOf("account") == (h.account403 ? ACC : "Acme Cloud") &&
                detailOf("database") == '"erga-example" (db-new-1)' &&
                detailOf("worker").includes(WORKER) &&
                detailOf("address").includes("its certificate is active") &&
                !detailOf("address").includes("(already its address)")
              : h.kind == "workers-dev-create-subdomain-existing-db"
                ? deployed.url == `https://${WORKER}.acme.workers.dev` &&
                  deployed.database == "db-1" &&
                  carry.existing === false &&
                  subdomainCreated &&
                  workersDevEnabled &&
                  !dbCreated &&
                  detailOf("account") == (h.account403 ? ACC : "Acme Cloud") &&
                  detailOf("database") == "using Erga's database from before (db-1)"
                : deployed.database == "db-1" &&
                  carry.existing === true &&
                  !dbCreated &&
                  !dnsRecordCreated &&
                  !routeCreated &&
                  domainPuts.length == 0 &&
                  detailOf("address").includes("(already its address)") &&
                  detailOf("address").includes("pending_validation") &&
                  detailOf("account").includes("already there and will be replaced");
          if (orderOk && caseOk && extraHelpersOk) {
            outcome = `deployed:${h.kind}`;
            observe("reach", "pipeline:deployed");
          }
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          const expectedSub: Record<string, string> = {
            "guard-target-refused": "custom domain",
            "unknown-binding-refused": "MY_KV",
            "subdomain-missing-no-create": "no workers.dev subdomain yet",
            "subdomain-mismatch": "actual-sub, not wanted",
            "stranger-worker-refused": "that isn't Erga",
            "stranger-db-refused": "that isn't Erga's",
            "db-create-missing-uuid": "didn't say its id",
            "domain-taken-by-other-worker": "already the address of another Worker (other-worker)",
            "custom-domain-no-zone": "on none of this Cloudflare account's zones",
            "pages-route-taken-by-other": "already sends requests to another Worker (other-w)",
            "account-500-rethrows": "acc-500",
          };
          const early = h.kind == "guard-target-refused" || h.kind == "unknown-binding-refused";
          if (e instanceof DeployError && msg.includes(expectedSub[h.kind] ?? "IMPOSSIBLE") && (!early || apiCalls == 0)) {
            outcome = `refused:${h.kind}`;
            observe("reach", early ? "pipeline:refused-early" : "pipeline:refused-step");
          }
        }

        observe("pipeline", { helpersOk, clockOk, outcome });
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "pipeline")?.value;
    return differs("cloudflare-deploy-pipeline-contract", "pipeline", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "stranger-worker-overwritten-caught",
      law: "cloudflare-deploy-pipeline-contract",
      history: "pipeline-stranger-worker-refused",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint == "pipeline"
            ? { ...o, value: { ...(o.value as Record<string, unknown>), outcome: "deployed:stranger-worker-refused" } }
            : o
        ),
    },
  ],
});
