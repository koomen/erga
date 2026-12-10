// Oracle for a Cloudflare custom domain's removal (deploy/cli/remove-domain.ts): only the domains bound to this
// instance's Worker go.
// Imported by dev/oracles/deploy/deploy-cli-flow.oracle.test.ts.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Arbitrary, Schema } from "effect";
import { type AwsEntry, type CloudflareEntry, writeConfig } from "../../../deploy/cli/config.ts";
import { askUnpublish, detach, removalOf, removalPlan, withoutDomains } from "../../../deploy/cli/remove-domain.ts";
import type { Fetch } from "../../../deploy/deployer/http.ts";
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
