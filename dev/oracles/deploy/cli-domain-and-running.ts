// Oracles for Cloudflare custom domain removal and instance running/health discovery:
//   - deploy/cli/remove-domain.ts
//   - deploy/cli/running.ts
// Imported by dev/oracles/deploy/deploy-cli-flow.oracle.test.ts.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Arbitrary, Schema } from "effect";
import { type AwsEntry, type CloudflareEntry, DEFAULT_BRANCH, DEFAULT_REPO, writeConfig } from "../../../deploy/cli/config.ts";
import { askUnpublish, detach, removalOf, removalPlan, withoutDomains } from "../../../deploy/cli/remove-domain.ts";
import { entryAt, findInstance, instanceReader, publicHealth, recordReader } from "../../../deploy/cli/running.ts";
import type { Fetch } from "../../../deploy/deployer/http.ts";
import type { Aws } from "../../../deploy/hosts/aws/cli.ts";
import { Cloudflare } from "../../../deploy/hosts/cloudflare/deployer/cloudflare-api.ts";
import { defineOracle, differs, pass } from "../index.ts";

const ACC = "0123456789abcdef0123456789abcdef";
const cfOk = (result: unknown) => new Response(JSON.stringify({ success: true, result }), { status: 200 });
const cfErr = (status: number, message: string) =>
  new Response(JSON.stringify({ success: false, errors: [{ code: 1000, message }] }), { status });

function makeCfEntry(overrides: Partial<CloudflareEntry> = {}): CloudflareEntry {
  return {
    host: "app.example.com",
    repo: "github.com/example/erga",
    branch: "main",
    account: ACC,
    worker: "erga-app",
    database: "erga-app",
    app: { kind: "domain", zoneName: "example.com", hostname: "app.example.com" },
    pages: { kind: "zone", zoneName: "pages.example.com" },
    domains: ["site1.example.com", "site2.example.com"],
    vars: { PUBLIC_ORIGIN: "https://app.example.com" },
    ...overrides,
  };
}

function makeAwsEntry(overrides: Partial<AwsEntry> = {}): AwsEntry {
  return {
    host: "aws.example.com",
    repo: "github.com/example/erga",
    branch: "main",
    profile: "work",
    aws: {
      account: "111122223333",
      region: "us-west-2",
      stack: "erga-aws",
      bucket: "erga-aws-b",
      machine: "i-0123456789abcdef0",
      app: "aws.example.com",
      pages: { kind: "domain", domain: "pages.example.com" },
    },
    vars: {},
    ...overrides,
  };
}

const encodeRow = (obj: unknown) => `erga:${Buffer.from(JSON.stringify(obj)).toString("hex")}`;

// ================================================================ 1. deploy/cli/remove-domain.ts

const RemoveDomainSchema = Schema.Struct({
  cfState: Schema.Literals(["owned", "foreign", "missing"]),
  unpublishMode: Schema.Literals(["ok", "no-table", "no-db", "d1-error"]),
});
type RemoveDomainHistory = typeof RemoveDomainSchema.Type;

defineOracle({
  id: "deploy.cli.remove-domain",
  owns: ["deploy/cli/remove-domain.ts"],
  law: {
    id: "deploy-cli-remove-domain-safety",
    statement:
      "removalOf rejects missing, AWS, and non-registered domains while lowercasing and deduplicating; withoutDomains drops only listed domains and omits empty domains key; removalPlan describes exact Cloudflare state without deleting anything; detach deletes ONLY custom domains bound to this entry's Worker; askUnpublish inserts removed_domains rows with exact timestamps, handles missing DB / no-such-table with NOTE, and rethrows other D1 errors.",
    authority: "deploy/cli/remove-domain.ts",
  },
  arbitrary: Arbitrary.schema(RemoveDomainSchema),
  histories: {
    fixedSeeds: [4601, 4602],
    runs: 8,
    fixed: [
      {
        name: "remove-domain-owned-ok",
        enters: ["rd:validate", "rd:plan-detach", "rd:unpublish"],
        history: { cfState: "owned", unpublishMode: "ok" },
      },
      {
        name: "remove-domain-foreign-no-table",
        enters: ["rd:validate", "rd:plan-detach", "rd:unpublish"],
        history: { cfState: "foreign", unpublishMode: "no-table" },
      },
      {
        name: "remove-domain-missing-no-db",
        enters: ["rd:validate", "rd:plan-detach", "rd:unpublish"],
        history: { cfState: "missing", unpublishMode: "no-db" },
      },
      {
        name: "remove-domain-owned-d1-error",
        enters: ["rd:validate", "rd:plan-detach", "rd:unpublish"],
        history: { cfState: "owned", unpublishMode: "d1-error" },
      },
    ],
  },
  states: ["rd:validate", "rd:plan-detach", "rd:unpublish"],
  model: () => ({ ok: true }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h: RemoveDomainHistory, observe) => {
        const dir = mkdtempSync(join(tmpdir(), "erga-rmdom-oracle-"));
        try {
          const cfEntry = makeCfEntry();
          const cfEmptyDoms = makeCfEntry({ host: "nodom.example.com", domains: undefined });
          const awsEntry = makeAwsEntry();
          writeConfig(dir, { instances: [cfEntry, cfEmptyDoms, awsEntry] });

          // 1. removalOf & withoutDomains validation
          const throwsWith = (fn: () => unknown, sub: string) => {
            try {
              fn();
              return false;
            } catch (e) {
              return (e as Error).message.includes(sub);
            }
          };
          const missErr = throwsWith(() => removalOf(dir, "nope.example.com", ["a.com"]), "has no entry in .erga/config.json");
          const awsErr = throwsWith(() => removalOf(dir, "aws.example.com", ["a.com"]), "is on AWS: --remove-domain is only");
          const badDomErr = throwsWith(
            () => removalOf(dir, "app.example.com", ["other.example.com"]),
            "is not a custom domain of app.example.com. Its custom domains: site1.example.com, site2.example.com."
          );
          const noneDomErr = throwsWith(() => removalOf(dir, "nodom.example.com", ["other.example.com"]), "Its custom domains: none.");
          const got = removalOf(dir, "app.example.com", ["SITE1.EXAMPLE.COM", "site1.example.com"]);
          const rem1 = withoutDomains(cfEntry, ["site1.example.com"]);
          const remAll = withoutDomains(cfEntry, ["site1.example.com", "site2.example.com"]);
          const remNone = withoutDomains(cfEmptyDoms, ["x.example.com"]);
          const validateOk =
            missErr &&
            awsErr &&
            badDomErr &&
            noneDomErr &&
            got.entry.worker == "erga-app" &&
            got.domains.join(",") == "site1.example.com" &&
            rem1.domains?.join(",") == "site2.example.com" &&
            !("domains" in remAll) &&
            !("domains" in remNone);
          if (validateOk) observe("reach", "rd:validate");

          // 2. removalPlan (dry-run: zero DELETEs) & detach
          const calls: string[] = [];
          const d1Writes: Array<{ sql: string; params: unknown[] }> = [];
          const net: Fetch = (async (input, init) => {
            const u = new URL(String(input));
            const method = (init?.method ?? "GET").toUpperCase();
            calls.push(`${method} ${u.pathname}${u.search}`);
            if (method == "GET" && u.pathname.endsWith("/workers/domains")) {
              if (h.cfState == "missing") return cfOk([]);
              if (h.cfState == "foreign") return cfOk([{ id: "dom-9", hostname: "site1.example.com", service: "other-worker" }]);
              return cfOk([
                { id: "dom-wrong", hostname: "other.example.com", service: "erga-app" },
                { id: "dom-1", hostname: "site1.example.com", service: "erga-app" },
              ]);
            }
            if (method == "DELETE" && u.pathname.includes("/workers/domains/")) return cfOk({});
            if (method == "GET" && u.pathname.endsWith("/settings"))
              return h.unpublishMode == "no-db"
                ? cfOk({ bindings: [] })
                : cfOk({ bindings: [{ type: "d1", name: "DB", database_id: "db-1" }] });
            if (method == "POST" && u.pathname.endsWith("/d1/database/db-1/query")) {
              const body = JSON.parse(String(init?.body ?? "{}")) as { sql: string; params: unknown[] };
              d1Writes.push(body);
              if (h.unpublishMode == "no-table") return cfErr(400, "no such table: removed_domains");
              if (h.unpublishMode == "d1-error") return cfErr(500, "D1 internal outage");
              return cfOk([{ success: true, results: [] }]);
            }
            return cfOk({});
          }) as Fetch;

          const planLines = await removalPlan({ dir, host: "app.example.com", domains: ["SITE1.EXAMPLE.COM"], net, token: "t" });
          const planText = planLines.join("\n");
          const planNoDelete = !calls.some((c) => c.startsWith("DELETE"));
          const expectedPhrase =
            h.cfState == "owned"
              ? "The custom domain site1.example.com of the Worker erga-app is deleted on Cloudflare"
              : h.cfState == "foreign"
                ? "On Cloudflare, site1.example.com is the address of another Worker (other-worker): it stays there"
                : "Cloudflare has no custom domain site1.example.com: there is nothing to delete there";

          const cf = new Cloudflare("t", net);
          const detachLogs: string[] = [];
          await detach(cf, cfEntry, "site1.example.com", (l) => detachLogs.push(l));
          const deleteCalls = calls.filter((c) => c.startsWith("DELETE "));
          const planDetachOk =
            planNoDelete &&
            planText.includes("A dry run: nothing changes. bun erga deploy app.example.com --remove-domain site1.example.com") &&
            planText.includes(expectedPhrase) &&
            planText.includes("It keeps each document, and each zone on Cloudflare.") &&
            detachLogs.length == 2 &&
            detachLogs[1]!.includes("done, ") &&
            (h.cfState == "owned"
              ? deleteCalls.length == 1 && deleteCalls[0]!.endsWith("/workers/domains/dom-1")
              : deleteCalls.length == 0);
          if (planDetachOk) observe("reach", "rd:plan-detach");

          // 3. askUnpublish
          const unpubLogs: string[] = [];
          let d1ErrRethrown = false;
          try {
            await askUnpublish(cf, cfEntry, ["site1.example.com", "site2.example.com"], 1700000123456, (l) => unpubLogs.push(l));
          } catch (e) {
            d1ErrRethrown = (e as Error).message.includes("D1 internal outage");
          }
          const unpubOk =
            h.unpublishMode == "ok"
              ? d1Writes.length == 2 &&
                d1Writes[0]!.sql.includes("INSERT OR REPLACE INTO removed_domains") &&
                d1Writes[0]!.params[0] == "site1.example.com" &&
                d1Writes[0]!.params[1] == 1700000123456 &&
                d1Writes[1]!.params[0] == "site2.example.com" &&
                unpubLogs.some((l) => l.includes("site1.example.com, site2.example.com"))
              : h.unpublishMode == "d1-error"
                ? d1ErrRethrown && unpubLogs.length == 0
                : unpubLogs.some((l) => l.includes("NOTE  The release that app.example.com runs has no table for removed domains"));
          if (unpubOk) observe("reach", "rd:unpublish");

          observe("rmdom", { ok: validateOk && planDetachOk && unpubOk });
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "rmdom")?.value;
    return differs("deploy-cli-remove-domain-safety", "rmdom", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "foreign-worker-domain-deleted-caught",
      law: "deploy-cli-remove-domain-safety",
      history: "remove-domain-foreign-no-table",
      corrupt: (trace) => trace.map((o) => (o.checkpoint == "rmdom" ? { ...o, value: { ok: false } } : o)),
    },
  ],
});

// ================================================================ 2. deploy/cli/running.ts

const RunningCaseSchema = Schema.Literals(["public-and-cf-reader", "aws-reader-and-records", "find-and-entry-at"]);
const RunningHistorySchema = Schema.Struct({
  kind: RunningCaseSchema,
  flag: Schema.Boolean,
});
type RunningHistory = typeof RunningHistorySchema.Type;

defineOracle({
  id: "deploy.cli.running-and-discovery",
  owns: ["deploy/cli/running.ts"],
  law: {
    id: "deploy-cli-running-health-records-and-discovery",
    statement:
      "publicHealth classifies healthy/unhealthy JSON reports, 3xx/401/403 gate responses, and non-report/timeout/network failures with redirect:manual; instanceReader caches Cloudflare releases by deployment ID, rejects version/upload mismatches, falls back to D1 health behind gates, skips Cloudflare publicHealth/D1 and AWS SSM health checks until expectVersion matches, and drops cached credentials on error; recordReader detects expired running jobs and missing tables; findInstance/entryAt discover Cloudflare custom/workers.dev and AWS instances and overlay deploy_spec repo/branch.",
    authority: "deploy/cli/running.ts",
  },
  arbitrary: Arbitrary.schema(RunningHistorySchema),
  histories: {
    fixedSeeds: [4603, 4604],
    runs: 8,
    fixed: [
      {
        name: "running-public-cf-ok",
        enters: ["run:public", "run:cf-reader"],
        history: { kind: "public-and-cf-reader", flag: true },
      },
      {
        name: "running-public-cf-err-and-gate",
        enters: ["run:public", "run:cf-reader"],
        history: { kind: "public-and-cf-reader", flag: false },
      },
      {
        name: "running-aws-records-ok",
        enters: ["run:aws-reader", "run:records"],
        history: { kind: "aws-reader-and-records", flag: true },
      },
      {
        name: "running-aws-records-edge",
        enters: ["run:aws-reader", "run:records"],
        history: { kind: "aws-reader-and-records", flag: false },
      },
      {
        name: "running-find-cf-and-aws-spec",
        enters: ["run:find-cf", "run:find-aws"],
        history: { kind: "find-and-entry-at", flag: true },
      },
      {
        name: "running-find-workers-dev-nospec",
        enters: ["run:find-cf", "run:find-aws"],
        history: { kind: "find-and-entry-at", flag: false },
      },
    ],
  },
  states: ["run:public", "run:cf-reader", "run:aws-reader", "run:records", "run:find-cf", "run:find-aws"],
  model: (h: RunningHistory) => ({ kind: h.kind }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h: RunningHistory, observe) => {
        let kind = "bad";
        if (h.kind == "public-and-cf-reader") {
          // 1. publicHealth across every response classification
          let seenRedirect: string | undefined;
          const phReportOk = await publicHealth("app.example.com", (async (_u, init) => {
            seenRedirect = init?.redirect;
            return new Response(
              JSON.stringify({
                ok: false,
                version: "v111",
                upload: "u1",
                checks: { db: { ok: true }, r2: { ok: false, error: "quota" }, kv: { ok: false } },
              }),
              { status: 200 }
            );
          }) as Fetch);
          const phGate302 = await publicHealth("app.example.com", (async () => new Response("", { status: 302 })) as unknown as Fetch);
          const phGate401 = await publicHealth("app.example.com", (async () => new Response("", { status: 401 })) as unknown as Fetch);
          const phGate403 = await publicHealth("app.example.com", (async () => new Response("", { status: 403 })) as unknown as Fetch);
          const phDown500 = await publicHealth("app.example.com", (async () => new Response("oops", { status: 500 })) as unknown as Fetch);
          const phTimeout = await publicHealth(
            "app.example.com",
            (async () => {
              throw Object.assign(new Error("timed out"), { name: "TimeoutError" });
            }) as unknown as Fetch,
            2000
          );
          const phNetErr = await publicHealth("app.example.com", (async () => {
            throw new Error("ECONNREFUSED");
          }) as unknown as Fetch);
          const pubOk =
            seenRedirect == "manual" &&
            phReportOk.at == "report" &&
            !phReportOk.ok &&
            phReportOk.version == "v111" &&
            phReportOk.upload == "u1" &&
            phReportOk.failed == "r2: quota; kv: failed" &&
            phGate302.at == "gate" &&
            phGate401.at == "gate" &&
            phGate403.at == "gate" &&
            phDown500.at == "down" &&
            phDown500.why.includes("answered 500") &&
            phTimeout.at == "down" &&
            phTimeout.why.includes("in 2 s") &&
            phNetErr.at == "down" &&
            phNetErr.why.includes("ECONNREFUSED");
          if (pubOk) observe("reach", "run:public");

          // 2. instanceReader on Cloudflare: deployment cache, mismatch, gate D1 fallback, missing DB, no deployment, error drop
          let depId = "dep-1";
          let hasDep = true;
          let hasDb = true;
          let hasVer = true;
          let cfFail = false;
          let versionCalls = 0;
          let d1Calls = 0;
          const cfNet: Fetch = (async (input) => {
            if (cfFail) return cfErr(500, "CF down");
            const u = new URL(String(input));
            if (u.pathname.endsWith("/deployments"))
              return cfOk({
                deployments: hasDep
                  ? [{ id: depId, created_on: "2026-12-09T00:00:00Z", versions: [{ version_id: "ver-1", percentage: 100 }] }]
                  : [],
              });
            if (u.pathname.endsWith("/versions/ver-1")) {
              versionCalls++;
              return cfOk({
                resources: {
                  bindings: [
                    ...(hasVer ? [{ type: "plain_text", name: "ERGA_VERSION", text: "abc123456789" }] : []),
                    { type: "plain_text", name: "ERGA_UPLOAD", text: "up-1" },
                    ...(hasDb ? [{ type: "d1", name: "DB", id: "db-1" }] : []),
                  ],
                },
              });
            }
            if (u.pathname.endsWith("/d1/database/db-1/query")) {
              d1Calls++;
              return cfOk([
                {
                  success: true,
                  results: [{ version: "abc123456789", ok: 1, at: Date.now(), detail: "{}" }],
                },
              ]);
            }
            return cfOk({});
          }) as Fetch;

          let hostResp: () => Promise<Response> = async () =>
            new Response(JSON.stringify({ ok: true, version: "abc123456789", upload: "up-1" }), { status: 200 });
          const reader = instanceReader({ net: cfNet, token: "t", host: (async () => hostResp()) as Fetch });
          const e = makeCfEntry();
          const r1 = await reader(e);
          const r2 = await reader(e); // same deployment -> cached, versionCalls stays 1!
          const cachedHit = r1.version == "abc123456789" && r1.healthy === true && r2.healthy === true && versionCalls == 1;

          // Version/upload mismatch -> error naming both and bun erga register
          hostResp = async () =>
            new Response(JSON.stringify({ ok: true, version: h.flag ? "old000000000" : "abc123456789", upload: "up-wrong" }), {
              status: 200,
            });
          const rMismatch = await reader(e);
          const mismatchOk =
            rMismatch.version === null &&
            rMismatch.healthy === false &&
            Boolean(rMismatch.error?.includes("bun erga register app.example.com"));

          // Host down -> healthy: false with health reason
          hostResp = async () => new Response("bad gw", { status: 502 });
          const rDown = await reader(e);
          const downOk = rDown.version == "abc123456789" && rDown.healthy === false && Boolean(rDown.health?.includes("502"));

          // Gate (401) -> falls back to D1 health row; missing DB -> healthy: null
          hostResp = async () => new Response("", { status: 401 });
          const rGate = await reader(e);
          depId = "dep-2";
          hasDb = false;
          const rNoDb = await reader(e);
          const gateOk =
            rGate.healthy === true && versionCalls == 2 && rNoDb.healthy === null && rNoDb.health == "the Worker binds no database";

          // Cloudflare expectVersion fast-path: skips publicHealth & D1 while on old or missing version, runs full check on match
          let expHostCalls = 0;
          const d1BeforeExp = d1Calls;
          const expHost: Fetch = (async () => {
            expHostCalls++;
            return new Response(JSON.stringify({ ok: true, version: "abc123456789", upload: "up-1" }), { status: 200 });
          }) as Fetch;
          const cfExpMiss = instanceReader({ net: cfNet, token: "t", host: expHost, expectVersion: "deadbeef00001111" });
          const rExpOld = await cfExpMiss(e);
          depId = "dep-3";
          hasVer = false;
          const rExpNull = await cfExpMiss(e);
          depId = "dep-4";
          hasVer = true;
          const cfExpHit = instanceReader({ net: cfNet, token: "t", host: expHost, expectVersion: "abc123456789deadbeef" });
          const rExpMatch = await cfExpHit(e);
          const cfExpOk =
            rExpOld.version == "abc123456789" &&
            rExpOld.healthy === null &&
            rExpNull.version === null &&
            rExpNull.healthy === null &&
            rExpMatch.version == "abc123456789" &&
            rExpMatch.healthy === true &&
            expHostCalls == 1 &&
            d1Calls == d1BeforeExp;

          // No deployment + CF API failure catch
          hasDep = false;
          const rNoDep = await reader(e);
          cfFail = true;
          const rCfErr = await reader(e);
          const cfReaderOk =
            cachedHit &&
            mismatchOk &&
            downOk &&
            gateOk &&
            cfExpOk &&
            Boolean(rNoDep.error?.includes("Cloudflare has no deployment")) &&
            Boolean(rCfErr.error?.includes("CF down"));
          if (cfReaderOk) observe("reach", "run:cf-reader");
          if (pubOk && cfReaderOk) kind = h.kind;
        } else if (h.kind == "aws-reader-and-records") {
          // 1. AWS instanceReader: normal mode + expectVersion skip/hit
          let ssmCalls = 0;
          let liveVer: string | null = h.flag ? "abc123456789" : null;
          let healthJson: unknown = h.flag
            ? { ok: true, version: "abc123456789" }
            : { ok: false, version: "other999", checks: { db: { ok: false, error: "locked" } } };
          const fakeAws: Aws = (async (...args: string[]) => {
            if (args[0] == "ssm" && args[1] == "get-parameter") {
              if (!liveVer) throw new Error("ParameterNotFound");
              return { Parameter: { Value: liveVer } };
            }
            if (args[0] == "ssm" && args[1] == "send-command") {
              ssmCalls++;
              return { Command: { CommandId: "cmd-1" } };
            }
            if (args[0] == "ssm" && args[1] == "get-command-invocation") {
              return { Status: "Success", StandardOutputContent: healthJson ? JSON.stringify(healthJson) : "" };
            }
            return {};
          }) as Aws;

          const ae = makeAwsEntry();
          const awsReader = instanceReader({ aws: () => fakeAws });
          const ar1 = await awsReader(ae);
          const normalAwsOk = h.flag
            ? ar1.version == "abc123456789" && ar1.healthy === true && !ar1.health
            : ar1.version === null && ar1.healthy === false && Boolean(ar1.error?.includes("no release on record yet"));

          // expectVersion skips SSM health check when version doesn't match, runs it once version matches
          ssmCalls = 0;
          liveVer = "old111111111";
          const expReader = instanceReader({ aws: () => fakeAws, expectVersion: "abc123456789deadbeef" });
          const erSkip = await expReader(ae);
          const skippedSsm = erSkip.version == "old111111111" && erSkip.healthy === null && ssmCalls == 0;
          liveVer = "abc123456789";
          healthJson = h.flag ? { ok: true, version: "abc123456789" } : null;
          const erHit = await expReader(ae);
          const hitSsm =
            ssmCalls == 1 &&
            (h.flag ? erHit.healthy === true : erHit.healthy === null && erHit.health == "the machine's server gave no health report");
          const awsOk = normalAwsOk && skippedSsm && hitSsm;
          if (awsOk) observe("reach", "run:aws-reader");

          // 2. recordReader: autoMode + latestRelease + expired running job vs NoTable vs real error
          let recMode: "ok" | "no-table" | "error" = "ok";
          const now = Date.now();
          const shaA = "a".repeat(40);
          const shaB = "b".repeat(40);
          const recNet: Fetch = (async (input, init) => {
            const u = new URL(String(input));
            if (u.pathname.endsWith("/settings")) return cfOk({ bindings: [{ type: "d1", name: "DB", database_id: "db-rec" }] });
            if (u.pathname.endsWith("/d1/database/db-rec/query")) {
              const sql = (JSON.parse(String(init?.body ?? "{}")) as { sql: string }).sql;
              if (recMode == "no-table") return cfErr(400, "no such table: deploy_control");
              if (recMode == "error") return cfErr(500, "D1 dead");
              if (sql.includes("deploy_control"))
                return cfOk([
                  {
                    success: true,
                    results: [
                      {
                        r: encodeRow({
                          auto: 1,
                          auto_mode: "releases",
                          ask: null,
                          by: null,
                          at: null,
                          looked: now,
                          head: shaA,
                          commits: [],
                          latest_release: { tag: "v1.2.0", sha: shaA, release: "released" },
                        }),
                      },
                    ],
                  },
                ]);
              if (sql.includes("deploy_jobs")) {
                const jobRow = h.flag
                  ? {
                      id: 1,
                      kind: "deploy",
                      command: "bun erga deploy",
                      source: "auto-deploy",
                      sha: shaA,
                      started: now - 60 * 60_000,
                      alive: now - 60 * 60_000, // expired (> lease) -> failed!
                      state: "running",
                      size: 10,
                    }
                  : {
                      id: 2,
                      kind: "deploy",
                      command: "bun erga deploy",
                      source: "auto-deploy",
                      sha: shaB,
                      started: now - 10_000,
                      alive: now - 5_000,
                      state: "failed:upload failed",
                      size: 10,
                    };
                return cfOk([{ success: true, results: [{ r: encodeRow(jobRow) }] }]);
              }
            }
            return cfOk({});
          }) as Fetch;

          const rr = recordReader({ net: recNet, token: "t" });
          const rec1 = await rr(makeCfEntry());
          recMode = "no-table";
          const recNoTab = await rr(makeCfEntry());
          recMode = "error";
          let recErrThrew = false;
          try {
            await rr(makeCfEntry());
          } catch (e) {
            recErrThrew = (e as Error).message.includes("D1 dead");
          }
          const recordsOk =
            rec1.mode == "releases" &&
            rec1.latest?.tag == "v1.2.0" &&
            rec1.last?.at == "failed" &&
            rec1.last.why == (h.flag ? "its job stopped with no end" : "upload failed") &&
            recNoTab.mode == "off" &&
            recNoTab.last === null &&
            recNoTab.latest === null &&
            recErrThrew;
          if (recordsOk) observe("reach", "run:records");
          if (awsOk && recordsOk) kind = h.kind;
        } else {
          // 3. findInstance & entryAt on Cloudflare (custom domain & workers.dev) and AWS
          const hostName = h.flag ? "app.example.com" : "erga-w.myteam.workers.dev";
          const cfFacts = {
            account: ACC,
            worker: "erga-w",
            database: "erga-db",
            app: h.flag ? { kind: "domain", zoneName: "example.com", hostname: "app.example.com" } : { kind: "workers.dev" },
            pages: { kind: "zone", zoneName: "pages.example.com" },
            vars: { PUBLIC_ORIGIN: `https://${hostName}` },
          };
          const spec = {
            repo: "github.com/custom/erga",
            branch: "stable",
            target: {
              kind: "cloudflare",
              account: ACC,
              worker: "erga-w",
              database: "erga-db",
              app: cfFacts.app,
              pages: cfFacts.pages,
            },
            settings: cfFacts.vars,
            secrets: [],
          };
          let cfFindMode: "ok" | "no-worker" | "no-dep" | "no-facts" = "ok";
          const cfNet: Fetch = (async (input) => {
            const u = new URL(String(input));
            if (u.pathname == "/client/v4/accounts") return cfOk([{ id: ACC }]);
            if (u.pathname.endsWith("/workers/subdomain"))
              return cfOk(cfFindMode == "no-worker" ? { subdomain: "other" } : { subdomain: "myteam" });
            if (u.pathname.endsWith("/workers/domains"))
              return cfOk(cfFindMode == "no-worker" ? [] : [{ hostname: "app.example.com", service: "erga-w" }]);
            if (u.pathname.endsWith("/deployments"))
              return cfOk({
                deployments:
                  cfFindMode == "no-dep"
                    ? []
                    : [{ id: "d1", created_on: "2026-12-09T00:00:00Z", versions: [{ version_id: "v1", percentage: 100 }] }],
              });
            if (u.pathname.endsWith("/versions/v1"))
              return cfOk({
                resources: {
                  bindings: [
                    { type: "plain_text", name: "ERGA_VERSION", text: "112233445566" },
                    ...(cfFindMode == "no-facts" ? [] : [{ type: "plain_text", name: "ERGA_DEPLOY", text: JSON.stringify(cfFacts) }]),
                    { type: "d1", name: "DB", id: "db-1" },
                  ],
                },
              });
            if (u.pathname.endsWith("/settings")) return cfOk({ bindings: [{ type: "d1", name: "DB", database_id: "db-1" }] });
            if (u.pathname.endsWith("/d1/database/db-1/query"))
              return cfOk([{ success: true, results: h.flag ? [{ r: encodeRow(spec) }] : [] }]);
            return cfOk({});
          }) as Fetch;

          const res = await entryAt(hostName, { net: cfNet, token: "t" });
          const throwsAsync = async (fn: () => Promise<unknown>, sub: string) => {
            try {
              await fn();
              return false;
            } catch (e) {
              return (e as Error).message.includes(sub);
            }
          };
          cfFindMode = "no-worker";
          const noW = await throwsAsync(() => findInstance(hostName, { net: cfNet, token: "t" }), "No Worker answers at");
          cfFindMode = "no-dep";
          const noD = await throwsAsync(() => findInstance(hostName, { net: cfNet, token: "t" }), "has no deployment.");
          cfFindMode = "no-facts";
          const noF = await throwsAsync(() => findInstance(hostName, { net: cfNet, token: "t" }), "holds no deploy facts (ERGA_DEPLOY)");
          const findCfOk =
            res.version == "112233445566" &&
            res.entry.repo == (h.flag ? "github.com/custom/erga" : DEFAULT_REPO) &&
            res.entry.branch == (h.flag ? "stable" : DEFAULT_BRANCH) &&
            noW &&
            noD &&
            noF;
          if (findCfOk) observe("reach", "run:find-cf");

          // AWS findInstance: missing stack refused; valid stack decodes AwsFacts and strips "default" profile
          let hasStack = false;
          const awsFacts = {
            aws: {
              account: "111122223333",
              region: "us-west-2",
              stack: "erga-aws-example-com",
              bucket: "b-1",
              machine: "i-1",
              app: "aws.example.com",
              pages: { kind: "domain", domain: "pages.example.com" },
            },
            vars: { PUBLIC_ORIGIN: "https://aws.example.com" },
          };
          const fakeAws: Aws = (async (...args: string[]) => {
            if (args[0] == "cloudformation" && args[1] == "describe-stacks") {
              if (!hasStack) throw new Error("does not exist");
              return {
                Stacks: [
                  {
                    StackStatus: "CREATE_COMPLETE",
                    Outputs: [
                      { OutputKey: "Machine", OutputValue: "i-1" },
                      { OutputKey: "Bucket", OutputValue: "b-1" },
                    ],
                  },
                ],
              };
            }
            if (args[0] == "ssm" && args[1] == "get-parameter") return { Parameter: { Value: "aabbcc112233" } };
            if (args[0] == "ssm" && args[1] == "send-command") return { Command: { CommandId: "c1" } };
            if (args[0] == "ssm" && args[1] == "get-command-invocation")
              return { Status: "Success", StandardOutputContent: `${JSON.stringify(awsFacts)}\n` };
            return {};
          }) as Aws;

          const noStackErr = await throwsAsync(
            () => findInstance("aws.example.com", { where: "aws", region: "us-west-2", aws: () => fakeAws }),
            "AWS has no stack"
          );
          hasStack = true;
          const awsFound = await findInstance("aws.example.com", {
            where: "aws",
            region: "us-west-2",
            profile: h.flag ? "prod" : "default",
            aws: () => fakeAws,
          });
          const findAwsOk =
            noStackErr &&
            awsFound.version == "aabbcc112233" &&
            ("profile" in awsFound.facts ? awsFound.facts.profile : undefined) == (h.flag ? "prod" : undefined);
          if (findAwsOk) observe("reach", "run:find-aws");
          if (findCfOk && findAwsOk) kind = h.kind;
        }
        observe("running", { kind });
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "running")?.value;
    return differs("deploy-cli-running-health-records-and-discovery", "running", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "upload-mismatch-accepted-caught",
      law: "deploy-cli-running-health-records-and-discovery",
      history: "running-public-cf-ok",
      corrupt: (trace) => trace.map((o) => (o.checkpoint == "running" ? { ...o, value: { kind: "bad" } } : o)),
    },
  ],
});
