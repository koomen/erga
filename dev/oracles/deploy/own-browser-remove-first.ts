// Oracle for an instance's removal on Cloudflare (deploy/own/remove.ts): only what this instance's setup made goes.
// Imported by dev/oracles/deploy/deploy-own-facts.oracle.test.ts.

import { Arbitrary, Schema } from "effect";
import { type CloudflareEntry } from "../../../deploy/cli/config.ts";
import type { Fetch } from "../../../deploy/deployer/http.ts";
import { Cloudflare } from "../../../deploy/hosts/cloudflare/deployer/cloudflare-api.ts";
import { DEPLOYER_TAG, deployerName } from "../../../deploy/hosts/cloudflare/deployer.ts";
import { PAGES_RECORD } from "../../../deploy/hosts/cloudflare/pipeline.ts";
import { removalText, removeOnCloudflare } from "../../../deploy/own/remove.ts";
import { defineOracle, differs, pass } from "../index.ts";

function makeCfEntry(overrides: Partial<CloudflareEntry> = {}): CloudflareEntry {
  return {
    host: "app.example.com",
    repo: "github.com/example/erga",
    branch: "main",
    account: "acc-1",
    worker: "erga-app-example-com",
    database: "erga-app-example-com",
    app: { kind: "domain", zoneId: "z-app", zoneName: "example.com", hostname: "app.example.com" },
    pages: { kind: "zone", zoneId: "z-pages", zoneName: "pages.example.com" },
    vars: { PUBLIC_ORIGIN: "https://app.example.com" },
    ...overrides,
  };
}

const cfOk = (result: unknown) => new Response(JSON.stringify({ success: true, result }), { status: 200 });
const cfErr = (status: number, message: string) =>
  new Response(JSON.stringify({ success: false, errors: [{ code: 1000, message }] }), { status });

// ================================================================ 2. deploy/own/remove.ts

const RemoveHistorySchema = Schema.Struct({
  dnsCase: Schema.Literals(["matching", "modified", "missing"]),
  hasDeployer: Schema.Boolean,
  bucketFails: Schema.Boolean,
  withZoneId: Schema.Boolean,
});

defineOracle({
  id: "deploy.own.remove-cloudflare",
  owns: ["deploy/own/remove.ts"],
  law: {
    id: "deploy-own-remove-preserves-foreign-resources",
    statement:
      "removalText describes exact resources to delete including optional pages DNS record; removeOnCloudflare removes only custom domains bound to this Worker, removes Erga's deployer before the Worker, deletes ONLY the exact PAGES_RECORD setup created (refusing user-modified DNS records), deletes D1 database and empty R2 bucket independently so one failure does not abort the rest.",
    authority: "deploy/own/remove.ts",
  },
  arbitrary: Arbitrary.schema(RemoveHistorySchema),
  histories: {
    fixedSeeds: [4303, 4304],
    runs: 8,
    fixed: [
      {
        name: "remove-matching-dns-with-deployer",
        enters: ["rm:text", "rm:dns-deleted", "rm:deployer-deleted"],
        history: { dnsCase: "matching", hasDeployer: true, bucketFails: false, withZoneId: true },
      },
      {
        name: "remove-modified-dns-preserved-bucket-fails",
        enters: ["rm:text", "rm:dns-preserved", "rm:bucket-skipped"],
        history: { dnsCase: "modified", hasDeployer: false, bucketFails: true, withZoneId: false },
      },
      {
        name: "remove-missing-dns",
        enters: ["rm:text", "rm:dns-missing"],
        history: { dnsCase: "missing", hasDeployer: false, bucketFails: false, withZoneId: true },
      },
    ],
  },
  states: ["rm:text", "rm:dns-deleted", "rm:dns-preserved", "rm:dns-missing", "rm:deployer-deleted", "rm:bucket-skipped"],
  model: () => ({ ok: true }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h, observe) => {
        const entry = makeCfEntry({
          pages: h.withZoneId
            ? { kind: "zone", zoneId: "z-pages", zoneName: "pages.example.com", domain: "p.pages.example.com" }
            : { kind: "zone", zoneName: "pages.example.com" },
        });
        const expectedRecord = h.withZoneId ? "*.p.pages.example.com" : "*.pages.example.com";
        const txtNull = removalText("app.example.com", null);
        const txtEntry = removalText("app.example.com", entry);
        const textOk =
          txtNull.includes("This deletes app.example.com:") &&
          !txtNull.includes("DNS record") &&
          txtEntry.includes(`DNS record ${expectedRecord} that setup made`);
        if (textOk) observe("reach", "rm:text");

        const calls: string[] = [];
        const dName = deployerName(entry.worker);
        const net: Fetch = (async (input, init) => {
          const u = new URL(String(input));
          const method = (init?.method ?? "GET").toUpperCase();
          const p = `${method} ${u.pathname}${u.search}`;
          calls.push(p);
          if (method == "GET" && u.pathname.endsWith("/workers/domains"))
            return cfOk([
              { id: "dom-mine", hostname: "app.example.com", service: entry.worker },
              { id: "dom-other", hostname: "app.example.com", service: "other-worker" },
            ]);
          if (method == "DELETE" && u.pathname.includes("/workers/domains/")) return cfOk({});
          if (method == "GET" && u.pathname.endsWith("/workers/scripts"))
            return cfOk(h.hasDeployer ? [{ id: dName, tags: [DEPLOYER_TAG] }] : []);
          if (method == "DELETE" && u.pathname.includes(`/workers/scripts/${dName}`)) return cfOk({});
          if (method == "DELETE" && u.pathname.includes(`/workers/scripts/${entry.worker}`))
            return h.dnsCase == "missing" ? cfErr(404, "not found") : cfOk({});
          if (method == "GET" && u.pathname == "/client/v4/zones") return cfOk([{ id: "z-resolved", name: "pages.example.com" }]);
          if (method == "GET" && u.pathname.endsWith("/dns_records")) {
            if (h.dnsCase == "missing") return cfOk([]);
            if (h.dnsCase == "modified")
              return cfOk([{ id: "dns-user", type: PAGES_RECORD.type, name: expectedRecord, content: "198.51.100.1" }]);
            return cfOk([
              { id: "dns-other", type: PAGES_RECORD.type, name: "other.pages.example.com", content: PAGES_RECORD.content },
              { id: "dns-setup", type: PAGES_RECORD.type, name: expectedRecord, content: PAGES_RECORD.content },
            ]);
          }
          if (method == "DELETE" && u.pathname.includes("/dns_records/")) return cfOk({});
          if (method == "GET" && u.pathname.endsWith("/d1/database"))
            return cfOk(h.dnsCase == "missing" ? [] : [{ uuid: "db-uuid-1", name: entry.database }]);
          if (method == "DELETE" && u.pathname.endsWith("/d1/database/db-uuid-1")) return cfOk({});
          if (method == "DELETE" && u.pathname.includes("/r2/buckets/"))
            return h.bucketFails ? cfErr(409, "bucket is not empty") : h.dnsCase == "missing" ? cfErr(404, "not found") : cfOk({});
          return cfOk({});
        }) as Fetch;

        const done: string[] = [];
        const skipped: Array<{ what: string; why: string }> = [];
        await removeOnCloudflare(new Cloudflare("tok", net), "app.example.com", entry, {
          done: (what) => done.push(what),
          skipped: (what, why) => skipped.push({ what, why }),
        });

        const domainOk =
          calls.some((c) => c.includes("DELETE") && c.includes("/workers/domains/dom-mine")) && !calls.some((c) => c.includes("dom-other"));
        const depIdx = calls.findIndex((c) => c.startsWith("DELETE") && c.includes(`/workers/scripts/${dName}?`));
        const workerIdx = calls.findIndex((c) => c.startsWith("DELETE") && c.includes(`/workers/scripts/${entry.worker}?`));
        const deployerOk = h.hasDeployer
          ? depIdx >= 0 && depIdx < workerIdx && done.some((d) => d.includes(dName))
          : depIdx < 0 && !done.some((d) => d.includes(dName));
        if (h.hasDeployer && deployerOk) observe("reach", "rm:deployer-deleted");

        let dnsOk = false;
        if (h.dnsCase == "matching") {
          dnsOk =
            calls.some((c) => c.includes("DELETE") && c.includes("/dns_records/dns-setup")) &&
            !calls.some((c) => c.includes("dns-other")) &&
            done.some((d) => d.includes(expectedRecord));
          if (dnsOk) observe("reach", "rm:dns-deleted");
        } else if (h.dnsCase == "modified") {
          dnsOk =
            !calls.some((c) => c.includes("DELETE") && c.includes("/dns_records/")) &&
            skipped.some((s) => s.why.includes("not as setup made it"));
          if (dnsOk) observe("reach", "rm:dns-preserved");
        } else {
          dnsOk = !calls.some((c) => c.includes("DELETE") && c.includes("/dns_records/")) && skipped.some((s) => s.why == "there is none");
          if (dnsOk) observe("reach", "rm:dns-missing");
        }

        const workerOk = done.some((d) => d.includes(`Worker ${entry.worker} deleted`));
        const dbOk =
          h.dnsCase == "missing"
            ? !calls.some((c) => c.startsWith("DELETE") && c.includes("/d1/database/"))
            : calls.some((c) => c.startsWith("DELETE") && c.includes("/d1/database/db-uuid-1")) &&
              done.some((d) => d.includes(`database ${entry.database} deleted`));
        const bucketOk = h.bucketFails
          ? skipped.some((s) => s.what.includes("bucket") && s.why.includes("bucket is not empty"))
          : done.some((d) => d.includes("bucket"));
        if (h.bucketFails && bucketOk) observe("reach", "rm:bucket-skipped");

        observe("remove", { ok: textOk && domainOk && deployerOk && workerOk && dnsOk && dbOk && bucketOk });
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "remove")?.value;
    return differs("deploy-own-remove-preserves-foreign-resources", "remove", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "modified-dns-deleted-caught",
      law: "deploy-own-remove-preserves-foreign-resources",
      history: "remove-modified-dns-preserved-bucket-fails",
      corrupt: (trace) => trace.map((o) => (o.checkpoint == "remove" ? { ...o, value: { ok: false } } : o)),
    },
  ],
});
