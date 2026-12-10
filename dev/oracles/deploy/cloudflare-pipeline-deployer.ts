// Oracle for deploy/hosts/cloudflare/deployer.ts (`deploy.cloudflare.deployer-install`): never over a stranger's
// Worker, secrets kept on an upgrade.
// Imported by dev/oracles/deploy/deploy-cloudflare.oracle.test.ts.

import { Arbitrary, Schema } from "effect";
import { DeployError } from "../../../deploy/deployer/http.ts";
import { Cloudflare } from "../../../deploy/hosts/cloudflare/deployer/cloudflare-api.ts";
import { WORKER_TAG } from "../../../deploy/hosts/cloudflare/deployer/cloudflare.ts";
import { DEPLOYER_TAG, deployerName } from "../../../deploy/hosts/cloudflare/deployer/worker-form.ts";
import { deployerModule, installDeployer, removeDeployer, updateDeployer } from "../../../deploy/hosts/cloudflare/deployer.ts";
import { defineOracle, differs, pass } from "../index.ts";

const ACC = "a".repeat(32);
const WORKER = "erga-example";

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
